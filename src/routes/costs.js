'use strict';
/**
 * 费用路由（v2 §5.3）。
 * - CRUD：服务端校验 amount_total = amount_insurance + amount_self（容差 0.01，src/util/amount.js）
 * - GET /api/costs/summary?member_id=&year=：月度 / 年度汇总与医保、自付拆分
 * - 写路径同步 FTS（kind = 'cost'）
 */
const config = require('../config');
const { HttpError, readJson, cleanStr, toId } = require('../http');
const acl = require('../acl');
const fts = require('../fts');
const { pickEnum } = require('./_util');
const { validateAmounts } = require('../util/amount');
const { isValidDate } = require('../util/dates');

const NOT_FOUND = '资源不存在';
const COST_SELECT = `SELECT c.*, m.name AS member_name, r.title AS record_title
  FROM costs c
  JOIN members m ON m.id = c.member_id
  LEFT JOIN records r ON r.id = c.record_id`;

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function getCost(db, id) {
  return db.prepare('SELECT * FROM costs WHERE id = ?').get(id) || null;
}

function costRow(db, id) {
  return db.prepare(`${COST_SELECT} WHERE c.id = ?`).get(id) || null;
}

function dateField(b, existing, key) {
  const raw = b[key] !== undefined ? b[key] : (existing ? existing[key] : '');
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (!isValidDate(s)) throw new HttpError(400, `${key} 需为 YYYY-MM-DD 格式`);
  return s;
}

function costInput(db, b, existing) {
  const memberId = toId(b.member_id !== undefined ? b.member_id : (existing ? existing.member_id : null));
  if (!memberId) throw new HttpError(400, 'member_id 非法');

  const recordIdRaw = b.record_id !== undefined ? b.record_id : (existing ? existing.record_id : null);
  const recordId = recordIdRaw === null || recordIdRaw === undefined || recordIdRaw === ''
    ? null
    : toId(recordIdRaw);
  if (recordIdRaw !== null && recordIdRaw !== undefined && recordIdRaw !== '' && !recordId) {
    throw new HttpError(400, 'record_id 非法');
  }

  const pickStr = (key, max) => cleanStr(b[key] !== undefined ? b[key] : (existing ? existing[key] : ''), max);
  const categoryRaw = b.category !== undefined ? b.category : (existing ? existing.category : '');
  const amounts = validateAmounts({
    amount_total: b.amount_total !== undefined ? b.amount_total : (existing ? existing.amount_total : 0),
    amount_insurance: b.amount_insurance !== undefined ? b.amount_insurance : (existing ? existing.amount_insurance : 0),
    amount_self: b.amount_self !== undefined ? b.amount_self : (existing ? existing.amount_self : 0),
  });
  if (!amounts.ok) throw new HttpError(400, amounts.error);

  return {
    member_id: memberId,
    record_id: recordId,
    pay_date: dateField(b, existing, 'pay_date'),
    hospital: pickStr('hospital', 100),
    item: pickStr('item', 200),
    category: pickEnum(categoryRaw, config.COST_CATEGORIES, 'category', '门诊'),
    amount_total: amounts.total,
    amount_insurance: amounts.insurance,
    amount_self: amounts.self,
    pay_method: pickStr('pay_method', 50),
    invoice_no: pickStr('invoice_no', 100),
    note: pickStr('note', 1000),
  };
}

/** 校验成员与关联病历（先鉴权后查存在性） */
function assertRefs(db, user, v) {
  acl.requireWrite(db, user, { member_id: v.member_id });
  if (!db.prepare('SELECT 1 FROM members WHERE id = ?').get(v.member_id)) throw new HttpError(400, '所属成员不存在');
  if (v.record_id) {
    const r = db.prepare('SELECT id, member_id FROM records WHERE id = ?').get(v.record_id);
    if (!r || r.member_id !== v.member_id) throw new HttpError(400, '关联病历不存在或不属于该成员');
  }
}

