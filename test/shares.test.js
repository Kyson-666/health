'use strict';
/**
 * 公开分享单测（v2 §5.5 + design-review §6.3 安全基线），覆盖任务书 §2 的 12 个场景。
 * 每个场景记录「期望 vs 实际」，最后一个用例打印汇总表。
 *
 * 注意：公开接口按 IP 限速 10 次/分钟，测试全部来自 127.0.0.1，
 * 因此每个用例前用 public.resetRateLimit() 清空内存计数（仅测试调用）。
 */
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord, uploadFile,
  grantMembers, DEFAULT_PW,
} = require('./_helper');

let env;
let publicMod;
let authMod;
let owner;
let anon;
let member1Client;
let member2Client;
let viewerClient;
let member1User;
let member2User;
let memberA;
let memberB;
let recordA;
let recordB;
let fileA1;
let fileA2;
let fileB1;
let contentA1;
let policyA;

const matrix = [];

function check(n, name, expected, actual, ok) {
  matrix.push({ n, name, expected, actual, ok: !!ok });
  assert.equal(!!ok, true, `场景 ${n}（${name}）期望 ${expected}，实际 ${actual}`);
}

function createShare(client, body) {
  return client.json('POST', '/api/shares', { body });
}

function shareRow(id) {
  return env.db.prepare('SELECT * FROM shares WHERE id = ?').get(id);
}

before(async () => {
  env = await createEnv('fhv-shares-');
  publicMod = require('../src/routes/public');
  authMod = require('../src/auth');

  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  anon = makeClient(env.baseUrl);

  member1User = (await createUser(owner, { username: 'share_m1', role: 'member' })).data;
  member2User = (await createUser(owner, { username: 'share_m2', role: 'member' })).data;
  const viewerUser = (await createUser(owner, { username: 'share_v1', role: 'viewer' })).data;

  memberA = (await createMember(owner, { name: '张三' })).data;
  memberB = (await createMember(owner, { name: '李四' })).data;

  recordA = (await createRecord(owner, memberA.id, {
    title: '胸部CT检查', visit_date: '2026-03-15', hospital: '协和医院', findings: '右肺上叶肺结节',
  })).data;
  recordB = (await createRecord(owner, memberB.id, { title: '别人的病历', visit_date: '2026-02-02', hospital: '社区医院' })).data;

  contentA1 = Buffer.concat([Buffer.from('%PDF-1.4 报告A1\n'), Buffer.alloc(1024, 7)]);
  fileA1 = (await uploadFile(owner, {
    member_id: memberA.id, record_id: recordA.id, name: '报告A1.pdf', content: contentA1, page_count: 3, doc_kind: '报告',
  })).data;
  fileA2 = (await uploadFile(owner, {
    member_id: memberA.id, record_id: recordA.id, name: '报告A2.pdf', content: Buffer.from('A2-bytes'), doc_kind: '发票',
  })).data;
  fileB1 = (await uploadFile(owner, {
    member_id: memberB.id, record_id: recordB.id, name: '报告B1.pdf', content: Buffer.from('B1-bytes'),
  })).data;

  const pol = await owner.json('POST', '/api/policies', {
    body: {
      member_id: memberA.id, policy_no: 'PA-2026-0001', insurer: '平安健康', product_name: '尊享医疗险',
      type: '医疗险', effective_date: '2026-01-01', expiry_date: '2027-01-10', premium: 1200,
      coverage_summary: '一般医疗保额 200 万', attachment_id: fileA2.id,
    },
  });
  assert.equal(pol.status, 201);
  policyA = pol.data;

  await grantMembers(owner, member1User.id, [{ member_id: memberA.id, scope: 'read' }]);
  await grantMembers(owner, member2User.id, [{ member_id: memberB.id, scope: 'read' }]);
  await grantMembers(owner, viewerUser.id, [{ member_id: memberA.id, scope: 'read' }]);

  member1Client = makeClient(env.baseUrl);
  member2Client = makeClient(env.baseUrl);
  viewerClient = makeClient(env.baseUrl);
  assert.equal((await login(member1Client, 'share_m1', DEFAULT_PW)).status, 200);
  assert.equal((await login(member2Client, 'share_m2', DEFAULT_PW)).status, 200);
  assert.equal((await login(viewerClient, 'share_v1', DEFAULT_PW)).status, 200);
});

