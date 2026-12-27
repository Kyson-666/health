'use strict';
/**
 * 成员路由（v2 §5.3）。
 * 新建 / 删除仅 owner；删除时级联删除其 records / files 行、磁盘原件与全部 FTS 索引。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { HttpError, readJson, cleanStr, validDate, toId } = require('../http');
const acl = require('../acl');
const fts = require('../fts');
const { writeAudit } = require('../audit');
const { reqStr } = require('./_util');

function memberRow(db, id) {
  return db.prepare(`SELECT m.*,
      (SELECT COUNT(*) FROM records r WHERE r.member_id = m.id) AS record_count,
      (SELECT COUNT(*) FROM files f WHERE f.member_id = m.id) AS file_count
    FROM members m WHERE m.id = ?`).get(id) || null;
}

function memberInput(b) {
  return {
    name: reqStr(b.name, 50, '姓名'),
    gender: cleanStr(b.gender, 10),
    birth_date: validDate(b.birth_date),
    relationship: cleanStr(b.relationship, 30),
    notes: cleanStr(b.notes, 1000),
  };
}

const routes = [
  {
    method: 'GET',
    path: '/api/members',
    handler: async (ctx) => {
      const scope = acl.grantScope(ctx.user, 'm.id', null);
      return ctx.db.prepare(`SELECT m.*,
          (SELECT COUNT(*) FROM records r WHERE r.member_id = m.id) AS record_count,
          (SELECT COUNT(*) FROM files f WHERE f.member_id = m.id) AS file_count
        FROM members m WHERE ${scope.sql} ORDER BY m.id`).all(...scope.args);
    },
  },
  {
    method: 'POST',
    path: '/api/members',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_members', '仅 owner 可新建成员');
      const b = await readJson(ctx.req);
      const v = memberInput(b);
      const info = ctx.db.prepare('INSERT INTO members(name, gender, birth_date, relationship, notes) VALUES(?, ?, ?, ?, ?)')
        .run(v.name, v.gender, v.birth_date, v.relationship, v.notes);
      ctx.status = 201;
      return memberRow(ctx.db, Number(info.lastInsertRowid));
    },
  },
  {
    method: 'GET',
    path: '/api/members/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      if (!id) throw new HttpError(404, '成员不存在');
      acl.requireRead(ctx.db, ctx.user, { member_id: id });
      const row = memberRow(ctx.db, id);
      if (!row) throw new HttpError(404, '成员不存在');
      return row;
    },
  },
  {
    method: 'PUT',
    path: '/api/members/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      if (!id) throw new HttpError(404, '成员不存在');
      acl.requireWrite(ctx.db, ctx.user, { member_id: id });
      if (!memberRow(ctx.db, id)) throw new HttpError(404, '成员不存在');
      const b = await readJson(ctx.req);
      const v = memberInput(b);
      ctx.db.prepare('UPDATE members SET name = ?, gender = ?, birth_date = ?, relationship = ?, notes = ? WHERE id = ?')
        .run(v.name, v.gender, v.birth_date, v.relationship, v.notes, id);
      return memberRow(ctx.db, id);
    },
  },
  {
    method: 'DELETE',
    path: '/api/members/:id',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'manage_members', '仅 owner 可删除成员');
      const id = toId(ctx.params.id);
      if (!id || !memberRow(ctx.db, id)) throw new HttpError(404, '成员不存在');

      // 先收集各类主键与磁盘文件名（删除后无法再查）
      const recordIds = ctx.db.prepare('SELECT id FROM records WHERE member_id = ?').all(id).map((r) => r.id);
      const labIds = ctx.db.prepare('SELECT id FROM lab_results WHERE member_id = ?').all(id).map((r) => r.id);
      const costIds = ctx.db.prepare('SELECT id FROM costs WHERE member_id = ?').all(id).map((r) => r.id);
      const policyIds = ctx.db.prepare('SELECT id FROM insurance_policies WHERE member_id = ?').all(id).map((r) => r.id);
      const fileRows = ctx.db.prepare(`SELECT id, stored_name FROM files
        WHERE member_id = ? OR record_id IN (SELECT id FROM records WHERE member_id = ?)`).all(id, id);

      ctx.db.exec('BEGIN');
      try {
        // 成员为空的附件（仅通过病历归属）显式删除，避免留下孤儿行
        const delFile = ctx.db.prepare('DELETE FROM files WHERE id = ?');
        for (const f of fileRows) delFile.run(f.id);
        ctx.db.prepare('DELETE FROM members WHERE id = ?').run(id);   // records / lab_results / costs / policies 由外键级联
        ctx.db.exec('COMMIT');
      } catch (e) {
        try { ctx.db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
        throw e;
      }

      // FTS 索引清理（应用层，不使用触发器）
      for (const rid of recordIds) fts.removeDoc(ctx.db, 'record', rid);
      for (const lid of labIds) fts.removeDoc(ctx.db, 'indicator', lid);
      for (const cid of costIds) fts.removeDoc(ctx.db, 'cost', cid);
      for (const pid of policyIds) fts.removeDoc(ctx.db, 'policy', pid);
      for (const f of fileRows) fts.removeDoc(ctx.db, 'file', f.id);

      let diskDeleted = 0;
      for (const f of fileRows) {
        try { fs.unlinkSync(path.join(config.UPLOAD_DIR, f.stored_name)); diskDeleted++; } catch { /* 文件可能已不在 */ }
      }

      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'record_delete', resource_type: 'member', resource_id: id, ip: ctx.ip,
        detail: { op: 'member_cascade', records: recordIds.length, lab_results: labIds.length, costs: costIds.length, policies: policyIds.length },
      });
      if (fileRows.length) {
        writeAudit(ctx.db, {
          user_id: ctx.user.id, action: 'file_delete', resource_type: 'member', resource_id: id, ip: ctx.ip,
          detail: { op: 'member_cascade', files: fileRows.length, disk_deleted: diskDeleted },
        });
      }
      return {
        ok: true,
        deleted: {
          records: recordIds.length,
          lab_results: labIds.length,
          costs: costIds.length,
          policies: policyIds.length,
          files: fileRows.length,
          disk_files: diskDeleted,
        },
      };
    },
  },
];

module.exports = { routes, memberRow };