const routes = [
  {
    method: 'GET',
    path: '/api/costs',
    handler: async (ctx) => {
      const sp = ctx.u.searchParams;
      const scope = acl.grantScope(ctx.user, 'c.member_id', 'c.record_id');
      const where = [scope.sql];
      const args = [...scope.args];
      const memberId = toId(sp.get('member_id'));
      if (memberId) { where.push('c.member_id = ?'); args.push(memberId); }
      const recordId = toId(sp.get('record_id'));
      if (recordId) { where.push('c.record_id = ?'); args.push(recordId); }
      const category = cleanStr(sp.get('category'), 20);
      if (category) { where.push('c.category = ?'); args.push(category); }
      const from = cleanStr(sp.get('from'), 10);
      if (from) { where.push('c.pay_date >= ?'); args.push(from); }
      const to = cleanStr(sp.get('to'), 10);
      if (to) { where.push('c.pay_date <= ?'); args.push(to); }
      const limit = Math.min(Math.max(Number(sp.get('limit') || 500) || 500, 1), 1000);
      const offset = Math.max(Number(sp.get('offset') || 0) || 0, 0);
      args.push(limit, offset);
      return ctx.db.prepare(`${COST_SELECT}
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(NULLIF(c.pay_date,''), c.created_at) DESC, c.id DESC
        LIMIT ? OFFSET ?`).all(...args);
    },
  },
  {
    method: 'GET',
    path: '/api/costs/summary',
    handler: async (ctx) => {
      const sp = ctx.u.searchParams;
      const memberId = toId(sp.get('member_id'));
      if (memberId) acl.requireRead(ctx.db, ctx.user, { member_id: memberId });
      const yearRaw = cleanStr(sp.get('year'), 4);
      let year = null;
      if (yearRaw) {
        if (!/^\d{4}$/.test(yearRaw)) throw new HttpError(400, 'year 需为 4 位年份');
        year = Number(yearRaw);
      }
      const scope = acl.grantScope(ctx.user, 'c.member_id', 'c.record_id');
      const where = [scope.sql];
      const args = [...scope.args];
      if (memberId) { where.push('c.member_id = ?'); args.push(memberId); }
      if (year !== null) { where.push('c.pay_date >= ? AND c.pay_date <= ?'); args.push(`${year}-01-01`, `${year}-12-31`); }
      const rows = ctx.db.prepare(`SELECT c.pay_date, c.amount_total, c.amount_insurance, c.amount_self
        FROM costs c WHERE ${where.join(' AND ')}`).all(...args);

      const total = { amount_total: 0, amount_insurance: 0, amount_self: 0, count: 0 };
      const months = new Map();
      let undated = 0;
      for (const r of rows) {
        total.amount_total += Number(r.amount_total) || 0;
        total.amount_insurance += Number(r.amount_insurance) || 0;
        total.amount_self += Number(r.amount_self) || 0;
        total.count += 1;
        const m = /^(\d{4}-\d{2})/.exec(String(r.pay_date || ''));
        if (!m) { undated += 1; continue; }
        const cur = months.get(m[1]) || { month: m[1], amount_total: 0, amount_insurance: 0, amount_self: 0, count: 0 };
        cur.amount_total += Number(r.amount_total) || 0;
        cur.amount_insurance += Number(r.amount_insurance) || 0;
        cur.amount_self += Number(r.amount_self) || 0;
        cur.count += 1;
        months.set(m[1], cur);
      }
      const monthList = [...months.values()].sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0))
        .map((x) => ({
          month: x.month,
          amount_total: round2(x.amount_total),
          amount_insurance: round2(x.amount_insurance),
          amount_self: round2(x.amount_self),
          count: x.count,
        }));
      return {
        year,
        member_id: memberId || null,
        total: {
          amount_total: round2(total.amount_total),
          amount_insurance: round2(total.amount_insurance),
          amount_self: round2(total.amount_self),
          count: total.count,
        },
        months: monthList,
        undated_count: undated,
      };
    },
  },
  {
    method: 'POST',
    path: '/api/costs',
    handler: async (ctx) => {
      const b = await readJson(ctx.req);
      const v = costInput(ctx.db, b, null);
      assertRefs(ctx.db, ctx.user, v);
      const info = ctx.db.prepare(`INSERT INTO costs(member_id, record_id, pay_date, hospital, item, category,
          amount_total, amount_insurance, amount_self, pay_method, invoice_no, note)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(v.member_id, v.record_id, v.pay_date, v.hospital, v.item, v.category,
          v.amount_total, v.amount_insurance, v.amount_self, v.pay_method, v.invoice_no, v.note);
      const id = Number(info.lastInsertRowid);
      fts.syncDoc(ctx.db, 'cost', id);
      ctx.status = 201;
      return costRow(ctx.db, id);
    },
  },
  {
    method: 'GET',
    path: '/api/costs/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getCost(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireRead(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      return costRow(ctx.db, id);
    },
  },
  {
    method: 'PUT',
    path: '/api/costs/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getCost(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      const b = await readJson(ctx.req);
      const v = costInput(ctx.db, b, row);
      if (v.member_id !== row.member_id || v.record_id !== row.record_id) assertRefs(ctx.db, ctx.user, v);
      ctx.db.prepare(`UPDATE costs SET member_id = ?, record_id = ?, pay_date = ?, hospital = ?, item = ?, category = ?,
          amount_total = ?, amount_insurance = ?, amount_self = ?, pay_method = ?, invoice_no = ?, note = ?,
          updated_at = datetime('now','localtime')
        WHERE id = ?`)
        .run(v.member_id, v.record_id, v.pay_date, v.hospital, v.item, v.category,
          v.amount_total, v.amount_insurance, v.amount_self, v.pay_method, v.invoice_no, v.note, id);
      fts.syncDoc(ctx.db, 'cost', id);
      return costRow(ctx.db, id);
    },
  },
  {
    method: 'DELETE',
    path: '/api/costs/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getCost(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      ctx.db.prepare('DELETE FROM costs WHERE id = ?').run(id);
      fts.removeDoc(ctx.db, 'cost', id);
      return { ok: true };
    },
  },
];

module.exports = { routes, getCost, costRow };
