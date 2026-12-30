'use strict';
/**
 * AI 转录真机冒烟（M2a）。
 *
 * 用法：node scripts/ai-smoke.js
 *
 * 行为：
 *   1. 从**仓库之外**的 ai.env 读取 AI_BASE / AI_KEY（默认 C:/Users/19625/AppData/Local/Temp/health-proto/ai.env，
 *      可用 AI_ENV_FILE 覆盖；该文件禁止 add / commit）
 *   2. 用临时 DATA_DIR 起进程内服务 → setup owner → PUT /api/ai/config（模型取 AI_SMOKE_MODEL，无默认值；脱敏开启）
 *   3. 建成员 + 病历 → 上传仿真报告图（图片附件，page_count=1）→ 建任务 → 提交页图（PNG → base64）
 *   4. 打印：转录前 300 字与总字数、耗时、pages_done/pages_total、status/stage、data/ 目录文件清单
 *
 * 输出中**禁止**出现端点 URL 与 Key 明文（所有打印内容统一走 redact）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ENV_FILE = process.env.AI_ENV_FILE || 'C:/Users/19625/AppData/Local/Temp/health-proto/ai.env';
const IMAGE = process.env.AI_SMOKE_IMAGE || 'C:/Users/19625/AppData/Local/Temp/health-proto/fake-report.png';
const MODEL = String(process.env.AI_SMOKE_MODEL || '').trim();
// 项目「不内置任何默认模型」：未显式指定模型时直接报错退出，不回落任何模型名
if (!MODEL) {
  console.error('[冒烟] 请设置 AI_SMOKE_MODEL 环境变量（本脚本不提供默认模型）');
  process.exit(1);
}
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fhv-ai-smoke-'));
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

function must(res, expect, label) {
  if (res.status !== expect) {
    throw new Error(`${label} 期望 ${expect}，实际 ${res.status}：${res.text}`);
  }
  return res.data;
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
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const client = makeClient(baseUrl);

  try {
    console.log('===== AI 转录真机冒烟（M2a）=====');
    say(`[0] 临时数据目录: ${tmpDir}`);
    say(`[0] 端点与 Key: 来自仓库外 ${ENV_FILE}（不打印）`);

    must(await client.json('POST', '/api/auth/setup', {
      body: { username: 'smoke-owner', password: PW, display_name: '冒烟户主' },
    }), 201, 'setup owner');

    const cfg = must(await client.json('PUT', '/api/ai/config', {
      body: { base: AI_BASE, key: AI_KEY, transcribe_model: MODEL, desensitize: 1 },
    }), 200, 'PUT /api/ai/config');
    say(`[1] 配置写入: configured=${cfg.configured} transcribe_model=${cfg.transcribe_model} desensitize=${cfg.desensitize} key_masked=${cfg.key_masked}`);

    const member = must(await client.json('POST', '/api/members', {
      body: { name: '冒烟成员', gender: '女', birth_date: '1990-01-01', relationship: '本人' },
    }), 201, 'POST /api/members');
    const record = must(await client.json('POST', '/api/records', {
      body: { member_id: member.id, category: '检查报告', title: '仿真检验报告', visit_date: '2026-03-15' },
    }), 201, 'POST /api/records');

    const imageBuf = fs.readFileSync(IMAGE);
    const qs = new URLSearchParams({
      member_id: String(member.id), record_id: String(record.id), doc_kind: '报告', page_count: '1',
    });
    const file = must(await client.json('POST', `/api/upload?${qs.toString()}`, {
      body: imageBuf,
      headers: { 'x-file-name': encodeURIComponent('fake-report.png'), 'content-type': 'image/png' },
    }), 201, 'POST /api/upload');
    say(`[2] 成员/病历/附件: member_id=${member.id} record_id=${record.id} file_id=${file.id} size=${file.size} page_count=${file.page_count}`);

    const job = must(await client.json('POST', '/api/ai/jobs', {
      body: { member_id: member.id, file_ids: [file.id] },
    }), 201, 'POST /api/ai/jobs');
    say(`[3] 任务创建: id=${job.id} status=${job.status} stage=${job.stage} pages_total=${job.pages_total} needs_pages=${job.files[0].needs_pages}`);

    const before = listFiles(tmpDir);

    const t0 = Date.now();
    const page = await client.json('POST', `/api/ai/jobs/${job.id}/pages`, {
      body: { file_id: file.id, page: 1, image_b64: imageBuf.toString('base64') },
    });
    const elapsed = Date.now() - t0;
    if (page.status !== 200) {
      say(`[4] 提交页图失败: status=${page.status} error=${page.text}`);
      const failed = await client.json('GET', `/api/ai/jobs/${job.id}`);
      say(`[4] 任务状态: status=${failed.data && failed.data.status} stage=${failed.data && failed.data.stage} error=${failed.data && failed.data.error}`);
      process.exitCode = 1;
      return;
    }
    say(`[4] 提交页图: status=${page.status} page=${page.data.page} chars=${page.data.chars} 耗时=${elapsed} ms`);

    const after = listFiles(tmpDir);
    const added = after.filter((f) => !before.includes(f));

    const detail = must(await client.json('GET', `/api/ai/jobs/${job.id}`), 200, 'GET /api/ai/jobs/:id');
    const text = (detail.transcript.find((t) => t.source !== 'pdftext') || {}).text || '';

    say(`[5] 任务终态: status=${detail.status} stage=${detail.stage} pages_done/pages_total=${detail.pages_done}/${detail.pages_total} error=${detail.error || '(空)'}`);
    say(`[6] 转录字数: ${text.length}`);
    console.log('[7] 转录前 300 字:');
    console.log(text.slice(0, 300));
    console.log('[8] data/ 文件清单（提交页图前）:');
    for (const f of before) console.log(`    ${f}`);
    console.log('[8] data/ 文件清单（提交页图后）:');
    for (const f of after) console.log(`    ${f}`);
    say(`[8] 提交页图后新增文件: ${added.length ? added.join(', ') : '无（页图未落盘）'}`);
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
      say(`[9] 保留临时数据目录: ${tmpDir}`);
    }
  }
}

main();
