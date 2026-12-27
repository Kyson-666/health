'use strict';
/**
 * 全文检索：FTS5 + CJK bigram 预分词（方案见 docs/m0-验证记录.md §3.2，勿另发明方案）。
 *
 * - 入库：CJK 连续段拆重叠 bigram（低密度脂蛋白 → 低密 度脂 脂蛋 蛋白），单字段落保留单字；
 *         ASCII/数字整词小写保留；空白分隔。原文另存 orig（UNINDEXED）。
 * - 查询：CJK 段转 bigram phrase（"脂蛋 蛋白"），ASCII 词转 phrase，多段 AND，bm25 升序。
 * - 单字 CJK 查询 bigram 无法覆盖 → search 内部用 orig LIKE 兜底（限条数）。
 * - 高亮不依赖 FTS snippet → 在 JS 侧对 orig 做定位高亮。
 * - 索引同步是应用层职责（触发器无法做 JS 分词），不使用触发器。
 */
const { SEARCH_LIMIT } = require('./config');

const CJK_CLASS = '\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\u3005\\u3007';
const CJK_RE = new RegExp(`[${CJK_CLASS}]`);
/** 一个「部件」= 一段连续 CJK，或一个 ASCII/数字整词（允许内部 - _ . / 连接） */
const PART_RE = new RegExp(`[${CJK_CLASS}]+|[A-Za-z0-9]+(?:[-_./][A-Za-z0-9]+)*`, 'g');

/** NFKC 归一：全角数字/字母 → 半角，兼容字符归一；不改变 CJK 语义 */
function normalizeText(text) {
  return String(text ?? '').normalize('NFKC');
}

/** 抽取有序部件 [{type:'cjk'|'word', text}]（不改变大小写） */
function extractParts(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(PART_RE)) {
    const t = m[0];
    if (!t) continue;
    out.push({ type: CJK_RE.test(t[0]) ? 'cjk' : 'word', text: t });
  }
  return out;
}

/** 文本 → 索引 token 数组 */
function tokens(text) {
  const out = [];
  for (const p of extractParts(normalizeText(text))) {
    if (p.type === 'word') { out.push(p.text.toLowerCase()); continue; }
    const chars = Array.from(p.text);
    if (chars.length === 1) { out.push(chars[0]); continue; }   // 单字段落保留单字
    for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
  }
  return out;
}

/** 文本 → 写入 FTS 列的 bigram 化字符串 */
function indexText(text) {
  return tokens(text).join(' ');
}

/** 部件 → FTS5 phrase；单字 CJK 返回 ''（bigram 无法覆盖，交由 LIKE 兜底） */
function phraseOf(part) {
  if (part.type === 'word') return `"${part.text.toLowerCase()}"`;
  const chars = Array.from(part.text);
  if (chars.length < 2) return '';
  const bigrams = [];
  for (let i = 0; i + 1 < chars.length; i++) bigrams.push(chars[i] + chars[i + 1]);
  return `"${bigrams.join(' ')}"`;
}

/** 查询串 → FTS5 表达式（多段 AND）；无可用部件时返回空串 */
function queryExpr(q) {
  const parts = extractParts(normalizeText(q)).map(phraseOf).filter(Boolean);
  return parts.join(' AND ');
}

function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * 写入/更新一条索引（先删后插，kind+ref_id 唯一）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{kind:string, ref_id:number, member_id?:number|null, title?:string, body?:string}} doc
 */
function indexDoc(db, doc) {
  const kind = String(doc.kind);
  const refId = Number(doc.ref_id);
  removeDoc(db, kind, refId);
  const title = String(doc.title ?? '');
  const body = String(doc.body ?? '');
  const orig = [title, body].filter((s) => s !== '').join('\n');
  db.prepare('INSERT INTO docs_fts(kind, ref_id, member_id, title, body, orig) VALUES(?,?,?,?,?,?)')
    .run(kind, refId, doc.member_id ?? null, indexText(title), indexText(body), orig);
}

/** 删除一条索引 */
function removeDoc(db, kind, ref_id) {
  db.prepare('DELETE FROM docs_fts WHERE kind = ? AND ref_id = ?').run(String(kind), Number(ref_id));
}

/**
 * 检索。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} q
 * @param {{kinds?: string[], memberIds?: number[], limit?: number}} [opts]
 * @returns {Array<{kind:string, ref_id:number, member_id:number|null, orig:string, score:number}>} 按 bm25 升序
 */
