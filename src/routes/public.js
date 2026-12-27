'use strict';
/**
 * 公开分享路由（v2 §5.5 + design-review §6.3 安全基线）。
 *
 * - token 只存 sha256（明文仅创建时返回一次）；此处按 token 查 sha256
 * - 过期 / 已撤销 / view_count >= max_views（max_views>0）→ 统一 410
 * - 有密码：GET 元信息只返回 `{needPassword:true}`（不泄露任何资源信息）；
 *           POST 提交密码校验通过后下发 30 分钟分享 Cookie（HttpOnly + SameSite=Lax + Path=/api/public）
 * - 下载：必须 allow_download=1 且文件确实属于被分享资源（record 的附件 / file 本身 / policy 的 attachment_id）；
 *         支持 Range；跨资源一律 404
 * - 每次成功访问 view_count+1 并写审计 share_view（含 ip、resource_type、resource_id）
 * - 按 IP 限速 10 次/分钟（内存计数；超限 429 + Retry-After）
 * - 公开接口不要求登录；**不接受登录会话 Cookie 冒充**（只认分享 Cookie）
 * - 响应只含最小必要信息：资源类型、标题、日期、机构、成员显示名、附件清单（文件名/大小/页数/SHA-256 前 8 位）、
 *   是否可下载、过期时间；不含 member_id / record_id / policy_id 等可枚举信息
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { HttpError, readJson, toId } = require('../http');
const auth = require('../auth');
const { writeAudit } = require('../audit');
const { getFile } = require('./files');

const RATE_LIMIT = 10;                 // 次 / 分钟 / IP（v2 §5.5）
const RATE_WINDOW_MS = 60 * 1000;
const SHARE_COOKIE = 'fhv_share';
const SHARE_TTL_S = 30 * 60;           // 短期分享 Cookie 30 分钟（v2 §5.5）
const TOKEN_MIN_LEN = 32;
const TOKEN_MAX_LEN = 128;
const NOT_FOUND = '分享不存在';

/* ------------------------------ 限速（内存） ------------------------------ */

const buckets = new Map();   // ip -> { count, resetAt }

function checkRate(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown');
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + RATE_WINDOW_MS };
    buckets.set(key, b);
  }
  b.count += 1;
  if (buckets.size > 500) {
    for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
  }
  return {
    allowed: b.count <= RATE_LIMIT,
    remaining: Math.max(0, RATE_LIMIT - b.count),
    retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
  };
}

/** 测试用：清空限速计数（生产代码不调用） */
function resetRateLimit() {
  buckets.clear();
}

/** 每个公开请求入口调用：计数 + 超限 429（Retry-After 头 + 中文错误体） */
function guard(ctx) {
  const r = checkRate(ctx.ip);
  if (typeof ctx.res.setHeader === 'function') {
    ctx.res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT));
    ctx.res.setHeader('X-RateLimit-Remaining', String(r.remaining));
  }
  if (!r.allowed) {
    if (typeof ctx.res.setHeader === 'function') ctx.res.setHeader('Retry-After', String(r.retryAfter));
    throw new HttpError(429, `访问过于频繁，请 ${r.retryAfter} 秒后再试`);
  }
  return r;
}

/* ------------------------------ 分享 Cookie ------------------------------ */

