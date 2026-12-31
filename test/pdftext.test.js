'use strict';
/**
 * src/ai/pdftext.js 两层防线单测（字体程序流二进制被当文本的事故修复）。
 *
 * 事故样本：pdf-lib 生成的"图片包装型"体检报告 PDF——旧版把 FontFile 二进制流里的
 * 括号/十六进制串当文本提取，88 万字符过阈值、快路径误判"转录完成"跳过视觉路径。
 * 防线一：只解析含 BT…ET + 文本操作符的内容流；防线二：looksLikeText 质量门禁。
 *
 * 用例 6-12 为 CID / ToUnicode 能力补齐（Type0 / Identity-H 子集字体）：旧实现把
 * 2 字节 CID 按 latin1 输出乱码 → 被防线二拦截回落视觉路径（安全但浪费）。
 * 用例 12c / 13 / 14 为**逐字形 Tj 的拼接策略**（CID 字体一个汉字一个 Tj，旧版
 * 无条件 join(' ') 会得到「市 第 一 人 民 医 院」拆碎医院名/指标名）：相邻片段首尾
 * 码点都是 CJK / 全角时不插空格，拉丁 / 数字 / 符号边界保留原空格语义。
 * 夹具一律为**构造数据**：手工拼最小 PDF 字节流（含 ToUnicode CMap 的 bfchar /
 * beginbfrange 两种目标形态、codespacerange、DescendantFonts、FontFile2 诱饵），
 * 非真实导出文件；损坏 / 缺失 ToUnicode 的降级样本同样为构造数据。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('zlib');
const {
  extractPdfText, countEffective, hasEnoughText, looksLikeText, isContentStream,
  parseToUnicode, buildCidContext, ensureCMap, decodeCid, MIN_CID_MAPPED_RATIO,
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

/* ==================== CID / ToUnicode 夹具（全部为构造数据） ==================== */

const CID_LINE_TEXT = '检验报告：血常规、肝功能、肾功能、血糖、血脂、甲状腺功能、尿常规；建议清淡饮食，两周后复查空腹血糖与糖化血红蛋白。';
/** 重复到有效字符 > 200 阈值（构造数据，无任何真实患者信息） */
const CID_SENTENCE = CID_LINE_TEXT.repeat(5);
/** 只登记在 ToUnicode 表里、正文由**单字节简单字体**绘制的哨兵词：用于验证 CID 还原按字体归属，不会误伤非 CID 字体 */
const CID_SENTINEL = '哨兵误还原';
/** bfrange 夹具目标值（构造数据）：<F000>-<F009> → A..J，<F100>-<F102> → 一二三 */
const BFRANGE_HEX = 'F000F001F002F003F004F005F006F007F008F009F100F101F102';
const BFRANGE_EXPECT = 'ABCDEFGHIJ一二三';

const utf16beHex = (ch) => Buffer.from(ch, 'utf16le').swap16().toString('hex').toUpperCase();
const hex4 = (n) => n.toString(16).toUpperCase().padStart(4, '0');

/** 生成 ToUnicode CMap 正文与 CID 分配表（构造数据：bfchar + bfrange 两种目标形态） */
function makeCmapBody() {
  const chars = [...new Set(Array.from(CID_SENTENCE + CID_SENTINEL))];
  const codeOf = new Map();
  chars.forEach((ch, i) => codeOf.set(ch, 0x0001 + i));
  let body = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n'
    + '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n'
    + '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n'
    + '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n'
    + `${chars.length} beginbfchar\n`;
  for (const ch of chars) body += `<${hex4(codeOf.get(ch))}> <${utf16beHex(ch)}>\n`;
  body += 'endbfchar\n'
    + '2 beginbfrange\n<F000> <F009> <0041>\n<F100> <F102> [<4E00> <4E8C> <4E09>]\nendbfrange\n'
    + 'endcmap\nend';
  return { codeOf, body };
}

/** 模块级唯一夹具实例：buildCidPdf 与各用例共用同一份 CID 分配表 */
const CID_FIXTURE = makeCmapBody();

