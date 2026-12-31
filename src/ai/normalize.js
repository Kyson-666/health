'use strict';
/**
 * 归一器与幻觉防线（v2 §6.3，逐条实现，不可只写文档）。
 *
 * 1. indicator_id：字典 name_std / aliases 精确或包含匹配优先，模型给的 std_name 兜底；均失败 → NULL（进「待归一」）
 * 2. value_num / value_text：能解析出数值 → value_num；定性（阴性/阳性/±）或区间（3.5-9.5）→ value_text，value_num=NULL
 * 3. ref_low / ref_high / ref_text：解析 ref（208-428、0-3.12、≤40、≥10）
 * 4. flag：value_num 与参考范围比较；报告自带 ↑/↓/H/L 标记优先，冲突时以报告标记为准并写 abnormal_note
 * 5. span 校验：raw_name 与 value 必须能在该页转录文本中定位（允许去空格、全角/半角归一）；失败 → confidence 置 0.3 + needs_review
 * 6. 数值一致性：value_num 的字符串形式必须在转录文本中出现，否则同样降级
 * 7. 置信度分档：≥0.85 绿 / 0.6–0.85 黄 / <0.6 红；统计写入 draft.stats
 * 8. 响应级结构错误（非 JSON / 非对象 / 缺 items / 缺 title）由 extract.js 抛错 → 任务 failed，不写业务表
 *    （条目级必填字段缺失按第 5 条降级为低置信待确认，不整体失败）
 */
const config = require('../config');
const { validateAmounts } = require('../util/amount');

const FLAGS = ['normal', 'high', 'low', 'abnormal_text'];
const GREEN = 0.85;
const YELLOW = 0.6;
const DOWNGRADE_CONFIDENCE = 0.3;

const str = (v, max) => String(v ?? '').trim().slice(0, max);
const dateStr = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '').trim()) ? String(v).trim() : '');
const bandOf = (c) => (c >= GREEN ? 'green' : c >= YELLOW ? 'yellow' : 'red');

/* ------------------------------ 文本归一与定位 ------------------------------ */

/** 归一（NFKC 全角→半角 + 去空白 + 小写）并保留「归一后下标 → 原文下标」映射 */
function buildPageIndex(text) {
  const src = String(text ?? '');
  let norm = '';
  const map = [];
  for (let i = 0; i < src.length; i++) {
    const n = src[i].normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    for (let k = 0; k < n.length; k++) { norm += n[k]; map.push(i); }
  }
  return { src, norm, map };
}

/**
 * 在已建索引的页文本中定位 needle；数值型 needle 要求左右不接数字/小数点（防「458」命中「14589」）。
 * @returns {{start:number, end:number}|null} 原文下标区间
 */