function search(db, q, opts = {}) {
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : SEARCH_LIMIT;
  const kinds = Array.isArray(opts.kinds) && opts.kinds.length ? opts.kinds.map(String) : null;
  const memberIds = Array.isArray(opts.memberIds) && opts.memberIds.length
    ? opts.memberIds.map(Number).filter((n) => Number.isFinite(n))
    : null;

  const parts = extractParts(normalizeText(q));
  if (!parts.length) return [];
  const ftsExpr = parts.map(phraseOf).filter(Boolean).join(' AND ');
  const singleCjk = parts
    .filter((p) => p.type === 'cjk' && Array.from(p.text).length === 1)
    .map((p) => p.text);
  if (!ftsExpr && !singleCjk.length) return [];

  const where = [];
  const args = [];
  if (ftsExpr) { where.push('docs_fts MATCH ?'); args.push(ftsExpr); }
  for (const ch of singleCjk) { where.push("orig LIKE ? ESCAPE '\\'"); args.push(`%${escapeLike(ch)}%`); }
  if (kinds) { where.push(`kind IN (${kinds.map(() => '?').join(',')})`); args.push(...kinds); }
  if (memberIds) { where.push(`member_id IN (${memberIds.map(() => '?').join(',')})`); args.push(...memberIds); }

  const scoreExpr = ftsExpr ? 'bm25(docs_fts)' : '0';
  const order = ftsExpr ? 'score ASC, rowid ASC' : 'rowid ASC';
  const sql = `SELECT kind, ref_id, member_id, orig, ${scoreExpr} AS score
    FROM docs_fts
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY ${order}
    LIMIT ?`;
  args.push(limit);
  return db.prepare(sql).all(...args).map((r) => ({
    kind: r.kind,
    ref_id: r.ref_id,
    member_id: r.member_id,
    orig: r.orig,
    score: r.score,
  }));
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 在原文上做定位高亮（不依赖 FTS snippet）。
 * @param {string} orig 原文
 * @param {string} q 查询串
 * @returns {Array<{text: string, hit: boolean}>} 按原文顺序切分的片段，hit=true 为命中
 */
function highlight(orig, q) {
  const text = String(orig ?? '');
  const needles = new Set();
  for (const p of extractParts(q)) needles.add(p.text);
  for (const p of extractParts(normalizeText(q))) needles.add(p.text);

  const ranges = [];
  for (const needle of needles) {
    const re = new RegExp(escapeRe(needle), 'gi');
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      ranges.push([m.index, m.index + m[0].length]);
    }
  }
  if (!ranges.length) return [{ text, hit: false }];

  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }

  const out = [];
  let pos = 0;
  for (const [s, e] of merged) {
    if (s > pos) out.push({ text: text.slice(pos, s), hit: false });
    out.push({ text: text.slice(s, e), hit: true });
    pos = e;
  }
  if (pos < text.length) out.push({ text: text.slice(pos), hit: false });
  return out;
}

/** 各 kind 的索引内容来源（v2 §3.2 / 任务 2.3） */
const SOURCES = [
  {
    kind: 'record',
    sql: 'SELECT id, member_id, title, category, hospital, department, diagnosis, findings, notes FROM records',
    title: (r) => r.title,
    body: (r) => [r.category, r.hospital, r.department, r.diagnosis, r.findings, r.notes],
  },
  {
    kind: 'indicator',
    sql: 'SELECT id, member_id, indicator_raw, value_text, unit FROM lab_results',
    title: (r) => r.indicator_raw,
    body: (r) => [r.value_text, r.unit],
  },
  {
    kind: 'cost',
    sql: 'SELECT id, member_id, item, hospital, note FROM costs',
    title: (r) => r.item,
    body: (r) => [r.hospital, r.note],
  },
  {
    kind: 'policy',
    sql: 'SELECT id, member_id, product_name, insurer, policy_no, coverage_summary, notes FROM insurance_policies',
    title: (r) => r.product_name,
    body: (r) => [r.insurer, r.policy_no, r.coverage_summary, r.notes],
  },
  {
    kind: 'file',
    sql: 'SELECT id, member_id, original_name, description FROM files',
    title: (r) => r.original_name,
    body: (r) => [r.description],
  },
];

const joinLines = (arr) => arr.map((v) => String(v ?? '')).filter((s) => s !== '').join('\n');

/**
 * 全量重建 docs_fts（清空后遍历五类业务表重新索引）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Record<string, number>} 各 kind 索引条数
 */
function rebuildAll(db) {
  db.exec('DELETE FROM docs_fts');
  const counts = {};
  for (const src of SOURCES) {
    const rows = db.prepare(src.sql).all();
    let n = 0;
    for (const r of rows) {
      indexDoc(db, {
        kind: src.kind,
        ref_id: r.id,
        member_id: r.member_id ?? null,
        title: src.title(r),
        body: joinLines(src.body(r)),
      });
      n++;
    }
    counts[src.kind] = n;
  }
  return counts;
}

/**
 * 按 kind 从业务表重读一行并同步索引（字段来源与 rebuildAll 完全一致）。
 * 业务写路径（增/改）统一调用本函数，避免各处手工拼字段导致漂移。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {'record'|'indicator'|'cost'|'policy'|'file'} kind
 * @param {number} id 业务行主键
 * @returns {boolean} 行存在并已索引返回 true；行已不存在则移除索引并返回 false
 */
function syncDoc(db, kind, id) {
  const src = SOURCES.find((s) => s.kind === kind);
  if (!src) throw new Error(`未知索引类型: ${kind}`);
  const row = db.prepare(`${src.sql} WHERE id = ?`).get(Number(id));
  if (!row) { removeDoc(db, kind, id); return false; }
  indexDoc(db, {
    kind,
    ref_id: row.id,
    member_id: row.member_id ?? null,
    title: src.title(row),
    body: joinLines(src.body(row)),
  });
  return true;
}

module.exports = {
  indexText,
  queryExpr,
  indexDoc,
  removeDoc,
  search,
  highlight,
  rebuildAll,
  syncDoc,
  normalizeText,
  extractParts,
};
