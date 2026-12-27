'use strict';
/**
 * 备份 / 导出 / 设置单测（v2 §5.6）：
 * - 备份 zip 可解压、含 DB 一致性快照与全部原件、原件 SHA-256 与库内一致
 * - 导出 JSON 含新表与扩展列，可按 member_id 过滤
 * - 设置 KV：敏感键不回显、不可写；写操作仅 owner / admin
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { crc32 } = require('../src/util/zip');
const { sha256Buffer } = require('../src/util/sha256');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord, uploadFile, DEFAULT_PW,
} = require('./_helper');

let env;
let owner;
let member;

before(async () => {
  env = await createEnv('fhv-ops-');
  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  member = (await createMember(owner, { name: '张三' })).data;
});

after(async () => { if (env) await env.close(); });

function fileRow(id) {
  return env.db.prepare('SELECT * FROM files WHERE id = ?').get(id);
}

/** 解析 store 模式 zip（central directory 给出 crc / size / 偏移；支持流式写入的数据描述符） */
function parseZip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  assert.ok(eocd >= 0, '应能找到 EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOff = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central directory 签名');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    entries.push({ name, method, crc, csize, usize, localOff });
    p += 46 + nameLen + extraLen + commentLen;
  }
  for (const e of entries) {
    assert.equal(buf.readUInt32LE(e.localOff), 0x04034b50, 'local header 签名');
    const ln = buf.readUInt16LE(e.localOff + 26);
    const le = buf.readUInt16LE(e.localOff + 28);
    e.data = buf.slice(e.localOff + 30 + ln + le, e.localOff + 30 + ln + le + e.csize);
  }
  return entries;
}

test('backup：zip 可解压，含 DB 一致性快照与全部原件，原件 SHA-256 与库内一致', async () => {
  const rec = (await createRecord(owner, member.id, { title: '备份用例病历' })).data;
  const up1 = await uploadFile(owner, {
    member_id: member.id, record_id: rec.id, name: '报告1.pdf', content: Buffer.from('原件一'.repeat(100)),
  });
  const up2 = await uploadFile(owner, {
    member_id: member.id, record_id: rec.id, name: '报告2.pdf', content: Buffer.from('原件二'.repeat(200)), doc_kind: '发票',
  });
  assert.equal(up1.status, 201);
  assert.equal(up2.status, 201);

  const res = await owner.raw('GET', '/api/backup');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.match(res.headers.get('content-disposition') || '', /attachment/);

  const buf = Buffer.from(await res.arrayBuffer());
  const entries = parseZip(buf);
  const names = entries.map((e) => e.name);
  assert.ok(names.includes('archive.db'), 'zip 应含 DB 快照');
  assert.ok(!names.some((n) => n.endsWith('-wal') || n.endsWith('-shm')), '快照不应含 WAL/SHM 附属文件');

  for (const e of entries) {
    assert.equal(e.method, 0, `${e.name} 应为 store 模式`);
    assert.equal(e.csize, e.usize);
    assert.equal(crc32(e.data), e.crc, `${e.name} CRC32 应一致`);
  }

  for (const up of [up1, up2]) {
    const row = fileRow(up.data.id);
    const entry = entries.find((e) => e.name === `uploads/${row.stored_name}`);
    assert.ok(entry, `zip 应含原件 uploads/${row.stored_name}`);
    assert.equal(sha256Buffer(entry.data), row.sha256, 'zip 内原件 SHA-256 应与库内一致');
  }

  // DB 快照可独立打开且含业务数据
  const snapshotPath = path.join(env.dir, 'snapshot-verify.db');
  fs.writeFileSync(snapshotPath, entries.find((e) => e.name === 'archive.db').data);
  const { DatabaseSync } = require('node:sqlite');
  const snap = new DatabaseSync(snapshotPath);
  try {
    assert.ok(Number(snap.prepare('SELECT COUNT(*) AS c FROM files').get().c) >= 2);
    assert.ok(Number(snap.prepare('SELECT COUNT(*) AS c FROM users').get().c) >= 1);
    assert.ok(Number(snap.prepare('SELECT COUNT(*) AS c FROM records').get().c) >= 1);
  } finally {
    snap.close();
    try { fs.unlinkSync(snapshotPath); } catch { /* 忽略 */ }
  }

  const audit = env.db.prepare("SELECT * FROM audit_logs WHERE action = 'backup' ORDER BY id DESC LIMIT 1").get();
  assert.ok(audit, '备份应写审计');
  assert.match(audit.detail, /"kind":"zip"/);

  // 临时快照文件应已清理
  const leftovers = fs.readdirSync(env.dir).filter((n) => n.startsWith('backup-tmp-'));
  assert.equal(leftovers.length, 0, 'VACUUM INTO 临时库应已清理');
});

