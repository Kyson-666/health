/**
 * 展示格式化：金额、日期、相对时间、字节、百分比。
 * 全部纯函数，无副作用；空值统一返回 '—'（日期返回 ''）。
 */

const DASH = '—';

/** 金额：money(1286) → '¥1,286'；money(1286, {space:true}) → '¥ 1,286' */
export function money(v, { space = false, decimals = 0 } = {}) {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return DASH;
  const s = n.toLocaleString('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return `¥${space ? ' ' : ''}${s}`;
}

/** 数字（千分位） */
export function num(v, decimals = 0) {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return DASH;
  return n.toLocaleString('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** 日期：'2026-12-20 08:00:00' / '2026-12-20' → '2026-12-20'；空 → '' */
export function date(s) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s ?? '').trim());
  return m ? m[1] : '';
}

/** 日期时间：'2026-12-20 08:00:00' → '2026-12-20 08:00' */
export function dateTime(s) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(String(s ?? '').trim());
  return m ? `${m[1]} ${m[2]}` : date(s);
}

/** 月份标签：'2026-07' → '7月' */
export function monthLabel(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym ?? '').trim());
  return m ? `${Number(m[2])}月` : String(ym ?? '');
}

/** 相对时间：'刚刚' / '5 分钟前' / '3 小时前' / '2 天前' / '2026-12-20' */
export function relTime(s, now = Date.now()) {
  const raw = String(s ?? '').trim();
  if (!raw) return '';
  const t = new Date(raw.replace(' ', 'T')).getTime();
  if (!Number.isFinite(t)) return date(raw);
  const diff = Math.floor((now - t) / 1000);
  if (diff < 0) return date(raw);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  return date(raw);
}

/** 字节：bytes(13002342) → '12.4 MB'；bytes(880640) → '860 KB' */
export function bytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return DASH;
  if (v < 1024) return `${Math.round(v)} B`;
  if (v < 1024 * 1024) return `${Math.round(v / 1024)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 百分比：percent(0.12) → '12%'；percent(12, {raw:true, sign:true}) → '+12%' */
export function percent(v, { digits = 0, raw = false, sign = false } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DASH;
  const p = raw ? n : n * 100;
  const s = p.toFixed(digits);
  const prefix = sign && p > 0 ? '+' : '';
  return `${prefix}${s}%`;
}

/** 数值（保留有效小数，去掉尾随 0）：numTrim(5.8) → '5.8'；numTrim(458) → '458' */
export function numTrim(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v ?? '');
  return String(Math.round(n * 1000) / 1000);
}

/** 分类 → 短标签（P02 报告行 chip） */
export const CATEGORY_SHORT = {
  就诊记录: '就诊',
  检查报告: '影像',
  诊断分析: '诊断',
  用药记录: '用药',
  手术记录: '手术',
  疫苗接种: '疫苗',
  体检报告: '体检',
  化验: '化验',
  保险文件: '保险',
  其他: '其他',
};

/** 分类 → chip 配色（P02 基线：体检 #0E7490 / 影像 #4F46E5 / 化验 #2C7A7B / 就诊 #B7791F / 疫苗 #2C7A7B） */
export const CATEGORY_CHIP = {
  体检报告: 'fh-chip--brand',
  检查报告: 'fh-chip--policy',
  化验: 'fh-chip--teal',
  就诊记录: 'fh-chip--warn',
  疫苗接种: 'fh-chip--teal',
  用药记录: 'fh-chip--teal',
  手术记录: 'fh-chip--warn',
  保险文件: 'fh-chip--policy',
  诊断分析: 'fh-chip--muted',
  其他: 'fh-chip--muted',
};

export function categoryShort(cat) {
  return CATEGORY_SHORT[cat] || String(cat || '其他');
}

export function categoryChipClass(cat) {
  return CATEGORY_CHIP[cat] || 'fh-chip--muted';
}

/** 费用分类 → 费用构成行名（P02：检查费 / 药品费 / 门诊诊金） */
export const COST_CATEGORY_LABEL = {
  检查: '检查费',
  药品: '药品费',
  门诊: '门诊诊金',
  住院: '住院费',
  疫苗: '疫苗费',
  体检: '体检费',
  器械: '器械费',
  其他: '其他费用',
};

export function costCategoryLabel(cat) {
  return COST_CATEGORY_LABEL[cat] || String(cat || '其他');
}

export default { money, num, date, dateTime, monthLabel, relTime, bytes, percent, numTrim, categoryShort, categoryChipClass, costCategoryLabel };
