'use strict';
/**
 * HTTP 工具与路由（/api/health）单测。
 * 注意：config 在 require 时读取环境变量，因此必须先指定临时 DATA_DIR 再 require 任何 src 模块。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fhv-http-'));
process.env.DATA_DIR = TMP_DIR;
process.on('exit', () => { try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ } });

const http = require('../src/http');
const routes = require('../src/routes');
const dbLayer = require('../src/db');
const config = require('../src/config');

function mockRes() {
  const res = { statusCode: 0, headers: {}, body: '' };
  res.writeHead = (status, headers) => { res.statusCode = status; Object.assign(res.headers, headers || {}); };
  res.end = (buf) => { res.body = buf ? Buffer.from(buf).toString('utf8') : ''; };
  return res;
}

function mockReq(chunks, headers = {}) {
  const r = Readable.from(chunks.map((c) => Buffer.from(c)));
  r.headers = headers;
  return r;
}

/* ------------------------- 参数清洗 ------------------------- */

test('http：toId / cleanStr / validDate', () => {
  assert.equal(http.toId('3'), 3);
  assert.equal(http.toId(7), 7);
  assert.equal(http.toId('0'), null);
  assert.equal(http.toId('-1'), null);
  assert.equal(http.toId('1.5'), null);
  assert.equal(http.toId('abc'), null);
  assert.equal(http.toId(null), null);
  assert.equal(http.toId(undefined), null);

  assert.equal(http.cleanStr('  abc  ', 10), 'abc');
  assert.equal(http.cleanStr('abcdef', 3), 'abc');
  assert.equal(http.cleanStr(null, 5), '');
  assert.equal(http.cleanStr(undefined, 5), '');
  assert.equal(http.cleanStr(123, 5), '123');

  assert.equal(http.validDate('2026-12-27'), '2026-12-27');
  assert.equal(http.validDate('2026-1-1'), '');
  assert.equal(http.validDate('20261227'), '');
  assert.equal(http.validDate(null), '');
});

test('http：HttpError / sendJSON / sendText', () => {
  const e = new http.HttpError(404, '未找到');
  assert.equal(e.status, 404);
  assert.equal(e.message, '未找到');
  assert.ok(e instanceof Error);
  assert.equal(http.httpError(400, 'x').status, 400);

  const res = mockRes();
  http.sendJSON(res, 200, { ok: true, n: 1 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(Number(res.headers['Content-Length']), Buffer.byteLength(res.body));
  assert.deepEqual(JSON.parse(res.body), { ok: true, n: 1 });

  const res2 = mockRes();
  http.sendText(res2, 405, '方法不允许');
  assert.equal(res2.statusCode, 405);
  assert.equal(res2.headers['Content-Type'], 'text/plain; charset=utf-8');
  assert.equal(res2.body, '方法不允许');
});

/* ------------------------- 请求体 ------------------------- */

test('http：readBody / readJson / readJsonBig', async () => {
  assert.equal((await http.readBody(mockReq(['abc', 'def']), 100)).toString('utf8'), 'abcdef');
  assert.deepEqual(await http.readJson(mockReq(['{"a":1}'])), { a: 1 });
  assert.deepEqual(await http.readJson(mockReq([])), {}, '空体返回 {}');
  assert.deepEqual(await http.readJsonBig(mockReq(['{"b":[1,2]}'])), { b: [1, 2] });

  await assert.rejects(() => http.readJson(mockReq(['not json'])), (err) => {
    assert.ok(err instanceof http.HttpError);
    assert.equal(err.status, 400);
    return true;
  });

  // content-length 超限 → 413
  await assert.rejects(
    () => http.readJson(mockReq(['x'], { 'content-length': String(config.MAX_JSON + 1) })),
    (err) => err instanceof http.HttpError && err.status === 413,
  );

  // 实际字节超限（无 content-length）→ 413
  await assert.rejects(
    () => http.readBody(mockReq([Buffer.alloc(64), Buffer.alloc(64)]), 100),
    (err) => err instanceof http.HttpError && err.status === 413,
  );
});

/* ------------------------- 路由 ------------------------- */

test('routes：GET /api/health 返回 ok / version / 表清单', async (t) => {
  t.after(() => dbLayer.close());
  dbLayer.migrate();

  const res = mockRes();
  const handled = await routes.handle({ method: 'GET' }, res, new URL('http://localhost/api/health'));
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');

  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.version, require('../package.json').version);
  assert.equal(body.version, config.APP_VERSION);
  assert.ok(Array.isArray(body.tables));

  for (const name of ['settings', 'members', 'records', 'files', 'ai_chats', 'ai_messages', 'users', 'sessions', 'login_fails', 'member_grants', 'record_grants', 'shares', 'ai_jobs', 'audit_logs', 'indicators', 'lab_results', 'costs', 'insurance_policies', 'docs_fts', 'schema_migrations']) {
    assert.ok(body.tables.includes(name), `表清单应含 ${name}`);
  }
  assert.ok(!body.tables.some((n) => n.startsWith('sqlite_')), '不应含 sqlite_ 内部表');
  assert.ok(!body.tables.some((n) => n.startsWith('docs_fts_')), '不应含 docs_fts 影子表');
});

test('routes：未注册路由返回 false（交给上层 404）', async () => {
  const res = mockRes();
  assert.equal(await routes.handle({ method: 'GET' }, res, new URL('http://localhost/api/unknown')), false);
  assert.equal(await routes.handle({ method: 'POST' }, res, new URL('http://localhost/api/health')), false);
  assert.equal(res.statusCode, 0, '未处理时不应写响应');
});
