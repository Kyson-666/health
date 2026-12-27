'use strict';
/**
 * OpenAI 兼容调用封装（v2 §5.4 / §6.5）。
 *
 * - base / key / 模型名一律来自 settings（ai_base / ai_key / ai_transcribe_model / ai_extract_model /
 *   ai_consult_model）；本文件**不含任何端点地址或密钥常量**，模型名默认值来自 v2 §6.5「默认建议」，
 *   运行时可被设置覆盖
 * - 超时取 config.AI_TIMEOUT（环境变量 AI_TIMEOUT）
 * - 错误统一转中文：未配置 400；连接失败 / 超时 / 401 / 403 / 非 JSON / 空内容 → 502
 * - transport 可注入（setTransport(fn) 或 createProvider({ transport })），单测不打真实网络
 */
const config = require('../config');
const { HttpError } = require('../http');

/** v2 §6.5 默认建议模型（只有模型名，端点与 Key 由用户运行时提供） */
const DEFAULT_MODELS = {
  transcribe_model: 'ling-3.1-flash',
  extract_model: 'GLM-5.3-Flash',
  consult_model: 'GLM-5.3-Flash',
};

const SETTING_KEYS = {
  base: 'ai_base',
  key: 'ai_key',
  transcribe_model: 'ai_transcribe_model',
  extract_model: 'ai_extract_model',
  consult_model: 'ai_consult_model',
  desensitize: 'ai_desensitize',
};

const MODEL_PURPOSES = ['transcribe_model', 'extract_model', 'consult_model'];

/* ------------------------------ 配置 ------------------------------ */

/**
 * 读取 AI 配置（未落库的项用默认值补齐）。
 * @param {import('node:sqlite').DatabaseSync} [db]
 */
