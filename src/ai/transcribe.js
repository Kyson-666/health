'use strict';
/**
 * 页图 → 逐字转录（v2 §6.1 / §6.2）。
 *
 * - 页图只在内存中解码 → 脱敏 → 调模型 → 丢弃；不落盘、不入库、不写日志
 * - 格式按 magic bytes 判定（png / jpg / jpeg / webp），不信扩展名与 content-type
 * - 同一 job 同时最多 2 个转录请求，超出的请求排队等待（不返回错误）
 */
const { HttpError } = require('../http');
const provider = require('./provider');
const prompts = require('./prompts');
const desensitize = require('./desensitize');

/** image_b64 字符串长度上限（12MB） */
const MAX_IMAGE_B64 = 12 * 1024 * 1024;
/** 同一 job 的转录并发上限 */
const MAX_CONCURRENCY = 2;

const DATA_URL_RE = /^data:[\w.+-]+\/[\w.+-]+;base64,/i;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** magic bytes → mime */
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 3) return null;
  if (buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

/**
 * 校验并解码页图（只在内存中，返回 Buffer 与 mime）。
 * @param {string} imageB64
 * @returns {{buf:Buffer, mime:string, base64:string}}
 */
function decodeImage(imageB64) {
  if (typeof imageB64 !== 'string') throw new HttpError(400, 'image_b64 必须为字符串');
  if (imageB64.length > MAX_IMAGE_B64) throw new HttpError(413, '页图超过大小限制（12MB）');
  let s = imageB64.trim();
  const dataUrl = DATA_URL_RE.exec(s);
  if (dataUrl) s = s.slice(dataUrl[0].length);
  s = s.replace(/\s+/g, '');
  if (!s) throw new HttpError(400, 'image_b64 不能为空');
  if (!B64_RE.test(s)) throw new HttpError(400, 'image_b64 不是合法的 base64');
  const buf = Buffer.from(s, 'base64');
  const mime = sniffImage(buf);
  if (!mime) throw new HttpError(400, '页图格式不支持（仅支持 png / jpg / jpeg / webp）');
  return { buf, mime, base64: s };
}

/**
 * 解析模型回复为转录文本：优先 {page, text} JSON，容忍围栏 / 前后缀 / 字符串内未转义换行；
 * 模型直接返回纯文本时按原文采用。
 */
function parseTranscription(raw) {
  const content = String(raw || '');
  let text = '';
  let parsed = null;
  try {
    parsed = provider.extractJson(content);
  } catch { parsed = null; }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (typeof parsed.text === 'string') text = parsed.text;
    else if (parsed.error) throw new HttpError(502, `AI 未能转录该页：${String(parsed.error).slice(0, 100)}`);
    else throw new HttpError(502, 'AI 返回的转录结果缺少 text 字段');
  } else if (typeof parsed === 'string') {
    text = parsed;
  } else {
    text = content.trim();
  }
  if (!String(text).trim()) throw new HttpError(502, 'AI 未返回有效转录内容');
  return String(text);
}

/**
 * 单页转录：构造消息 → 文本部分脱敏 → 调 provider → 回填。
 * @param {object} o
 * @param {import('node:sqlite').DatabaseSync} [o.db]
 * @param {{buf:Buffer, mime:string, base64:string}} o.image
 * @param {number} o.page
 * @param {string} [o.context] 来源文件名等文本上下文
 * @param {object|null} [o.session] 脱敏 session
 * @param {string} [o.model]
 * @param {number} [o.timeoutMs]
 * @param {Function} [o.transport]
 * @returns {Promise<string>} 已回填原值的转录文本
 */
async function transcribePage(o = {}) {
  const image = o.image;
  const dataUrl = `data:${image.mime};base64,${image.base64}`;
  const messages = prompts.buildTranscribeMessages({ page: o.page, imageDataUrl: dataUrl, context: o.context || '' });
  const masked = desensitize.maskMessages(o.session || null, messages);
  const raw = await provider.chat({
    db: o.db,
    messages: masked,
    purpose: 'transcribe_model',
    model: o.model,
    timeoutMs: o.timeoutMs,
    transport: o.transport,
  });
  return desensitize.unmaskText(o.session || null, parseTranscription(raw));
}

/* ------------------------------ 并发闸门 ------------------------------ */

class Gate {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiters = [];
  }

  async acquire() {
    if (this.active >= this.limit) await new Promise((resolve) => this.waiters.push(resolve));
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    };
  }

  get idle() { return this.active === 0 && this.waiters.length === 0; }
}

const gates = new Map();

function gateOf(jobId) {
  const key = String(jobId);
  let g = gates.get(key);
  if (!g) { g = new Gate(MAX_CONCURRENCY); gates.set(key, g); }
  return g;
}

/** 在 job 级并发闸门内执行 fn（同一 job 同时最多 MAX_CONCURRENCY 个） */
async function runGated(jobId, fn) {
  const key = String(jobId);
  const gate = gateOf(key);
  const release = await gate.acquire();
  try {
    return await fn();
  } finally {
    release();
    if (gate.idle && gates.get(key) === gate) gates.delete(key);
  }
}

module.exports = {
  MAX_IMAGE_B64,
  MAX_CONCURRENCY,
  sniffImage,
  decodeImage,
  parseTranscription,
  transcribePage,
  runGated,
};
