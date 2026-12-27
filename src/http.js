'use strict';
/**
 * HTTP 基础工具：错误类型、响应发送、请求体读取、参数清洗。
 * 语义沿用上游 server.js（wolfpan/medical-archive v0.19.1）。
 */
const { MAX_JSON, AI_MAX_BODY } = require('./config');

class HttpError extends Error {
  constructor(status, msg) {
    super(msg);
    this.name = 'HttpError';
    this.status = status;
  }
}
const httpError = (status, msg) => new HttpError(status, msg);

function sendJSON(res, status, obj, extraHeaders) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function sendText(res, status, text) {
  const body = Buffer.from(String(text));
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > limit) return reject(httpError(413, '内容超过大小限制'));
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(httpError(413, '内容超过大小限制')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, MAX_JSON);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw httpError(400, 'JSON 格式错误'); }
}

async function readJsonBig(req) {
  const buf = await readBody(req, AI_MAX_BODY);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw httpError(400, 'JSON 格式错误'); }
}

/** 正整数 ID，非正整数返回 null */
const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
/** 去首尾空白并截断到 max 长度 */
const cleanStr = (v, max) => String(v ?? '').trim().slice(0, max);
/** 仅做 YYYY-MM-DD 格式校验（真实日期有效性见 src/util/dates.js） */
const validDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : '');

module.exports = {
  HttpError,
  httpError,
  sendJSON,
  sendText,
  readBody,
  readJson,
  readJsonBig,
  toId,
  cleanStr,
  validDate,
};
