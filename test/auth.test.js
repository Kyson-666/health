'use strict';
/**
 * 鉴权与会话单测（v2 §4.3 / §5.1）：
 * status / setup / login / logout / me / change-password、登录限速锁定、
 * 禁用即失效、重置密码踢会话、未登录 401、上游遗留 password_hash 不被删除。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createEnv, makeClient, setupOwner, login, createUser, createMember, DEFAULT_PW } = require('./_helper');

let env;
let anon;
let owner;

before(async () => {
  env = await createEnv('fhv-auth-');
  anon = makeClient(env.baseUrl);
  // 模拟上游遗留密码体系（仅用于验证「不被删除、不再读取」）
  env.db.prepare("INSERT INTO settings(key, value) VALUES('password_hash', '{\"salt\":\"legacy\",\"hash\":\"legacy\"}')").run();
});

after(async () => { if (env) await env.close(); });

test('auth：未初始化时 GET /api/auth/status 返回 needSetup=true（Dockerfile HEALTHCHECK 依赖）', async () => {
  const r = await anon.json('GET', '/api/auth/status');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { needSetup: true, authed: false, user: null });
});

test('auth：setup 密码 < 8 位 400；成功后直接登录；users 非空再 setup 403', async () => {
  const short = await anon.json('POST', '/api/auth/setup', { body: { username: 'owner', password: '1234567' } });
  assert.equal(short.status, 400);

  owner = makeClient(env.baseUrl);
  const r = await setupOwner(owner, 'owner', DEFAULT_PW);
  assert.equal(r.status, 201);
  assert.equal(r.data.user.role, 'owner');
  assert.equal(r.data.user.username, 'owner');
  assert.ok(owner.jar.has('fhv_session'), 'setup 应直接下发会话 Cookie');

  const again = await anon.json('POST', '/api/auth/setup', { body: { username: 'other', password: DEFAULT_PW } });
  assert.equal(again.status, 403);

  const st = await owner.json('GET', '/api/auth/status');
  assert.equal(st.status, 200);
  assert.equal(st.data.needSetup, false);
  assert.equal(st.data.authed, true);
  assert.equal(st.data.user.role, 'owner');
});

test('auth：上游遗留 settings.password_hash 保留原值（不再读取，但不删除）', async () => {
  const row = env.db.prepare("SELECT value FROM settings WHERE key = 'password_hash'").get();
  assert.ok(row, '遗留键不应被删除');
  assert.equal(row.value, '{"salt":"legacy","hash":"legacy"}');
  // 登录只认 users 表：遗留哈希无法用于登录
  const c = makeClient(env.baseUrl);
  const r = await login(c, 'owner', 'legacy');
  assert.equal(r.status, 401);
});

test('auth：login 成功下发 Cookie；/api/auth/me 返回 user + role + member_ids；失败写 login_fail 审计', async () => {
  const c = makeClient(env.baseUrl);
  const bad = await login(c, 'owner', 'wrong-password');
  assert.equal(bad.status, 401);
  assert.ok(!c.jar.has('fhv_session'), '失败不应下发会话 Cookie');

  const ok = await login(c, 'owner', DEFAULT_PW);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.role, 'owner');

  const me = await c.json('GET', '/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.data.user.username, 'owner');
  assert.equal(me.data.role, 'owner');
  assert.ok(Array.isArray(me.data.member_ids));

  const rows = env.db.prepare("SELECT action, COUNT(*) AS c FROM audit_logs WHERE action IN ('login','login_fail') GROUP BY action").all();
  const map = Object.fromEntries(rows.map((r) => [r.action, Number(r.c)]));
  assert.ok(map.login >= 1, '应写 login 审计');
  assert.ok(map.login_fail >= 1, '应写 login_fail 审计');
});

test('auth：连续 5 次失败锁定 15 分钟（锁定期间即使密码正确也返回 429）', async () => {
  const created = await createUser(owner, { username: 'lockme', role: 'member' });
  assert.equal(created.status, 201);

  const c = makeClient(env.baseUrl);
  for (let i = 1; i <= 5; i++) {
    const r = await login(c, 'lockme', `bad-password-${i}`);
    assert.equal(r.status, 401, `第 ${i} 次失败应为 401`);
  }
  const locked = await login(c, 'lockme', DEFAULT_PW);
  assert.equal(locked.status, 429);

  const row = env.db.prepare("SELECT count, until FROM login_fails WHERE username = 'lockme'").get();
  assert.ok(row, '限速记录应落库');
  assert.ok(String(row.until).length >= 16, `锁定截止时间应写入（until=${row.until}）`);
});

test('auth：logout 销毁会话并清 Cookie；未登录访问受保护接口 401', async () => {
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'owner', DEFAULT_PW)).status, 200);
  assert.equal((await c.json('GET', '/api/auth/me')).status, 200);

  const out = await c.json('POST', '/api/auth/logout');
  assert.equal(out.status, 200);
  assert.equal((await c.json('GET', '/api/auth/me')).status, 401);
  const st = await c.json('GET', '/api/auth/status');
  assert.equal(st.data.authed, false);

  const noAuth = await makeClient(env.baseUrl).json('GET', '/api/members');
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.data.error, /未登录/);
});

test('auth：change-password 校验旧密码；改后仅保留当前会话', async () => {
  const u = await createUser(owner, { username: 'pwuser', role: 'member' });
  assert.equal(u.status, 201);

  const c1 = makeClient(env.baseUrl);
  const c2 = makeClient(env.baseUrl);
  assert.equal((await login(c1, 'pwuser', DEFAULT_PW)).status, 200);
  assert.equal((await login(c2, 'pwuser', DEFAULT_PW)).status, 200);

  const wrong = await c1.json('POST', '/api/auth/change-password', { body: { old_password: 'nope', new_password: 'newpassword1' } });
  assert.equal(wrong.status, 400);

  const ok = await c1.json('POST', '/api/auth/change-password', { body: { old_password: DEFAULT_PW, new_password: 'newpassword1' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.other_sessions_destroyed, 1);

  assert.equal((await c1.json('GET', '/api/auth/me')).status, 200, '当前会话应保留');
  assert.equal((await c2.json('GET', '/api/auth/me')).status, 401, '其它会话应失效');
  assert.equal((await login(makeClient(env.baseUrl), 'pwuser', 'newpassword1')).status, 200);
  assert.equal((await login(makeClient(env.baseUrl), 'pwuser', DEFAULT_PW)).status, 401);
});

test('auth：账号被禁用（status=disabled）后其现有会话立即失效 → 401', async () => {
  const u = await createUser(owner, { username: 'disableme', role: 'member' });
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'disableme', DEFAULT_PW)).status, 200);
  assert.equal((await c.json('GET', '/api/auth/me')).status, 200);

  const upd = await owner.json('PUT', `/api/users/${u.data.id}`, { body: { status: 'disabled' } });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.status, 'disabled');

  assert.equal((await c.json('GET', '/api/auth/me')).status, 401, '禁用后旧 Cookie 应失效');
  assert.equal((await login(makeClient(env.baseUrl), 'disableme', DEFAULT_PW)).status, 401, '禁用账号不可登录');
});

test('auth：owner 重置密码 → 该账号全部会话失效，旧 Cookie 401', async () => {
  const u = await createUser(owner, { username: 'resetme', role: 'member' });
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'resetme', DEFAULT_PW)).status, 200);

  const r = await owner.json('POST', `/api/users/${u.data.id}/reset-password`, { body: { password: 'reset-password-1' } });
  assert.equal(r.status, 200);
  assert.ok(r.data.sessions_destroyed >= 1);

  assert.equal((await c.json('GET', '/api/auth/me')).status, 401);
  assert.equal((await login(makeClient(env.baseUrl), 'resetme', 'reset-password-1')).status, 200);
  assert.equal((await login(makeClient(env.baseUrl), 'resetme', DEFAULT_PW)).status, 401);
});

test('auth：账号管理仅 owner（admin 建号 403）；授权变更 owner + admin', async () => {
  const adminCreated = await createUser(owner, { username: 'admin1', role: 'admin' });
  assert.equal(adminCreated.status, 201);
  const admin = makeClient(env.baseUrl);
  assert.equal((await login(admin, 'admin1', DEFAULT_PW)).status, 200);

  const tryCreate = await admin.json('POST', '/api/users', { body: { username: 'nope', password: DEFAULT_PW, role: 'member' } });
  assert.equal(tryCreate.status, 403);

  const member = await createUser(owner, { username: 'grantmember', role: 'member' });
  const m = await createMember(owner, { name: '授权对象' });
  assert.equal(m.status, 201);

  // admin 可变更授权（owner + admin）
  const byAdmin = await grantMembersBy(admin, member.data.id, [{ member_id: m.data.id, scope: 'read' }]);
  assert.equal(byAdmin.status, 200);
  const grants = await admin.json('GET', `/api/users/${member.data.id}/grants`);
  assert.equal(grants.status, 200);
  assert.equal(grants.data.member_grants.length, 1);

  // member 不可变更授权
  const memberClient = makeClient(env.baseUrl);
  assert.equal((await login(memberClient, 'grantmember', DEFAULT_PW)).status, 200);
  const byMember = await grantMembersBy(memberClient, member.data.id, []);
  assert.equal(byMember.status, 403);
});

function grantMembersBy(client, userId, grants) {
  return client.json('PUT', `/api/users/${userId}/grants`, { body: { grants } });
}
