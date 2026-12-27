'use strict';
/**
 * 分享路由（已登录侧，v2 §5.5 + design-review §6.3 安全基线）。
 *
 * - GET  /api/shares        列表：owner/admin 看全部，普通账号只看自己创建的；**永不返回 token / password_hash**
 * - POST /api/shares        创建：token = crypto.randomBytes(32)（base64url），库内只存 sha256(token)；
 *                           明文 token **仅在创建响应中返回一次**；expires_at 必填（默认 7 天，不允许永久）
 * - DELETE /api/shares/:id  撤销：置 revoked_at（不删行），仅创建者本人或 owner/admin
 *
 * 能力与权限：需 manage_shares 能力（viewer 403）+ 对该资源可读（不可见一律 404，避免存在性探测）。
 */
const { HttpError, readJson, cleanStr, toId } = require('../http');
const acl = require('../acl');
const auth = require('../auth');
const { writeAudit } = require('../audit');
const { int, bit } = require('./_util');
const { randomToken } = require('../util/ids');

const RESOURCE_TYPES = ['record', 'file', 'policy'];
const DEFAULT_EXPIRES_DAYS = 7;
const MAX_EXPIRES_DAYS = 3650;
const MAX_PASSWORD_LEN = 128;
const MAX_NOTE_LEN = 200;
const TOKEN_BYTES = 32;      // ≥ 32 字节随机（v2 §5.5）
const LIST_LIMIT = 500;

/** 资源 → ACL 判定目标（不存在返回 null） */
function loadResource(db, type, id) {
  if (type === 'record') {
    const r = db.prepare('SELECT id, member_id FROM records WHERE id = ?').get(id);
    return r ? { member_id: r.member_id, record_id: r.id } : null;
  }
  if (type === 'file') {
    const f = db.prepare('SELECT id, member_id, record_id FROM files WHERE id = ?').get(id);
    return f ? { member_id: f.member_id, record_id: f.record_id } : null;
  }
  if (type === 'policy') {
    const p = db.prepare('SELECT id, member_id FROM insurance_policies WHERE id = ?').get(id);
    return p ? { member_id: p.member_id, record_id: null } : null;
  }
  return null;
}

/** 对外字段：显式白名单，杜绝 token / token_hash / password_hash 泄露 */
function sanitize(row) {
  return {
    id: row.id,
    resource_type: row.resource_type,
    resource_id: row.resource_id,
    created_by: row.created_by,
    created_at: row.created_at,
    expires_at: row.expires_at,
    allow_download: row.allow_download,
    max_views: row.max_views,
    view_count: row.view_count,
    revoked_at: row.revoked_at,
    note: row.note,
    has_password: !!row.password_hash,
  };
}

const routes = [
  {
    method: 'GET',
    path: '/api/shares',
    handler: async (ctx) => {
      const rows = acl.isFullAccess(ctx.user)
        ? ctx.db.prepare('SELECT * FROM shares ORDER BY id DESC LIMIT ?').all(LIST_LIMIT)
        : ctx.db.prepare('SELECT * FROM shares WHERE created_by = ? ORDER BY id DESC LIMIT ?').all(ctx.user.id, LIST_LIMIT);
      return rows.map(sanitize);
    },
  },
  {
    method: 'POST',
    path: '/api/shares',
    handler: async (ctx) => {
      // 先判能力（viewer 403），再判资源存在与可读（不可见 404），避免用状态码差异探测资源存在性
      if (!acl.hasCap(ctx.user, 'manage_shares')) throw new HttpError(403, '当前角色无权创建分享');

      const b = await readJson(ctx.req);
      const type = String(b.resource_type ?? '').trim();
      if (!RESOURCE_TYPES.includes(type)) throw new HttpError(400, 'resource_type 只能为 record / file / policy');
      const id = toId(b.resource_id);
      if (!id) throw new HttpError(400, 'resource_id 非法');

      const target = loadResource(ctx.db, type, id);
      if (!target) throw new HttpError(404, '资源不存在');
      if (!acl.canRead(ctx.db, ctx.user, target)) throw new HttpError(404, '资源不存在');

      let days = DEFAULT_EXPIRES_DAYS;
      if (b.expires_in_days !== undefined && b.expires_in_days !== null && b.expires_in_days !== '') {
        const n = int(b.expires_in_days, 'expires_in_days');
        if (n === null || n < 1 || n > MAX_EXPIRES_DAYS) {
          throw new HttpError(400, `expires_in_days 需为 1-${MAX_EXPIRES_DAYS} 的整数（不允许永久分享）`);
        }
        days = n;
      }

      let passwordHash = '';
      if (b.password !== undefined && b.password !== null && String(b.password) !== '') {
        const pw = String(b.password);
        if (pw.length > MAX_PASSWORD_LEN) throw new HttpError(400, '分享密码过长');
        passwordHash = auth.hashPassword(pw);   // scrypt，参数与账号密码一致
      }

      const allowDownload = bit(b.allow_download, 1, 'allow_download');
      const maxViewsRaw = int(b.max_views, 'max_views');
      const maxViews = maxViewsRaw === null ? 0 : maxViewsRaw;
      if (maxViews < 0) throw new HttpError(400, 'max_views 不能为负数');
      const note = cleanStr(b.note, MAX_NOTE_LEN);

      const token = randomToken(TOKEN_BYTES);
      const tokenHash = auth.sha256Hex(token);
      const info = ctx.db.prepare(`INSERT INTO shares(token_hash, resource_type, resource_id, created_by, expires_at,
          password_hash, allow_download, max_views, note)
        VALUES(?, ?, ?, ?, datetime('now','localtime','+${days} days'), ?, ?, ?, ?)`)
        .run(tokenHash, type, id, ctx.user.id, passwordHash, allowDownload, maxViews, note);
      const shareId = Number(info.lastInsertRowid);
      const row = ctx.db.prepare('SELECT * FROM shares WHERE id = ?').get(shareId);

      writeAudit(ctx.db, {
        user_id: ctx.user.id,
        action: 'share_create',
        resource_type: type,
        resource_id: id,
        ip: ctx.ip,
        detail: {
          share_id: shareId, expires_at: row.expires_at, allow_download: allowDownload,
          max_views: maxViews, has_password: !!passwordHash,
        },
      });

      ctx.status = 201;
      return {
        ...sanitize(row),
        token,                                       // 明文 token 仅此一次返回
        public_path: `/api/public/shares/${token}`,
      };
    },
  },
  {
    method: 'DELETE',
    path: '/api/shares/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? ctx.db.prepare('SELECT * FROM shares WHERE id = ?').get(id) : null;
      if (!row) throw new HttpError(404, '分享不存在');
      if (row.created_by !== ctx.user.id && !acl.isFullAccess(ctx.user)) {
        throw new HttpError(403, '仅创建者本人或 owner / admin 可撤销分享');
      }
      const changed = ctx.db.prepare("UPDATE shares SET revoked_at = datetime('now','localtime') WHERE id = ? AND revoked_at = ''")
        .run(id).changes;
      const after = ctx.db.prepare('SELECT * FROM shares WHERE id = ?').get(id);
      if (changed) {
        writeAudit(ctx.db, {
          user_id: ctx.user.id,
          action: 'share_revoke',
          resource_type: row.resource_type,
          resource_id: row.resource_id,
          ip: ctx.ip,
          detail: { share_id: id, created_by: row.created_by },
        });
      }
      return { ok: true, ...sanitize(after) };
    },
  },
];

module.exports = { routes, sanitize, RESOURCE_TYPES, DEFAULT_EXPIRES_DAYS, TOKEN_BYTES };
