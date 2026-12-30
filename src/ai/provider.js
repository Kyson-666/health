'use strict';
/**
 * OpenAI 兼容调用封装（v2 §5.4 / §6.5）。
 *
 * - base / key / 模型名一律来自 settings（ai_base / ai_key / ai_transcribe_model / ai_extract_model /
 *   ai_consult_model）；本文件**不含任何端点地址、密钥常量与内置默认模型名**（见下「无内置默认模型」）。
 *   运行时模型只认库内配置，未填写即视为未配置并在调用前报 400
 * - 超时按用途取 config.aiTimeoutFor(purpose)（AI_TIMEOUT_<用途> > AI_TIMEOUT > 默认值）
 * - 超时 / 5xx / 连接错误自动重试 1 次（退避 2s）；重试是幂等的（转录按 {file_id,page} 覆盖，
 *   抽取 / 问诊在成功前不写任何业务表）
 * - 错误统一转中文：未配置 400；连接失败 / 超时 / 401 / 403 / 非 JSON / 空内容 → 502
 * - transport 可注入（setTransport(fn) 或 createProvider({ transport })），单测不打真实网络
 */
const config = require('../config');
const { HttpError } = require('../http');
const log = require('../log');

/** 截断错误信息（进日志前；不记 key / messages 内容） */
function errBrief(e) {
  const s = String((e && e.message) || e || '');
  return s.length > 300 ? s.slice(0, 300) : s;
}

/**
 * **无内置默认模型（用户明确要求）**：模型 ID 一律由使用者在「设置 → AI 配置」里事先填写。
 * 历史上这里曾内置 transcribe/extract/consult 的「默认建议」模型名（v2 §6.5），实测会带来两类问题：
 *   1. 网关侧同名/近似名模型行为不一致，静默用上默认值 → 用户改的模型「看起来不生效」；
 *   2. 库内该键为空时仍发出请求，报错来自网关（400 / 模型不存在），难以定位。
 * 现在：readConfig 的三个模型字段初值为空串；空模型在 resolveCall 里直接抛 400（见 MODEL_LABELS），
 * 绝不把空模型名发到网关。settings 里显式写入的键仍然是唯一取值来源。
 */
const MISSING_MODEL_HINT = '请先在「设置 → AI 配置」中填写';

/** 各用途的中文模型名（仅用于报错文案，不含任何真实模型标识） */
const MODEL_LABELS = {
  transcribe_model: '识别模型（视觉）',
  extract_model: '抽取模型',
  consult_model: '问诊模型',
};

/** 自动重试次数 / 退避（可被 setRetryDefaults 或入参覆盖） */
const MAX_RETRIES = 1;
const RETRY_DELAY_MS = 2000;

const SETTING_KEYS = {
  base: 'ai_base',
  key: 'ai_key',
  transcribe_model: 'ai_transcribe_model',
  extract_model: 'ai_extract_model',
  consult_model: 'ai_consult_model',
  desensitize: 'ai_desensitize',
  send_images: 'ai_send_images',
};

const MODEL_PURPOSES = ['transcribe_model', 'extract_model', 'consult_model'];

/** 模型缺失时的 400（文案含「未配置」+ 用途名，避免用户误以为是网关/模型本身的问题） */
function missingModelError(purpose) {
  const p = MODEL_PURPOSES.includes(purpose) ? purpose : 'transcribe_model';
  return new HttpError(400, `未配置${MODEL_LABELS[p]} ID，${MISSING_MODEL_HINT}`);
}

/* ------------------------------ 配置 ------------------------------ */

/**
 * 读取 AI 配置（模型字段无内置默认值：库内未配置即为空串）。
 * @param {import('node:sqlite').DatabaseSync} [db]
 */
