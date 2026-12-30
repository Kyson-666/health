'use strict';
/**
 * 检查指标与指标字典路由（v2 §5.3）。
 *
 * - lab_results：CRUD + 单条确认（confirmed=1）+ 待归一列表（indicator_id IS NULL）
 * - indicators：字典 CRUD（写操作仅 owner / admin）
 * - 单指标趋势：GET /api/indicators/:id/trend，仅取 confirmed = 1 且所属病历 verified = 1
 * - 列表口径不过滤 records.verified：待核对病历的指标必须在 /api/lab-results 与
 *   /api/lab-results/unmatched 中可见，否则用户无法进入核对流程（行内带 record_verified 供前端区分）
 * - 写路径全部同步 FTS（kind = 'indicator'，应用层写入，不使用触发器）
 */
const { HttpError, readJson, cleanStr, toId } = require('../http');
const acl = require('../acl');
const fts = require('../fts');
const { writeAudit } = require('../audit');
const { num, int, bit, pickEnum, jsonStr, reqStr } = require('./_util');
const { isValidDate } = require('../util/dates');

const FLAGS = ['normal', 'high', 'low', 'abnormal_text'];
const NOT_FOUND = '资源不存在';

/**
 * record_verified：所属病历的核对状态（0=待核对 / 1=已核对）。
 * 契约字段，前端（dev-b）据此在列表上标注「待核对」并在指标页聚合时过滤；
 * 列表本身不因它过滤行——用户必须能看到待核对病历的指标才能去核对。
 */
const LAB_SELECT = `SELECT l.*, m.name AS member_name, r.title AS record_title, r.verified AS record_verified, i.name_std AS indicator_name
  FROM lab_results l
  JOIN members m ON m.id = l.member_id
  JOIN records r ON r.id = l.record_id
  LEFT JOIN indicators i ON i.id = l.indicator_id`;

function getLab(db, id) {
  return db.prepare('SELECT * FROM lab_results WHERE id = ?').get(id) || null;
}

/** 是否为 SQLite 唯一约束冲突（name_std UNIQUE 竞态兜底，避免原始报错透出给用户） */
function isUniqueConflict(e) {
  return e && (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(String(e && e.message)));
}

function labRow(db, id) {
  return db.prepare(`${LAB_SELECT} WHERE l.id = ?`).get(id) || null;
}

/** 解析并校验关联病历；对非全量账号不可见与不存在统一 404，避免存在性探测 */
function resolveRecord(db, user, recordIdRaw) {
  const recordId = toId(recordIdRaw);
  if (!recordId) throw new HttpError(400, 'record_id 非法');
  const record = db.prepare('SELECT id, member_id FROM records WHERE id = ?').get(recordId);
  if (!record) {
    if (!acl.isFullAccess(user)) throw new HttpError(404, NOT_FOUND);
    throw new HttpError(400, '关联病历不存在');
  }
  return record;
}

function dateField(b, existing, key, label) {
  const raw = b[key] !== undefined ? b[key] : (existing ? existing[key] : '');
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (!isValidDate(s)) throw new HttpError(400, `${label}需为 YYYY-MM-DD 格式`);
  return s;
}

function labInput(db, user, b, existing) {
  const record = resolveRecord(db, user, b.record_id !== undefined ? b.record_id : (existing ? existing.record_id : null));
  const memberIdRaw = b.member_id !== undefined ? b.member_id : null;
  const memberId = memberIdRaw === null || memberIdRaw === undefined || memberIdRaw === ''
    ? record.member_id
    : toId(memberIdRaw);
  if (!memberId || memberId !== record.member_id) throw new HttpError(400, 'member_id 与关联病历所属成员不一致');

  const pickStr = (key, max) => cleanStr(b[key] !== undefined ? b[key] : (existing ? existing[key] : ''), max);
  const pickNum = (key, label) => num(b[key] !== undefined ? b[key] : (existing ? existing[key] : null), label);
  const pickInt = (key, label) => int(b[key] !== undefined ? b[key] : (existing ? existing[key] : null), label);

  const indicatorRaw = pickStr('indicator_raw', 200);
  if (!indicatorRaw) throw new HttpError(400, '指标名称不能为空');

  const indicatorIdRaw = b.indicator_id !== undefined ? b.indicator_id : (existing ? existing.indicator_id : null);
  const indicatorId = indicatorIdRaw === null || indicatorIdRaw === undefined || indicatorIdRaw === ''
    ? null
    : toId(indicatorIdRaw);
  if (indicatorId !== null && !db.prepare('SELECT 1 FROM indicators WHERE id = ?').get(indicatorId)) {
    throw new HttpError(400, `指标字典 ${indicatorId} 不存在`);
  }

  const flagRaw = b.flag !== undefined ? b.flag : (existing ? existing.flag : '');
  const sourcePage = pickInt('source_page', 'source_page');
  if (sourcePage !== null && sourcePage < 0) throw new HttpError(400, 'source_page 不能为负数');

  return {
    record_id: record.id,
    member_id: record.member_id,
    indicator_raw: indicatorRaw,
    indicator_id: indicatorId,
    value_num: pickNum('value_num', 'value_num'),
    value_text: pickStr('value_text', 500),
    unit: pickStr('unit', 50),
    ref_low: pickNum('ref_low', 'ref_low'),
    ref_high: pickNum('ref_high', 'ref_high'),
    ref_text: pickStr('ref_text', 200),
    flag: pickEnum(flagRaw, FLAGS, 'flag', 'normal'),
    abnormal_note: pickStr('abnormal_note', 500),
    report_date: dateField(b, existing, 'report_date', 'report_date '),
    source_page: sourcePage,
    source_span: jsonStr(b.source_span !== undefined ? b.source_span : (existing ? existing.source_span : ''), 'source_span'),
    confidence: pickNum('confidence', 'confidence'),
    confirmed: bit(b.confirmed !== undefined ? b.confirmed : (existing ? existing.confirmed : 0), 0, 'confirmed'),
  };
}