beforeEach(() => { publicMod.resetRateLimit(); });

after(async () => { if (env) await env.close(); });

test('场景 1：创建分享返回 token 一次；列表不含 token / password_hash；库内只存 sha256', async () => {
  const created = await createShare(owner, { resource_type: 'record', resource_id: recordA.id, note: '给医生看' });
  assert.equal(created.status, 201);
  const token = created.data.token;
  assert.equal(typeof token, 'string');
  assert.ok(Buffer.from(token, 'base64url').length >= 32, 'token 应 ≥ 32 字节随机');
  assert.equal(created.data.has_password, false);
  assert.equal(created.data.allow_download, 1);
  assert.equal(created.data.max_views, 0);
  assert.match(created.data.expires_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'expires_at 必填');

  const row = shareRow(created.data.id);
  assert.equal(row.token_hash, authMod.sha256Hex(token), '库内只存 sha256(token)');
  assert.notEqual(row.token_hash, token);
  assert.equal(row.password_hash, '');

  const list = await owner.json('GET', '/api/shares');
  assert.equal(list.status, 200);
  const item = list.data.find((s) => s.id === created.data.id);
  assert.ok(item, '列表应含新建分享');
  const leaked = ['token', 'token_hash', 'password_hash'].filter((k) => k in item);
  check(1, '创建返回 token 一次；列表不含 token / password_hash', '201 + token；列表 0 泄露',
    `${created.status} + token(${Buffer.from(token, 'base64url').length}B)；泄露字段=[${leaked.join(',')}]`,
    created.status === 201 && leaked.length === 0);
});

test('场景 2：公开访问成功（无密码）→ 200 + 最小信息 + view_count 递增 + 审计 share_view', async () => {
  const share = (await createShare(owner, { resource_type: 'record', resource_id: recordA.id })).data;
  const meta = await anon.json('GET', `/api/public/shares/${share.token}`);
  assert.equal(meta.status, 200);
  assert.equal(meta.data.resource_type, 'record');
  assert.equal(meta.data.title, recordA.title);
  assert.equal(meta.data.date, '2026-03-15');
  assert.equal(meta.data.organization, '协和医院');
  assert.equal(meta.data.member_name, '张三');
  assert.equal(meta.data.files.length, 2);
  assert.equal(meta.data.files[0].sha256_prefix.length, 8);
  assert.equal(meta.data.allow_download, true);

  const forbiddenKeys = ['member_id', 'record_id', 'policy_id', 'id', 'token', 'view_count', 'max_views', 'created_by', 'password_hash']
    .filter((k) => k in meta.data);
  assert.equal(forbiddenKeys.length, 0, `公开响应不得含内部字段：${forbiddenKeys.join(',')}`);

  const v1 = Number(shareRow(share.id).view_count);
  const meta2 = await anon.json('GET', `/api/public/shares/${share.token}`);
  assert.equal(meta2.status, 200);
  const v2 = Number(shareRow(share.id).view_count);

  const audit = env.db.prepare("SELECT * FROM audit_logs WHERE action = 'share_view' ORDER BY id DESC LIMIT 1").get();
  assert.ok(audit, '应写 share_view 审计');
  assert.equal(audit.resource_type, 'record');
  assert.equal(audit.resource_id, recordA.id);
  assert.ok(audit.ip, '审计应含 ip');

  check(2, '无密码公开访问 200 + 最小信息 + 计数递增 + 审计', '200；view_count +1；share_view 审计',
    `${meta.status}；view_count ${v1}→${v2}；审计 ${audit ? audit.action : '无'}`,
    meta.status === 200 && v2 === v1 + 1 && !!audit);
});

test('场景 3：过期分享 → 410', async () => {
  const share = (await createShare(owner, { resource_type: 'record', resource_id: recordA.id })).data;
  env.db.prepare("UPDATE shares SET expires_at = datetime('now','localtime','-1 day') WHERE id = ?").run(share.id);
  const meta = await anon.json('GET', `/api/public/shares/${share.token}`);
  const dl = await anon.json('GET', `/api/public/shares/${share.token}/files/${fileA1.id}`);
  check(3, '过期分享', '410（meta 与下载均 410）', `${meta.status}/${dl.status}`,
    meta.status === 410 && dl.status === 410);
});

