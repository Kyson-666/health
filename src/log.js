'use strict';
/**
 * 持久化文件日志（零依赖，JSON Lines）。
 *
 * - 落盘目录：LOG_DIR（默认 DATA_DIR/logs），文件 app-YYYY-MM-DD.log，每行一条
 *   {ts, level, event, ...fields}
 * - 级别：debug < info < warn < error；低于当前级别不写
 * - 轮转：按日期切文件；单文件超过 maxBytes（默认 32MB）改名 app-YYYY-MM-DD.1.log 后新建
 * - 保留期：启动 / 首次写入时清理早于 LOG_RETENTION_DAYS（默认 30 天）的旧日志
 * - 任何 IO 异常一律吞掉，绝不抛错、绝不影响主流程；目录不可写时静默降级为不写
 * - PII 红线：不写转录文本、页图 base64、病历正文、成员姓名、密钥明文、分享 token；
 *   路径经 maskPath 脱敏（长段 ID 与 query 中的敏感参数打码）
 *
 * 惰性解析：目录 / 级别 / 保留期 / 上限在写入时刻从 src/config 读取，
 * 测试可通过 init({dir, level, retentionDays, maxBytes}) 覆盖（同一进程多次切换 DATA_DIR 场景）。
 */
const fs = require('fs');
const path = require('path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const SECRET_QUERY_KEY = /^(token|password|passwd|pwd|key|secret|authorization|api[_-]?key)$/i;
// 精确键名或 _/- 前缀后缀命中即打码：覆盖 key / ai_key / api_key / access_token / set-cookie 等
const SECRET_FIELD_KEY = /(^|[_-])(key|token|secret|password|passwd|pwd|authorization|cookie)$/i;
const SEGMENT_RE = /^[A-Za-z0-9_-]{20,}$/;
const FILE_RE = /^app-(\d{4})-(\d{2})-(\d{2})(?:-\d+)?\.log$/;

/** init() 覆盖项（仅测试 / 内部用） */
let override = null;

/** 当前文件句柄状态（同步追加，无常驻句柄） */
let state = { date: '', filePath: '', size: 0 };

function configRef() {
  try { return require('./config'); } catch { return null; }
}

/** 当前时间（可由 init({ now }) 注入：Date 或 () => Date；仅供单测轮转 / 保留期场景） */
function nowDate() {
  const n = override && override.now;
  if (typeof n === 'function') return n();
  if (n instanceof Date) return n;
  return new Date();
}

function normLevel(v) {
  const s = String(v || '').toLowerCase();
  return LEVELS[s] ? s : 'info';
}

/** 写入时刻解析配置（惰性，不 require 时固化） */
function settings() {
  const cfg = configRef();
  const dir = override && override.dir
    ? override.dir
    : (cfg && cfg.LOG_DIR) || path.join((cfg && cfg.DATA_DIR) || '.', 'logs');
  const level = normLevel((override && override.level) || (cfg && cfg.LOG_LEVEL) || 'info');
  const retentionDays = override && Number.isFinite(override.retentionDays)
    ? override.retentionDays
    : (cfg && Number.isFinite(cfg.LOG_RETENTION_DAYS) ? cfg.LOG_RETENTION_DAYS : 30);
  const maxBytes = override && override.maxBytes
    ? override.maxBytes
    : (cfg && cfg.LOG_MAX_BYTES) || DEFAULT_MAX_BYTES;
  return { dir, level, retentionDays: Number(retentionDays) || 30, maxBytes: Number(maxBytes) || DEFAULT_MAX_BYTES };
}

function localDate(d = nowDate()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); return true; } catch { return false; }
}

/** 路径脱敏：长段 ID（如分享 token）替换为 [redacted]；query 敏感参数打码 */
function maskPath(input) {
  const raw = String(input == null ? '' : input);
  let pathname = raw;
  let query = '';
  const qi = raw.indexOf('?');
  if (qi >= 0) { pathname = raw.slice(0, qi); query = raw.slice(qi + 1); }
  const maskedPath = pathname
    .split('/')
    .map((seg) => (SEGMENT_RE.test(seg) ? '[redacted]' : seg))
    .join('/');
  if (!query) return maskedPath;
  const params = query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq < 0) return pair;
    const k = pair.slice(0, eq);
    const v = pair.slice(eq + 1);
    if (SECRET_QUERY_KEY.test(k)) return `${k}=[redacted]`;
    return `${k}=${v}`;
  });
  return `${maskedPath}?${params.join('&')}`;
}

