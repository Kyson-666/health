'use strict';
/**
 * 备份与导出（v2 §5.6）。
 *
 * - GET /api/backup（owner / admin）：`VACUUM INTO` 一致性 DB 快照 + data/uploads/ 全部原件 → 流式 zip
 *   （不整体读入内存；原件字节原样打包，zip 内 SHA-256 与库内 files.sha256 一致）
 * - GET /api/export（owner / admin，可按 member_id）：JSON 导出，含新表（lab_results / indicators /
 *   costs / insurance_policies）与上游扩展列（records.* / files.* 全列）
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { HttpError, toId } = require('../http');
const acl = require('../acl');
const { writeAudit } = require('../audit');
const { ZipStreamWriter } = require('../util/zip');
const { randomHex } = require('../util/ids');
const { today } = require('../util/dates');

/** 递归列出上传目录下的全部文件（zip 内路径统一用 / 分隔） */
function listUploads(dir, prefix = 'uploads/') {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    const fp = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listUploads(fp, `${prefix}${ent.name}/`));
    else if (ent.isFile()) out.push({ name: `${prefix}${ent.name}`, path: fp });
  }
  return out;
}

const routes = [
  {
    method: 'GET',
    path: '/api/backup',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'backup_restore', '仅 owner / admin 可备份导出');
      const stamp = today();
      ctx.res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`家庭健康档案完整备份-${stamp}.zip`)}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });

      // 1) DB 一致性快照（避免直接复制运行中的 WAL 库）
      const tmp = path.join(config.DATA_DIR, `backup-tmp-${Date.now()}-${randomHex(8)}.db`);
      ctx.db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const writer = new ZipStreamWriter(ctx.res);
      try {
        await writer.addFile('archive.db', tmp);
      } finally {
        try { fs.unlinkSync(tmp); } catch { /* 已清理 */ }
      }

      // 2) 全部原件（磁盘上存在的都打包；已丢失的原件由 GET /api/files 的 missing 标记暴露）
      const uploads = listUploads(config.UPLOAD_DIR);
      for (const u of uploads) await writer.addFile(u.name, u.path);

      await writer.end();
      writeAudit(ctx.db, {
        user_id: ctx.user.id, action: 'backup', resource_type: 'backup', resource_id: null, ip: ctx.ip,
        detail: { kind: 'zip', files: uploads.length },
      });
      return undefined;   // 响应已由 zip 流写完
    },
  },
  {
    method: 'GET',
    path: '/api/export',
    handler: async (ctx) => {
      acl.requireCap(ctx.user, 'backup_restore', '仅 owner / admin 可导出');
      const db = ctx.db;
      const memberId = toId(ctx.u.searchParams.get('member_id'));
      let memberName = '';
      if (memberId) {
        const m = db.prepare('SELECT id, name FROM members WHERE id = ?').get(memberId);
        if (!m) throw new HttpError(404, '成员不存在');
        memberName = m.name;
      }
      const scoped = (sql) => (memberId ? db.prepare(`${sql} WHERE member_id = ? ORDER BY id`).all(memberId) : db.prepare(`${sql} ORDER BY id`).all());
      const data = {
        exported_at: new Date().toISOString(),
        version: config.APP_VERSION,
        ...(memberId ? { member_id: memberId } : {}),
        members: memberId ? db.prepare('SELECT * FROM members WHERE id = ?').all(memberId) : db.prepare('SELECT * FROM members ORDER BY id').all(),
        records: scoped('SELECT * FROM records'),
        files: scoped('SELECT * FROM files'),
        lab_results: scoped('SELECT * FROM lab_results'),
        indicators: db.prepare('SELECT * FROM indicators ORDER BY chart_sort, id').all(),
        costs: scoped('SELECT * FROM costs'),
        insurance_policies: scoped('SELECT * FROM insurance_policies'),
        ai_chats: scoped('SELECT * FROM ai_chats'),
        ai_messages: memberId
          ? db.prepare('SELECT x.* FROM ai_messages x JOIN ai_chats c ON c.id = x.chat_id WHERE c.member_id = ? ORDER BY x.id').all(memberId)
          : db.prepare('SELECT * FROM ai_messages ORDER BY id').all(),
      };
      const prefix = memberId ? `${memberName}-存档导出-` : '家庭健康档案导出-';
      if (typeof ctx.res.setHeader === 'function') {
        ctx.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${prefix}${today()}.json`)}`);
      }
      writeAudit(db, {
        user_id: ctx.user.id, action: 'backup', resource_type: 'export', resource_id: memberId || null, ip: ctx.ip,
        detail: { kind: 'json', member_id: memberId || null },
      });
      return data;
    },
  },
];

module.exports = { routes, listUploads };
