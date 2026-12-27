'use strict';
/**
 * 账号鉴权（v2 §4.3 / design-review §2.1）：
 * - 密码：scrypt（N=16384 r=8 p=1，沿用上游参数）+ timingSafeEqual
 * - 会话：服务端 sessions 表存 sha256(sid)；Cookie 只存 sid + HMAC 签名
 *   （HttpOnly + SameSite=Lax + Path=/），7 天有效期、滑动续期
 * - 登录限速：login_fails 表，ip + username 双维度，连续 5 次失败锁 15 分钟（落库，重启不丢）
 *
 * 上游遗留的 settings.password_hash 不再用于登录（不读取、不删除）。
 */
const crypto = require('crypto');
const config = require('./config');
const { prep } = require('./db');
const { randomToken } = require('./util/ids');

const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };
const KEY_LEN = 64;
const SESSION_DAYS = 7;
const LOCK_THRESHOLD = 5;
const LOCK_MINUTES = 15;

/* ------------------------------ 密码 ------------------------------ */

/** @returns {string} JSON {salt,hash} */
function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, KEY_LEN, SCRYPT_OPTS).toString('hex');
  return JSON.stringify({ salt, hash });
}

/** @param {string} plain @param {string} stored JSON {salt,hash} */
function verifyPassword(plain, stored) {
  try {
    const { salt, hash } = JSON.parse(stored);
    const calc = crypto.scryptSync(String(plain), salt, KEY_LEN, SCRYPT_OPTS);
    const known = Buffer.from(hash, 'hex');
    return known.length === calc.length && crypto.timingSafeEqual(known, calc);
  } catch { return false; }
}

/* 用户不存在时也跑一次 scrypt，避免用响应时间探测账号是否存在 */
const DUMMY_HASH = hashPassword('dummy-password-for-timing-only');
/** @param {string} plain @param {string|null} stored */
function verifyUserPassword(plain, stored) {
  if (!stored) { verifyPassword(plain, DUMMY_HASH); return false; }
  return verifyPassword(plain, stored);
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

/* ------------------------------ Cookie ------------------------------ */

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) {
      try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch { /* 忽略非法编码 */ }
    }
  });
  return out;
}

/** HMAC 签名密钥：存 settings.session_secret（沿用上游键名），不存在则生成 */
function sessionSecret(db) {
  const row = prep(db, 'SELECT value FROM settings WHERE key = ?').get('session_secret');
  if (row && row.value) return row.value;
  const s = crypto.randomBytes(48).toString('hex');
  prep(db, 'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('session_secret', s);
  return s;
}

function signSid(db, sid) {
  return crypto.createHmac('sha256', sessionSecret(db)).update(String(sid)).digest('base64url');
}

/** sid → Cookie 值（sid.签名） */
function packCookieValue(db, sid) {
  return `${sid}.${signSid(db, sid)}`;
}

/** Cookie 值 → sid（签名不匹配返回 null） */
function unpackCookieValue(db, raw) {
  const s = String(raw || '');
  const i = s.lastIndexOf('.');
  if (i <= 0) return null;
  const sid = s.slice(0, i);
  const got = Buffer.from(s.slice(i + 1));
  const expect = Buffer.from(signSid(db, sid));
  if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) return null;
  return sid;
}

