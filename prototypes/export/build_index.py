# -*- coding: utf-8 -*-
"""Build pages/index.html — shell viewer: sidebar page list + iframe."""
import json, os

BASE = os.path.dirname(os.path.abspath(__file__))
manifest = json.load(open(os.path.join(BASE, "manifest.json"), encoding="utf-8"))
hot = json.load(open(os.path.join(BASE, "hotspots.json"), encoding="utf-8"))
pages = manifest["pages"]

desktop = [p for p in pages if not p["code"].startswith("P18")]
mobile = [p for p in pages if p["code"].startswith("P18")]

def rows(plist):
    out = []
    for p in plist:
        n = len(hot.get(p["code"], []))
        out.append('<a class="item" href="javascript:void 0" data-code="{code}"><b>{code}</b><span>{name}</span><em>{n} 热区</em></a>'.format(code=p["code"], name=p["name"], n=n))
    return "\n".join(out)

TPL = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>家庭健康档案系统 · 高保真原型浏览器</title>
<style>
:root{--bg:#0F172A;--panel:#111C30;--line:#1E293B;--txt:#E2E8F0;--dim:#7C8DA6;--accent:#0E7490;--cyan:#22D3EE}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:var(--bg);color:var(--txt);font-family:system-ui,"Microsoft YaHei",sans-serif}
#app{display:flex;height:100vh}
#side{width:292px;min-width:292px;border-right:1px solid var(--line);display:flex;flex-direction:column;background:var(--panel)}
#side header{padding:16px 16px 10px;border-bottom:1px solid var(--line)}
#side h1{margin:0;font-size:15px}
#side .sub{margin-top:5px;color:var(--dim);font-size:11.5px;line-height:1.55}
#side .sub a{color:var(--cyan);text-decoration:none}
#list{flex:1;overflow:auto;padding:8px}
.grp{color:var(--dim);font-size:11px;margin:12px 8px 6px;letter-spacing:.05em}
.item{display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:8px;color:var(--txt);text-decoration:none;font-size:12.5px}
.item:hover{background:#16233C}
.item.active{background:var(--accent)}
.item b{font-weight:600;font-size:11.5px;color:var(--cyan);min-width:36px}
.item.active b{color:#fff}
.item span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item em{font-style:normal;color:var(--dim);font-size:10.5px}
#side footer{padding:10px 14px;border-top:1px solid var(--line);font-size:11px;color:var(--dim);line-height:1.8}
#side footer a{color:var(--cyan);text-decoration:none}
#view{flex:1;position:relative}
#view iframe{width:100%;height:100%;border:0;background:var(--bg)}
#empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--dim);font-size:13px;flex-direction:column;gap:10px}
#empty .keys{font-size:11.5px;color:#526179;line-height:2}
kbd{background:#1E293B;border:1px solid #334155;border-radius:4px;padding:0 5px;font-size:10.5px}
</style>
</head>
<body>
<div id="app">
  <nav id="side">
    <header>
      <h1>家庭健康档案系统 · 高保真原型</h1>
      <div class="sub">Ardot 像素级导出，含文本层与组件层级，附交互热区。<br>源文件（可编辑）：<a href="https://ardot.tencent.com/file/761834953455553" target="_blank">ardot.tencent.com/file/761834953455553</a></div>
    </header>
    <div id="list">
      <div class="grp">@@G0@@（@@N0@@ 页）</div>@@R0@@
      <div class="grp">@@G1@@（@@N1@@ 板 / 18 屏）</div>@@R1@@
    </div>
    <footer>
      结构化数据：<a href="../json/pages-index.json" target="_blank">pages-index.json</a> ·
      <a href="../json/text-layer.json" target="_blank">text-layer.json（@@NTXT@@ 文本节点）</a><br>
      每页节点树：<code>json/desktop|mobile/*.json</code> · 原始全量：<code>_desktop_raw.jsonl</code>
    </footer>
  </nav>
  <main id="view">
    <div id="empty">
      <div>从左侧选择页面开始浏览（共 @@NP@@ 页，@@NH@@ 个交互热区）</div>
      <div class="keys">翻页 <kbd>←</kbd><kbd>→</kbd> · 交互说明 <kbd>I</kbd> · 复位缩放 <kbd>0</kbd> · 青色描边 = 可点击</div>
    </div>
    <iframe id="frame" style="display:none"></iframe>
  </main>
</div>
<script>
const items = document.querySelectorAll('.item');
const frame = document.getElementById('frame');
const empty = document.getElementById('empty');
function open(code){
  frame.src = code + '.html';
  frame.style.display = 'block'; empty.style.display = 'none';
  items.forEach(a => a.classList.toggle('active', a.dataset.code === code));
}
items.forEach(a => a.onclick = () => open(a.dataset.code));
open('@@FIRST@@');
</script>
</body>
</html>
"""

txt_nodes = len(json.load(open(os.path.join(BASE, "json", "text-layer.json"), encoding="utf-8")))
data = {
    "@@G0@@": "桌面端", "@@R0@@": rows(desktop), "@@N0@@": len(desktop),
    "@@G1@@": "移动端画板", "@@R1@@": rows(mobile), "@@N1@@": len(mobile),
    "@@NP@@": len(pages), "@@NH@@": sum(len(v) for v in hot.values()),
    "@@NTXT@@": txt_nodes, "@@FIRST@@": "P02",
}
html = TPL
for k, v in data.items():
    html = html.replace(k, str(v))
open(os.path.join(BASE, "pages", "index.html"), "w", encoding="utf-8").write(html)
print("index written,", len(html), "bytes")
