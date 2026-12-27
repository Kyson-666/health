'use strict';
/**
 * SHA-256 计算：Buffer / 文件 / 流。
 * 用于原件完整性校验（files.sha256）与备份校验。
 */
const crypto = require('crypto');
const fs = require('fs');

/** @param {Buffer|string} buf */
function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** @param {string} filePath */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/** @param {NodeJS.ReadableStream} stream */
function sha256Stream(stream) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

module.exports = { sha256Buffer, sha256File, sha256Stream };
