'use strict';
/**
 * 通用设置（v2 §5.6，KV）。
 *
 * - GET /api/settings：返回全部非敏感设置项
 * - PUT /api/settings：仅 owner / admin；请求体 `{ settings: { 键: 值 } }`
 * - 敏感键（session_secret / password_hash / *_key / ai_* 等）只读不写、不回显；
 *   AI Key 由 M2 的 /api/ai/config 负责，本任务不碰
 */
const { HttpError, readJson, cleanStr } = require('../http');
const acl = require('../acl');

const KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const BLOCKED_KEY_RE = /(^|_)(secret|password|passwd|token|key)($|_)|(^ai_)/i;
const MAX_VALUE = 4000;

function readSettings(db) {
  const settings = {};
  for (const r of db.prepare('SELECT key, value FROM settings ORDER BY key').all()) {
    if (!BLOCKED_KEY_RE.test(r.key)) settings[r.key] = r.value;
  }
  return settings;
}

const routes = [
  {
    method: 'GET',
    path: '/api/settings',
    handler: async (ctx) => ({ settings: readSettings(ctx.db) }),
  },
  {
    method: 'PUT',
    path: '/api/settings',
    handler: async (ctx) => {
      if (!acl.isFullAccess(ctx.user)) throw new HttpError(403, '仅 owner / admin 可修改设置');
      const b = await readJson(ctx.req);
      const src = b && typeof b === 'object' && b.settings && typeof b.settings === 'object' && !Array.isArray(b.settings)
        ? b.settings
        : null;
      if (!src) throw new HttpError(400, '请求体需为 { settings: { 键: 值 } }');
      const entries = Object.entries(src);
      if (!entries.length) throw new HttpError(400, '没有可写入的设置项');
      const rows = entries.map(([k, v]) => {
        const key = cleanStr(k, 64);
        if (!KEY_RE.test(key)) throw new HttpError(400, `设置键 ${key} 非法`);
        if (BLOCKED_KEY_RE.test(key)) throw new HttpError(400, `设置项 ${key} 由系统维护，不可修改`);
        if (v === null || v === undefined) throw new HttpError(400, `设置项 ${key} 的值不能为空`);
        if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
          throw new HttpError(400, `设置项 ${key} 的值必须为字符串、数字或布尔值`);
        }
        const value = String(v);
        if (value.length > MAX_VALUE) throw new HttpError(400, `设置项 ${key} 的值过长`);
        return { key, value };
      });
      ctx.db.exec('BEGIN');
      try {
        const up = ctx.db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
        for (const r of rows) up.run(r.key, r.value);
        ctx.db.exec('COMMIT');
      } catch (e) {
        try { ctx.db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
        throw e;
      }
      return { ok: true, settings: readSettings(ctx.db) };
    },
  },
];

module.exports = { routes, readSettings, BLOCKED_KEY_RE };
