'use strict';
/**
 * 极简 PDF 文本提取（移植自上游 server.js L575-L607 的 extractPdfText）。
 *
 * 两层防线（背景事故：pdf-lib 生成的"图片包装型"体检报告 PDF，76 个 /Image 对象、
 * 0 个 /ToUnicode、正文全是页图——旧版把字体程序流(FontFile)与对象流的二进制内容
 * 当成文本提取，4MB 文件提出 88.5 万字符、"有效字符" 84.9 万 ≥ 阈值 200，
 * 快路径把乱码当转录完成写入 transcript（source='pdftext'），跳过页图视觉路径，
 * 抽取段模型收到乱码拒绝 → 整单识别失败。且乱码里 ASCII 可打印占约 27-35%，
 * 光靠长度阈值挡不住）：
 *
 * 第一层（来源过滤）：只对「页面内容流」提取括号串/十六进制串——解压后必须含
 *   BT…ET 文本对象块且含 Tj/TJ/Td/TD/T* 之一（真实 PDF 的文本绘制必然在 BT…ET 内）。
 *   字体流 / 图像流 / 对象流没有这些文本操作符，天然被跳过。
 * 第二层（质量门禁 looksLikeText）：即便混进了带 BT/ET 噪声的流，非空白字符中
 *   CJK + ASCII 可打印 + 常用全角标点占比须 ≥0.90，且连续 8+ 个"无元音"大写
 *   辅音串出现 <3 次（防纯英文形态的二进制乱码）才算像文本。
 *   实测：事故样本占比 ≈0.27-0.35，正常中文体检文本 ≈0.99，纯英文段落 ≈1.00。
 *
 * 尽力而为：FlateDecode 解压 + Tj/TJ 字符串；扫描件 / 特殊编码会失败
 * （返回空串或很短文本，hasEnoughText=false，由调用方回落页图视觉路径）。
 * 只读：只接受 Buffer，不触碰磁盘；用于「文本型 PDF 快路径」（v2 §6.1）。
 */
const zlib = require('zlib');

/** 快路径阈值：有效文本（非空白字符）≥ 200 字才认为提取成功 */
const MIN_TEXT_CHARS = 200;

/** 质量门禁：非空白字符中「可读字符」（CJK / ASCII 可打印 / 常用全角标点）占比下限 */
const MIN_READABLE_RATIO = 0.90;

/** 质量门禁：连续 8+ 个无元音大写辅音串出现达到该次数 → 判为二进制乱码 */
const MAX_CONSONANT_RUNS = 3;

/**
 * 第一层：是否为「页面内容流」。文本绘制指令必然位于 BT…ET 块内并伴随
 * Tj/TJ/Td/TD/T* 操作符；字体程序流、图像流、对象流不具备此特征。
 * @param {string} s 流解压后（或原始）的 latin1 字符串
 */
function isContentStream(s) {
  if (!/\bBT\b/.test(s) || !/\bET\b/.test(s)) return false;
  return /\bTj\b|\bTJ\b|\bTd\b|\bTD\b|T\*/.test(s);
}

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
    // 防线一：非内容流（字体程序 / 图像 / 对象流等）的二进制不参与文本提取
    if (!isContentStream(s)) continue;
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

/**
 * 防线二：质量门禁。统计非空白字符中「CJK（0x4E00-0x9FFF）+ ASCII 可打印
 * （0x20-0x7E）+ 常用全角标点（0x3000-0x303F、0xFF00-0xFFEF）」的占比，
 * ≥ MIN_READABLE_RATIO 才算像文本；再叠加"连续 8+ 无元音大写辅音串 ≥3 次
 * 判为二进制噪声"，拦截占比虽高但形态怪异的纯英文乱码（如 latin1 化的
 * 字体程序数据）。空文本无字可判，返回 false。
 */
function looksLikeText(text) {
  const s = String(text || '');
  let nonWs = 0;
  let readable = 0;
  for (const ch of s) {
    if (/\s/.test(ch)) continue;
    nonWs++;
    const c = ch.codePointAt(0);
    if ((c >= 0x4E00 && c <= 0x9FFF)
      || (c >= 0x20 && c <= 0x7E)
      || (c >= 0x3000 && c <= 0x303F)
      || (c >= 0xFF00 && c <= 0xFFEF)) readable++;
  }
  if (nonWs === 0) return false;
  if (readable / nonWs < MIN_READABLE_RATIO) return false;
  const runs = s.match(/[BCDFGHJKLMNPQRSTVWXZ]{8,}/g);
  if (runs && runs.length >= MAX_CONSONANT_RUNS) return false;
  return true;
}

/** 是否达到快路径阈值：长度够 且 质量像文本（否则回落页图视觉路径） */
function hasEnoughText(text) {
  return countEffective(text) >= MIN_TEXT_CHARS && looksLikeText(text);
}

module.exports = { extractPdfText, countEffective, hasEnoughText, looksLikeText, isContentStream, MIN_TEXT_CHARS };