/** 防御性脱敏：字段名命中敏感模式时打码值（调用方本应只传安全字段） */
function sanitize(fields, depth = 0) {
  if (fields === null || fields === undefined) return fields;
  if (typeof fields !== 'object' || Array.isArray(fields)) return fields;
  if (depth > 3) return '[redacted]';
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (SECRET_FIELD_KEY.test(k)) { out[k] = '[redacted]'; continue; }
    out[k] = sanitize(v, depth + 1);
  }
  return out;
}

/** 取当前日期文件；跨日期时重置大小并按磁盘实况统计 */
function currentFile(s) {
  const date = localDate();
  if (state.filePath && state.date === date) return state.filePath;
  state.date = date;
  state.filePath = path.join(s.dir, `app-${date}.log`);
  state.size = 0;
  try { state.size = fs.statSync(state.filePath).size; } catch { state.size = 0; }
  return state.filePath;
}

/** 单文件超限轮转：改名 .1 后新建（改名失败则继续写原文件，不阻塞主流程） */
function rotateIfNeeded(s) {
  if (state.size <= s.maxBytes) return;
  try {
    const alt = state.filePath.replace(/(\.log)$/, '.1$1');
    fs.renameSync(state.filePath, alt);
    state.size = 0;
  } catch { /* 保留原文件继续追加 */ }
}

function append(level, event, fields) {
  try {
    const s = settings();
    if (LEVELS[level] < LEVELS[s.level]) return;
    if (!ensureDir(s.dir)) return;
    const filePath = currentFile(s);
    rotateIfNeeded(s);
    const record = {
      ts: nowDate().toISOString(),
      level,
      event: String(event || ''),
      ...sanitize(fields || {}),
    };
    const buf = Buffer.from(JSON.stringify(record) + '\n', 'utf8');
    fs.appendFileSync(filePath, buf);
    state.size += buf.length;
  } catch { /* IO 异常吞掉，不影响主流程 */ }
}

/**
 * 清理早于保留期的旧日志。
 * 口径：以文件名日期为准；mtime 仅在文件名日期无法解析时兜底，避免误删近期文件。
 * 任何异常吞掉。
 */
function prune() {
  try {
    const s = settings();
    if (!ensureDir(s.dir)) return;
    const cutoff = nowDate().getTime() - s.retentionDays * 86400000;
    let names = [];
    try { names = fs.readdirSync(s.dir); } catch { return; }
    for (const f of names) {
      const dm = FILE_RE.exec(f);
      let old;
      if (dm) {
        // 文件名日期可解析：只看文件名日期，不看 mtime
        const fileDate = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])).getTime();
        old = Number.isFinite(fileDate) && fileDate < cutoff;
      } else {
        // 文件名无法解析：mtime 兜底；状态读取失败时保留（宁可不删）
        try {
          old = fs.statSync(path.join(s.dir, f)).mtimeMs < cutoff;
        } catch { old = false; }
      }
      if (old) {
        try { fs.rmSync(path.join(s.dir, f)); } catch { /* 单个文件清理失败不影响其它 */ }
      }
    }
  } catch { /* 吞掉 */ }
}

function debug(event, fields) { append('debug', event, fields); }
function info(event, fields) { append('info', event, fields); }
function warn(event, fields) { append('warn', event, fields); }
function error(event, fields) { append('error', event, fields); }

/** 带固定字段的子日志器：每次调用合并 fixedFields */
function child(fixedFields) {
  const base = sanitize(fixedFields || {});
  const merge = (fields) => ({ ...base, ...sanitize(fields || {}) });
  return {
    debug: (event, fields) => debug(event, merge(fields)),
    info: (event, fields) => info(event, merge(fields)),
    warn: (event, fields) => warn(event, merge(fields)),
    error: (event, fields) => error(event, merge(fields)),
    request: (fields) => request(merge(fields)),
  };
}

/** 访问日志专用入口（event 固定 http_request） */
function request(fields) { info('http_request', fields); }

/** 测试 / 内部用：覆盖配置并重置文件状态；close() 重置状态（同步追加无常驻句柄）。
 *  o.now：可选时间源（Date 或 () => Date），供跨日期轮转 / 保留期清理单测注入；不改导出形状。 */
function init(o = {}) {
  override = {
    dir: o.dir,
    level: o.level,
    retentionDays: o.retentionDays,
    maxBytes: o.maxBytes,
    now: o.now,
  };
  state = { date: '', filePath: '', size: 0 };
}

function close() {
  override = null;
  state = { date: '', filePath: '', size: 0 };
}

module.exports = {
  debug,
  info,
  warn,
  error,
  child,
  request,
  init,
  close,
  prune,
  maskPath,
};
