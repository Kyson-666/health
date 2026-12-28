'use strict';
/**
 * 生成「基线 | 实现」并排对照图，供人工目检。
 * 用法：node tools/m3/side.js [--screens P01,P02] [--scale 0.5]
 * 输出：tools/m3/out/side/<screen>.png
 */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { launch } = require('./cdp');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const ONLY = (opt('screens', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const SCALE = Number(opt('scale', '0.5'));
const BASE_DIR = path.join(__dirname, 'out/baseline');
const IMPL_DIR = path.join(__dirname, 'out/impl');
const OUT = path.join(__dirname, 'out/side');
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  const browser = await launch({ width: 1600, height: 1000 });
  try {
    for (const f of fs.readdirSync(BASE_DIR).filter((x) => x.endsWith('.json'))) {
      const id = f.replace('.json', '');
      if (ONLY.length && !ONLY.includes(id.replace('-', '#')) && !ONLY.includes(id)) continue;
      const bPng = path.join(BASE_DIR, id + '.png');
      const iPng = path.join(IMPL_DIR, id + '.png');
      if (!fs.existsSync(bPng) || !fs.existsSync(iPng)) continue;
      const base = JSON.parse(fs.readFileSync(path.join(BASE_DIR, f), 'utf8'));
      const w = Math.round(base.width * SCALE);
      const h = Math.round(base.height * SCALE);
      const gap = 12;
      const totalW = w * 2 + gap + 24;
      const totalH = h + 40;
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
        body{margin:0;background:#fff;font:12px/1.4 system-ui,"Microsoft YaHei"}
        .wrap{display:flex;gap:${gap}px;padding:12px}
        .col{width:${w}px}
        .cap{height:20px;color:#0F172A;font-weight:600}
        img{display:block;width:${w}px;height:${h}px;border:1px solid #94A3B8}
      </style></head><body><div class="wrap">
        <div class="col"><div class="cap">基线 ${base.screen} ${base.name}</div><img src="${pathToFileURL(bPng).href}"></div>
        <div class="col"><div class="cap">实现 ${base.screen}</div><img src="${pathToFileURL(iPng).href}"></div>
      </div></body></html>`;
      const tmp = path.join(OUT, '_' + id + '.html');
      fs.writeFileSync(tmp, html);
      const page = await browser.newPage();
      await page.setViewport(totalW, totalH);
      await page.goto(pathToFileURL(tmp).href);
      await page.eval('document.fonts.ready.then(() => true)');
      await page.eval('Promise.all([...document.images].map((i) => i.decode ? i.decode().catch(() => 0) : 0)).then(() => true)');
      await page.screenshot(path.join(OUT, id + '.png'), { x: 0, y: 0, width: totalW, height: totalH });
      await page.close();
      fs.rmSync(tmp, { force: true });
      console.log('side:', id, `${totalW}x${totalH}`);
    }
  } finally {
    await browser.close();
  }
  console.log('对照图目录:', OUT);
})().catch((e) => { console.error(e); process.exit(1); });
