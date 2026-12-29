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

/* ---------------- 批量删除（构造数据：临时 DATA_DIR + 随机字节，无真实患者信息） ---------------- */

test('files：batch-delete 正常批删——复用单删内部逻辑，DB 行 + 磁盘文件消失 + 双审计 + results 逐条正确', async () => {
  const upA = await uploadFile(owner, { member_id: member.id, name: '批删A.pdf', content: Buffer.from('batch-del-aaa') });
  const upB = await uploadFile(owner, { member_id: member.id, name: '批删B.pdf', content: Buffer.from('batch-del-bbb') });
  const upC = await uploadFile(owner, { member_id: member.id, name: '批删C.pdf', content: Buffer.from('batch-del-ccc') });
  assert.equal(upA.status, 201); assert.equal(upB.status, 201); assert.equal(upC.status, 201);
  const disk = (up) => path.join(env.config.UPLOAD_DIR, fileRow(up.data.id).stored_name);
  const diskA = disk(upA); const diskB = disk(upB); const diskC = disk(upC);
  assert.ok(fs.existsSync(diskA) && fs.existsSync(diskB) && fs.existsSync(diskC), '上传后磁盘应有文件');

  const ghost = Math.max(upA.data.id, upB.data.id, upC.data.id) + 100000;
  const r = await owner.json('POST', '/api/files/batch-delete', { body: { ids: [upA.data.id, ghost, upB.data.id], confirm: true } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.deleted, 2);
  assert.equal(r.data.failed, 1, '不存在的 id 计入 failed');
  assert.equal(r.data.results.length, 3);
  const byId = Object.fromEntries(r.data.results.map((x) => [String(x.id), x]));
  assert.equal(byId[String(upA.data.id)].ok, true);
  assert.equal(byId[String(upA.data.id)].disk_deleted, true);
  assert.equal(byId[String(upB.data.id)].ok, true);
  assert.equal(byId[String(ghost)].ok, false);
  assert.match(byId[String(ghost)].error, /不存在/);

  assert.equal(fileRow(upA.data.id), undefined, '批删后 DB 行应消失');
  assert.equal(fileRow(upB.data.id), undefined);
  assert.equal(fs.existsSync(diskA), false, '批删后磁盘原件必须物理消失');
  assert.equal(fs.existsSync(diskB), false);
  assert.ok(fileRow(upC.data.id) && fs.existsSync(diskC), '未选中的附件不受影响');

  // 每个成功 id 各写一条 file_delete（与单删共用内部函数），整体再记一条 file_batch_delete
  for (const id of [upA.data.id, upB.data.id]) {
    const a = env.db.prepare("SELECT * FROM audit_logs WHERE action = 'file_delete' AND resource_type = 'file' AND resource_id = ?").get(id);
    assert.ok(a, `id=${id} 应写 file_delete 审计`);
    assert.match(a.detail, /"disk_deleted":true/);
  }
  const batchAudit = env.db.prepare("SELECT * FROM audit_logs WHERE action = 'file_batch_delete' ORDER BY id DESC LIMIT 1").get();
  assert.ok(batchAudit, '应写 file_batch_delete 汇总审计');
  assert.match(batchAudit.detail, /"deleted":2/);
  assert.match(batchAudit.detail, /"failed":1/);
  assert.match(batchAudit.detail, /"results":\[/, '审计 detail 应含每个 id 的结果摘要');

  // FTS 清理（与单删一致）
  const s = await owner.json('GET', `/api/search?q=${encodeURIComponent('批删A')}`);
  assert.ok(!s.data.groups.file.items.some((i) => i.ref_id === upA.data.id), '批删后 FTS 索引应清理');
});

test('files：batch-delete 校验——无 confirm 400 / viewer 403 / 空 ids 400 / 超 200 上限 400', async () => {
  const up = await uploadFile(owner, { member_id: member.id, name: '批删守卫.pdf', content: Buffer.from('batch-guard') });
  assert.equal(up.status, 201);

  const noConfirm = await owner.json('POST', '/api/files/batch-delete', { body: { ids: [up.data.id] } });
  assert.equal(noConfirm.status, 400);
  assert.match(noConfirm.data.error, /confirm/, '400 文案应提示 confirm');
  assert.ok(fileRow(up.data.id), '未确认不得删除');
  assert.ok(fs.existsSync(path.join(env.config.UPLOAD_DIR, fileRow(up.data.id).stored_name)), '未确认磁盘文件应保留');

  const v = await createUser(owner, { username: 'batchviewer', role: 'viewer' });
  assert.equal(v.status, 201);
  const vc = makeClient(env.baseUrl);
  assert.equal((await login(vc, 'batchviewer', DEFAULT_PW)).status, 200);
  const denied = await vc.json('POST', '/api/files/batch-delete', { body: { ids: [up.data.id], confirm: true } });
  assert.equal(denied.status, 403, 'viewer 无 delete_originals 能力');
  assert.ok(fileRow(up.data.id), 'viewer 请求不得删除');

  const empty = await owner.json('POST', '/api/files/batch-delete', { body: { ids: [], confirm: true } });
  assert.equal(empty.status, 400);
  const tooMany = await owner.json('POST', '/api/files/batch-delete', {
    body: { ids: Array.from({ length: 201 }, (_, i) => 900000 + i), confirm: true },
  });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.data.error, /200/);

  const badId = await owner.json('POST', '/api/files/batch-delete', { body: { ids: ['abc'], confirm: true } });
  assert.equal(badId.status, 200, '非法 id 记入逐条结果而非整体失败');
  assert.equal(badId.data.deleted, 0);
  assert.equal(badId.data.failed, 1);
  assert.match(badId.data.results[0].error, /非法/);

  const cleanup = await owner.json('DELETE', `/api/files/${up.data.id}?confirm=true`);
  assert.equal(cleanup.status, 200, '单删路由（重构后）仍正常');
  assert.equal(cleanup.data.disk_deleted, true);
  assert.equal(fileRow(up.data.id), undefined);
});
