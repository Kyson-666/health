'use strict';
/**
 * 日期校验与区间计算（全部基于本地日历的 YYYY-MM-DD 字符串，内部用 UTC 避免夏令时误差）。
 */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 格式与真实日期双重校验（2026-02-30 判为非法） */
function isValidDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function toUTC(dateStr) {
  if (!isValidDate(dateStr)) throw new RangeError(`非法日期: ${String(dateStr)}`);
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function formatUTC(ms) {
  const dt = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`;
}

/** 今天（本地时区）YYYY-MM-DD */
function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 日期加减天数（n 可为负，必须为整数） */
function addDays(dateStr, n) {
  const days = Number(n);
  if (!Number.isInteger(days)) throw new RangeError(`天数必须为整数: ${String(n)}`);
  return formatUTC(toUTC(dateStr) + days * DAY_MS);
}

/** to - from 的天数差（to 早于 from 时为负） */
function diffDays(from, to) {
  return Math.round((toUTC(to) - toUTC(from)) / DAY_MS);
}

module.exports = { isValidDate, today, addDays, diffDays };
