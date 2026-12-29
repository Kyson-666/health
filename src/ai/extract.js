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
 */
const { HttpError } = require('../http');
const provider = require('./provider');
const prompts = require('./prompts');
const desensitize = require('./desensitize');
const normalize = require('./normalize');
const pdftext = require('./pdftext');

/** 提示词里携带的字典条数上限（v2 §6.1：前 200 项） */
const MAX_DICT_ITEMS = 200;
/** 提示词里携带的 transcript 总字数上限（超出截断，降低耗时与超时风险） */
const MAX_TRANSCRIPT_CHARS = 30000;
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

/** 响应级结构校验：不合格直接抛 502（任务 failed，不写业务表） */
function validateShape(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(502, 'AI 返回的抽取结果不是 JSON 对象');
  }
  if (parsed.error) throw new HttpError(502, `AI 未能抽取该资料：${String(parsed.error).slice(0, 100)}`);
  if (!Array.isArray(parsed.items)) throw new HttpError(502, 'AI 返回的抽取结果缺少 items 数组');
  if (!String(parsed.title ?? '').trim()) throw new HttpError(502, 'AI 返回的抽取结果缺少标题');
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
  // 提示词瘦身：transcript 超 30000 字截断（span 校验仍用完整文本）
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

/**
 * 抽取 + 归一（路由层调用）。
 * @returns {Promise<{parsed:object, record:object, items:Array, cost:object|null, stats:object,
 *   confidence:number|null, truncated:boolean, original_chars:number, prompt_chars:number}>}
 */
async function extractAndNormalize(o = {}) {
  const parsed = await extractFromTranscript(o);
  const trimmed = truncatePages(o.pages, o.maxTranscriptChars);
  return {
    parsed,
    ...normalize.normalizeExtraction({ parsed, pages: o.pages, dictionary: o.dictionary }),
    truncated: trimmed.truncated,
    original_chars: trimmed.original_chars,
    prompt_chars: trimmed.prompt_chars,
  };
}

module.exports = {
  MAX_DICT_ITEMS,
  MAX_TRANSCRIPT_CHARS,
  TRANSCRIPT_GATE_CHARS,
  loadDictionary,
  toPages,
  truncatePages,
  assertTranscriptReadable,
  validateShape,
  extractFromTranscript,
  extractAndNormalize,
};
