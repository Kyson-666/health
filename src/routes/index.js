'use strict';
/**
 * 路由装配入口：统一鉴权闸门 + 滑动续期 + 参数路由匹配 + 统一错误体。
 *
 * - 免登录：`/api/health`、`/api/auth/status`、`/api/auth/setup`、`/api/auth/login`、`/api/public/*`
 *   （公开分享接口在各自路由上标记 `public: true`，只认分享 Cookie，不接受登录会话 Cookie 冒充）
 * - 其余接口一律要求有效会话，否则 401 `{error}`；账号被禁用 / 会话过期同样 401
 * - 已登录请求滑动续期：刷新 sessions.expires_at 与 last_seen_at，并重发 Cookie
 * - handler 返回值 → JSON（`ctx.status` 可覆盖状态码）；返回 undefined 视为「响应已自行写出」
 *   （原件下载、备份 zip 流）
 * - 未匹配到路由时返回 false，交给上层 404（不写响应、不做鉴权，避免探测）
 * - 静态段优先于参数段（`/api/costs/summary` 先于 `/api/costs/:id`）
 */
const config = require('../config');
const dbLayer = require('../db');
const { HttpError, sendJSON } = require('../http');
const auth = require('../auth');
const log = require('../log');

/** 截断到 n 字符（错误信息 / 堆栈进日志前） */
function truncateText(v, n) {
  const s = String(v == null ? '' : v);
  return s.length > n ? s.slice(0, n) : s;
}

function errMessage(e) {
  return truncateText((e && e.message) || e, 300);
}

const MODULES = [
  require('./auth'),
  require('./users'),
  require('./members'),
  require('./records'),
  require('./files'),
  require('./lab'),
  require('./costs'),
  require('./policies'),
  require('./search'),
  require('./dashboard'),
  require('./backup'),
  require('./settings'),
  require('./shares'),
  require('./ai'),
  require('./public'),
];

/** 库内业务表清单（排除 sqlite_ 内部表与 docs_fts 影子表） */
function listTables(db) {
  const d = db || dbLayer.getDb();
  const rows = d.prepare(`SELECT name FROM sqlite_master
    WHERE type IN ('table','view')
      AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
      AND name NOT LIKE 'docs\\_fts\\_%' ESCAPE '\\'
    ORDER BY name`).all();
  return rows.map((r) => r.name);
}

const HEALTH_ROUTE = {
  method: 'GET',
  path: '/api/health',
  public: true,
  handler: async (ctx) => ({ ok: true, version: config.APP_VERSION, tables: listTables(ctx.db) }),
};

function compile(route) {
  const segs = String(route.path).split('/').filter(Boolean);
  return {
    method: route.method,
    path: route.path,
    public: !!route.public,
    handler: route.handler,
    segs,
    literals: segs.filter((s) => s.charCodeAt(0) !== 58).length,
  };
}

/** 扁平路由表（含 /api/health），已编译为可匹配结构 */
const routes = [HEALTH_ROUTE, ...MODULES.flatMap((m) => m.routes)].map(compile);

function matchRoute(method, pathname) {
  const parts = String(pathname || '').split('/').filter(Boolean);
  let best = null;
  let bestParams = null;
  for (const r of routes) {
    if (r.method !== method) continue;
    if (r.segs.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      const seg = r.segs[i];
      if (seg.charCodeAt(0) === 58) {            // ':' 参数段
        let v = parts[i];
        try { v = decodeURIComponent(v); } catch { /* 保留原值 */ }
        params[seg.slice(1)] = v;
      } else if (seg !== parts[i]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (!best || r.literals > best.literals) { best = r; bestParams = params; }
  }
  return best ? { route: best, params: bestParams } : null;
}

/** 客户端 IP（不信任 X-Forwarded-For，避免登录限速被绕过） */
function clientIp(req) {
  try { return (req && req.socket && req.socket.remoteAddress) || 'unknown'; } catch { return 'unknown'; }
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} u
 * @returns {Promise<boolean>} 是否已处理
 */
async function handle(req, res, u) {
  const t0 = Date.now();
  const matched = matchRoute(req.method, u.pathname);
  if (!matched) return false;
  const { route, params } = matched;
  const db = dbLayer.getDb();

  let session = null;
  try { session = auth.authenticate(db, req); } catch { session = null; }
  req.fhvUser = session ? session.user : null;
  if (!route.public && !session) {
    sendJSON(res, 401, { error: '未登录或会话已过期' });
    return true;
  }

  if (session) {
    // 滑动续期：刷新过期时间与最近活跃时间，并重发 Cookie（handler 自行 setHeader 时以其为准）
    try { auth.touchSession(db, session.sidHash); } catch { /* 续期失败不影响本次请求 */ }
    if (typeof res.setHeader === 'function') {
      try {
        res.setHeader('Set-Cookie', auth.cookieHeader(auth.packCookieValue(db, session.sid), config.SESSION_TTL_S));
      } catch { /* 响应头已发出时忽略 */ }
    }
  }

  const ctx = {
    req,
    res,
    u,
    db,
    params,
    ip: clientIp(req),
    user: session ? session.user : null,
    sidHash: session ? session.sidHash : null,
    status: 200,
  };

  try {
    const out = await route.handler(ctx);
    if (out !== undefined) sendJSON(res, ctx.status || 200, out);
  } catch (e) {
    const base = {
      method: req.method,
      route: route.path,
      status: e && Number.isInteger(e.status) ? e.status : 500,
      ms: Date.now() - t0,
      user_id: ctx.user ? ctx.user.id : null,
      ip: ctx.ip,
    };
    if (res.headersSent) {
      log.warn('route_after_headers', { ...base, message: errMessage(e) });
      try { res.end(); } catch { /* 已结束 */ }
      return true;
    }
    if (e instanceof HttpError) {
      // 4xx 业务/参数类 → warn；5xx → error
      if (e.status >= 500) log.error('route_error', { ...base, message: errMessage(e) });
      else log.warn('route_warn', { ...base, message: errMessage(e) });
      sendJSON(res, e.status, { error: e.message });
    } else {
      log.error('route_error', { ...base, message: errMessage(e), stack: truncateText(e && e.stack, 2000) });
      console.error('接口异常:', e);
      sendJSON(res, 500, { error: '服务器内部错误' });
    }
  }
  return true;
}

module.exports = { handle, routes, listTables, matchRoute };
