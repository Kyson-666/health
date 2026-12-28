'use strict';
/**
 * 描边规格提取（主对话调研工具，只读原型 HTML）。
 *
 * 原型用「绝对定位 SVG + clipPath + rect stroke」画描边：
 *   svg viewBox 起点 = -半宽，rect stroke-width = 2×视觉宽度，clipPath 裁掉外半 → 视觉上是内侧 1px 描边。
 * 因此 CSS 等价写法：border: <sw/2>px solid <stroke>，且 box-sizing: border-box（外框尺寸不变）。
 *
 * 用法：node tools/m3/strokes.js P01,P02,P03,P04,P05
 */
const fs = require('fs');
const path = require('path');

const ids = (process.argv[2] || 'P01,P02,P03,P04,P05').split(',').map((s) => s.trim()).filter(Boolean);
const ROOT = path.resolve(__dirname, '../..');
const OUT = path.join(__dirname, 'out/STROKES-' + ids[0] + '-' + ids[ids.length - 1] + '.txt');

const out = [];
for (const id of ids) {
  const h = fs.readFileSync(path.join(ROOT, 'prototypes/export/pages', id + '.html'), 'utf8');
  const rows = [];
  // 逐个 <svg ...> ... </svg> 块（非贪婪，允许跨行）
  const svgRe = /<svg\b[^>]*viewBox="(-?[\d.]+) (-?[\d.]+) (\d+) (\d+)"[^>]*>([\s\S]*?)<\/svg>/g;
  let m;
  while ((m = svgRe.exec(h))) {
    const body = m[5];
    const rectRe = /<rect\b[^>]*fill="none"[^>]*\/>/g;
    let r;
    while ((r = rectRe.exec(body))) {
      const tag = r[0];
      const stroke = (/stroke="([^"]+)"/.exec(tag) || [])[1];
      const sw = (/stroke-width="([^"]+)"/.exec(tag) || [])[1];
      if (!stroke || !sw) continue;
      const w = (/width="([^"]+)"/.exec(tag) || [])[1];
      const hh = (/height="([^"]+)"/.exec(tag) || [])[1];
      const rx = (/rx="([^"]+)"/.exec(tag) || [])[1] || '0';
      const before = h.slice(Math.max(0, m.index - 8000), m.index);
      const names = [...before.matchAll(/data-name="([^"]+)"/g)]
        .map((x) => x[1]).filter((n) => !['__clip', '__layout'].includes(n));
      rows.push({
        box: w + 'x' + hh,
        radius: rx,
        color: stroke,
        sw: Number(sw),
        css: (Number(sw) / 2) + 'px solid ' + stroke,
        owner: names[names.length - 1] || '?',
      });
    }
  }
  out.push('=== ' + id + ' 描边（CSS 等价：border: <css>，box-sizing: border-box）===');
  rows.forEach((r) => out.push('  ' + r.box + ' r' + r.radius + '  ' + r.css
    + '   (原型 sw=' + r.sw + ')  owner=' + r.owner));
  out.push('');
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, out.join('\n') + '\n');
console.log(out.join('\n'));
console.log('描边规格:', OUT);