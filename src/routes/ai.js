'use strict';
/**
 * AI 识别任务路由（v2 §5.4 / §6.1）。
 *
 * 本轮（M2a）范围：AI 配置、连通性测试、任务创建 / 查询、页图提交转录、任务重试。
 * 抽取 / 归一 / span 校验 / commit 入库 / 问诊属于 M2b，本文件不提供对应路由。
 *
 * 密钥红线（v2 §10.8）：端点与 Key 只存 settings，本文件不写任何端点或密钥常量；
 * Key 读取后仅用于调用 provider，响应里只回打码值。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { HttpError, readJson, readJsonBig, toId } = require('../http');
const acl = require('../acl');
const provider = require('../ai/provider');
const desensitize = require('../ai/desensitize');
const pdftext = require('../ai/pdftext');
const transcribe = require('../ai/transcribe');

const NOT_FOUND = '资源不存在';
const STAGES = ['upload', 'transcribe', 'extract', 'normalize', 'ready'];
const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];
/** 文本型 PDF 快路径只读上限：超大文件不进内存，按扫描件处理 */
const MAX_PDF_BYTES = 64 * 1024 * 1024;
/** 脱敏映射（内存）最多保留的 job 数，超出按最早创建淘汰 */
const MAX_SESSIONS = 50;

const SETTING_FIELDS = {
  base: 'ai_base',
  transcribe_model: 'ai_transcribe_model',
  extract_model: 'ai_extract_model',
  consult_model: 'ai_consult_model',
};

const FILE_COLS = 'id, member_id, record_id, stored_name, original_name, mime_type, size, page_count';

/* ------------------------------ 通用小工具 ------------------------------ */

function parseJson(raw, fallback) {
  try {
    const v = JSON.parse(String(raw || ''));
    return v === null || v === undefined ? fallback : v;
  } catch { return fallback; }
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
  const names = db.prepare("SELECT name FROM members WHERE name != ''").all().map((r) => r.name);
  const session = desensitize.createSession({ names, enabled: payload.desensitize });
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
  };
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

/* ------------------------------ 路由 ------------------------------ */

const routes = [
  {
    method: 'GET',
    path: '/api/ai/config',
    handler: async (ctx) => configView(ctx.db),
  },
  {
    method: 'PUT',
    path: '/api/ai/config',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_ai_indicators', '仅 owner / admin 可修改 AI 配置');
      const b = await readJson(ctx.req);
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, '请求体需为 JSON 对象');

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
      return { ok: true, reply };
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

      const payload = { file_ids: fileIds, text_extracted: textExtracted, desensitize: cfg.desensitize };
      const prog = progressOf(describeFiles(rows, textExtracted), transcript);
      const status = prog.complete ? 'done' : 'queued';
      const stage = prog.complete ? 'transcribe' : 'upload';
      const info = ctx.db.prepare(`INSERT INTO ai_jobs(user_id, member_id, status, stage, pages_total, pages_done, payload, transcript, draft, error)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, '{}', '')`)
        .run(ctx.user.id, memberId, status, stage, prog.pages_total, prog.pages_done, JSON.stringify(payload), JSON.stringify(transcript));

      const job = ctx.db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(Number(info.lastInsertRowid));
      const view = jobView(ctx.db, job);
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
      try {
        text = await transcribe.runGated(job.id, () => transcribe.transcribePage({
          db: ctx.db,
          image,
          page,
          context: target.row.original_name,
          session,
        }));
      } catch (e) {
        markFailed(ctx.db, job.id, e);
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
];

module.exports = { routes };
