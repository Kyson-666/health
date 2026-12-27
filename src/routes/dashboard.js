'use strict';
/**
 * 首页概览与提醒中心（v2 §5.3）。
 *
 * - GET /api/overview：提醒条、四数字卡（本月费用 / 待核对 / 年度支出 / 成员数）、最近上传报告、近 30 天费用趋势
 * - GET /api/reminders：复诊逾期（红）/ 30 天内（橙）+ 保单 30 天内到期
 *
 * 全部按 ACL 可见范围过滤（成员级 + 记录级）。
 */
const acl = require('../acl');
const { today, addDays, diffDays, isValidDate } = require('../util/dates');
const { withMissing } = require('./files');

const HORIZON_DAYS = 30;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * 提醒中心数据（复诊 + 保单）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id:number, role:string}} user
 * @param {number} itemLimit 0 = 不限
 */
function buildReminders(db, user, itemLimit = 0) {
  const t = today();
  const horizon = addDays(t, HORIZON_DAYS);

  const recScope = acl.grantScope(user, 'r.member_id', 'r.id');
  const records = db.prepare(`SELECT r.id, r.member_id, r.title, r.hospital, r.next_visit_date, m.name AS member_name
    FROM records r JOIN members m ON m.id = r.member_id
    WHERE r.next_visit_date != '' AND r.next_visit_date <= ? AND ${recScope.sql}
    ORDER BY r.next_visit_date ASC, r.id ASC`).all(horizon, ...recScope.args);

  const items = [];
  for (const r of records) {
    if (!isValidDate(r.next_visit_date)) continue;
    const days = diffDays(t, r.next_visit_date);
    if (days > HORIZON_DAYS) continue;
    items.push({
      kind: 'record',
      level: days < 0 ? 'red' : 'orange',
      reason: days < 0 ? '复诊已逾期' : '复诊将至',
      id: r.id,
      member_id: r.member_id,
      member_name: r.member_name,
      title: r.title,
      hospital: r.hospital,
      date: r.next_visit_date,
      days_left: days,
    });
  }

  const polScope = acl.grantScope(user, 'p.member_id', null);
  const policies = db.prepare(`SELECT p.id, p.member_id, p.product_name, p.insurer, p.type, p.expiry_date, m.name AS member_name
    FROM insurance_policies p JOIN members m ON m.id = p.member_id
    WHERE p.expiry_date != '' AND p.expiry_date >= ? AND p.expiry_date <= ? AND ${polScope.sql}
    ORDER BY p.expiry_date ASC, p.id ASC`).all(t, horizon, ...polScope.args);

  for (const p of policies) {
    if (!isValidDate(p.expiry_date)) continue;
    const days = diffDays(t, p.expiry_date);
    if (days < 0 || days > HORIZON_DAYS) continue;
    items.push({
      kind: 'policy',
      level: 'orange',
      reason: '保单即将到期',
      id: p.id,
      member_id: p.member_id,
      member_name: p.member_name,
      title: p.product_name,
      insurer: p.insurer,
      policy_type: p.type,
      date: p.expiry_date,
      days_left: days,
    });
  }

  items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.id - b.id)));
  const counts = {
    record_overdue: items.filter((i) => i.kind === 'record' && i.level === 'red').length,
    record_soon: items.filter((i) => i.kind === 'record' && i.level === 'orange').length,
    policy_expiring: items.filter((i) => i.kind === 'policy').length,
    total: items.length,
  };
  return {
    today: t,
    horizon_days: HORIZON_DAYS,
    counts,
    total_items: items.length,
    items: itemLimit > 0 ? items.slice(0, itemLimit) : items,
  };
}

const routes = [
  {
    method: 'GET',
    path: '/api/overview',
    handler: async (ctx) => {
      const db = ctx.db;
      const user = ctx.user;
      const t = today();
      const year = t.slice(0, 4);
      const month = t.slice(0, 7);

      const mScope = acl.grantScope(user, 'm.id', null);
      const memberCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM members m WHERE ${mScope.sql}`).get(...mScope.args).c);

      const costScope = acl.grantScope(user, 'c.member_id', 'c.record_id');
      const monthCost = Number(db.prepare(`SELECT COALESCE(SUM(c.amount_total), 0) AS s FROM costs c
        WHERE c.pay_date LIKE ? AND ${costScope.sql}`).get(`${month}-%`, ...costScope.args).s);
      const yearCost = Number(db.prepare(`SELECT COALESCE(SUM(c.amount_total), 0) AS s FROM costs c
        WHERE c.pay_date LIKE ? AND ${costScope.sql}`).get(`${year}-%`, ...costScope.args).s);

      const recScope = acl.grantScope(user, 'r.member_id', 'r.id');
      const pendingVerify = Number(db.prepare(`SELECT COUNT(*) AS c FROM records r
        WHERE r.verified = 0 AND ${recScope.sql}`).get(...recScope.args).c);

      const fileScope = acl.grantScope(user, 'f.member_id', 'f.record_id');
      const recentUploads = db.prepare(`SELECT f.*, m.name AS member_name, r.title AS record_title
        FROM files f LEFT JOIN members m ON m.id = f.member_id LEFT JOIN records r ON r.id = f.record_id
        WHERE ${fileScope.sql}
        ORDER BY f.uploaded_at DESC, f.id DESC LIMIT 10`).all(...fileScope.args).map(withMissing);

      // 近 30 天费用趋势（按天，含无数据的 0 值天，便于前端直接画图）
      const start = addDays(t, -(HORIZON_DAYS - 1));
      const rows = db.prepare(`SELECT c.pay_date, c.amount_total, c.amount_insurance, c.amount_self
        FROM costs c WHERE c.pay_date >= ? AND c.pay_date <= ? AND ${costScope.sql}`).all(start, t, ...costScope.args);
      const byDate = new Map();
      for (const r of rows) {
        const cur = byDate.get(r.pay_date) || { amount_total: 0, amount_insurance: 0, amount_self: 0 };
        cur.amount_total += Number(r.amount_total) || 0;
        cur.amount_insurance += Number(r.amount_insurance) || 0;
        cur.amount_self += Number(r.amount_self) || 0;
        byDate.set(r.pay_date, cur);
      }
      const trend = [];
      for (let i = 0; i < HORIZON_DAYS; i++) {
        const d = addDays(start, i);
        const cur = byDate.get(d) || { amount_total: 0, amount_insurance: 0, amount_self: 0 };
        trend.push({
          date: d,
          amount_total: round2(cur.amount_total),
          amount_insurance: round2(cur.amount_insurance),
          amount_self: round2(cur.amount_self),
        });
      }

      const reminders = buildReminders(db, user, 5);

      return {
        today: t,
        cards: {
          month_cost: round2(monthCost),
          pending_verify: pendingVerify,
          year_cost: round2(yearCost),
          member_count: memberCount,
        },
        reminders: {
          total: reminders.counts.total,
          overdue: reminders.counts.record_overdue,
          soon: reminders.counts.record_soon,
          policy_expiring: reminders.counts.policy_expiring,
          items: reminders.items,
        },
        recent_uploads: recentUploads,
        cost_trend_30d: trend,
      };
    },
  },
  {
    method: 'GET',
    path: '/api/reminders',
    handler: async (ctx) => buildReminders(ctx.db, ctx.user, 0),
  },
];

module.exports = { routes, buildReminders, HORIZON_DAYS };
