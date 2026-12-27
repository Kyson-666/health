'use strict';
/**
 * 病历路由（v2 §5.3）。
 * - category 枚举：上游 8 类 + 保险文件（v2 §3.3）
 * - GET /:id 返回 {record, files, lab_results, costs}
 * - DELETE：files.record_id 置 NULL（原件保留）、lab_results 级联删除、costs.record_id 置 NULL，并同步 FTS
 */
const config = require('../config');
const { HttpError, readJson, cleanStr, validDate, toId } = require('../http');
const acl = require('../acl');
const fts = require('../fts');
const { writeAudit } = require('../audit');
const { num, bit, pickEnum } = require('./_util');

const SOURCES = ['ai', 'manual', 'import'];
const SCOPES = ['read', 'write'];
const NOT_FOUND = '资源不存在';

function getRecord(db, id) {
  return db.prepare('SELECT * FROM records WHERE id = ?').get(id) || null;
}

function recordWithMember(db, id) {
  return db.prepare('SELECT r.*, m.name AS member_name FROM records r JOIN members m ON m.id = r.member_id WHERE r.id = ?').get(id) || null;
}

function pick(b, existing, key, max) {
  const v = b[key] !== undefined ? b[key] : (existing ? existing[key] : '');
  return cleanStr(v, max);
}

function pickDate(b, existing, key) {
  const v = b[key] !== undefined ? b[key] : (existing ? existing[key] : '');
  const s = validDate(v);
  if (v && !s) throw new HttpError(400, `${key} 需为 YYYY-MM-DD 格式`);
  return s;
}

function recordInput(b, existing) {
  const memberId = toId(b.member_id !== undefined ? b.member_id : (existing ? existing.member_id : null));
  if (!memberId) throw new HttpError(400, 'member_id 非法');
  const title = pick(b, existing, 'title', 200);
  if (!title) throw new HttpError(400, '标题不能为空');
  const categoryRaw = b.category !== undefined ? b.category : (existing ? existing.category : '');
  const category = pickEnum(categoryRaw, config.CATEGORIES, 'category', '就诊记录');
  const sourceRaw = b.source !== undefined ? b.source : (existing ? existing.source : '');
  const source = pickEnum(sourceRaw, SOURCES, 'source', 'manual');
  return {
    member_id: memberId,
    category,
    title,
    visit_date: pickDate(b, existing, 'visit_date'),
    hospital: pick(b, existing, 'hospital', 100),
    doctor: pick(b, existing, 'doctor', 50),
    chief_complaint: pick(b, existing, 'chief_complaint', 2000),
    findings: pick(b, existing, 'findings', 20000),
    diagnosis: pick(b, existing, 'diagnosis', 4000),
    treatment: pick(b, existing, 'treatment', 4000),
    notes: pick(b, existing, 'notes', 10000),
    next_visit_date: pickDate(b, existing, 'next_visit_date'),
    department: pick(b, existing, 'department', 100),
    exam_item: pick(b, existing, 'exam_item', 100),
    source,
    ai_confidence: num(b.ai_confidence !== undefined ? b.ai_confidence : (existing ? existing.ai_confidence : null), 'ai_confidence'),
    verified: bit(b.verified !== undefined ? b.verified : (existing ? existing.verified : 1), 1, 'verified'),
  };
}

