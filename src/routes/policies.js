'use strict';
/**
 * 保单路由（v2 §5.3）。
 * - insurance_policies CRUD（含 attachment_id 关联原件；原件删除时由外键置 NULL）
 * - 写路径同步 FTS（kind = 'policy'）
 */
const config = require('../config');
const { HttpError, readJson, cleanStr, toId } = require('../http');
const acl = require('../acl');
const fts = require('../fts');
const { num, pickEnum } = require('./_util');
const { isValidDate } = require('../util/dates');

const NOT_FOUND = '资源不存在';
const POLICY_SELECT = `SELECT p.*, m.name AS member_name, f.original_name AS attachment_name, f.sha256 AS attachment_sha256
  FROM insurance_policies p
  JOIN members m ON m.id = p.member_id
  LEFT JOIN files f ON f.id = p.attachment_id`;

function getPolicy(db, id) {
  return db.prepare('SELECT * FROM insurance_policies WHERE id = ?').get(id) || null;
}

function policyRow(db, id) {
  return db.prepare(`${POLICY_SELECT} WHERE p.id = ?`).get(id) || null;
}

function dateField(b, existing, key) {
  const raw = b[key] !== undefined ? b[key] : (existing ? existing[key] : '');
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (!isValidDate(s)) throw new HttpError(400, `${key} 需为 YYYY-MM-DD 格式`);
  return s;
}

function policyInput(db, b, existing) {
  const memberId = toId(b.member_id !== undefined ? b.member_id : (existing ? existing.member_id : null));
  if (!memberId) throw new HttpError(400, 'member_id 非法');

  const attachmentRaw = b.attachment_id !== undefined ? b.attachment_id : (existing ? existing.attachment_id : null);
  const attachmentId = attachmentRaw === null || attachmentRaw === undefined || attachmentRaw === ''
    ? null
    : toId(attachmentRaw);
  if (attachmentRaw !== null && attachmentRaw !== undefined && attachmentRaw !== '' && !attachmentId) {
    throw new HttpError(400, 'attachment_id 非法');
  }

  const pickStr = (key, max) => cleanStr(b[key] !== undefined ? b[key] : (existing ? existing[key] : ''), max);
  const typeRaw = b.type !== undefined ? b.type : (existing ? existing.type : '');
  const premium = num(b.premium !== undefined ? b.premium : (existing ? existing.premium : 0), 'premium');
  if (premium !== null && premium < 0) throw new HttpError(400, 'premium 不能为负数');

  return {
    member_id: memberId,
    policy_no: pickStr('policy_no', 100),
    insurer: pickStr('insurer', 100),
    product_name: pickStr('product_name', 200),
    type: pickEnum(typeRaw, config.POLICY_TYPES, 'type', '医疗险'),
    effective_date: dateField(b, existing, 'effective_date'),
    expiry_date: dateField(b, existing, 'expiry_date'),
    premium: premium === null ? 0 : premium,
    coverage_summary: pickStr('coverage_summary', 4000),
    notes: pickStr('notes', 2000),
    attachment_id: attachmentId,
  };
}

function assertRefs(db, user, v) {
  acl.requireWrite(db, user, { member_id: v.member_id });
  if (!db.prepare('SELECT 1 FROM members WHERE id = ?').get(v.member_id)) throw new HttpError(400, '所属成员不存在');
  if (v.attachment_id) {
    const f = db.prepare('SELECT id, member_id FROM files WHERE id = ?').get(v.attachment_id);
    if (!f) throw new HttpError(400, '关联原件不存在');
    if (f.member_id && f.member_id !== v.member_id) throw new HttpError(400, '关联原件不属于该成员');
  }
}

const routes = [
  {
    method: 'GET',
    path: '/api/policies',
    handler: async (ctx) => {
      const sp = ctx.u.searchParams;
      const scope = acl.grantScope(ctx.user, 'p.member_id', null);
      const where = [scope.sql];
      const args = [...scope.args];
      const memberId = toId(sp.get('member_id'));
      if (memberId) { where.push('p.member_id = ?'); args.push(memberId); }
      const type = cleanStr(sp.get('type'), 20);
      if (type) { where.push('p.type = ?'); args.push(type); }
      const limit = Math.min(Math.max(Number(sp.get('limit') || 500) || 500, 1), 1000);
      const offset = Math.max(Number(sp.get('offset') || 0) || 0, 0);
      args.push(limit, offset);
      return ctx.db.prepare(`${POLICY_SELECT}
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(NULLIF(p.expiry_date,''), p.created_at) ASC, p.id DESC
        LIMIT ? OFFSET ?`).all(...args);
    },
  },
  {
    method: 'POST',
    path: '/api/policies',
    handler: async (ctx) => {
      const b = await readJson(ctx.req);
      const v = policyInput(ctx.db, b, null);
      assertRefs(ctx.db, ctx.user, v);
      const info = ctx.db.prepare(`INSERT INTO insurance_policies(member_id, policy_no, insurer, product_name, type,
          effective_date, expiry_date, premium, coverage_summary, notes, attachment_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(v.member_id, v.policy_no, v.insurer, v.product_name, v.type,
          v.effective_date, v.expiry_date, v.premium, v.coverage_summary, v.notes, v.attachment_id);
      const id = Number(info.lastInsertRowid);
      fts.syncDoc(ctx.db, 'policy', id);
      ctx.status = 201;
      return policyRow(ctx.db, id);
    },
  },
  {
    method: 'GET',
    path: '/api/policies/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getPolicy(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireRead(ctx.db, ctx.user, { member_id: row.member_id });
      return policyRow(ctx.db, id);
    },
  },
  {
    method: 'PUT',
    path: '/api/policies/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getPolicy(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id });
      const b = await readJson(ctx.req);
      const v = policyInput(ctx.db, b, row);
      if (v.member_id !== row.member_id || v.attachment_id !== row.attachment_id) assertRefs(ctx.db, ctx.user, v);
      ctx.db.prepare(`UPDATE insurance_policies SET member_id = ?, policy_no = ?, insurer = ?, product_name = ?, type = ?,
          effective_date = ?, expiry_date = ?, premium = ?, coverage_summary = ?, notes = ?, attachment_id = ?,
          updated_at = datetime('now','localtime')
        WHERE id = ?`)
        .run(v.member_id, v.policy_no, v.insurer, v.product_name, v.type,
          v.effective_date, v.expiry_date, v.premium, v.coverage_summary, v.notes, v.attachment_id, id);
      fts.syncDoc(ctx.db, 'policy', id);
      return policyRow(ctx.db, id);
    },
  },
  {
    method: 'DELETE',
    path: '/api/policies/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getPolicy(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id });
      ctx.db.prepare('DELETE FROM insurance_policies WHERE id = ?').run(id);
      fts.removeDoc(ctx.db, 'policy', id);
      return { ok: true };
    },
  },
];

module.exports = { routes, getPolicy, policyRow };