function readConfig(db) {
  const cfg = {
    base: '',
    key: '',
    transcribe_model: DEFAULT_MODELS.transcribe_model,
    extract_model: DEFAULT_MODELS.extract_model,
    consult_model: DEFAULT_MODELS.consult_model,
    desensitize: true,
  };
  if (!db) return cfg;
  const keys = Object.values(SETTING_KEYS);
  const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`).all(...keys);
  const raw = {};
  for (const r of rows) raw[r.key] = r.value;
  cfg.base = String(raw[SETTING_KEYS.base] || '').trim();
  cfg.key = String(raw[SETTING_KEYS.key] || '').trim();
  for (const p of MODEL_PURPOSES) {
    const v = String(raw[SETTING_KEYS[p]] || '').trim();
    if (v) cfg[p] = v;
  }
  cfg.desensitize = String(raw[SETTING_KEYS.desensitize] ?? '1') !== '0';
  return cfg;
}

/** 是否已具备可调用条件（端点 + Key） */
function isConfigured(cfg) {
  return !!(cfg && String(cfg.base || '').trim() && String(cfg.key || '').trim());
}

/** Key 打码：只回前 3 后 4，过短则全码（不泄露明文） */
function maskKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 7) return '****';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

/* ------------------------------ transport ------------------------------ */

/**
 * 默认 transport：零依赖 fetch。
 * @param {{url:string, headers:object, body:string, signal:AbortSignal}} req
 * @returns {Promise<{status:number, text:string}>}
 */
async function defaultTransport({ url, headers, body, signal }) {
  const res = await fetch(url, { method: 'POST', headers, body, signal });
  return { status: res.status, text: await res.text() };
}

let injectedTransport = null;

/** 注入 transport（测试用）；传 null / 非函数即恢复默认 */
function setTransport(fn) {
  injectedTransport = typeof fn === 'function' ? fn : null;
  return injectedTransport;
}

function getTransport() {
  return injectedTransport || defaultTransport;
}

/* ------------------------------ 调用 ------------------------------ */

/** 部分模型固定采样参数（temperature 只接受默认值），沿用上游判定 */
function fixedSampling(model) {
  return /^(kimi-k|gpt-5|o\d)/i.test(String(model || ''));
}

/**
 * 调用 chat/completions，返回 message.content 原文。
 * @param {object} o
 * @param {import('node:sqlite').DatabaseSync} [o.db] 读取 settings
 * @param {Array} o.messages OpenAI 消息数组
 * @param {'transcribe_model'|'extract_model'|'consult_model'} [o.purpose] 未显式给 model 时取哪个设置项
 * @param {string} [o.base] 覆盖设置中的端点
 * @param {string} [o.model] 覆盖设置中的模型
 * @param {string} [o.key] 覆盖设置中的 Key
 * @param {number} [o.timeoutMs]
 * @param {Function} [o.transport]
 * @returns {Promise<string>}
 */
async function chat(o = {}) {
  const cfg = readConfig(o.db);
  const purpose = MODEL_PURPOSES.includes(o.purpose) ? o.purpose : 'transcribe_model';
  const base = o.base !== undefined ? String(o.base || '').trim() : cfg.base;
  const model = o.model !== undefined ? String(o.model || '').trim() : cfg[purpose];
  const key = o.key !== undefined ? String(o.key || '').trim() : cfg.key;
  if (!base || !model || !key) throw new HttpError(400, '尚未配置 AI 服务');

  const url = base.replace(/\/+$/, '') + '/chat/completions';
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
  const body = JSON.stringify({
    model,
    messages: o.messages || [],
    ...(fixedSampling(model) ? {} : { temperature: 0.1 }),
  });

  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : config.AI_TIMEOUT;
  const transport = typeof o.transport === 'function' ? o.transport : getTransport();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  let resp;
  try {
    resp = await transport({ url, headers, body, timeoutMs, signal: ctrl.signal });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const name = String((e && e.name) || '');
    const msg = String((e && e.message) || '');
    if (name === 'AbortError' || /abort|timeout|timed out/i.test(msg)) {
      throw new HttpError(502, 'AI 服务请求超时（模型响应过慢），请稍后重试');
    }
    throw new HttpError(502, `无法连接 AI 服务：${msg || '网络异常'}`);
  } finally {
    clearTimeout(timer);
  }

  const status = Number(resp && resp.status) || 0;
  const text = typeof (resp && resp.text) === 'string' ? resp.text : '';
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON 响应 */ }

  if (status === 401 || status === 403) throw new HttpError(502, 'API Key 无效或无权限');
  if (status < 200 || status >= 300) {
    const detail = (data && data.error && (data.error.message || data.error)) || text.slice(0, 200) || `HTTP ${status}`;
    throw new HttpError(502, `AI 服务返回错误 ${status}：${detail}`);
  }
  if (!data) throw new HttpError(502, 'AI 服务返回的不是 JSON 响应');
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (typeof content !== 'string' || !content.trim()) throw new HttpError(502, 'AI 服务未返回有效内容');
  return content;
}

/**
 * 提取 AI 回复中的 JSON（容忍 ```json 围栏、前后说明文字、字符串内未转义换行等控制字符）。
 * 语义沿用上游 server.js 的 extractJson。
 */
function extractJson(content) {
  let s = String(content || '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) s = fence[1].trim();
  const iObj = s.indexOf('{'), jObj = s.lastIndexOf('}');
  const iArr = s.indexOf('['), jArr = s.lastIndexOf(']');
  let body = null;
  if (iArr >= 0 && (iObj < 0 || iArr < iObj) && jArr > iArr) body = s.slice(iArr, jArr + 1);
  else if (iObj >= 0 && jObj > iObj) body = s.slice(iObj, jObj + 1);
  if (!body) throw new HttpError(502, 'AI 返回内容无法解析为结构化数据');
  try { return JSON.parse(body); } catch { /* 部分模型会在字符串值里输出未转义换行，尝试修复 */ }
  let out = '', inStr = false, esc = false;
  for (const ch of body) {
    if (esc) { out += ch; esc = false; continue; }
    if (inStr && ch === '\\') { out += ch; esc = true; continue; }
    if (ch === '"') { inStr = !inStr; out += ch; continue; }
    if (inStr && ch === '\n') { out += '\\n'; continue; }
    if (inStr && ch === '\r') { out += '\\r'; continue; }
    if (inStr && ch === '\t') { out += '\\t'; continue; }
    if (inStr && ch < ' ') { continue; }
    out += ch;
  }
  try { return JSON.parse(out); } catch { throw new HttpError(502, 'AI 返回的 JSON 格式异常，请重试或更换模型'); }
}

/** 生成带独立 transport / 超时的调用器（测试或特殊场景用） */
function createProvider(o = {}) {
  const transport = typeof o.transport === 'function' ? o.transport : null;
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : undefined;
  return {
    chat: (opts = {}) => chat({
      ...opts,
      transport: opts.transport || transport || undefined,
      timeoutMs: opts.timeoutMs || timeoutMs,
    }),
  };
}

module.exports = {
  DEFAULT_MODELS,
  SETTING_KEYS,
  readConfig,
  isConfigured,
  maskKey,
  defaultTransport,
  setTransport,
  getTransport,
  chat,
  extractJson,
  createProvider,
};