/** Set-Cookie 头（HttpOnly + SameSite=Lax + Path=/） */
function cookieHeader(value, maxAge) {
  return `${config.COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

/* ------------------------------ 会话 ------------------------------ */

/**
 * 创建会话行，返回明文 sid（仅此一次，库里只存 sha256）。
 * @param {import('node:sqlite').DatabaseSync} db
 */
function createSession(db, { user_id, ip = '', ua = '' }) {
  const sid = randomToken(32);
  const sidHash = sha256Hex(sid);
  prep(db, `INSERT INTO sessions(sid_hash, user_id, expires_at, ip, ua)
    VALUES(?, ?, datetime('now','localtime','+${SESSION_DAYS} days'), ?, ?)`).run(sidHash, user_id, String(ip || ''), String(ua || '').slice(0, 200));
  return { sid, sidHash };
}

/** 按 sid_hash 取有效会话（未过期 + 账号存在）；账号被禁用由 authenticate 判定 */
function findSession(db, sidHash) {
  return prep(db, `SELECT s.sid_hash, s.user_id, s.created_at, s.expires_at, s.last_seen_at,
      u.username, u.display_name, u.role, u.status
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.sid_hash = ? AND s.expires_at > datetime('now','localtime')`).get(sidHash) || null;
}

/** 滑动续期：刷新 expires_at 与 last_seen_at */
function touchSession(db, sidHash) {
  prep(db, `UPDATE sessions
    SET expires_at = datetime('now','localtime','+${SESSION_DAYS} days'), last_seen_at = datetime('now','localtime')
    WHERE sid_hash = ?`).run(sidHash);
}

function destroySession(db, sidHash) {
  return prep(db, 'DELETE FROM sessions WHERE sid_hash = ?').run(sidHash).changes;
}

/** 销毁某账号全部会话；exceptSidHash 用于「改密码后仅保留当前会话」 */
function destroyUserSessions(db, userId, exceptSidHash) {
  if (exceptSidHash) {
    return prep(db, 'DELETE FROM sessions WHERE user_id = ? AND sid_hash != ?').run(userId, exceptSidHash).changes;
  }
  return prep(db, 'DELETE FROM sessions WHERE user_id = ?').run(userId).changes;
}

/**
 * 从请求 Cookie 解析并校验会话。
 * @returns {{sid: string, sidHash: string, user: {id:number, username:string, display_name:string, role:string, status:string}}|null}
 *          sid 为明文会话标识（仅用于滑动续期时重发 Cookie，不落库、不写日志）
 */
function authenticate(db, req) {
  const raw = parseCookies(req && req.headers ? req.headers.cookie : '')[config.COOKIE_NAME];
  if (!raw) return null;
  const sid = unpackCookieValue(db, raw);
  if (!sid) return null;
  const sidHash = sha256Hex(sid);
  const row = findSession(db, sidHash);
  if (!row) return null;
  if (row.status !== 'active') return null;   // 账号被禁用 → 现有会话立即失效
  return {
    sid,
    sidHash,
    user: { id: row.user_id, username: row.username, display_name: row.display_name, role: row.role, status: row.status },
  };
}

/* ------------------------------ 登录限速 ------------------------------ */

function isLocked(db, ip, username) {
  const row = prep(db, `SELECT 1 AS locked FROM login_fails
    WHERE ip = ? AND username = ? AND until > datetime('now','localtime')`).get(String(ip || ''), String(username || ''));
  return !!row;
}

/** 记录一次失败；达到阈值则锁定 LOCK_MINUTES 分钟并把计数清零 */
function recordFail(db, ip, username) {
  const key = [String(ip || ''), String(username || '')];
  const row = prep(db, 'SELECT count FROM login_fails WHERE ip = ? AND username = ?').get(...key);
  const count = (row ? Number(row.count) : 0) + 1;
  if (count >= LOCK_THRESHOLD) {
    prep(db, `INSERT INTO login_fails(ip, username, count, until)
      VALUES(?, ?, 0, datetime('now','localtime','+${LOCK_MINUTES} minutes'))
      ON CONFLICT(ip, username) DO UPDATE SET count = 0, until = excluded.until`).run(...key);
    return { count, locked: true };
  }
  prep(db, `INSERT INTO login_fails(ip, username, count, until) VALUES(?, ?, ?, '')
    ON CONFLICT(ip, username) DO UPDATE SET count = excluded.count`).run(key[0], key[1], count);
  return { count, locked: false };
}

function clearFails(db, ip, username) {
  prep(db, 'DELETE FROM login_fails WHERE ip = ? AND username = ?').run(String(ip || ''), String(username || ''));
}

module.exports = {
  hashPassword,
  verifyPassword,
  verifyUserPassword,
  sha256Hex,
  parseCookies,
  packCookieValue,
  unpackCookieValue,
  cookieHeader,
  createSession,
  findSession,
  touchSession,
  destroySession,
  destroyUserSessions,
  authenticate,
  isLocked,
  recordFail,
  clearFails,
  SESSION_DAYS,
  LOCK_THRESHOLD,
  LOCK_MINUTES,
};
