'use strict';
/**
 * 权限矩阵单测（v2 §4.1 / §4.2，任务书 §3 的 14 个互斥场景）。
 * 每个场景记录「期望 vs 实际」，最后一个用例打印汇总表。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord,
  grantMembers, grantRecords, DEFAULT_PW,
} = require('./_helper');

let env;
let acl;
let owner;
let ownerId;
let adminClient;
let memberClient;
let viewerClient;
let adminUser;
let memberUser;
let viewerUser;
let memberA;
let memberB;
let recA1;
let recA2;
let recB1;

const matrix = [];

function check(n, name, expected, actual, ok) {
  matrix.push({ n, name, expected, actual, ok: !!ok });
  assert.equal(!!ok, true, `场景 ${n}（${name}）期望 ${expected}，实际 ${actual}`);
}

before(async () => {
  env = await createEnv('fhv-acl-');
  acl = require('../src/acl');   // 惰性 require：DATA_DIR 已由 createEnv 设置

  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  ownerId = (await owner.json('GET', '/api/auth/me')).data.user.id;

  adminUser = (await createUser(owner, { username: 'admin1', role: 'admin' })).data;
  memberUser = (await createUser(owner, { username: 'member1', role: 'member' })).data;
  viewerUser = (await createUser(owner, { username: 'viewer1', role: 'viewer' })).data;

  memberA = (await createMember(owner, { name: '成员A' })).data;
  memberB = (await createMember(owner, { name: '成员B' })).data;
  recA1 = (await createRecord(owner, memberA.id, { title: 'A-病历1' })).data;
  recA2 = (await createRecord(owner, memberA.id, { title: 'A-病历2' })).data;
  recB1 = (await createRecord(owner, memberB.id, { title: 'B-病历1' })).data;

  await grantMembers(owner, memberUser.id, [{ member_id: memberA.id, scope: 'read' }]);
  await grantMembers(owner, viewerUser.id, [{ member_id: memberA.id, scope: 'read' }]);

  adminClient = makeClient(env.baseUrl);
  memberClient = makeClient(env.baseUrl);
  viewerClient = makeClient(env.baseUrl);
  assert.equal((await login(adminClient, 'admin1', DEFAULT_PW)).status, 200);
  assert.equal((await login(memberClient, 'member1', DEFAULT_PW)).status, 200);
  assert.equal((await login(viewerClient, 'viewer1', DEFAULT_PW)).status, 200);
});

after(async () => { if (env) await env.close(); });

test('场景 1：未登录访问 /api/members → 401', async () => {
  const r = await makeClient(env.baseUrl).json('GET', '/api/members');
  check(1, '未登录访问 /api/members', '401', String(r.status), r.status === 401);
});

test('场景 2：owner 读/写任意成员 → 200', async () => {
  const rd = await owner.json('GET', `/api/members/${memberB.id}`);
  const wr = await owner.json('PUT', `/api/members/${memberB.id}`, {
    body: { name: '成员B', gender: '女', birth_date: '1985-02-02', relationship: '配偶' },
  });
  check(2, 'owner 读/写任意成员', '200/200', `${rd.status}/${wr.status}`, rd.status === 200 && wr.status === 200);
});

test('场景 3：admin 读/写任意成员 → 200；admin 建号 → 403', async () => {
  const rd = await adminClient.json('GET', `/api/members/${memberB.id}`);
  const wr = await adminClient.json('PUT', `/api/members/${memberB.id}`, {
    body: { name: '成员B', gender: '女', birth_date: '1985-02-02', relationship: '配偶' },
  });
  const create = await adminClient.json('POST', '/api/users', { body: { username: 'by_admin', password: DEFAULT_PW, role: 'member' } });
  check(3, 'admin 读/写成员 200；建号 403', '200/200/403', `${rd.status}/${wr.status}/${create.status}`,
    rd.status === 200 && wr.status === 200 && create.status === 403);
});

test('场景 4：member 仅被授权成员 A：读 A → 200；读 B 详情 → 404；列表不含 B', async () => {
  const a = await memberClient.json('GET', `/api/members/${memberA.id}`);
  const b = await memberClient.json('GET', `/api/members/${memberB.id}`);
  const list = await memberClient.json('GET', '/api/members');
  const ids = (list.data || []).map((m) => m.id);
  check(4, 'member 读 A 200 / 读 B 404 / 列表不含 B', '200/404/不含B',
    `${a.status}/${b.status}/${ids.includes(memberB.id) ? '含B' : '不含B'}`,
    a.status === 200 && b.status === 404 && ids.includes(memberA.id) && !ids.includes(memberB.id));
});

test('场景 5：member 对只读授权（scope=read）成员写 → 403', async () => {
  const w = await memberClient.json('PUT', `/api/members/${memberA.id}`, { body: { name: '成员A-改名' } });
  check(5, 'member 对只读成员写', '403', String(w.status), w.status === 403);
});

test('场景 6：member 对记录级 write 授权的记录可写（成员级仍为 read）', async () => {
  const g = await grantRecords(owner, recA1.id, [{ user_id: memberUser.id, scope: 'write' }]);
  assert.equal(g.status, 200);
  const w = await memberClient.json('PUT', `/api/records/${recA1.id}`, { body: { title: 'A-病历1（记录级可写）' } });
  check(6, '记录级 write 授权 → 可写', '200', String(w.status), w.status === 200);
});

test('场景 7：viewer 读授权范围 → 200；写 → 403；角色能力判定不可创建分享', async () => {
  const rd = await viewerClient.json('GET', `/api/members/${memberA.id}`);
  const wr = await viewerClient.json('PUT', `/api/members/${memberA.id}`, { body: { name: 'viewer-改名' } });
  const canShare = acl.hasCap({ role: 'viewer' }, 'manage_shares');
  check(7, 'viewer 读 200 / 写 403 / 不可创建分享', '200/403/false', `${rd.status}/${wr.status}/${canShare}`,
    rd.status === 200 && wr.status === 403 && canShare === false);
});

test('场景 8：记录级授权存在时以记录级为准（read+write 可写；write+read 只读）', async () => {
  // 8a：成员级 read + 记录级 write → 可写
  const a = await memberClient.json('PUT', `/api/records/${recA1.id}`, { body: { title: 'A-病历1（再次写入）' } });
  // 8b：成员级 write + 记录级 read → 只读
  const mg = await grantMembers(owner, memberUser.id, [{ member_id: memberA.id, scope: 'write' }]);
  assert.equal(mg.status, 200);
  const rg = await grantRecords(owner, recA2.id, [{ user_id: memberUser.id, scope: 'read' }]);
  assert.equal(rg.status, 200);
  const b = await memberClient.json('PUT', `/api/records/${recA2.id}`, { body: { title: 'A-病历2（应被拒绝）' } });
  const bRead = await memberClient.json('GET', `/api/records/${recA2.id}`);
  check(8, '记录级优先：read+write 可写 / write+read 只读', '200/403（读 200）',
    `${a.status}/${b.status}（读 ${bRead.status}）`,
    a.status === 200 && b.status === 403 && bRead.status === 200);
});

test('场景 9：授权变更后立即生效（member_grants 覆盖式 PUT）', async () => {
  const g = await grantMembers(owner, memberUser.id, [{ member_id: memberB.id, scope: 'read' }]);
  assert.equal(g.status, 200);
  const a = await memberClient.json('GET', `/api/members/${memberA.id}`);
  const b = await memberClient.json('GET', `/api/members/${memberB.id}`);
  check(9, '覆盖式授权后立即生效（A→404，B→200）', '404/200', `${a.status}/${b.status}`, a.status === 404 && b.status === 200);
  // 恢复：member1 → A(write)，B 不再可见（供场景 13 使用）
  await grantMembers(owner, memberUser.id, [{ member_id: memberA.id, scope: 'write' }]);
});

test('场景 10：账号被禁用（status=disabled）后其现有会话失效 → 401', async () => {
  const u = await createUser(owner, { username: 'matrix_disabled', role: 'member' });
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'matrix_disabled', DEFAULT_PW)).status, 200);
  const before = await c.json('GET', '/api/auth/me');
  const upd = await owner.json('PUT', `/api/users/${u.data.id}`, { body: { status: 'disabled' } });
  assert.equal(upd.status, 200);
  const after2 = await c.json('GET', '/api/auth/me');
  check(10, '账号禁用后现有会话失效', '200 → 401', `${before.status} → ${after2.status}`,
    before.status === 200 && after2.status === 401);
});

test('场景 11：owner 重置某账号密码 → 该账号全部会话失效 → 旧 Cookie 401', async () => {
  const u = await createUser(owner, { username: 'matrix_reset', role: 'member' });
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'matrix_reset', DEFAULT_PW)).status, 200);
  const before = await c.json('GET', '/api/auth/me');
  const r = await owner.json('POST', `/api/users/${u.data.id}/reset-password`, { body: { password: 'matrix-new-pw-1' } });
  assert.equal(r.status, 200);
  const after2 = await c.json('GET', '/api/auth/me');
  check(11, '重置密码踢掉全部会话', '200 → 401', `${before.status} → ${after2.status}`,
    before.status === 200 && after2.status === 401);
});

test('场景 12：删除最后一个 owner → 400/409；删除自己 → 400', async () => {
  const self = await owner.json('DELETE', `/api/users/${ownerId}`);
  const o2 = await createUser(owner, { username: 'owner2', role: 'owner' });
  assert.equal(o2.status, 201);
  const dis = await owner.json('PUT', `/api/users/${o2.data.id}`, { body: { status: 'disabled' } });
  assert.equal(dis.status, 200, '两个 owner 时允许禁用其中一个');
  const last = await owner.json('DELETE', `/api/users/${o2.data.id}`);
  check(12, '删除自己 400；删除最后一个可用 owner 409', '400/409', `${self.status}/${last.status}`,
    self.status === 400 && (last.status === 400 || last.status === 409));
});

test('场景 13：越权枚举 —— 不存在的 record_id 与存在但无权的 record_id 响应一致（均 404）', async () => {
  const ghost = await memberClient.json('GET', '/api/records/999999');
  const real = await memberClient.json('GET', `/api/records/${recB1.id}`);
  const same = JSON.stringify(ghost.data) === JSON.stringify(real.data);
  check(13, '不存在 vs 无权 record 响应一致', '404/404 且响应体相同',
    `${ghost.status}/${real.status} 响应体${same ? '相同' : '不同'}`,
    ghost.status === 404 && real.status === 404 && same);
});

test('场景 14：搜索结果只包含可见成员的数据', async () => {
  const q = encodeURIComponent('病历');
  const asMember = await memberClient.json('GET', `/api/search?q=${q}`);
  const asOwner = await owner.json('GET', `/api/search?q=${q}`);
  const memberHits = (asMember.data.groups.record.items || []).map((i) => i.member_id);
  const ownerHits = (asOwner.data.groups.record.items || []).map((i) => i.member_id);
  const onlyA = memberHits.length > 0 && memberHits.every((id) => id === memberA.id);
  check(14, '搜索只含可见成员数据（owner 可见全部）', 'member 仅 A；owner 含 A 与 B',
    `member=[${[...new Set(memberHits)].join(',')}] owner=[${[...new Set(ownerHits)].join(',')}]`,
    asMember.status === 200 && onlyA && ownerHits.includes(memberB.id) && ownerHits.includes(memberA.id));
});

test('权限矩阵汇总：14 个场景「期望 vs 实际」', async () => {
  matrix.sort((a, b) => a.n - b.n);
  const lines = matrix.map((m) => `场景 ${String(m.n).padStart(2, '0')} | ${m.name} | 期望: ${m.expected} | 实际: ${m.actual} | ${m.ok ? 'PASS' : 'FAIL'}`);
  console.log(`\n===== 权限矩阵（${matrix.length} 场景）=====\n${lines.join('\n')}\n全部通过: ${matrix.every((m) => m.ok)}\n`);
  assert.equal(matrix.length, 14, '应覆盖 14 个场景');
  assert.ok(matrix.every((m) => m.ok), '全部场景应通过');
});