function readConfig(db) {
  const cfg = {
    base: '',
    key: '',
    transcribe_model: '',
    extract_model: '',
    consult_model: '',
    desensitize: true,
    send_images: true,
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
  // ai_send_images 默认开启；为 0 时禁止把页图发给模型（图片像素无法在服务端脱敏）
  cfg.send_images = String(raw[SETTING_KEYS.send_images] ?? '1') !== '0';
  return cfg;
}

/**
 * 是否已具备可调用条件（**只判端点 + Key，不判模型**）。
 * 模型缺失由 resolveCall / ensureModel 在真正调用时报精确 400，
 * 这样「测试连接」按钮不会因为某个用途没填模型而被禁用。
 */
function isConfigured(cfg) {
  return !!(cfg && String(cfg.base || '').trim() && String(cfg.key || '').trim());
}

/**
 * 校验某用途的模型 ID 是否已填写（空则抛 400，文案含用途名）。
 * 供路由在写 SSE 头 / 改动任务状态之前做前置门禁，避免留下半成品。
 * @param {object} cfg readConfig 的返回值
 * @param {'transcribe_model'|'extract_model'|'consult_model'} purpose
 */
function ensureModel(cfg, purpose) {
  const p = MODEL_PURPOSES.includes(purpose) ? purpose : 'transcribe_model';
  if (!String((cfg && cfg[p]) || '').trim()) throw missingModelError(p);
  return p;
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
 * 默认 transport（非流式）：零依赖 fetch。
 * @param {{url:string, headers:object, body:string, signal:AbortSignal}} req
 * @returns {Promise<{status:number, text:string}>}
 */
async function defaultTransport({ url, headers, body, signal }) {
  const res = await fetch(url, { method: 'POST', headers, body, signal });
  return { status: res.status, text: await res.text() };
}

/**
 * 默认 transport（流式）：把响应体流原样交给调用方逐块解析。
 * @returns {Promise<{status:number, stream:ReadableStream|null}>}
 */
async function defaultStreamTransport({ url, headers, body, signal }) {
  const res = await fetch(url, { method: 'POST', headers, body, signal });
  return { status: res.status, stream: res.body };
}

let injectedTransport = null;

/** 注入 transport（测试用）；传 null / 非函数即恢复默认 */
function setTransport(fn) {
  injectedTransport = typeof fn === 'function' ? fn : null;
  return injectedTransport;
}

/** @param {boolean} [stream] 是否流式（决定默认实现） */
function getTransport(stream) {
  if (injectedTransport) return injectedTransport;
  return stream ? defaultStreamTransport : defaultTransport;
}

/* ------------------------------ 调用 ------------------------------ */

/** 部分模型固定采样参数（temperature 只接受默认值），沿用上游判定 */
function fixedSampling(model) {
  return /^(kimi-k|gpt-5|o\d)/i.test(String(model || ''));
}

/**
 * 解析 base / model / key（显式入参覆盖 settings）。
 * 端点或 Key 缺失 → 「尚未配置 AI 服务」；模型缺失 → 按用途给出「未配置 xx 模型」400。
 * **绝不把空模型名发给网关**（网关也会回 400，但文案不可读且容易误判成模型/网络问题）。
 */
function resolveCall(o) {
  const cfg = readConfig(o.db);
  const purpose = MODEL_PURPOSES.includes(o.purpose) ? o.purpose : 'transcribe_model';
  const base = o.base !== undefined ? String(o.base || '').trim() : cfg.base;
  const model = o.model !== undefined ? String(o.model || '').trim() : cfg[purpose];
  const key = o.key !== undefined ? String(o.key || '').trim() : cfg.key;
  if (!base || !key) throw new HttpError(400, '尚未配置 AI 服务');
  if (!model) throw missingModelError(purpose);
  return { base, model, key, purpose };
}

/** 构造请求（url / headers / body / timeoutMs / transport） */
function buildRequest(o, stream) {
  const { base, model, key, purpose } = resolveCall(o);
  const url = base.replace(/\/+$/, '') + '/chat/completions';
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
  const body = JSON.stringify({
    model,
    messages: o.messages || [],
    ...(stream ? { stream: true } : {}),
    ...(fixedSampling(model) ? {} : { temperature: 0.1 }),
  });
  // 分用途超时：显式入参 > AI_TIMEOUT_<用途> > AI_TIMEOUT > 默认值
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : config.aiTimeoutFor(purpose);
  const transport = typeof o.transport === 'function' ? o.transport : getTransport(stream);
  return { url, headers, body, timeoutMs, transport, purpose, model };
}

/** 带「可重试」标记的 HttpError */
function aiError(status, msg, retryable) {
  const e = new HttpError(status, msg);
  e.retryable = !!retryable;
  return e;
}

/** 是否可自动重试（仅超时 / 5xx / 连接错误） */
function isRetryable(e) {
  return !!(e && e.retryable === true);
}

/** 连接层错误 → 中文 502（超时 / 连接错误可重试；HttpError 原样透传） */
function mapCallError(e) {
  if (e instanceof HttpError) return e;
  const name = String((e && e.name) || '');
  const msg = String((e && e.message) || '');
  if (name === 'AbortError' || /abort|timeout|timed out/i.test(msg)) {
    return aiError(502, 'AI 服务请求超时（模型响应过慢），请稍后重试', true);
  }
  return aiError(502, `无法连接 AI 服务：${msg || '网络异常'}`, true);
}

/** HTTP 状态 → 中文 502；2xx 返回 null。5xx 可重试，4xx 不重试 */
function mapStatusError(status, text) {
  if (status === 401 || status === 403) return aiError(502, 'API Key 无效或无权限', false);
  if (status < 200 || status >= 300) {
    let data = null;
    try { data = JSON.parse(String(text || '')); } catch { /* 非 JSON 响应 */ }
    const detail = (data && data.error && (data.error.message || data.error)) || String(text || '').slice(0, 200) || `HTTP ${status}`;
    return aiError(502, `AI 服务返回错误 ${status}：${detail}`, status >= 500);
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let retryDefaults = { retries: MAX_RETRIES, delayMs: RETRY_DELAY_MS };

/**
 * 测试用：覆盖默认重试次数 / 退避（传 null / undefined 恢复默认）。
 * @param {{retries?:number, delayMs?:number}|null} o
 */
function setRetryDefaults(o) {
  if (!o) {
    retryDefaults = { retries: MAX_RETRIES, delayMs: RETRY_DELAY_MS };
  } else {
    retryDefaults = {
      retries: Number.isInteger(o.retries) && o.retries >= 0 ? o.retries : MAX_RETRIES,
      delayMs: Number(o.delayMs) >= 0 ? Number(o.delayMs) : RETRY_DELAY_MS,
    };
  }
  return retryDefaults;
}

function retryPlan(o) {
  return {
    retries: Number.isInteger(o.retries) && o.retries >= 0 ? o.retries : retryDefaults.retries,
    delayMs: Number(o.retryDelayMs) >= 0 ? Number(o.retryDelayMs) : retryDefaults.delayMs,
  };
}

/**
 * 调用 chat/completions，返回 message.content 原文。
 * 超时 / 5xx / 连接错误自动重试 1 次（退避 2s）。
 * @param {object} o
 * @param {import('node:sqlite').DatabaseSync} [o.db] 读取 settings
 * @param {Array} o.messages OpenAI 消息数组
 * @param {'transcribe_model'|'extract_model'|'consult_model'} [o.purpose] 未显式给 model 时取哪个设置项
 * @param {string} [o.base] 覆盖设置中的端点
 * @param {string} [o.model] 覆盖设置中的模型
 * @param {string} [o.key] 覆盖设置中的 Key
 * @param {number} [o.timeoutMs]
 * @param {number} [o.retries] 覆盖重试次数（默认 1）
 * @param {number} [o.retryDelayMs] 覆盖退避（默认 2000）
 * @param {Function} [o.transport]
 * @returns {Promise<string>}
 */
async function chat(o = {}) {
  const req = buildRequest(o, false);
  const plan = retryPlan(o);
  let lastErr = null;
  for (let attempt = 0; attempt <= plan.retries; attempt++) {
    if (attempt > 0) {
      if (!isRetryable(lastErr)) break;
      await sleep(plan.delayMs);
    }
    const t0 = Date.now();
    try {
      const out = await chatOnce(req);
      log.info('ai_model_call', {
        purpose: req.purpose, model: req.model, status: 'ok', ms: Date.now() - t0,
        attempt, retryable: false, stream: false,
      });
      return out;
    } catch (e) {
      lastErr = e;
      log.error('ai_model_call', {
        purpose: req.purpose, model: req.model, status: 'error', ms: Date.now() - t0,
        attempt, retryable: isRetryable(e), stream: false, error: errBrief(e),
      });
    }
  }
  throw lastErr;
}

/** 单次非流式调用（不重试） */
async function chatOnce(req) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), req.timeoutMs);

  let resp;
  try {
    resp = await req.transport({ url: req.url, headers: req.headers, body: req.body, timeoutMs: req.timeoutMs, signal: ctrl.signal });
  } catch (e) {
    throw mapCallError(e);
  } finally {
    clearTimeout(timer);
  }

  const status = Number(resp && resp.status) || 0;
  const text = typeof (resp && resp.text) === 'string' ? resp.text : '';
  const statusErr = mapStatusError(status, text);
  if (statusErr) throw statusErr;

  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
  if (!data) throw new HttpError(502, 'AI 服务返回的不是 JSON 响应');
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (typeof content !== 'string' || !content.trim()) throw new HttpError(502, 'AI 服务未返回有效内容');
  return content;
}

/** 把 transport 返回的流统一成可 for-await 的对象 */
function toChunks(stream) {
  if (!stream) return null;
  if (typeof stream === 'string') return [stream];
  if (Array.isArray(stream)) return stream;
  if (typeof stream[Symbol.asyncIterator] === 'function') return stream;
  if (typeof stream.getReader === 'function') return stream;   // Web ReadableStream（Node 24 可异步迭代）
  if (typeof stream.on === 'function') return stream;          // Node Readable
  return null;
}

async function readAll(stream) {
  const it = toChunks(stream);
  if (!it) return '';
  let out = '';
  for await (const chunk of it) out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  return out;
}

/** 增量解析 SSE：只取 choices[0].delta.content（兼容整段 message.content） */
function createSseParser(onDelta) {
  let buf = '';
  let full = '';
  let sawData = false;
  const handleLine = (rawLine) => {
    const line = String(rawLine).replace(/\r$/, '');
    if (!line.startsWith('data:')) return;
    sawData = true;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let data = null;
    try { data = JSON.parse(payload); } catch { return; }
    const choice = data && data.choices && data.choices[0];
    const delta = choice && ((choice.delta && choice.delta.content) || (choice.message && choice.message.content));
    if (typeof delta === 'string' && delta) { full += delta; onDelta(delta); }
  };
  return {
    push(text) {
      buf += String(text || '');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        handleLine(line);
      }
    },
    finish() {
      if (buf) { handleLine(buf); buf = ''; }
      return { full, sawData };
    },
  };
}