function locateIn(idx, needle) {
  if (!idx) return null;
  const target = String(needle ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  if (!target) return null;
  const numeric = /^[0-9.]+$/.test(target);
  let from = 0;
  for (;;) {
    const i = idx.norm.indexOf(target, from);
    if (i < 0) return null;
    if (numeric) {
      const before = i > 0 ? idx.norm[i - 1] : '';
      const after = i + target.length < idx.norm.length ? idx.norm[i + target.length] : '';
      if (/[0-9.]/.test(before) || /[0-9.]/.test(after)) { from = i + 1; continue; }
    }
    return { start: idx.map[i], end: idx.map[i + target.length - 1] + 1 };
  }
}

/* ------------------------------ 字典匹配 ------------------------------ */

/**
 * 名称归一（NFKC + 小写 + 去标点空白）+ 中文同义写法映射。
 *
 * 同义映射原因：中文检验报告里「百分数 / 百分率 / 比率 / 百分比」是同一概念的不同写法
 * （如「中性粒细胞百分数」＝「中性粒细胞百分比」＝「中性粒细胞比率」），不归一会导致
 * 包含/精确匹配落空、本可命中的指标进「待归一」。统一映射到「百分比」后再比对：
 * - 只替换这三个等价后缀，「百分比」本身不变；
 * - 词典侧（name_std / aliases）与 raw_name 走同一函数，双侧口径一致；
 * - 不影响 span 定位（locateIn/buildPageIndex 用原文归一，不经过本函数）。
 */
function normalizeName(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\s\u3000()（）[\]【】{}<>《》·・,，.。:：;；\-—_\/\\'"“”‘’%％]+/g, '')
    .replace(/百分数/g, '百分比')
    .replace(/百分率/g, '百分比')
    .replace(/比率/g, '百分比');
}

/** 包含匹配（needle 至少 2 字；纯 ASCII 短词要求边界，避免 K 命中 K+、Ca 命中 card） */
function containsOk(hay, needle) {
  if (!hay || !needle) return false;
  if (needle.length < 2 || hay.length < 2) return false;
  const i = hay.indexOf(needle);
  if (i < 0) return false;
  if (/^[a-z0-9]+$/.test(needle) && needle.length <= 4) {
    const before = i > 0 ? hay[i - 1] : '';
    const after = i + needle.length < hay.length ? hay[i + needle.length] : '';
    if (/[a-z0-9]/.test(before) || /[a-z0-9]/.test(after)) return false;
  }
  return true;
}

/**
 * 指标字典匹配：精确（name_std）> 精确（alias）> 包含；raw_name 全不中再用模型给的 std_name 兜底。
 * @param {Array<{id:number, name_std:string, aliases:string[]}>} dict
 * @returns {{indicator_id:number|null, indicator_name:string|null, match:'exact'|'alias'|'contains'|'std_name'|null}}
 */
function matchIndicator(dict, rawName, stdName) {
  const collect = (query) => {
    const q = normalizeName(query);
    const out = [];
    if (!q) return out;
    for (const d of dict || []) {
      const std = normalizeName(d.name_std);
      const aliases = (d.aliases || []).map(normalizeName);
      if (std && std === q) { out.push({ d, score: 1000 + std.length, how: 'exact' }); continue; }
      const aliasHit = aliases.find((a) => a && a === q);
      if (aliasHit) { out.push({ d, score: 900 + aliasHit.length, how: 'alias' }); continue; }
      let best = null;
      for (const n of [std, ...aliases]) {
        if (!n) continue;
        let cand = null;
        if (containsOk(n, q)) cand = { d, score: 500 + Math.min(n.length, q.length), how: 'contains' };
        else if (containsOk(q, n)) cand = { d, score: 400 + Math.min(n.length, q.length), how: 'contains' };
        if (cand && (!best || cand.score > best.score)) best = cand;
      }
      if (best) out.push(best);
    }
    return out;
  };

  let cands = collect(rawName);
  let via = 'raw';
  if (!cands.length && stdName) { cands = collect(stdName); via = 'std_name'; }
  if (!cands.length) return { indicator_id: null, indicator_name: null, match: null };
  cands.sort((a, b) => b.score - a.score || Number(a.d.id) - Number(b.d.id));
  const best = cands[0];
  return {
    indicator_id: Number(best.d.id),
    indicator_name: best.d.name_std,
    match: via === 'std_name' ? 'std_name' : best.how,
  };
}

/* ------------------------------ 数值 / 参考范围 / flag ------------------------------ */

const RANGE_RE = /^([+-]?\d+(?:\.\d+)?)\s*[-~–—至到]\s*([+-]?\d+(?:\.\d+)?)$/;
const NUM_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

/** 去掉值里带的报告标记（↑ ↓ H L 偏高 偏低），便于数值解析 */
function stripMarkers(s) {
  return String(s ?? '')
    .replace(/[↑↓]/g, ' ')
    .replace(/偏高|偏低/g, ' ')
    .replace(/(^|[^A-Za-z0-9])[HL](?=$|[^A-Za-z0-9])/g, '$1 ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 解析结果值：数值 → value_num；定性 / 区间 → value_text */
function parseValue(raw) {
  const original = String(raw ?? '').trim();
  const s = stripMarkers(original);
  if (!s) return { value_num: null, value_text: original };
  if (RANGE_RE.test(s)) return { value_num: null, value_text: s };
  if (NUM_RE.test(s)) return { value_num: Number(s.replace(/,/g, '')), value_text: '' };
  return { value_num: null, value_text: s };
}

/** 解析参考范围：208-428 / 0-3.12 / ≤40 / ≥10；无法解析只留 ref_text */
function parseRef(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { ref_low: null, ref_high: null, ref_text: '' };
  const range = RANGE_RE.exec(s);
  if (range) return { ref_low: Number(range[1]), ref_high: Number(range[2]), ref_text: s };
  const upper = /^[≤<]=?\s*([+-]?\d+(?:\.\d+)?)$/.exec(s);
  if (upper) return { ref_low: null, ref_high: Number(upper[1]), ref_text: s };
  const lower = /^[≥>]=?\s*([+-]?\d+(?:\.\d+)?)$/.exec(s);
  if (lower) return { ref_low: Number(lower[1]), ref_high: null, ref_text: s };
  return { ref_low: null, ref_high: null, ref_text: s };
}

function mapFlagText(v) {
  const t = String(v ?? '').trim();
  if (!t) return null;
  if (/^(↑|h|high|偏高|高)$/i.test(t)) return 'high';
  if (/^(↓|l|low|偏低|低)$/i.test(t)) return 'low';
  if (/^(异常|阳性|弱阳性|±|abnormal_text|abnormal)$/i.test(t)) return 'abnormal_text';
  return null;   // normal / 空 / 未知 → 不作为「报告自带标记」
}

function markerInValue(v) {
  const s = String(v ?? '');
  if (/↑|偏高/.test(s)) return 'high';
  if (/↓|偏低/.test(s)) return 'low';
  if (/(^|[^A-Za-z0-9])H(?=$|[^A-Za-z0-9])/.test(s)) return 'high';
  if (/(^|[^A-Za-z0-9])L(?=$|[^A-Za-z0-9])/.test(s)) return 'low';
  return null;
}

/** 报告自带标记（模型 flag 字段优先，其次值里带的 ↑/↓/H/L） */
function parseReportFlag(flagRaw, valueRaw) {
  return mapFlagText(flagRaw) || markerInValue(valueRaw);
}

/** 按数值与参考范围计算 flag；定性结果按阴阳判断 */
function computeFlag(valueNum, refLow, refHigh, valueText) {
  if (valueNum === null || valueNum === undefined) {
    const t = String(valueText || '');
    if (/(阳性|弱阳|±|检出|异常)/.test(t) && !/(阴性|未检出|未见)/.test(t)) return 'abnormal_text';
    return 'normal';
  }
  if (refLow !== null && refLow !== undefined && valueNum < refLow) return 'low';
  if (refHigh !== null && refHigh !== undefined && valueNum > refHigh) return 'high';
  return 'normal';
}

/* ------------------------------ 单条归一 ------------------------------ */

function locateValue(idx, valueRaw, valueNum) {
  const tries = [];
  if (valueRaw) tries.push(valueRaw);
  const stripped = stripMarkers(valueRaw);
  if (stripped && stripped !== valueRaw) tries.push(stripped);
  if (valueNum !== null && valueNum !== undefined) tries.push(String(valueNum));
  for (const t of tries) {
    const pos = locateIn(idx, t);
    if (pos) return pos;
  }
  return null;
}

/**
 * 归一单条 item 并跑幻觉防线。
 * @param {object} raw 模型给的原始条目
 * @param {Map<number, ReturnType<typeof buildPageIndex>>} pageIdx 页码 → 页文本索引
 * @param {Array} dict 指标字典
 * @param {string} reportDate 建议的报告日期（取病历草稿的 visit_date）
 */
function normalizeItem(raw, pageIdx, dict, reportDate) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const issues = [];

  const rawName = str(src.raw_name, 200);
  const valueRaw = src.value === undefined || src.value === null ? '' : String(src.value).trim();
  if (!rawName) issues.push('missing_fields:raw_name');
  if (!valueRaw) issues.push('missing_fields:value');

  const pageNum = Number(src.page);
  const page = Number.isInteger(pageNum) ? pageNum : null;
  if (page === null) issues.push('missing_fields:page');

  let confidence = Number(src.confidence);
  if (!Number.isFinite(confidence)) { issues.push('missing_fields:confidence'); confidence = 0; }
  confidence = Math.min(Math.max(confidence, 0), 1);

  const match = matchIndicator(dict, rawName, str(src.std_name, 100));
  const val = parseValue(valueRaw);
  const ref = parseRef(src.ref);
  const computed = computeFlag(val.value_num, ref.ref_low, ref.ref_high, val.value_text);
  const reportFlag = parseReportFlag(src.flag, valueRaw);

  let flag = computed;
  let abnormalNote = str(src.abnormal_note, 500);
  if (reportFlag) {
    flag = reportFlag;
    if (reportFlag !== computed) {
      const note = `报告标记（${reportFlag}）与参考范围判定（${computed}）不一致，以报告标记为准`;
      abnormalNote = abnormalNote ? `${abnormalNote}；${note}` : note;
    }
  }

  // 防线 5：span 校验（raw_name 与 value 都必须能在该页转录文本中定位）
  const idx = page === null ? null : pageIdx.get(page);
  let span = null;
  let spanOk = false;
  if (!idx) {
    issues.push('span_not_found:page');
  } else {
    const namePos = rawName ? locateIn(idx, rawName) : null;
    const valuePos = valueRaw ? locateValue(idx, valueRaw, val.value_num) : null;
    if (namePos && valuePos) {
      spanOk = true;
      span = { page, start: Math.min(namePos.start, valuePos.start), end: Math.max(namePos.end, valuePos.end) };
    } else {
      issues.push(namePos ? 'span_not_found:value' : 'span_not_found:raw_name');
    }
  }

  // 防线 6：数值一致性（value_num 的字符串形式必须在转录文本中出现）
  let valueChecked = false;
  let valueConsistent = true;
  if (val.value_num !== null) {
    valueChecked = true;
    if (!locateIn(idx, String(val.value_num))) { valueConsistent = false; issues.push('value_not_in_text'); }
  }

  const downgraded = issues.length > 0;
  if (downgraded) confidence = DOWNGRADE_CONFIDENCE;

  return {
    raw_name: rawName,
    std_name: str(src.std_name, 100),
    indicator_id: match.indicator_id,
    indicator_name: match.indicator_name,
    match: match.match,
    value: valueRaw,
    value_num: val.value_num,
    value_text: val.value_text,
    unit: str(src.unit, 50),
    ref: str(src.ref, 200),
    ref_low: ref.ref_low,
    ref_high: ref.ref_high,
    ref_text: ref.ref_text,
    flag,
    computed_flag: computed,
    report_flag: reportFlag,
    abnormal_note: abnormalNote,
    page,
    span,
    confidence,
    band: bandOf(confidence),
    needs_review: downgraded || confidence < YELLOW,
    issues,
    span_ok: spanOk,
    value_checked: valueChecked,
    value_consistent: valueConsistent,
    report_date: reportDate || '',
  };
}

/* ------------------------------ 病历草稿 / 费用 / 统计 ------------------------------ */

function mapCategory(raw) {
  const s = String(raw || '');
  if (/用药|处方/.test(s)) return '用药记录';
  if (/手术/.test(s)) return '手术记录';
  if (/疫苗|接种/.test(s)) return '疫苗接种';
  if (/体检/.test(s)) return '体检报告';
  if (/检查|报告|影像|超声|CT|MR|X光|钼靶|病理|检验/.test(s)) return '检查报告';
  if (/诊断|分析/.test(s)) return '诊断分析';
  return '就诊记录';
}

function sanitizeRecord(parsed) {
  const g = (k, max) => str(parsed[k], max);
  const category = g('category', 20);
  return {
    member_name: g('member_name', 50),
    category: config.CATEGORIES.includes(category) ? category : mapCategory(category),
    title: g('title', 200),
    exam_item: g('exam_item', 100),
    visit_date: dateStr(parsed.visit_date),
    hospital: g('hospital', 100),
    department: g('department', 100),
    doctor: g('doctor', 50),
    chief_complaint: g('chief_complaint', 2000),
    findings: g('findings', 20000),
    diagnosis: g('diagnosis', 4000),
    treatment: g('treatment', 4000),
    notes: g('notes', 10000),
    next_visit_date: dateStr(parsed.next_visit_date),
    abnormal_summary: g('abnormal_summary', 2000),
  };
}

/** cost：{total, insurance, self} → 金额三件套（服务端校验 total = insurance + self，容差 0.01） */
function normalizeCost(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  const total = num(raw.total ?? raw.amount_total);
  const insurance = num(raw.insurance ?? raw.amount_insurance);
  const self = num(raw.self ?? raw.amount_self);
  if (total === null && insurance === null && self === null) return null;
  const amounts = validateAmounts({
    amount_total: total ?? 0,
    amount_insurance: insurance ?? 0,
    amount_self: self ?? 0,
  });
  const category = String(raw.category || '').trim();
  return {
    amount_total: amounts.ok ? amounts.total : (total ?? 0),
    amount_insurance: amounts.ok ? amounts.insurance : (insurance ?? 0),
    amount_self: amounts.ok ? amounts.self : (self ?? 0),
    item: str(raw.item, 200),
    hospital: str(raw.hospital, 100),
    pay_date: dateStr(raw.pay_date),
    category: config.COST_CATEGORIES.includes(category) ? category : '检查',
    valid: !!amounts.ok,
    error: amounts.ok ? '' : String(amounts.error || '金额不一致'),
  };
}

function buildStats(items) {
  const stats = {
    items_total: items.length,
    matched: 0,
    unmatched: 0,
    span_ok: 0,
    span_failed: 0,
    value_checked: 0,
    value_inconsistent: 0,
    missing_fields: 0,
    needs_review: 0,
    confidence: { green: 0, yellow: 0, red: 0 },
    avg_confidence: null,
  };
  let sum = 0;
  for (const it of items) {
    if (it.indicator_id) stats.matched++; else stats.unmatched++;
    if (it.span_ok) stats.span_ok++; else stats.span_failed++;
    if (it.value_checked) stats.value_checked++;
    if (!it.value_consistent) stats.value_inconsistent++;
    if (it.issues.some((s) => s.startsWith('missing_fields'))) stats.missing_fields++;
    if (it.needs_review) stats.needs_review++;
    stats.confidence[it.band]++;
    sum += it.confidence;
  }
  if (items.length) stats.avg_confidence = Math.round((sum / items.length) * 100) / 100;
  return stats;
}

/**
 * 归一整份抽取结果。
 * @param {{parsed:object, pages:Array<{page:number, text:string}>, dictionary:Array}} o
 * @returns {{record:object, items:Array, cost:object|null, stats:object, confidence:number|null}}
 */
function normalizeExtraction(o = {}) {
  const parsed = o.parsed && typeof o.parsed === 'object' ? o.parsed : {};
  const pages = Array.isArray(o.pages) ? o.pages : [];
  const dict = Array.isArray(o.dictionary) ? o.dictionary : [];

  const pageIdx = new Map();
  for (const p of pages) {
    const n = Number(p && p.page);
    if (Number.isInteger(n) && !pageIdx.has(n)) pageIdx.set(n, buildPageIndex(p && p.text));
  }

  const record = sanitizeRecord(parsed);
  const items = (Array.isArray(parsed.items) ? parsed.items : []).map((it) => normalizeItem(it, pageIdx, dict, record.visit_date));
  const cost = normalizeCost(parsed.cost);
  const stats = buildStats(items);
  return { record, items, cost, stats, confidence: stats.avg_confidence };
}

module.exports = {
  FLAGS,
  GREEN,
  YELLOW,
  DOWNGRADE_CONFIDENCE,
  buildPageIndex,
  locateIn,
  normalizeName,
  matchIndicator,
  parseValue,
  parseRef,
  parseReportFlag,
  computeFlag,
  bandOf,
  normalizeItem,
  normalizeCost,
  normalizeExtraction,
};
