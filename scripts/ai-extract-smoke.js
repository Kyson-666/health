'use strict';
/**
 * AI 抽取 + 归一 + commit 真机冒烟（M2b / M2c）。
 *
 * 用法：node scripts/ai-extract-smoke.js
 *
 * 行为：
 *   1. 从**仓库之外**的 ai.env 读取 AI_BASE / AI_KEY（默认 C:/Users/19625/AppData/Local/Temp/health-proto/ai.env，
 *      可用 AI_ENV_FILE 覆盖；该文件禁止 add / commit）
 *   2. 临时 DATA_DIR 起进程内服务 → setup owner → PUT /api/ai/config
 *      （服务端**已无内置默认模型**，必须用 AI_SMOKE_TRANSCRIBE_MODEL / AI_SMOKE_EXTRACT_MODEL 指定，
 *       否则脚本在启动前就退出——空模型调用会被服务端 400「未配置 xx 模型」拦下）
 *   3. **连续两轮**完整跑：建成员 + 病历 → 上传仿真报告图 → 建任务 → 提交页图（转录）→ 抽取 → 归一 → commit，
 *      每轮打印耗时与关键统计；两轮都必须成功
 *
 * 输出中**禁止**出现端点 URL 与 Key 明文（所有打印内容统一走 redact）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ENV_FILE = process.env.AI_ENV_FILE || 'C:/Users/19625/AppData/Local/Temp/health-proto/ai.env';
const IMAGE = process.env.AI_SMOKE_IMAGE || 'C:/Users/19625/AppData/Local/Temp/health-proto/fake-report.png';
/** 服务端无内置默认模型：模型 ID 必须由冒烟环境变量显式给出（未给 = 直接失败退出，不静默用默认值） */
const TRANSCRIBE_MODEL = String(process.env.AI_SMOKE_TRANSCRIBE_MODEL || '').trim();
const EXTRACT_MODEL = String(process.env.AI_SMOKE_EXTRACT_MODEL || '').trim();
const ROUNDS = Number(process.env.AI_SMOKE_ROUNDS) > 0 ? Number(process.env.AI_SMOKE_ROUNDS) : 2;
const PW = 'password123';

/* ------------------------------ env ------------------------------ */

