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

/* 上限与超时 */
const MAX_JSON = 1024 * 1024;                                              // JSON 请求体上限 1MB
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD || 200 * 1024 * 1024);    // 上传文件上限，默认 200MB
const AI_MAX_BODY = Number(process.env.AI_MAX_BODY || 15 * 1024 * 1024);   // AI 请求体上限，默认 15MB
const AI_TIMEOUT = Number(process.env.AI_TIMEOUT || 120000);               // AI 请求超时（ms）
const SESSION_TTL_S = 7 * 24 * 60 * 60;                                    // 会话有效期 7 天
const COOKIE_NAME = 'fhv_session';
const SEARCH_LIMIT = 50;                                                   // 检索默认返回条数（含单字 LIKE 兜底）

const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/* 枚举常量（v2 §3.3：上游 8 类 + 保险文件） */
const CATEGORIES = ['就诊记录', '检查报告', '诊断分析', '用药记录', '手术记录', '疫苗接种', '体检报告', '其他', '保险文件'];
const DOC_KINDS = ['报告', '保单', '发票', '影像', '病历截图', '其他'];
const COST_CATEGORIES = ['门诊', '住院', '检查', '药品', '疫苗', '体检', '器械', '其他'];
const POLICY_TYPES = ['医疗险', '重疾险', '意外险', '寿险', '惠民保', '其他'];

/** 确保数据目录与上传目录存在（幂等） */
function ensureDirs() {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  return { DATA_DIR, UPLOAD_DIR };
}

module.exports = {
  ROOT,
  PORT,
  HOST,
  DATA_DIR,
  UPLOAD_DIR,
  DB_PATH,
  PUBLIC_DIR,
  MAX_JSON,
  MAX_UPLOAD,
  AI_MAX_BODY,
  AI_TIMEOUT,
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
