'use strict';
/**
 * 基线 vs 实现页几何/排版比对，产出验收报告。
 * 门禁（可用 --min-cover / --tol 调整）：
 *   1. 基线容器块（带背景或描边、面积 ≥ 1000px²）命中率 ≥ 85%
 *   2. 面积 ≥ 20000px² 的基线块必须全部命中（骨架不允许缺失）
 *   3. 基线文本样式（字号+颜色，出现 ≥ 3 次）必须全部在实现页出现
 *   4. 实现页无横向溢出
 * 用法：node tools/m3/diff.js [--screens P01,P02] [--tol 2] [--min-cover 0.85]
 */
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const TOL = Number(opt('tol', '2'));
const MIN_COVER = Number(opt('min-cover', '0.85'));
const BIG_AREA = 20000;
const BLOCK_AREA = 1000;
const ONLY = (opt('screens', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const BASE_DIR = path.join(__dirname, 'out/baseline');
const IMPL_DIR = path.join(__dirname, 'out/impl');
const OUT = path.join(__dirname, 'out/report');
fs.mkdirSync(OUT, { recursive: true });

const area = (r) => r[2] * r[3];
const dev = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]), Math.abs(a[3] - b[3]));
const fmt = (r) => `[${r.map((v) => Math.round(v)).join(',')}]`;

