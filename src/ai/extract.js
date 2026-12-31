'use strict';
/**
 * 抽取段（v2 §6.1 / §6.2）。
 *
 * - 输入只有 transcript 文本（按页组织）+ 指标字典别名表（前 200 项），**禁止**把图片发给抽取模型
 *   （抽取段只看转录文本，保证 source_span 可校验）
 * - 发送前脱敏（复用 desensitize），模型返回后回填再入库
 * - 发送前质量门禁（assertTranscriptReadable）：transcript 乱码时抛 422 中文提示，
 *   不把垃圾发给抽取模型（否则模型在 error 字段自述乱码，文案不可行动）
 * - 响应级结构错误（非 JSON / 非对象 / 缺 items / 缺 title）→ 抛 502，路由把任务置 failed 且不写业务表
 * - 条目级必填字段缺失交给 normalize 降级为低置信待确认（不整体失败）
 * - 大报告（transcript 总字数 > MAX_TRANSCRIPT_CHARS）**按页分片多次抽取再合并**
 *   （planChunks + runChunks + mergeChunks）：不再「只发前 30000 字、后面整页丢弃」，
 *   既避免超长报告单次调用过慢/超时（实测 24 页报告单次 300s 仍可能超时），也不丢后面页的指标；
 *   小报告（总字数 ≤ MAX_TRANSCRIPT_CHARS）仍单次调用，提示词 / 校验 / 返回字段完全不变。
 */
const { HttpError } = require('../http');
const provider = require('./provider');
const prompts = require('./prompts');
const desensitize = require('./desensitize');
const normalize = require('./normalize');
const pdftext = require('./pdftext');

/** 提示词里携带的字典条数上限（v2 §6.1：前 200 项） */
const MAX_DICT_ITEMS = 200;
/**
 * 小报告单次抽取的 transcript 总字数上限：总字数 ≤ 此值走原有单次路径；
 * 超过则按页分片（EXTRACT_CHUNK_CHARS）多次抽取再合并，**不再截断丢数据**。
 * 仅剩的截断兜底：单个分片里某页自身 > 30000 字时，由 planChunks 把该页截到 30000。
 */
const MAX_TRANSCRIPT_CHARS = 30000;
/** 大报告分片：单个分片的 transcript 目标字数上限（降低单次调用耗时与超时风险） */
const EXTRACT_CHUNK_CHARS = 12000;
/** 大报告分片：分片并发上限（对网关限流友好） */
const EXTRACT_CHUNK_CONCURRENCY = 2;
/**
 * 质量门禁抽样上限：拼接 pages 文本的前 5000 有效字符做 looksLikeText 判定
 * （背景事故：视觉模型把页图转成字体流二进制乱码时，若直接发给抽取模型，
 * 模型在 error 字段自述乱码 → 整单失败且文案不可行动；此处改为发送前拦截）。
 */
const TRANSCRIPT_GATE_CHARS = 5000;

function parseAliases(raw) {
  if (Array.isArray(raw)) return raw.map((s) => String(s));
  try {
    const v = JSON.parse(String(raw || '[]'));
    return Array.isArray(v) ? v.map((s) => String(s)) : [];
  } catch { return []; }
}

/** 指标字典（提示词取前 200 项；归一匹配用全量） */
function loadDictionary(db) {
  return db.prepare('SELECT id, name_std, aliases, unit_default, ref_template, grp FROM indicators ORDER BY chart_sort, id')
    .all()
    .map((r) => ({ ...r, aliases: parseAliases(r.aliases) }));
}

/**
 * 按总字数上限截断 transcript（按页顺序累加，超出部分整页丢弃、当前页截断）。
 * 归一 / span 校验仍用**完整**页文本，只有发给模型的内容被截断。
 * 现在只服务「总字数 ≤ MAX_TRANSCRIPT_CHARS」的单次路径（该场景下等于不截断）；
 * 大报告改走 planChunks 分片，不再丢弃后面的页。
 * @param {Array<{page:number, text:string}>} pages
 * @param {number} [limit]
 * @returns {{pages: Array<{page:number, text:string}>, truncated: boolean, original_chars: number, prompt_chars: number}}
 */
function truncatePages(pages, limit = MAX_TRANSCRIPT_CHARS) {
  const src = Array.isArray(pages) ? pages : [];
  const max = Number(limit) > 0 ? Number(limit) : MAX_TRANSCRIPT_CHARS;
  let original = 0;
  let used = 0;
  let truncated = false;
  const out = [];
  for (const p of src) {
    const text = String((p && p.text) || '');
    original += text.length;
    const remain = max - used;
    if (remain <= 0) { truncated = true; continue; }
    if (text.length <= remain) {
      out.push({ page: p.page, text });
      used += text.length;
    } else {
      out.push({ page: p.page, text: text.slice(0, remain) });
      used += remain;
      truncated = true;
    }
  }
  return { pages: out, truncated, original_chars: original, prompt_chars: used };
}

