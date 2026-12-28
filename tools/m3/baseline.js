'use strict';
/**
 * 生成原型像素基线：隐藏查看器外壳、#fit 缩放归 1，按屏幕（桌面整帧 / 移动 390x844 单屏）
 * 截图 + 采集几何/样式/热区，写入 tools/m3/out/baseline/<screen>.png|json
 *
 * 用法：node tools/m3/baseline.js [P01 P02 ...]   （不带参数=全部 26 帧）
 */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { launch } = require('./cdp');
const { DUMP_SRC } = require('./dump');

const ROOT = path.resolve(__dirname, '../..');
const IDX = require(path.join(ROOT, 'prototypes/export/json/pages-index.json'));
const OUT = path.join(__dirname, 'out/baseline');

const NEUTRALIZE = `(() => {
  const css = [
    '#topbar,#pager,#anno,#annoBtn,#toast,#hint,#hotlayer{display:none!important}',
    'html,body{margin:0!important;padding:0!important;overflow:hidden!important;background:#fff!important;height:auto!important}',
    '#stage{position:static!important;overflow:visible!important;width:auto!important;height:auto!important;cursor:default!important}',
    '#scaler{position:static!important;left:auto!important;top:auto!important;transform:none!important}',
    '#fit{transform:none!important;box-shadow:none!important;margin:0!important}',
  ].join('');
  const s = document.createElement('style');
  s.id = '__m3';
  s.textContent = css;
  document.head.appendChild(s);
  window.addEventListener('resize', (e) => { e.stopImmediatePropagation(); }, true);
  return true;
})()`;

const COLLECT = `(() => {
  const frame = document.querySelector('#fit > *');
  const fr = frame.getBoundingClientRect();
  const screens = window.__screens(fr.width, fr.height);
  const hot = (window.__HOT__ || []).map((h) => {
    const el = document.getElementById(h.node_id);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { node_id: h.node_id, type: h.type, target: h.target || null, label: h.label || '', abs: [r.left, r.top, r.width, r.height] };
  }).filter(Boolean);
  return {
    frame: { width: fr.width, height: fr.height, left: fr.left, top: fr.top },
    screens: screens.map((s, i) => {
      const ox = fr.left + s.x, oy = fr.top + s.y;
      const boxes = window.__dump(s.el, ox, oy).filter((b) => {
        const cx = b.rect[0] + b.rect[2] / 2, cy = b.rect[1] + b.rect[3] / 2;
        return cx >= -1 && cy >= -1 && cx <= s.width + 1 && cy <= s.height + 1;
      });
      const hotspots = hot.map((h) => {
        const cx = h.abs[0] + h.abs[2] / 2, cy = h.abs[1] + h.abs[3] / 2;
        if (cx < ox - 1 || cy < oy - 1 || cx > ox + s.width + 1 || cy > oy + s.height + 1) return null;
        return {
          node_id: h.node_id, type: h.type, target: h.target, label: h.label,
          rect: [h.abs[0] - ox, h.abs[1] - oy, h.abs[2], h.abs[3]].map((v) => Math.round(v * 100) / 100),
        };
      }).filter(Boolean);
      return { index: i + 1, x: s.x, y: s.y, width: s.width, height: s.height, boxes, hotspots };
    }),
  };
})()`;

(async () => {
  const only = process.argv.slice(2).filter((a) => /^P\d+[a-z]?$/i.test(a)).map((a) => a.toUpperCase().replace(/^P(\d+)([A-Z])$/, (m, n, l) => 'P' + n + l.toLowerCase()));
  const pages = IDX.pages.filter((p) => !only.length || only.includes(p.code));
  fs.mkdirSync(OUT, { recursive: true });

  const browser = await launch({ width: 1440, height: 900 });
  const summary = [];
  try {
    for (const p of pages) {
      const page = await browser.newPage();
      const url = pathToFileURL(path.join(ROOT, 'prototypes/export/pages', p.code + '.html')).href;
      await page.setViewport(p.width, p.height);
      await page.goto(url);
      await page.eval('document.fonts.ready.then(() => true)');
      await page.eval(DUMP_SRC);
      await page.eval(NEUTRALIZE);
      // 等待样式生效
      await page.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
      const data = await page.eval(COLLECT);
      for (const s of data.screens) {
        const id = data.screens.length > 1 ? `${p.code}#${s.index}` : p.code;
        const clip = { x: data.frame.left + s.x, y: data.frame.top + s.y, width: s.width, height: s.height };
        await page.screenshot(path.join(OUT, id.replace('#', '-') + '.png'), clip);
        const json = {
          screen: id, page: p.code, name: p.name, kind: p.kind,
          width: s.width, height: s.height,
          boxes: s.boxes, hotspots: s.hotspots,
        };
        fs.writeFileSync(path.join(OUT, id.replace('#', '-') + '.json'), JSON.stringify(json, null, 1));
        summary.push({ screen: id, size: `${s.width}x${s.height}`, boxes: s.boxes.length, hotspots: s.hotspots.length });
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.table(summary);
  console.log('基线输出目录:', OUT);
})().catch((e) => { console.error(e); process.exit(1); });
