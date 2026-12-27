'use strict';
/**
 * 审计写入（v2 §3.2 audit_logs，不含正文内容）。
 * action 取值：login | login_fail | user_change | grant_change | share_create | share_revoke |
 *              share_view | file_delete | record_delete | backup | verify
 */
const { prep } = require('./db');

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{user_id?: number|null, action: string, resource_type?: string, resource_id?: number|null, ip?: string, detail?: object}} entry
 */
function writeAudit(db, entry) {
  const e = entry || {};
  const detail = e.detail === undefined || e.detail === null ? {} : e.detail;
  prep(db, `INSERT INTO audit_logs(user_id, action, resource_type, resource_id, ip, detail)
    VALUES(?, ?, ?, ?, ?, ?)`).run(
    e.user_id ?? null,
    String(e.action || ''),
    String(e.resource_type || ''),
    e.resource_id ?? null,
    String(e.ip || ''),
    typeof detail === 'string' ? detail : JSON.stringify(detail),
  );
}

module.exports = { writeAudit };
