'use strict';
/**
 * src/ai/pdftext.js 两层防线单测（字体程序流二进制被当文本的事故修复）。
 *
 * 事故样本：pdf-lib 生成的"图片包装型"体检报告 PDF——旧版把 FontFile 二进制流里的
 * 括号/十六进制串当文本提取，88 万字符过阈值、快路径误判"转录完成"跳过视觉路径。
 * 防线一：只解析含 BT…ET + 文本操作符的内容流；防线二：looksLikeText 质量门禁。
 *
 * 本文件的 PDF 样本一律为**构造数据**：手工拼最小 PDF 字节流，非真实导出文件；
 * GARBAGE_INCIDENT 为从事故文件提取结果中截取的 2000 字符乱码（字体程序流二进制，
 * 不含任何患者可读信息），固化为夹具用于门禁回归。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const {
  extractPdfText, countEffective, hasEnoughText, looksLikeText, isContentStream,
} = require('../src/ai/pdftext');

/* ------------------------------ 构造夹具 ------------------------------ */

/** 把若干 obj 片段拼成最小 PDF（构造数据） */
function buildPdf(objs) {
  return Buffer.from(`%PDF-1.4\n${objs.join('')}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
}

/** 流对象（构造数据）：body 为 Buffer 或 latin1 字符串，未压缩 */
function streamObj(n, extra, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1');
  return `${n} 0 obj\n<< /Length ${buf.length}${extra} >>\nstream\n${buf.toString('latin1')}endstream\nendobj\n`;
}

/** 正常 BT/ET 内容流：UTF-16BE 中文文本层 + ASCII 括号串 */
function textContent() {
  const line = '检验报告：血常规、肝功能、肾功能、血糖、血脂、甲状腺功能、尿常规；';
  let text = '';
  while (countEffective(text) < 260) text += line;
  const hex = Buffer.from('\ufeff' + text, 'utf16le').swap16().toString('hex').toUpperCase();
  return `BT\n/F1 12 Tf\n72 720 Td\n<${hex}> Tj\n(HELLO-REPORT-2024) Tj\nET\n`;
}

/**
 * 字体程序流载荷（构造数据）：1200+ 字节二进制风格可打印字符，
 * 内嵌带括号/尖括号的诱饵串（旧版会把它当文本提取），但无 BT/ET 块。
 */
const FONT_BAIT = '(ZZQWXFONTPGMARKER998)';
function fontProgramData() {
  let seed = 20260315;
  let bin = '';
  for (let i = 0; i < 1200; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    bin += String.fromCharCode(33 + (seed % 90));
  }
  return `<FEFF0A1B2C3D>${FONT_BAIT}${bin}`;
}

const FONT_OBJ_HEAD = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
  + '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'
  + '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] '
  + '/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n';

/* ------------------------------ 1. 防线一：来源过滤 ------------------------------ */

test('1 内容流(BT/ET) + 字体程序流(无BT/ET) → 只提取正常文本，hasEnoughText=true 且无乱码', () => {
  const fontData = fontProgramData();
  assert.equal(isContentStream(fontData), false, '夹具自检：字体流载荷不得含 BT/ET 文本块');

  const pdf = buildPdf([
    FONT_OBJ_HEAD,
    streamObj(4, '/Filter /FlateDecode', Buffer.from(textContent(), 'latin1')), // 解压后才有 BT/ET
    '5 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /AAAAAA+SimSun '
    + '/FontDescriptor 6 0 R >>\nendobj\n',
    streamObj(6, '/FontFile2 /Length1 1200', fontData),
  ]);

  const text = extractPdfText(pdf);
  assert.ok(text.includes('血常规') && text.includes('肝功能'), '应提取到正常中文文本层');
  assert.ok(text.includes('HELLO-REPORT-2024'), '应提取到 BT/ET 内的 ASCII 括号串');
  assert.ok(!text.includes('ZZQWXFONTPGMARKER998'), '字体程序流内容不得进入提取结果');
  assert.ok(hasEnoughText(text), '干净文本应通过质量门禁');
  assert.ok(looksLikeText(text));
});

test('2 只有字体程序流、无 BT/ET 内容流 → 提取为空 / hasEnoughText=false', () => {
  const pdf = buildPdf([
    FONT_OBJ_HEAD.replace('/Contents 4 0 R ', ''),
    streamObj(6, '/FontFile2 /Length1 1200', fontProgramData()),
  ]);
  const text = extractPdfText(pdf);
  const ok = hasEnoughText(text);
  assert.ok(countEffective(text) < 200 || !looksLikeText(text), '乱码不得过门禁');
  assert.equal(ok, false);
});

test('3 Flate 压缩的 BT/ET 内容流仍可正常解压提取（防线一作用于解压后内容）', () => {
  const raw = Buffer.from(textContent(), 'latin1');
  const pdf = buildPdf([
    FONT_OBJ_HEAD,
    streamObj(4, '/Filter /FlateDecode', zlib.deflateSync(raw)),
  ]);
  const text = extractPdfText(pdf);
  assert.ok(text.includes('甲状腺功能'));
  assert.equal(hasEnoughText(text), true);
});

/* ------------------------------ 2. 防线二：质量门禁 ------------------------------ */

// 构造数据/事故样本衍生：从真实事故文件（pdf-lib 图片包装型 PDF，旧版误提取 88 万
// 字符）的提取结果中截取前 2000 字符，内容为字体程序流二进制（latin1 化），无患者信息。
const GARBAGE_INCIDENT = "i ﻿人 ; á  \u0015 Þ  C \u0000+\u0000(\u0000$\u0000/ \u00007\u0000+ \u0000&\u0000+\u0000(\u0000&\u0000.\u00008\u00003 \u00005\u0000(\u00003\u00002\u00005 \u00007 ¨ x A ﻿女 ­ \u0016 \u0016 o \u0011 \u0012 \u0011 \u0012 \u0013 \u0012 \u0013 \u0017 \u0012 \u0012 \u0013 \u001a \u0014 \u0011 \u0012 \u0015 Ê \u000b á T ¥ í \b ® Õ Í \u0015 ` l Å  ( ( Ç È Ç ﻿门 ­ á T ¥ W  Ã \u0015 Þ } é ¥ í \b x \u001e ﻿门 ­ Ý Ç ( \u0001 ð ¥ \u0011 \u0018 \u0016 \u0016 \u000e \u0019 \u0017 \u0016 \u0012 \u0011 \u0011 \u0019 \u0019 Þ y ﻿日 K P ¥ \u0013 \u0011 \u0013 \u0017 \u000e \u0012 \u0012 \u000e \u0013 \u001a ﻿目 E Ö \u0000& \u00002 \u00001 \u00007 \u0000( \u00001 \u00007 \u00006 \u0000\u0013 \u0000\u0014 \u0015 Þ  C ﻿首 H ﻿页 ! \u0000& \u0000R \u0000Y \u0000H \u0000U \u0000\u0003 \u00003 \u0000D \u0000J \u0000H \u0000\u0003 \u00002 \u0000I \u0000\u0003 \u00000 \u0000H \u0000G \u0000L \u0000F \u0000D \u0000O \u0000\u0003 \u0000( \u0000[ \u0000D \u0000P \u0000L \u0000Q \u0000D \u0000W \u0000L \u0000R \u0000Q \u0000\u0003 \u00005 \u0000H \u0000S \u0000R \u0000U \u0000W \u0000\u0014 \u0000\u0013 \u0000\u0015 6 ¼ z \u000f ? á  * Á \u0000$ \u0000E \u0000Q \u0000R \u0000U \u0000P \u0000D \u0000O \u0000\u0003 \u0000) \u0000L \u0000Q \u0000G \u0000L \u0000Q \u0000J \u0000V \u0000\u0003 \u0000D \u0000Q \u0000G \u0000\u0003 \u0000+ \u0000H \u0000D \u0000O \u0000W \u0000K \u0000\u0003 \u00005 \u0000H \u0000F \u0000R \u0000P \u0000P \u0000H \u0000Q \u0000G \u0000D \u0000W \u0000L \u0000R \u0000Q \u0000V \u0000\u0015 \u0000\u0013 \u0000\u0016 \u0015 \u0005 Þ y  C \u0000+ \u0000H \u0000D \u0000O \u0000W \u0000K \u0000F \u0000D \u0000U \u0000H \u0000\u0003 \u0000& \u0000K \u0000H \u0000F \u0000N \u0000X \u0000S \u0000\u0003 \u00005 \u0000H \u0000S \u0000R \u0000U \u0000W \u0000\u0018 \u0000\u0013 \u0000\u0017 Þ à £ Û  C \u0000/ \u0000D \u0000E \u0000R \u0000U \u0000D \u0000W \u0000R \u0000U \u0000\\ \u0000\u0003 \u00007 \u0000H \u0000V \u0000W \u0000\u0003 \u00005 \u0000H \u0000S \u0000R \u0000U \u0000W \u0000\u001b \u0000\u0013 \u0000\u0018 \\ Ò Þ y  C Ê \u00008 \u0000O \u0000W \u0000U \u0000D \u0000V \u0000R \u0000X \u0000Q \u0000G \u0000\u0003 \u0000( \u0000[ \u0000D \u0000P \u0000L \u0000Q \u0000D \u0000W \u0000L \u0000R \u0000Q \u0000\u0003 \u00005 \u0000H \u0000S \u0000R \u0000U \u0000W \u0000\u0014 \u0000\u0016 \u0000\u0013 \u0000\u0019 \n ¦ Ý Õ  C Ê \u0000' \u0000L \u0000D \u0000J \u0000Q \u0000R \u0000V \u0000W \u0000L \u0000F \u0000\u0003 \u0000, \u0000P \u0000D \u0000J \u0000L \u0000Q \u0000J \u0000\u0003 \u00005 \u0000H \u0000S \u0000R \u0000U \u0000W \u0000\u0014 \u0000\u001b \u0000\u0013 \u0000\u001a ﻿心  ( µ Þ y  C Ê \u0000( \u0000& \u0000* \u0000\u0003 \u00005 \u0000H \u0000S \u0000R \u0000U \u0000W \u0000\u0015 \u0000\u0013 \u0000\u0013 \u0000\u001b ¡  \u001f Þ y  C \u0000) \u0000X \u0000Q \u0000F \u0000W \u0000L \u0000R \u0000Q \u0000D \u0000O \u0000\u0003 \u0000' \u0000L \u0000D \u0000J \u0000Q \u0000R \u0000V \u0000W \u0000L \u0000F \u0000\u0003 \u00005 \u0000H \u0000S \u0000R \u0000U \u0000W \u0000\u0015 \u0000\u0014 \u0015 Þ  C ﻿首 H ﻿页 ! \u0000&\u0000R\u0000Y\u0000H\u0000U\u0000\u0003\u00003\u0000D\u0000J\u0000H\u0000\u0003\u00002\u0000I\u0000\u0003\u00000\u0000H\u0000G\u0000L\u0000F\u0000D\u0000O\u0000\u0003\u0000(\u0000[\u0000D\u0000P\u0000L\u0000Q\u0000D\u0000W\u0000L\u0000R\u0000Q\u0000\u0003\u00005\u0000H\u0000S\u0000R\u0000U\u0000W G p k ﻿示 \u0001 \u0000: \u0000D\u0000U\u0000P\u0000\u0003\u00005\u0000H\u0000P\u0000L\u0000Q\u0000G\u0000H\u0000U ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 \u0001 È ¢ > ﻿心  Ð 6 \u0001 Ï ô x \u001e   å x \u001e ¡ Ä û    Û  & à ª  h 8 á  \u0015 Þ { ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 h  C ~ \u0001 h 8 á  \u0015 Þ  Õ Ê Ã Ö  H # á  < y u   = ¼ \u0011 u v E Ý Õ { \u0001  ﻿目 E \u0011 ¡ _ ` l Õ Ê ý ( z i \u0015 ﻿生 ã R 6 z z  \u0001 î k   á  û ¡ ª l t  \n þ  h  C ì î ( f Ä ? z Í H \u0005  h 8 Ï Ç  Þ y % ﻿目 E  ﻿无 ? * k \u001f e Ï ô % ﻿目 E î  < y  ﻿人 ; \u0015 k n z \u000f Ã ? ½ ﻿身 L Å   f Ä ? z Í { ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 Ñ \u0001 b  è \u0015 Þ  C ã  \u000b ﻿一 . Ç ª l a m Ê \u000f \u0001  \u0015 Þ  C { ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 ﻿  \u0001 h 8 \u0015 Þ Þ   6 ¼ ! ¯  * Á \u0001 ' K \u0015 Þ  C * Á  ` \u0011 & ´ Ì ¡ C Z ﻿一 . ¸ ª \u0015 J \u001f Þ y  Ý Ä z Ç P  Ò ú y  ¿ ì v E ¡ ﻿生 ( ü ù ";

test('4 looksLikeText：正常中文/英文样本 true，事故乱码与辅音乱码 false，空串 false', () => {
  const cn = '体检报告结论：血常规、肝功能、肾功能均在正常范围内；建议清淡饮食，'
    + '两周后复查空腹血糖与糖化血红蛋白。总胆固醇 5.1 mmol/L，偏高，注意控制体重。';
  assert.equal(looksLikeText(cn), true, '正常中文化验单应判为文本');
  assert.equal(looksLikeText(cn.repeat(6)), true);

  const en = 'Complete Blood Count: Hemoglobin 135 g/L, White Blood Cells 6.2 x10^9/L, '
    + 'Platelets 245 x10^9/L. Liver and kidney functions are within normal limits. '
    + 'Recommend a repeat fasting glucose test in two weeks.';
  assert.equal(looksLikeText(en), true, '纯英文段落应判为文本');
  assert.equal(looksLikeText(en.repeat(5)), true);

  assert.equal(countEffective(GARBAGE_INCIDENT) >= 200, true, '事故乱码长度足够（旧版因此误判）');
  assert.equal(looksLikeText(GARBAGE_INCIDENT), false, '事故乱码应被质量门禁拦截');
  assert.equal(hasEnoughText(GARBAGE_INCIDENT), false, '事故乱码不得走快路径');

  // 构造数据：ASCII 占比 100% 但呈连续大写辅音串形态的二进制噪声（纯长度/占比挡不住）
  const noise = 'BCDFGHJKLMNPQRSTVX KLMNPQRSTVWXZBCDFGH JKLMNPQRSTVWXZBCDFGHJKLM '
    + 'ZXCVBNMLKJHGFDSAQWERT PLSKDJFIQRVZXTMBWNP QKWTPLSHRMNVBCDXFGZJ';
  assert.equal(looksLikeText(noise), false, '≥3 段连续 8+ 无元音大写辅音串应判为噪声');

  assert.equal(looksLikeText(''), false, '空文本无字可判');
  assert.equal(looksLikeText('   \n\t '), false);
});

test('5 hasEnoughText = 长度阈值 ∧ 质量门禁（收紧后事故样本回落视觉路径）', () => {
  assert.equal(hasEnoughText('短'), false, '长度不足');
  assert.equal(hasEnoughText('报告'.repeat(200)), true, '长度与质量均达标');
  assert.equal(hasEnoughText(GARBAGE_INCIDENT.repeat(10)), false, '够长但不够像文本');
});
