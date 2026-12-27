'use strict';
/**
 * 附件与原件单测（v2 §4.7.1 / design-review §3 原件保留五条）：
 * SHA-256 与磁盘一致、原件字节不可变、同一病历多附件、doc_kind / page_count、
 * missing 标记、Range 206、删除需 confirm + 审计、删除原件不动解析产物。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sha256Buffer } = require('../src/util/sha256');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord, uploadFile,
  grantMembers, DEFAULT_PW,
} = require('./_helper');

let env;
let owner;
let member;
let record;

before(async () => {
  env = await createEnv('fhv-files-');
  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  member = (await createMember(owner, { name: '张三' })).data;
  record = (await createRecord(owner, member.id, { title: '体检报告' })).data;
});

after(async () => { if (env) await env.close(); });

function fileRow(id) {
  return env.db.prepare('SELECT * FROM files WHERE id = ?').get(id);
}

test('upload：流式写盘，原件字节不变，SHA-256 与磁盘一致，stored_name 随机且保留扩展名', async () => {
  const content = Buffer.concat([Buffer.from('%PDF-1.4\n原件'), crypto.randomBytes(2048)]);
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '体检报告.pdf', content, page_count: 3, doc_kind: '报告',
  });
  assert.equal(up.status, 201);
  assert.equal(up.data.sha256, sha256Buffer(content));

  const row = fileRow(up.data.id);
  assert.match(row.stored_name, /^[0-9a-f]{32}\.pdf$/, '磁盘文件名应为随机名 + 原扩展名');
  assert.equal(row.original_name, '体检报告.pdf');
  assert.equal(row.size, content.length);
  assert.equal(row.doc_kind, '报告');
  assert.equal(row.page_count, 3);
  assert.equal(row.record_id, record.id);

  const disk = fs.readFileSync(path.join(env.config.UPLOAD_DIR, row.stored_name));
  assert.ok(disk.equals(content), '磁盘字节必须与上传字节完全一致（原件不可变：不改写/不转码/不重命名）');
  assert.equal(sha256Buffer(disk), row.sha256);
});

test('upload：一条 record 可挂多个附件（files.record_id 一对多）', async () => {
  const ids = [];
  for (const [name, kind] of [['报告A.pdf', '报告'], ['发票.jpg', '发票'], ['保单.pdf', '保单']]) {
    const r = await uploadFile(owner, {
      member_id: member.id, record_id: record.id, name, doc_kind: kind, content: Buffer.from(`bytes-${name}`),
    });
    assert.equal(r.status, 201);
    ids.push(r.data.id);
  }
  const list = await owner.json('GET', `/api/files?record_id=${record.id}`);
  assert.equal(list.status, 200);
  const mine = list.data.filter((f) => ids.includes(f.id));
  assert.equal(mine.length, 3, '同一病历应能挂 3 个附件');
  for (const f of mine) {
    assert.equal(f.record_id, record.id);
    assert.equal(f.missing, false);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
  }

  const detail = await owner.json('GET', `/api/records/${record.id}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.data.files.filter((f) => ids.includes(f.id)).length === 3, '病历详情应返回全部附件');
});

test('upload：doc_kind 过滤生效；非法 doc_kind 400；record 不属于该 member 400', async () => {
  const byKind = await owner.json('GET', `/api/files?record_id=${record.id}&doc_kind=发票`);
  assert.equal(byKind.status, 200);
  assert.ok(byKind.data.length >= 1);
  assert.ok(byKind.data.every((f) => f.doc_kind === '发票'));

  const bad = await uploadFile(owner, { member_id: member.id, name: 'x.pdf', doc_kind: '不存在的类型' });
  assert.equal(bad.status, 400);

  const other = (await createMember(owner, { name: '李四' })).data;
  const otherRec = (await createRecord(owner, other.id, { title: '别人的病历' })).data;
  const mismatch = await uploadFile(owner, { member_id: member.id, record_id: otherRec.id, name: 'x.pdf' });
  assert.equal(mismatch.status, 400);

  const noMember = await owner.json('POST', '/api/upload?member_id=999999', {
    body: Buffer.from('x'), headers: { 'x-file-name': 'x.pdf', 'content-type': 'application/pdf' },
  });
  assert.equal(noMember.status, 400);
});

test('files：磁盘文件丢失 → 列表 missing=true，下载 404 且提示「文件已丢失」', async () => {
  const up = await uploadFile(owner, { member_id: member.id, name: '会丢失.pdf', content: Buffer.from('lost-bytes') });
  assert.equal(up.status, 201);
  const row = fileRow(up.data.id);
  fs.unlinkSync(path.join(env.config.UPLOAD_DIR, row.stored_name));

  const list = await owner.json('GET', `/api/files?member_id=${member.id}`);
  const item = list.data.find((f) => f.id === up.data.id);
  assert.ok(item, '附件行仍应存在');
  assert.equal(item.missing, true, '缺失原件应标记 missing');

  const dl = await owner.json('GET', `/api/file/${up.data.id}`);
  assert.equal(dl.status, 404);
  assert.match(dl.data.error, /文件已丢失/);
});

test('file：Range 下载 206 + Content-Range；全量 200；?download=1 强制附件', async () => {
  const content = Buffer.from('0123456789ABCDEFGHIJ');
  const up = await uploadFile(owner, {
    member_id: member.id, name: 'range.bin', content, contentType: 'application/octet-stream',
  });
  assert.equal(up.status, 201);

  const res = await owner.raw('GET', `/api/file/${up.data.id}`, { headers: { range: 'bytes=2-5' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 2-5/${content.length}`);
  assert.equal(Buffer.from(await res.arrayBuffer()).toString(), '2345');

  const tail = await owner.raw('GET', `/api/file/${up.data.id}`, { headers: { range: 'bytes=-4' } });
  assert.equal(tail.status, 206);
  assert.equal(Buffer.from(await tail.arrayBuffer()).toString(), 'GHIJ');

  const full = await owner.raw('GET', `/api/file/${up.data.id}`);
  assert.equal(full.status, 200);
  assert.equal(Buffer.from(await full.arrayBuffer()).toString(), content.toString());
  assert.equal(full.headers.get('accept-ranges'), 'bytes');

  const att = await owner.raw('GET', `/api/file/${up.data.id}?download=1`);
  assert.match(att.headers.get('content-disposition') || '', /attachment/);

  const head = await owner.raw('HEAD', `/api/file/${up.data.id}`);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(content.length));
});

test('file：SVG 收紧 CSP + nosniff', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, name: '示意图.svg',
    content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), contentType: 'image/svg+xml',
  });
  assert.equal(up.status, 201);
  const res = await owner.raw('GET', `/api/file/${up.data.id}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('files：PUT 可改描述 / 名称 / doc_kind / 关联病历，且同步 FTS', async () => {
  const up = await uploadFile(owner, { member_id: member.id, name: '待改名.pdf', content: Buffer.from('meta') });
  const upd = await owner.json('PUT', `/api/files/${up.data.id}`, {
    body: { description: '门诊发票原件', original_name: '发票-2026.pdf', doc_kind: '发票', record_id: record.id },
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.description, '门诊发票原件');
  assert.equal(upd.data.original_name, '发票-2026.pdf');
  assert.equal(upd.data.doc_kind, '发票');
  assert.equal(upd.data.record_id, record.id);

  const s = await owner.json('GET', `/api/search?q=${encodeURIComponent('发票-2026')}`);
  assert.equal(s.status, 200);
  assert.ok(s.data.groups.file.items.some((i) => i.ref_id === up.data.id), '改名后 FTS 应能检索到新文件名');
});

test('files：删除原件必须 ?confirm=true；写 file_delete 审计；不动解析产物（指标仍在）', async () => {
  const rec = (await createRecord(owner, member.id, { title: '带指标的病历' })).data;
  const up = await uploadFile(owner, { member_id: member.id, record_id: rec.id, name: '报告.pdf' });
  assert.equal(up.status, 201);
  const row = fileRow(up.data.id);

  const lab = await owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_raw: '尿酸', value_num: 458, unit: 'umol/L', report_date: '2026-03-15', confirmed: 1 },
  });
  assert.equal(lab.status, 201);

  const noConfirm = await owner.json('DELETE', `/api/files/${up.data.id}`);
  assert.equal(noConfirm.status, 400);
  assert.match(noConfirm.data.error, /confirm=true/);
  assert.ok(fileRow(up.data.id), '未确认时不应删除');

  const del = await owner.json('DELETE', `/api/files/${up.data.id}?confirm=true`);
  assert.equal(del.status, 200);
  assert.equal(del.data.disk_deleted, true);
  assert.equal(del.data.affected_lab_results, 1);
  assert.match(del.data.note, /失去原文溯源/);

  assert.equal(fileRow(up.data.id), undefined, '附件行应删除');
  assert.equal(fs.existsSync(path.join(env.config.UPLOAD_DIR, row.stored_name)), false, '磁盘原件应删除');
  assert.equal(Number(env.db.prepare('SELECT COUNT(*) AS c FROM lab_results WHERE id = ?').get(lab.data.id).c), 1,
    '删除原件不得删除解析产物（lab_results）');

  const audit = env.db.prepare("SELECT * FROM audit_logs WHERE action = 'file_delete' AND resource_type = 'file' AND resource_id = ?").get(up.data.id);
  assert.ok(audit, '应写 file_delete 审计');
  assert.match(audit.detail, /"disk_deleted":true/);
  assert.match(audit.detail, /"affected_lab_results":1/);

  const s = await owner.json('GET', `/api/search?q=${encodeURIComponent('报告')}`);
  assert.ok(!s.data.groups.file.items.some((i) => i.ref_id === up.data.id), '删除后 FTS 索引应清理');
});

test('files：删除原件仅 owner / admin（member 即使有写权限也 403）', async () => {
  const u = await createUser(owner, { username: 'filemember', role: 'member' });
  assert.equal(u.status, 201);
  await grantMembers(owner, u.data.id, [{ member_id: member.id, scope: 'write' }]);
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'filemember', DEFAULT_PW)).status, 200);

  const up = await uploadFile(owner, { member_id: member.id, name: 'member-del.pdf' });
  assert.equal(up.status, 201);
  const del = await c.json('DELETE', `/api/files/${up.data.id}?confirm=true`);
  assert.equal(del.status, 403);
  assert.ok(fileRow(up.data.id), 'member 不得删除原件');
});