/** 各页 transcript 字数合计（判定是否走分片路径、回填 original_chars 用） */
function totalChars(pages) {
  let n = 0;
  for (const p of (Array.isArray(pages) ? pages : [])) n += String((p && p.text) || '').length;
  return n;
}

/**
 * 大报告按页分片（只切「页与页」，绝不把一页拆到两片，也不让同一页出现在两片里）。
 * - 按页顺序累加，每片尽量 ≤ chunkChars（默认 EXTRACT_CHUNK_CHARS）；
 * - 单页自身 > chunkChars → 该页单独成片（**不截断**）；
 * - 单页 > MAX_TRANSCRIPT_CHARS（30000）→ 该页截断到 30000 并标记 truncated:true（唯一的截断兜底）；
 * - 空页 / 空白页 / 非数组入参 → 安全跳过（不会产生空片）。
 * @param {Array<{page:number, text:string}>} pages
 * @param {number} [chunkChars]
 * @returns {{chunks: Array<Array<{page:number, text:string}>>, truncated: boolean, original_chars: number, prompt_chars: number}}
 */
function planChunks(pages, chunkChars = EXTRACT_CHUNK_CHARS) {
  const src = Array.isArray(pages) ? pages : [];
  const max = Number(chunkChars) > 0 ? Number(chunkChars) : EXTRACT_CHUNK_CHARS;
  let original = 0;
  let sent = 0;
  let truncated = false;
  const chunks = [];
  let cur = [];
  let curLen = 0;
  const flush = () => {
    if (cur.length) { chunks.push(cur); cur = []; curLen = 0; }
  };
  for (const p of src) {
    let text = String((p && p.text) || '');
    original += text.length;
    if (text.trim() === '') continue;              // 空白页无信息量，不进片（也不产生空片）
    if (text.length > MAX_TRANSCRIPT_CHARS) {     // 单页兜底：超 30000 字才截断
      text = text.slice(0, MAX_TRANSCRIPT_CHARS);
      truncated = true;
    }
    if (text.length > max) {                      // 单页超分片上限 → 独占一片（不截断）
      flush();
      chunks.push([{ page: p.page, text }]);
      sent += text.length;
      continue;
    }
    if (curLen + text.length > max) flush();
    cur.push({ page: p.page, text });
    curLen += text.length;
    sent += text.length;
  }
  flush();
  return { chunks, truncated, original_chars: original, prompt_chars: sent };
}

/** transcript → 按页组织（页码升序，跳过空页） */
function toPages(transcript) {
  const pages = (transcript || [])
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({ page: Number(e.page), text: String(e.text || '') }))
    .filter((p) => Number.isInteger(p.page) && p.text.trim() !== '');
  pages.sort((a, b) => a.page - b.page);
  return pages;
}

/**
 * 抽取段质量门禁：拼接各页文本（取前 TRANSCRIPT_GATE_CHARS 个有效字符即可），
 * 复用 pdftext.looksLikeText 判定；乱码时不把垃圾发给抽取模型，直接抛 422
 * 中文可行动提示（路由 catch → markFailed 会把这句写入 ai_jobs.error，
 * 前端按 HttpError 状态码 + 原文展示，不再得到泛化 502）。
 */
function assertTranscriptReadable(pages) {
  const parts = [];
  let eff = 0;
  for (const p of pages) {
    const text = String((p && p.text) || '');
    if (!text) continue;
    parts.push(text);
    eff += pdftext.countEffective(text);
    if (eff >= TRANSCRIPT_GATE_CHARS) break;
  }
  if (pdftext.looksLikeText(parts.join('\n'))) return;
  throw new HttpError(422, '转录文本疑似乱码（常见原因：视觉模型不支持图片或识别异常）。请在设置页确认「识别模型」具备图像识别能力，或对该任务重试转录。');
}

/**
 * 响应级结构校验：不合格直接抛 502（任务 failed，不写业务表）。
 * @param {object} parsed
 * @param {{requireTitle?: boolean}} [opts] requireTitle 默认 true（单次路径旧行为）；
 *   分片路径传 false —— 每片只覆盖部分页，标题由「第一个非空片」在合并阶段决定。
 */
function validateShape(parsed, opts = {}) {
  const requireTitle = opts.requireTitle !== false;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(502, 'AI 返回的抽取结果不是 JSON 对象');
  }
  if (parsed.error) throw new HttpError(502, `AI 未能抽取该资料：${String(parsed.error).slice(0, 100)}`);
  if (!Array.isArray(parsed.items)) throw new HttpError(502, 'AI 返回的抽取结果缺少 items 数组');
  if (requireTitle && !String(parsed.title ?? '').trim()) throw new HttpError(502, 'AI 返回的抽取结果缺少标题');
  return parsed;
}

