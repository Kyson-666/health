'use strict';
/**
 * 极简 PDF 文本提取（移植自上游 server.js L575-L607 的 extractPdfText）。
 *
 * 尽力而为：FlateDecode 解压 + Tj/TJ 字符串；扫描件 / 特殊编码会失败（返回空串或很短文本）。
 * 只读：只接受 Buffer，不触碰磁盘；用于「文本型 PDF 快路径」（v2 §6.1）。
 */
const zlib = require('zlib');

/** 快路径阈值：有效文本（非空白字符）≥ 200 字才认为提取成功 */
const MIN_TEXT_CHARS = 200;

function extractPdfText(buf) {
  const raw = Buffer.isBuffer(buf) ? buf.toString('latin1') : String(buf || '');
  const out = [];
  const re = /stream\r?\n?/g;
  let m;
  while ((m = re.exec(raw)) && out.length < 20000) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    re.lastIndex = end + 9;
    const chunk = Buffer.from(raw.slice(start, end), 'latin1');
    let data = chunk;
    try { data = zlib.inflateSync(chunk); } catch { /* 未压缩流 */ }
    const s = data.toString('latin1');
    const textRe = /\(((?:\\.|[^\\()])*)\)|<([0-9A-Fa-f\s]+)>/g;
    let t;
    while ((t = textRe.exec(s))) {
      if (t[1] !== undefined) {
        out.push(t[1].replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: '\n', r: '', t: ' ', b: '', f: '', '(': '(', ')': ')', '\\': '\\' }[c] || '')));
      } else if (t[2] && t[2].replace(/\s/g, '').length % 2 === 0) {
        const bytes = Buffer.from(t[2].replace(/\s/g, ''), 'hex');
        if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
          for (let i2 = 0; i2 + 1 < bytes.length; i2 += 2) { const b = bytes[i2]; bytes[i2] = bytes[i2 + 1]; bytes[i2 + 1] = b; }
          out.push(bytes.toString('utf16le'));
        } else {
          out.push(bytes.toString('latin1'));
        }
      }
    }
  }
  return out.join(' ').replace(/[ \t]+/g, ' ').trim();
}

/** 有效文本长度（非空白字符数） */
function countEffective(text) {
  return String(text || '').replace(/\s+/g, '').length;
}

/** 是否达到快路径阈值 */
function hasEnoughText(text) {
  return countEffective(text) >= MIN_TEXT_CHARS;
}

module.exports = { extractPdfText, countEffective, hasEnoughText, MIN_TEXT_CHARS };
