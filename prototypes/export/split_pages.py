# -*- coding: utf-8 -*-
"""
Split the Ardot pixel-perfect HTML export into per-page HTML files.
Each page: exact vector/text layers, original canvas coordinates normalized to origin.
Shared CSS + fonts live next to the pages.
"""
import re, os, json, shutil

BASE = os.path.dirname(os.path.abspath(__file__))
SRC_HTML = os.path.join(BASE, "ardot-html", "index.html")
SRC_ASSETS = os.path.join(BASE, "ardot-html", "assets")
PAGES_DIR = os.path.join(BASE, "pages")
if os.path.isdir(PAGES_DIR):
    shutil.rmtree(PAGES_DIR)
os.makedirs(PAGES_DIR)

doc = open(SRC_HTML, encoding="utf-8").read()

styles = re.findall(r'<style>(.*?)</style>', doc, re.S)
css_layer = styles[1]                       # full layer/class system incl. transforms
ff_block = styles[2] if len(styles) > 2 else ""
if "@font-face" not in ff_block:
    ff_block = "\n".join(re.findall(r'@font-face\{[^}]*\}', doc))

PAGES = [
    ("3:4936", "P01", "登录"),
    ("3:1",    "P02", "首页概览"),
    ("3:214",  "P03", "家庭成员"),
    ("3:526",  "P04", "成员详情"),
    ("3:850",  "P05", "添加资料-上传"),
    ("3:1098", "P06", "报告核对"),
    ("3:1416", "P07", "病历详情"),
    ("3:1686", "P08", "病历档案列表"),
    ("3:2007", "P09", "检查指标库"),
    ("3:2371", "P10", "指标趋势"),
    ("3:2650", "P11", "费用记录"),
    ("3:3033", "P12", "保险文件"),
    ("3:3459", "P13", "附件库"),
    ("3:3805", "P14", "全局搜索结果"),
    ("3:4102", "P15", "AI 问诊"),
    ("3:4364", "P16", "复诊提醒"),
    ("3:4635", "P17", "设置"),
    ("3:4988", "P18a", "移动端-首页+快速拍照"),
    ("3:5115", "P18b", "移动端-档案与上传"),
    ("3:5280", "P18c", "移动端-详情与核对"),
    ("3:5408", "P18d", "移动端-搜索与趋势"),
    ("3:5522", "P18e", "移动端-问诊与提醒"),
    ("3:5624", "P18f", "移动端-成员与费用"),
    ("3:5761", "P18g", "移动端-保险与我的"),
    ("3:5912", "P18h", "移动端-成员与指标库"),
    ("3:6042", "P18i", "移动端-附件与登录"),
]

clsmap = {}
for m in re.finditer(r'\.((?:layer|bg|div|root)[\w-]*)\s*\{([^}]*)\}', css_layer):
    clsmap[m.group(1)] = clsmap.get(m.group(1), "") + m.group(2)

tag_re = re.compile(r'<(/?)div\b[^>]*>')

def extract_block(start):
    depth = 0
    i = start
    while True:
        m = tag_re.search(doc, i)
        if not m:
            raise RuntimeError("unbalanced div from %d" % start)
        if m.group(1) == "":
            depth += 1
        else:
            depth -= 1
            if depth == 0:
                return doc[start:m.end()]
        i = m.end()

def frame_size(tag):
    mc = re.search(r'class="([^"]*)"', tag)
    classes = mc.group(1).split() if mc else []
    w = h = None
    for c in classes:
        body = clsmap.get(c, "")
        mw = re.search(r'(?<![-\w])width:\s*([\d.]+)px', body)
        mh = re.search(r'(?<![-\w])height:\s*([\d.]+)px', body)
        if mw: w = float(mw.group(1))
        if mh: h = float(mh.group(1))
    return w, h

manifest = []
for fid, code, name in PAGES:
    m = re.search(r'<div [^>]*\bid="%s" data-name="[^"]*"' % re.escape(fid), doc)
    if not m:
        print("NOT FOUND", fid, code)
        continue
    block = extract_block(m.start())
    tag = block[:block.find('>') + 1]
    w, h = frame_size(tag)
    if w is None:  # inline-styled frame (e.g. P01)
        mi = re.search(r'width:\s*([\d.]+)px', tag); mh = re.search(r'height:\s*([\d.]+)px', tag)
        if mi: w = float(mi.group(1))
        if mh: h = float(mh.group(1))
    if 'style="' in tag:
        def fix(mm):
            s = mm.group(1)
            s = re.sub(r'position:\s*[^;]+;?', '', s)
            s = re.sub(r'(left|top)\s*:\s*[^;]+;?', '', s)
            s = re.sub(r'transform\s*:\s*[^;]+;?', '', s)
            return 'style="position:absolute;left:0;top:0;transform:none!important;' + s.strip() + '"'
        new_open = re.sub(r'style="([^"]*)"', fix, tag, count=1)
    else:
        new_open = tag[:-1] + ' style="position:absolute;left:0;top:0;transform:none!important">'
    block = new_open + block[len(tag):]
    manifest.append({"code": code, "name": name, "frame_id": fid,
                     "file": "pages/%s.html" % code, "w": w, "h": h})
    open(os.path.join(PAGES_DIR, "%s.html" % code), "w", encoding="utf-8").write(block)

# shared css (fonts + layer system); rewrite asset urls relative to pages/
shutil.copytree(SRC_ASSETS, os.path.join(PAGES_DIR, "assets"))
open(os.path.join(PAGES_DIR, "prototype.css"), "w", encoding="utf-8").write(ff_block + "\n" + css_layer)

json.dump({"source_file": "761834953455553",
           "ardot_url": "https://ardot.tencent.com/file/761834953455553",
           "pages": manifest},
          open(os.path.join(BASE, "manifest.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("split ok:", len(manifest))
for it in manifest:
    print(it["code"], it["w"], it["h"], os.path.getsize(os.path.join(PAGES_DIR, it['code'] + '.html')))