/**
 * 调抽取模型并返回已回填的原始 JSON。
 * @param {object} o
 * @param {import('node:sqlite').DatabaseSync} [o.db]
 * @param {Array<{page:number, text:string}>} o.pages
 * @param {Array} [o.dictionary]
 * @param {object|null} [o.session] 脱敏 session
 * @param {string} [o.model]
 * @param {number} [o.timeoutMs]
 * @param {Function} [o.transport]
 * @returns {Promise<object>}
 */
async function extractFromTranscript(o = {}) {
  const pages = Array.isArray(o.pages) ? o.pages : [];
  if (!pages.length) throw new HttpError(400, '尚无转录文本，无法抽取');
  assertTranscriptReadable(pages);
  const dictionary = Array.isArray(o.dictionary) ? o.dictionary : [];
  // 单次路径（小报告）：总字数 ≤ MAX_TRANSCRIPT_CHARS 时等于不截断；
  // 直接调用本函数处理超长 transcript 时仍按旧语义截断（大报告请走 extractAndNormalize 的分片路径）
  const trimmed = truncatePages(pages, o.maxTranscriptChars);
  const messages = prompts.buildExtractMessages({
    pages: trimmed.pages,
    dictionary: dictionary.slice(0, MAX_DICT_ITEMS),
  });
  const masked = desensitize.maskMessages(o.session || null, messages);
  const raw = await provider.chat({
    db: o.db,
    messages: masked,
    purpose: 'extract_model',
    model: o.model,
    timeoutMs: o.timeoutMs,
    transport: o.transport,
  });
  const parsed = validateShape(provider.extractJson(raw));
  return desensitize.unmaskDeep(o.session || null, parsed);
}

/* ------------------------------ 大报告：按页分片抽取 + 合并 ------------------------------ */

/** 合并时「取第一个非空值」的标量字段 */
const MERGE_FIRST_FIELDS = ['title', 'category', 'member_name', 'visit_date', 'hospital',
  'department', 'doctor', 'exam_item', 'next_visit_date'];
/** 合并时「按片顺序拼接 + 完全相同字符串去重」的长文本字段 */
const MERGE_TEXT_FIELDS = ['findings', 'diagnosis', 'treatment', 'notes', 'chief_complaint', 'abnormal_summary'];

const isBlankValue = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/** 分片失败时给原错误补上「第 X/Y 片」（不吞错：状态码与原因保持原样，路由 markFailed 后可重试） */
function annotateChunk(e, i, total) {
  if (!(total > 1)) return e;
  const msg = String((e && e.message) || e || '未知错误');
  const err = new HttpError(Number(e && e.status) > 0 ? Number(e.status) : 502, `${msg}（第 ${i}/${total} 片）`);
  if (e && e.retryable !== undefined) err.retryable = e.retryable;
  return err;
}

/**
 * 并发上限执行分片任务（worker 池）。
 * - 结果严格按分片顺序返回（与完成先后无关）；
 * - 任一任务抛错 → 记录首个错误、不再启动后续分片，最后整体抛出（不吞错）。
 */
async function runChunks(tasks, concurrency = EXTRACT_CHUNK_CONCURRENCY) {
  const list = Array.isArray(tasks) ? tasks : [];
  const workers = Math.max(1, Math.min(Number(concurrency) > 0 ? Number(concurrency) : 1, list.length || 1));
  const results = new Array(list.length);
  let next = 0;
  let firstErr = null;
  const run = async () => {
    while (firstErr === null && next < list.length) {
      const i = next++;
      try { results[i] = await list[i](); } catch (e) { if (firstErr === null) firstErr = e; }
    }
  };
  const pool = [];
  for (let k = 0; k < workers; k++) pool.push(run());
  await Promise.all(pool);
  if (firstErr) throw firstErr;
  return results;
}

/** 为每个分片构造一次抽取调用（返回 {..parsed} 或 {skip:true, error}） */
function buildChunkTasks(o, plan) {
  const dictionary = Array.isArray(o.dictionary) ? o.dictionary : [];
  const session = o.session || null;
  const total = plan.chunks.length;
  return plan.chunks.map((chunk, i) => async () => {
    const messages = prompts.buildExtractMessages({
      pages: chunk,
      dictionary: dictionary.slice(0, MAX_DICT_ITEMS),
    });
    const masked = desensitize.maskMessages(session, messages);
    try {
      const raw = await provider.chat({
        db: o.db,
        messages: masked,
        purpose: 'extract_model',
        model: o.model,
        timeoutMs: o.timeoutMs,
        transport: o.transport,
      });
      const parsed = provider.extractJson(raw);
      // 该片自述无法抽取（封面页 / 空白页 / 与医疗无关）→ 跳过该片，不算结构错误
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.error) {
        return { skip: true, error: String(parsed.error) };
      }
      // 结构错误（非对象 / 缺 items）不静默：仍按 502 抛（分片不要求 title）
      return desensitize.unmaskDeep(session, validateShape(parsed, { requireTitle: false }));
    } catch (e) {
      throw annotateChunk(e, i + 1, total);
    }
  });
}