function labListWhere(ctx, extra) {
  const scope = acl.grantScope(ctx.user, 'l.member_id', 'l.record_id');
  const where = [scope.sql];
  const args = [...scope.args];
  for (const [sql, vals] of extra) {
    if (!sql) continue;
    where.push(sql);
    args.push(...vals);
  }
  return { where, args };
}

const routes = [
  {
    method: 'GET',
    path: '/api/lab-results',
    handler: async (ctx) => {
      const sp = ctx.u.searchParams;
      const extra = [];
      const memberId = toId(sp.get('member_id'));
      if (memberId) extra.push(['l.member_id = ?', [memberId]]);
      const recordId = toId(sp.get('record_id'));
      if (recordId) extra.push(['l.record_id = ?', [recordId]]);
      const indicatorId = toId(sp.get('indicator_id'));
      if (indicatorId) extra.push(['l.indicator_id = ?', [indicatorId]]);
      const confirmed = sp.get('confirmed');
      if (confirmed === '0' || confirmed === '1') extra.push(['l.confirmed = ?', [Number(confirmed)]]);
      if (sp.get('unmatched') === '1') extra.push(['l.indicator_id IS NULL', []]);
      const from = cleanStr(sp.get('from'), 10);
      if (from) extra.push(['l.report_date >= ?', [from]]);
      const to = cleanStr(sp.get('to'), 10);
      if (to) extra.push(['l.report_date <= ?', [to]]);
      const limit = Math.min(Math.max(Number(sp.get('limit') || 500) || 500, 1), 1000);
      const offset = Math.max(Number(sp.get('offset') || 0) || 0, 0);
      const { where, args } = labListWhere(ctx, extra);
      args.push(limit, offset);
      return ctx.db.prepare(`${LAB_SELECT}
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(NULLIF(l.report_date,''), l.created_at) DESC, l.id DESC
        LIMIT ? OFFSET ?`).all(...args);
    },
  },
  {
    method: 'GET',
    path: '/api/lab-results/unmatched',
    handler: async (ctx) => {
      const { where, args } = labListWhere(ctx, [['l.indicator_id IS NULL', []]]);
      return ctx.db.prepare(`${LAB_SELECT}
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(NULLIF(l.report_date,''), l.created_at) DESC, l.id DESC
        LIMIT 500`).all(...args);
    },
  },
  {
    method: 'POST',
    path: '/api/lab-results',
    handler: async (ctx) => {
      const b = await readJson(ctx.req);
      const v = labInput(ctx.db, ctx.user, b, null);
      acl.requireWrite(ctx.db, ctx.user, { member_id: v.member_id, record_id: v.record_id });
      const info = ctx.db.prepare(`INSERT INTO lab_results(record_id, member_id, indicator_raw, indicator_id, value_num, value_text,
          unit, ref_low, ref_high, ref_text, flag, abnormal_note, report_date, source_page, source_span, confidence, confirmed)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(v.record_id, v.member_id, v.indicator_raw, v.indicator_id, v.value_num, v.value_text,
          v.unit, v.ref_low, v.ref_high, v.ref_text, v.flag, v.abnormal_note, v.report_date, v.source_page, v.source_span,
          v.confidence, v.confirmed);
      const id = Number(info.lastInsertRowid);
      fts.syncDoc(ctx.db, 'indicator', id);
      ctx.status = 201;
      return labRow(ctx.db, id);
    },
  },
  {
    method: 'GET',
    path: '/api/lab-results/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getLab(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireRead(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      return labRow(ctx.db, id);
    },
  },
  {
    method: 'PUT',
    path: '/api/lab-results/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getLab(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      const b = await readJson(ctx.req);
      const v = labInput(ctx.db, ctx.user, b, row);
      if (v.record_id !== row.record_id) acl.requireWrite(ctx.db, ctx.user, { member_id: v.member_id, record_id: v.record_id });
      ctx.db.prepare(`UPDATE lab_results SET record_id = ?, member_id = ?, indicator_raw = ?, indicator_id = ?, value_num = ?,
          value_text = ?, unit = ?, ref_low = ?, ref_high = ?, ref_text = ?, flag = ?, abnormal_note = ?, report_date = ?,
          source_page = ?, source_span = ?, confidence = ?, confirmed = ?, updated_at = datetime('now','localtime')
        WHERE id = ?`)
        .run(v.record_id, v.member_id, v.indicator_raw, v.indicator_id, v.value_num, v.value_text,
          v.unit, v.ref_low, v.ref_high, v.ref_text, v.flag, v.abnormal_note, v.report_date,
          v.source_page, v.source_span, v.confidence, v.confirmed, id);
      fts.syncDoc(ctx.db, 'indicator', id);
      return labRow(ctx.db, id);
    },
  },
  {
    method: 'DELETE',
    path: '/api/lab-results/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getLab(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      ctx.db.prepare('DELETE FROM lab_results WHERE id = ?').run(id);
      fts.removeDoc(ctx.db, 'indicator', id);
      return { ok: true };
    },
  },
  {
    method: 'POST',
    path: '/api/lab-results/:id/confirm',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getLab(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      ctx.db.prepare("UPDATE lab_results SET confirmed = 1, updated_at = datetime('now','localtime') WHERE id = ?").run(id);
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'verify', resource_type: 'lab_result', resource_id: id, ip: ctx.ip,
        detail: { op: 'confirm', record_id: row.record_id },
      });
      return labRow(ctx.db, id);
    },
  },

  /* ------------------------- 指标字典 ------------------------- */
  {
    method: 'GET',
    path: '/api/indicators',
    handler: async (ctx) => {
      const sp = ctx.u.searchParams;
      const where = [];
      const args = [];
      const grp = cleanStr(sp.get('grp'), 50);
      if (grp) { where.push('grp = ?'); args.push(grp); }
      const kw = cleanStr(sp.get('q'), 50);
      if (kw) { where.push("(name_std LIKE ? OR aliases LIKE ?)"); args.push(`%${kw}%`, `%${kw}%`); }
      return ctx.db.prepare(`SELECT * FROM indicators
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY chart_sort, id`).all(...args);
    },
  },
  {
    method: 'POST',
    path: '/api/indicators',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_ai_indicators', '仅 owner / admin 可维护指标字典');
      const b = await readJson(ctx.req);
      const v = indicatorInput(b, null);
      // E4：重名 → 友好 400；预检查 + INSERT 竞态兜底，均不得透出 SQLite 原始约束报错
      if (ctx.db.prepare('SELECT 1 FROM indicators WHERE name_std = ?').get(v.name_std)) {
        throw new HttpError(400, '指标名称已存在');
      }
      let info;
      try {
        info = ctx.db.prepare(`INSERT INTO indicators(name_std, aliases, unit_default, ref_template, grp, chart_sort)
          VALUES(?,?,?,?,?,?)`).run(v.name_std, v.aliases, v.unit_default, v.ref_template, v.grp, v.chart_sort);
      } catch (e) {
        if (isUniqueConflict(e)) throw new HttpError(400, '指标名称已存在');
        throw e;
      }
      const id = Number(info.lastInsertRowid);
      ctx.status = 201;
      return ctx.db.prepare('SELECT * FROM indicators WHERE id = ?').get(id);
    },
  },
  {
    method: 'GET',
    path: '/api/indicators/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? ctx.db.prepare('SELECT * FROM indicators WHERE id = ?').get(id) : null;
      if (!row) throw new HttpError(404, '指标不存在');
      return row;
    },
  },
  {
    method: 'PUT',
    path: '/api/indicators/:id',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_ai_indicators', '仅 owner / admin 可维护指标字典');
      const id = toId(ctx.params.id);
      const existing = id ? ctx.db.prepare('SELECT * FROM indicators WHERE id = ?').get(id) : null;
      if (!existing) throw new HttpError(404, '指标不存在');
      const b = await readJson(ctx.req);
      const v = indicatorInput(b, existing);
      if (v.name_std !== existing.name_std
        && ctx.db.prepare('SELECT 1 FROM indicators WHERE name_std = ? AND id != ?').get(v.name_std, id)) {
        throw new HttpError(409, '指标名称已存在');
      }
      ctx.db.prepare('UPDATE indicators SET name_std = ?, aliases = ?, unit_default = ?, ref_template = ?, grp = ?, chart_sort = ? WHERE id = ?')
        .run(v.name_std, v.aliases, v.unit_default, v.ref_template, v.grp, v.chart_sort, id);
      return ctx.db.prepare('SELECT * FROM indicators WHERE id = ?').get(id);
    },
  },
  {
    method: 'DELETE',
    path: '/api/indicators/:id',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_ai_indicators', '仅 owner / admin 可维护指标字典');
      const id = toId(ctx.params.id);
      const existing = id ? ctx.db.prepare('SELECT * FROM indicators WHERE id = ?').get(id) : null;
      if (!existing) throw new HttpError(404, '指标不存在');
      const unlinked = Number(ctx.db.prepare('SELECT COUNT(*) AS c FROM lab_results WHERE indicator_id = ?').get(id).c);
      ctx.db.prepare('DELETE FROM indicators WHERE id = ?').run(id);   // lab_results.indicator_id 由外键置 NULL → 进「待归一」
      return { ok: true, unlinked_lab_results: unlinked };
    },
  },
  {
    method: 'GET',
    path: '/api/indicators/:id/trend',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const indicator = id ? ctx.db.prepare('SELECT * FROM indicators WHERE id = ?').get(id) : null;
      if (!indicator) throw new HttpError(404, '指标不存在');
      const sp = ctx.u.searchParams;
      const memberId = toId(sp.get('member_id'));
      if (memberId) acl.requireRead(ctx.db, ctx.user, { member_id: memberId });
      const from = cleanStr(sp.get('from'), 10);
      const to = cleanStr(sp.get('to'), 10);
      if (from && !isValidDate(from)) throw new HttpError(400, 'from 需为 YYYY-MM-DD 格式');
      if (to && !isValidDate(to)) throw new HttpError(400, 'to 需为 YYYY-MM-DD 格式');

      const scope = acl.grantScope(ctx.user, 'l.member_id', 'l.record_id');
      // 展示口径：只统计「已核对病历（r.verified = 1）」下的「已确认指标（l.confirmed = 1）」。
      // lab_results.record_id NOT NULL（migrations.js:257），因此 JOIN records 不会丢行。
      const where = ['l.indicator_id = ?', 'l.confirmed = 1', 'r.verified = 1', scope.sql];
      const args = [id, ...scope.args];
      if (memberId) { where.push('l.member_id = ?'); args.push(memberId); }
      if (from) { where.push('l.report_date >= ?'); args.push(from); }
      if (to) { where.push('l.report_date <= ?'); args.push(to); }
      const points = ctx.db.prepare(`SELECT l.id, l.record_id, l.member_id, m.name AS member_name, l.report_date,
          l.value_num, l.value_text, l.unit, l.ref_low, l.ref_high, l.ref_text, l.flag, l.abnormal_note,
          l.source_page, l.source_span, r.verified AS record_verified
        FROM lab_results l
        JOIN members m ON m.id = l.member_id
        JOIN records r ON r.id = l.record_id
        WHERE ${where.join(' AND ')}
        ORDER BY l.report_date ASC, l.id ASC`).all(...args);
      return {
        indicator,
        member_id: memberId || null,
        from: from || null,
        to: to || null,
        count: points.length,
        points,
      };
    },
  },
];

function aliasesJson(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  if (Array.isArray(v)) return JSON.stringify(v.map((s) => String(s).slice(0, 100)));
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return JSON.stringify(parsed.map((s) => String(s).slice(0, 100)));
    } catch { /* 落到 400 */ }
  }
  throw new HttpError(400, 'aliases 必须为字符串数组');
}

function indicatorInput(b, existing) {
  const nameStd = b.name_std !== undefined
    ? reqStr(b.name_std, 100, 'name_std')
    : (existing ? existing.name_std : '');
  if (!nameStd) throw new HttpError(400, 'name_std 不能为空');
  const pickStr = (key, max) => cleanStr(b[key] !== undefined ? b[key] : (existing ? existing[key] : ''), max);
  const chartSort = int(b.chart_sort !== undefined ? b.chart_sort : (existing ? existing.chart_sort : 0), 'chart_sort');
  return {
    name_std: nameStd,
    aliases: aliasesJson(b.aliases, existing ? existing.aliases : '[]'),
    unit_default: pickStr('unit_default', 50),
    ref_template: pickStr('ref_template', 200),
    grp: pickStr('grp', 50),
    chart_sort: chartSort === null ? 0 : chartSort,
  };
}

module.exports = { routes, getLab, labRow, FLAGS };
