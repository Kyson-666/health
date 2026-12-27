# -*- coding: utf-8 -*-
"""
Wrap each split page block into a full interactive HTML document:
- fit-to-window scaling, wheel-zoom, drag-pan
- runtime hotspots (from hotspots.json, resolved via node ids -> DOM rects)
- page pager + keyboard arrows
- per-page interaction annotation drawer
Then build pages/index.html (sidebar + iframe viewer).
"""
import json, os, re

BASE = os.path.dirname(os.path.abspath(__file__))
PAGES_DIR = os.path.join(BASE, "pages")
manifest = json.load(open(os.path.join(BASE, "manifest.json"), encoding="utf-8"))["pages"]
hot = json.load(open(os.path.join(BASE, "hotspots.json"), encoding="utf-8"))

MANIFEST_JS = [{"code": p["code"], "name": p["name"], "w": p["w"], "h": p["h"]} for p in manifest]

RUNTIME = r"""
<script>
const SCALE_STATE = { s: 1 };
const fit = document.getElementById('fit');
const stage = document.getElementById('stage');
const PAGE = window.__PAGE__;
const HOT = window.__HOT__;

function layout() {
  const vw = stage.clientWidth - 24, vh = stage.clientHeight - 56;
  const s = Math.min(vw / PAGE.w, vh / PAGE.h, 1.4);
  SCALE_STATE.s = s;
  fit.style.transform = 'scale(' + s + ')';
  document.getElementById('zoomLabel').textContent = Math.round(s * 100) + '%';
  placeHotspots();
}

function placeHotspots() {
  document.querySelectorAll('.hs').forEach(e => e.remove());
  const layer = document.getElementById('hotlayer');
  const root = fit.firstElementChild;           // the page frame div
  const fr = root.getBoundingClientRect();
  const s = fr.width / PAGE.w;                  // effective scale from live geometry
  if (!s || !isFinite(s)) return;
  layer.style.width = PAGE.w + 'px'; layer.style.height = PAGE.h + 'px';
  for (const h of HOT) {
    const el = document.getElementById(h.node_id);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const box = document.createElement('div');
    box.className = 'hs';
    box.style.left = ((r.left - fr.left) / s) + 'px';
    box.style.top = ((r.top - fr.top) / s) + 'px';
    box.style.width = (r.width / s) + 'px';
    box.style.height = (r.height / s) + 'px';
    box.title = h.label;
    box.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (h.type === 'nav' && h.target) { location.href = h.target + '.html'; }
      else { toast(h.label); flash(box); }
    });
    layer.appendChild(box);
  }
}

let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}
function flash(box) {
  box.style.background = 'rgba(14,116,144,.25)';
  setTimeout(() => box.style.background = '', 300);
}

// zoom & pan
let userZoom = 1, pan = {x: 0, y: 0}, dragging = false, dragStart = null;
function applyView() {
  const s = SCALE_STATE.s * userZoom;
  fit.style.transform = 'scale(' + s + ') translate(' + (pan.x / s) + 'px,' + (pan.y / s) + 'px)';
  document.getElementById('zoomLabel').textContent = Math.round(s * 100) + '%';
  window.__viewS = s;
}
stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  userZoom = Math.min(4, Math.max(0.3, userZoom * (e.deltaY < 0 ? 1.1 : 0.9)));
  applyView();
}, { passive: false });
stage.addEventListener('mousedown', (e) => {
  if (e.target.classList.contains('hs')) return;
  dragging = true; dragStart = { x: e.clientX - pan.x, y: e.clientY - pan.y };
  stage.style.cursor = 'grabbing';
});
window.addEventListener('mousemove', (e) => {
  if (!dragging) return;
  pan.x = e.clientX - dragStart.x; pan.y = e.clientY - dragStart.y; applyView();
});
window.addEventListener('mouseup', () => { dragging = false; stage.style.cursor = ''; });
window.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowRight') go(1);
  if (e.key === 'ArrowLeft') go(-1);
  if (e.key === '0') { userZoom = 1; pan = {x:0,y:0}; applyView(); }
  if (e.key === 'i') document.getElementById('anno').classList.toggle('open');
});

// pager
const idx = MANIFEST.findIndex(p => p.code === PAGE.code);
function go(d) { const n = MANIFEST[(idx + d + MANIFEST.length) % MANIFEST.length]; location.href = n.code + '.html'; }
document.getElementById('prev').onclick = () => go(-1);
document.getElementById('next').onclick = () => go(1);
const sel = document.getElementById('pageSel');
for (const p of MANIFEST) {
  const o = document.createElement('option');
  o.value = p.code; o.textContent = p.code + ' ' + p.name;
  if (p.code === PAGE.code) o.selected = true;
  sel.appendChild(o);
}
sel.onchange = () => { location.href = sel.value + '.html'; };

// annotation drawer
const anno = document.getElementById('anno');
const list = document.getElementById('annoList');
const items = HOT.map(h => '<li><b>' + (h.type === 'nav' ? '跳转' : h.type === 'toggle' ? '切换' : '交互') +
  '</b> ' + h.label.replace(/</g, '&lt;') + '</li>').join('');
list.innerHTML = items || '<li>本页无额外交互（导航热区见左侧边栏）</li>';
document.getElementById('annoBtn').onclick = () => anno.classList.toggle('open');

window.addEventListener('resize', layout);
layout(); applyView();
</script>
"""

