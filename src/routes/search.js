'use strict';
/**
 * 全局检索路由（v2 §5.3）。
 *
 * - 用 src/fts.js 检索；**必须传 memberIds 做 ACL 过滤**（成员级授权）
 * - 记录级授权（record_grants）单独补一遍：只保留「解析出的 record_id 命中授权」的行
 * - 每条命中再经 acl.canRead 复核（成员级 + 记录级），确保不泄露不可见数据
 * - 按 kind 分组（病历 / 指标 / 费用 / 保单 / 附件），每条带 JS 侧高亮片段（不依赖 FTS snippet）
 *
 * 统一口径（与 src/routes/lab.js 一致）：搜索属**明细 / 检索类**，**绝不按 records.verified
 * 或 lab_results.confirmed 过滤任何行**——用户必须能搜到待核对数据才能进入核对流程。
 * 但趋势（统计类）只含「confirmed=1 且 record_verified=1」的行，若不回传状态就会出现
 * 「搜得到但趋势图上没有」的观感不一致，因此 indicator / record 两类命中随行返回：
 *   record_verified：所属病历（record 命中为病历自身）的核对状态 0=待核对 / 1=已核对
 *   confirmed     ：指标行自身的确认状态 0=未确认（不进趋势）/ 1=已确认
 * 其他 kind（cost / policy / file）不带这两个字段。
 */
const config = require('../config');
const { HttpError, cleanStr, toId } = require('../http');
const acl = require('../acl');
const fts = require('../fts');

const KIND_LABELS = { record: '病历', indicator: '指标', cost: '费用', policy: '保单', file: '附件' };
const KIND_ORDER = ['record', 'indicator', 'cost', 'policy', 'file'];
const TYPE_ALIASES = {
  record: 'record', indicator: 'indicator', cost: 'cost', policy: 'policy', file: 'file',
  病历: 'record', 指标: 'indicator', 费用: 'cost', 保单: 'policy', 附件: 'file',
};

/** 命中行 → 关联病历 id（用于记录级授权判定；保单无病历关联） */
function resolveRecordId(db, kind, refId) {
  if (kind === 'record') return Number(refId);
  const table = { indicator: 'lab_results', cost: 'costs', file: 'files' }[kind];
  if (!table) return null;
  const row = db.prepare(`SELECT record_id FROM ${table} WHERE id = ?`).get(Number(refId));
  return row ? (row.record_id ?? null) : null;
}

/** IN 子句分批大小（避免 hits 较多时占位符超出 SQLite 变量上限） */
const IN_CHUNK = 400;

/** `SELECT ... WHERE x IN` + 分批占位符，返回合并行（空集合不发 SQL） */
function selectIn(db, sqlBeforeIn, ids) {
  const list = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const rows = [];
  for (let i = 0; i < list.length; i += IN_CHUNK) {
    const part = list.slice(i, i + IN_CHUNK);
    rows.push(...db.prepare(`${sqlBeforeIn} (${part.map(() => '?').join(',')})`).all(...part));
  }
  return rows;
}

/** 状态位归一为 0/1（records.verified 迁移默认 1、lab_results.confirmed 默认 0，均 INTEGER） */
const toBit = (v) => (Number(v) === 1 ? 1 : 0);

/**
 * 批量取命中行的核对状态，键为 `${kind}:${ref_id}`。
 * 只做「补字段」，不参与任何过滤（检索类口径）。用 WHERE id IN 分批查，避免逐条 N+1。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<{kind:string, ref_id:number}>} hits
 * @returns {Map<string, {record_verified:number, confirmed?:number}>}
 */
function loadVerifyStates(db, hits) {
  const states = new Map();
  const labIds = hits.filter((h) => h.kind === 'indicator').map((h) => h.ref_id);
  const recIds = hits.filter((h) => h.kind === 'record').map((h) => h.ref_id);
  // LEFT JOIN：孤儿索引行（病历已被删）也不丢字段，record_verified 退化为 0=待核对
  for (const r of selectIn(db, `SELECT l.id AS id, l.confirmed AS confirmed, r.verified AS record_verified
      FROM lab_results l LEFT JOIN records r ON r.id = l.record_id WHERE l.id IN`, labIds)) {
    states.set(`indicator:${r.id}`, { record_verified: toBit(r.record_verified), confirmed: toBit(r.confirmed) });
  }
  for (const r of selectIn(db, 'SELECT id AS id, verified AS verified FROM records WHERE id IN', recIds)) {
    states.set(`record:${r.id}`, { record_verified: toBit(r.verified) });
  }
  return states;
}

