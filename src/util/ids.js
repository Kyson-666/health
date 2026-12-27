'use strict';
/**
 * 随机 token / 会话 sid 生成。
 * 分享 token 与会话 sid 均要求 ≥ 32 字节随机（v2 §5.5），本模块默认 32 字节。
 */
const crypto = require('crypto');

/** base64url 随机 token，默认 32 字节（256 bit） */
function randomToken(bytes = 32) {
  const n = Number(bytes);
  if (!Number.isInteger(n) || n <= 0) throw new RangeError(`字节数必须为正整数: ${String(bytes)}`);
  return crypto.randomBytes(n).toString('base64url');
}

/** 会话 sid（32 字节随机，落库时只存 sha256） */
function newSid() {
  return randomToken(32);
}

/** hex 随机串 */
function randomHex(bytes = 16) {
  const n = Number(bytes);
  if (!Number.isInteger(n) || n <= 0) throw new RangeError(`字节数必须为正整数: ${String(bytes)}`);
  return crypto.randomBytes(n).toString('hex');
}

module.exports = { randomToken, newSid, randomHex };
