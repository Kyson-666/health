'use strict';
/**
 * 数据库层：DatabaseSync 打开 + PRAGMA + 预编译语句缓存 + 迁移入口。
 *
 * - openDb(dbPath) / makeQ(db)：供测试与脚本自建连接使用
 * - getDb() / q(sql) / migrate() / db：进程级单例（惰性打开，require 时不产生副作用）
 */
const fs = require('fs');
const path = require('path');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  console.error('[启动失败] 当前 Node.js 缺少内置 node:sqlite 模块。');
  console.error('  请安装 Node.js v24 或更高版本：https://nodejs.org/');
  process.exit(1);
}

const config = require('./config');
const { runMigrations } = require('./migrations');

/**
 * 打开数据库并设置 PRAGMA。
 * @param {string} [dbPath] 默认 config.DB_PATH
 * @returns {import('node:sqlite').DatabaseSync}
 */
function openDb(dbPath) {
  const p = dbPath || config.DB_PATH;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const d = new DatabaseSync(p);
  d.exec('PRAGMA journal_mode = WAL;');
  d.exec('PRAGMA foreign_keys = ON;');
  d.exec('PRAGMA busy_timeout = 5000;');
  return d;
}

/**
 * 生成带缓存的预编译语句获取器。
 * @param {import('node:sqlite').DatabaseSync} d
 */
function makeQ(d) {
  const cache = new Map();
  const q = (sql) => {
    let s = cache.get(sql);
    if (!s) { s = d.prepare(sql); cache.set(sql, s); }
    return s;
  };
  q.clear = () => cache.clear();
  return q;
}

/**
 * 按 db 实例缓存的预编译语句（供 auth / acl / audit 等「接受 db 参数」的模块使用）。
 * @param {import('node:sqlite').DatabaseSync} d
 * @param {string} sql
 */
const perDbCache = new WeakMap();
function prep(d, sql) {
  let m = perDbCache.get(d);
  if (!m) { m = new Map(); perDbCache.set(d, m); }
  let s = m.get(sql);
  if (!s) { s = d.prepare(sql); m.set(sql, s); }
  return s;
}

let _db = null;
let _q = null;

/** 进程级单例连接（首次访问时打开） */
function getDb() {
  if (!_db) {
    _db = openDb();
    _q = makeQ(_db);
  }
  return _db;
}

/** 单例连接上的预编译语句（带缓存） */
function q(sql) {
  getDb();
  return _q(sql);
}

/** 在单例连接上执行迁移 */
function migrate() {
  return runMigrations(getDb());
}

/** 关闭单例连接（脚本收尾用） */
function close() {
  if (_q) { _q.clear(); _q = null; }
  if (_db) {
    try { _db.close(); } catch { /* 已关闭 */ }
    _db = null;
  }
}

module.exports = {
  openDb,
  makeQ,
  prep,
  getDb,
  q,
  migrate,
  close,
  get db() { return getDb(); },
};