/**
 * 流式调用 chat/completions（stream: true），逐段回调 onDelta，返回完整文本。
 * - 空闲超时：每收到一块数据重置定时器，超时 → 502
 * - 代理不支持流式（整段 JSON）时自动回退
 * - 超时 / 5xx / 连接错误自动重试 1 次（退避 2s）；**已输出过增量或客户端已断开时不重试**（避免重复输出）
 * @param {object} o 同 chat，另有 onDelta(delta:string)、signal（外部中断）
 * @returns {Promise<string>}
 */
async function chatStream(o = {}) {
  const req = buildRequest(o, true);
  const plan = retryPlan(o);
  let emitted = false;
  const onDelta = (d) => {
    emitted = true;
    if (typeof o.onDelta === 'function') o.onDelta(d);
  };
  let lastErr = null;
  let logged = false;
  for (let attempt = 0; attempt <= plan.retries; attempt++) {
    if (attempt > 0) {
      const canRetry = isRetryable(lastErr) && !emitted && !(o.signal && o.signal.aborted);
      if (!canRetry) break;
      await sleep(plan.delayMs);
    }
    const t0 = Date.now();
    try {
      const out = await streamOnce(req, o, onDelta);
      log.info('ai_model_call', {
        purpose: req.purpose, model: req.model, status: 'ok', ms: Date.now() - t0,
        attempt, retryable: false, stream: true,
      });
      logged = true;
      return out;
    } catch (e) {
      lastErr = e;
      log.error('ai_model_call', {
        purpose: req.purpose, model: req.model, status: 'error', ms: Date.now() - t0,
        attempt, retryable: isRetryable(e), stream: true, error: errBrief(e),
      });
      logged = true;
    }
  }
  if (!logged) {
    log.warn('ai_model_call', { purpose: req.purpose, model: req.model, status: 'skipped', attempt: 0, stream: true });
  }
  throw lastErr;
}

