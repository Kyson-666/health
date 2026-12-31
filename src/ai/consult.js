'use strict';
/**
 * 问诊上下文（v2 §5.4 / P15）。
 *
 * - 上下文 = 成员画像 + 选中病历的结构化字段 + findings（转录原文）+ 该病历的检查指标（lab_results）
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

/** lab_results.flag → 中文（与 routes/lab.js 的 FLAGS 枚举一致；未知值原样透出） */
const FLAG_CN = { normal: '正常', high: '偏高', low: '偏低', abnormal_text: '异常' };

/** 数值的十进制原样字符串（不要千分位、不要科学计数；极端值 toFixed 展开后去尾零兜底） */
function plainNumber(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v ?? '');
  const s = String(n);
  if (!/e/i.test(s)) return s;
  try { return n.toFixed(20).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''); } catch { return s; }
}

/**
 * 单条 lab_result → 上下文行：
 * `- 指标：<名称>；结果 <value_num 或 value_text> <unit>；参考 <ref_text 或 ref_low-ref_high>；<flag 中文>`
 * 名称优先字典标准名 name_std，未归一行回落 indicator_raw；有 abnormal_note 追加；
 * unit 空则省略；参考区间 ref_text 优先，否则 ref_low/ref_high 拼接（只有一边则单边 ≥/≤）。
 */
function labLine(l) {
  const name = String(l.name_std || l.indicator_raw || '未命名指标').trim();
  const value = (l.value_num === null || l.value_num === undefined)
    ? String(l.value_text || '').trim()
    : plainNumber(l.value_num);
  const unit = String(l.unit || '').trim();
  let ref = String(l.ref_text || '').trim();
  if (!ref) {
    const hasLow = l.ref_low !== null && l.ref_low !== undefined;
    const hasHigh = l.ref_high !== null && l.ref_high !== undefined;
    if (hasLow && hasHigh) ref = `${plainNumber(l.ref_low)}-${plainNumber(l.ref_high)}`;
    else if (hasLow) ref = `≥${plainNumber(l.ref_low)}`;
    else if (hasHigh) ref = `≤${plainNumber(l.ref_high)}`;
  }
  let line = `- 指标：${name}；结果 ${value || '未记录'}${unit ? ' ' + unit : ''}；参考 ${ref || '无'}；${FLAG_CN[l.flag] || l.flag || '未知'}`;
  const note = String(l.abnormal_note || '').trim();
  if (note) line += `；说明：${note}`;
  return line;
}

/**
 * 组装问诊上下文。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{memberId:number, recordIds?:number[], limit?:number}} o
 *   recordIds：参与上下文的病历 id 列表。调用方（src/routes/ai.js consultContextIds）
 *   负责传入 record_ids ∪ record_id（来源绑定）的并集去重——会话带 record_id（从病历发起）
 *   时模型同样必须看到该病历全文；本模块只按 ids 查询，member_id 归属不一致的 id 自然忽略
 *   （病历被删除 → record_id 外键置 NULL / record_ids 中失效 id 落空）。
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
  // 该批病历的检查指标：对本批 record ids 一次批量查询（避免 N+1），按 record_id 分组。
  // 口径说明：问诊上下文是「病历全文」范围——用户就是在问这份病历本身，所以带出该病历下
  // **全部** lab_results（含待核对 / 未确认 confirmed=0 / 待归一 indicator_id=NULL 的行）；
  // 这是检索/对话上下文，不是统计口径（趋势等统计 = confirmed=1 AND records.verified=1，
  // 在 routes/lab.js 单独实现），因此这里**不做** confirmed / verified 过滤，
  // 仅保持与上方 records 查询一致的 member_id 归属过滤。
  const labsByRecord = new Map();
  if (rows.length) {
    const recIds = rows.map((r) => r.id);
    const labMarks = recIds.map(() => '?').join(',');
    const labs = db.prepare(`SELECT l.*, i.name_std FROM lab_results l
      LEFT JOIN indicators i ON i.id = l.indicator_id
      WHERE l.record_id IN (${labMarks}) AND l.member_id = ?
      ORDER BY l.record_id, l.id`).all(...recIds, memberId);
    for (const l of labs) {
      let group = labsByRecord.get(l.record_id);
      if (!group) { group = []; labsByRecord.set(l.record_id, group); }
      group.push(l);
    }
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
    // 文字字段之后追加该病历的结构化指标（0 项不输出标题行，输出与改前一致）
    const labs = labsByRecord.get(r.id) || [];
    if (labs.length) {
      lines.push(`检查指标（${labs.length} 项）：`);
      for (const l of labs) lines.push(labLine(l));
    }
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
