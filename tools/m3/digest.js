'use strict';
/**
 * 把基线 JSON 转成可读文本摘要（按 y,x 排序的文本层 + 主要容器块 + 热区），
 * 供实现与验收对照。用法：node tools/m3/digest.js [screen ...]
 * 输出：tools/m3/out/digest/<screen>.txt
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'out/baseline');
const OUT = path.join(__dirname, 'out/digest');
fs.mkdirSync(OUT, { recursive: true });

const only = process.argv.slice(2);
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json'))
  .filter((f) => !only.length || only.some((o) => f.startsWith(o)));

for (const f of files) {
  const j = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  const lines = [];
  lines.push(`# ${j.screen} ${j.name} (${j.kind}) ${j.width}x${j.height}`);
  lines.push('');
  lines.push('## 文本层（按 y,x 排序；格式 y x w h 字号 颜色 文案）');
  const texts = j.boxes.filter((b) => b.textBox && b.text)
    .sort((a, b) => (a.rect[1] - b.rect[1]) || (a.rect[0] - b.rect[0]));
  for (const b of texts) {
    lines.push(`${String(Math.round(b.rect[1])).padStart(4)} ${String(Math.round(b.rect[0])).padStart(4)} ${String(Math.round(b.rect[2])).padStart(4)} ${String(Math.round(b.rect[3])).padStart(3)} ${b.font.padStart(6)} ${b.color.padEnd(20)} ${b.text.replace(/\s+/g, ' ')}`);
  }
  lines.push('');
  lines.push('## 容器块（面积 ≥ 2000px²，带背景或描边；格式 x y w h 圆角 背景 描边 name）');
  const blocks = j.boxes.filter((b) => !b.textBox && (b.bg || b.border) && b.rect[2] * b.rect[3] >= 2000)
    .sort((a, b) => (a.rect[1] - b.rect[1]) || (a.rect[0] - b.rect[0]));
  for (const b of blocks) {
    lines.push(`${String(Math.round(b.rect[0])).padStart(4)} ${String(Math.round(b.rect[1])).padStart(4)} ${String(Math.round(b.rect[2])).padStart(4)} ${String(Math.round(b.rect[3])).padStart(4)} r=${(b.radius || '').padEnd(12)} ${(b.bg || '').padEnd(20)} ${(b.border || '').slice(0, 40).padEnd(40)} ${b.name}`);
  }
  lines.push('');
  lines.push('## 热区（node_id type target rect label）');
  for (const h of j.hotspots) {
    lines.push(`${h.node_id} ${h.type} ${h.target || '-'} [${h.rect.map((v) => Math.round(v)).join(',')}] ${h.label}`);
  }
  fs.writeFileSync(path.join(OUT, f.replace('.json', '.txt')), lines.join('\n') + '\n');
  console.log(f.replace('.json', ''), 'texts=' + texts.length, 'blocks=' + blocks.length, 'hot=' + j.hotspots.length);
}
