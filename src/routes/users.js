'use strict';
/**
 * 账号与授权路由（v2 §5.2）。
 * 账号管理仅 owner；授权变更 owner + admin。
 */
const { HttpError, readJson, cleanStr, toId } = require('../http');
const auth = require('../auth');
const acl = require('../acl');
const { writeAudit } = require('../audit');
const { validatePassword, validateUsername } = require('./auth');

const STATUSES = ['active', 'disabled'];
const SCOPES = ['read', 'write'];

function getUser(db, id) {
  return db.prepare('SELECT id, username, display_name, role, status, created_at, updated_at, last_login_at FROM users WHERE id = ?').get(id) || null;
}

function activeOwnerCount(db) {
  return Number(db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'owner' AND status = 'active'").get().c);
}

const routes = [
  {
    method: 'GET',
    path: '/api/users',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_users', '仅 owner 可查看账号列表');
      return ctx.db.prepare('SELECT id, username, display_name, role, status, created_at, updated_at, last_login_at FROM users ORDER BY id').all();
    },
  },
  {
    method: 'POST',
    path: '/api/users',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_users', '仅 owner 可创建账号');
      const b = await readJson(ctx.req);
      const username = validateUsername(b.username);
      const password = validatePassword(b.password);
      const displayName = cleanStr(b.display_name, 50) || username;
      const role = String(b.role || 'member');
      if (!acl.ROLES.includes(role)) throw new HttpError(400, '角色取值非法');
      if (ctx.db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw new HttpError(409, '用户名已存在');
      const info = ctx.db.prepare('INSERT INTO users(username, display_name, password_hash, role, status) VALUES(?, ?, ?, ?, ?)')
        .run(username, displayName, auth.hashPassword(password), role, 'active');
      const id = Number(info.lastInsertRowid);
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'user_change', resource_type: 'user', resource_id: id, ip: ctx.ip,
        detail: { op: 'create', username, role },
      });
      ctx.status = 201;
      return getUser(ctx.db, id);
    },
  },
  {
    method: 'PUT',
    path: '/api/users/:id',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_users', '仅 owner 可修改账号');
      const id = toId(ctx.params.id);
      if (!id) throw new HttpError(404, '账号不存在');
      const target = getUser(ctx.db, id);
      if (!target) throw new HttpError(404, '账号不存在');
      const b = await readJson(ctx.req);
      const displayName = b.display_name === undefined ? target.display_name : cleanStr(b.display_name, 50);
      const role = b.role === undefined ? target.role : String(b.role);
      const status = b.status === undefined ? target.status : String(b.status);
      if (!acl.ROLES.includes(role)) throw new HttpError(400, '角色取值非法');
      if (!STATUSES.includes(status)) throw new HttpError(400, '状态取值非法');
      // 最后一个可用 owner 不允许被降级或禁用
      const losesOwner = target.role === 'owner' && target.status === 'active' && (role !== 'owner' || status !== 'active');
      if (losesOwner && activeOwnerCount(ctx.db) <= 1) throw new HttpError(400, '不能降级或禁用最后一个 owner');
      ctx.db.prepare("UPDATE users SET display_name = ?, role = ?, status = ?, updated_at = datetime('now','localtime') WHERE id = ?")
        .run(displayName, role, status, id);
      let destroyed = 0;
      if (status !== 'active') destroyed = auth.destroyUserSessions(ctx.db, id);
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'user_change', resource_type: 'user', resource_id: id, ip: ctx.ip,
        detail: { op: 'update', role, status, sessions_destroyed: destroyed },
      });
      return getUser(ctx.db, id);
    },
  },
  {
    method: 'DELETE',
    path: '/api/users/:id',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_users', '仅 owner 可删除账号');
      const id = toId(ctx.params.id);
      if (!id) throw new HttpError(404, '账号不存在');
      const target = getUser(ctx.db, id);
      if (!target) throw new HttpError(404, '账号不存在');
      if (id === ctx.user.id) throw new HttpError(400, '不能删除当前登录账号');
      if (target.role === 'owner' && activeOwnerCount(ctx.db) <= 1) throw new HttpError(409, '不能删除最后一个 owner');
      ctx.db.prepare('DELETE FROM users WHERE id = ?').run(id);   // sessions / grants 由外键级联
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'user_change', resource_type: 'user', resource_id: id, ip: ctx.ip,
        detail: { op: 'delete', username: target.username, role: target.role },
      });
      return { ok: true };
    },
  },
  {
    method: 'POST',
    path: '/api/users/:id/reset-password',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_users', '仅 owner 可重置密码');
      const id = toId(ctx.params.id);
      if (!id) throw new HttpError(404, '账号不存在');
      const target = getUser(ctx.db, id);
      if (!target) throw new HttpError(404, '账号不存在');
      const b = await readJson(ctx.req);
      const password = validatePassword(b.password);
      ctx.db.prepare("UPDATE users SET password_hash = ?, updated_at = datetime('now','localtime') WHERE id = ?")
        .run(auth.hashPassword(password), id);
      const destroyed = auth.destroyUserSessions(ctx.db, id);
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'user_change', resource_type: 'user', resource_id: id, ip: ctx.ip,
        detail: { op: 'reset_password', sessions_destroyed: destroyed },
      });
      return { ok: true, sessions_destroyed: destroyed };
    },
  },
  {
    method: 'GET',
    path: '/api/users/:id/grants',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_grants', '仅 owner / admin 可查看授权');
      const id = toId(ctx.params.id);
      if (!id || !getUser(ctx.db, id)) throw new HttpError(404, '账号不存在');
      return {
        user_id: id,
        member_grants: ctx.db.prepare('SELECT member_id, scope, granted_by, created_at FROM member_grants WHERE user_id = ? ORDER BY member_id').all(id),
        record_grants: ctx.db.prepare('SELECT record_id, scope, granted_by, created_at FROM record_grants WHERE user_id = ? ORDER BY record_id').all(id),
      };
    },
  },
  {
    method: 'PUT',
    path: '/api/users/:id/grants',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_grants', '仅 owner / admin 可变更授权');
      const id = toId(ctx.params.id);
      if (!id || !getUser(ctx.db, id)) throw new HttpError(404, '账号不存在');
      const b = await readJson(ctx.req);
      const grants = Array.isArray(b.grants) ? b.grants : null;
      if (!grants) throw new HttpError(400, 'grants 必须为数组');
      const seen = new Set();
      const rows = grants.map((g) => {
        const memberId = toId(g && g.member_id);
        if (!memberId) throw new HttpError(400, 'member_id 非法');
        if (seen.has(memberId)) throw new HttpError(400, 'member_id 重复');
        seen.add(memberId);
        const scope = String((g && g.scope) || 'read');
        if (!SCOPES.includes(scope)) throw new HttpError(400, 'scope 只能为 read 或 write');
        if (!ctx.db.prepare('SELECT 1 FROM members WHERE id = ?').get(memberId)) throw new HttpError(400, `成员 ${memberId} 不存在`);
        return { member_id: memberId, scope };
      });
      ctx.db.exec('BEGIN');
      try {
        ctx.db.prepare('DELETE FROM member_grants WHERE user_id = ?').run(id);
        const ins = ctx.db.prepare('INSERT INTO member_grants(user_id, member_id, scope, granted_by) VALUES(?, ?, ?, ?)');
        for (const r of rows) ins.run(id, r.member_id, r.scope, ctx.user.id);
        ctx.db.exec('COMMIT');
      } catch (e) {
        try { ctx.db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
        throw e;
      }
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'grant_change', resource_type: 'user', resource_id: id, ip: ctx.ip,
        detail: { op: 'member_grants_overwrite', count: rows.length, grants: rows },
      });
      return { ok: true, user_id: id, grants: rows };
    },
  },
];

module.exports = { routes };