/** 取命中位置前后的片段（避免把 2 万字原文整段返回） */
function snippetOf(orig, q, radius = 80) {
  const text = String(orig ?? '');
  const segs = fts.highlight(text, q);
  const hitIdx = segs.findIndex((s) => s.hit);
  if (hitIdx < 0) return text.slice(0, radius * 2);
  let pos = 0;
  for (let i = 0; i < hitIdx; i++) pos += segs[i].text.length;
  const hitLen = segs[hitIdx].text.length;
  const start = Math.max(0, pos - radius);
  const end = Math.min(text.length, pos + hitLen + radius);
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

const routes = [
  {
    method: 'GET',
    path: '/api/search',
    handler: async (ctx) => {
      const sp = ctx.u.searchParams;
      const q = cleanStr(sp.get('q'), 100);
      if (!q) throw new HttpError(400, '请输入检索关键词');

      const typeRaw = cleanStr(sp.get('type'), 20);
      let kinds = null;
      if (typeRaw) {
        const k = TYPE_ALIASES[typeRaw];
        if (!k) throw new HttpError(400, 'type 取值非法（record/indicator/cost/policy/file 或 病历/指标/费用/保单/附件）');
        kinds = [k];
      }

      const memberId = toId(sp.get('member_id'));
      if (memberId && !acl.canRead(ctx.db, ctx.user, { member_id: memberId })) throw new HttpError(404, '资源不存在');

      const limit = Math.min(Math.max(Number(sp.get('limit') || config.SEARCH_LIMIT) || config.SEARCH_LIMIT, 1), 200);
      const full = acl.isFullAccess(ctx.user);
      const memberIds = acl.accessibleMemberIds(ctx.db, ctx.user);
      const recordGrantIds = full
        ? []
        : ctx.db.prepare('SELECT record_id FROM record_grants WHERE user_id = ?').all(ctx.user.id).map((r) => r.record_id);

      // 1) 成员级：必须传 memberIds 做 ACL 过滤
      let hits = memberIds.length ? fts.search(ctx.db, q, { kinds, memberIds, limit }) : [];
      // 2) 记录级：补一遍（后续逐条 canRead 复核，只保留命中记录级授权的行）
      if (recordGrantIds.length) {
        hits = hits.concat(fts.search(ctx.db, q, { kinds, limit: Math.min(limit * 4, 500) }));
      }

      const seen = new Set();
      const items = [];
      // 核对状态批量预取（一次 IN 查询拿齐 indicator / record 两类，避免循环内 N+1）
      const verifyStates = loadVerifyStates(ctx.db, hits);
      for (const h of hits) {
        if (!KIND_LABELS[h.kind]) continue;
        const key = `${h.kind}:${h.ref_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const recordId = resolveRecordId(ctx.db, h.kind, h.ref_id);
        if (!acl.canRead(ctx.db, ctx.user, { member_id: h.member_id, record_id: recordId })) continue;
        if (memberId && h.member_id !== memberId) continue;
        const memberRow = h.member_id ? ctx.db.prepare('SELECT name FROM members WHERE id = ?').get(h.member_id) : null;
        const orig = String(h.orig ?? '');
        const snippet = snippetOf(orig, q);
        const vs = verifyStates.get(key);
        items.push({
          kind: h.kind,
          label: KIND_LABELS[h.kind],
          ref_id: h.ref_id,
          member_id: h.member_id ?? null,
          member_name: memberRow ? memberRow.name : '',
          record_id: recordId,
          // 检索类不过滤，仅随行标注状态（供前端解释「此处搜得到但趋势图没有」）
          ...((h.kind === 'indicator' || h.kind === 'record')
            ? { record_verified: vs ? vs.record_verified : 0 }
            : null),
          ...(h.kind === 'indicator' ? { confirmed: vs ? vs.confirmed : 0 } : null),
          title: orig.split('\n')[0] || '',
          snippet,
          highlight: fts.highlight(snippet, q),
          score: h.score,
        });
      }

      items.sort((a, b) => (a.score - b.score) || (a.kind === b.kind ? a.ref_id - b.ref_id : KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)));

      const groups = {};
      for (const k of KIND_ORDER) groups[k] = { kind: k, label: KIND_LABELS[k], count: 0, items: [] };
      for (const it of items) {
        groups[it.kind].items.push(it);
        groups[it.kind].count += 1;
      }

      return {
        query: q,
        type: typeRaw || null,
        member_id: memberId || null,
        total: items.length,
        groups,
      };
    },
  },
];

module.exports = { routes, KIND_LABELS, KIND_ORDER };