function blocksOf(boxes) {
  return boxes.filter((b) => !b.textBox && (b.bg || b.border) && area(b.rect) >= BLOCK_AREA);
}
function textStyles(boxes) {
  const m = new Map();
  for (const b of boxes) {
    if (!b.textBox || !b.text) continue;
    const k = `${b.font}|${b.color}`;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

const rows = [];
let failed = 0;
const files = fs.readdirSync(BASE_DIR).filter((f) => f.endsWith('.json'))
  .filter((f) => !ONLY.length || ONLY.some((o) => f === o.replace('#', '-') + '.json'));

for (const f of files) {
  const id = f.replace('.json', '');
  const base = JSON.parse(fs.readFileSync(path.join(BASE_DIR, f), 'utf8'));
  const implFile = path.join(IMPL_DIR, id + '.json');
  if (!fs.existsSync(implFile)) { rows.push({ screen: id, status: 'MISSING' }); failed++; continue; }
  const impl = JSON.parse(fs.readFileSync(implFile, 'utf8'));

  const bBlocks = blocksOf(base.boxes);
  const iBoxes = impl.boxes || [];
  const matched = [];
  const unmatched = [];
  let maxDev = 0;
  for (const b of bBlocks) {
    let best = null;
    let bestDev = Infinity;
    for (const i of iBoxes) {
      const d = dev(b.rect, i.rect);
      if (d <= TOL && d < bestDev) { best = i; bestDev = d; }
    }
    if (best) { matched.push({ b, i: best, d: bestDev }); maxDev = Math.max(maxDev, bestDev); }
    else unmatched.push(b);
  }
  const cover = bBlocks.length ? matched.length / bBlocks.length : 1;
  const bigMissing = unmatched.filter((b) => area(b.rect) >= BIG_AREA);

  const bStyles = textStyles(base.boxes);
  const iStyles = textStyles(iBoxes);
  const styleMissing = [...bStyles.entries()].filter(([k, c]) => c >= 3 && !iStyles.has(k));
  const implFamilies = [...new Set((iBoxes).filter((b) => b.textBox).map((b) => (b.family || '').split(',')[0].trim().replace(/['"]/g, '')))];

  const gate = {
    cover: cover >= MIN_COVER,
    skeleton: bigMissing.length === 0,
    styles: styleMissing.length === 0,
    overflow: !impl.overflowX,
    fatal: !impl.fatal,
  };
  const pass = Object.values(gate).every(Boolean);
  if (!pass) failed++;

  const md = [];
  md.push(`# ${base.screen} ${base.name} 视觉比对`);
  md.push('');
  md.push(`- 视口：${base.width}×${base.height}；容差 ≤ ${TOL}px；命中率门槛 ${(MIN_COVER * 100).toFixed(0)}%`);
  md.push(`- 基线块 ${bBlocks.length} / 命中 ${matched.length}（${(cover * 100).toFixed(1)}%）；最大偏差 ${maxDev.toFixed(2)}px`);
  md.push(`- 未命中 ${unmatched.length}（其中骨架级 ≥${BIG_AREA}px²：${bigMissing.length}）`);
  md.push(`- 基线文本样式 ${bStyles.size} 种；实现缺失（出现≥3次）${styleMissing.length} 种`);
  md.push(`- 实现页字体族：${implFamilies.join(' / ') || '-'}`);
  md.push(`- 横向溢出：${impl.overflowX ? '有' : '无'}；页面错误：${(impl.errors || []).length}`);
  md.push(`- 门禁：${pass ? '通过' : '未通过'}（${Object.entries(gate).filter(([, v]) => !v).map(([k]) => k).join(', ') || '全部满足'}）`);
  md.push('');
  if (unmatched.length) {
    md.push('## 未命中基线块（需说明原因）');
    md.push('| rect | 面积 | 圆角 | 背景 | 描边 | name |');
    md.push('|---|---|---|---|---|---|');
    for (const b of unmatched.sort((x, y) => area(y.rect) - area(x.rect)).slice(0, 60)) {
      md.push(`| ${fmt(b.rect)} | ${Math.round(area(b.rect))} | ${b.radius || '-'} | ${b.bg || '-'} | ${(b.border || '-').slice(0, 30)} | ${b.name || '-'} |`);
    }
    md.push('');
  }
  if (styleMissing.length) {
    md.push('## 实现页缺失的文本样式（字号|颜色，基线出现次数）');
    for (const [k, c] of styleMissing.sort((a, b) => b[1] - a[1])) md.push(`- ${k} ×${c}`);
    md.push('');
  }
  if ((impl.errors || []).length) {
    md.push('## 实现页错误');
    for (const e of impl.errors) md.push(`- ${e}`);
    md.push('');
  }
  if ((impl.hotspots || []).length) {
    md.push('## 热区点击');
    md.push('| 结果 | 期望 | 实际 | 说明 |');
    md.push('|---|---|---|---|');
    for (const h of impl.hotspots) md.push(`| ${h.pass ? 'PASS' : 'FAIL'} | ${h.expect || h.type} | ${h.actual || ''} | ${h.label || ''}${h.error ? ' / ' + h.error : ''} |`);
    md.push('');
  }
  fs.writeFileSync(path.join(OUT, id + '.md'), md.join('\n') + '\n');

  rows.push({
    screen: base.screen,
    blocks: bBlocks.length,
    hit: `${matched.length} (${(cover * 100).toFixed(0)}%)`,
    maxDev: maxDev.toFixed(1),
    bigMiss: bigMissing.length,
    styleMiss: styleMissing.length,
    overflow: impl.overflowX ? 'YES' : '',
    hot: impl.hotspots && impl.hotspots.length ? `${impl.hotspots.filter((h) => h.pass).length}/${impl.hotspots.length}` : '',
    gate: pass ? 'PASS' : 'FAIL',
  });
}

console.table(rows);
const summary = ['# M3 视觉门禁汇总', '', '| 屏 | 块 | 命中 | 最大偏差 | 骨架缺失 | 样式缺失 | 溢出 | 热区 | 门禁 |', '|---|---|---|---|---|---|---|---|---|',
  ...rows.map((r) => r.status === 'MISSING'
    ? `| ${r.screen} | - | - | - | - | - | - | - | MISSING |`
    : `| ${r.screen} | ${r.blocks} | ${r.hit} | ${r.maxDev} | ${r.bigMiss} | ${r.styleMiss} | ${r.overflow || '-'} | ${r.hot || '-'} | ${r.gate} |`)];
fs.writeFileSync(path.join(OUT, 'summary.md'), summary.join('\n') + '\n');
console.log('报告目录:', OUT, '| 未通过:', failed);
process.exit(failed ? 1 : 0);
