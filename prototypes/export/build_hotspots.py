# -*- coding: utf-8 -*-
"""
Regenerate hotspots.json (typed) including toggle tabs.
"""
import json, os, re

BASE = os.path.dirname(os.path.abspath(__file__))

DESKTOP_NAV = {
    "nav-首页概览": "P02", "nav-家庭成员": "P03", "nav-病历档案": "P08",
    "nav-检查指标": "P09", "nav-费用记录": "P11", "nav-保险文件": "P12",
    "nav-附件库": "P13", "nav-AI 问诊": "P15", "nav-复诊提醒": "P16",
    "nav-设置": "P17", "添加资料按钮": "P05",
}
DESKTOP_CODES = {"3:4936": "P01", "3:1": "P02", "3:214": "P03", "3:526": "P04", "3:850": "P05",
 "3:1098": "P06", "3:1416": "P07", "3:1686": "P08", "3:2007": "P09", "3:2371": "P10",
 "3:2650": "P11", "3:3033": "P12", "3:3459": "P13", "3:3805": "P14", "3:4102": "P15",
 "3:4364": "P16", "3:4635": "P17"}

def load(fname):
    roots = {}
    with open(os.path.join(BASE, fname), encoding="utf-8") as f:
        for line in f:
            o = json.loads(line)
            if "_meta" not in o and ";" not in o.get("id", "x"):
                roots[o["id"]] = o
    return roots

roots = {}
roots.update(load("_desktop_raw.jsonl"))
roots.update(load("_mobile_raw.jsonl"))

hot = {}

# ---------- P01 login: enter -> P02
def find_nodes(fid, pred):
    out = []
    def walk(n):
        if pred(n): out.append(n)
        for c in n.get("children", []): walk(c)
    walk(roots[fid])
    return out

p01 = find_nodes("3:4936", lambda n: n.get("type") == "FRAME" and
                 re.search(r'(登录|进入)', n.get("name", "") or "") and
                 not n["id"].startswith(("3:4936",)))
hot["P01"] = [{"node_id": n["id"], "type": "nav", "target": "P02", "label": "登录成功 → P02 首页概览"}
              for n in p01[:1]]
if not hot["P01"]:
    # fallback: the primary button might be unnamed; search for TEXT 登 录
    txt = find_nodes("3:4936", lambda n: n.get("type") == "TEXT" and "登录" in (n.get("characters") or ""))
    hot["P01"] = [{"node_id": txt[0]["id"], "type": "nav", "target": "P02", "label": "登录 → P02 首页概览"}] if txt else []

# ---------- desktop nav on P02..P17
for fid, code in DESKTOP_CODES.items():
    if code == "P01": continue
    rows = hot.get(code, [])
    for n in find_nodes(fid, lambda n: n.get("type") == "FRAME" and n.get("name") in DESKTOP_NAV):
        tgt = DESKTOP_NAV[n["name"]]
        if tgt != code:
            rows.append({"node_id": n["id"], "type": "nav", "target": tgt,
                         "label": "%s → %s" % (n["name"].replace("nav-", ""), tgt)})
    hot[code] = rows

# ---------- desktop page-specific actions
EXTRA = {
    "P02": [("kpi-待核对报告", "action", "点击 → 进入 P06 报告核对（待核对队列）"),
            ("提醒条", "action", "点击提醒条 → P16 复诊提醒 / P12 保险到期"),
            ("btn-viewall", "nav", "P08", "查看全部 → P08 病历档案列表")],
    "P03": [("btn-add", "action", "添加成员 → 打开成员表单弹窗")],
    "P04": [("btn-trend", "nav", "P10", "健康趋势 → P10 指标趋势"),
            ("btn-prep", "nav", "P16", "复诊准备 → P16 复诊提醒")],
    "P05": [("chip-AI 自动识别", "action", "AI 识别模式：上传后自动进入 P06 核对"),
            ("upload", "action", "选择文件 → 批量上传队列（解析只读，不改原件）")],
    "P06": [("btn-all", "action", "全部确认 → 指标/费用入库，跳转 P07 详情")],
    "P08": [("tab-全部", "toggle", None, "分类筛选（静态原型演示态）"),
            ("tab-就诊", "toggle", None, "分类筛选：就诊"),
            ("tab-检查报告", "toggle", None, "分类筛选：检查报告"),
            ("tab-化验", "toggle", None, "分类筛选：化验"),
            ("tab-用药", "toggle", None, "分类筛选：用药"),
            ("tab-疫苗", "toggle", None, "分类筛选：疫苗")],
    "P09": [("search", "action", "指标名搜索过滤（前端即时筛选）")],
}
for code, items in EXTRA.items():
    fid = [k for k, v in DESKTOP_CODES.items() if v == code][0]
    for item in items:
        name, typ = item[0], item[1]
        target = item[2] if typ == "nav" else None
        label = item[3] if typ == "nav" else item[2]
        group = "cat-tabs" if typ == "toggle" else None
        nodes = find_nodes(fid, lambda n: n.get("type") == "FRAME" and n.get("name") == name)
        for n in nodes[:1]:
            hot[code].append({"node_id": n["id"], "type": typ, "target": target,
                              "label": label, "group": group})

# ---------- mobile tabbars
MOBILE = {"3:4988": "P18a", "3:5115": "P18b", "3:5280": "P18c", "3:5408": "P18d",
          "3:5522": "P18e", "3:5624": "P18f", "3:5761": "P18g", "3:5912": "P18h", "3:6042": "P18i"}
TAB_TARGET = {0: "P18a", 1: "P18b", 2: "P18a", 3: "P18e", 4: "P18g"}
TAB_LABEL = {0: "首页 → M02", 1: "档案 → M03", 2: "拍照 → M02b", 3: "问诊 → M15", 4: "我的 → M17"}
for fid, code in MOBILE.items():
    rows = []
    for tb in find_nodes(fid, lambda n: n.get("type") == "FRAME" and n.get("name") == "tabbar"):
        kids = [c for c in tb.get("children", []) if c.get("type") == "FRAME"]
        for i, k in enumerate(kids):
            rows.append({"node_id": k["id"], "type": "nav", "target": TAB_TARGET.get(i),
                         "label": "Tab %s" % TAB_LABEL.get(i, "")})
    # M2 快速拍照 entry on P18a home screen (cam button already covered by tab center)
    if rows: hot[code] = rows

# ---------- P18d segmented tabs (搜索/趋势)
seg = find_nodes("3:5408", lambda n: n.get("type") == "FRAME" and n.get("name") == "tabs")
if seg:
    kids = [c for c in seg[0].get("children", []) if c.get("type") == "FRAME"]
    for i, k in enumerate(kids):
        hot.setdefault("P18d", []).append({"node_id": k["id"], "type": "toggle", "group": "m-search-tabs",
                                           "target": None, "label": "切换：%s" % (k.get("name") or "tab%d" % i)})

json.dump(hot, open(os.path.join(BASE, "hotspots.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print({k: len(v) for k, v in hot.items()})
