'use strict';
/**
 * 增量单测共享夹具（不匹配 test/*.test.js，不会被 node --test 当作用例文件执行）。
 *
 * - createEnv(prefix)：临时 DATA_DIR + 迁移 + 进程内 HTTP 服务
 * - startServer()：在已设置 process.env.DATA_DIR 的前提下启动（供「旧库升级」用例复用）
 * - makeClient(baseUrl)：带 Cookie 罐的 fetch 封装
 *
 * 注意：src/config 在 require 时读取环境变量，因此 src 模块一律在函数内惰性 require，
 * 必须在设置 DATA_DIR 之后才首次加载。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

/** 在当前 DATA_DIR 上启动进程内 HTTP 服务（仅挂 /api/*，与 server.js 行为一致） */
function startServer() {
  const config = require('../src/config');
  const dbLayer = require('../src/db');
  const { handle } = require('../src/routes');
  const { sendJSON } = require('../src/http');

  config.ensureDirs();
  dbLayer.migrate();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    Promise.resolve()
      .then(async () => {
        if (!u.pathname.startsWith('/api/')) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('未找到');
          return;
        }
        const handled = await handle(req, res, u);
        if (!handled) sendJSON(res, 404, { error: '接口不存在' });
      })
      .catch((e) => {
        try { sendJSON(res, e && e.status ? e.status : 500, { error: (e && e.message) || '服务器内部错误' }); } catch { /* 已响应 */ }
      });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve({
        config,
        dbLayer,
        server,
        baseUrl,
        get db() { return dbLayer.getDb(); },
        async close() {
          try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* 忽略 */ }
          await new Promise((r) => server.close(r));
          dbLayer.close();
        },
      });
    });
  });
}

/** 临时 DATA_DIR + 迁移 + 服务 */
async function createEnv(prefix = 'fhv-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.DATA_DIR = dir;
  const env = await startServer();
  env.dir = dir;
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } };
  process.on('exit', cleanup);
  env.cleanup = cleanup;
  return env;
}

/** 带 Cookie 罐的请求客户端 */
function makeClient(baseUrl) {
  const jar = new Map();
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

  async function raw(method, urlPath, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    const ck = cookieHeader();
    if (ck) headers.cookie = ck;
    let body;
    if (opts.body !== undefined) {
      if (Buffer.isBuffer(opts.body) || typeof opts.body === 'string') {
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
    return res;
  }

  async function json(method, urlPath, opts = {}) {
    const res = await raw(method, urlPath, opts);
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    return { status: res.status, data, text, headers: res.headers };
  }

  return { raw, json, jar, cookieHeader };
}

/* ------------------------- 常用业务动作 ------------------------- */

const DEFAULT_PW = 'password123';

async function setupOwner(client, username = 'owner', password = DEFAULT_PW) {
  return client.json('POST', '/api/auth/setup', { body: { username, password, display_name: '户主' } });
}

async function login(client, username, password = DEFAULT_PW) {
  return client.json('POST', '/api/auth/login', { body: { username, password } });
}

async function createUser(owner, { username, password = DEFAULT_PW, role = 'member', display_name }) {
  const r = await owner.json('POST', '/api/users', {
    body: { username, password, role, display_name: display_name || username },
  });
  return r;
}

async function createMember(client, body = {}) {
  return client.json('POST', '/api/members', {
    body: { name: '张三', gender: '男', birth_date: '1980-01-01', relationship: '本人', ...body },
  });
}

async function createRecord(client, memberId, body = {}) {
  return client.json('POST', '/api/records', {
    body: {
      member_id: memberId,
      category: '检查报告',
      title: '体检报告',
      visit_date: '2026-03-15',
      hospital: '协和医院',
      ...body,
    },
  });
}

/** 流式上传一个原件（query: member_id / record_id / doc_kind / page_count；header: X-File-Name） */
async function uploadFile(client, {
  member_id, record_id, doc_kind = '报告', page_count, name = '报告.pdf',
  content = Buffer.from('%PDF-1.4 原件字节'), contentType = 'application/pdf', description,
}) {
  const qs = new URLSearchParams({ member_id: String(member_id) });
  if (record_id) qs.set('record_id', String(record_id));
  if (doc_kind) qs.set('doc_kind', doc_kind);
  if (page_count !== undefined) qs.set('page_count', String(page_count));
  if (description) qs.set('description', description);
  return client.json('POST', `/api/upload?${qs.toString()}`, {
    body: content,
    headers: { 'x-file-name': encodeURIComponent(name), 'content-type': contentType },
  });
}

function grantMembers(owner, userId, grants) {
  return owner.json('PUT', `/api/users/${userId}/grants`, { body: { grants } });
}

function grantRecords(owner, recordId, grants) {
  return owner.json('PUT', `/api/records/${recordId}/grants`, { body: { grants } });
}

module.exports = {
  startServer,
  createEnv,
  makeClient,
  setupOwner,
  login,
  createUser,
  createMember,
  createRecord,
  uploadFile,
  grantMembers,
  grantRecords,
  DEFAULT_PW,
};
