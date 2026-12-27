'use strict';
/**
 * AI 提示词（v2 §6.2）。
 *
 * - 转录段（视觉）：只逐字转录，保留表格结构与数值单位，禁止总结 / 改写 / 补全；输出 {page, text}
 * - 抽取段（文本）：本轮仅放常量占位，M2b 实现调用；抽取段只看转录文本，禁止直接看图
 * - 本文件只放提示词与消息构造，不含任何端点地址或密钥
 */

/** 转录段系统提示词（视觉模型） */
const TRANSCRIBE_SYSTEM = [
  '你是一名严谨的医疗资料逐字转录助手。',
  '任务：把用户提供的这一页医疗资料图片逐字转录成文本。',
  '硬性要求：',
  '1. 只转录图片上真实存在的内容，禁止总结、改写、补充、推断或纠错；确实看不清的字符用「□」占位。',
  '2. 保留原始结构：表格一律用 Markdown 表格输出（表头、分隔行、每一行每一列都要保留），不得合并、拆行或省略。',
  '3. 数值、单位、参考范围与提示符号原样保留（如 5.6 mmol/L、↑、↓、阴性、阳性），不做换算、不做归一、不做解释。',
  '4. 文本中出现的占位符（如 [NAME]、[NAME2]、[ID]、[PHONE]、[ADDR]、[NO]）必须原样保留，不得替换成具体内容，也不得删除或改写格式。',
  '5. 不要输出任何解释、前后缀或代码块标记。',
  '输出格式：只输出一个 JSON 对象，形如 {"page": <页码>, "text": "<该页转录文本>"}；text 内的换行用 \\n 转义。',
].join('\n');

/**
 * 构造转录段消息。
 * @param {{page:number, imageDataUrl:string, context?:string}} o context 为来源文件名等文本上下文（发送前会被脱敏）
 */
function buildTranscribeMessages({ page, imageDataUrl, context = '' }) {
  const lines = [`第 ${page} 页。`];
  if (context) lines.push(`来源文件：${context}`);
  lines.push('请按系统要求逐字转录这一页，并只输出 JSON。');
  return [
    { role: 'system', content: TRANSCRIBE_SYSTEM },
    {
      role: 'user',
      content: [
        { type: 'text', text: lines.join('\n') },
        { type: 'image_url', image_url: { url: imageDataUrl } },
      ],
    },
  ];
}

/**
 * 抽取段（文本模型）系统提示词 —— M2b 实现调用，本轮仅占位常量，不参与任何请求。
 * 约束来源 v2 §6.2：只允许输出 JSON；items[] 每条必须带
 * raw_name / value / unit / ref / flag / page / span / confidence；cost 无则 null；
 * 字段分工禁止复述；抽取段只看转录文本，禁止直接看图。
 */
const EXTRACT_SYSTEM = [
  '你是一名严谨的医疗报告结构化抽取助手。输入是检查报告的逐字转录文本。',
  '只允许输出一个 JSON 对象，不要输出任何解释、前后缀或代码块标记。',
  'items[] 每条必须带 raw_name / value / unit / ref / flag / page / span / confidence；cost 无则 null。',
  '只依据转录文本抽取，禁止推断未出现的内容；字段分工禁止互相复述。',
].join('\n');

module.exports = {
  TRANSCRIBE_SYSTEM,
  EXTRACT_SYSTEM,
  buildTranscribeMessages,
};
