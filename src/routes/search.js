'use strict';
/**
 * 全局检索路由（v2 §5.3）。
 *
 * - 用 src/fts.js 检索；**必须传 memberIds 做 ACL 过滤**（成员级授权）
 * - 记录级授权（record_grants）单独补一遍：只保留「解析出的 record_id 命中授权」的行
 * - 每条命中再经 acl.canRead 复核（成员级 + 记录级），确保不泄露不可见数据
 * - 按 kind 分组（病历 / 指标 / 费用 / 保单 / 附件），每条带 JS 侧高亮片段（不依赖 FTS snippet）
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
        items.push({
          kind: h.kind,
          label: KIND_LABELS[h.kind],
          ref_id: h.ref_id,
          member_id: h.member_id ?? null,
          member_name: memberRow ? memberRow.name : '',
          record_id: recordId,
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
