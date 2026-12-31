'use strict';
/**
 * AI 识别任务路由（v2 §5.4 / §6.1）。
 *
 * 范围（M2a + M2b）：AI 配置、连通性测试、任务创建 / 查询、页图提交转录、任务重试、
 * 抽取 + 归一（写 draft）、核对入库（commit）、AI 问诊（会话 + SSE）。
 *
 * 密钥红线（v2 §10.8）：端点与 Key 只存 settings，本文件不写任何端点或密钥常量；
 * Key 读取后仅用于调用 provider，响应里只回打码值。
 *
 * 图片像素脱敏限制（重要）：服务端零依赖、无 OCR，页图里的姓名 / 证件号无法在服务端遮盖，
 * 会原样发给视觉模型；文本部分（文件名等）仍按 v2 §6.4 脱敏。设置项 `ai_send_images=0`
 * 可整体关闭图像通道（见 pages 路由），此时只能走文本型 PDF 快路径或手工录入。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { HttpError, readJson, readJsonBig, toId, cleanStr } = require('../http');
const acl = require('../acl');
const fts = require('../fts');
const { writeAudit } = require('../audit');
const log = require('../log');
const provider = require('../ai/provider');
const prompts = require('../ai/prompts');
const desensitize = require('../ai/desensitize');
const pdftext = require('../ai/pdftext');
const transcribe = require('../ai/transcribe');
const extract = require('../ai/extract');
const normalize = require('../ai/normalize');
const consult = require('../ai/consult');
const { validateAmounts } = require('../util/amount');
const { isValidDate } = require('../util/dates');
const { num, int, bit, pickEnum, jsonStr } = require('./_util');

const NOT_FOUND = '资源不存在';
const STAGES = ['upload', 'transcribe', 'extract', 'normalize', 'ready'];
const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];
/** 文本型 PDF 快路径只读上限：超大文件不进内存，按扫描件处理 */
const MAX_PDF_BYTES = 64 * 1024 * 1024;
/** 脱敏映射（内存）最多保留的 job 数，超出按最早创建淘汰 */
const MAX_SESSIONS = 50;
/** 问诊一次最多勾选的病历数 */
const MAX_CONSULT_RECORDS = 20;

const SETTING_FIELDS = {
  base: 'ai_base',
  transcribe_model: 'ai_transcribe_model',
  extract_model: 'ai_extract_model',
  consult_model: 'ai_consult_model',
};

/** settings key → 配置字段名（日志只记字段名与是否变更，不记 base / key 明文） */
const FIELD_BY_KEY = {
  ai_base: 'base',
  ai_transcribe_model: 'transcribe_model',
  ai_extract_model: 'extract_model',
  ai_consult_model: 'consult_model',
  ai_key: 'key',
  ai_desensitize: 'desensitize',
  ai_send_images: 'send_images',
};

/** 比较新旧值是否变更（脱敏开关按布尔比较）；不回写任何明文值 */
function changeRecord(key, v, beforeCfg) {
  const field = FIELD_BY_KEY[key] || key;
  let changed;
  if (key === 'ai_key') changed = String(beforeCfg.key || '') !== String(v || '');
  else if (key === 'ai_desensitize') changed = !!beforeCfg.desensitize !== (v === '1');
  else if (key === 'ai_send_images') changed = !!beforeCfg.send_images !== (v === '1');
  else changed = String(beforeCfg[field] || '') !== String(v || '');
  return { field, changed };
}

const FILE_COLS = 'id, member_id, record_id, stored_name, original_name, mime_type, size, page_count';

/* ------------------------------ 通用小工具 ------------------------------ */

function parseJson(raw, fallback) {
  try {
    const v = JSON.parse(String(raw || ''));
    return v === null || v === undefined ? fallback : v;
  } catch { return fallback; }
}