/**
 * 构造带 CID（Type0 / Identity-H）字体的最小 PDF（构造数据）。
 * @param {{toUnicode?: 'ok'|'absent'|'broken'|'missing'|'undeflate', simpleFont?: boolean, compress?: boolean}} opts
 *   toUnicode: ok=正常 CMap；absent=字体不带 /ToUnicode；broken=流内容非 CMap；
 *              missing=指向不存在的对象号；undeflate=声明 FlateDecode 但字节解压失败
 *   simpleFont: true → 资源里追加单字节 Type1 字体 /F2，并用它画哨兵 CID 串
 */
function buildCidPdf(opts = {}) {
  const mode = opts.toUnicode || 'ok';
  const compress = opts.compress !== false;
  const { codeOf, body } = CID_FIXTURE;
  const cidHex = (txt) => Array.from(txt).map((ch) => hex4(codeOf.get(ch))).join('');

  let content = `BT\n/F1 12 Tf\n72 720 Td\n<${cidHex(CID_SENTENCE)}> Tj\n(ASCII-LITERAL-01) Tj\n0 -20 Td\n<${BFRANGE_HEX}> Tj\nET\n`;
  if (opts.simpleFont) {
    content += `BT\n/F2 12 Tf\n72 660 Td\n<${cidHex(CID_SENTINEL)}> Tj\n(SIMPLE-FONT-MARK) Tj\nET\n`;
  }
  const contentBuf = compress ? zlib.deflateSync(Buffer.from(content, 'latin1')) : Buffer.from(content, 'latin1');

  const fontDict = '5 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEE+SimSun /Encoding /Identity-H '
    + '/DescendantFonts [6 0 R]'
    + (mode === 'absent' ? '' : ` /ToUnicode ${mode === 'missing' ? '99' : '7'} 0 R`)
    + ' >>\nendobj\n';
  const descendant = '6 0 obj\n<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEE+SimSun '
    + '/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 5 >> /FontDescriptor 8 0 R '
    + '/DW 1000 /CIDToGIDMap /Identity >>\nendobj\n';

  let cmapObj = '';
  if (mode === 'broken') {
    cmapObj = streamObj(7, '/Filter /FlateDecode', zlib.deflateSync(Buffer.from('这不是 CMap，没有任何 bfchar/range 标记', 'utf8')));
  } else if (mode === 'undeflate') {
    cmapObj = streamObj(7, '/Filter /FlateDecode', Buffer.from('这不是 zlib 数据流', 'latin1'));
  } else if (mode !== 'absent' && mode !== 'missing') {
    cmapObj = streamObj(7, '/Filter /FlateDecode', zlib.deflateSync(Buffer.from(body, 'latin1')));
  }

  const descriptor = '8 0 obj\n<< /Type /FontDescriptor /FontName /ABCDEE+SimSun /Flags 4 '
    + '/FontBBox [-10 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /FontFile2 9 0 R >>\nendobj\n';
  const fontProgram = streamObj(9, '/Length1 1200', fontProgramData());
  const simpleFont = opts.simpleFont
    ? '11 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n' : '';
  const resFont = opts.simpleFont ? '/F1 5 0 R /F2 11 0 R' : '/F1 5 0 R';

  return buildPdf([
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R `
    + `/Resources << /Font << ${resFont} >> >> >>\nendobj\n`,
    streamObj(4, compress ? '/Filter /FlateDecode' : '', contentBuf),
    fontDict,
    descendant,
    cmapObj,
    descriptor,
    fontProgram,
    simpleFont,
  ]);
}

/* ============================ CID / ToUnicode 用例 ============================ */

test('6 CID 字体（Type0/Identity-H + ToUnicode）→ <hex> CID 还原为正确中文', () => {
  const pdf = buildCidPdf();
  const text = extractPdfText(pdf);

  assert.ok(text.includes('血常规') && text.includes('糖化血红蛋白'), '应还原出 ToUnicode 对应中文');
  assert.ok(text.includes(CID_LINE_TEXT), '整句中文应连续还原（不再输出 latin1 乱码）');
  assert.ok(text.includes(BFRANGE_EXPECT), 'bfrange 递进（A..J）与数组（一二三）两种形态都应还原');
  assert.ok(text.includes('ASCII-LITERAL-01'), '同内容流内的括号串不受影响');
  assert.ok(!text.includes('\u0000'), 'CID 串必须经 ToUnicode 还原，不得再输出 latin1 的 NUL 乱码');
  assert.ok(!text.includes('ZZQWXFONTPGMARKER998'), '防线一仍生效：FontFile2 字体程序流内容不得进入结果');
  assert.equal(looksLikeText(text), true, '还原后的中文必须过质量门禁');
  assert.equal(hasEnoughText(text), true, `有效字符 ${countEffective(text)} ≥ 200 且质量达标 → 走文本快路径`);
});

test('7 CID 上下文：识别 /Encoding 与 /DescendantFonts，ToUnicode 表惰性解析并缓存复用', () => {
  const raw = buildCidPdf().toString('latin1');
  const ctx = buildCidContext(raw);
  assert.ok(ctx, '含 /ToUnicode 的文档应建立 CID 上下文');
  const f1 = ctx.fontByName.get('F1');
  assert.ok(f1, '资源名 /F1 应绑定到 Type0 字体');
  assert.equal(f1.encoding, 'Identity-H', '应识别 Identity-H 编码');
  assert.equal(f1.descendant, 6, '应识别 /DescendantFonts 6 0 R');
  assert.equal(f1.obj, 5);

  const m1 = ensureCMap(ctx, f1);
  assert.ok(m1 instanceof Map && m1.size > 0, 'CMap 应解析出映射条目');
  assert.equal(m1.get(CID_FIXTURE.codeOf.get('血')), '血', 'CID → Unicode 映射应正确');
  assert.equal(m1.get(CID_FIXTURE.codeOf.get('哨')), '哨', '哨兵字符也在表内（供用例 10 验证字体归属）');
  assert.equal(m1.cidWidth, 2, 'codespacerange <0000> <FFFF> → 2 字节码元');
  const m2 = ensureCMap(ctx, ctx.fontById.get(5));
  assert.equal(m2, m1, '同一字体重复取表必须命中缓存（同一 Map 实例，不按 stream 重复解析）');
  assert.equal(ctx.mapCache.size, 1, 'ToUnicode 对象只解析一次');

  // 无 /ToUnicode 的文档：零开销早退，完全走原逻辑
  assert.equal(buildCidContext(buildPdf([FONT_OBJ_HEAD, streamObj(6, '/FontFile2 /Length1 1200', fontProgramData())])), null);

  // 大样本重复提取耗时上界（防 CID 解析把快路径拖慢；机器无关的宽松阈值）
  const big = buildCidPdf();
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) extractPdfText(big);
  assert.ok(Date.now() - t0 < 3000, '5 次提取应远小于 3s（CID 解析不得显著拖慢）');
});

test('7.5 parseToUnicode：bfchar / bfrange / 多字节目标 / 码元宽度 / 非 CMap 降级', () => {
  const { codeOf, body } = CID_FIXTURE;
  const map = parseToUnicode(body);
  assert.ok(map instanceof Map && map.size >= CID_FIXTURE.codeOf.size, '应解析出全部 bfchar 条目');
  assert.ok(map.has(CID_FIXTURE.codeOf.get('检')) && map.get(CID_FIXTURE.codeOf.get('检')) === '检');
  assert.equal(map.get(codeOf.get('尿')), '尿');
  assert.equal(map.get(0xF000), 'A', 'bfrange 数值递进：首码');
  assert.equal(map.get(0xF009), 'J', 'bfrange 数值递进：末码');
  assert.equal(map.get(0xF100), '一', 'bfrange 数组形态第一项');
  assert.equal(map.get(0xF102), '三', 'bfrange 数组形态第三项');
  assert.equal(map.cidWidth, 2);

  // 多字节目标（一个码元映射到两个 Unicode 字符，构造数据）
  const multi = parseToUnicode('1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n1 beginbfchar\n<0040> <5E78 0041>\nendbfchar\n');
  assert.equal(multi.get(0x40), '幸A', 'bfchar 目标可为多个 UTF-16 码元');

  // 1 字节 codespace（构造数据）→ 宽度取 1
  const narrow = parseToUnicode('1 begincodespacerange\n<00> <FF>\nendcodespacerange\n1 beginbfchar\n<41> <4E07>\nendbfchar\n');
  assert.equal(narrow.cidWidth, 1);

  // 缺 codespace → 按 2 字节处理（Identity-H 常见形态），不猜 1 字节
  const noSpace = parseToUnicode('1 beginbfchar\n<0041> <4E07>\nendbfchar\n');
  assert.equal(noSpace.cidWidth, 2);
  assert.equal(noSpace.get(0x41), '万');

  // 非 CMap / 空 / 损坏 → null（调用方据此回落）
  assert.equal(parseToUnicode(''), null);
  assert.equal(parseToUnicode('BT /F1 12 Tf (hello) Tj ET'), null);
  assert.equal(parseToUnicode('beginbfchar\n<ZZZZ> <4E07>\nendbfchar'), null, '非法 hex 不得抛异常');
  assert.equal(parseToUnicode('beginbfchar\n<0041>\nendbfchar'), null, '缺少目标值 → 无有效条目');
  assert.equal(parseToUnicode('beginbfrange\n<F100> <F000> [<4E00>]\nendbfrange'), null, 'hi < lo 的畸形区间应忽略');

  // 还原成功率门槛：未知 CID / 半数未知 → null（回落 latin1），绝不把噪声当有效文本
  assert.equal(decodeCid(map, Buffer.from(hex4(codeOf.get('血')) + hex4(codeOf.get('糖')), 'hex')), '血糖');
  assert.equal(decodeCid(map, Buffer.from('ABCD', 'hex')), null, '全未登记的 CID → 还原失败');
  assert.equal(decodeCid(map, Buffer.from('ABCD', 'hex')), null);
  const halfBad = [...Array.from(CID_SENTENCE).slice(0, 10).map((ch) => hex4(codeOf.get(ch))), 'DEAD', 'BEEF'].join('');
  assert.equal(MIN_CID_MAPPED_RATIO, 0.90, 'CID 成功率门槛锁定 0.90');
  assert.equal(decodeCid(map, Buffer.from(halfBad, 'hex')), null, '命中占比不足 0.90 → 判还原失败');
});

test('8 ToUnicode 缺失（字体不带 /ToUnicode）→ 回落原 latin1 行为，乱码被防线二拦截', () => {
  const pdf = buildCidPdf({ toUnicode: 'absent' });
  let text;
  assert.doesNotThrow(() => { text = extractPdfText(pdf); });
  assert.ok(!text.includes('血常规'), '无 ToUnicode 表时不得凭空还原出中文');
  assert.ok(text.includes('ASCII-LITERAL-01'), '括号串提取行为不变');
  assert.equal(looksLikeText(text), false, 'CID 的 latin1 输出应被质量门禁拦截');
  assert.equal(hasEnoughText(text), false, '必须回落页图视觉路径');
});

test('9 ToUnicode 损坏 / 指向缺失对象 / 解压失败 → 不抛异常且不把乱码判为有效文本', () => {
  for (const mode of ['broken', 'missing', 'undeflate']) {
    const pdf = buildCidPdf({ toUnicode: mode });
    let text;
    assert.doesNotThrow(() => { text = extractPdfText(pdf); }, `mode=${mode} 不得抛异常`);
    assert.ok(!text.includes('血常规'), `mode=${mode}：还原失败必须回落，不得出现"猜出来的"中文`);
    assert.equal(looksLikeText(text), false, `mode=${mode}：回落输出仍是乱码，应被防线二拦截`);
    assert.equal(hasEnoughText(text), false, `mode=${mode}：必须回落视觉路径`);
    assert.ok(!text.includes('ZZQWXFONTPGMARKER998'), `mode=${mode}：字体程序流仍被防线一拦截`);
  }
});

test('10 混合字体：ToUnicode 只作用于 CID 字体，单字节简单字体的 hex 串不被误还原', () => {
  const pdf = buildCidPdf({ simpleFont: true });
  const text = extractPdfText(pdf);
  assert.ok(text.includes('血常规'), '/F1（Type0 + ToUnicode）应正常还原中文');
  assert.ok(text.includes(BFRANGE_EXPECT));
  assert.ok(!text.includes(CID_SENTINEL), '哨兵 CID 由 /F2（Type1 单字节字体）绘制，必须按原行为处理，不得借 /F1 的表还原');
  assert.ok(text.includes('SIMPLE-FONT-MARK'), '/F2 的括号串仍正常提取');
  assert.equal(looksLikeText(text), true, '整体仍应是有效文本（CID 还原成功）');
});

test('11 两层防线未被削弱：字体流仍被 isContentStream 拦截，门禁参数未放宽', () => {
  // 防线一：ToUnicode CMap 正文与字体程序流都不含 BT/ET 文本块 → 天然不参与提取
  assert.equal(isContentStream(CID_FIXTURE.body), false, 'ToUnicode CMap 正文本身不是内容流');
  assert.equal(isContentStream(fontProgramData()), false, '字体程序流载荷仍不含 BT/ET 文本块');

  // 防线二：带 /ToUnicode 的文档里，查不到表的 CID 噪声仍走 latin1 → 被质量门禁拦截
  // 构造数据：300 个 0x80-0xFF 字节（均不在 CMap 表内），无任何患者信息
  const noise = Buffer.from(Array.from({ length: 300 }, (_, i) => 0x80 + ((i * 37) % 128)));
  const pdf = buildPdf([
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    streamObj(4, '', `BT\n/F1 12 Tf\n<${noise.toString('hex').toUpperCase()}> Tj\nET\n`),
    '5 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEE+SimSun /Encoding /Identity-H /ToUnicode 7 0 R >>\nendobj\n',
    streamObj(7, '', CID_FIXTURE.body),
  ]);
  let text;
  assert.doesNotThrow(() => { text = extractPdfText(pdf); });
  assert.equal(countEffective(text) >= 200, true, '噪声长度足够（旧版正是因此误判）');
  assert.equal(looksLikeText(text), false, 'CID 表查不到 → 回落 latin1 → 必须被防线二拦截');
  assert.equal(hasEnoughText(text), false, '不得因引入 ToUnicode 而把乱码放行');
  assert.equal(looksLikeText(GARBAGE_INCIDENT), false, '事故乱码夹具本身仍被判 false');
  assert.equal(hasEnoughText(GARBAGE_INCIDENT), false);
});

test('12 真实样本回归（存在则校验，缺失则跳过）', async (t) => {
  // 真实文件（非构造数据，含模拟患者信息，仅用于回归；缺失即跳过）
  const ROOT = path.join(__dirname, '..');
  const IMG_WRAP = [
    'C:/Users/19625/Desktop/体检报告.pdf',
    path.join(ROOT, '.verify-tmp', 'real-report', 'real-report-imgwrap.pdf'),
  ];
  const CID_LAYER = path.join(ROOT, '.verify-tmp', 'real-report', 'real-report.pdf');
  const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
  const img = IMG_WRAP.find(exists);

  await t.test('12a 图片包装型体检报告 → hasEnoughText 必须 false（仍走视觉路径）',
    { skip: img ? false : '真实图片包装样本不存在：已确认 C:/Users/19625/Desktop 下无 体检报告.pdf' }, () => {
      const buf = fs.readFileSync(img);
      const text = extractPdfText(buf);
      assert.equal(hasEnoughText(text), false, `${img}：图片包装型样本必须回落视觉路径（不得误判为有效文本）`);
      t.diagnostic(`样本=${img} 大小=${buf.length}B 有效字符=${countEffective(text)} looksLikeText=${looksLikeText(text)}`);
    });

  await t.test('12b 真实 CID 子集字体报告 → ToUnicode 还原成功且过门禁',
    { skip: exists(CID_LAYER) ? false : '真实 CID 文字层样本不存在' }, () => {
      const buf = fs.readFileSync(CID_LAYER);
      const t0 = Date.now();
      const text = extractPdfText(buf);
      const ms = Date.now() - t0;
      assert.ok(/\/ToUnicode/.test(buf.toString('latin1')), '夹具自检：该样本应带 /ToUnicode');
      assert.ok(text.includes('检验报告单') && text.includes('白细胞'), '真实 CID 子集字体报告应还原出可读中文');
      assert.equal(looksLikeText(text), true);
      assert.equal(hasEnoughText(text), true, '文字层完整的真实报告应可走文本快路径');
      t.diagnostic(`样本=${CID_LAYER} 大小=${buf.length}B 有效字符=${countEffective(text)} 提取耗时=${ms}ms`);
    });

  await t.test('12c 真实样本逐字形空格修复回归：CJK 连续无空格 ∧ 拉丁数值空格保留',
    { skip: exists(CID_LAYER) ? false : '真实 CID 文字层样本不存在' }, () => {
      const text = extractPdfText(fs.readFileSync(CID_LAYER));
      // 修复前：「市 第 一 人 民 医 院 健 康 管 理 中 心」（逐字形 Tj 被 join(' ') 拆碎）
      assert.ok(text.includes('市第一人民医院'), `医院名应连续无空格，实际前 80 字=${JSON.stringify(text.slice(0, 80))}`);
      assert.ok(text.includes('健康管理中心'), '科室名应连续无空格');
      assert.ok(text.includes('空腹血糖'), '指标名应连续无空格');
      assert.ok(!text.includes('市 第 一'), '不得再出现字形间空格');
      // 同时：该有空格的地方一律照旧（不得把拉丁/数值粘起来）
      assert.ok(text.includes('白细胞计数 WBC 9.8'), 'CJK↔拉丁、拉丁↔数值之间的空格必须保留');
      assert.ok(text.includes('9.8 ×10^9/L'), '数值与单位不得粘连');
      assert.ok(text.includes('3.5-9.5'), '参考区间数值串不得被拆开');
      assert.equal(hasEnoughText(text), true, '拼接改动不得影响快路径判定');
      t.diagnostic(`12c 样本有效字符=${countEffective(text)} 前 60 字=${JSON.stringify(text.slice(0, 60))}`);
    });
});

/* ==================== 逐字形 Tj 拼接策略（CID 字间空格技术债） ==================== */

test('13 逐字形 Tj（CID 常见）→ 相邻 CJK/全角标点不插空格，拉丁/数字/符号边界保留空格', () => {
  // 构造数据：医院名 / 指标名**逐字形**输出（一个汉字一个 <hex4> Tj），
  // 拉丁缩写、数值、单位各自整串一次输出——真实 CID 子集字体报告的常见形态。
  const CN = '市第一人民医院健康管理中心：白细胞计数空腹血糖';
  const chars = Array.from(new Set(Array.from(CN)));
  const codeOf = new Map(chars.map((ch, i) => [ch, 0x0001 + i]));
  const cmapBody = '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n'
    + `${chars.length} beginbfchar\n`
    + [...codeOf.entries()].map(([ch, code]) => `<${hex4(code)}> <${utf16beHex(ch)}>\n`).join('')
    + 'endbfchar\nendcmap\nend';
  const glyphTj = (txt) => Array.from(txt).map((ch) => `<${hex4(codeOf.get(ch))}> Tj`).join('\n');
  const content = 'BT\n/F1 12 Tf\n72 720 Td\n'
    + glyphTj('市第一人民医院健康管理中心')
    + `<${hex4(codeOf.get('：'))}> Tj\n(WBC 9.8 ×10^9/L) Tj\n0 -20 Td\n`
    + glyphTj('白细胞计数') + '(WBC) Tj\n(9.8) Tj\n0 -20 Td\n'
    + glyphTj('空腹血糖') + '(3.5-9.5 mmol/L) Tj\nET\n';

  const pdf = buildPdf([
    FONT_OBJ_HEAD,
    streamObj(4, '/Filter /FlateDecode', zlib.deflateSync(Buffer.from(content, 'latin1'))),
    '5 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEE+SimSun /Encoding /Identity-H '
    + '/DescendantFonts [6 0 R] /ToUnicode 7 0 R >>\nendobj\n',
    '6 0 obj\n<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEE+SimSun '
    + '/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 5 >> /DW 1000 >>\nendobj\n',
    streamObj(7, '', cmapBody),
  ]);

  const text = extractPdfText(pdf);
  // ① 相邻片段都是 CJK / 全角标点 → 不插空格
  assert.ok(text.includes('市第一人民医院健康管理中心'), `逐字形 CJK 必须连续：${JSON.stringify(text)}`);
  assert.ok(text.includes('健康管理中心：'), '全角标点（：）与汉字之间也不插空格');
  assert.ok(text.includes('白细胞计数') && !text.includes('白 细 胞'), '不得再出现字形间空格');
  assert.ok(text.includes('空腹血糖'), '指标名应连续');
  // ② CJK↔拉丁、拉丁↔数值、数值↔单位 → 空格语义原样保留
  assert.ok(text.includes('白细胞计数 WBC 9.8'), `CJK→拉丁、拉丁→数值之间应各有一个空格：${JSON.stringify(text)}`);
  assert.ok(text.includes('9.8 ×10^9/L'), '数值与单位之间保留空格（不粘成 9.8×10^9/L）');
  assert.ok(text.includes('空腹血糖 3.5-9.5 mmol/L'), 'CJK→数值边界保留空格，区间串自身不被拆开');
  // ③ 反向：不得把本该分开的词粘住
  assert.ok(!text.includes('白细胞计数WBC'), 'CJK↔拉丁不得粘连');
  assert.ok(!text.includes('WBC9.8'), '拉丁↔数值不得粘连');
  assert.ok(!text.includes('9.8×10^9/L'), '数值↔符号不得粘连');
  assert.equal(looksLikeText(text), true, '拼接后的文本仍应可读（防线二仍通过）');
});

test('14 拼接策略不影响既有语义：括号串/UTF-16BE hex/空片段/TAB 折叠行为不变', () => {
  const content = 'BT\n/F1 12 Tf\n72 720 Td\n(abc) Tj\n() Tj\n(def) Tj\n0 -20 Td\n(g\\th) Tj\nET\n';
  const pdf = buildPdf([
    FONT_OBJ_HEAD,
    streamObj(4, '', content),
  ]);
  const text = extractPdfText(pdf);
  assert.ok(text.includes('abc def'), '空片段透明跳过，相邻拉丁片段仍以一个空格相连');
  assert.ok(/g h/.test(text), '\\t 转义为空并经 [ \\t]+ 折叠为单空格');
  assert.ok(!/\s{2,}/.test(text), '拼接后不产生连续多个空格');

  // UTF-16BE（带 FEFF BOM）单串内部文本不受拼接策略影响
  const hex = Buffer.from('\ufeff血常规检查', 'utf16le').swap16().toString('hex').toUpperCase();
  const pdf2 = buildPdf([FONT_OBJ_HEAD, streamObj(4, '', `BT\n/F1 12 Tf\n<${hex}> Tj\n(GLU) Tj\nET\n`)]);
  const text2 = extractPdfText(pdf2);
  assert.ok(text2.includes('血常规检查'), 'UTF-16BE 串内部不得插入空格');
  assert.ok(text2.includes('血常规检查 GLU'), 'CJK→拉丁边界保留空格');
});
