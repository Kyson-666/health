'use strict';
/**
 * 附件路由（v2 §5.3 + §4.7.1 原件不可变 / design-review §3）。
 *
 * - POST /api/upload：流式写盘，磁盘文件名为随机 stored_name（保留扩展名），
 *   绝不改写 / 转码 / 重命名；边写边算 SHA-256 存 files.sha256
 * - 一条 record 可挂多个附件（files.record_id 一对多），上传时校验 record 属于该 member
 * - GET /api/files：member_id / record_id / doc_kind 过滤，返回 missing / sha256 / page_count
 * - GET /api/file/:id：Range、inline/attachment（?download=1 强制附件）、SVG 收紧 CSP
 * - DELETE /api/files/:id：必须 ?confirm=true，仅 owner/admin，写审计 file_delete
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { HttpError, readJson, cleanStr, toId } = require('../http');
const acl = require('../acl');
const fts = require('../fts');
const { writeAudit } = require('../audit');
const { int, pickEnum } = require('./_util');

const MIME = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.txt': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip', '.dcm': 'application/dicom',
};

function mimeFromExt(ext) {
  return MIME[String(ext || '').toLowerCase()] || 'application/octet-stream';
}

function getFile(db, id) {
  return db.prepare('SELECT * FROM files WHERE id = ?').get(id) || null;
}

function filePath(row) {
  return path.join(config.UPLOAD_DIR, row.stored_name);
}

function withMissing(row) {
  let missing = false;
  try { fs.statSync(filePath(row)); } catch { missing = true; }
  return { ...row, missing };
}

const routes = [
  {
    method: 'GET',
    path: '/api/files',
    handler: async (ctx) => {
      const scope = acl.grantScope(ctx.user, 'f.member_id', 'f.record_id');
      const where = [scope.sql];
      const args = [...scope.args];
      const memberId = toId(ctx.u.searchParams.get('member_id'));
      if (memberId) { where.push('f.member_id = ?'); args.push(memberId); }
      const recordId = toId(ctx.u.searchParams.get('record_id'));
      if (recordId) { where.push('f.record_id = ?'); args.push(recordId); }
      const docKind = cleanStr(ctx.u.searchParams.get('doc_kind'), 20);
      if (docKind) { where.push('f.doc_kind = ?'); args.push(docKind); }
      const limit = Math.min(Math.max(Number(ctx.u.searchParams.get('limit') || 1000) || 1000, 1), 1000);
      args.push(limit);
      const rows = ctx.db.prepare(`SELECT f.*, m.name AS member_name, r.title AS record_title
        FROM files f LEFT JOIN members m ON m.id = f.member_id LEFT JOIN records r ON r.id = f.record_id
        WHERE ${where.join(' AND ')}
        ORDER BY f.id DESC LIMIT ?`).all(...args);
      return rows.map(withMissing);
    },
  },
  {
    method: 'POST',
    path: '/api/upload',
    handler: async (ctx) => {
      const u = ctx.u;
      const memberId = toId(u.searchParams.get('member_id'));
      if (!memberId || !ctx.db.prepare('SELECT 1 FROM members WHERE id = ?').get(memberId)) {
        throw new HttpError(400, '所属成员不存在');
      }
      const recordId = toId(u.searchParams.get('record_id'));
      if (recordId) {
        const r = ctx.db.prepare('SELECT id, member_id FROM records WHERE id = ?').get(recordId);
        if (!r || r.member_id !== memberId) throw new HttpError(400, '关联记录不存在或不属于该成员');
      }
      acl.requireWrite(ctx.db, ctx.user, recordId ? { member_id: memberId, record_id: recordId } : { member_id: memberId });

      const docKind = pickEnum(u.searchParams.get('doc_kind') || '其他', config.DOC_KINDS, 'doc_kind', '其他');
      const pageCountRaw = int(u.searchParams.get('page_count'), 'page_count');
      const pageCount = pageCountRaw === null ? 0 : pageCountRaw;
      if (pageCount < 0) throw new HttpError(400, 'page_count 不能为负数');
      const description = cleanStr(u.searchParams.get('description'), 500);

      let original = '';
      try { original = decodeURIComponent(ctx.req.headers['x-file-name'] || ''); } catch { original = ''; }
      original = path.basename(String(original).replace(/[\\/]+/g, '_')).trim().slice(0, 200) || '未命名文件';
      const extMatch = /\.([A-Za-z0-9]{1,10})$/.exec(original);
      const ext = extMatch ? '.' + extMatch[1].toLowerCase() : '';
      const stored = crypto.randomBytes(16).toString('hex') + ext;

      fs.mkdirSync(config.UPLOAD_DIR, { recursive: true });
      const fp = path.join(config.UPLOAD_DIR, stored);

      return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const ws = fs.createWriteStream(fp);
        let size = 0;
        let done = false;
        const fail = (code, msg) => {
          if (done) return;
          done = true;
          try { ws.destroy(); } catch { /* 已关闭 */ }
          try { fs.unlinkSync(fp); } catch { /* 可能未创建 */ }
          reject(new HttpError(code, msg));
        };
        ctx.req.on('data', (chunk) => {
          if (done) return;
          size += chunk.length;
          if (size > config.MAX_UPLOAD) { fail(413, '文件超过大小限制'); ctx.req.destroy(); return; }
          hash.update(chunk);
          if (!ws.write(chunk)) { ctx.req.pause(); ws.once('drain', () => ctx.req.resume()); }
        });
        ctx.req.on('error', () => fail(500, '上传中断'));
        ws.on('error', () => fail(500, '写入文件失败'));
        ctx.req.on('end', () => {
          if (done) return;
          ws.end(() => {
            if (done) return;
            done = true;
            const sha256 = hash.digest('hex');
            let mime = String(ctx.req.headers['content-type'] || '').split(';')[0].trim();
            if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime)) mime = mimeFromExt(ext);
            try {
              const info = ctx.db.prepare(`INSERT INTO files(member_id, record_id, stored_name, original_name, mime_type, size, description, doc_kind, sha256, page_count)
                VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(memberId, recordId, stored, original, mime || 'application/octet-stream', size, description, docKind, sha256, pageCount);
              const id = Number(info.lastInsertRowid);
              fts.syncDoc(ctx.db, 'file', id);
              ctx.status = 201;
              resolve({
                ok: true, id, member_id: memberId, record_id: recordId,
                original_name: original, mime_type: mime || 'application/octet-stream',
                size, sha256, doc_kind: docKind, page_count: pageCount,
              });
            } catch (e) {
              try { fs.unlinkSync(fp); } catch { /* 忽略 */ }
              reject(e);
            }
          });
        });
      });
    },
  },
  {
    method: 'GET',
    path: '/api/files/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getFile(ctx.db, id) : null;
      if (!row) throw new HttpError(404, '资源不存在');
      acl.requireRead(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      return withMissing(row);
    },
  },
  {
    method: 'PUT',
    path: '/api/files/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getFile(ctx.db, id) : null;
      if (!row) throw new HttpError(404, '资源不存在');
      acl.requireWrite(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      const b = await readJson(ctx.req);
      const description = b.description === undefined ? row.description : cleanStr(b.description, 500);
      const originalName = b.original_name === undefined
        ? row.original_name
        : (path.basename(String(b.original_name).replace(/[\\/]+/g, '_')).trim().slice(0, 200) || row.original_name);
      const docKind = b.doc_kind === undefined ? row.doc_kind : pickEnum(b.doc_kind, config.DOC_KINDS, 'doc_kind');
      let recordId = row.record_id;
      if (b.record_id !== undefined) {
        recordId = b.record_id === null || b.record_id === '' ? null : toId(b.record_id);
        if (b.record_id !== null && b.record_id !== '' && !recordId) throw new HttpError(400, 'record_id 非法');
        if (recordId) {
          const r = ctx.db.prepare('SELECT id, member_id FROM records WHERE id = ?').get(recordId);
          if (!r) throw new HttpError(400, '关联记录不存在');
          if (row.member_id && r.member_id !== row.member_id) throw new HttpError(400, '关联记录不属于该成员');
          acl.requireWrite(ctx.db, ctx.user, { member_id: r.member_id, record_id: recordId });
        }
      }
      ctx.db.prepare('UPDATE files SET description = ?, original_name = ?, doc_kind = ?, record_id = ? WHERE id = ?')
        .run(description, originalName, docKind, recordId, id);
      fts.syncDoc(ctx.db, 'file', id);
      return withMissing(getFile(ctx.db, id));
    },
  },
  {
    method: 'DELETE',
    path: '/api/files/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getFile(ctx.db, id) : null;
      if (!row) throw new HttpError(404, '资源不存在');
      acl.requireCap(ctx.user, 'delete_originals', '仅 owner / admin 可删除原件');
      if (ctx.u.searchParams.get('confirm') !== 'true') {
        throw new HttpError(400, '删除原件不可恢复，请携带 ?confirm=true 二次确认');
      }
      // 删除原件会切断指标溯源（lab_results.source_span 指向原件页），需在响应中提示
      const affectedLab = row.record_id
        ? Number(ctx.db.prepare('SELECT COUNT(*) AS c FROM lab_results WHERE record_id = ?').get(row.record_id).c)
        : 0;
      const unlinkedPolicies = Number(ctx.db.prepare('SELECT COUNT(*) AS c FROM insurance_policies WHERE attachment_id = ?').get(id).c);
      ctx.db.prepare('DELETE FROM files WHERE id = ?').run(id);   // insurance_policies.attachment_id 由外键置 NULL
      fts.removeDoc(ctx.db, 'file', id);
      let diskDeleted = false;
      try { fs.unlinkSync(filePath(row)); diskDeleted = true; } catch { /* 文件可能已不在 */ }
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'file_delete', resource_type: 'file', resource_id: id, ip: ctx.ip,
        detail: {
          original_name: row.original_name, size: row.size, sha256: row.sha256,
          disk_deleted: diskDeleted, affected_lab_results: affectedLab,
        },
      });
      return {
        ok: true,
        disk_deleted: diskDeleted,
        affected_lab_results: affectedLab,
        policies_unlinked: unlinkedPolicies,
        note: affectedLab > 0 ? `该原件关联 ${affectedLab} 条指标，删除后这些指标将失去原文溯源` : '该原件未关联指标',
      };
    },
  },
  {
    method: 'HEAD',
    path: '/api/file/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getFile(ctx.db, id) : null;
      if (!row) throw new HttpError(404, '文件不存在');
      acl.requireRead(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      const fp = filePath(row);
      let stat;
      try { stat = fs.statSync(fp); } catch { throw new HttpError(404, '文件已丢失，请重新上传或删除该记录'); }
      const type = row.mime_type || 'application/octet-stream';
      const inlineOk = /^(image\/|video\/|audio\/|application\/pdf\b|text\/plain\b)/.test(type);
      const disposition = (ctx.u.searchParams.get('download') || !inlineOk ? 'attachment' : 'inline')
        + `; filename*=UTF-8''${encodeURIComponent(row.original_name)}`;
      const base = {
        'Content-Type': type,
        'Content-Disposition': disposition,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
        'Content-Length': stat.size,
      };
      if (type === 'image/svg+xml') base['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";
      ctx.res.writeHead(200, base);
      ctx.res.end();
      return undefined;
    },
  },
  {
    method: 'GET',
    path: '/api/file/:id',
    handler: async (ctx) => {
      const id = toId(ctx.params.id);
      const row = id ? getFile(ctx.db, id) : null;
      if (!row) throw new HttpError(404, '文件不存在');
      acl.requireRead(ctx.db, ctx.user, { member_id: row.member_id, record_id: row.record_id });
      const fp = filePath(row);
      let stat;
      try { stat = fs.statSync(fp); } catch { throw new HttpError(404, '文件已丢失，请重新上传或删除该记录'); }

      const type = row.mime_type || 'application/octet-stream';
      // 仅媒体/文档类允许 inline 预览；HTML 等可执行类型一律强制下载，防存储型 XSS
      const inlineOk = /^(image\/|video\/|audio\/|application\/pdf\b|text\/plain\b)/.test(type);
      const disposition = (ctx.u.searchParams.get('download') || !inlineOk ? 'attachment' : 'inline')
        + `; filename*=UTF-8''${encodeURIComponent(row.original_name)}`;
      const base = {
        'Content-Type': type,
        'Content-Disposition': disposition,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      };
      if (type === 'image/svg+xml') base['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";

      const { req, res } = ctx;
      if (req.method === 'HEAD') {
        res.writeHead(200, { ...base, 'Content-Length': stat.size });
        res.end();
        return undefined;
      }
      const range = req.headers.range;
      const m = range && /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (m) {
        let s = m[1] === '' ? null : Number(m[1]);
        let e = m[2] === '' ? null : Number(m[2]);
        if (s === null && e !== null) { s = Math.max(0, stat.size - e); e = stat.size - 1; }
        else { if (s === null) s = 0; if (e === null || e >= stat.size) e = stat.size - 1; }
        if (s <= e && s < stat.size) {
          res.writeHead(206, { ...base, 'Content-Range': `bytes ${s}-${e}/${stat.size}`, 'Content-Length': e - s + 1 });
          fs.createReadStream(fp, { start: s, end: e }).pipe(res);
          return undefined;
        }
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return undefined;
      }
      res.writeHead(200, { ...base, 'Content-Length': stat.size });
      fs.createReadStream(fp).pipe(res);
      return undefined;
    },
  },
];

module.exports = { routes, getFile, withMissing, mimeFromExt };
