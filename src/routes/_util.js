'use strict';
/**
 * 路由层共享的小工具（参数清洗 / 枚举 / JSON 字段）。
 * 只做纯函数，不依赖 db / 鉴权，便于各 routes/* 复用。
 */
const { HttpError } = require('../http');

/** 数字或 null（空值 → null；非法抛 400） */
function num(v, field = '数值') {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n)) throw new HttpError(400, `${field}格式错误`);
  return n;
}

/** 整数或 null */
function int(v, field = '数值') {
  const n = num(v, field);
  if (n === null) return null;
  if (!Number.isInteger(n)) throw new HttpError(400, `${field}必须为整数`);
  return n;
}

/** 0/1 整数，缺省返回 def */
function bit(v, def = 0, field = '布尔值') {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (n !== 0 && n !== 1) throw new HttpError(400, `${field}只能为 0 或 1`);
  return n;
}

/** 枚举校验：空值且给了 def 则返回 def；否则必须命中 list */
function pickEnum(v, list, field, def) {
  const s = String(v ?? '').trim();
  if (!s) {
    if (def !== undefined) return def;
    throw new HttpError(400, `${field}不能为空`);
  }
  if (!list.includes(s)) throw new HttpError(400, `${field}取值非法`);
  return s;
}

/** JSON 字段：对象/数组序列化，字符串原样截断，空值 → '' */
function jsonStr(v, field = 'JSON 字段') {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v === 'string') return v.slice(0, 4000);
  try { return JSON.stringify(v); } catch { throw new HttpError(400, `${field}不是合法 JSON`); }
}

/** 必填字符串（去首尾空白 + 截断） */
function reqStr(v, max, field) {
  const s = String(v ?? '').trim().slice(0, max);
  if (!s) throw new HttpError(400, `${field}不能为空`);
  return s;
}

module.exports = { num, int, bit, pickEnum, jsonStr, reqStr };
