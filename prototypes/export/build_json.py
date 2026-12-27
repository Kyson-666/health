# -*- coding: utf-8 -*-
"""
Build prototype JSON exports from Ardot node-tree JSONL.
Outputs:
  json/pages-index.json         page list with frame ids + preview files
  json/desktop/Pxx-*.json       per-page full node tree (layers + text layer)
  json/mobile/Pxx*-*.json       per-page (mobile boards)
  json/text-layer.json          flat text annotation table (per page, node id, characters)
Node tree already contains: id/type/name/characters/layout/gap/padding/fills/strokes/
cornerRadius/effects/fontName/fontSize/lineHeight/textAlign/x/y/width/height/children.
"""
import json, re, os, unicodedata

BASE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(BASE, "json")
os.makedirs(os.path.join(OUT, "desktop"), exist_ok=True)
os.makedirs(os.path.join(OUT, "mobile"), exist_ok=True)

PAGES = [
    # (frame_id, code, name, kind)
    ("3:4936", "P01", "登录", "desktop"),
    ("3:1",    "P02", "首页概览", "desktop"),
    ("3:214",  "P03", "家庭成员", "desktop"),
    ("3:526",  "P04", "成员详情", "desktop"),
    ("3:850",  "P05", "添加资料-上传", "desktop"),
    ("3:1098", "P06", "报告核对", "desktop"),
    ("3:1416", "P07", "病历详情", "desktop"),
    ("3:1686", "P08", "病历档案列表", "desktop"),
    ("3:2007", "P09", "检查指标库", "desktop"),
    ("3:2371", "P10", "指标趋势", "desktop"),
    ("3:2650", "P11", "费用记录", "desktop"),
    ("3:3033", "P12", "保险文件", "desktop"),
    ("3:3459", "P13", "附件库", "desktop"),
    ("3:3805", "P14", "全局搜索结果", "desktop"),
    ("3:4102", "P15", "AI 问诊", "desktop"),
    ("3:4364", "P16", "复诊提醒", "desktop"),
    ("3:4635", "P17", "设置", "desktop"),
    ("3:4988", "P18a", "移动端-首页+快速拍照", "mobile"),
    ("3:5115", "P18b", "移动端-档案与上传", "mobile"),
    ("3:5280", "P18c", "移动端-详情与核对", "mobile"),
    ("3:5408", "P18d", "移动端-搜索与趋势", "mobile"),
    ("3:5522", "P18e", "移动端-问诊与提醒", "mobile"),
    ("3:5624", "P18f", "移动端-成员与费用", "mobile"),
    ("3:5761", "P18g", "移动端-保险与我的", "mobile"),
    ("3:5912", "P18h", "移动端-成员与指标库", "mobile"),
    ("3:6042", "P18i", "移动端-附件与登录", "mobile"),
]

def load(fname):
    roots = {}
    with open(os.path.join(BASE, fname), encoding="utf-8") as f:
        for line in f:
            obj = json.loads(line)
            if "_meta" in obj:
                continue
            if "id" in obj and ";" not in obj["id"]:
                roots[obj["id"]] = obj
    return roots

roots = {}
roots.update(load("_desktop_raw.jsonl"))
roots.update(load("_mobile_raw.jsonl"))
print("loaded roots:", len(roots))

def count_stats(node):
    stats = {"nodes": 0, "texts": 0, "frames": 0}
    def walk(n):
        stats["nodes"] += 1
        t = n.get("type")
        if t == "TEXT": stats["texts"] += 1
        if t == "FRAME": stats["frames"] += 1
        for c in n.get("children", []): walk(c)
    walk(node)
    return stats

index = []
text_layer = []

def collect_texts(page_code, node, depth=0, path=""):
    name = node.get("name", "")
    p = path + "/" + (name or node.get("type", ""))
    if node.get("type") == "TEXT" and node.get("characters"):
        text_layer.append({
            "page": page_code,
            "node_id": node.get("id"),
            "depth": depth,
            "path": p,
            "characters": node["characters"],
            "font_size": node.get("fontSize"),
            "font_name": (node.get("fontName") or {}).get("family") if isinstance(node.get("fontName"), dict) else node.get("fontName"),
            "x": node.get("x"), "y": node.get("y"),
            "width": node.get("width"), "height": node.get("height"),
        })
    for c in node.get("children", []):
        collect_texts(page_code, c, depth + 1, p)

def sanitize(s):
    s = unicodedata.normalize("NFC", s)
    return re.sub(r'[\\/:*?"<>|·\s]+', "-", s).strip("-")

for fid, code, name, kind in PAGES:
    node = roots.get(fid)
    if not node:
        print("MISSING", fid, code); continue
    stats = count_stats(node)
    fname = f"{code}-{sanitize(name)}.json"
    with open(os.path.join(OUT, kind, fname), "w", encoding="utf-8") as f:
        json.dump(node, f, ensure_ascii=False, indent=1)
    collect_texts(code, node)
    index.append({
        "code": code, "name": name, "frame_id": fid, "kind": kind,
        "width": node.get("width"), "height": node.get("height"),
        "file": f"{kind}/{fname}", **stats,
    })

with open(os.path.join(OUT, "pages-index.json"), "w", encoding="utf-8") as f:
    json.dump({"source": "ardot:761834953455553", "pages": index}, f, ensure_ascii=False, indent=1)
with open(os.path.join(OUT, "text-layer.json"), "w", encoding="utf-8") as f:
    json.dump(text_layer, f, ensure_ascii=False, indent=1)

print("pages exported:", len(index), "| text nodes:", len(text_layer))
for it in index:
    print(f'{it["code"]:6} {it["name"]:18} nodes={it["nodes"]:5} texts={it["texts"]:4}')
