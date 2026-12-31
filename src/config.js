'use strict';
/**
 * 环境变量与常量。
 * 所有路径基于项目根解析；DATA_DIR 可用环境变量覆盖（测试、容器、备份场景）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'archive.db');
const PUBLIC_DIR = path.join(ROOT, 'public');
const LOG_DIR = process.env.LOG_DIR ? path.resolve(process.env.LOG_DIR) : path.join(DATA_DIR, 'logs');
const LOG_LEVEL = String(process.env.LOG_LEVEL || 'info').toLowerCase();
const LOG_MAX_BYTES = Number(process.env.LOG_MAX_BYTES) > 0 ? Number(process.env.LOG_MAX_BYTES) : 32 * 1024 * 1024;

/* 上限与超时 */
const MAX_JSON = 1024 * 1024;                                              // JSON 请求体上限 1MB
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD || 200 * 1024 * 1024);    // 上传文件上限，默认 200MB
const AI_MAX_BODY = Number(process.env.AI_MAX_BODY || 15 * 1024 * 1024);   // AI 请求体上限，默认 15MB

/** 读正数环境变量，非法 / 未设置时回落 */
function numEnv(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const LOG_RETENTION_DAYS = numEnv('LOG_RETENTION_DAYS', 30);

const AI_TIMEOUT = numEnv('AI_TIMEOUT', 120000);                           // AI 请求超时兜底（ms）
/**
 * 分用途超时（ms）：AI_TIMEOUT_<用途> > AI_TIMEOUT（兜底）> 各自默认值。
 * 抽取段输入最长、最慢，默认给 600s：复杂报告（实测 24 页体检报告）+ 慢速推理模型
 * 单次分片抽取可跑到 300s 以上（曾出现 300s 超时后重试 288s 才成功），窗口需放宽；
 * 仍可用 AI_TIMEOUT_EXTRACT 环境变量按部署实际下调。转录 / 问诊 180s。
 */
const AI_TIMEOUT_TRANSCRIBE = numEnv('AI_TIMEOUT_TRANSCRIBE', numEnv('AI_TIMEOUT', 180000));
const AI_TIMEOUT_EXTRACT = numEnv('AI_TIMEOUT_EXTRACT', numEnv('AI_TIMEOUT', 600000));
const AI_TIMEOUT_CONSULT = numEnv('AI_TIMEOUT_CONSULT', numEnv('AI_TIMEOUT', 180000));

const AI_TIMEOUTS = {
  transcribe_model: AI_TIMEOUT_TRANSCRIBE,
  extract_model: AI_TIMEOUT_EXTRACT,
  consult_model: AI_TIMEOUT_CONSULT,
};

/** 按用途取超时（未知用途回落到 AI_TIMEOUT） */
function aiTimeoutFor(purpose) {
  return AI_TIMEOUTS[purpose] || AI_TIMEOUT;
}

const SESSION_TTL_S = 7 * 24 * 60 * 60;                                    // 会话有效期 7 天
const COOKIE_NAME = 'fhv_session';
const SEARCH_LIMIT = 50;                                                   // 检索默认返回条数（含单字 LIKE 兜底）

const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/* 枚举常量（v2 §3.3：上游 8 类 + 化验 + 保险文件） */
const CATEGORIES = ['就诊记录', '检查报告', '化验', '诊断分析', '用药记录', '手术记录', '疫苗接种', '体检报告', '其他', '保险文件'];
const DOC_KINDS = ['报告', '保单', '发票', '影像', '病历截图', '其他'];
const COST_CATEGORIES = ['门诊', '住院', '检查', '药品', '疫苗', '体检', '器械', '其他'];
const POLICY_TYPES = ['医疗险', '重疾险', '意外险', '寿险', '惠民保', '其他'];

/** 确保数据目录、上传目录与日志目录存在（幂等；日志目录创建失败不抛） */
function ensureDirs() {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch { /* 日志目录不可写时静默降级 */ }
  return { DATA_DIR, UPLOAD_DIR, LOG_DIR };
}

module.exports = {
  ROOT,
  PORT,
  HOST,
  DATA_DIR,
  UPLOAD_DIR,
  DB_PATH,
  PUBLIC_DIR,
  LOG_DIR,
  LOG_LEVEL,
  LOG_RETENTION_DAYS,
  LOG_MAX_BYTES,
  MAX_JSON,
  MAX_UPLOAD,
  AI_MAX_BODY,
  AI_TIMEOUT,
  AI_TIMEOUT_TRANSCRIBE,
  AI_TIMEOUT_EXTRACT,
  AI_TIMEOUT_CONSULT,
  AI_TIMEOUTS,
  aiTimeoutFor,
  SESSION_TTL_S,
  COOKIE_NAME,
  SEARCH_LIMIT,
  APP_VERSION,
  CATEGORIES,
  DOC_KINDS,
  COST_CATEGORIES,
  POLICY_TYPES,
  ensureDirs,
};
