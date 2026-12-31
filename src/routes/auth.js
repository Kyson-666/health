'use strict';
/**
 * 认证路由（v2 §5.1）。
 * /status /setup /login 免登录；/logout /me /change-password 需登录。
 */
const config = require('../config');
const { HttpError, readJson, cleanStr } = require('../http');
const auth = require('../auth');
const acl = require('../acl');
const { writeAudit } = require('../audit');

const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;
const MIN_PASSWORD = 8;

function validateUsername(v) {
  const s = cleanStr(v, 32);
  if (!USERNAME_RE.test(s)) throw new HttpError(400, '用户名需为 3-32 位字母、数字、下划线、点或连字符');
  return s;
}

function validatePassword(v) {
  const s = String(v ?? '');
  if (s.length < MIN_PASSWORD) throw new HttpError(400, `密码至少 ${MIN_PASSWORD} 位`);
  if (s.length > 128) throw new HttpError(400, '密码长度不能超过 128 位');
  return s;
}

function userCount(db) {
  return Number(db.prepare('SELECT COUNT(*) AS c FROM users').get().c);
}

function publicUser(u) {
  return { id: u.id, username: u.username, display_name: u.display_name, role: u.role, status: u.status };
}

function issueCookie(ctx, sid) {
  ctx.res.setHeader('Set-Cookie', auth.cookieHeader(auth.packCookieValue(ctx.db, sid), config.SESSION_TTL_S));
}

const routes = [
  {
    method: 'GET',
    path: '/api/auth/status',
    public: true,
    handler: async (ctx) => {
      const needSetup = userCount(ctx.db) === 0;
      const s = auth.authenticate(ctx.db, ctx.req);
      // 已登录分支附带只读权限快照 perms（未登录保持原结构，不新增字段）
      return {
        needSetup,
        authed: !!s,
        user: s ? publicUser(s.user) : null,
        ...(s ? { perms: acl.permsFor(ctx.db, s.user) } : {}),
      };
    },
  },
  {
    method: 'POST',
    path: '/api/auth/setup',
    public: true,
    handler: async (ctx) => {
      if (userCount(ctx.db) > 0) throw new HttpError(403, '系统已完成初始化，请直接登录');
      const b = await readJson(ctx.req);
      const username = validateUsername(b.username);
      const password = validatePassword(b.password);
      const displayName = cleanStr(b.display_name, 50) || username;
      const info = ctx.db.prepare(
        "INSERT INTO users(username, display_name, password_hash, role, status) VALUES(?, ?, ?, 'owner', 'active')",
      ).run(username, displayName, auth.hashPassword(password));
      const userId = Number(info.lastInsertRowid);
      // 上游遗留 settings.password_hash 仅「不再读取」，按任务书要求保留该键不动（不删除、不清空）
      const { sid } = auth.createSession(ctx.db, {
        user_id: userId,
        ip: ctx.ip,
        ua: String(ctx.req.headers['user-agent'] || ''),
      });
      issueCookie(ctx, sid);
      writeAudit(ctx.db, {
        user_id: userId,
        action: 'user_change',
        resource_type: 'user',
        resource_id: userId,
        ip: ctx.ip,
        detail: { op: 'setup_owner', username },
      });
      ctx.status = 201;
      return { ok: true, user: { id: userId, username, display_name: displayName, role: 'owner', status: 'active' } };
    },
  },
  {
    method: 'POST',
    path: '/api/auth/login',
    public: true,
    handler: async (ctx) => {
      const b = await readJson(ctx.req);
      const username = cleanStr(b.username, 32);
      const password = String(b.password ?? '');
      if (!username || !password) throw new HttpError(400, '请输入用户名和密码');
      if (auth.isLocked(ctx.db, ctx.ip, username)) {
        throw new HttpError(429, `尝试次数过多，请 ${auth.LOCK_MINUTES} 分钟后再试`);
      }
      const row = ctx.db.prepare('SELECT * FROM users WHERE username = ?').get(username);
      const pwOk = auth.verifyUserPassword(password, row ? row.password_hash : null);
      if (!row || !pwOk || row.status !== 'active') {
        const fail = auth.recordFail(ctx.db, ctx.ip, username);
        writeAudit(ctx.db, {
          user_id: row ? row.id : null,
          action: 'login_fail',
          resource_type: 'user',
          resource_id: row ? row.id : null,
          ip: ctx.ip,
          detail: { username, reason: row ? (row.status !== 'active' ? 'disabled' : 'bad_password') : 'no_such_user', locked: fail.locked },
        });
        throw new HttpError(401, fail.locked ? `密码错误次数过多，账号已锁定 ${auth.LOCK_MINUTES} 分钟` : '用户名或密码错误');
      }
      auth.clearFails(ctx.db, ctx.ip, username);
      const { sid } = auth.createSession(ctx.db, {
        user_id: row.id,
        ip: ctx.ip,
        ua: String(ctx.req.headers['user-agent'] || ''),
      });
      ctx.db.prepare("UPDATE users SET last_login_at = datetime('now','localtime') WHERE id = ?").run(row.id);
      issueCookie(ctx, sid);
      writeAudit(ctx.db, {
        user_id: row.id,
        action: 'login',
        resource_type: 'user',
        resource_id: row.id,
        ip: ctx.ip,
        detail: {},
      });
      return { ok: true, user: publicUser(row), perms: acl.permsFor(ctx.db, row) };
    },
  },
  {
    method: 'POST',
    path: '/api/auth/logout',
    handler: async (ctx) => {
      auth.destroySession(ctx.db, ctx.sidHash);
      ctx.res.setHeader('Set-Cookie', auth.cookieHeader('', 0));
      return { ok: true };
    },
  },
  {
    method: 'GET',
    path: '/api/auth/me',
    handler: async (ctx) => ({
      user: publicUser(ctx.user),
      role: ctx.user.role,
      member_ids: acl.accessibleMemberIds(ctx.db, ctx.user),
      perms: acl.permsFor(ctx.db, ctx.user),
    }),
  },
  {
    method: 'POST',
    path: '/api/auth/change-password',
    handler: async (ctx) => {
      const b = await readJson(ctx.req);
      const row = ctx.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(ctx.user.id);
      const oldPw = String(b.old_password ?? b.current ?? '');
      if (!row || !auth.verifyPassword(oldPw, row.password_hash)) throw new HttpError(400, '当前密码不正确');
      const next = validatePassword(b.new_password ?? b.next);
      ctx.db.prepare("UPDATE users SET password_hash = ?, updated_at = datetime('now','localtime') WHERE id = ?")
        .run(auth.hashPassword(next), ctx.user.id);
      const killed = auth.destroyUserSessions(ctx.db, ctx.user.id, ctx.sidHash);
      writeAudit(ctx.db, {
        user_id: ctx.user.id,
        action: 'user_change',
        resource_type: 'user',
        resource_id: ctx.user.id,
        ip: ctx.ip,
        detail: { op: 'change_password', other_sessions_destroyed: killed },
      });
      return { ok: true, other_sessions_destroyed: killed };
    },
  },
];

module.exports = { routes, publicUser, validatePassword, validateUsername, MIN_PASSWORD };
