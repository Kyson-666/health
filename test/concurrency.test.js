'use strict';
/**
 * 并发单测：20 个并发请求（混合读写）全部成功，且在第二个连接并发写入的情况下不出现 SQLITE_BUSY。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createEnv, makeClient, setupOwner, createMember, DEFAULT_PW } = require('./_helper');

let env;
let owner;
let member;

before(async () => {
  env = await createEnv('fhv-conc-');
  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  member = (await createMember(owner, { name: '并发成员' })).data;
});

after(async () => { if (env) await env.close(); });

test('并发：20 个并发请求（混合读写）全部成功，无 SQLITE_BUSY', async () => {
  const { openDb } = require('../src/db');
  const db2 = openDb(env.config.DB_PATH);

  const captured = [];
  const origError = console.error;
  console.error = (...args) => { captured.push(args.map((a) => String(a)).join(' ')); };

  let stop = false;
  const writer = (async () => {
    const stmt = db2.prepare("INSERT INTO audit_logs(user_id, action, resource_type, ip, detail) VALUES(NULL, 'login', 'concurrency', '', '{}')");
    while (!stop) {
      stmt.run();
      await new Promise((r) => setImmediate(r));
    }
  })();

  const tasks = [];
  for (let i = 0; i < 20; i++) {
    if (i % 2 === 0) {
      tasks.push(owner.json('POST', '/api/records', {
        body: { member_id: member.id, category: '检查报告', title: `并发病历-${i}`, visit_date: '2026-03-15' },
      }));
    } else {
      tasks.push(owner.json('GET', '/api/records'));
    }
  }
  const results = await Promise.all(tasks);
  stop = true;
  await writer;
  console.error = origError;
  db2.close();

  const statuses = results.map((r) => r.status);
  for (const r of results) {
    assert.ok(r.status === 200 || r.status === 201, `并发请求应全部成功，实际 ${r.status}：${r.text}`);
  }
  assert.equal(statuses.filter((s) => s === 201).length, 10, '10 个写请求应全部 201');
  assert.equal(statuses.filter((s) => s === 200).length, 10, '10 个读请求应全部 200');
  assert.ok(!captured.some((m) => /SQLITE_BUSY/.test(m)), `不应出现 SQLITE_BUSY：${captured.join(' | ')}`);
  assert.equal(captured.length, 0, `服务端不应有异常日志：${captured.join(' | ')}`);

  const count = Number(env.db.prepare('SELECT COUNT(*) AS c FROM records WHERE title LIKE ?').get('并发病历-%').c);
  assert.equal(count, 10, '10 条写入应全部落库');

  const ftsCount = Number(env.db.prepare("SELECT COUNT(*) AS c FROM docs_fts WHERE kind = 'record'").get().c);
  assert.equal(ftsCount, 10, '10 条写入的 FTS 索引应全部同步');
});
