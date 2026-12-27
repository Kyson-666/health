'use strict';
/**
 * 问诊上下文（v2 §5.4 / P15）。
 *
 * - 上下文 = 成员画像 + 选中病历的结构化字段 + findings（转录原文）
 * - 总长度上限 20000 字，超出截断并由调用方在响应里提示（context_truncated）
 * - 发送前由调用方脱敏（desensitize），本模块不发送任何数据
 */
const { HttpError } = require('../http');

/** 档案上下文总字符上限 */
const CONTEXT_LIMIT = 20000;
const TRUNCATE_NOTE = '\n…（档案内容过长，已截断）';
/** 携带的最近历史消息条数 / 单条字符上限 */
const HISTORY_LIMIT = 12;
const HISTORY_MSG_LIMIT = 2000;
/** 单次提问长度上限 */
const QUESTION_MAX = 2000;

/**
 * 组装问诊上下文。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{memberId:number, recordIds?:number[], limit?:number}} o
 * @returns {{text:string, truncated:boolean, chars:number, record_count:number}}
 */
function buildContext(db, o = {}) {
  const memberId = Number(o.memberId);
  const m = db.prepare('SELECT * FROM members WHERE id = ?').get(memberId);
  if (!m) throw new HttpError(404, '成员不存在');

  const parts = [];
  const profile = `【家庭成员】${m.name}${m.gender ? '，' + m.gender : ''}${m.birth_date ? '，出生日期 ' + m.birth_date : ''}`
    + `${m.relationship ? '（关系：' + m.relationship + '）' : ''}`
    + (m.notes ? `\n【既往史/备注】${String(m.notes).slice(0, 1000)}` : '');
  parts.push(profile);

  const ids = (Array.isArray(o.recordIds) ? o.recordIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  let rows = [];
  if (ids.length) {
    const marks = ids.map(() => '?').join(',');
    rows = db.prepare(`SELECT * FROM records WHERE id IN (${marks}) AND member_id = ?
      ORDER BY COALESCE(NULLIF(visit_date,''), created_at) DESC, id DESC`).all(...ids, memberId);
  }
  for (const r of rows) {
    const lines = [`【病历 #${r.id}】[${r.category}] ${r.title}`];
    const meta = [r.visit_date && '就诊日期 ' + r.visit_date, r.hospital, r.department, r.doctor && r.doctor + ' 医生']
      .filter(Boolean).join('，');
    if (meta) lines.push(meta);
    if (r.chief_complaint) lines.push('主诉：' + r.chief_complaint);
    if (r.findings) lines.push('检查所见/报告原文：\n' + r.findings);
    if (r.diagnosis) lines.push('诊断：' + r.diagnosis);
    if (r.treatment) lines.push('处理与治疗：' + r.treatment);
    if (r.notes) lines.push('备注：' + r.notes);
    if (r.next_visit_date) lines.push('下次复诊：' + r.next_visit_date);
    parts.push(lines.join('\n'));
  }
  if (!rows.length) {
    parts.push('【说明】本次会话未指定病历，请基于成员档案回答；涉及具体报告细节时说明「未提供该报告全文」。');
  }

  let text = parts.join('\n\n');
  let truncated = false;
  const limit = Number(o.limit) > 0 ? Number(o.limit) : CONTEXT_LIMIT;
  if (text.length > limit) {
    text = text.slice(0, Math.max(0, limit - TRUNCATE_NOTE.length)) + TRUNCATE_NOTE;
    truncated = true;
  }
  return { text, truncated, chars: text.length, record_count: rows.length };
}

/** 最近历史消息（正序），单条截断到 HISTORY_MSG_LIMIT */
function loadHistory(db, chatId) {
  return db.prepare('SELECT role, content FROM ai_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?')
    .all(Number(chatId), HISTORY_LIMIT)
    .reverse()
    .map((h) => ({
      role: h.role === 'assistant' ? 'assistant' : 'user',
      content: String(h.content || '').slice(0, HISTORY_MSG_LIMIT),
    }));
}

module.exports = {
  CONTEXT_LIMIT,
  TRUNCATE_NOTE,
  HISTORY_LIMIT,
  HISTORY_MSG_LIMIT,
  QUESTION_MAX,
  buildContext,
  loadHistory,
};
