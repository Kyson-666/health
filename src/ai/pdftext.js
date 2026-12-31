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
 * CID / ToUnicode 支持（技术债清偿）：Type0 / CIDFontType0/2 子集字体（Identity-H，
 *   常见于中文导出工具）在内容流里写的是 2 字节 CID，旧实现按 latin1 输出 → 乱码
 *   → 被第二层拦截 → 回落视觉路径（安全，但白白浪费一次视觉调用）。现在会：
 *     1) 定位带 /ToUnicode 的 Type0 字体，解析其 CMap（beginbfchar / beginbfrange）
 *        建立 CID → Unicode 映射；
 *     2) 通过 /Font 资源字典 + 内容流的 Tf 操作符确定「当前字体」，只对该字体的
 *        <hex> 串按 2 字节（退化 1 字节）查表还原；
 *     3) 还原成功率 < MIN_CID_MAPPED_RATIO 视为失败 → **完全回落原 latin1 行为**，
 *        由 looksLikeText 拦截。两层防线本身一字未放宽（isContentStream /
 *        looksLikeText 未改动）。
 *   ToUnicode 表按对象号惰性解析并缓存，一份文档内多个内容流复用，不重复解压解析。
 *
 * 逐字形拼接（见 joinFragments）：CID 字体常见「一个汉字一个 Tj」，旧版无条件
 *   `join(' ')` 会把医院名/指标名拆成「市 第 一 人 民 医 院」。现仅当相邻片段的
 *   首尾码点**都是** CJK / 全角时不插空格；拉丁、数字、半角符号边界照旧插空格
 *   （`WBC 9.8`、`白细胞计数 WBC`、`9.8 ×10^9/L` 的空格全部保留）。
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

/** CID 还原成功率下限：查表命中的码元占比低于此值 → 判还原失败，回落原 latin1 行为 */
const MIN_CID_MAPPED_RATIO = 0.90;

/** ToUnicode 表单表条目上限（防御畸形/超大 CMap 撑爆内存） */
const MAX_CMAP_ENTRIES = 200000;

/** 对象字典扫描窗口（字体字典都是小对象，取前若干字符即可判定） */
const DICT_WINDOW = 2000;

/**
 * 第一层：是否为「页面内容流」。文本绘制指令必然位于 BT…ET 块内并伴随
 * Tj/TJ/Td/TD/T* 操作符；字体程序流、图像流、对象流不具备此特征。
 * @param {string} s 流解压后（或原始）的 latin1 字符串
 */
function isContentStream(s) {
  if (!/\bBT\b/.test(s) || !/\bET\b/.test(s)) return false;
  return /\bTj\b|\bTJ\b|\bTd\b|\bTD\b|T\*/.test(s);
}

/* ============================ CID / ToUnicode ============================ */

/** PDF hex 串 → UTF-16BE 码元组成的 JS 字符串（奇数字节 / 空串返回 null） */
function hexToUtf16(hex) {
  const h = String(hex).replace(/\s+/g, '');
  if (!h || h.length % 4) return null;
  let s = '';
  for (let i = 0; i + 3 < h.length; i += 4) {
    const u = parseInt(h.slice(i, i + 4), 16);
    if (!Number.isFinite(u)) return null;
    s += String.fromCharCode(u);
  }
  return s;
}

const hexNum = (h) => {
  const s = String(h).replace(/\s+/g, '');
  if (!s || s.length > 8) return NaN;
  return parseInt(s, 16);
};

/**
 * 解析 ToUnicode CMap 正文 → Map<CID, string>（并附着 map.cidWidth = codespace 码元字节宽）。
 * 支持 bfchar 与 bfrange 的两类目标形态（递进单值 / 数组）；一条都解析不出返回 null。
 * 宽度取自 `begincodespacerange` 的最长条目（Identity-* 为 2）；无 codespace 时按 2 处理，
 * **不做 1 字节退化猜测**——避免把单字节噪声"还原"成看似有效的文本。
 * @param {string} text CMap 流解压后的 latin1 文本
 */