/** 单次流式调用（不重试） */
async function streamOnce(req, o, onDelta) {
  const ctrl = new AbortController();
  if (o.signal) {
    if (o.signal.aborted) ctrl.abort();
    else o.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  }
  let timer = setTimeout(() => ctrl.abort(), req.timeoutMs);
  const armIdle = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), req.timeoutMs); };
  const parser = createSseParser(onDelta);
  let rawText = '';

  try {
    const resp = await req.transport({
      url: req.url, headers: req.headers, body: req.body, timeoutMs: req.timeoutMs, signal: ctrl.signal, stream: true,
    });
    const status = Number(resp && resp.status) || 0;
    if (status === 401 || status === 403) throw aiError(502, 'API Key 无效或无权限', false);
    if (status < 200 || status >= 300) {
      const errText = typeof resp.text === 'string' ? resp.text : await readAll(resp.stream);
      const statusErr = mapStatusError(status, errText);
      if (statusErr) throw statusErr;
    }
    const it = toChunks(resp && resp.stream);
    if (it) {
      for await (const chunk of it) {
        armIdle();
        const s = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        rawText += s;
        parser.push(s);
      }
    } else if (typeof (resp && resp.text) === 'string') {
      rawText = resp.text;
      parser.push(resp.text);
    }
  } catch (e) {
    throw mapCallError(e);
  } finally {
    clearTimeout(timer);
  }

  const { full, sawData } = parser.finish();
  let text = full;
  if (!sawData && rawText) {
    // 非 SSE：部分代理忽略 stream 参数，整段 JSON 回退
    try {
      const data = JSON.parse(rawText);
      const c = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (typeof c === 'string' && c) { text = c; onDelta(c); }
    } catch { /* 落到下面统一报错 */ }
  }
  if (!String(text).trim()) throw new HttpError(502, 'AI 服务未返回有效内容');
  return text;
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
  const withDefaults = (opts) => ({
    ...opts,
    transport: opts.transport || transport || undefined,
    timeoutMs: opts.timeoutMs || timeoutMs,
  });
  return {
    chat: (opts = {}) => chat(withDefaults(opts)),
    chatStream: (opts = {}) => chatStream(withDefaults(opts)),
  };
}

module.exports = {
  MODEL_LABELS,
  SETTING_KEYS,
  MAX_RETRIES,
  RETRY_DELAY_MS,
  readConfig,
  isConfigured,
  ensureModel,
  missingModelError,
  maskKey,
  isRetryable,
  setRetryDefaults,
  defaultTransport,
  defaultStreamTransport,
  setTransport,
  getTransport,
  chat,
  chatStream,
  extractJson,
  createProvider,
};