test('场景 4：已撤销分享 → 410（行保留，revoked_at 非空）', async () => {
  const share = (await createShare(owner, { resource_type: 'record', resource_id: recordA.id })).data;
  const rev = await owner.json('DELETE', `/api/shares/${share.id}`);
  assert.equal(rev.status, 200);
  assert.ok(rev.data.revoked_at, '应置 revoked_at');
  const row = shareRow(share.id);
  assert.ok(row, '撤销不删行');
  assert.ok(row.revoked_at);
  const audit = env.db.prepare("SELECT * FROM audit_logs WHERE action = 'share_revoke' ORDER BY id DESC LIMIT 1").get();
  assert.ok(audit, '应写 share_revoke 审计');
  const meta = await anon.json('GET', `/api/public/shares/${share.token}`);
  check(4, '已撤销分享', '410（行保留）', `${meta.status}（revoked_at=${row.revoked_at}）`, meta.status === 410);
});

test('场景 5：max_views 用尽 → 410', async () => {
  const share = (await createShare(owner, { resource_type: 'record', resource_id: recordA.id, max_views: 1 })).data;
  const first = await anon.json('GET', `/api/public/shares/${share.token}`);
  const second = await anon.json('GET', `/api/public/shares/${share.token}`);
  check(5, 'max_views 用尽', '200 → 410', `${first.status} → ${second.status}`,
    first.status === 200 && second.status === 410);
});

test('场景 6：带密码分享 —— 未提交密码只回 needPassword；错误密码 401；正确密码下发分享 Cookie 后可访问', async () => {
  const share = (await createShare(owner, {
    resource_type: 'record', resource_id: recordA.id, password: 'share-pass-1',
  })).data;
  assert.equal(share.has_password, true);

  const c = makeClient(env.baseUrl);
  const meta = await c.json('GET', `/api/public/shares/${share.token}`);
  assert.equal(meta.status, 200);
  assert.deepEqual(meta.data, { needPassword: true }, '未提交密码不得泄露任何资源信息');

  const wrong = await c.json('POST', `/api/public/shares/${share.token}`, { body: { password: 'wrong' } });
  assert.equal(wrong.status, 401);

  const ok = await c.json('POST', `/api/public/shares/${share.token}`, { body: { password: 'share-pass-1' } });
  assert.equal(ok.status, 200);
  const setCookie = (ok.headers.getSetCookie ? ok.headers.getSetCookie() : []).join(';');
  assert.match(setCookie, /fhv_share=/);
  assert.match(setCookie, /Path=\/api\/public/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Max-Age=1800/);
  assert.ok(c.jar.has('fhv_share'));

  const meta2 = await c.json('GET', `/api/public/shares/${share.token}`);
  assert.equal(meta2.status, 200);
  assert.equal(meta2.data.title, recordA.title);
  check(6, '密码分享：needPassword / 401 / 正确密码后可访问', 'needPassword（无资源信息）→ 401 → 200',
    `${JSON.stringify(meta.data)} → ${wrong.status} → ${meta2.status}`,
    meta.status === 200 && meta.data.needPassword === true && !('title' in meta.data)
      && wrong.status === 401 && meta2.status === 200);
});