function parseToUnicode(text) {
  const s = String(text || '');
  if (!/beginb?f(char|range)/.test(s)) return null;
  const map = new Map();
  let width = 0;
  for (const seg of s.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const e of seg[1].matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
      // 条目 hex 长度/2 = 码元字节宽；>2 字节（罕见）按 2 处理
      const w = Math.min(2, Math.max(1, Math.floor(e[1].replace(/\s+/g, '').length / 2)));
      if (w > width) width = w;
    }
  }
  map.cidWidth = width || 2;
  const put = (code, val) => {
    if (Number.isFinite(code) && val) map.set(code, val);
    return map.size >= MAX_CMAP_ENTRIES;
  };

  for (const seg of s.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const e of seg[1].matchAll(/<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g)) {
      if (put(hexNum(e[1]), hexToUtf16(e[2]))) return map;
    }
  }
  for (const seg of s.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const e of seg[1].matchAll(
      /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*(?:<([0-9A-Fa-f\s]+)>|\[([\s\S]*?)\])/g,
    )) {
      const lo = hexNum(e[1]);
      const hi = hexNum(e[2]);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > 0xffff) continue;
      if (e[3] !== undefined) {                       // <lo> <hi> <dstStart>：逐码递进
        const base = hexNum(e[3]);
        if (!Number.isFinite(base)) continue;
        for (let c = lo, u = base; c <= hi; c++, u++) {
          if (put(c, String.fromCharCode(u))) return map;
        }
      } else {                                        // <lo> <hi> [<d1> <d2> …]：数组
        const dsts = [...String(e[4]).matchAll(/<([0-9A-Fa-f\s]+)>/g)].map((x) => hexToUtf16(x[1]));
        for (let c = lo, i = 0; c <= hi && i < dsts.length; c++, i++) {
          if (put(c, dsts[i])) return map;
        }
      }
    }
  }
  return map.size ? map : null;
}

/** 粗扫顶层对象：编号 → [[bodyStart, bodyEnd], …]（伪 obj 噪声已按「紧跟 <<」过滤） */
function scanObjects(raw) {
  const spans = new Map();
  const re = /(^|[\s>~])(\d{1,10})\s+\d{1,5}\s+obj\b/g;
  let m;
  while ((m = re.exec(raw))) {
    const num = Number(m[2]);
    const bodyStart = m.index + m[0].length;
    const end = raw.indexOf('endobj', bodyStart);
    if (end < 0) break;
    const head = raw.slice(bodyStart, Math.min(end, bodyStart + 16));
    if (!/^\s*<</.test(head)) continue;               // 二进制噪声：obj 后不是字典 → 丢弃
    const list = spans.get(num);
    if (list) { if (list.length < 4) list.push([bodyStart, end]); } else spans.set(num, [[bodyStart, end]]);
  }
  return spans;
}

/** 对象体（字典部分）文本 */
function dictHead(raw, span) {
  return raw.slice(span[0], Math.min(span[1], span[0] + DICT_WINDOW));
}

/** 取对象 stream 的原始字节（找不到返回 null） */
function streamBytes(raw, span) {
  const si = raw.indexOf('stream', span[0]);
  if (si < 0 || si > span[1]) return null;
  let p = si + 6;
  if (raw[p] === '\r') p++;
  if (raw[p] === '\n') p++;
  const ei = raw.indexOf('endstream', p);
  if (ei < 0 || ei > span[1]) return null;
  return Buffer.from(raw.slice(p, ei), 'latin1');
}

/** 解压（仅 FlateDecode；非压缩流原样返回，解压失败返回 null） */
function decodeStream(dict, bytes) {
  if (!bytes) return null;
  if (!/\/FlateDecode\b/.test(dict)) return bytes;
  try { return zlib.inflateSync(bytes); } catch { return null; }
}

/**
 * 建立 CID 字体上下文：Type0（带 /ToUnicode）字体 + /Font 资源名映射。
 * 文件不含 /ToUnicode 时返回 null（零额外开销，完全走原逻辑）。
 * @param {string} raw 整个 PDF 的 latin1 字符串
 */