const routes = [
  {
    method: 'GET',
    path: '/api/records',
    handler: async (ctx) => {
      const scope = acl.grantScope(ctx.user, 'r.member_id', 'r.id');
      const where = [scope.sql];
      const args = [...scope.args];
      const memberId = toId(ctx.u.searchParams.get('member_id'));
      if (memberId) { where.push('r.member_id = ?'); args.push(memberId); }
      const category = cleanStr(ctx.u.searchParams.get('category'), 20);
      if (category) { where.push('r.category = ?'); args.push(category); }
      const verified = ctx.u.searchParams.get('verified');
      if (verified === '0' || verified === '1') { where.push('r.verified = ?'); args.push(Number(verified)); }
      const limit = Math.min(Math.max(Number(ctx.u.searchParams.get('limit') || 200) || 200, 1), 1000);
      const offset = Math.max(Number(ctx.u.searchParams.get('offset') || 0) || 0, 0);
      args.push(limit, offset);
      return ctx.db.prepare(`SELECT r.*, m.name AS member_name
        FROM records r JOIN members m ON m.id = r.member_id
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(NULLIF(r.visit_date,''), r.created_at) DESC, r.id DESC
        LIMIT ? OFFSET ?`).all(...args);
    },
  },
  {
    method: 'POST',
    path: '/api/records',
    handler: async (ctx) => {
      const b = await readJson(ctx.req);
      const v = recordInput(b, null);
      // 先鉴权再查存在性：不可见与不存在统一 404，避免用 400/404 差异探测成员是否存在
      acl.requireWrite(ctx.db, ctx.user, { member_id: v.member_id });
      if (!ctx.db.prepare('SELECT 1 FROM members WHERE id = ?').get(v.member_id)) throw new HttpError(400, '所属成员不存在');
      const info = ctx.db.prepare(`INSERT INTO records(member_id, category, title, visit_date, hospital, doctor, chief_complaint,
          findings, diagnosis, treatment, notes, next_visit_date, department, exam_item, source, ai_confidence, verified)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(v.member_id, v.category, v.title, v.visit_date, v.hospital, v.doctor, v.chief_complaint,
          v.findings, v.diagnosis, v.treatment, v.notes, v.next_visit_date, v.department, v.exam_item, v.source, v.ai_confidence, v.verified);
      const id = Number(info.lastInsertRowid);
      fts.syncDoc(ctx.db, 'record', id);
      ctx.status = 201;
      return recordWithMember(ctx.db, id);
    },
  },
  {
    method: 'GET',
    path: '/api/records/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getRecord(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireRead(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.id });
      return {
        record: recordWithMember(ctx.db, id),
        files: ctx.db.prepare('SELECT * FROM files WHERE record_id = ? ORDER BY id').all(id),
        lab_results: ctx.db.prepare('SELECT * FROM lab_results WHERE record_id = ? ORDER BY id').all(id),
        costs: ctx.db.prepare('SELECT * FROM costs WHERE record_id = ? ORDER BY id').all(id),
      };
    },
  },
  {
    method: 'PUT',
    path: '/api/records/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getRecord(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.id });
      const b = await readJson(ctx.req);
      const v = recordInput(b, row);
      if (v.member_id !== row.member_id) {
        // 变更归属成员：新旧成员都必须可写（先鉴权后查存在性）
        acl.requireWrite(ctx.db, ctx.user, { member_id: v.member_id });
      }
      if (!ctx.db.prepare('SELECT 1 FROM members WHERE id = ?').get(v.member_id)) throw new HttpError(400, '所属成员不存在');
      ctx.db.prepare(`UPDATE records SET member_id = ?, category = ?, title = ?, visit_date = ?, hospital = ?, doctor = ?,
          chief_complaint = ?, findings = ?, diagnosis = ?, treatment = ?, notes = ?, next_visit_date = ?,
          department = ?, exam_item = ?, source = ?, ai_confidence = ?, verified = ?, updated_at = datetime('now','localtime')
        WHERE id = ?`)
        .run(v.member_id, v.category, v.title, v.visit_date, v.hospital, v.doctor, v.chief_complaint,
          v.findings, v.diagnosis, v.treatment, v.notes, v.next_visit_date, v.department, v.exam_item, v.source,
          v.ai_confidence, v.verified, id);
      fts.syncDoc(ctx.db, 'record', id);
      return recordWithMember(ctx.db, id);
    },
  },
  {
    method: 'DELETE',
    path: '/api/records/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getRecord(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.id });
      const labIds = ctx.db.prepare('SELECT id FROM lab_results WHERE record_id = ?').all(id).map((r) => r.id);
      const fileCount = Number(ctx.db.prepare('SELECT COUNT(*) AS c FROM files WHERE record_id = ?').get(id).c);
      const costCount = Number(ctx.db.prepare('SELECT COUNT(*) AS c FROM costs WHERE record_id = ?').get(id).c);
      ctx.db.prepare('DELETE FROM records WHERE id = ?').run(id);   // files/costs 置 NULL，lab_results 级联删除
      fts.removeDoc(ctx.db, 'record', id);
      for (const lid of labIds) fts.removeDoc(ctx.db, 'indicator', lid);
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'record_delete', resource_type: 'record', resource_id: id, ip: ctx.ip,
        detail: { title: row.title, lab_results_deleted: labIds.length, files_unlinked: fileCount, costs_unlinked: costCount },
      });
      return { ok: true, deleted_lab_results: labIds.length, files_unlinked: fileCount, costs_unlinked: costCount };
    },
  },
  {
    method: 'POST',
    path: '/api/records/:id/verify',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getRecord(ctx.db, id) : null;
      if (!row) throw new HttpError(404, NOT_FOUND);
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.id });
      const b = await readJson(ctx.req);
      const ids = Array.isArray(b.lab_result_ids) ? b.lab_result_ids.map((v) => toId(v)).filter(Boolean) : [];
      ctx.db.exec('BEGIN');
      try {
        ctx.db.prepare("UPDATE records SET verified = 1, updated_at = datetime('now','localtime') WHERE id = ?").run(id);
        const confirm = ctx.db.prepare("UPDATE lab_results SET confirmed = 1, updated_at = datetime('now','localtime') WHERE id = ? AND record_id = ?");
        let confirmed = 0;
        for (const lid of ids) confirmed += confirm.run(lid, id).changes;
        ctx.db.exec('COMMIT');
        writeAudit(ctx.db, {
          user_id: ctx.user.id, action: 'verify', resource_type: 'record', resource_id: id, ip: ctx.ip,
          detail: { confirmed_lab_results: confirmed },
        });
        return { ok: true, record: recordWithMember(ctx.db, id), confirmed_lab_results: confirmed };
      } catch (e) {
        try { ctx.db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
        throw e;
      }
    },
  },
  {
    method: 'PUT',
    path: '/api/records/:id/grants',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_grants', '仅 owner / admin 可变更授权');
      const id = toId(ctx.params.id);
      if (!id || !getRecord(ctx.db, id)) throw new HttpError(404, NOT_FOUND);
      const b = await readJson(ctx.req);
      const grants = Array.isArray(b.grants) ? b.grants : null;
      if (!grants) throw new HttpError(400, 'grants 必须为数组');
      const seen = new Set();
      const rows = grants.map((g) => {
        const userId = toId(g && g.user_id);
        if (!userId) throw new HttpError(400, 'user_id 非法');
        if (seen.has(userId)) throw new HttpError(400, 'user_id 重复');
        seen.add(userId);
        const scope = String((g && g.scope) || 'read');
        if (!SCOPES.includes(scope)) throw new HttpError(400, 'scope 只能为 read 或 write');
        if (!ctx.db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) throw new HttpError(400, `账号 ${userId} 不存在`);
        return { user_id: userId, scope };
      });
      ctx.db.exec('BEGIN');
      try {
        ctx.db.prepare('DELETE FROM record_grants WHERE record_id = ?').run(id);
        const ins = ctx.db.prepare('INSERT INTO record_grants(user_id, record_id, scope, granted_by) VALUES(?, ?, ?, ?)');
        for (const r of rows) ins.run(r.user_id, id, r.scope, ctx.user.id);
        ctx.db.exec('COMMIT');
      } catch (e) {
        try { ctx.db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
        throw e;
      }
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'grant_change', resource_type: 'record', resource_id: id, ip: ctx.ip,
        detail: { op: 'record_grants_overwrite', count: rows.length, grants: rows },
      });
      return { ok: true, record_id: id, grants: rows };
    },
  },
];

module.exports = { routes, getRecord, recordWithMember, NOT_FOUND };