test('场景 7：allow_download=0 → 403；allow_download=1 → 200 且字节与原件一致（含 Range 206）', async () => {
  const noDl = (await createShare(owner, {
    resource_type: 'record', resource_id: recordA.id, allow_download: 0,
  })).data;
  const denied = await anon.json('GET', `/api/public/shares/${noDl.token}/files/${fileA1.id}`);

  const dl = (await createShare(owner, { resource_type: 'record', resource_id: recordA.id })).data;
  const res = await anon.raw('GET', `/api/public/shares/${dl.token}/files/${fileA1.id}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const range = await anon.raw('GET', `/api/public/shares/${dl.token}/files/${fileA1.id}`, { headers: { range: 'bytes=0-3' } });
  check(7, '下载开关与原件字节', '403；200 且字节一致；Range 206',
    `${denied.status}；${res.status} 字节一致=${buf.equals(contentA1)}；Range ${range.status}`,
    denied.status === 403 && res.status === 200 && buf.equals(contentA1) && range.status === 206);
});

test('场景 8：跨资源越权 —— 用 A 分享的 token 下载 B 的文件 → 403/404', async () => {
  const shareA = (await createShare(owner, { resource_type: 'record', resource_id: recordA.id })).data;
  const cross = await anon.json('GET', `/api/public/shares/${shareA.token}/files/${fileB1.id}`);
  const notExist = await anon.json('GET', `/api/public/shares/${shareA.token}/files/999999`);
  check(8, '跨资源下载', '404（不泄露其它资源）', `${cross.status}/${notExist.status}`,
    (cross.status === 403 || cross.status === 404) && notExist.status === 404);
});

test('场景 9：公开接口按 IP 限速 10 次/分钟 → 429', async () => {
  const share = (await createShare(owner, { resource_type: 'record', resource_id: recordA.id })).data;
  const codes = [];
  for (let i = 0; i < 11; i++) {
    const r = await anon.json('GET', `/api/public/shares/${share.token}`);
    codes.push(r.status);
  }
  const last = await anon.json('GET', `/api/public/shares/${share.token}`);
  const retryAfter = last.headers.get('retry-after');
  check(9, '限速 10 次/分钟', '前 10 次 200，第 11 次 429（带 Retry-After）',
    `前10次=[${codes.slice(0, 10).join(',')}] 第11次=${codes[10]} Retry-After=${retryAfter}`,
    codes.slice(0, 10).every((c) => c === 200) && codes[10] === 429 && !!retryAfter);
});

test('场景 10：ACL —— member 只能分享可读资源；不可见资源 404；viewer 无创建权限 403', async () => {
  const okShare = await createShare(member1Client, { resource_type: 'record', resource_id: recordA.id });
  const invisible = await createShare(member1Client, { resource_type: 'record', resource_id: recordB.id });
  const byViewer = await createShare(viewerClient, { resource_type: 'record', resource_id: recordA.id });
  const list = await member1Client.json('GET', '/api/shares');
  const onlyOwn = list.data.every((s) => s.created_by === member1User.id);
  const ownerList = await owner.json('GET', '/api/shares');
  check(10, 'member 可读可分享 / 不可见 404 / viewer 403 / 列表只看自己',
    '201 / 404 / 403 / 仅自己',
    `${okShare.status} / ${invisible.status} / ${byViewer.status} / 仅自己=${onlyOwn}（owner 可见 ${ownerList.data.length} 条）`,
    okShare.status === 201 && invisible.status === 404 && byViewer.status === 403 && onlyOwn);
});

test('场景 11：撤销权限 —— 非创建者且非 owner/admin → 403；创建者本人与 owner 可撤销', async () => {
  const share = (await createShare(member1Client, { resource_type: 'record', resource_id: recordA.id })).data;
  const byOther = await member2Client.json('DELETE', `/api/shares/${share.id}`);
  const byOwner = await owner.json('DELETE', `/api/shares/${share.id}`);

  const share2 = (await createShare(member1Client, { resource_type: 'record', resource_id: recordA.id })).data;
  const bySelf = await member1Client.json('DELETE', `/api/shares/${share2.id}`);
  check(11, '撤销权限', '他人 403；owner 200；创建者本人 200', `${byOther.status} / ${byOwner.status} / ${bySelf.status}`,
    byOther.status === 403 && byOwner.status === 200 && bySelf.status === 200);
});

test('场景 12：公开接口不需要登录，也不接受登录 Cookie 冒充', async () => {
  const share = (await createShare(owner, {
    resource_type: 'record', resource_id: recordA.id, password: 'pw-need-1',
  })).data;

  const noCookie = makeClient(env.baseUrl);
  const r1 = await noCookie.json('GET', `/api/public/shares/${share.token}`);
  assert.deepEqual(r1.data, { needPassword: true });

  // owner 已登录（带登录会话 Cookie），但没有分享 Cookie → 仍需密码
  assert.ok(owner.jar.has('fhv_session'), 'owner 客户端应持有登录 Cookie');
  const r2 = await owner.json('GET', `/api/public/shares/${share.token}`);
  const r3 = await owner.json('GET', `/api/public/shares/${share.token}/files/${fileA1.id}`);

  // 另一个分享的分享 Cookie 不能解锁本分享
  const other = (await createShare(owner, {
    resource_type: 'record', resource_id: recordA.id, password: 'pw-other-1',
  })).data;
  const c = makeClient(env.baseUrl);
  assert.equal((await c.json('POST', `/api/public/shares/${other.token}`, { body: { password: 'pw-other-1' } })).status, 200);
  const r4 = await c.json('GET', `/api/public/shares/${share.token}`);

  check(12, '不需要登录；登录 Cookie 不可冒充；跨分享 Cookie 无效',
    'needPassword / needPassword / 401 / needPassword',
    `${JSON.stringify(r1.data)} / ${JSON.stringify(r2.data)} / ${r3.status} / ${JSON.stringify(r4.data)}`,
    r1.data.needPassword === true && r2.data.needPassword === true && r3.status === 401 && r4.data.needPassword === true);
});

test('分享参数校验：默认 7 天且必填过期时间；非法参数 400；policy / file 资源可分享', async () => {
  const { today, addDays } = require('../src/util/dates');
  const created = await createShare(owner, { resource_type: 'policy', resource_id: policyA.id });
  assert.equal(created.status, 201);
  assert.ok(created.data.expires_at.startsWith(addDays(today(), 7)), `默认应为 7 天后（${created.data.expires_at}）`);

  const meta = await anon.json('GET', `/api/public/shares/${created.data.token}`);
  assert.equal(meta.status, 200);
  assert.equal(meta.data.resource_type, 'policy');
  assert.equal(meta.data.title, '尊享医疗险');
  assert.equal(meta.data.organization, '平安健康');
  assert.equal(meta.data.files.length, 1);
  assert.equal(meta.data.files[0].id, fileA2.id, '保单分享的附件清单应为 attachment_id');

  const dl = await anon.raw('GET', `/api/public/shares/${created.data.token}/files/${fileA2.id}`);
  assert.equal(dl.status, 200);
  assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), 'A2-bytes');

  const fileShare = await createShare(owner, { resource_type: 'file', resource_id: fileA1.id });
  assert.equal(fileShare.status, 201);
  const fileMeta = await anon.json('GET', `/api/public/shares/${fileShare.data.token}`);
  assert.equal(fileMeta.data.resource_type, 'file');
  assert.equal(fileMeta.data.files.length, 1);
  assert.equal(fileMeta.data.files[0].id, fileA1.id);

  const bad = [
    { resource_type: 'nope', resource_id: recordA.id },
    { resource_type: 'record', resource_id: 0 },
    { resource_type: 'record', resource_id: recordA.id, expires_in_days: 0 },
    { resource_type: 'record', resource_id: recordA.id, expires_in_days: -1 },
    { resource_type: 'record', resource_id: recordA.id, expires_in_days: 1.5 },
    { resource_type: 'record', resource_id: recordA.id, max_views: -1 },
    { resource_type: 'record', resource_id: recordA.id, allow_download: 2 },
  ];
  const codes = [];
  for (const body of bad) codes.push((await createShare(owner, body)).status);
  assert.ok(codes.every((c) => c === 400), `非法参数应 400，实际 ${codes.join(',')}`);

  const missing = await createShare(owner, { resource_type: 'record', resource_id: 999999 });
  assert.equal(missing.status, 404);

  const unknownToken = await anon.json('GET', '/api/public/shares/this-token-does-not-exist-at-all-1234567890');
  assert.equal(unknownToken.status, 404);
});

test('分享 12 场景汇总：期望 vs 实际', async () => {
  matrix.sort((a, b) => a.n - b.n);
  const lines = matrix.map((m) => `场景 ${String(m.n).padStart(2, '0')} | ${m.name} | 期望: ${m.expected} | 实际: ${m.actual} | ${m.ok ? 'PASS' : 'FAIL'}`);
  console.log(`\n===== 分享场景矩阵（${matrix.length} 场景）=====\n${lines.join('\n')}\n全部通过: ${matrix.every((m) => m.ok)}\n`);
  assert.equal(matrix.length, 12, '应覆盖 12 个场景');
  assert.ok(matrix.every((m) => m.ok), '全部场景应通过');
});
