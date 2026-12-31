'use strict';
/**
 * perms 只读权限快照单测（GET /api/auth/me|status / POST /api/auth/login 的 perms 字段）。
 *
 * 口径（前后端共用权限契约，后端保持 src/acl.js 判定语义不动，只扩展只读输出）：
 *   - owner / admin：full=true；writable_member_ids = 全部 members；writable_record_ids = 全部 records
 *   - viewer：writable_member_ids / writable_record_ids 恒 []（即便 member_grants 被授 write），caps 全 false 类
 *   - member：成员级 write 授权 → 该成员 + 其病历进 writable 列表；记录级 write 授权 → 仅该记录可写
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord,
  grantMembers, grantRecords, DEFAULT_PW,
} = require('./_helper');

let env;
let owner;
let memberA;
let memberB;
let recA1;
let recA2;
let recB1;
let recB2;

const mePerms = async (client) => {
  const r = await client.json('GET', '/api/auth/me');
  assert.equal(r.status, 200);
  return r.data.perms;
};

before(async () => {
  env = await createEnv('fhv-perms-');
  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);

  memberA = (await createMember(owner, { name: '成员A' })).data;
  memberB = (await createMember(owner, { name: '成员B' })).data;
  recA1 = (await createRecord(owner, memberA.id, { title: 'A-病历1' })).data;
  recA2 = (await createRecord(owner, memberA.id, { title: 'A-病历2' })).data;
  recB1 = (await createRecord(owner, memberB.id, { title: 'B-病历1' })).data;
  recB2 = (await createRecord(owner, memberB.id, { title: 'B-病历2' })).data;
});

after(async () => { if (env) await env.close(); });

test('perms：owner full=true 且 writable 列表 = 全部成员 / 全部病历；caps 覆盖 CAP_NAMES', async () => {
  const acl = require('../src/acl');
  const p = await mePerms(owner);
  assert.equal(p.role, 'owner');
  assert.equal(p.full, true);
  assert.deepEqual(p.writable_member_ids, [memberA.id, memberB.id]);
  assert.deepEqual(p.writable_record_ids, [recA1.id, recA2.id, recB1.id, recB2.id]);
  for (const name of acl.CAP_NAMES) assert.equal(p.caps[name], true, `owner caps.${name} 应为 true`);
  assert.equal(p.caps.manage_members, true);
  assert.equal(p.caps.manage_users, true);
  assert.equal(p.caps.backup_restore, true);
  assert.equal(p.caps.delete_originals, true);
});

test('perms：viewer 授权 2 成员只读 → writable 列表为空、只读能力位为 false；只读写接口仍 403/404', async () => {
  const u = await createUser(owner, { username: 'vread', role: 'viewer' });
  assert.equal(u.status, 201);
  await grantMembers(owner, u.data.id, [
    { member_id: memberA.id, scope: 'read' },
    { member_id: memberB.id, scope: 'read' },
  ]);
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'vread', DEFAULT_PW)).status, 200);

  const p = await mePerms(c);
  assert.equal(p.role, 'viewer');
  assert.equal(p.full, false);
  assert.deepEqual(p.writable_member_ids, []);
  assert.deepEqual(p.writable_record_ids, []);
  // viewer 只保留「自助登录 + 只读访问授权范围」两项能力，其余写 / 管理能力一律 false
  assert.equal(p.caps.login_self, true);
  assert.equal(p.caps.access_granted_data, true);
  for (const name of ['manage_members', 'manage_users', 'manage_grants', 'manage_shares',
    'backup_restore', 'delete_originals', 'manage_ai_indicators']) {
    assert.equal(p.caps[name], false, `viewer caps.${name} 应为 false`);
  }
  assert.equal(p.caps.manage_members, false);
  assert.equal(p.caps.delete_originals, false);

  // 只读角色写接口仍被拦截：可见范围写 403；不可见成员写 404
  const w1 = await c.json('PUT', `/api/members/${memberA.id}`, { body: { name: 'viewer-改名' } });
  assert.equal(w1.status, 403);
  const w2 = await c.json('PUT', `/api/records/${recA1.id}`, { body: { title: 'viewer-改名' } });
  assert.equal(w2.status, 403);
  const del = await c.json('DELETE', `/api/records/${recA1.id}`);
  assert.equal(del.status, 403);
});

test('perms：viewer 即便 member_grants 被授 write → writable 列表仍为 []（canWrite 对 viewer 恒 false）', async () => {
  const u = await createUser(owner, { username: 'vwrite', role: 'viewer' });
  assert.equal(u.status, 201);
  const g = await grantMembers(owner, u.data.id, [{ member_id: memberA.id, scope: 'write' }]);
  assert.equal(g.status, 200);

  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'vwrite', DEFAULT_PW)).status, 200);
  const p = await mePerms(c);
  assert.deepEqual(p.writable_member_ids, [], 'viewer 被授 write 也不可写');
  assert.deepEqual(p.writable_record_ids, []);
  const w = await c.json('PUT', `/api/members/${memberA.id}`, { body: { name: 'x' } });
  assert.equal(w.status, 403);
});

test('perms：member 对 A write / 对 B read → 仅 A 及其病历进 writable 列表', async () => {
  const u = await createUser(owner, { username: 'mwrite', role: 'member' });
  assert.equal(u.status, 201);
  await grantMembers(owner, u.data.id, [
    { member_id: memberA.id, scope: 'write' },
    { member_id: memberB.id, scope: 'read' },
  ]);
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'mwrite', DEFAULT_PW)).status, 200);

  const p = await mePerms(c);
  assert.equal(p.role, 'member');
  assert.equal(p.full, false);
  assert.deepEqual(p.writable_member_ids, [memberA.id]);
  assert.deepEqual(p.writable_record_ids, [recA1.id, recA2.id]);
  assert.equal(p.caps.manage_members, false);
  assert.equal(p.caps.manage_grants, false);
  assert.equal(p.caps.manage_shares, true, 'member 具备 manage_shares（own_rw）');

  // 与写接口实际判定一致：A 可写 / B 只读 403
  assert.equal((await c.json('PUT', `/api/members/${memberA.id}`, { body: { name: 'A-改名' } })).status, 200);
  assert.equal((await c.json('PUT', `/api/members/${memberB.id}`, { body: { name: 'B-改名' } })).status, 403);
});

test('perms：member 记录级 write 授权单独记录可写（成员级仍 read），其余病历不可写', async () => {
  const u = await createUser(owner, { username: 'mrec', role: 'member' });
  assert.equal(u.status, 201);
  await grantMembers(owner, u.data.id, [{ member_id: memberB.id, scope: 'read' }]);
  const g = await grantRecords(owner, recB1.id, [{ user_id: u.data.id, scope: 'write' }]);
  assert.equal(g.status, 200);

  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'mrec', DEFAULT_PW)).status, 200);
  const p = await mePerms(c);
  assert.deepEqual(p.writable_member_ids, [], '成员级只有 read → 成员不在 writable 列表');
  assert.deepEqual(p.writable_record_ids, [recB1.id], '仅记录级 write 的那条病历可写');

  assert.equal((await c.json('PUT', `/api/records/${recB1.id}`, { body: { title: 'B-1-改名' } })).status, 200);
  assert.equal((await c.json('PUT', `/api/records/${recB2.id}`, { body: { title: 'B-2-改名' } })).status, 403);
});

test('perms：status（已登录）/ login / me 三处输出同一 perms 快照', async () => {
  const c = makeClient(env.baseUrl);
  const lg = await login(c, 'owner', DEFAULT_PW);
  assert.equal(lg.status, 200);
  assert.ok(lg.data.perms, 'login 响应应带 perms');
  const st = await c.json('GET', '/api/auth/status');
  assert.equal(st.status, 200);
  assert.equal(st.data.authed, true);
  assert.ok(st.data.perms, 'status 已登录分支应带 perms');
  const me = await mePerms(c);
  assert.deepEqual(st.data.perms, me);
  assert.deepEqual(lg.data.perms, me);

  // 未登录 status 保持原结构（不新增 perms 键，兼容既有断言）
  const anon = await makeClient(env.baseUrl).json('GET', '/api/auth/status');
  assert.equal(anon.status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(anon.data, 'perms'), false);
});
