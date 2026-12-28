'use strict';
/**
 * GET /api/files/zip?ids= 单测（附件批量打包下载）：
 * 流式 zip 的 local header / 文件名、重名追加 (2)/(3)、参数校验（缺失 / 非法 / 空段 / 上限 200）、
 * 不存在与不可见统一 404（禁止用 403 泄露存在性）、磁盘原件缺失 404、打包不改库。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord, uploadFile,
  grantMembers, DEFAULT_PW,
} = require('./_helper');

let env;
let owner;
let member;
let record;

before(async () => {
  env = await createEnv('fhv-fileszip-');
  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  member = (await createMember(owner, { name: '张三' })).data;
  record = (await createRecord(owner, member.id, { title: '体检报告' })).data;
});

after(async () => { if (env) await env.close(); });

/** 从 EOCD → central directory 读出每个条目的文件名与 local header 偏移 */
function zipEntries(buf) {
  const eocdAt = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocdAt), 0x06054b50, 'EOCD 签名应在末尾 22 字节处（本实现不写注释）');
  const count = buf.readUInt16LE(eocdAt + 10);
  const cdOffset = buf.readUInt32LE(eocdAt + 16);
  const out = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central directory 签名');
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    out.push({ name: buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'), localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** 手工解析 local header：前 4 字节签名 + 偏移 26 的文件名长度 + UTF-8 文件名 */
function localHeader(buf, offset) {
  assert.deepEqual([...buf.subarray(offset, offset + 4)], [0x50, 0x4b, 0x03, 0x04], 'local file header 签名应为 PK\\x03\\x04');
  const nameLen = buf.readUInt16LE(offset + 26);
  const extraLen = buf.readUInt16LE(offset + 28);
  return { nameLen, extraLen, name: buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8') };
}

test('zip①：owner 打包 2 个自己上传的文件 → 200 application/zip，local header 文件名 = original_name，打包不改库', async () => {
  const a = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '体检报告-甲.pdf', content: Buffer.from('%PDF-1.4 甲'),
  });
  const b = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '检查报告-乙.pdf', content: Buffer.from('%PDF-1.4 乙'),
  });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);

  const res = await owner.raw('GET', `/api/files/zip?ids=${a.data.id},${b.data.id}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.match(res.headers.get('content-disposition') || '', /^attachment; filename\*=UTF-8''.*\.zip$/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(buf.length > 0, 'zip 响应体字节数应 > 0');
  assert.deepEqual([...buf.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04], '响应体前 4 字节应为 PK\\x03\\x04');

  const head = localHeader(buf, 0);
  assert.ok(head.nameLen > 0, '偏移 26 处的文件名长度应 > 0');
  assert.equal(head.name, a.data.original_name, 'zip 内文件名应为 original_name');

  const entries = zipEntries(buf);
  assert.deepEqual(entries.map((e) => e.name), [a.data.original_name, b.data.original_name], '条目顺序应与 ids 一致');
  assert.equal(localHeader(buf, entries[1].localOffset).name, b.data.original_name);

  // 打包不改库：GET /api/files 仍能列出，missing 仍为 false
  const list = await owner.json('GET', `/api/files?record_id=${record.id}`);
  assert.equal(list.status, 200);
  for (const id of [a.data.id, b.data.id]) {
    const item = list.data.find((f) => f.id === id);
    assert.ok(item, '打包后附件仍应在列表中');
    assert.equal(item.missing, false);
    assert.equal(item.record_id, record.id);
  }

  // 审计：action 沿用 backup，resource_type = file_zip
  const audit = env.db.prepare("SELECT * FROM audit_logs WHERE action = 'backup' AND resource_type = 'file_zip' ORDER BY id DESC").get();
  assert.ok(audit, '应写 file_zip 审计');
  assert.match(audit.detail, /"kind":"zip"/);
  assert.match(audit.detail, /"files":2/);
});

test('zip②：ids 缺失 / 空 / 非数字 / 空段 → 一律 400', async () => {
  const missing = await owner.json('GET', '/api/files/zip');
  assert.equal(missing.status, 400);
  assert.equal(missing.data.error, 'ids 不能为空');

  const empty = await owner.json('GET', '/api/files/zip?ids=');
  assert.equal(empty.status, 400);
  assert.equal(empty.data.error, 'ids 不能为空');

  const bad = await owner.json('GET', '/api/files/zip?ids=abc');
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error, 'ids 含非法 id');

  const hole = await owner.json('GET', '/api/files/zip?ids=1,,2');
  assert.equal(hole.status, 400, '空段非法');
  assert.equal(hole.data.error, 'ids 含非法 id');

  const neg = await owner.json('GET', '/api/files/zip?ids=-3');
  assert.equal(neg.status, 400);
});

test('zip③：不存在的 id → 404 资源不存在', async () => {
  const r = await owner.json('GET', '/api/files/zip?ids=99999');
  assert.equal(r.status, 404);
  assert.equal(r.data.error, '资源不存在');

  const mixed = await owner.json('GET', '/api/files/zip?ids=1,99999');
  assert.equal(mixed.status, 404, '混合列表里有不存在的 id 应整体 404');
});

test('zip④：viewer 打包未授权成员的文件 → 404（不是 403）；已授权 read 的成员 → 200', async () => {
  const other = (await createMember(owner, { name: '李四' })).data;
  const otherRec = (await createRecord(owner, other.id, { title: '别人的病历' })).data;
  const secret = await uploadFile(owner, {
    member_id: other.id, record_id: otherRec.id, name: '机密报告.pdf', content: Buffer.from('secret'),
  });
  assert.equal(secret.status, 201);

  const granted = (await createMember(owner, { name: '王五' })).data;
  const grantedRec = (await createRecord(owner, granted.id, { title: '可读病历' })).data;
  const readable = await uploadFile(owner, {
    member_id: granted.id, record_id: grantedRec.id, name: '可读报告.pdf', content: Buffer.from('readable'),
  });
  assert.equal(readable.status, 201);

  const u = await createUser(owner, { username: 'zipviewer', role: 'viewer', display_name: '只读访客' });
  assert.equal(u.status, 201);
  assert.equal((await grantMembers(owner, u.data.id, [{ member_id: granted.id, scope: 'read' }])).status, 200);

  const viewer = makeClient(env.baseUrl);
  assert.equal((await login(viewer, 'zipviewer', DEFAULT_PW)).status, 200);

  const denied = await viewer.json('GET', `/api/files/zip?ids=${secret.data.id}`);
  assert.equal(denied.status, 404, '未授权成员的文件必须 404（不可见与不存在统一，禁止用 403 泄露存在性）');
  assert.equal(denied.data.error, '资源不存在');

  const okRes = await viewer.raw('GET', `/api/files/zip?ids=${readable.data.id}`);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('content-type'), 'application/zip');
  const buf = Buffer.from(await okRes.arrayBuffer());
  assert.deepEqual(zipEntries(buf).map((e) => e.name), ['可读报告.pdf']);
});

test('zip⑤：重名文件 → 报告.pdf / 报告 (2).pdf / 报告 (3).pdf（扩展名保留）', async () => {
  const m = (await createMember(owner, { name: '赵六' })).data;
  const r = (await createRecord(owner, m.id, { title: '重名附件' })).data;
  const uploaded = [];
  for (const content of ['first', 'second', 'third']) {
    const up = await uploadFile(owner, {
      member_id: m.id, record_id: r.id, name: '报告.pdf', content: Buffer.from(content),
    });
    assert.equal(up.status, 201);
    uploaded.push(up.data.id);
  }

  const res = await owner.raw('GET', `/api/files/zip?ids=${uploaded.join(',')}`);
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  const entries = zipEntries(buf);
  assert.deepEqual(entries.map((e) => e.name), ['报告.pdf', '报告 (2).pdf', '报告 (3).pdf']);
  for (const e of entries) {
    assert.equal(localHeader(buf, e.localOffset).name, e.name, 'local header 条目名应与 central directory 一致');
  }
});

test('zip⑥：磁盘原件被删 → 404 且含「文件已丢失」；混入缺失文件时不会发出半截 zip', async () => {
  const gone = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '会丢失的报告.pdf', content: Buffer.from('lost-bytes'),
  });
  assert.equal(gone.status, 201);
  const row = env.db.prepare('SELECT * FROM files WHERE id = ?').get(gone.data.id);
  fs.unlinkSync(path.join(env.config.UPLOAD_DIR, row.stored_name));

  const solo = await owner.json('GET', `/api/files/zip?ids=${gone.data.id}`);
  assert.equal(solo.status, 404);
  assert.match(solo.data.error, /文件已丢失/);
  assert.match(solo.data.error, /会丢失的报告\.pdf/);

  const healthy = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '完好的报告.pdf', content: Buffer.from('ok-bytes'),
  });
  assert.equal(healthy.status, 201);
  const mixed = await owner.json('GET', `/api/files/zip?ids=${healthy.data.id},${gone.data.id}`);
  assert.equal(mixed.status, 404, '先校验完全部 id 再写响应头：混入缺失文件应整体 404 而非半截 zip');
  assert.match(mixed.data.error, /文件已丢失/);
});

test('zip⑦：超过 200 个 id → 400；正好 200 个进入存在性校验（404）', async () => {
  const ids201 = Array.from({ length: 201 }, (_, i) => 50000 + i).join(',');
  const over = await owner.json('GET', `/api/files/zip?ids=${ids201}`);
  assert.equal(over.status, 400);
  assert.equal(over.data.error, '一次最多打包 200 个文件');

  const ids200 = Array.from({ length: 200 }, (_, i) => 50000 + i).join(',');
  const atLimit = await owner.json('GET', `/api/files/zip?ids=${ids200}`);
  assert.equal(atLimit.status, 404, '200 个 id 未超上限，应进入存在性校验');
  assert.equal(atLimit.data.error, '资源不存在');
});