/**
 * 合并各分片结果（按分片顺序）。
 * - 标量字段取第一个非空值；文本字段拼接各片非空值（完全相同字符串去重，\n 连接）；
 * - items 按片顺序全部拼接；cost 取第一个非空（否则 null）；顶层 error 丢弃（跳过逻辑已处理）。
 * @param {Array<object>} parts
 * @returns {object}
 */
function mergeChunks(parts) {
  const list = (Array.isArray(parts) ? parts : []).filter((p) => p && typeof p === 'object' && !Array.isArray(p));
  const out = {};
  for (const k of MERGE_FIRST_FIELDS) {
    const hit = list.find((p) => !isBlankValue(p[k]));
    out[k] = hit ? hit[k] : '';
  }
  for (const k of MERGE_TEXT_FIELDS) {
    const seen = new Set();
    const segs = [];
    for (const p of list) {
      if (isBlankValue(p[k])) continue;
      const s = String(p[k]);
      if (seen.has(s)) continue;            // 完全相同字符串去重
      seen.add(s);
      segs.push(s);
    }
    out[k] = segs.join('\n');
  }
  out.items = [];
  for (const p of list) if (Array.isArray(p.items)) out.items.push(...p.items);
  const costHit = list.find((p) => p.cost !== undefined && p.cost !== null);
  out.cost = costHit ? costHit.cost : null;
  delete out.error;
  return out;
}

/**
 * 抽取 + 归一（路由层调用）。
 * @returns {Promise<{parsed:object, record:object, items:Array, cost:object|null, stats:object,
 *   confidence:number|null, truncated:boolean, original_chars:number, prompt_chars:number}>}
 */
async function extractAndNormalize(o = {}) {
  const pages = Array.isArray(o.pages) ? o.pages : [];
  const limit = Number(o.maxTranscriptChars) > 0 ? Number(o.maxTranscriptChars) : MAX_TRANSCRIPT_CHARS;

  /* 小报告：总字数 ≤ limit → 完全走原有单次路径（行为 / 提示词 / 返回字段不变） */
  if (totalChars(pages) <= limit) {
    const parsed = await extractFromTranscript(o);
    const trimmed = truncatePages(pages, limit);
    return {
      parsed,
      ...normalize.normalizeExtraction({ parsed, pages: o.pages, dictionary: o.dictionary }),
      truncated: trimmed.truncated,
      original_chars: trimmed.original_chars,
      prompt_chars: trimmed.prompt_chars,
    };
  }

  /* 大报告：按页分片并发抽取再合并（覆盖全部页，不再丢弃后面的页） */
  if (!pages.length) throw new HttpError(400, '尚无转录文本，无法抽取');
  assertTranscriptReadable(pages);          // 乱码先拦（422），不浪费 N 次模型调用
  const plan = planChunks(pages, o.chunkChars);
  const parts = await runChunks(buildChunkTasks(o, plan), EXTRACT_CHUNK_CONCURRENCY);

  const parsedList = [];
  let firstSkip = '';
  for (const p of parts) {
    if (p && p.skip) {                      // 封面页 / 空白页等无法抽取的片：跳过，不计入 items
      if (!firstSkip) firstSkip = p.error;
      continue;
    }
    parsedList.push(p);
  }
  if (!parsedList.length) {                 // 全部分片都无法抽取 → 明确失败（不静默出空草稿）
    throw new HttpError(502, `AI 未能抽取该资料：${String(firstSkip).slice(0, 100)}`);
  }

  const merged = mergeChunks(parsedList);
  return {
    parsed: merged,
    ...normalize.normalizeExtraction({ parsed: merged, pages, dictionary: o.dictionary }),
    truncated: plan.truncated,              // 分片覆盖全部页时为 false，仅单页超 30000 字被截断才 true
    original_chars: plan.original_chars,
    prompt_chars: plan.prompt_chars,
  };
}

module.exports = {
  MAX_DICT_ITEMS,
  MAX_TRANSCRIPT_CHARS,
  EXTRACT_CHUNK_CHARS,
  EXTRACT_CHUNK_CONCURRENCY,
  TRANSCRIPT_GATE_CHARS,
  loadDictionary,
  toPages,
  truncatePages,
  planChunks,
  mergeChunks,
  assertTranscriptReadable,
  validateShape,
  extractFromTranscript,
  extractAndNormalize,
};