function buildCidContext(raw) {
  if (!raw || raw.indexOf('/ToUnicode') < 0) return null;
  const spans = scanObjects(raw);
  if (!spans.size) return null;

  /** objNum → { tuObj, tuSpans, encoding, map } */
  const fontById = new Map();
  for (const [num, list] of spans) {
    for (const span of list) {
      const head = dictHead(raw, span);
      if (!/\/Type\s*\/Font\b/.test(head)) continue;
      if (!/\/Subtype\s*\/(?:Type0|CIDFontType0|CIDFontType2)\b/.test(head)) continue;
      const tu = head.match(/\/ToUnicode\s+(\d{1,10})\s+\d{1,5}\s+R/);
      if (!tu) continue;
      const enc = head.match(/\/Encoding\s*\/([A-Za-z0-9_.\-]+)/);
      const desc = head.match(/\/DescendantFonts\s*\[\s*(\d{1,10})\s+\d{1,5}\s+R/);
      const tuObj = Number(tu[1]);
      if (!Number.isFinite(tuObj)) continue;
      fontById.set(num, {
        obj: num,
        tuObj,
        encoding: enc ? enc[1] : '',
        descendant: desc ? Number(desc[1]) : null,
        map: undefined,                                // undefined=未解析 / null=解析失败
      });
      break;
    }
  }
  if (!fontById.size) return null;

  /** 资源名 → fontById 里的字体（解析不到或非 CID 字体的名字不入表） */
  const fontByName = new Map();
  const registerNames = (dictText) => {
    for (const e of dictText.matchAll(/\/([A-Za-z0-9_.+\-]+)\s+(\d{1,10})\s+\d{1,5}\s+R/g)) {
      const f = fontById.get(Number(e[2]));
      if (f && !fontByName.has(e[1])) fontByName.set(e[1], f);
    }
  };
  for (const m of raw.matchAll(/\/Font\s*<<(.*?)>>/gs)) registerNames(m[1]);
  for (const m of raw.matchAll(/\/Font\s+(\d{1,10})\s+\d{1,5}\s+R/g)) {
    const list = spans.get(Number(m[1]));
    if (!list) continue;
    for (const span of list) registerNames(dictHead(raw, span));
  }

  return { raw, spans, fontById, fontByName, mapCache: new Map() };
}

/** 惰性取字体的 ToUnicode 表（按 ToUnicode 对象号缓存，多字体/多内容流共用一张表） */
function ensureCMap(ctx, font) {
  if (!font) return null;
  if (font.map !== undefined) return font.map;
  let map = ctx.mapCache.get(font.tuObj);
  if (map === undefined) {
    map = null;
    const list = ctx.spans.get(font.tuObj);
    for (const span of list || []) {
      const head = dictHead(ctx.raw, span);
      const data = decodeStream(head, streamBytes(ctx.raw, span));
      if (!data) continue;
      map = parseToUnicode(data.toString('latin1'));
      if (map) break;
    }
    ctx.mapCache.set(font.tuObj, map);
  }
  font.map = map;
  return map;
}

/** 按固定码元宽度查表；命中占比不足 MIN_CID_MAPPED_RATIO 返回 null（判还原失败） */
function tryUnits(map, bytes, unit) {
  if (unit === 2 && bytes.length % 2 !== 0) return null;
  const total = Math.floor(bytes.length / unit);
  if (!total) return null;
  let hit = 0;
  let out = '';
  for (let i = 0; i + unit <= bytes.length; i += unit) {
    let code = 0;
    for (let j = 0; j < unit; j++) code = (code << 8) | bytes[i + j];
    const v = map.get(code);
    if (v) { hit++; out += v; } else out += '\u0000';
  }
  if (hit / total < MIN_CID_MAPPED_RATIO) return null;
  return out.replace(/\u0000/g, '');
}

/**
 * 用当前字体的 ToUnicode 表还原 CID 串（码元宽度取自 CMap 的 codespace，Identity-H 为 2 字节）。
 * @returns {string|null} null = 还原失败，调用方必须回落原 latin1 行为
 */
function decodeCid(map, bytes) {
  if (!map || !bytes || !bytes.length) return null;
  return tryUnits(map, bytes, map.cidWidth === 1 ? 1 : 2);
}

/* ============================ 文本提取 ============================ */

/** PDF 文字串转义还原（与旧实现逐字一致） */
function unescapeLiteral(s) {
  return s.replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: '\n', r: '', t: ' ', b: '', f: '', '(': '(', ')': ')', '\\': '\\' }[c] || ''));
}

/**
 * 内容流文本项匹配（每个内容流新建一个带 g 的实例，避免共享 lastIndex）：
 *   组1 = /Fx <size> Tf 的资源名（确定当前字体，不产出文本）
 *   组2 = ( ) 字面量串   组3 = < > 十六进制串
 */
function textPattern() {
  return /\/([A-Za-z0-9_.+\-]+)\s+[-\d.]+\s+Tf\b|\(((?:\\.|[^\\()])*)\)|<([0-9A-Fa-f\s]+)>/g;
}

/**
 * 片段拼接策略（技术债清偿：CID 子集字体常按**逐字形** Tj 输出，一个 <hex> 串一个汉字，
 *   旧版无条件 `out.join(' ')` 会得到「市 第 一 人 民 医 院 健 康 管 理 中 心」「L YMPH%」，
 *   把医院名 / 指标名拆碎，拉低抽取段模型的 token 质量）：
 *     - 相邻片段的「尾码点 + 首码点」都属于 CJK / 全角 → **不插空格**（中文词内本无空格）；
 *     - 其余一律插一个空格，即保留原 join(' ') 的空格语义：拉丁↔拉丁（`WBC` `9.8` → `WBC 9.8`，
 *       不会粘成 `WBC9.8`）、拉丁↔CJK（`白细胞计数` `WBC` → `白细胞计数 WBC`）、
 *       数值↔半角/符号（`9.8` `×10^9/L`、串内 `3.5-9.5` 均不受影响）。
 *   只改「片段之间」的插空格判定，括号字面串 / hex 串的取值语义、Tf 字体归属、
 *   换行与空白折叠（`[ \t]+`→单空格 + trim）一律不变；两层防线（isContentStream /
 *   looksLikeText）也不参与本判定，故不影响事故防线。
 * @param {string[]} list 内容流按出现顺序提取到的文本片段（可含空串，空串透明跳过）
 */