CSS = """
html,body{margin:0;padding:0;height:100%;background:#0F172A;font-family:system-ui,"Microsoft YaHei",sans-serif;overflow:hidden}
#stage{position:relative;width:100vw;height:100vh;overflow:hidden;cursor:grab}
#scaler{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%)}
#fit{position:relative;transform-origin:0 0;background:#fff;box-shadow:0 8px 40px rgba(0,0,0,.5)}
#hotlayer{position:absolute;inset:0;z-index:60;pointer-events:none}
#hotlayer .hs{position:absolute;pointer-events:auto;cursor:pointer;border-radius:6px}
#hotlayer .hs:hover{outline:2px solid rgba(14,116,144,.75);background:rgba(14,116,144,.08)}
#topbar{position:fixed;left:0;right:0;top:0;height:40px;background:rgba(15,23,42,.92);color:#E2E8F0;display:flex;align-items:center;gap:10px;padding:0 14px;z-index:90;font-size:13px;border-bottom:1px solid #1E293B}
#topbar .tag{background:#0E7490;border-radius:5px;padding:2px 8px;font-size:12px}
#topbar .dim{color:#64748B;font-size:12px}
#toast{position:fixed;left:50%;bottom:64px;transform:translateX(-50%);background:#0F172A;color:#F8FAFC;border:1px solid #334155;font-size:13px;padding:10px 18px;border-radius:10px;opacity:0;transition:opacity .25s;z-index:99;pointer-events:none;max-width:70vw}
#toast.show{opacity:.97}
#pager{position:fixed;right:14px;top:46px;z-index:91;display:flex;gap:6px;align-items:center}
#pager select{background:#1E293B;color:#E2E8F0;border:1px solid #334155;border-radius:6px;font:12px system-ui;padding:5px 7px}
#pager button{background:#0E7490;border:none;color:#fff;border-radius:6px;font:12px system-ui;padding:6px 11px;cursor:pointer}
#pager button:hover{background:#155E75}
#anno{position:fixed;right:0;top:40px;bottom:0;width:320px;background:rgba(15,23,42,.96);border-left:1px solid #334155;color:#CBD5E1;z-index:89;transform:translateX(100%);transition:transform .25s;padding:14px;overflow:auto}
#anno.open{transform:none}
#anno h3{margin:0 0 10px;font-size:13px;color:#F8FAFC}
#anno li{font-size:12px;line-height:1.55;margin:0 0 8px;list-style:none;border-bottom:1px dashed #1E293B;padding-bottom:8px}
#anno li b{color:#22D3EE;font-weight:600;margin-right:4px}
#annoBtn{position:fixed;right:14px;bottom:14px;z-index:91;background:#334155;border:none;color:#E2E8F0;border-radius:8px;padding:7px 12px;font-size:12px;cursor:pointer}
#hint{position:fixed;left:14px;bottom:14px;z-index:91;color:#64748B;font-size:11px;line-height:1.6}
kbd{background:#1E293B;border:1px solid #334155;border-radius:4px;padding:0 5px;font-size:10px}
"""

TEMPLATE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>%(code)s · %(name)s — 家庭健康档案系统 高保真原型</title>
<link rel="stylesheet" href="prototype.css">
<style>%(css)s</style>
</head>
<body>
<div id="topbar">
  <span class="tag">%(code)s</span>
  <span>%(name)s</span>
  <span class="dim">%(dims)s · 高保真原型（Ardot 导出，含文本层/组件层级）</span>
  <span class="dim" style="margin-left:auto">缩放 <b id="zoomLabel">100%</b></span>
</div>
<div id="stage">
  <div id="scaler"><div id="fit" style="width: %(W)spx; height: %(H)spx">
%(block)s
    <div id="hotlayer"></div>
  </div></div>
</div>
<div id="pager"><button id="prev">◀ 上一页</button><select id="pageSel"></select><button id="next">下一页 ▶</button></div>
<div id="anno"><h3>本页交互说明（%(nhot)s 处）</h3><ul id="annoList"></ul></div>
<button id="annoBtn">交互说明 (I)</button>
<div id="toast"></div>
<div id="hint">滚轮缩放 · 拖动平移 · <kbd>←</kbd><kbd>→</kbd> 翻页 · <kbd>0</kbd> 复位 · <kbd>I</kbd> 交互说明<br>青色描边 = 可点击热区</div>
<script>window.__PAGE__=%(page)s;window.__HOT__=%(hot)s;const MANIFEST=%(manifest)s;</script>
%(runtime)s
</body>
</html>
"""

def fill(tpl, d):
    for k, v in d.items():
        tpl = tpl.replace("%%(%s)s" % k, str(v))
    return tpl

for p in manifest:
    code = p["code"]
    block = open(os.path.join(PAGES_DIR, code + ".html"), encoding="utf-8").read()
    # strip any wrapper if re-run: keep only the extracted root div (starts with <div ... id="3:...)
    m = re.search(r'<div [^>]*\bid="%s"' % re.escape(p["frame_id"]), block)
    if m:
        # find matching close via balanced scan
        depth = 0; i = m.start()
        tag_re = re.compile(r'<(/?)div\b[^>]*>')
        end = None
        while True:
            mm = tag_re.search(block, i)
            if not mm: break
            depth += 1 if mm.group(1) == "" else -1
            if depth == 0:
                end = mm.end(); break
            i = mm.end()
        if end: block = block[m.start():end]
    hs = hot.get(code, [])
    page_html = fill(TEMPLATE, {
        "code": code, "name": p["name"], "css": CSS,
        "W": p["w"], "H": p["h"],
        "dims": "%g×%g" % (p["w"], p["h"]),
        "block": block, "nhot": len(hs),
        "page": json.dumps({"code": code, "name": p["name"], "w": p["w"], "h": p["h"]}, ensure_ascii=False),
        "hot": json.dumps(hs, ensure_ascii=False),
        "manifest": json.dumps(MANIFEST_JS, ensure_ascii=False),
        "runtime": RUNTIME,
    })
    open(os.path.join(PAGES_DIR, code + ".html"), "w", encoding="utf-8").write(page_html)

print("wrapped:", len(manifest))