test('backup / export：仅 owner / admin（member 403）', async () => {
  const u = await createUser(owner, { username: 'opsMember', role: 'member' });
  assert.equal(u.status, 201);
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'opsMember', DEFAULT_PW)).status, 200);

  const b = await c.json('GET', '/api/backup');
  assert.equal(b.status, 403);
  const e = await c.json('GET', '/api/export');
  assert.equal(e.status, 403);
});

test('export：JSON 含新表与扩展列；可按 member_id 过滤；不含账号/会话等敏感表', async () => {
  const rec = (await createRecord(owner, member.id, { title: '导出用例', department: '检验科', exam_item: '生化' })).data;
  await uploadFile(owner, { member_id: member.id, record_id: rec.id, name: '导出附件.pdf', page_count: 2 });
  const lab = await owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_raw: '尿酸', value_num: 458, unit: 'umol/L', report_date: '2026-03-15', confirmed: 1 },
  });
  assert.equal(lab.status, 201);
  const cost = await owner.json('POST', '/api/costs', {
    body: { member_id: member.id, record_id: rec.id, item: '导出费用', pay_date: '2026-03-15', amount_total: 100, amount_insurance: 60, amount_self: 40 },
  });
  assert.equal(cost.status, 201);
  const pol = await owner.json('POST', '/api/policies', {
    body: { member_id: member.id, product_name: '导出保单', insurer: '平安健康' },
  });
  assert.equal(pol.status, 201);

  const res = await owner.json('GET', '/api/export');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') || '', /attachment/);
  const d = res.data;
  for (const k of ['members', 'records', 'files', 'lab_results', 'indicators', 'costs', 'insurance_policies']) {
    assert.ok(Array.isArray(d[k]), `导出应含 ${k}`);
  }
  assert.ok(d.indicators.length >= 31, '应含内置指标字典');
  assert.ok(d.lab_results.length >= 1);
  assert.ok(d.costs.length >= 1);
  assert.ok(d.insurance_policies.length >= 1);

  const recRow = d.records.find((r) => r.id === rec.id);
  for (const col of ['department', 'exam_item', 'source', 'ai_confidence', 'verified']) {
    assert.ok(col in recRow, `records 导出应含扩展列 ${col}`);
  }
  assert.equal(recRow.department, '检验科');
  const fileRowExported = d.files.find((f) => f.original_name === '导出附件.pdf');
  for (const col of ['doc_kind', 'sha256', 'page_count']) {
    assert.ok(col in fileRowExported, `files 导出应含扩展列 ${col}`);
  }
  assert.equal(fileRowExported.page_count, 2);

  for (const secret of ['users', 'sessions', 'settings', 'audit_logs', 'login_fails']) {
    assert.ok(!(secret in d), `导出不得包含 ${secret}`);
  }

  const other = (await createMember(owner, { name: '李四' })).data;
  await createRecord(owner, other.id, { title: '别人的病历' });
  const scoped = await owner.json('GET', `/api/export?member_id=${member.id}`);
  assert.equal(scoped.status, 200);
  assert.equal(scoped.data.members.length, 1);
  assert.equal(scoped.data.members[0].id, member.id);
  assert.ok(scoped.data.records.every((r) => r.member_id === member.id));
  assert.ok(scoped.data.files.every((f) => f.member_id === member.id));

  const missing = await owner.json('GET', '/api/export?member_id=999999');
  assert.equal(missing.status, 404);
});

test('settings：GET 不回显敏感键；PUT 仅 owner / admin 且禁止写敏感键', async () => {
  const put = await owner.json('PUT', '/api/settings', { body: { settings: { desensitize: '1', theme: 'light' } } });
  assert.equal(put.status, 200);
  assert.equal(put.data.settings.desensitize, '1');

  const get = await owner.json('GET', '/api/settings');
  assert.equal(get.status, 200);
  assert.equal(get.data.settings.theme, 'light');
  assert.ok(!('session_secret' in get.data.settings), '不得回显 session_secret');
  assert.ok(!('password_hash' in get.data.settings), '不得回显遗留 password_hash');

  const badSecret = await owner.json('PUT', '/api/settings', { body: { settings: { session_secret: 'x' } } });
  assert.equal(badSecret.status, 400);
  const badAiKey = await owner.json('PUT', '/api/settings', { body: { settings: { ai_key: 'sk-should-not-be-here' } } });
  assert.equal(badAiKey.status, 400);
  const badBody = await owner.json('PUT', '/api/settings', { body: { theme: 'dark' } });
  assert.equal(badBody.status, 400);

  const u = await createUser(owner, { username: 'setMember', role: 'member' });
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'setMember', DEFAULT_PW)).status, 200);
  const denied = await c.json('PUT', '/api/settings', { body: { settings: { theme: 'dark' } } });
  assert.equal(denied.status, 403);
  const readOk = await c.json('GET', '/api/settings');
  assert.equal(readOk.status, 200);
});