function joinFragments(list) {
  const parts = [];
  let prevLast = NaN;                         // 已拼接文本的最后一个码点
  for (const frag of list) {
    if (!frag) continue;
    if (parts.length && !(isWideCode(prevLast) && isWideCode(frag.codePointAt(0)))) parts.push(' ');
    parts.push(frag);
    prevLast = lastCodePoint(frag);
  }
  return parts.join('');
}

/**
 * 码点是否属「CJK / 全角」类（词内不需要空格）。取值范围与防线二的「可读字符」
 * 集合（0x4E00-0x9FFF / 0x3000-0x303F / 0xFF00-0xFFEF）保持一致，另补 CJK 扩展 A
 * 与兼容表意文字两个罕见但同类的区块。ASCII 字母数字、半角标点、`×`（0x00D7）
 * 等符号均**不属于**本类，因此它们的边界照旧插空格。
 */
function isWideCode(cp) {
  if (!Number.isFinite(cp)) return false;
  return (cp >= 0x4E00 && cp <= 0x9FFF)                       // CJK 统一表意文字
    || (cp >= 0x3400 && cp <= 0x4DBF)                         // CJK 扩展 A
    || (cp >= 0xF900 && cp <= 0xFAFF)                         // CJK 兼容表意文字
    || (cp >= 0x3000 && cp <= 0x303F)                         // CJK 标点 、。《》【】：（全角冒号在 0xFF1A）
    || (cp >= 0xFF00 && cp <= 0xFFEF);                        // 全角形式 （，．：；ＷＢＣ）
}

/** 字符串最后一个码点（兼容增补平面的代理对，避免把半个代理当成字符判类）；空串返回 NaN */
function lastCodePoint(s) {
  const last = s.charCodeAt(s.length - 1);
  if (last >= 0xDC00 && last <= 0xDFFF && s.length >= 2) {
    const hi = s.charCodeAt(s.length - 2);
    if (hi >= 0xD800 && hi <= 0xDBFF) return 0x10000 + ((hi - 0xD800) << 10) + (last - 0xDC00);
  }
  return last;
}

function extractPdfText(buf) {
  const raw = Buffer.isBuffer(buf) ? buf.toString('latin1') : String(buf || '');
  const ctx = buildCidContext(raw);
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
    let font = null;                                    // 当前 Tf 选中的 CID 字体（无则 null）
    const textRe = textPattern();
    let t;
    while ((t = textRe.exec(s))) {
      if (t[1] !== undefined) {
        font = (ctx && ctx.fontByName.get(t[1])) || null;
        continue;
      }
      if (t[2] !== undefined) {
        out.push(unescapeLiteral(t[2]));
      } else if (t[3]) {
        const hex = t[3].replace(/\s/g, '');
        if (hex.length % 2 !== 0) continue;
        const bytes = Buffer.from(hex, 'hex');
        if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
          for (let i2 = 0; i2 + 1 < bytes.length; i2 += 2) { const b2 = bytes[i2]; bytes[i2] = bytes[i2 + 1]; bytes[i2 + 1] = b2; }
          out.push(bytes.toString('utf16le'));
        } else {
          // CID 子集字体：按码元宽度查 ToUnicode 还原
          const cmap = font ? ensureCMap(ctx, font) : null;
          const decoded = cmap ? decodeCid(cmap, bytes) : null;
          // 回落原行为（无 CID 字体 / 无 ToUnicode / 还原失败）：输出 latin1 → 由防线二拦截乱码
          out.push(decoded !== null ? decoded : bytes.toString('latin1'));
        }
      }
    }
  }
  return joinFragments(out).replace(/[ \t]+/g, ' ').trim();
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

module.exports = {
  extractPdfText, countEffective, hasEnoughText, looksLikeText, isContentStream, MIN_TEXT_CHARS,
  // CID 内部能力（导出供单测直接构造数据校验，业务代码勿依赖）
  parseToUnicode, buildCidContext, ensureCMap, decodeCid, MIN_CID_MAPPED_RATIO,
};