function readEnvFile(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const envVars = readEnvFile(ENV_FILE);
const AI_BASE = String(envVars.AI_BASE || '').trim();
const AI_KEY = String(envVars.AI_KEY || '').trim();
if (!AI_BASE || !AI_KEY) {
  console.error(`[冒烟] ${ENV_FILE} 缺少 AI_BASE / AI_KEY`);
  process.exit(1);
}
if (!TRANSCRIBE_MODEL || !EXTRACT_MODEL) {
  // 服务端不再内置默认模型（避免调用错误 / 用户设置不生效），冒烟必须自己指定
  console.error('[冒烟] 服务端无内置默认模型：请设置 AI_SMOKE_TRANSCRIBE_MODEL 与 AI_SMOKE_EXTRACT_MODEL');
  process.exit(1);
}

/** 打印前脱敏：端点与 Key 一律替换成 [REDACTED] */
function redact(s) {
  let out = String(s);
  for (const secret of [AI_BASE, AI_KEY, AI_BASE.replace(/\/+$/, '')]) {
    if (secret && secret.length > 4) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function say(...args) {
  console.log(redact(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')));
}

/* ------------------------------ 服务 ------------------------------ */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fhv-ai-extract-smoke-'));
process.env.DATA_DIR = tmpDir;                       // 必须在 require src/* 之前设置

const config = require('../src/config');
const dbLayer = require('../src/db');
const { handle } = require('../src/routes');
const { sendJSON } = require('../src/http');

function makeClient(baseUrl) {
  const jar = new Map();
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  async function json(method, urlPath, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    const ck = cookieHeader();
    if (ck) headers.cookie = ck;
    let body;
    if (opts.body !== undefined) {
      if (Buffer.isBuffer(opts.body)) {
        body = opts.body;
      } else {
        body = JSON.stringify(opts.body);
        if (!headers['content-type']) headers['content-type'] = 'application/json';
      }
    }
    const res = await fetch(baseUrl + urlPath, { method, headers, body });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const [pair, ...attrs] = c.split(';');
      const i = pair.indexOf('=');
      if (i <= 0) continue;
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const maxAgeAttr = attrs.find((a) => /^\s*max-age\s*=/i.test(a));
      const maxAge = maxAgeAttr ? Number(maxAgeAttr.split('=')[1]) : null;
      if (value === '' || (maxAge !== null && maxAge <= 0)) jar.delete(name);
      else jar.set(name, value);
    }
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = text; } }
    return { status: res.status, data, text };
  }
  return { json };
}

function must(res, expect, label) {
  if (res.status !== expect) throw new Error(`${label} 期望 ${expect}，实际 ${res.status}：${res.text}`);
  return res.data;
}

function listFiles(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}

/* ------------------------------ 单轮 ------------------------------ */

async function runRound(client, db, roundNo, imageBuf) {
  const tag = `[第${roundNo}轮]`;

  const member = must(await client.json('POST', '/api/members', {
    body: { name: `冒烟成员${roundNo}`, gender: '女', birth_date: '1990-01-01', relationship: '本人' },
  }), 201, 'POST /api/members');
  const record = must(await client.json('POST', '/api/records', {
    body: { member_id: member.id, category: '检查报告', title: `仿真检验报告${roundNo}`, visit_date: '2026-03-15' },
  }), 201, 'POST /api/records');

  const qs = new URLSearchParams({
    member_id: String(member.id), record_id: String(record.id), doc_kind: '报告', page_count: '1',
  });
  const file = must(await client.json('POST', `/api/upload?${qs.toString()}`, {
    body: imageBuf,
    headers: { 'x-file-name': encodeURIComponent(`fake-report-${roundNo}.png`), 'content-type': 'image/png' },
  }), 201, 'POST /api/upload');

  const job = must(await client.json('POST', '/api/ai/jobs', {
    body: { member_id: member.id, file_ids: [file.id] },
  }), 201, 'POST /api/ai/jobs');
  say(`${tag} 成员/病历/附件/任务: member_id=${member.id} record_id=${record.id} file_id=${file.id} job_id=${job.id}`);

  /* ---- 转录 ---- */
  const t0 = Date.now();
  const page = await client.json('POST', `/api/ai/jobs/${job.id}/pages`, {
    body: { file_id: file.id, page: 1, image_b64: imageBuf.toString('base64') },
  });
  const transcribeMs = Date.now() - t0;
  if (page.status !== 200) {
    const failed = await client.json('GET', `/api/ai/jobs/${job.id}`);
    say(`${tag} 转录失败: status=${page.status} error=${page.text} job=${failed.data && failed.data.status}/${failed.data && failed.data.error}`);
    return { ok: false, round: roundNo, stage: 'transcribe', transcribe_ms: transcribeMs };
  }
  say(`${tag} 转录完成: chars=${page.data.chars} 耗时=${transcribeMs} ms`);

  /* ---- 抽取 + 归一 ---- */
  const t1 = Date.now();
  const ex = await client.json('POST', `/api/ai/jobs/${job.id}/extract`, { body: {} });
  const extractMs = Date.now() - t1;
  if (ex.status !== 200) {
    const failed = await client.json('GET', `/api/ai/jobs/${job.id}`);
    say(`${tag} 抽取失败: status=${ex.status} error=${ex.text} job=${failed.data && failed.data.status}/${failed.data && failed.data.error}`);
    return { ok: false, round: roundNo, stage: 'extract', transcribe_ms: transcribeMs, extract_ms: extractMs };
  }

  const draft = ex.data.draft;
  const stats = draft.stats || {};
  say(`${tag} 抽取完成: stage=${ex.data.stage} status=${ex.data.status} model=${draft.model} 耗时=${extractMs} ms`
    + ` truncated=${draft.truncated} original_chars=${draft.original_chars}`);
  say(`${tag} items 数量: ${stats.items_total}；归一命中/未命中: ${stats.matched}/${stats.unmatched}；`
    + `span 通过/失败: ${stats.span_ok}/${stats.span_failed}；数值一致性: 检查 ${stats.value_checked} 不一致 ${stats.value_inconsistent}；`
    + `缺字段 ${stats.missing_fields}；待确认 ${stats.needs_review}`);
  say(`${tag} 置信度分档: 绿=${stats.confidence && stats.confidence.green} 黄=${stats.confidence && stats.confidence.yellow} `
    + `红=${stats.confidence && stats.confidence.red} 平均=${stats.avg_confidence}`);
  say(`${tag} cost 识别: ${draft.cost ? JSON.stringify(draft.cost) : 'null'}`);
  const rec = draft.record || {};
  say(`${tag} 草稿: title=${rec.title} category=${rec.category} exam_item=${rec.exam_item} visit_date=${rec.visit_date} `
    + `hospital=${rec.hospital} department=${rec.department} doctor=${rec.doctor}`);
  say(`${tag} 草稿: diagnosis=${String(rec.diagnosis || '').slice(0, 80)}`);
  say(`${tag} 草稿: abnormal_summary=${String(rec.abnormal_summary || '').slice(0, 120)}`);
  console.log(`${tag} items 明细（raw_name | 字典命中 | 值 | flag | 置信度 | 待确认 | 问题）:`);
  for (const it of draft.items || []) {
    console.log(`    ${it.raw_name || '(缺名称)'} | ${it.indicator_name || '未命中'} | ${it.value} | ${it.flag} | ${it.confidence} | ${it.needs_review ? '是' : '否'} | ${(it.issues || []).join(',') || '-'}`);
  }

  /* ---- commit（字段完整的条目才提交；span / 数值校验未通过的保持未确认） ---- */
  const items = (draft.items || []).filter((it) => it.raw_name && it.value);
  const body = {
    record: {
      category: rec.category, title: rec.title, exam_item: rec.exam_item, visit_date: rec.visit_date,
      hospital: rec.hospital, department: rec.department, doctor: rec.doctor,
      chief_complaint: rec.chief_complaint, findings: rec.findings, diagnosis: rec.diagnosis,
      treatment: rec.treatment, notes: rec.notes, next_visit_date: rec.next_visit_date,
    },
    items: items.map((it) => ({
      indicator_raw: it.raw_name,
      indicator_id: it.indicator_id,
      value_num: it.value_num,
      value_text: it.value_text,
      unit: it.unit,
      ref_low: it.ref_low,
      ref_high: it.ref_high,
      ref_text: it.ref_text,
      flag: it.flag,
      abnormal_note: it.abnormal_note,
      report_date: it.report_date,
      source_page: it.page,
      source_span: it.span,
      confidence: it.confidence,
      confirmed: it.needs_review ? 0 : 1,
    })),
    cost: draft.cost && draft.cost.valid
      ? {
        pay_date: draft.cost.pay_date || rec.visit_date || '',
        hospital: draft.cost.hospital || rec.hospital || '',
        item: draft.cost.item || rec.exam_item || '检查费',
        category: draft.cost.category || '检查',
        amount_total: draft.cost.amount_total,
        amount_insurance: draft.cost.amount_insurance,
        amount_self: draft.cost.amount_self,
      }
      : null,
    attach_file_ids: [file.id],
  };

  const before = listFiles(tmpDir);
  const cm = await client.json('POST', `/api/ai/jobs/${job.id}/commit`, { body });
  if (cm.status !== 201) {
    say(`${tag} commit 失败: status=${cm.status} error=${cm.text}`);
    return { ok: false, round: roundNo, stage: 'commit', transcribe_ms: transcribeMs, extract_ms: extractMs };
  }
  const out = cm.data;
  say(`${tag} commit: record_id=${out.record_id} items=${out.item_ids.length} confirmed=${out.confirmed_items} `
    + `cost_id=${out.cost_id} files=${JSON.stringify(out.attached_file_ids)} ai_confidence=${out.ai_confidence}`);

  console.log(`${tag} records 实际行:`);
  console.log(`    ${JSON.stringify(db.prepare('SELECT id, member_id, category, title, visit_date, hospital, source, ai_confidence, verified FROM records WHERE id = ?').get(out.record_id))}`);
  console.log(`${tag} lab_results 实际行:`);
  for (const r of db.prepare('SELECT id, indicator_raw, indicator_id, value_num, value_text, unit, ref_low, ref_high, flag, source_page, source_span, confidence, confirmed FROM lab_results WHERE record_id = ? ORDER BY id').all(out.record_id)) {
    console.log(`    ${JSON.stringify(r)}`);
  }
  console.log(`${tag} costs 实际行:`);
  console.log(`    ${JSON.stringify(out.cost_id ? db.prepare('SELECT id, member_id, record_id, pay_date, item, category, amount_total, amount_insurance, amount_self FROM costs WHERE id = ?').get(out.cost_id) : null)}`);
  console.log(`${tag} files.record_id 实际行:`);
  console.log(`    ${JSON.stringify(db.prepare('SELECT id, original_name, record_id FROM files WHERE id = ?').get(file.id))}`);

  const queries = [
    String(rec.title || '').slice(0, 20) || '检验',
    (items[0] && items[0].raw_name) || '',
    `fake-report-${roundNo}.png`,
  ].filter(Boolean);
  for (const raw of queries) {
    const s = await client.json('GET', `/api/search?q=${encodeURIComponent(raw)}`);
    const groups = s.data && s.data.groups ? s.data.groups : {};
    const hits = Object.entries(groups)
      .map(([kind, g]) => `${kind}:${JSON.stringify((g.items || []).map((i) => i.ref_id))}`)
      .filter((x) => !/:\[\]$/.test(x));
    console.log(`${tag} 搜索「${raw}」命中: ${hits.length ? hits.join(' ') : '无'}`);
  }

  const after = listFiles(tmpDir);
  const added = after.filter((f) => !before.includes(f));
  say(`${tag} commit 后 data/ 新增文件: ${added.length ? added.join(', ') : '无'}`);

  return {
    ok: true,
    round: roundNo,
    transcribe_ms: transcribeMs,
    extract_ms: extractMs,
    items: stats.items_total,
    matched: stats.matched,
    unmatched: stats.unmatched,
    span_ok: stats.span_ok,
    span_failed: stats.span_failed,
    bands: stats.confidence,
    cost: draft.cost ? draft.cost.amount_total : null,
    record_id: out.record_id,
    confirmed: out.confirmed_items,
  };
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  config.ensureDirs();
  dbLayer.migrate();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    Promise.resolve()
      .then(async () => {
        if (!u.pathname.startsWith('/api/')) { res.writeHead(404); res.end('未找到'); return; }
        const handled = await handle(req, res, u);
        if (!handled) sendJSON(res, 404, { error: '接口不存在' });
      })
      .catch((e) => {
        try { sendJSON(res, e && e.status ? e.status : 500, { error: (e && e.message) || '服务器内部错误' }); } catch { /* 已响应 */ }
      });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = makeClient(`http://127.0.0.1:${server.address().port}`);
  const db = dbLayer.getDb();

  try {
    console.log('===== AI 抽取 + 归一 + commit 真机冒烟（M2c，连续两轮）=====');
    say(`[0] 临时数据目录: ${tmpDir}`);
    say(`[0] 端点与 Key: 来自仓库外 ${ENV_FILE}（不打印）`);
    say(`[0] 分用途超时: transcribe=${config.aiTimeoutFor('transcribe_model')} extract=${config.aiTimeoutFor('extract_model')} consult=${config.aiTimeoutFor('consult_model')} ms`);

    must(await client.json('POST', '/api/auth/setup', {
      body: { username: 'smoke-owner', password: PW, display_name: '冒烟户主' },
    }), 201, 'setup owner');

    // 模型已在上面的启动校验里确保非空（服务端无内置默认模型）
    const cfgBody = {
      base: AI_BASE, key: AI_KEY, desensitize: 1, send_images: 1,
      transcribe_model: TRANSCRIBE_MODEL, extract_model: EXTRACT_MODEL, consult_model: EXTRACT_MODEL,
    };
    must(await client.json('PUT', '/api/ai/config', { body: cfgBody }), 200, 'PUT /api/ai/config');
    const cfg = must(await client.json('GET', '/api/ai/config'), 200, 'GET /api/ai/config');
    say(`[1] 配置: configured=${cfg.configured} transcribe=${cfg.transcribe_model} extract=${cfg.extract_model} `
      + `consult=${cfg.consult_model} desensitize=${cfg.desensitize} send_images=${cfg.send_images}`);

    const imageBuf = fs.readFileSync(IMAGE);
    const results = [];
    for (let i = 1; i <= ROUNDS; i++) {
      try {
        results.push(await runRound(client, db, i, imageBuf));
      } catch (e) {
        say(`[第${i}轮] 异常: ${e && e.message ? e.message : e}`);
        results.push({ ok: false, round: i, stage: 'exception' });
      }
    }

    console.log('===== 两轮汇总 =====');
    for (const r of results) {
      say(r.ok
        ? `第${r.round}轮: 成功 | 转录 ${r.transcribe_ms} ms | 抽取 ${r.extract_ms} ms | items=${r.items} 命中=${r.matched}/${r.unmatched} `
          + `span=${r.span_ok}/${r.span_failed} | 分档=${JSON.stringify(r.bands)} | cost=${r.cost} | record_id=${r.record_id} confirmed=${r.confirmed}`
        : `第${r.round}轮: 失败（${r.stage}）`);
    }
    const allOk = results.length === ROUNDS && results.every((r) => r.ok);
    say(`全部成功: ${allOk}`);
    if (!allOk) process.exitCode = 1;
    say(`[10] data/ 文件清单: ${listFiles(tmpDir).join(', ')}`);
  } catch (e) {
    say(`[冒烟失败] ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  } finally {
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* 忽略 */ }
    await new Promise((r) => server.close(r));
    try { dbLayer.close(); } catch { /* 忽略 */ }
    if (process.env.KEEP_DATA !== '1') {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    } else {
      say(`[11] 保留临时数据目录: ${tmpDir}`);
    }
  }
}

main();