function parseIdList(raw) {
  try {
    const a = JSON.parse(String(raw || '[]'));
    if (!Array.isArray(a)) return [];
    return [...new Set(a.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  } catch { return []; }
}

/**
 * 会话「参与问诊上下文与记录列表」的病历 ids = record_ids ∪ record_id（去重）。
 *
 * 存储语义不变（record_ids = 本轮预选数组，record_id = 会话从哪份病历发起），落库值不改写；
 * 只是计算上下文 / 记录列表时取并集：从病历页发起问诊时只带 record_id，模型与前端上下文条
 * 仍必须拿到该病历全文，否则会出现「上下文条显示（全文）但模型说未提供报告全文」。
 * 顺序与裁剪：**record_id 排在最前**，其后依次是 record_ids 中不等于它的项，再 slice(MAX_CONSULT_RECORDS)。
 * 这样即使预选数组已占满 20 个名额，来源绑定病历也永远不会被裁掉（牺牲的是 record_ids 的末位）。
 * 非法值（parseIdList / toId）自然过滤；顺序不影响结果（上下文按就诊日期排序、列表按 id 查询）。
 * @param {{record_ids?:unknown, record_id?:unknown}|null|undefined} chat
 * @returns {number[]}
 */
function consultContextIds(chat) {
  const bind = toId(chat && chat.record_id);
  const rest = parseIdList(chat && chat.record_ids).filter((n) => n !== bind);
  return (bind ? [bind, ...rest] : rest).slice(0, MAX_CONSULT_RECORDS);
}

function classifyFile(row) {
  const mime = String(row.mime_type || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  const ext = path.extname(String(row.original_name || '')).toLowerCase();
  if (IMAGE_EXTS.includes(ext)) return 'image';
  if (ext === '.pdf') return 'pdf';
  return 'other';
}

/** 文件描述：kind / needs_pages / 有效页数（图片恒为 1） */
function describeFiles(rows, textExtracted) {
  const extracted = new Set((textExtracted || []).map((v) => Number(v)));
  return rows.map((row) => {
    const kind = classifyFile(row);
    return {
      row,
      kind,
      needs_pages: !(kind === 'pdf' && extracted.has(Number(row.id))),
      page_count: kind === 'image' ? 1 : (Number(row.page_count) || 0),
    };
  });
}

function readPayload(job) {
  const p = parseJson(job.payload, {});
  const ids = Array.isArray(p.file_ids) ? p.file_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  const text = Array.isArray(p.text_extracted) ? p.text_extracted.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  const off = p.desensitize === false || p.desensitize === 0 || p.desensitize === '0';
  return { file_ids: ids, text_extracted: text, desensitize: !off };
}

function readTranscript(job) {
  const t = parseJson(job.transcript, []);
  if (!Array.isArray(t)) return [];
  return t
    .filter((e) => e && typeof e === 'object' && Number.isInteger(Number(e.file_id)) && Number.isInteger(Number(e.page)))
    .map((e) => ({
      file_id: Number(e.file_id),
      page: Number(e.page),
      source: String(e.source || 'vision'),
      text: String(e.text || ''),
    }));
}

function jobFiles(db, payload) {
  const rows = [];
  for (const fid of payload.file_ids) {
    const row = db.prepare(`SELECT ${FILE_COLS} FROM files WHERE id = ?`).get(fid);
    if (row) rows.push(row);
  }
  return describeFiles(rows, payload.text_extracted);
}

/**
 * 进度计算（幂等，可随时重算）：
 * - 需要页图且页数已知的文件：按 page_count 计总页数，提交页数不足则未完成
 * - 页数未知的 PDF：按实际提交的不同页累计；一页未提交则未完成
 * - 文本层已提取的 PDF：不占页图预算，只统计实际提交的页
 * - pages_done = 该 job 内已转录的不同（file_id, page）数
 */
function progressOf(files, transcript) {
  const known = new Set(files.map((f) => Number(f.row.id)));
  const byFile = new Map();
  for (const e of transcript) {
    if (e.source === 'pdftext') continue;
    const fid = Number(e.file_id);
    if (!known.has(fid)) continue;
    if (!byFile.has(fid)) byFile.set(fid, new Set());
    byFile.get(fid).add(Number(e.page));
  }
  let total = 0;
  let pending = false;
  let done = 0;
  for (const f of files) {
    const pages = byFile.get(Number(f.row.id)) || new Set();
    done += pages.size;
    if (f.needs_pages && f.page_count > 0) {
      total += f.page_count;
      if (pages.size < f.page_count) pending = true;
    } else {
      total += pages.size;
      if (f.needs_pages && pages.size === 0) pending = true;
    }
  }
  return { pages_total: total, pages_done: done, complete: !pending };
}

function jobView(db, job) {
  const payload = readPayload(job);
  const files = jobFiles(db, payload);
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    pages_total: Number(job.pages_total) || 0,
    pages_done: Number(job.pages_done) || 0,
    transcript: readTranscript(job),
    draft: parseJson(job.draft, {}),
    error: job.error || '',
    files: files.map((f) => ({
      id: f.row.id,
      original_name: f.row.original_name,
      page_count: f.page_count,
      needs_pages: f.needs_pages,
    })),
  };
}

function canAccessJob(user, job) {
  if (!user || !job) return false;
  if (acl.isFullAccess(user)) return true;
  return Number(job.user_id) === Number(user.id);
}

/** 取 job；不存在或不可见一律 404（不泄露存在性） */
function loadJob(db, user, rawId) {
  const id = toId(rawId);
  const job = id ? db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(id) : null;
  if (!job || !canAccessJob(user, job)) throw new HttpError(404, NOT_FOUND);
  return job;
}

function memberNames(db) {
  return db.prepare("SELECT name FROM members WHERE name != ''").all().map((r) => r.name);
}

/* ------------------------------ 脱敏 session（仅内存） ------------------------------ */

const jobSessions = new Map();

function sessionFor(db, job, payload) {
  const key = Number(job.id);
  const hit = jobSessions.get(key);
  if (hit) {
    jobSessions.delete(key);
    jobSessions.set(key, hit);
    return hit;
  }
  const session = desensitize.createSession({ names: memberNames(db), enabled: payload.desensitize });
  jobSessions.set(key, session);
  while (jobSessions.size > MAX_SESSIONS) {
    const oldest = jobSessions.keys().next().value;
    jobSessions.delete(oldest);
  }
  return session;
}

/* ------------------------------ 文本型 PDF 快路径 ------------------------------ */

/** 只读磁盘原件尝试提取文本；读不到 / 超大 / 路径异常一律按扫描件处理 */
async function readPdfText(row) {
  const stored = String(row.stored_name || '');
  if (!stored || stored !== path.basename(stored)) return '';
  try {
    const fp = path.join(config.UPLOAD_DIR, stored);
    const st = await fs.promises.stat(fp);
    if (st.size > MAX_PDF_BYTES) return '';
    return pdftext.extractPdfText(await fs.promises.readFile(fp));
  } catch { return ''; }
}

/* ------------------------------ 配置 ------------------------------ */

function configView(db) {
  const cfg = provider.readConfig(db);
  return {
    configured: provider.isConfigured(cfg),
    base: cfg.base,
    transcribe_model: cfg.transcribe_model,
    extract_model: cfg.extract_model,
    consult_model: cfg.consult_model,
    key_masked: provider.maskKey(cfg.key),
    desensitize: cfg.desensitize,
    // 图像通道开关：同一设置项 ai_send_images 两种字段名都回，避免前端对接歧义
    send_images: cfg.send_images,
    ai_send_images: cfg.send_images,
  };
}

/**
 * 库内尚未填写的模型用途中文名（POST /api/ai/test 的 missing_models 字段）。
 * 连通性测试只走 transcribe_model，成功不代表抽取 / 问诊可用——provider 无内置默认模型
 * （src/ai/provider.js:31），某用途为空会在真正调用前 400「未配置 xx 模型 ID」。
 * 前端据此提示「连接正常，但尚未填写：…」，避免「测试通过但识别报错」。名称复用 provider.MODEL_LABELS。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {string[]}
 */
function missingModels(db) {
  const cfg = provider.readConfig(db);
  return Object.keys(provider.MODEL_LABELS)
    .filter((purpose) => !String(cfg[purpose] || '').trim())
    .map((purpose) => provider.MODEL_LABELS[purpose]);
}

function optStr(v, field, max) {
  if (v === undefined) return undefined;
  if (v === null) return '';
  if (typeof v !== 'string' && typeof v !== 'number') throw new HttpError(400, `${field} 必须为字符串`);
  const s = String(v).trim();
  if (s.length > max) throw new HttpError(400, `${field} 过长`);
  return s;
}

function isTruthyFlag(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function toBit(v, field) {
  if (v === true || v === 1 || v === '1' || v === 'true') return '1';
  if (v === false || v === 0 || v === '0' || v === 'false') return '0';
  throw new HttpError(400, `${field} 只能为布尔值或 0/1`);
}

function markFailed(db, jobId, err) {
  const msg = String((err && err.message) || '转录失败').slice(0, 500);
  try {
    db.prepare("UPDATE ai_jobs SET status = 'failed', error = ?, updated_at = datetime('now','localtime') WHERE id = ?")
      .run(msg, jobId);
  } catch { /* 状态写入失败不应掩盖原始错误 */ }
}

/* ------------------------------ commit 入参校验 ------------------------------ */

function dateField(v, label) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (!isValidDate(s)) throw new HttpError(400, `${label}需为 YYYY-MM-DD 格式`);
  return s;
}

function commitRecordInput(rec) {
  const title = cleanStr(rec.title, 200);
  if (!title) throw new HttpError(400, 'title 不能为空');
  const category = String(rec.category ?? '').trim();
  if (!config.CATEGORIES.includes(category)) throw new HttpError(400, 'category 取值非法');
  return {
    category,
    title,
    exam_item: cleanStr(rec.exam_item, 100),
    visit_date: dateField(rec.visit_date, 'visit_date'),
    hospital: cleanStr(rec.hospital, 100),
    department: cleanStr(rec.department, 100),
    doctor: cleanStr(rec.doctor, 50),
    chief_complaint: cleanStr(rec.chief_complaint, 2000),
    findings: cleanStr(rec.findings, 20000),
    diagnosis: cleanStr(rec.diagnosis, 4000),
    treatment: cleanStr(rec.treatment, 4000),
    notes: cleanStr(rec.notes, 10000),
    next_visit_date: dateField(rec.next_visit_date, 'next_visit_date'),
  };
}

function commitItemsInput(db, rawItems) {
  if (rawItems === undefined || rawItems === null) return [];
  if (!Array.isArray(rawItems)) throw new HttpError(400, 'items 必须为数组');
  return rawItems.map((raw, i) => {
    const it = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (!it) throw new HttpError(400, `items[${i}] 必须为对象`);
    const indicatorRaw = cleanStr(it.indicator_raw, 200);
    if (!indicatorRaw) throw new HttpError(400, `items[${i}].indicator_raw 不能为空`);

    let indicatorId = null;
    if (it.indicator_id !== undefined && it.indicator_id !== null && it.indicator_id !== '') {
      indicatorId = toId(it.indicator_id);
      if (!indicatorId || !db.prepare('SELECT 1 FROM indicators WHERE id = ?').get(indicatorId)) {
        throw new HttpError(400, `items[${i}].indicator_id 非法或字典不存在`);
      }
    }

    const confidence = num(it.confidence, `items[${i}].confidence`);
    if (confidence !== null && (confidence < 0 || confidence > 1)) {
      throw new HttpError(400, `items[${i}].confidence 需在 0~1 之间`);
    }
    const sourcePage = int(it.source_page, `items[${i}].source_page`);
    if (sourcePage !== null && sourcePage < 0) throw new HttpError(400, `items[${i}].source_page 不能为负数`);

    return {
      indicator_raw: indicatorRaw,
      indicator_id: indicatorId,
      value_num: num(it.value_num, `items[${i}].value_num`),
      value_text: cleanStr(it.value_text, 500),
      unit: cleanStr(it.unit, 50),
      ref_low: num(it.ref_low, `items[${i}].ref_low`),
      ref_high: num(it.ref_high, `items[${i}].ref_high`),
      ref_text: cleanStr(it.ref_text, 200),
      flag: pickEnum(it.flag, normalize.FLAGS, `items[${i}].flag`, 'normal'),
      abnormal_note: cleanStr(it.abnormal_note, 500),
      report_date: dateField(it.report_date, `items[${i}].report_date`),
      source_page: sourcePage,
      source_span: jsonStr(it.source_span, `items[${i}].source_span`),
      confidence,
      // confirmed 只能是 0/1（缺省按未确认处理，未确认项不进趋势）
      confirmed: bit(it.confirmed, 0, `items[${i}].confirmed`),
    };
  });
}

function commitCostInput(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'cost 必须为对象或 null');
  const amounts = validateAmounts({
    amount_total: raw.amount_total,
    amount_insurance: raw.amount_insurance,
    amount_self: raw.amount_self,
  });
  if (!amounts.ok) throw new HttpError(400, amounts.error);
  const categoryRaw = raw.category === undefined || raw.category === null || raw.category === '' ? '门诊' : raw.category;
  return {
    pay_date: dateField(raw.pay_date, 'cost.pay_date'),
    hospital: cleanStr(raw.hospital, 100),
    item: cleanStr(raw.item, 200),
    category: pickEnum(categoryRaw, config.COST_CATEGORIES, 'cost.category', '门诊'),
    amount_total: amounts.total,
    amount_insurance: amounts.insurance,
    amount_self: amounts.self,
    pay_method: cleanStr(raw.pay_method, 50),
    invoice_no: cleanStr(raw.invoice_no, 100),
    note: cleanStr(raw.note, 1000),
  };
}

function commitAttachIds(db, payload, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'attach_file_ids 必须为数组');
  const allowed = new Set(payload.file_ids);
  const out = [];
  for (const v of raw) {
    const id = toId(v);
    if (!id) throw new HttpError(400, 'attach_file_ids 含非法 id');
    if (!allowed.has(id)) throw new HttpError(400, `文件 ${id} 不属于该任务`);
    if (!db.prepare('SELECT 1 FROM files WHERE id = ?').get(id)) throw new HttpError(400, `文件 ${id} 不存在`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/* ------------------------------ 问诊入参校验 ------------------------------ */

function resolveConsultRecords(db, user, memberId, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'record_ids 必须为数组');
  const out = [];
  for (const v of raw) {
    const id = toId(v);
    if (!id) throw new HttpError(400, 'record_ids 含非法 id');
    const row = db.prepare('SELECT id, member_id FROM records WHERE id = ?').get(id);
    if (!row || !acl.canRead(db, user, { member_id: row.member_id, record_id: row.id })) throw new HttpError(404, NOT_FOUND);
    if (Number(row.member_id) !== memberId) throw new HttpError(400, '病历不属于该成员');
    if (!out.includes(id)) out.push(id);
  }
  return out.slice(0, MAX_CONSULT_RECORDS);
}

/**
 * 问诊会话的「来源病历」强绑定（ai_chats.record_id，可空）。
 *
 * 存储语义与 record_ids 各自保留：record_ids 是「本轮预选哪几份病历」的数组（落库值不改写），
 * record_id 记录「这个会话是从哪份病历发起的」（供前端展示 / 跳回病历页）。
 * 但两者**同时参与问诊上下文与记录列表计算**——由 consultContextIds 取并集去重，
 * 因此只带 record_id 发起问诊时，模型同样能看到该病历全文（前端上下文条显示「（全文）」）。
 * 口径与 record_ids 一致：不存在 / 不可见统一 404（不泄露存在性）；跨成员 400；非法值 400。
 * 病历被删除时由外键 ON DELETE SET NULL 置空，会话本身保留（并集里自然消失）。
 * @returns {number|null}
 */
function resolveConsultBindRecord(db, user, memberId, raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const id = toId(raw);
  if (!id) throw new HttpError(400, 'record_id 非法');
  const row = db.prepare('SELECT id, member_id FROM records WHERE id = ?').get(id);
  if (!row || !acl.canRead(db, user, { member_id: row.member_id, record_id: row.id })) throw new HttpError(404, NOT_FOUND);
  if (Number(row.member_id) !== memberId) throw new HttpError(400, 'record_id 不属于该成员');
  return id;
}

/* ------------------------------ 路由 ------------------------------ */

const routes = [
  {
    method: 'GET',
    path: '/api/ai/config',
    handler: async (ctx) => {
      // 会回显端点与打码 Key，仅 owner / admin 可读
      acl.requireCap(ctx.user, 'manage_ai_indicators', '仅 owner / admin 可查看 AI 配置');
      return configView(ctx.db);
    },
  },
  {
    method: 'PUT',
    path: '/api/ai/config',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_ai_indicators', '仅 owner / admin 可修改 AI 配置');
      const b = await readJson(ctx.req);
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, '请求体需为 JSON 对象');

      const before = provider.readConfig(ctx.db);
      const writes = [];
      for (const [field, key] of Object.entries(SETTING_FIELDS)) {
        const v = optStr(b[field], field, 200);
        if (v === undefined) continue;
        if (field === 'base' && v && !/^https?:\/\/\S+$/i.test(v)) throw new HttpError(400, 'base 需为 http(s) 地址');
        writes.push([key, v]);
      }
      const keyVal = optStr(b.key, 'key', 500);
      if (keyVal !== undefined) writes.push(['ai_key', keyVal]);
      if (isTruthyFlag(b.clear_key)) writes.push(['ai_key', '']);
      if (b.desensitize !== undefined) writes.push(['ai_desensitize', toBit(b.desensitize, 'desensitize')]);
      // 图像通道开关：send_images / ai_send_images 任一字段名都接受
      const sendImagesRaw = b.send_images !== undefined ? b.send_images : b.ai_send_images;
      if (sendImagesRaw !== undefined) writes.push(['ai_send_images', toBit(sendImagesRaw, 'send_images')]);
      if (!writes.length) throw new HttpError(400, '没有可写入的配置项');

      ctx.db.exec('BEGIN');
      try {
        for (const [k, v] of writes) {
          if (v === '') ctx.db.prepare('DELETE FROM settings WHERE key = ?').run(k);
          else {
            ctx.db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
              .run(k, v);
          }
        }
        ctx.db.exec('COMMIT');
      } catch (e) {
        try { ctx.db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
        throw e;
      }
      // 只记字段名与是否变更，不记 base / key 明文
      const writeMap = new Map(writes);
      log.info('ai_config_change', { changes: [...writeMap].map(([k, v]) => changeRecord(k, v, before)) });
      return configView(ctx.db);
    },
  },
  {
    method: 'POST',
    path: '/api/ai/test',
    handler: async (ctx) => {
      // 允许覆盖 base / key，为避免用已存 Key 向任意地址发请求（密钥外泄），仅 owner / admin 可用
      acl.requireCap(ctx.user, 'manage_ai_indicators', '仅 owner / admin 可测试 AI 连通性');
      const b = await readJson(ctx.req);
      const reply = await provider.chat({
        db: ctx.db,
        messages: [{ role: 'user', content: '连通性测试：请只回复 OK' }],
        purpose: 'transcribe_model',
        base: optStr(b.base, 'base', 200),
        model: optStr(b.model, 'model', 200),
        key: optStr(b.key, 'key', 500),
      });
      // ok / reply 语义不变；追加库内缺失的模型用途中文名（见 missingModels）
      return { ok: true, reply, missing_models: missingModels(ctx.db) };
    },
  },
  {
    method: 'POST',
    path: '/api/ai/jobs',
    handler: async (ctx) => {
      const b = await readJson(ctx.req);
      const memberId = toId(b.member_id);
      if (!memberId) throw new HttpError(400, 'member_id 非法');
      // 先鉴权再查存在性：不可见 404，可见但只读 403
      acl.requireWrite(ctx.db, ctx.user, { member_id: memberId });
      if (!ctx.db.prepare('SELECT 1 FROM members WHERE id = ?').get(memberId)) throw new HttpError(400, '所属成员不存在');

      const rawIds = Array.isArray(b.file_ids) ? b.file_ids : null;
      if (!rawIds || !rawIds.length) throw new HttpError(400, 'file_ids 不能为空');
      const fileIds = [];
      const seen = new Set();
      for (const v of rawIds) {
        const id = toId(v);
        if (!id) throw new HttpError(400, 'file_ids 含非法 id');
        if (seen.has(id)) continue;
        seen.add(id);
        fileIds.push(id);
      }

      const rows = [];
      for (const id of fileIds) {
        const row = ctx.db.prepare(`SELECT ${FILE_COLS} FROM files WHERE id = ?`).get(id);
        if (!row || !acl.canRead(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id })) {
          throw new HttpError(404, NOT_FOUND);
        }
        if (Number(row.member_id) !== memberId) throw new HttpError(400, '文件不属于该成员');
        if (classifyFile(row) === 'other') throw new HttpError(400, '仅支持 PDF 与图片文件参与 AI 识别');
        rows.push(row);
      }

      const cfg = provider.readConfig(ctx.db);
      if (!provider.isConfigured(cfg)) throw new HttpError(400, '尚未配置 AI 服务');

      // 文本型 PDF 快路径：只读磁盘原件，有效文本 ≥ 200 字则直接写入 transcript，无需页图
      const transcript = [];
      const textExtracted = [];
      for (const row of rows) {
        if (classifyFile(row) !== 'pdf') continue;
        const text = await readPdfText(row);
        if (pdftext.hasEnoughText(text)) {
          transcript.push({ file_id: Number(row.id), page: 0, source: 'pdftext', text });
          textExtracted.push(Number(row.id));
        }
      }

      const described = describeFiles(rows, textExtracted);
      const payload = { file_ids: fileIds, text_extracted: textExtracted, desensitize: cfg.desensitize };
      const prog = progressOf(described, transcript);
      const status = prog.complete ? 'done' : 'queued';
      const stage = prog.complete ? 'transcribe' : 'upload';
      const info = ctx.db.prepare(`INSERT INTO ai_jobs(user_id, member_id, status, stage, pages_total, pages_done, payload, transcript, draft, error)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, '{}', '')`)
        .run(ctx.user.id, memberId, status, stage, prog.pages_total, prog.pages_done, JSON.stringify(payload), JSON.stringify(transcript));

      const job = ctx.db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(Number(info.lastInsertRowid));
      const view = jobView(ctx.db, job);
      log.info('ai_job_create', {
        job_id: view.id,
        member_id: memberId,
        file_ids: fileIds.length,
        needs_pages: described.filter((f) => f.needs_pages).length,
        text_extracted: textExtracted.length,
        status: view.status,
        stage: view.stage,
      });
      ctx.status = 201;
      return { id: view.id, status: view.status, stage: view.stage, pages_total: view.pages_total, files: view.files };
    },
  },
  {
    method: 'GET',
    path: '/api/ai/jobs/:id',
    handler: async (ctx) => jobView(ctx.db, loadJob(ctx.db, ctx.user, ctx.params.id)),
  },
  {
    method: 'POST',
    path: '/api/ai/jobs/:id/pages',
    handler: async (ctx) => {
      const job = loadJob(ctx.db, ctx.user, ctx.params.id);
      const b = await readJsonBig(ctx.req);

      // 图像通道开关：图片像素无法在服务端脱敏，用户可整体关闭（见文件头注释）
      const cfg = provider.readConfig(ctx.db);
      if (!cfg.send_images) {
        throw new HttpError(400, '已禁用发送原件图像，请使用文本型 PDF 快路径或手工录入');
      }
      // 无内置默认模型：未填识别模型直接 400，不建/不改任务状态，也不发请求
      provider.ensureModel(cfg, 'transcribe_model');

      const fileId = toId(b.file_id);
      if (!fileId) throw new HttpError(400, 'file_id 非法');
      const payload = readPayload(job);
      const target = jobFiles(ctx.db, payload).find((f) => Number(f.row.id) === fileId);
      if (!target) throw new HttpError(404, NOT_FOUND);

      const page = Number(b.page);
      if (!Number.isInteger(page) || page < 1) throw new HttpError(400, 'page 必须为正整数');
      if (target.kind === 'image' && page !== 1) throw new HttpError(400, '图片文件只有 1 页');
      if (target.page_count > 0 && page > target.page_count) {
        throw new HttpError(400, `page 超出范围（1..${target.page_count}）`);
      }
      // 校验 + 解码只在内存；页图不落盘、不入库
      const image = transcribe.decodeImage(b.image_b64);

      const session = sessionFor(ctx.db, job, payload);
      let text;
      const t0 = Date.now();
      try {
        text = await transcribe.runGated(job.id, () => transcribe.transcribePage({
          db: ctx.db,
          image,
          page,
          context: target.row.original_name,
          session,
        }));
        log.info('ai_page_transcribed', {
          job_id: job.id, file_id: fileId, page, chars: String(text).length,
          ms: Date.now() - t0, model: cfg.transcribe_model, status: 'ok',
        });
      } catch (e) {
        markFailed(ctx.db, job.id, e);
        log.error('ai_page_transcribe_failed', {
          job_id: job.id, file_id: fileId, page, ms: Date.now() - t0,
          model: cfg.transcribe_model, status: 'error',
          reason: String((e && e.message) || e || '').slice(0, 300),
        });
        throw e;
      }

      // 读-改-写必须同步完成（无 await），避免并发页提交互相覆盖 transcript
      const fresh = ctx.db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(job.id);
      if (!fresh) throw new HttpError(404, NOT_FOUND);
      const transcript = readTranscript(fresh);
      const entry = { file_id: fileId, page, source: 'vision', text };
      const i = transcript.findIndex((e) => e.file_id === fileId && e.page === page);
      if (i >= 0) transcript[i] = entry; else transcript.push(entry);
      const prog = progressOf(jobFiles(ctx.db, readPayload(fresh)), transcript);
      const status = prog.complete ? 'done' : 'running';
      ctx.db.prepare(`UPDATE ai_jobs
        SET status = ?, stage = 'transcribe', pages_total = ?, pages_done = ?, transcript = ?, error = '', updated_at = datetime('now','localtime')
        WHERE id = ?`)
        .run(status, prog.pages_total, prog.pages_done, JSON.stringify(transcript), job.id);

      return { ok: true, file_id: fileId, page, chars: String(text).length };
    },
  },
  {
    method: 'POST',
    path: '/api/ai/jobs/:id/extract',
    handler: async (ctx) => {
      const job = loadJob(ctx.db, ctx.user, ctx.params.id);
      const draft = parseJson(job.draft, {});
      if (draft && draft.committed) throw new HttpError(409, '该任务已入库，无法重新抽取');

      const pages = extract.toPages(readTranscript(job));
      if (!pages.length) throw new HttpError(400, '尚无转录文本，无法抽取');

      const payload = readPayload(job);
      const session = sessionFor(ctx.db, job, payload);
      const dictionary = extract.loadDictionary(ctx.db);
      const cfg = provider.readConfig(ctx.db);
      // 无内置默认模型：未填抽取模型直接 400，且赶在把任务置 running 之前，避免留下半成品状态
      provider.ensureModel(cfg, 'extract_model');

      ctx.db.prepare("UPDATE ai_jobs SET stage = 'extract', status = 'running', error = '', updated_at = datetime('now','localtime') WHERE id = ?")
        .run(job.id);

      let out;
      const t0 = Date.now();
      try {
        // 只发转录文本 + 字典，抽取段禁止看图（v2 §6.2）
        out = await extract.extractAndNormalize({ db: ctx.db, pages, dictionary, session });
        const stats = out.stats || {};
        log.info('ai_extract', {
          job_id: job.id,
          pages: pages.length,
          prompt_chars: out.prompt_chars,
          truncated: !!out.truncated,
          items: out.items.length,
          matched: stats.matched || 0,
          span_ok: stats.span_ok || 0,
          ms: Date.now() - t0,
          model: cfg.extract_model,
          status: 'ok',
        });
      } catch (e) {
        markFailed(ctx.db, job.id, e);
        log.error('ai_extract_failed', {
          job_id: job.id, pages: pages.length, ms: Date.now() - t0,
          model: cfg.extract_model, status: 'error',
          reason: String((e && e.message) || e || '').slice(0, 300),
        });
        throw e;
      }

      ctx.db.prepare("UPDATE ai_jobs SET stage = 'normalize', updated_at = datetime('now','localtime') WHERE id = ?").run(job.id);

      const newDraft = {
        record: out.record,
        items: out.items,
        cost: out.cost,
        stats: out.stats,
        confidence: out.confidence,
        model: cfg.extract_model,
        pages: pages.map((p) => p.page),
        // transcript 超 30000 字时提示词被截断：前端需提示「内容过长，仅抽取了前 N 字」
        truncated: out.truncated === true,
        original_chars: out.original_chars,
        prompt_chars: out.prompt_chars,
        extracted_at: new Date().toISOString(),
        committed: false,
      };
      ctx.db.prepare("UPDATE ai_jobs SET draft = ?, stage = 'ready', status = 'done', error = '', updated_at = datetime('now','localtime') WHERE id = ?")
        .run(JSON.stringify(newDraft), job.id);

      return jobView(ctx.db, ctx.db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(job.id));
    },
  },
  {
    method: 'POST',
    path: '/api/ai/jobs/:id/commit',
    handler: async (ctx) => {
      const t0 = Date.now();
      const job = loadJob(ctx.db, ctx.user, ctx.params.id);
      const b = await readJson(ctx.req);
      const draft = parseJson(job.draft, {});
      if (draft && draft.committed) throw new HttpError(409, '该任务已入库，请勿重复提交');

      const memberId = Number(job.member_id);
      if (!memberId || !ctx.db.prepare('SELECT 1 FROM members WHERE id = ?').get(memberId)) {
        throw new HttpError(400, '任务关联成员不存在');
      }
      // 入库是写操作：不可见 404，可见但只读 403
      acl.requireWrite(ctx.db, ctx.user, { member_id: memberId });

      const rec = b && b.record && typeof b.record === 'object' && !Array.isArray(b.record) ? b.record : null;
      if (!rec) throw new HttpError(400, 'record 不能为空');
      if (rec.member_id !== undefined && rec.member_id !== null && toId(rec.member_id) !== memberId) {
        throw new HttpError(400, 'member_id 与任务成员不一致');
      }

      const payload = readPayload(job);
      const record = commitRecordInput(rec);
      const items = commitItemsInput(ctx.db, b.items);
      const cost = commitCostInput(b.cost);
      const attachIds = commitAttachIds(ctx.db, payload, b.attach_file_ids);
      // ai_confidence 取 draft 置信度（未抽取 / 无指标时为 NULL，不写成 0）
      const draftConfidence = draft && typeof draft === 'object' ? draft.confidence : undefined;
      const aiConfidence = draftConfidence !== null && draftConfidence !== undefined && Number.isFinite(Number(draftConfidence))
        ? Number(draftConfidence)
        : null;

      ctx.db.exec('BEGIN');
      try {
        // E1：AI 入库一律默认「待核对」(verified=0)；请求体里的 verified 一律忽略，不接受前端覆盖
        const info = ctx.db.prepare(`INSERT INTO records(member_id, category, title, visit_date, hospital, doctor, chief_complaint,
            findings, diagnosis, treatment, notes, next_visit_date, department, exam_item, source, ai_confidence, verified)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(memberId, record.category, record.title, record.visit_date, record.hospital, record.doctor, record.chief_complaint,
            record.findings, record.diagnosis, record.treatment, record.notes, record.next_visit_date, record.department,
            record.exam_item, 'ai', aiConfidence, 0);
        const recordId = Number(info.lastInsertRowid);

        const itemIds = [];
        let confirmedCount = 0;
        const insItem = ctx.db.prepare(`INSERT INTO lab_results(record_id, member_id, indicator_raw, indicator_id, value_num, value_text,
            unit, ref_low, ref_high, ref_text, flag, abnormal_note, report_date, source_page, source_span, confidence, confirmed)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const it of items) {
          const r = insItem.run(recordId, memberId, it.indicator_raw, it.indicator_id, it.value_num, it.value_text,
            it.unit, it.ref_low, it.ref_high, it.ref_text, it.flag, it.abnormal_note, it.report_date,
            it.source_page, it.source_span, it.confidence, it.confirmed);
          const id = Number(r.lastInsertRowid);
          itemIds.push(id);
          if (it.confirmed === 1) confirmedCount++;
          fts.syncDoc(ctx.db, 'indicator', id);
        }

        let costId = null;
        if (cost) {
          const r = ctx.db.prepare(`INSERT INTO costs(member_id, record_id, pay_date, hospital, item, category,
              amount_total, amount_insurance, amount_self, pay_method, invoice_no, note)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(memberId, recordId, cost.pay_date, cost.hospital, cost.item, cost.category,
              cost.amount_total, cost.amount_insurance, cost.amount_self, cost.pay_method, cost.invoice_no, cost.note);
          costId = Number(r.lastInsertRowid);
          fts.syncDoc(ctx.db, 'cost', costId);
        }

        for (const fid of attachIds) {
          ctx.db.prepare('UPDATE files SET record_id = ? WHERE id = ?').run(recordId, fid);
          fts.syncDoc(ctx.db, 'file', fid);
        }
        fts.syncDoc(ctx.db, 'record', recordId);

        writeAudit(ctx.db, {
          user_id: ctx.user.id, action: 'verify', resource_type: 'record', resource_id: recordId, ip: ctx.ip,
          detail: {
            op: 'ai_commit', job_id: job.id, items: itemIds.length, confirmed: confirmedCount,
            cost: costId ? 1 : 0, files: attachIds.length,
          },
        });

        const newDraft = {
          ...(draft && typeof draft === 'object' ? draft : {}),
          committed: true,
          record_id: recordId,
          item_ids: itemIds,
          cost_id: costId,
          attached_file_ids: attachIds,
          committed_by: ctx.user.id,
          committed_at: new Date().toISOString(),
        };
        ctx.db.prepare("UPDATE ai_jobs SET draft = ?, stage = 'ready', status = 'done', error = '', updated_at = datetime('now','localtime') WHERE id = ?")
          .run(JSON.stringify(newDraft), job.id);

        ctx.db.exec('COMMIT');
        log.info('ai_commit', {
          job_id: job.id,
          record_id: recordId,
          items: itemIds.length,
          confirmed: confirmedCount,
          cost: costId ? 1 : 0,
          files: attachIds.length,
          ms: Date.now() - t0,
        });
        ctx.status = 201;
        return {
          ok: true,
          job_id: job.id,
          record_id: recordId,
          item_ids: itemIds,
          confirmed_items: confirmedCount,
          cost_id: costId,
          attached_file_ids: attachIds,
          ai_confidence: aiConfidence,
        };
      } catch (e) {
        try { ctx.db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
        throw e;
      }
    },
  },
  {
    method: 'POST',
    path: '/api/ai/jobs/:id/retry',
    handler: async (ctx) => {
      const job = loadJob(ctx.db, ctx.user, ctx.params.id);
      const b = await readJson(ctx.req);
      let stage = null;
      if (b && b.stage !== undefined && b.stage !== null && b.stage !== '') {
        stage = String(b.stage);
        if (!STAGES.includes(stage)) throw new HttpError(400, 'stage 取值非法');
      }
      const payload = readPayload(job);
      const prog = progressOf(jobFiles(ctx.db, payload), readTranscript(job));
      // transcript 保留；页图已全部转录完则直接回到 done，否则回到 queued 等客户端补交页图
      const status = prog.complete ? 'done' : 'queued';
      const nextStage = stage || (prog.complete ? 'transcribe' : 'upload');
      ctx.db.prepare(`UPDATE ai_jobs
        SET status = ?, stage = ?, error = '', pages_total = ?, pages_done = ?, updated_at = datetime('now','localtime')
        WHERE id = ?`)
        .run(status, nextStage, prog.pages_total, prog.pages_done, job.id);
      return jobView(ctx.db, ctx.db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(job.id));
    },
  },

  /* ------------------------- AI 问诊（P15） ------------------------- */
  {
    method: 'POST',
    path: '/api/ai/consult',
    handler: async (ctx) => {
      // 问诊会写 ai_chats / ai_messages，viewer 只读角色禁止提问
      if (ctx.user.role === 'viewer') throw new HttpError(403, '当前账号为只读角色，无法发起 AI 问诊');
      const b = await readJson(ctx.req);
      if (typeof b.message !== 'string') throw new HttpError(400, 'message 必须为字符串');
      const question = b.message.trim();
      if (!question) throw new HttpError(400, 'message 不能为空');
      if (question.length > consult.QUESTION_MAX) {
        throw new HttpError(400, `message 过长（最多 ${consult.QUESTION_MAX} 字）`);
      }

      const cfg = provider.readConfig(ctx.db);
      if (!provider.isConfigured(cfg)) throw new HttpError(400, '尚未配置 AI 服务');
      // 无内置默认模型：未填问诊模型直接 400（赶在建会话之前，SSE 分支也能正常回 JSON 错误）
      provider.ensureModel(cfg, 'consult_model');

      let chat;
      const chatId = toId(b.chat_id);
      const created = !chatId;
      if (chatId) {
        chat = ctx.db.prepare('SELECT * FROM ai_chats WHERE id = ?').get(chatId);
        if (!chat) throw new HttpError(404, NOT_FOUND);
        acl.requireRead(ctx.db, ctx.user, { member_id: chat.member_id });
      } else {
        const memberId = toId(b.member_id);
        if (!memberId) throw new HttpError(400, 'member_id 非法');
        acl.requireRead(ctx.db, ctx.user, { member_id: memberId });
        if (!ctx.db.prepare('SELECT 1 FROM members WHERE id = ?').get(memberId)) throw new HttpError(404, NOT_FOUND);
        const recordIds = resolveConsultRecords(ctx.db, ctx.user, memberId, b.record_ids);
        // record_id：从病历页发起问诊时的来源绑定（可空；不改 record_ids 落库值，但参与下面的上下文并集）
        const bindRecordId = resolveConsultBindRecord(ctx.db, ctx.user, memberId, b.record_id);
        const info = ctx.db.prepare("INSERT INTO ai_chats(member_id, title, record_ids, record_id, kind) VALUES(?, ?, ?, ?, 'chat')")
          .run(memberId, question.slice(0, 30), JSON.stringify(recordIds), bindRecordId);
        chat = ctx.db.prepare('SELECT * FROM ai_chats WHERE id = ?').get(Number(info.lastInsertRowid));
      }
      // 本次新建的会话若最终没落任何消息（模型失败），不留在列表里
      const dropEmptyChat = () => {
        if (!created) return;
        try { ctx.db.prepare('DELETE FROM ai_chats WHERE id = ?').run(chat.id); } catch { /* 忽略 */ }
      };

      // 上下文病历 = record_ids ∪ 来源绑定 record_id（见 consultContextIds）；新建与续聊（chat_id）两条路径共用
      const ctxInfo = consult.buildContext(ctx.db, { memberId: chat.member_id, recordIds: consultContextIds(chat) });
      const history = consult.loadHistory(ctx.db, chat.id);
      const messages = prompts.buildConsultMessages({ context: ctxInfo.text, history, question });
      const session = desensitize.createSession({ names: memberNames(ctx.db), enabled: cfg.desensitize });
      const masked = desensitize.maskMessages(session, messages);

      const persist = (reply) => {
        ctx.db.prepare('INSERT INTO ai_messages(chat_id, role, content) VALUES(?,?,?)').run(chat.id, 'user', question);
        const ai = ctx.db.prepare('INSERT INTO ai_messages(chat_id, role, content) VALUES(?,?,?)').run(chat.id, 'assistant', reply);
        ctx.db.prepare("UPDATE ai_chats SET updated_at = datetime('now','localtime') WHERE id = ?").run(chat.id);
        return Number(ai.lastInsertRowid);
      };

      if (!isTruthyFlag(b.stream)) {
        let raw;
        let reply;
        let messageId;
        try {
          raw = await provider.chat({ db: ctx.db, messages: masked, purpose: 'consult_model' });
          reply = desensitize.unmaskText(session, raw);
          messageId = persist(reply);
        } catch (e) {
          dropEmptyChat();
          throw e;
        }
        return {
          chat_id: chat.id,
          record_id: chat.record_id ?? null,
          reply,
          message_id: messageId,
          context_truncated: ctxInfo.truncated,
          context_chars: ctxInfo.chars,
        };
      }

      /* ---- SSE 流式 ---- */
      const res = ctx.res;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      });
      const send = (obj) => {
        if (res.writableEnded) return;
        try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* 连接已断 */ }
      };
      send({ chat_id: chat.id, record_id: chat.record_id ?? null, context_truncated: ctxInfo.truncated, context_chars: ctxInfo.chars });

      let closed = false;
      const ctrl = new AbortController();
      res.on('close', () => { if (!res.writableEnded) { closed = true; ctrl.abort(); } });
      const unmasker = desensitize.createStreamUnmasker(session);

      let full = '';
      try {
        full = await provider.chatStream({
          db: ctx.db,
          messages: masked,
          purpose: 'consult_model',
          signal: ctrl.signal,
          onDelta: (d) => {
            const out = unmasker.push(d);
            if (out && !closed) send({ delta: out });
          },
        });
      } catch (e) {
        send({ error: String((e && e.message) || 'AI 回答失败') });
        dropEmptyChat();
        try { res.end(); } catch { /* 忽略 */ }
        return undefined;
      }
      const tail = unmasker.flush();
      if (tail && !closed) send({ delta: tail });

      const reply = desensitize.unmaskText(session, full);
      try {
        persist(reply);
      } catch (e) {
        send({ error: `回答保存失败：${String((e && e.message) || '')}` });
        dropEmptyChat();
        try { res.end(); } catch { /* 忽略 */ }
        return undefined;
      }
      send({ done: true });
      try { res.end(); } catch { /* 忽略 */ }
      return undefined;
    },
  },
  {
    method: 'GET',
    path: '/api/ai/chats',
    handler: async (ctx) => {
      const scope = acl.grantScope(ctx.user, 'c.member_id', null);
      const where = [scope.sql];
      const args = [...scope.args];
      const memberId = toId(ctx.u.searchParams.get('member_id'));
      if (memberId) { where.push('c.member_id = ?'); args.push(memberId); }
      const rows = ctx.db.prepare(`SELECT c.*, m.name AS member_name,
          (SELECT COUNT(*) FROM ai_messages x WHERE x.chat_id = c.id) AS message_count
        FROM ai_chats c JOIN members m ON m.id = c.member_id
        WHERE ${where.join(' AND ')}
        ORDER BY c.updated_at DESC, c.id DESC LIMIT 200`).all(...args);
      // 列表只回传存储值：record_id = 会话的来源病历（可空）；record_ids = 预选数组（两者并集口径只用于详情 records 与上下文）
      return rows.map((c) => ({ ...c, record_ids: parseIdList(c.record_ids), record_id: c.record_id ?? null }));
    },
  },
  {
    method: 'GET',
    path: '/api/ai/chats/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const chat = id
        ? ctx.db.prepare('SELECT c.*, m.name AS member_name FROM ai_chats c JOIN members m ON m.id = c.member_id WHERE c.id = ?').get(id)
        : null;
      if (!chat) throw new HttpError(404, NOT_FOUND);
      acl.requireRead(ctx.db, ctx.user, { member_id: chat.member_id });
      // 记录列表与上下文口径完全一致：ids 取 record_ids ∪ 来源绑定 record_id（去重），
      // 且同样按 chat.member_id 过滤（病历改挂到别的成员后不再出现在本会话里，见 consult.buildContext 的 AND member_id）
      const contextIds = consultContextIds(chat);
      const messages = ctx.db.prepare('SELECT id, role, content, created_at FROM ai_messages WHERE chat_id = ? ORDER BY id').all(id);
      const records = contextIds.length
        ? ctx.db.prepare(`SELECT id, title, visit_date, category FROM records
          WHERE id IN (${contextIds.map(() => '?').join(',')}) AND member_id = ?`).all(...contextIds, chat.member_id)
        : [];
      // record_id = 来源病历（可空，随病历删除变 NULL）；record_ids 仍回传原始存储值（不并集膨胀）
      return { chat: { ...chat, record_ids: parseIdList(chat.record_ids), record_id: chat.record_id ?? null }, messages, records };
    },
  },
  {
    method: 'DELETE',
    path: '/api/ai/chats/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const chat = id ? ctx.db.prepare('SELECT * FROM ai_chats WHERE id = ?').get(id) : null;
      if (!chat) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: chat.member_id });   // 不可见 404 / 只读 403
      const count = Number(ctx.db.prepare('SELECT COUNT(*) AS c FROM ai_messages WHERE chat_id = ?').get(id).c);
      ctx.db.prepare('DELETE FROM ai_chats WHERE id = ?').run(id);        // ai_messages 由外键级联删除
      return { ok: true, deleted_messages: count };
    },
  },
];

module.exports = { routes };
