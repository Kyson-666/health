'use strict';
/**
 * 派单规格生成器（主对话调研工具，只读基线 + 原型 HTML，输出规格表）。
 *
 * 基线 textBox 与原型 data-pagx-text 均为 DOM 顺序，按序配对即可得到
 * 「rect + 字号 + 颜色 + 字体族(UI/NUM) + 字重 + 文案」的完整规格。
 *
 * 用法：node tools/m3/spec.js P01,P02,P03,P04,P05 [--out tools/m3/out/SPEC-P01-P05.txt]
 */
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const ids = (args[0] || 'P01,P02,P03,P04,P05').split(',').map((s) => s.trim()).filter(Boolean);
const OUT = opt('out', path.join(__dirname, 'out/SPEC-' + ids[0] + '-' + ids[ids.length - 1] + '.txt'));
const ROOT = path.resolve(__dirname, '../..');

const unesc = (s) => String(s)
  .replace(/&#10;/g, '\n')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&amp;/g, '&');

const out = [];
let mismatch = 0;

for (const id of ids) {
  const baseFile = path.join(__dirname, 'out/baseline', id + '.json');
  if (!fs.existsSync(baseFile)) {
    out.push('=== ' + id + ' 缺少基线 JSON ===');
    continue;
  }
  const j = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
  // 移动屏 id 形如 P18a-1，原型 HTML 是 P18a.html（含多屏）；桌面屏 id 即 HTML 名
  const pageCode = j.page || id.replace(/-\d+$/, '');
  const htmlFile = path.join(ROOT, 'prototypes/export/pages', pageCode + '.html');
  if (!fs.existsSync(htmlFile)) {
    out.push('=== ' + id + ' 缺少原型 HTML ' + pageCode + '.html ===');
    continue;
  }
  const h = fs.readFileSync(htmlFile, 'utf8');

  const re = /data-pagx-text="([^"]*)" data-pagx-font-family="([^"]*)" data-pagx-font-style="([^"]*)"/g;
  const all = [];
  let x;
  while ((x = re.exec(h))) {
    const fam = x[2] === 'Inter' ? 'NUM' : 'UI';
    const w = x[3] === 'Bold' ? 700 : x[3] === 'Medium' ? 500 : 400;
    all.push({ t: unesc(x[1]), spec: fam + ':' + w });
  }

  const boxes = j.boxes.filter((b) => b.textBox && b.text);
  // 移动多屏 HTML 含全部屏的文本；按屏序号切片（各屏文本数可能不同，用基线 textBox 数对齐）
  // 桌面单屏：all 即本屏；移动多屏：按屏均分不可靠 → 用文案匹配从 all 中按序取本屏 textBox 数
  let list;
  if (j.kind === 'mobile' && /-\d+$/.test(id)) {
    // 多屏 HTML：按基线 textBox 文案在 all 中顺序定位本屏片段
    // 简化：取 all 中能与本屏 boxes 文案按序匹配的最长子序列起点
    // 由于各屏文本独立，直接按「本屏 textBox 数」从 all 里找连续匹配段
    const n = boxes.length;
    let start = 0;
    for (let s = 0; s + n <= all.length; s++) {
      let ok = true;
      for (let k = 0; k < n; k++) {
        const bt = boxes[k].text.replace(/\n$/, '');
        const at = all[s + k].t.replace(/\n$/, '');
        if (bt !== at) { ok = false; break; }
      }
      if (ok) { start = s; break; }
    }
    list = all.slice(start, start + n);
  } else {
    list = all;
  }

  out.push('=== ' + id + ' ' + (j.name || '') + ' ' + j.width + 'x' + j.height
    + '  textBox=' + boxes.length + ' protoText=' + list.length + ' ===');
  out.push('--- 文本规格：rect | px | color | 族:字重 | 文案 ---');
  const n = Math.max(boxes.length, list.length);
  for (let i = 0; i < n; i++) {
    const b = boxes[i];
    const p = list[i];
    const ok = b && p && (b.text === p.t || b.text.replace(/\n$/, '') === p.t.replace(/\n$/, ''));
    if (!ok) mismatch++;
    const geo = b ? b.rect.map((v) => Math.round(v * 10) / 10).join(',') + ' | '
      + b.font.replace('px', '') + ' | ' + b.color : '(no box)';
    out.push((ok ? '  ' : '!!') + geo + ' | ' + (p ? p.spec : '?') + ' | '
      + JSON.stringify(b ? b.text : '') + (ok ? '' : '  PROTO=' + JSON.stringify(p ? p.t : '')));
  }

  out.push('--- 门禁块（area>=1000，[BIG]=area>=20000 必须命中）---');
  j.boxes.filter((b) => !b.textBox && (b.bg || b.border) && b.rect[2] * b.rect[3] >= 1000)
    .sort((a, b) => (a.rect[1] - b.rect[1]) || (a.rect[0] - b.rect[0]))
    .forEach((b, i) => out.push('  ' + String(i + 1).padStart(2) + '. '
      + b.rect.map((v) => Math.round(v * 100) / 100).join(',')
      + '  r=' + (b.radius || '-') + '  bg=' + (b.bg || '-')
      + '  area=' + Math.round(b.rect[2] * b.rect[3])
      + (b.rect[2] * b.rect[3] >= 20000 ? '  [BIG]' : '')));

  out.push('--- 门禁文本样式（字号|颜色，出现>=3 次必须全部出现）---');
  const m = new Map();
  for (const b of boxes) {
    const k = b.font + '|' + b.color;
    m.set(k, (m.get(k) || 0) + 1);
  }
  [...m.entries()].sort((a, b) => b[1] - a[1])
    .forEach(([k, c]) => out.push('  ' + (c >= 3 ? '[GATE] ' : '       ') + k + ' x' + c));

  out.push('--- 热区（rect | type | target | label）---');
  (j.hotspots || []).forEach((hh) => out.push('  ' + hh.rect.map(Math.round).join(',')
    + ' | ' + hh.type + ' | ' + (hh.target || '-') + ' | ' + (hh.label || '-')));
  out.push('');
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, out.join('\n') + '\n');
console.log('规格表:', OUT, '| 行数:', out.length, '| 配对不一致:', mismatch);