function shareCookieHeader(value, maxAge) {
  return `${SHARE_COOKIE}=${value}; Path=/api/public; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

/** 下发绑定到该分享 token_hash 的短期 Cookie（HMAC 签名复用会话密钥，无状态，不落库） */
function issueShareCookie(db, res, tokenHash) {
  const payload = `${tokenHash}.${Date.now() + SHARE_TTL_S * 1000}`;
  res.setHeader('Set-Cookie', shareCookieHeader(auth.packCookieValue(db, payload), SHARE_TTL_S));
}

/** 校验分享 Cookie：签名有效 + 未过期 + 绑定同一 token_hash */
function hasShareCookie(db, req, tokenHash) {
  const raw = auth.parseCookies(req && req.headers ? req.headers.cookie : '')[SHARE_COOKIE];
  if (!raw) return false;
  const payload = auth.unpackCookieValue(db, raw);
  if (!payload) return false;
  const i = payload.lastIndexOf('.');
  if (i <= 0) return false;
  const th = payload.slice(0, i);
  const exp = Number(payload.slice(i + 1));
  return th === tokenHash && Number.isFinite(exp) && exp > Date.now();
}

/* ------------------------------ 分享与资源 ------------------------------ */

function loadShare(db, rawToken) {
  const token = String(rawToken || '');
  if (token.length < TOKEN_MIN_LEN || token.length > TOKEN_MAX_LEN) throw new HttpError(404, NOT_FOUND);
  const row = db.prepare(`SELECT s.*, (s.expires_at = '' OR s.expires_at <= datetime('now','localtime')) AS expired
    FROM shares s WHERE s.token_hash = ?`).get(auth.sha256Hex(token));
  if (!row) throw new HttpError(404, NOT_FOUND);
  return row;
}

/** 过期 / 撤销 / 超限统一 410 */
function assertUsable(row) {
  if (row.revoked_at) throw new HttpError(410, '分享已撤销');
  if (row.expired) throw new HttpError(410, '分享已过期');
  if (row.max_views > 0 && row.view_count >= row.max_views) throw new HttpError(410, '分享访问次数已达上限');
}

function bumpView(db, share, ip, detail) {
  db.prepare('UPDATE shares SET view_count = view_count + 1 WHERE id = ?').run(share.id);
  writeAudit(db, {
    user_id: null,                       // 访问者匿名
    action: 'share_view',
    resource_type: share.resource_type,
    resource_id: share.resource_id,
    ip,
    detail: { share_id: share.id, created_by: share.created_by, ...(detail || {}) },
  });
}

const FILE_FIELDS = 'id, original_name, size, page_count, sha256';

/** 被分享资源 → 最小必要信息（不含任何内部 id 除附件 id 外） */
function resolveResource(db, share) {
  if (share.resource_type === 'record') {
    const r = db.prepare('SELECT id, member_id, title, visit_date, hospital FROM records WHERE id = ?').get(share.resource_id);
    if (!r) return null;
    const files = db.prepare(`SELECT ${FILE_FIELDS} FROM files WHERE record_id = ? ORDER BY id`).all(r.id);
    return { title: r.title, date: r.visit_date, organization: r.hospital, member_id: r.member_id, files };
  }
  if (share.resource_type === 'file') {
    const f = db.prepare(`SELECT ${FILE_FIELDS}, member_id, uploaded_at FROM files WHERE id = ?`).get(share.resource_id);
    if (!f) return null;
    return { title: f.original_name, date: f.uploaded_at, organization: '', member_id: f.member_id, files: [f] };
  }
  if (share.resource_type === 'policy') {
    const p = db.prepare('SELECT id, member_id, product_name, insurer, expiry_date, attachment_id FROM insurance_policies WHERE id = ?')
      .get(share.resource_id);
    if (!p) return null;
    const files = p.attachment_id ? db.prepare(`SELECT ${FILE_FIELDS} FROM files WHERE id = ?`).all(p.attachment_id) : [];
    return { title: p.product_name, date: p.expiry_date, organization: p.insurer, member_id: p.member_id, files };
  }
  return null;
}

/** 文件是否确实属于被分享资源（跨资源一律 false） */
function fileBelongsToShare(db, share, fileId) {
  if (share.resource_type === 'record') {
    return !!db.prepare('SELECT 1 FROM files WHERE id = ? AND record_id = ?').get(fileId, share.resource_id);
  }
  if (share.resource_type === 'file') return fileId === Number(share.resource_id);
  if (share.resource_type === 'policy') {
    const p = db.prepare('SELECT attachment_id FROM insurance_policies WHERE id = ?').get(share.resource_id);
    return !!p && Number(p.attachment_id) === fileId;
  }
  return false;
}

const routes = [
  {
    method: 'GET',
    path: '/api/public/shares/:token',
    public: true,
    handler: async (ctx) => {
      guard(ctx);
      const share = loadShare(ctx.db, ctx.params.token);
      assertUsable(share);
      if (share.password_hash && !hasShareCookie(ctx.db, ctx.req, share.token_hash)) {
        return { needPassword: true };   // 不泄露任何资源信息
      }
      const info = resolveResource(ctx.db, share);
      if (!info) throw new HttpError(404, '分享内容不存在');
      bumpView(ctx.db, share, ctx.ip, { via: 'meta' });
      const member = info.member_id ? ctx.db.prepare('SELECT name FROM members WHERE id = ?').get(info.member_id) : null;
      return {
        resource_type: share.resource_type,
        title: info.title,
        date: info.date,
        organization: info.organization,
        member_name: member ? member.name : '',
        files: info.files.map((f) => ({
          id: f.id,
          name: f.original_name,
          size: f.size,
          page_count: f.page_count,
          sha256_prefix: String(f.sha256 || '').slice(0, 8),
        })),
        allow_download: !!share.allow_download,
        expires_at: share.expires_at,
      };
    },
  },
  {
    method: 'POST',
    path: '/api/public/shares/:token',
    public: true,
    handler: async (ctx) => {
      guard(ctx);
      const share = loadShare(ctx.db, ctx.params.token);
      assertUsable(share);
      if (!share.password_hash) return { ok: true, needPassword: false };
      const b = await readJson(ctx.req);
      const pw = String(b.password ?? '');
      if (!pw) throw new HttpError(400, '请输入分享密码');
      if (!auth.verifyPassword(pw, share.password_hash)) throw new HttpError(401, '分享密码错误');
      issueShareCookie(ctx.db, ctx.res, share.token_hash);
      return { ok: true, expires_in: SHARE_TTL_S };
    },
  },
  {
    method: 'GET',
    path: '/api/public/shares/:token/files/:fileId',
    public: true,
    handler: async (ctx) => {
      guard(ctx);
      const share = loadShare(ctx.db, ctx.params.token);
      assertUsable(share);
      if (share.password_hash && !hasShareCookie(ctx.db, ctx.req, share.token_hash)) {
        throw new HttpError(401, '请先输入分享密码');
      }
      if (!share.allow_download) throw new HttpError(403, '该分享不允许下载原件');

      const fileId = toId(ctx.params.fileId);
      if (!fileId || !fileBelongsToShare(ctx.db, share, fileId)) throw new HttpError(404, '文件不属于该分享');
      const row = getFile(ctx.db, fileId);
      if (!row) throw new HttpError(404, '文件不存在');
      const fp = path.join(config.UPLOAD_DIR, row.stored_name);
      let stat;
      try { stat = fs.statSync(fp); } catch { throw new HttpError(404, '文件已丢失'); }

      bumpView(ctx.db, share, ctx.ip, { via: 'file', file_id: fileId });

      const type = row.mime_type || 'application/octet-stream';
      // 仅媒体/文档类允许 inline 预览；HTML 等可执行类型一律强制下载，防存储型 XSS
      const inlineOk = /^(image\/|video\/|audio\/|application\/pdf\b|text\/plain\b)/.test(type);
      const disposition = (ctx.u.searchParams.get('download') || !inlineOk ? 'attachment' : 'inline')
        + `; filename*=UTF-8''${encodeURIComponent(row.original_name)}`;
      const base = {
        'Content-Type': type,
        'Content-Disposition': disposition,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=600',
      };
      if (type === 'image/svg+xml') base['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";

      const { req, res } = ctx;
      const range = req.headers.range;
      const m = range && /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (m) {
        let s = m[1] === '' ? null : Number(m[1]);
        let e = m[2] === '' ? null : Number(m[2]);
        if (s === null && e !== null) { s = Math.max(0, stat.size - e); e = stat.size - 1; }
        else { if (s === null) s = 0; if (e === null || e >= stat.size) e = stat.size - 1; }
        if (s <= e && s < stat.size) {
          res.writeHead(206, { ...base, 'Content-Range': `bytes ${s}-${e}/${stat.size}`, 'Content-Length': e - s + 1 });
          fs.createReadStream(fp, { start: s, end: e }).pipe(res);
          return undefined;
        }
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return undefined;
      }
      res.writeHead(200, { ...base, 'Content-Length': stat.size });
      fs.createReadStream(fp).pipe(res);
      return undefined;
    },
  },
];

module.exports = {
  routes,
  resetRateLimit,
  checkRate,
  RATE_LIMIT,
  RATE_WINDOW_MS,
  SHARE_COOKIE,
  SHARE_TTL_S,
};
