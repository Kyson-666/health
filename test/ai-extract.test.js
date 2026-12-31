'use strict';
/**
 * M2b 单测：抽取 + 归一 + 幻觉防线 + commit 入库 + AI 问诊 + M2a 两项收紧。
 *
 * - 全部通过 provider.setTransport 打桩，**不打真实网络**
 * - 端点与 Key 一律用占位值（RFC 2606 保留域 .invalid + 假 Key）
 * - transcript 用「文本型 PDF 快路径」构造（确定性文本，无需视觉模型）
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord, uploadFile,
  grantMembers, DEFAULT_PW,
} = require('./_helper');

const DUMMY_BASE = 'https://ai.invalid/v1';
const DUMMY_KEY = 'sk-test-0123456789abcdef';

/* src 模块必须在 DATA_DIR 设好之后才首次加载（src/config 在 require 时读环境变量） */
let provider;
let desensitize;
let normalize;
let extract;
let consult;
let fts;

let env;
let owner;
let member;
let other;
let record;

/* ------------------------------ 夹具 ------------------------------ */

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const pngBytes = () => Buffer.from(PNG_B64, 'base64');

/**
 * 打桩 transport：
 * - opts.reply：模型回复正文（自动包成 OpenAI 兼容信封）
 * - opts.raw：直接作为 HTTP 响应体
 * - opts.stream：流式响应块数组（SSE 文本）
 * - opts.status / opts.throw / opts.delayMs / opts.inspect
 */
function makeTransport(opts = {}) {
  const calls = [];
  let active = 0;
  let peak = 0;
  const t = async (req) => {
    calls.push({
      url: req.url, headers: req.headers, raw: req.body, body: JSON.parse(req.body),
      stream: !!req.stream, timeoutMs: req.timeoutMs,
    });
    active++;
    peak = Math.max(peak, active);
    try {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.inspect) opts.inspect(req, calls.length);
      if (opts.throw) throw opts.throw;
      const status = opts.status || 200;
      const pick = (v, d) => (typeof v === 'function' ? v(req, calls.length) : (v === undefined ? d : v));
      if (req.stream) {
        if (opts.stream !== undefined) return { status, stream: pick(opts.stream, []) };
        return { status, text: JSON.stringify({ choices: [{ message: { content: pick(opts.reply, 'OK') } }] }) };
      }
      if (opts.raw !== undefined) return { status, text: String(pick(opts.raw, '')) };
      return { status, text: JSON.stringify({ choices: [{ message: { content: pick(opts.reply, '{"page":1,"text":"转录文本"}') } }] }) };
    } finally {
      active--;
    }
  };
  t.calls = calls;
  t.peak = () => peak;
  return t;
}

function buildPdf(content) {
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  return Buffer.from(`%PDF-1.4\n${objs.join('')}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
}

/** 含文本层的 PDF：正文用 UTF-16BE hex 串承载，提取后即 transcript 原文 */
function buildTextPdf(text) {
  const hex = Buffer.from('\ufeff' + text, 'utf16le').swap16().toString('hex').toUpperCase();
  return buildPdf(`BT\n/F1 12 Tf\n72 720 Td\n<${hex}> Tj\n(ASCII-LAYER-0123456789) Tj\nET\n`);
}

/** 仿真检验报告正文（≥ 200 字，含表格与待归一指标） */
const REPORT_TEXT = [
  '检验报告单',
  '姓名：张三 性别：男 年龄：42 送检科别：内科',
  '检验日期：2026-12-20 样本：静脉血',
  '| 项目 | 结果 | 单位 | 参考区间 |',
  '| --- | --- | --- | --- |',
  '| 尿酸 UA | 458 | umol/L | 208-428 |',
  '| 血糖 GLU | 5.4 | mmol/L | 3.9-6.1 |',
  '| 乙肝表面抗原 HBsAg | 阴性 | | |',
  '| 白细胞 WBC | 3.5-9.5 | 10^9/L | |',
  '| 总胆固醇 TC | 7.10 | mmol/L | 0-5.2 |',
  '| 血清尿酸 | 460 | umol/L | 208-428 |',
  '备注：本报告仅对本次送检样本负责，检验结果供临床参考，请结合临床症状综合判断。',
  '审核者：王医生 检验者：李技师 报告日期：2026-12-20',
].join('\n');

/** 模型抽取回复（items 覆盖：正常 / 报告标记冲突 / 区间 / 幻觉三类 / 缺字段 / 三档置信度） */
function extractReply(overrides = {}) {
  const items = [
    { raw_name: '尿酸 UA', value: '458', unit: 'umol/L', ref: '208-428', flag: '↑', page: 0, span: '458', confidence: 0.9 },
    { raw_name: '血糖 GLU', value: '5.4', unit: 'mmol/L', ref: '3.9-6.1', flag: 'normal', page: 0, span: '5.4', confidence: 0.7 },
    { raw_name: '乙肝表面抗原 HBsAg', value: '阴性', unit: '', ref: '', flag: 'normal', page: 0, span: '阴性', confidence: 0.4 },
    { raw_name: '白细胞 WBC', value: '3.5-9.5', unit: '10^9/L', ref: '', flag: 'normal', page: 0, span: '3.5-9.5', confidence: 0.95 },
    { raw_name: '总胆固醇 TC', value: '7.10', unit: 'mmol/L', ref: '0-5.2', flag: 'normal', page: 0, span: '7.10', confidence: 0.95 },
    { raw_name: '虚构指标 QQQ', value: '999', unit: 'mg/L', ref: '0-1', flag: 'normal', page: 0, span: '999', confidence: 0.99 },
    { value: '460', unit: 'umol/L', ref: '208-428', flag: 'normal', page: 0, span: '460', confidence: 0.9 },
  ];
  return JSON.stringify({
    member_name: '张三',
    category: '检查报告',
    title: '血生化检验',
    exam_item: '血生化',
    visit_date: '2026-12-20',
    hospital: '协和医院',
    department: '内科',
    doctor: '王医生',
    chief_complaint: '体检复查',
    findings: REPORT_TEXT,
    diagnosis: '尿酸偏高',
    treatment: '建议复查',
    notes: '',
    next_visit_date: '',
    abnormal_summary: '尿酸 458 高于参考区间',
    items: overrides.items || items,
    cost: overrides.cost === undefined ? { total: 120, insurance: 80, self: 40 } : overrides.cost,
    ...(overrides.top || {}),
  });
}

async function makeJobWithTranscript(client, { name = '报告.pdf', text = REPORT_TEXT } = {}) {
  const up = await uploadFile(client, {
    member_id: member.id, record_id: record.id, name,
    content: buildTextPdf(text), contentType: 'application/pdf', page_count: 1,
  });
  assert.equal(up.status, 201, up.text);
  const job = await client.json('POST', '/api/ai/jobs', { body: { member_id: member.id, file_ids: [up.data.id] } });
  assert.equal(job.status, 201, job.text);
  return { jobId: job.data.id, fileId: up.data.id };
}

function businessCounts() {
  const out = {};
  for (const t of ['records', 'lab_results', 'costs', 'insurance_policies', 'files', 'audit_logs']) {
    out[t] = Number(env.db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c);
  }
  return out;
}

function commitBody(draft, over = {}) {
  // 核对页会丢弃 / 补全「必填字段缺失」的条目，commit 请求里默认不带这类条目
  const items = over.items || draft.items.filter((it) => it.raw_name && it.value);
  return {
    record: {
      category: draft.record.category,
      title: draft.record.title,
      exam_item: draft.record.exam_item,
      visit_date: draft.record.visit_date,
      hospital: draft.record.hospital,
      department: draft.record.department,
      doctor: draft.record.doctor,
      chief_complaint: draft.record.chief_complaint,
      findings: draft.record.findings,
      diagnosis: draft.record.diagnosis,
      treatment: draft.record.treatment,
      notes: draft.record.notes,
      next_visit_date: draft.record.next_visit_date,
      ...(over.record || {}),
    },
    items: items.map((it, i) => ({
      indicator_raw: it.raw_name !== undefined ? it.raw_name : it.indicator_raw,
      indicator_id: it.indicator_id,
      value_num: it.value_num,
      value_text: it.value_text,
      unit: it.unit,
      ref_low: it.ref_low,
      ref_high: it.ref_high,
      ref_text: it.ref_text,
      flag: it.flag,
      abnormal_note: it.abnormal_note,
      report_date: it.report_date,
      source_page: it.page !== undefined ? it.page : it.source_page,
      source_span: it.span !== undefined ? it.span : it.source_span,
      confidence: it.confidence,
      confirmed: over.confirmed !== undefined ? over.confirmed : 1,
      ...((over.itemPatch && over.itemPatch[i]) || {}),
    })),
    cost: over.cost === undefined
      ? { pay_date: '2026-12-20', hospital: '协和医院', item: '检验费', category: '检查', amount_total: 120, amount_insurance: 80, amount_self: 40 }
      : over.cost,
    attach_file_ids: over.attach_file_ids === undefined ? [] : over.attach_file_ids,
  };
}

before(async () => {
  env = await createEnv('fhv-aix-');
  provider = require('../src/ai/provider');
  desensitize = require('../src/ai/desensitize');
  normalize = require('../src/ai/normalize');
  extract = require('../src/ai/extract');
  consult = require('../src/ai/consult');
  fts = require('../src/fts');

  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  await owner.json('PUT', '/api/ai/config', {
    body: {
      base: DUMMY_BASE, key: DUMMY_KEY,
      transcribe_model: 'ling-3.1-flash', extract_model: 'GLM-5.3-Flash', consult_model: 'GLM-5.3-Flash',
      desensitize: 1, send_images: 1,
    },
  });
  // 重试默认 1 次 / 退避 2000ms；单测里把退避压到 5ms（真实默认值在 22 号用例里实测）
  provider.setRetryDefaults({ retries: 1, delayMs: 5 });
  member = (await createMember(owner, { name: '张三' })).data;
  other = (await createMember(owner, { name: '李四' })).data;
  record = (await createRecord(owner, member.id, { title: '体检报告' })).data;
});

after(async () => {
  provider.setTransport(null);
  provider.setRetryDefaults(null);
  if (env) await env.close();
});

/* ------------------------------ 1. extract 成功 ------------------------------ */

test('1 extract 成功：draft 结构正确、stage 推进到 ready、只发送转录文本', async () => {
  const { jobId } = await makeJobWithTranscript(owner);
  const stages = [];
  const t = makeTransport({
    reply: extractReply(),
    inspect: () => { stages.push(env.db.prepare('SELECT stage, status FROM ai_jobs WHERE id = ?').get(jobId)); },
  });
  provider.setTransport(t);

  const r = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.stage, 'ready');
  assert.equal(r.data.status, 'done');
  assert.equal(r.data.error, '');
  assert.equal(stages[0].stage, 'extract', '调模型期间 stage 应为 extract');
  assert.equal(stages[0].status, 'running');

  const draft = r.data.draft;
  assert.equal(draft.committed, false);
  assert.equal(draft.record.title, '血生化检验');
  assert.equal(draft.record.category, '检查报告');
  assert.equal(draft.record.visit_date, '2026-12-20');
  assert.equal(draft.record.hospital, '协和医院');
  assert.equal(draft.record.abnormal_summary, '尿酸 458 高于参考区间');
  assert.equal(draft.items.length, 7);
  assert.equal(draft.cost.amount_total, 120);
  assert.equal(draft.cost.valid, true);
  assert.ok(draft.stats && draft.stats.items_total === 7);
  assert.equal(draft.model, 'GLM-5.3-Flash');

  // 抽取段只看转录文本：发送内容里不得出现任何图片 data URL
  const sent = t.calls[0].raw;
  assert.ok(!sent.includes('data:image'), '抽取段禁止发送图片');
  assert.ok(sent.includes('指标字典'), '应携带指标字典');
  assert.ok(sent.includes('尿酸 UA'), '应携带转录文本');
  provider.setTransport(null);
});

/* ------------------------------ 2. extract 失败 ------------------------------ */

test('2 extract 返回非 JSON → status=failed + 业务表无新增 + transcript 保留', async () => {
  const { jobId } = await makeJobWithTranscript(owner);
  const before = businessCounts();
  provider.setTransport(makeTransport({ reply: '这不是 JSON，只是一段说明文字' }));

  const r = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(r.status, 502);

  const detail = await owner.json('GET', `/api/ai/jobs/${jobId}`);
  assert.equal(detail.data.status, 'failed');
  assert.ok(detail.data.error.length > 0);
  assert.equal(detail.data.transcript.length, 1, 'transcript 必须保留供重试');
  assert.deepEqual(businessCounts(), before, '抽取失败不得写任何业务表');

  // 缺 items 数组 / 缺标题同样 failed
  provider.setTransport(makeTransport({ reply: JSON.stringify({ title: 'x', items: 'nope' }) }));
  const r2 = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(r2.status, 502);
  provider.setTransport(makeTransport({ reply: JSON.stringify({ items: [] }) }));
  const r3 = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(r3.status, 502);
  assert.equal((await owner.json('GET', `/api/ai/jobs/${jobId}`)).data.status, 'failed');
  assert.deepEqual(businessCounts(), before);

  // retry 后可重新抽取
  const retry = await owner.json('POST', `/api/ai/jobs/${jobId}/retry`, { body: { stage: 'extract' } });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.error, '');
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const ok = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.draft.items.length, 7);
  provider.setTransport(null);
});

/* ------------------------------ 3. 字典匹配 ------------------------------ */

test('3 归一：字典精确命中 / 别名命中 / 包含命中 / 未命中 → indicator_id=NULL / std_name 兜底', () => {
  const dict = [
    { id: 1, name_std: '尿酸', aliases: ['UA', '血清尿酸'] },
    { id: 2, name_std: '低密度脂蛋白胆固醇', aliases: ['LDL-C', '低密度脂蛋白'] },
    { id: 3, name_std: '总胆固醇', aliases: ['TC'] },
  ];
  const exact = normalize.matchIndicator(dict, '尿酸', '');
  assert.equal(exact.indicator_id, 1);
  assert.equal(exact.match, 'exact');

  const alias = normalize.matchIndicator(dict, 'UA', '');
  assert.equal(alias.indicator_id, 1);
  assert.equal(alias.match, 'alias');

  const contains = normalize.matchIndicator(dict, '低密度脂蛋白 LDL-C', '');
  assert.equal(contains.indicator_id, 2);
  assert.equal(contains.match, 'contains');

  const miss = normalize.matchIndicator(dict, '未知指标 XYZ', '');
  assert.equal(miss.indicator_id, null);
  assert.equal(miss.match, null);

  const fallback = normalize.matchIndicator(dict, '未知指标 XYZ', '总胆固醇');
  assert.equal(fallback.indicator_id, 3);
  assert.equal(fallback.match, 'std_name');

  // 纯 ASCII 短别名不得越界命中（K 不命中 K+）
  const k = normalize.matchIndicator([{ id: 9, name_std: '钾', aliases: ['K'] }], 'K+', '');
  assert.equal(k.indicator_id, null);
});

test('3b 归一（走 API）：items 的 indicator_id 与未命中统计正确', async () => {
  const { jobId } = await makeJobWithTranscript(owner, { name: '字典.pdf' });
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const r = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(r.status, 200, r.text);
  const items = r.data.draft.items;
  const byName = (n) => items.find((it) => it.raw_name === n);
  assert.ok(byName('尿酸 UA').indicator_id > 0, '包含命中应落到字典');
  assert.equal(byName('尿酸 UA').indicator_name, '尿酸');
  assert.equal(byName('虚构指标 QQQ').indicator_id, null, '未命中必须为 NULL');
  assert.equal(byName('乙肝表面抗原 HBsAg').indicator_id, null);
  assert.equal(r.data.draft.stats.unmatched >= 2, true);
  provider.setTransport(null);
});

/* ------------------------------ 4. 数值 / 参考范围解析 ------------------------------ */

test('4 数值解析：458 → value_num；阴性 → value_text；3.5-9.5 → value_text + ref 解析', () => {
  assert.deepEqual(normalize.parseValue('458'), { value_num: 458, value_text: '' });
  assert.deepEqual(normalize.parseValue('阴性'), { value_num: null, value_text: '阴性' });
  assert.deepEqual(normalize.parseValue('3.5-9.5'), { value_num: null, value_text: '3.5-9.5' });
  assert.deepEqual(normalize.parseValue('458 ↑'), { value_num: 458, value_text: '' });
  assert.deepEqual(normalize.parseValue('1,234.5'), { value_num: 1234.5, value_text: '' });

  assert.deepEqual(normalize.parseRef('208-428'), { ref_low: 208, ref_high: 428, ref_text: '208-428' });
  assert.deepEqual(normalize.parseRef('0-3.12'), { ref_low: 0, ref_high: 3.12, ref_text: '0-3.12' });
  assert.deepEqual(normalize.parseRef('≤40'), { ref_low: null, ref_high: 40, ref_text: '≤40' });
  assert.deepEqual(normalize.parseRef('≥10'), { ref_low: 10, ref_high: null, ref_text: '≥10' });
  assert.deepEqual(normalize.parseRef('阴性'), { ref_low: null, ref_high: null, ref_text: '阴性' });
});

test('4b 数值解析（走 API）：区间存 value_text，ref 落 ref_low/ref_high', async () => {
  const { jobId } = await makeJobWithTranscript(owner, { name: '数值.pdf' });
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const r = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  const items = r.data.draft.items;
  const ua = items.find((it) => it.raw_name === '尿酸 UA');
  assert.equal(ua.value_num, 458);
  assert.equal(ua.value_text, '');
  assert.equal(ua.ref_low, 208);
  assert.equal(ua.ref_high, 428);
  const wbc = items.find((it) => it.raw_name === '白细胞 WBC');
  assert.equal(wbc.value_num, null);
  assert.equal(wbc.value_text, '3.5-9.5');
  const hbsag = items.find((it) => it.raw_name === '乙肝表面抗原 HBsAg');
  assert.equal(hbsag.value_num, null);
  assert.equal(hbsag.value_text, '阴性');
  provider.setTransport(null);
});

/* ------------------------------ 5. flag ------------------------------ */

test('5 flag：数值在范围内但报告标 ↑ → 以报告标记为准 + abnormal_note', () => {
  const idx = new Map([[1, normalize.buildPageIndex('血糖 GLU 5.4 mmol/L 3.9-6.1')]]);
  const it = normalize.normalizeItem(
    { raw_name: '血糖 GLU', value: '5.4', unit: 'mmol/L', ref: '3.9-6.1', flag: '↑', page: 1, span: '5.4', confidence: 0.9 },
    idx, [], '2026-12-20',
  );
  assert.equal(it.computed_flag, 'normal', '数值在参考范围内');
  assert.equal(it.report_flag, 'high');
  assert.equal(it.flag, 'high', '冲突时以报告标记为准');
  assert.match(it.abnormal_note, /以报告标记为准/);

  // 报告标记与计算一致时不写冲突说明
  const ok = normalize.normalizeItem(
    { raw_name: '血糖 GLU', value: '7.2', unit: 'mmol/L', ref: '3.9-6.1', flag: 'normal', page: 1, span: '7.2', confidence: 0.9 },
    new Map([[1, normalize.buildPageIndex('血糖 GLU 7.2 mmol/L 3.9-6.1')]]), [], '',
  );
  assert.equal(ok.flag, 'high');
  assert.equal(ok.abnormal_note, '');

  // 无报告标记时按数值比较
  assert.equal(normalize.computeFlag(458, 208, 428, ''), 'high');
  assert.equal(normalize.computeFlag(100, 208, 428, ''), 'low');
  assert.equal(normalize.computeFlag(300, 208, 428, ''), 'normal');
  assert.equal(normalize.computeFlag(null, null, null, '阳性'), 'abnormal_text');
  assert.equal(normalize.computeFlag(null, null, null, '阴性'), 'normal');
});

/* ------------------------------ 6. 幻觉防线三类 ------------------------------ */

test('6 幻觉防线：span 定位失败 / value_num 字符串未出现 / 必填字段缺失 → 全部降级低置信 + 待确认', async () => {
  const { jobId } = await makeJobWithTranscript(owner, { name: '幻觉.pdf' });
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const r = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(r.status, 200, r.text);
  const items = r.data.draft.items;
  const byName = (n) => items.find((it) => it.raw_name === n);

  // ① span 定位失败（raw_name 与 value 都不在转录文本中）
  const ghost = byName('虚构指标 QQQ');
  assert.equal(ghost.span_ok, false);
  assert.equal(ghost.confidence, 0.3);
  assert.equal(ghost.band, 'red');
  assert.equal(ghost.needs_review, true);
  assert.ok(ghost.issues.some((s) => s.startsWith('span_not_found')));
  assert.equal(ghost.span, null);

  // ② value_num 字符串形式未在转录文本出现（原文 7.10，value_num=7.1 → "7.1" 定位失败）
  const tc = byName('总胆固醇 TC');
  assert.equal(tc.span_ok, true, 'raw_name 与 value 原文可定位');
  assert.equal(tc.value_num, 7.1);
  assert.equal(tc.value_consistent, false);
  assert.equal(tc.confidence, 0.3);
  assert.equal(tc.needs_review, true);
  assert.ok(tc.issues.includes('value_not_in_text'));

  // ③ items 必填字段缺失（缺 raw_name）
  const noName = items.find((it) => it.issues.some((s) => s.startsWith('missing_fields')));
  assert.ok(noName, '应存在缺字段条目');
  assert.equal(noName.confidence, 0.3);
  assert.equal(noName.needs_review, true);
  assert.ok(noName.issues.includes('missing_fields:raw_name'));

  // 正常条目不受影响
  const ua = byName('尿酸 UA');
  assert.equal(ua.span_ok, true);
  assert.equal(ua.value_consistent, true);
  assert.equal(ua.needs_review, false);
  assert.ok(ua.span && ua.span.page === 0 && ua.span.end > ua.span.start);
  provider.setTransport(null);
});

/* ------------------------------ 7. 置信度分档 ------------------------------ */

test('7 置信度分档统计正确（≥0.85 绿 / 0.6–0.85 黄 / <0.6 红）', () => {
  assert.equal(normalize.bandOf(0.85), 'green');
  assert.equal(normalize.bandOf(0.9), 'green');
  assert.equal(normalize.bandOf(0.84), 'yellow');
  assert.equal(normalize.bandOf(0.6), 'yellow');
  assert.equal(normalize.bandOf(0.59), 'red');
  assert.equal(normalize.bandOf(0.3), 'red');

  const out = normalize.normalizeExtraction({
    parsed: {
      title: 'x',
      items: [
        { raw_name: 'A', value: '1', page: 1, span: '1', confidence: 0.9 },
        { raw_name: 'B', value: '2', page: 1, span: '2', confidence: 0.7 },
        { raw_name: 'C', value: '3', page: 1, span: '3', confidence: 0.4 },
        { raw_name: 'D', value: '4', page: 1, span: '4', confidence: 0.9 },
      ],
    },
    pages: [{ page: 1, text: 'A 1 B 2 C 3 D 4' }],
    dictionary: [],
  });
  assert.deepEqual(out.stats.confidence, { green: 2, yellow: 1, red: 1 });
  assert.equal(out.stats.items_total, 4);
  assert.equal(out.stats.span_ok, 4);
  assert.equal(out.stats.value_checked, 4);
  assert.equal(out.stats.value_inconsistent, 0);
  assert.equal(out.stats.needs_review, 1);
  assert.equal(out.stats.avg_confidence, 0.73);
  assert.equal(out.confidence, 0.73);
});

test('7b 分档统计（走 API）：与 draft.stats 一致', async () => {
  const { jobId } = await makeJobWithTranscript(owner, { name: '分档.pdf' });
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const r = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  const stats = r.data.draft.stats;
  assert.equal(stats.items_total, 7);
  assert.equal(stats.confidence.green + stats.confidence.yellow + stats.confidence.red, 7);
  assert.equal(stats.span_failed >= 1, true);
  assert.equal(stats.value_inconsistent >= 1, true);
  assert.equal(stats.missing_fields >= 1, true);
  assert.equal(stats.needs_review >= 3, true);
  provider.setTransport(null);
});

/* ------------------------------ 8. commit ------------------------------ */

test('8 commit：单事务写入 + FTS 同步 + confirmed 位 + 审计 + job 收口', async () => {
  const { jobId, fileId } = await makeJobWithTranscript(owner, { name: '入库.pdf' });
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const ex = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(ex.status, 200, ex.text);
  const draft = ex.data.draft;
  provider.setTransport(null);

  // E1：请求体显式带 verified: 1 也必须被忽略，AI 入库一律待核对
  const body = commitBody(draft, { attach_file_ids: [fileId], record: { verified: 1 } });
  const r = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, { body });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.data.ok, true);
  const recordId = r.data.record_id;
  assert.ok(recordId > 0);
  assert.equal(r.data.item_ids.length, body.items.length);
  assert.equal(r.data.confirmed_items, body.items.length);
  assert.ok(r.data.cost_id > 0);
  assert.deepEqual(r.data.attached_file_ids, [fileId]);

  const rec = env.db.prepare('SELECT * FROM records WHERE id = ?').get(recordId);
  assert.equal(rec.source, 'ai');
  assert.equal(rec.verified, 0, 'AI 入库默认待核对，且不接受前端 verified 覆盖');
  assert.equal(rec.member_id, member.id);
  assert.equal(rec.title, '血生化检验');
  assert.equal(Number(rec.ai_confidence), Number(draft.confidence));

  const labs = env.db.prepare('SELECT * FROM lab_results WHERE record_id = ? ORDER BY id').all(recordId);
  assert.equal(labs.length, body.items.length);
  assert.ok(labs.every((l) => l.confirmed === 1));
  const ua = labs.find((l) => l.indicator_raw === '尿酸 UA');
  assert.equal(Number(ua.value_num), 458);
  assert.equal(ua.flag, 'high');
  assert.ok(ua.source_span.includes('"page"'));

  const cost = env.db.prepare('SELECT * FROM costs WHERE id = ?').get(r.data.cost_id);
  assert.equal(Number(cost.amount_total), 120);
  assert.equal(Number(cost.amount_insurance), 80);
  assert.equal(Number(cost.amount_self), 40);
  assert.equal(cost.record_id, recordId);

  const file = env.db.prepare('SELECT record_id FROM files WHERE id = ?').get(fileId);
  assert.equal(file.record_id, recordId, 'attach_file_ids 应把原件挂到新病历');

  const audit = env.db.prepare("SELECT * FROM audit_logs WHERE action = 'verify' AND resource_type = 'record' AND resource_id = ?").get(recordId);
  assert.ok(audit, '应写 verify 审计');
  assert.match(audit.detail, /ai_commit/);

  const job = await owner.json('GET', `/api/ai/jobs/${jobId}`);
  assert.equal(job.data.stage, 'ready');
  assert.equal(job.data.status, 'done');
  assert.equal(job.data.draft.committed, true);
  assert.equal(job.data.draft.record_id, recordId);

  // FTS 同步：病历 / 指标 / 费用 / 原件都能被检索到
  const s1 = await owner.json('GET', `/api/search?q=${encodeURIComponent('血生化检验')}`);
  assert.ok(s1.data.groups.record.items.some((i) => i.ref_id === recordId), '病历应可检索');
  const s2 = await owner.json('GET', `/api/search?q=${encodeURIComponent('尿酸 UA')}`);
  assert.ok(s2.data.groups.indicator.items.some((i) => i.ref_id === ua.id), '指标应可检索');
  const s3 = await owner.json('GET', `/api/search?q=${encodeURIComponent('检验费')}`);
  assert.ok(s3.data.groups.cost.items.some((i) => i.ref_id === r.data.cost_id), '费用应可检索');
  const s4 = await owner.json('GET', `/api/search?q=${encodeURIComponent('入库.pdf')}`);
  assert.ok(s4.data.groups.file.items.some((i) => i.ref_id === fileId), '原件应可检索');

  // E1 状态流转：标记已核对（lab_result_ids 空数组，不顺带确认指标）→ verified=1；退回待核对 → 0
  const verify = await owner.json('POST', `/api/records/${recordId}/verify`, { body: { lab_result_ids: [] } });
  assert.equal(verify.status, 200, verify.text);
  assert.equal(env.db.prepare('SELECT verified FROM records WHERE id = ?').get(recordId).verified, 1);
  const back = await owner.json('PUT', `/api/records/${recordId}`, { body: { verified: 0 } });
  assert.equal(back.status, 200, back.text);
  assert.equal(env.db.prepare('SELECT verified FROM records WHERE id = ?').get(recordId).verified, 0);

  // 口径变更（趋势 = l.confirmed = 1 AND r.verified = 1）：上方已把病历 PUT 回 verified=0，
  // 因此「已确认指标」此时也不得出现在趋势中；重新标记核对后才补入。
  // 待核对病历的指标仍需能在 /api/lab-results 列表看到（见 clinical.test.js 列表口径用例）。
  const matchedLab = labs.find((l) => l.indicator_id !== null && l.confirmed === 1);
  if (matchedLab) {
    const trendPending = await owner.json('GET', `/api/indicators/${matchedLab.indicator_id}/trend`);
    assert.equal(trendPending.status, 200);
    assert.ok(!trendPending.data.points.some((p) => p.record_id === recordId),
      '待核对病历的已确认指标不得出现在趋势中（否则与「待核对」状态自相矛盾）');
    assert.ok(trendPending.data.points.every((p) => Number(p.record_verified) === 1),
      '趋势点必须全部来自已核对病历，且带 record_verified');

    const reverify = await owner.json('POST', `/api/records/${recordId}/verify`, { body: {} });
    assert.equal(reverify.status, 200, reverify.text);
    const trendVerified = await owner.json('GET', `/api/indicators/${matchedLab.indicator_id}/trend`);
    assert.ok(trendVerified.data.points.some((p) => p.record_id === recordId),
      '病历核对完成后，其已确认指标应进入趋势');
  }
});

test('8b commit 校验：金额不一致 400；attach_file_ids 越权 400；重复 commit 409；ACL 403/404', async () => {
  const { jobId, fileId } = await makeJobWithTranscript(owner, { name: '校验.pdf' });
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const ex = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  const draft = ex.data.draft;
  provider.setTransport(null);

  const foreign = await uploadFile(owner, { member_id: member.id, name: '任务外.png', content: pngBytes(), contentType: 'image/png', page_count: 1 });
  const before = businessCounts();

  const badAmount = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, {
    body: commitBody(draft, { cost: { amount_total: 120, amount_insurance: 80, amount_self: 30 } }),
  });
  assert.equal(badAmount.status, 400);
  assert.match(badAmount.data.error, /金额不一致/);

  const badAttach = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, {
    body: commitBody(draft, { attach_file_ids: [foreign.data.id] }),
  });
  assert.equal(badAttach.status, 400);
  assert.match(badAttach.data.error, /不属于该任务/);

  const badConfirmed = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, {
    body: commitBody(draft, { itemPatch: { 0: { confirmed: 2 } } }),
  });
  assert.equal(badConfirmed.status, 400);
  assert.match(badConfirmed.data.error, /confirmed/);

  const badFlag = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, {
    body: commitBody(draft, { itemPatch: { 0: { flag: 'unknown' } } }),
  });
  assert.equal(badFlag.status, 400);

  const noTitle = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, {
    body: commitBody(draft, { record: { title: '' } }),
  });
  assert.equal(noTitle.status, 400);
  assert.deepEqual(businessCounts(), before, '校验失败不得写任何业务表');

  // ACL：非创建者（viewer）→ 404；创建者被降为只读 → 403；完全不可见 → 404
  const viewer = await createUser(owner, { username: 'commitviewer', role: 'viewer' });
  await grantMembers(owner, viewer.data.id, [{ member_id: member.id, scope: 'read' }]);
  const vc = makeClient(env.baseUrl);
  await login(vc, 'commitviewer', DEFAULT_PW);
  const notCreator = await vc.json('POST', `/api/ai/jobs/${jobId}/commit`, { body: commitBody(draft) });
  assert.equal(notCreator.status, 404, '非创建者且非 owner/admin 看不到任务');

  const writer = await createUser(owner, { username: 'commitwriter', role: 'member' });
  await grantMembers(owner, writer.data.id, [{ member_id: member.id, scope: 'write' }]);
  const wc = makeClient(env.baseUrl);
  await login(wc, 'commitwriter', DEFAULT_PW);
  const ownJob = await makeJobWithTranscript(wc, { name: '降级只读.pdf' });
  await grantMembers(owner, writer.data.id, [{ member_id: member.id, scope: 'read' }]);
  const denied = await wc.json('POST', `/api/ai/jobs/${ownJob.jobId}/commit`, { body: commitBody(draft) });
  assert.equal(denied.status, 403, '创建者对成员只有只读权限时不得入库');

  const stranger = await createUser(owner, { username: 'commitstranger', role: 'member' });
  const sc = makeClient(env.baseUrl);
  await login(sc, 'commitstranger', DEFAULT_PW);
  const ghost = await sc.json('POST', `/api/ai/jobs/${jobId}/commit`, { body: commitBody(draft) });
  assert.equal(ghost.status, 404);

  // 正常入库一次
  const ok = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, { body: commitBody(draft, { attach_file_ids: [fileId] }) });
  assert.equal(ok.status, 201, ok.text);

  const again = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, { body: commitBody(draft) });
  assert.equal(again.status, 409, '重复 commit 应 409');
  const reExtract = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(reExtract.status, 409, '已入库任务不得重新抽取');
});

/* ------------------------------ 9. 回滚 ------------------------------ */

test('9 commit 中途失败 → 整体回滚，不留脏数据', async () => {
  const { jobId, fileId } = await makeJobWithTranscript(owner, { name: '回滚.pdf' });
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const ex = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  const draft = ex.data.draft;
  provider.setTransport(null);

  const before = businessCounts();
  const fileBefore = env.db.prepare('SELECT record_id FROM files WHERE id = ?').get(fileId).record_id;
  const origSync = fts.syncDoc;
  let n = 0;
  fts.syncDoc = (...args) => {
    n++;
    if (n >= 2) throw new Error('boom-in-fts');
    return origSync(...args);
  };
  let r;
  try {
    r = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, { body: commitBody(draft, { attach_file_ids: [fileId] }) });
  } finally {
    fts.syncDoc = origSync;
  }
  assert.equal(r.status, 500);
  assert.deepEqual(businessCounts(), before, '回滚后各业务表行数不变');
  const file = env.db.prepare('SELECT record_id FROM files WHERE id = ?').get(fileId);
  assert.equal(file.record_id, fileBefore, '原件关联必须回滚到提交前状态');

  const job = await owner.json('GET', `/api/ai/jobs/${jobId}`);
  assert.equal(job.data.draft.committed, false);
  assert.equal(job.data.stage, 'ready', '任务状态不受影响');

  // 回滚后可正常重新提交
  const ok = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, { body: commitBody(draft, { attach_file_ids: [fileId] }) });
  assert.equal(ok.status, 201, ok.text);
});

/* ------------------------------ 10. 趋势只含 confirmed=1 ------------------------------ */

test('10 commit 后趋势接口只含「已核对病历 + confirmed=1」的指标', async () => {
  const { jobId } = await makeJobWithTranscript(owner, { name: '趋势.pdf' });
  // 追加一条「血清尿酸」（尿酸的别名），用于验证未确认项不进趋势
  const baseItems = JSON.parse(extractReply()).items.filter((it) => it.raw_name);
  const items = baseItems.concat([{
    raw_name: '血清尿酸', value: '460', unit: 'umol/L', ref: '208-428', flag: 'normal', page: 0, span: '460', confidence: 0.9,
  }]);
  provider.setTransport(makeTransport({ reply: extractReply({ items }) }));
  const ex = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  const draft = ex.data.draft;
  provider.setTransport(null);

  const ua = draft.items.find((it) => it.raw_name === '尿酸 UA');
  const serumUa = draft.items.find((it) => it.raw_name === '血清尿酸');
  assert.ok(ua.indicator_id > 0);
  assert.ok(serumUa, '应含血清尿酸条目');
  assert.equal(serumUa.indicator_id, ua.indicator_id, '血清尿酸是尿酸的别名');
  const indicatorId = ua.indicator_id;

  const body = commitBody(draft);
  const idx = body.items.findIndex((it) => it.indicator_raw === '血清尿酸');
  body.items[idx].confirmed = 0;
  const r = await owner.json('POST', `/api/ai/jobs/${jobId}/commit`, { body });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.data.confirmed_items, body.items.length - 1);

  // 口径变更：趋势 = l.confirmed = 1 AND r.verified = 1。AI 入库病历默认待核对，
  // 故 commit 后趋势里不应出现该病历的任何指标（含 confirmed=1 的）。
  const trendPending = await owner.json('GET', `/api/indicators/${indicatorId}/trend?member_id=${member.id}`);
  assert.equal(trendPending.status, 200);
  assert.ok(!trendPending.data.points.some((p) => p.record_id === r.data.record_id),
    '待核对（verified=0）的 AI 病历，其已确认指标在核对前不得进入趋势');

  // 标记病历已核对（不带 lab_result_ids，指标 confirmed 位保持不变）→ 已确认项入趋势，未确认项仍排除
  const verify = await owner.json('POST', `/api/records/${r.data.record_id}/verify`, { body: {} });
  assert.equal(verify.status, 200, verify.text);
  assert.equal(verify.data.record.verified, 1);

  const trend = await owner.json('GET', `/api/indicators/${indicatorId}/trend?member_id=${member.id}`);
  assert.equal(trend.status, 200);
  assert.ok(trend.data.count >= 1);
  assert.ok(trend.data.points.every((p) => Number(p.value_num) === 458 || Number(p.value_num) === 460));
  assert.ok(trend.data.points.every((p) => Number(p.record_verified) === 1), '趋势点应全部来自已核对病历');
  const unconfirmed = env.db.prepare('SELECT COUNT(*) AS c FROM lab_results WHERE record_id = ? AND confirmed = 0').get(r.data.record_id).c;
  assert.equal(Number(unconfirmed), 1);
  const inTrend = trend.data.points.filter((p) => Number(p.value_num) === 460);
  assert.equal(inTrend.length, 0, '未确认项不得进入趋势');
});

/* ------------------------------ 11. 问诊 ------------------------------ */

test('11 问诊：创建会话 / 多轮 / 上下文脱敏 / record_ids ACL / viewer 403 / 删除会话', async () => {
  const t = makeTransport({ reply: '您好，[NAME] 的尿酸偏高，建议复查。' });
  provider.setTransport(t);

  const r1 = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: member.id, record_ids: [record.id], message: '帮我解读一下报告' },
  });
  assert.equal(r1.status, 200, r1.text);
  assert.ok(r1.data.chat_id > 0);
  assert.ok(r1.data.reply.includes('张三'), '回复应回填真实姓名');
  assert.equal(r1.data.context_truncated, false);

  const chat = env.db.prepare('SELECT * FROM ai_chats WHERE id = ?').get(r1.data.chat_id);
  assert.equal(chat.kind, 'chat');
  assert.equal(chat.member_id, member.id);
  assert.equal(chat.record_ids, JSON.stringify([record.id]));

  // 上下文脱敏：发送内容不得含真实姓名
  const sent = t.calls[0].raw;
  assert.ok(!sent.includes('张三'), '发送内容不得含真实姓名');
  assert.ok(sent.includes('[NAME]'));
  assert.ok(sent.includes('检验报告') || sent.includes('体检报告'), '应携带病历上下文');
  assert.ok(!sent.includes(DUMMY_KEY));

  // 多轮：带 chat_id 继续问，历史应进入上下文
  const r2 = await owner.json('POST', '/api/ai/consult', {
    body: { chat_id: r1.data.chat_id, member_id: member.id, message: '需要复查什么项目？' },
  });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.data.chat_id, r1.data.chat_id);
  const msgs2 = t.calls[1].body.messages;
  assert.ok(msgs2.some((m) => m.role === 'user' && m.content.includes('帮我解读一下报告')), '历史提问应进入上下文');
  assert.ok(msgs2.some((m) => m.role === 'assistant'), '历史回答应进入上下文');
  assert.equal(env.db.prepare('SELECT COUNT(*) AS c FROM ai_messages WHERE chat_id = ?').get(r1.data.chat_id).c, 4);

  // 会话列表与详情
  const list = await owner.json('GET', '/api/ai/chats');
  assert.equal(list.status, 200);
  assert.ok(list.data.some((c) => c.id === r1.data.chat_id));
  assert.ok(list.data.every((c) => Array.isArray(c.record_ids)));
  const detail = await owner.json('GET', `/api/ai/chats/${r1.data.chat_id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.messages.length, 4);
  assert.equal(detail.data.chat.record_ids.length, 1);

  // record_ids ACL：别人的病历 400；不存在的病历 404
  const otherRec = (await createRecord(owner, other.id, { title: '别人的病历' })).data;
  const badMember = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: member.id, record_ids: [otherRec.id], message: 'x' },
  });
  assert.equal(badMember.status, 400);
  const ghost = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: member.id, record_ids: [999999], message: 'x' },
  });
  assert.equal(ghost.status, 404);
  const noMember = await owner.json('POST', '/api/ai/consult', { body: { member_id: 999999, message: 'x' } });
  assert.equal(noMember.status, 404);
  const emptyMsg = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, message: '  ' } });
  assert.equal(emptyMsg.status, 400);

  // 受限账号：不可见成员的病历 404
  const limited = await createUser(owner, { username: 'consultlimited', role: 'member' });
  await grantMembers(owner, limited.data.id, [{ member_id: member.id, scope: 'read' }]);
  const lc = makeClient(env.baseUrl);
  await login(lc, 'consultlimited', DEFAULT_PW);
  const crossMember = await lc.json('POST', '/api/ai/consult', {
    body: { member_id: other.id, record_ids: [otherRec.id], message: 'x' },
  });
  assert.equal(crossMember.status, 404, '不可见成员一律 404');

  // viewer 禁止提问（只读角色）
  const viewer = await createUser(owner, { username: 'consultviewer', role: 'viewer' });
  await grantMembers(owner, viewer.data.id, [{ member_id: member.id, scope: 'read' }]);
  const vc = makeClient(env.baseUrl);
  await login(vc, 'consultviewer', DEFAULT_PW);
  const vAsk = await vc.json('POST', '/api/ai/consult', { body: { member_id: member.id, message: 'x' } });
  assert.equal(vAsk.status, 403);
  const vRead = await vc.json('GET', `/api/ai/chats/${r1.data.chat_id}`);
  assert.equal(vRead.status, 200, 'viewer 可读会话');

  // 删除会话（级联 messages）
  const del = await owner.json('DELETE', `/api/ai/chats/${r1.data.chat_id}`);
  assert.equal(del.status, 200);
  assert.equal(del.data.deleted_messages, 4);
  assert.equal(env.db.prepare('SELECT COUNT(*) AS c FROM ai_messages WHERE chat_id = ?').get(r1.data.chat_id).c, 0);
  assert.equal((await owner.json('GET', `/api/ai/chats/${r1.data.chat_id}`)).status, 404);
  const vDel = await vc.json('DELETE', `/api/ai/chats/${r1.data.chat_id}`);
  assert.equal(vDel.status, 404);
  provider.setTransport(null);
});

test('11b 问诊 SSE：text/event-stream + 增量 delta + 结束 done，落库为完整回复', async () => {
  const sse = (delta) => `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`;
  const t = makeTransport({
    stream: [
      sse('尿酸 '),
      sse('偏高，'),
      sse('建议复查。'),
      'data: [DONE]\n\n',
    ],
  });
  provider.setTransport(t);

  const res = await owner.raw('POST', '/api/ai/consult', {
    body: { member_id: member.id, record_ids: [record.id], message: '解读', stream: true },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
  const text = await res.text();
  assert.ok(text.includes('data: {"delta":"尿酸 "}'), text);
  assert.ok(text.includes('data: {"delta":"偏高，"}'));
  assert.ok(text.includes('data: {"done":true}'), '结束事件必须是 data: {"done":true}');
  assert.ok(!text.includes('"error"'));
  assert.equal(t.calls[0].stream, true, '应使用流式调用');
  assert.equal(t.calls[0].body.stream, true);

  const chats = await owner.json('GET', '/api/ai/chats');
  const chat = chats.data.find((c) => c.record_ids.includes(record.id));
  assert.ok(chat, '会话应落库');
  const detail = await owner.json('GET', `/api/ai/chats/${chat.id}`);
  assert.equal(detail.data.messages.length, 2);
  assert.equal(detail.data.messages[1].role, 'assistant');
  assert.equal(detail.data.messages[1].content, '尿酸 偏高，建议复查。');
  provider.setTransport(null);
});

test('11c 问诊上下文上限 20000 字：超出截断并在响应里提示', async () => {
  const longFindings = '所见：' + '指标结果正常，'.repeat(4000);
  const rec = (await createRecord(owner, member.id, { title: '超长报告', findings: longFindings })).data;
  provider.setTransport(makeTransport({ reply: '好的' }));
  const r = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: member.id, record_ids: [rec.id], message: '总结一下' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.context_truncated, true);
  assert.ok(r.data.context_chars <= consult.CONTEXT_LIMIT, `上下文应 ≤ ${consult.CONTEXT_LIMIT}，实际 ${r.data.context_chars}`);
  assert.equal(consult.CONTEXT_LIMIT, 20000);
  provider.setTransport(null);
});

test('11d 问诊会话强绑定来源病历 record_id：落库 + 列表/详情回传 + 越权 404 + 删病历置 NULL', async () => {
  provider.setTransport(makeTransport({ reply: '好的，已结合来源病历回答。' }));

  // ① 带 record_id 创建 → 落库、响应回传，record_ids 预选数组语义不变
  const src = (await createRecord(owner, member.id, { title: '来源病历（绑定）' })).data;
  const r1 = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: member.id, record_id: src.id, record_ids: [src.id], message: '这份报告怎么看？' },
  });
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.data.record_id, src.id, '创建响应应回传 record_id');
  const chat = env.db.prepare('SELECT * FROM ai_chats WHERE id = ?').get(r1.data.chat_id);
  assert.equal(chat.record_id, src.id, 'record_id 应落库');
  assert.equal(chat.record_ids, JSON.stringify([src.id]), 'record_ids 仍按入参数组存');

  // ② 列表与详情均回传 record_id（供前端展示 / 跳回病历页）
  const list = await owner.json('GET', '/api/ai/chats');
  assert.equal(list.status, 200);
  const row = list.data.find((c) => c.id === r1.data.chat_id);
  assert.ok(row, '列表应含该会话');
  assert.equal(row.record_id, src.id, 'GET /api/ai/chats 应回传 record_id');
  const detail = await owner.json('GET', `/api/ai/chats/${r1.data.chat_id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.chat.record_id, src.id, 'GET /api/ai/chats/:id 应回传 record_id');

  // ③ 续聊不改绑定
  const r2 = await owner.json('POST', '/api/ai/consult', { body: { chat_id: r1.data.chat_id, message: '还需要复查什么？' } });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(env.db.prepare('SELECT record_id FROM ai_chats WHERE id = ?').get(r1.data.chat_id).record_id, src.id);

  // ④ 不存在的病历 → 404（且不留会话）
  const chatsBefore = Number(env.db.prepare('SELECT COUNT(*) AS c FROM ai_chats').get().c);
  const ghost = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, record_id: 999999, message: 'x' } });
  assert.equal(ghost.status, 404, '不存在的病历 404');
  assert.match(ghost.data.error, /资源不存在/);

  // ⑤ 越权：受限账号看不到别人的病历 → 统一 404（与 record_ids 越权口径一致）
  const otherRec = (await createRecord(owner, other.id, { title: '别人的病历（绑定）' })).data;
  const limited = await createUser(owner, { username: 'bindlimited', role: 'member' });
  await grantMembers(owner, limited.data.id, [{ member_id: member.id, scope: 'read' }]);
  const lc = makeClient(env.baseUrl);
  await login(lc, 'bindlimited', DEFAULT_PW);
  const cross = await lc.json('POST', '/api/ai/consult', { body: { member_id: member.id, record_id: otherRec.id, message: 'x' } });
  assert.equal(cross.status, 404, '不可见病历统一 404，不泄露存在性');

  // ⑥ 非法值 400；跨成员绑定 400
  const badId = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, record_id: 'abc', message: 'x' } });
  assert.equal(badId.status, 400, '非法 record_id 400');
  const wrongMember = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, record_id: otherRec.id, message: 'x' } });
  assert.equal(wrongMember.status, 400, '病历不属于该成员 400');
  assert.equal(Number(env.db.prepare('SELECT COUNT(*) AS c FROM ai_chats').get().c), chatsBefore, '校验失败不得留下会话');

  // ⑦ 向后兼容：不带 record_id 仍可创建，record_id 为 null
  const r3 = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, message: '没有来源病历的提问' } });
  assert.equal(r3.status, 200, r3.text);
  assert.equal(r3.data.record_id, null);
  assert.equal(env.db.prepare('SELECT record_id FROM ai_chats WHERE id = ?').get(r3.data.chat_id).record_id, null);

  // ⑧ 病历删除 → record_id 置 NULL，会话与消息保留
  const delRec = await owner.json('DELETE', `/api/records/${src.id}`);
  assert.equal(delRec.status, 200, delRec.text);
  const after = env.db.prepare('SELECT * FROM ai_chats WHERE id = ?').get(r1.data.chat_id);
  assert.equal(after.record_id, null, '病历删除后 record_id 应变 NULL');
  assert.equal(after.title, chat.title, '会话本身不得被删除');
  assert.equal(after.record_ids, chat.record_ids, 'record_ids 数组不受影响');
  assert.equal(Number(env.db.prepare('SELECT COUNT(*) AS c FROM ai_messages WHERE chat_id = ?').get(r1.data.chat_id).c), 4);
  const detail2 = await owner.json('GET', `/api/ai/chats/${r1.data.chat_id}`);
  assert.equal(detail2.status, 200);
  assert.equal(detail2.data.chat.record_id, null);
  provider.setTransport(null);
});

/* ---------------- 11e~11h 问诊上下文并集（record_id ∪ record_ids） ---------------- */

/** 上下文里某份病历出现次数（用 `【病历 #id】[` 前缀，避免 #1 命中 #12） */
function ctxRecordHits(text, recordId) {
  return text.split(`【病历 #${recordId}】[`).length - 1;
}

test('11e 问诊上下文并集①：只带 record_id 发起也必须带该病历全文，record_ids 落库不膨胀（构造数据）', async () => {
  // 构造数据：新成员 + 一条 findings 含唯一可识别串的病历
  const m = (await createMember(owner, { name: '并集甲' })).data;
  const rec = (await createRecord(owner, m.id, {
    title: '超声报告（并集①）',
    findings: '甲状腺左叶结节 TEST-FINDING-超声-26x9mm，边界清，未见血流',
  })).data;

  const t = makeTransport({ reply: '已结合报告全文回答。' });
  provider.setTransport(t);

  // 从病历页发起：只传 record_id，不传 record_ids
  const r1 = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: m.id, record_id: rec.id, message: '这份超声怎么看？' },
  });
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.data.record_id, rec.id, '响应应回传来源病历');

  const sys = t.calls[0].body.messages.find((msg) => msg.role === 'system').content;
  assert.ok(sys.includes(`【病历 #${rec.id}】[`), '上下文应含来源病历标题行');
  assert.ok(sys.includes('TEST-FINDING-超声-26x9mm'), '上下文应含来源病历 findings 全文');
  assert.ok(!sys.includes('本次会话未指定病历'), '有来源病历时不得再提示「未指定病历」');

  // 存储语义不变：record_ids 仍为原始入参数组（空），不被并集改写
  const chat = env.db.prepare('SELECT * FROM ai_chats WHERE id = ?').get(r1.data.chat_id);
  assert.equal(chat.record_ids, '[]', 'ai_chats.record_ids 落库值不得膨胀');
  assert.equal(chat.record_id, rec.id);

  // 详情：chat.record_ids 回传原始存储值，records 数组含来源病历（前端上下文条可显示）
  const detail = await owner.json('GET', `/api/ai/chats/${r1.data.chat_id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data.chat.record_ids, [], '响应 chat.record_ids 仍为原始存储值');
  assert.equal(detail.data.chat.record_id, rec.id);
  assert.deepEqual(detail.data.records.map((x) => x.id), [rec.id], 'records 应含来源病历');

  // 病历删除 → 并集里自然消失，无异常（ON DELETE SET NULL + 失效 id 忽略）
  const delRec = await owner.json('DELETE', `/api/records/${rec.id}`);
  assert.equal(delRec.status, 200, delRec.text);
  const r2 = await owner.json('POST', '/api/ai/consult', { body: { chat_id: r1.data.chat_id, message: '报告删了还问一次' } });
  assert.equal(r2.status, 200, r2.text);
  const sysDel = t.calls[1].body.messages.find((msg) => msg.role === 'system').content;
  assert.ok(!sysDel.includes(`【病历 #${rec.id}】[`), '已删除病历不应再进入上下文');
  assert.ok(sysDel.includes('本次会话未指定病历'), '来源病历删除后回到「未指定病历」口径');
  provider.setTransport(null);
});

test('11f 问诊上下文并集②：续聊（chat_id）仍带来源病历全文（构造数据）', async () => {
  // 构造数据：新成员 + 唯一 findings 串病历
  const m = (await createMember(owner, { name: '并集乙' })).data;
  const rec = (await createRecord(owner, m.id, {
    title: '超声报告（并集②）',
    findings: '颈动脉斑块 TEST-FINDING-续聊-7x3mm',
  })).data;

  const t = makeTransport({ reply: '好的。' });
  provider.setTransport(t);

  const first = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: m.id, record_id: rec.id, message: '第一问' },
  });
  assert.equal(first.status, 200, first.text);

  // 续聊只带 chat_id，不带 member_id / record_id / record_ids
  const again = await owner.json('POST', '/api/ai/consult', {
    body: { chat_id: first.data.chat_id, message: '第二问：还需要复查什么？' },
  });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.data.chat_id, first.data.chat_id);

  const sys2 = t.calls[1].body.messages.find((msg) => msg.role === 'system').content;
  assert.ok(sys2.includes(`【病历 #${rec.id}】[`), '续聊上下文应继续含来源病历');
  assert.ok(sys2.includes('TEST-FINDING-续聊-7x3mm'), '续聊上下文应含来源病历 findings 全文');
  assert.ok(!sys2.includes('本次会话未指定病历'));
  assert.ok(t.calls[1].body.messages.some((msg) => msg.content.includes('第一问')), '历史应仍在上下文');
  assert.equal(env.db.prepare('SELECT record_ids FROM ai_chats WHERE id = ?').get(first.data.chat_id).record_ids, '[]',
    '续聊不得回写 record_ids');
  provider.setTransport(null);
});

test('11g 问诊上下文并集③：record_id=A 且 record_ids=[A,B] → A 只出现一次、B 也在（构造数据）', async () => {
  // 构造数据：两份病历，A 同时作为来源绑定与预选，B 只在 record_ids
  const m = (await createMember(owner, { name: '并集丙' })).data;
  const a = (await createRecord(owner, m.id, {
    title: '去重病历 A', findings: 'A 内容 TEST-FINDING-去重-A',
  })).data;
  const b = (await createRecord(owner, m.id, {
    title: '去重病历 B', findings: 'B 内容 TEST-FINDING-去重-B',
  })).data;

  const t = makeTransport({ reply: '两份都看了。' });
  provider.setTransport(t);

  const r = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: m.id, record_id: a.id, record_ids: [a.id, b.id], message: '两份对比一下' },
  });
  assert.equal(r.status, 200, r.text);

  const sys = t.calls[0].body.messages.find((msg) => msg.role === 'system').content;
  assert.equal(ctxRecordHits(sys, a.id), 1, 'A 在上下文中只应出现一次（并集去重）');
  assert.equal(ctxRecordHits(sys, b.id), 1, 'B 应出现一次');
  assert.ok(sys.includes('TEST-FINDING-去重-A') && sys.includes('TEST-FINDING-去重-B'), '两份病历全文都应在上下文');

  // 落库与详情：record_ids 保持原始入参，records 含 A、B 且不重复
  assert.equal(env.db.prepare('SELECT record_ids FROM ai_chats WHERE id = ?').get(r.data.chat_id).record_ids,
    JSON.stringify([a.id, b.id]), 'record_ids 落库仍为入参数组');
  const detail = await owner.json('GET', `/api/ai/chats/${r.data.chat_id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data.chat.record_ids, [a.id, b.id]);
  const gotIds = detail.data.records.map((x) => x.id).sort((x, y) => x - y);
  assert.deepEqual(gotIds, [a.id, b.id].sort((x, y) => x - y), 'records 应含 A、B');
  assert.equal(new Set(detail.data.records.map((x) => x.id)).size, detail.data.records.length, 'records 不得重复');

  // 补充：record_id 不在 record_ids 里（A 只作为来源绑定）→ 并集仍含两份，且 A 只出现一次
  const r2 = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: m.id, record_id: a.id, record_ids: [b.id], message: '来源 A + 预选 B' },
  });
  assert.equal(r2.status, 200, r2.text);
  const sys2 = t.calls[1].body.messages.find((msg) => msg.role === 'system').content;
  assert.equal(ctxRecordHits(sys2, a.id), 1, '仅作为 record_id 的 A 应出现且只出现一次');
  assert.equal(ctxRecordHits(sys2, b.id), 1, 'record_ids 里的 B 应出现一次');
  const d2 = await owner.json('GET', `/api/ai/chats/${r2.data.chat_id}`);
  assert.deepEqual(d2.data.chat.record_ids, [b.id], 'chat.record_ids 仍只回传原始存储值（不含 A）');
  assert.deepEqual(d2.data.records.map((x) => x.id).sort((x, y) => x - y), [a.id, b.id].sort((x, y) => x - y),
    'records 应为 A、B 并集且不重复');
  provider.setTransport(null);
});

test('11h 问诊上下文并集④回归：只传 record_ids 行为不变 / 都不传仍提示未指定病历（构造数据）', async () => {
  // 构造数据：一条唯一 findings 串病历
  const m = (await createMember(owner, { name: '并集丁' })).data;
  const rec = (await createRecord(owner, m.id, {
    title: '回归病历', findings: '回归内容 TEST-FINDING-回归-只record_ids',
  })).data;

  const t = makeTransport({ reply: '收到。' });
  provider.setTransport(t);

  // ① 只传 record_ids（无 record_id）→ 与原来一致：含病历全文、详情 records 含该病历、record_id 为 null
  const withIds = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: m.id, record_ids: [rec.id], message: '只预选' },
  });
  assert.equal(withIds.status, 200, withIds.text);
  assert.equal(withIds.data.record_id, null, '未传 record_id 时仍为 null');
  const sys1 = t.calls[0].body.messages.find((msg) => msg.role === 'system').content;
  assert.ok(sys1.includes(`【病历 #${rec.id}】[`));
  assert.ok(sys1.includes('TEST-FINDING-回归-只record_ids'));
  assert.ok(!sys1.includes('本次会话未指定病历'));
  const d1 = await owner.json('GET', `/api/ai/chats/${withIds.data.chat_id}`);
  assert.deepEqual(d1.data.chat.record_ids, [rec.id]);
  assert.deepEqual(d1.data.records.map((x) => x.id), [rec.id]);

  // ② 都不传 → 保持「未指定病历」说明，records 为空
  const none = await owner.json('POST', '/api/ai/consult', { body: { member_id: m.id, message: '什么都不带' } });
  assert.equal(none.status, 200, none.text);
  const sys2 = t.calls[1].body.messages.find((msg) => msg.role === 'system').content;
  assert.ok(sys2.includes('本次会话未指定病历'), '两者都不传时应保留原提示');
  assert.ok(!sys2.includes('【病历 #'), '无病历上下文不应出现病历块');
  const d2 = await owner.json('GET', `/api/ai/chats/${none.data.chat_id}`);
  assert.deepEqual(d2.data.chat.record_ids, []);
  assert.equal(d2.data.chat.record_id, null);
  assert.deepEqual(d2.data.records, []);
  provider.setTransport(null);
});

test('11i 问诊记录列表按成员过滤：病历改挂他人后不再出现在本会话（构造数据）', async () => {
  // 构造数据：两个成员 + 一条病历；先用 record_id 建会话，再把病历改挂到另一成员
  const mA = (await createMember(owner, { name: '改挂甲' })).data;
  const mB = (await createMember(owner, { name: '改挂乙' })).data;
  const rec = (await createRecord(owner, mA.id, {
    title: '将被改挂的病历', findings: '改挂前内容 TEST-FINDING-改挂-9x4mm',
  })).data;

  const t = makeTransport({ reply: '好的' });
  provider.setTransport(t);

  const r1 = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: mA.id, record_id: rec.id, message: '改挂前提问' },
  });
  assert.equal(r1.status, 200, r1.text);
  const d1 = await owner.json('GET', `/api/ai/chats/${r1.data.chat_id}`);
  assert.deepEqual(d1.data.records.map((x) => x.id), [rec.id], '改挂前 records 应含该病历');

  // 借用既有生产口径「PUT /api/records/:id 可改归属成员」构造改挂状态（本用例不改动该接口语义）
  const move = await owner.json('PUT', `/api/records/${rec.id}`, { body: { member_id: mB.id } });
  assert.equal(move.status, 200, move.text);
  assert.equal(env.db.prepare('SELECT member_id FROM records WHERE id = ?').get(rec.id).member_id, mB.id);

  // 详情 records 与 buildContext 同口径（AND member_id）：改挂到别的成员后不再返回；存储值不清洗
  const d2 = await owner.json('GET', `/api/ai/chats/${r1.data.chat_id}`);
  assert.equal(d2.status, 200);
  assert.deepEqual(d2.data.records, [], 'records 不得再含已改挂的病历');
  assert.equal(d2.data.chat.record_id, rec.id, '存储的 record_id 不被后端改写');
  assert.deepEqual(d2.data.chat.record_ids, [], 'record_ids 仍为原始存储值');

  // 上下文同样按成员过滤：改挂后模型看不到该病历，回到「未指定病历」口径
  const r2 = await owner.json('POST', '/api/ai/consult', { body: { chat_id: r1.data.chat_id, message: '改挂后续聊' } });
  assert.equal(r2.status, 200, r2.text);
  const sys = t.calls[1].body.messages.find((msg) => msg.role === 'system').content;
  assert.ok(!sys.includes('TEST-FINDING-改挂-9x4mm'), '上下文不得含改挂给其它成员的病历');
  assert.ok(!sys.includes(`【病历 #${rec.id}】[`));
  assert.ok(sys.includes('本次会话未指定病历'));

  // 会话列表保持现状：仍按存储值回传 record_id / record_ids
  const list = await owner.json('GET', '/api/ai/chats');
  const row = list.data.find((c) => c.id === r1.data.chat_id);
  assert.ok(row);
  assert.equal(row.record_id, rec.id);
  assert.deepEqual(row.record_ids, []);
  provider.setTransport(null);
});

test('11j 问诊上下文裁剪：来源绑定 record_id 永不被 MAX_CONSULT_RECORDS 裁掉（构造数据）', async () => {
  const MAX = 20; // = src/routes/ai.js 的 MAX_CONSULT_RECORDS（未导出，按常量断言）
  // 构造数据：同一成员 21 条病历；record_ids 取前 20 条，record_id 指向第 21 条（不在预选数组里）
  const m = (await createMember(owner, { name: '裁剪戊' })).data;
  const recs = [];
  for (let i = 0; i <= MAX; i++) {
    const r = await createRecord(owner, m.id, { title: `裁剪病历 ${i}`, findings: `内容 ${i} TEST-FINDING-裁剪-${i}` });
    assert.equal(r.status, 201, r.text);
    recs.push(r.data);
  }
  const preselected = recs.slice(0, MAX).map((r) => r.id);
  const bound = recs[MAX];

  const t = makeTransport({ reply: '好' });
  provider.setTransport(t);
  const r = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: m.id, record_id: bound.id, record_ids: preselected, message: '二十一份一起问' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.context_truncated, false, '构造数据很短，不应触发 20000 字截断');

  // 落库值不变：record_ids 仍是入参的 20 条（resolveConsultRecords 自身截断），不含来源病历
  assert.deepEqual(
    JSON.parse(env.db.prepare('SELECT record_ids FROM ai_chats WHERE id = ?').get(r.data.chat_id).record_ids),
    preselected, 'record_ids 落库仍为入参数组');

  const sys = t.calls[0].body.messages.find((msg) => msg.role === 'system').content;
  const hits = (sys.match(/【病历 #\d+】\[/g) || []).length;
  assert.ok(hits <= MAX, `上下文病历数应 ≤ ${MAX}，实际 ${hits}`);
  assert.equal(hits, MAX, '应恰好用满 20 个名额');
  assert.equal(ctxRecordHits(sys, bound.id), 1, '来源绑定病历必须留在上下文里');
  assert.ok(sys.includes('TEST-FINDING-裁剪-20'), '来源绑定病历全文应在上下文');
  // 被裁掉的是 record_ids 的末位，而不是来源绑定
  assert.equal(ctxRecordHits(sys, preselected[MAX - 1]), 0, '预选数组末位应被裁掉');
  assert.equal(ctxRecordHits(sys, preselected[0]), 1, '预选数组首位应保留');

  // 详情 records 同口径：保来源、总量 ≤ MAX、不重复；chat.record_ids 仍为原始 20 条
  const d = await owner.json('GET', `/api/ai/chats/${r.data.chat_id}`);
  assert.equal(d.status, 200);
  assert.ok(d.data.records.length <= MAX, `records 数量应 ≤ ${MAX}，实际 ${d.data.records.length}`);
  assert.equal(d.data.records.length, MAX);
  assert.ok(d.data.records.some((x) => x.id === bound.id), 'records 必须含来源病历');
  assert.ok(!d.data.records.some((x) => x.id === preselected[MAX - 1]), 'records 同样裁掉预选末位');
  assert.equal(new Set(d.data.records.map((x) => x.id)).size, d.data.records.length, 'records 不得重复');
  assert.equal(d.data.chat.record_ids.length, MAX, 'chat.record_ids 仍为原始存储的 20 条');
  provider.setTransport(null);
});

/* ------------------------------ 12/13. M2a 收紧 ------------------------------ */

test('12 GET /api/ai/config 对 member / viewer → 403', async () => {
  const m = await createUser(owner, { username: 'cfgmember', role: 'member' });
  const mc = makeClient(env.baseUrl);
  await login(mc, 'cfgmember', DEFAULT_PW);
  const r = await mc.json('GET', '/api/ai/config');
  assert.equal(r.status, 403);
  assert.ok(!r.text.includes(DUMMY_KEY));

  const v = await createUser(owner, { username: 'cfgviewer', role: 'viewer' });
  const vc = makeClient(env.baseUrl);
  await login(vc, 'cfgviewer', DEFAULT_PW);
  assert.equal((await vc.json('GET', '/api/ai/config')).status, 403);

  const ok = await owner.json('GET', '/api/ai/config');
  assert.equal(ok.status, 200);
  assert.equal(ok.data.key_masked, 'sk-****cdef');
  assert.equal(ok.data.send_images, true);
  assert.equal(ok.data.ai_send_images, true);
});

test('13 ai_send_images=0 → 提交页图 400；恢复为 1 后可提交', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '图像通道.png',
    content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const job = await owner.json('POST', '/api/ai/jobs', { body: { member_id: member.id, file_ids: [up.data.id] } });
  assert.equal(job.status, 201);

  const off = await owner.json('PUT', '/api/ai/config', { body: { ai_send_images: 0 } });
  assert.equal(off.status, 200);
  assert.equal(off.data.send_images, false);
  assert.equal(off.data.ai_send_images, false);

  const denied = await owner.json('POST', `/api/ai/jobs/${job.data.id}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(denied.status, 400);
  assert.match(denied.data.error, /已禁用发送原件图像/);
  const state = await owner.json('GET', `/api/ai/jobs/${job.data.id}`);
  assert.equal(state.data.transcript.length, 0, '被拒绝的页图不得转录');
  assert.equal(state.data.status, 'queued');

  const on = await owner.json('PUT', '/api/ai/config', { body: { send_images: 1 } });
  assert.equal(on.data.send_images, true);
  provider.setTransport(makeTransport({ reply: '{"page":1,"text":"恢复后转录"}' }));
  const ok = await owner.json('POST', `/api/ai/jobs/${job.data.id}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(ok.status, 200, ok.text);
  provider.setTransport(null);
});

/* ------------------------------ 14. 抽取段纯函数 ------------------------------ */

test('14 extract：只发文本；响应级结构错误抛 502；脱敏回填', async () => {
  const pages = [{ page: 1, text: '姓名：张三 尿酸 UA 458 umol/L 208-428' }];
  const dictionary = extract.loadDictionary(env.db);
  assert.ok(dictionary.length > 0);
  assert.ok(dictionary.every((d) => Array.isArray(d.aliases)));

  const session = desensitize.createSession({ names: ['张三'], enabled: true });
  const t = makeTransport({ reply: JSON.stringify({ title: 'x', items: [{ raw_name: '[NAME]', value: '458', page: 1, span: '458', confidence: 0.9 }] }) });
  const parsed = await extract.extractFromTranscript({ db: env.db, pages, dictionary, session, transport: t });
  assert.equal(parsed.items[0].raw_name, '张三', '占位符应回填');
  assert.ok(!t.calls[0].raw.includes('张三'), '发送内容不得含真实姓名');
  assert.ok(!t.calls[0].raw.includes('data:image'), '抽取段禁止发图');

  await assert.rejects(
    extract.extractFromTranscript({ db: env.db, pages: [], dictionary, transport: t }),
    (e) => e.status === 400,
  );
  const bad = makeTransport({ reply: 'not json at all' });
  await assert.rejects(
    extract.extractFromTranscript({ db: env.db, pages, dictionary, transport: bad }),
    (e) => e.status === 502,
  );
  const noItems = makeTransport({ reply: JSON.stringify({ title: 'x' }) });
  await assert.rejects(
    extract.extractFromTranscript({ db: env.db, pages, dictionary, transport: noItems }),
    (e) => e.status === 502,
  );
  assert.equal(extract.MAX_DICT_ITEMS, 200);
  assert.deepEqual(extract.toPages([{ page: 2, text: 'b' }, { page: 1, text: 'a' }, { page: 3, text: '  ' }]),
    [{ page: 1, text: 'a' }, { page: 2, text: 'b' }]);
});

test('15 desensitize.unmaskDeep / createStreamUnmasker：结构化与流式回填', () => {
  const s = desensitize.createSession({ names: ['张三'], enabled: true });
  const masked = desensitize.maskText(s, '患者 张三 手机 13800138000');
  const deep = desensitize.unmaskDeep(s, { a: [masked], b: { c: masked }, d: 1 });
  assert.ok(deep.a[0].includes('张三'));
  assert.ok(deep.b.c.includes('13800138000'));
  assert.equal(deep.d, 1);

  // 流式：占位符被切在两个 chunk 之间
  const s2 = desensitize.createSession({ names: ['张三'], enabled: true });
  desensitize.maskText(s2, '张三');                        // 登记 [NAME]
  const u = desensitize.createStreamUnmasker(s2);
  const out = u.push('患者 [NA') + u.push('ME] 复查') + u.flush();
  assert.equal(out, '患者 张三 复查');
});

test('16 provider.chatStream：真实 ReadableStream + SSE 分块 + 非流式回退 + 错误映射', async () => {
  const enc = new TextEncoder();
  const sse = (d) => `data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n\n`;
  const streamOf = (chunks) => new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); },
  });

  const deltas = [];
  const text = await provider.chatStream({
    db: env.db,
    messages: [],
    transport: async () => ({ status: 200, stream: streamOf([sse('尿酸'), sse('偏高'), 'data: [DONE]\n\n']) }),
    onDelta: (d) => deltas.push(d),
  });
  assert.equal(text, '尿酸偏高');
  assert.deepEqual(deltas, ['尿酸', '偏高']);

  // 一行 JSON 被切成两个 chunk
  const line = sse('分块');
  const t2 = await provider.chatStream({
    db: env.db,
    messages: [],
    transport: async () => ({ status: 200, stream: streamOf([line.slice(0, 10), line.slice(10)]) }),
  });
  assert.equal(t2, '分块');

  // 代理不支持流式：整段 JSON 回退
  const t3 = await provider.chatStream({
    db: env.db,
    messages: [],
    transport: async () => ({ status: 200, text: JSON.stringify({ choices: [{ message: { content: '整段' } }] }) }),
  });
  assert.equal(t3, '整段');

  await assert.rejects(
    provider.chatStream({ db: env.db, messages: [], transport: async () => ({ status: 401, text: '{}' }) }),
    (e) => e.status === 502 && /API Key 无效或无权限/.test(e.message),
  );
  await assert.rejects(
    provider.chatStream({ db: env.db, messages: [], transport: async () => ({ status: 200, stream: [] }) }),
    (e) => e.status === 502,
  );
  await assert.rejects(
    provider.chatStream({ db: env.db, messages: [], transport: async () => { throw new Error('ECONNRESET'); } }),
    (e) => e.status === 502 && /无法连接 AI 服务/.test(e.message),
  );
});

test('17 问诊失败不留空会话；message 必须为字符串', async () => {
  const before = Number(env.db.prepare('SELECT COUNT(*) AS c FROM ai_chats').get().c);
  provider.setTransport(makeTransport({ throw: new Error('上游炸了') }));
  const r = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, message: '会失败的问题' } });
  assert.equal(r.status, 502);
  assert.equal(Number(env.db.prepare('SELECT COUNT(*) AS c FROM ai_chats').get().c), before, '失败的问诊不得留下空会话');
  provider.setTransport(null);

  const notString = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, message: { a: 1 } } });
  assert.equal(notString.status, 400);
  const tooLong = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, message: '问'.repeat(consult.QUESTION_MAX + 1) } });
  assert.equal(tooLong.status, 400);
});

/* ------------------------------ M2c：无内置默认模型 / 分用途超时 / 重试 / prompt 瘦身 ------------------------------ */

test('18 无内置默认模型：库内未配置即空串 + 调用 AI 接口 400「未配置 xx 模型」且不发请求；显式配置与 PUT 覆盖生效', async () => {
  // ① provider 不再内置任何默认模型名（用户要求：模型 ID 由使用者事先填写，避免设置不生效）
  assert.equal(provider.DEFAULT_MODELS, undefined, 'provider 不应再导出 DEFAULT_MODELS');
  assert.equal(provider.MODEL_LABELS.transcribe_model, '识别模型（视觉）');
  assert.equal(provider.MODEL_LABELS.extract_model, '抽取模型');
  assert.equal(provider.MODEL_LABELS.consult_model, '问诊模型');
  const empty = provider.readConfig(null);
  assert.equal(empty.transcribe_model, '', '无 db 时识别模型应为空串，不回落默认');
  assert.equal(empty.extract_model, '');
  assert.equal(empty.consult_model, '');
  const dumped = JSON.stringify(empty);
  for (const legacy of ['flash', 'deepseek', 'ling-3']) {
    assert.ok(!dumped.includes(legacy), `历史默认模型名 ${legacy} 不得再内置`);
  }

  // ② 清空库内模型（PUT 空串 = 删除该键）→ 前端拿到空串而非默认值
  const cleared = await owner.json('PUT', '/api/ai/config', {
    body: { transcribe_model: '', extract_model: '', consult_model: '' },
  });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.data.transcribe_model, '');
  assert.equal(cleared.data.extract_model, '');
  assert.equal(cleared.data.consult_model, '');
  assert.equal(cleared.data.configured, true, 'isConfigured 仍只判 base+key（「测试连接」不被误禁用）');
  const get = await owner.json('GET', '/api/ai/config');
  assert.deepEqual([get.data.transcribe_model, get.data.extract_model, get.data.consult_model], ['', '', '']);

  // ③ 空模型必须明确报错且**不得发请求**（三个用途各自的中文文案）
  const tNever = makeTransport({ reply: 'SHOULD-NOT-BE-CALLED' });
  provider.setTransport(tNever);
  const chatsBefore = Number(env.db.prepare('SELECT COUNT(*) AS c FROM ai_chats').get().c);

  const cs = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, message: '未配置模型时的问题' } });
  assert.equal(cs.status, 400, cs.text);
  assert.match(cs.data.error, /未配置/, '文案需含「未配置」');
  assert.match(cs.data.error, /问诊模型/, '文案需含用途名');
  assert.match(cs.data.error, /设置 → AI 配置/, '文案需指引填写位置');
  assert.equal(Number(env.db.prepare('SELECT COUNT(*) AS c FROM ai_chats').get().c), chatsBefore, '未配置模型不得留下会话');

  const { jobId } = await makeJobWithTranscript(owner, { name: '空模型抽取.pdf' });
  const ex = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(ex.status, 400, ex.text);
  assert.match(ex.data.error, /未配置抽取模型/);
  const jobAfter = await owner.json('GET', `/api/ai/jobs/${jobId}`);
  assert.equal(jobAfter.data.status, 'done', '门禁不得把任务置 failed');

  const up = await uploadFile(owner, {
    member_id: member.id, name: '空模型转录.png', content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const job2 = await owner.json('POST', '/api/ai/jobs', { body: { member_id: member.id, file_ids: [up.data.id] } });
  assert.equal(job2.status, 201, '建任务只要求 base+key（isConfigured 不含模型）');
  const pg = await owner.json('POST', `/api/ai/jobs/${job2.data.id}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(pg.status, 400, pg.text);
  assert.match(pg.data.error, /未配置识别模型/);
  const tst = await owner.json('POST', '/api/ai/test', { body: {} });
  assert.equal(tst.status, 400, tst.text);
  assert.match(tst.data.error, /未配置识别模型/);
  assert.equal(tNever.calls.length, 0, '空模型一律不得发给网关');
  provider.setTransport(null);

  // ④ 库内显式配置生效（各用途互相独立，填一个不会让另一个可用）
  const pinned = await owner.json('PUT', '/api/ai/config', { body: { transcribe_model: 'ling-3.1-flash' } });
  assert.equal(pinned.status, 200);
  assert.equal(pinned.data.transcribe_model, 'ling-3.1-flash', '显式配置即生效');
  assert.equal(pinned.data.extract_model, '', '其他用途仍为空');
  const exStill = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(exStill.status, 400, '只填识别模型时抽取仍应 400');
  assert.match(exStill.data.error, /未配置抽取模型/);

  // ⑤ PUT 可覆盖 / 可清空（清空后回落空串，而不是任何内置默认）
  const put = await owner.json('PUT', '/api/ai/config', { body: { extract_model: 'GLM-5.3-Flash' } });
  assert.equal(put.data.extract_model, 'GLM-5.3-Flash');
  const wipe = await owner.json('PUT', '/api/ai/config', { body: { extract_model: '' } });
  assert.equal(wipe.data.extract_model, '', '清空后为空串，不回落默认');

  // ⑥ 收尾：恢复夹具配置并实测「配置后正常」
  const restore = await owner.json('PUT', '/api/ai/config', {
    body: { transcribe_model: 'ling-3.1-flash', extract_model: 'GLM-5.3-Flash', consult_model: 'GLM-5.3-Flash' },
  });
  assert.equal(restore.status, 200, restore.text);
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const okEx = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(okEx.status, 200, okEx.text);
  assert.equal(okEx.data.draft.model, 'GLM-5.3-Flash', 'draft.model 取库内配置值');
  provider.setTransport(null);
});

test('19 分用途超时：transcribe=180000 / extract=600000 / consult=180000；env 覆盖生效', async () => {
  const config = require('../src/config');
  assert.equal(config.aiTimeoutFor('transcribe_model'), 180000);
  assert.equal(config.aiTimeoutFor('extract_model'), 600000);
  assert.equal(config.aiTimeoutFor('consult_model'), 180000);
  assert.equal(config.AI_TIMEOUT_TRANSCRIBE, 180000);
  assert.equal(config.AI_TIMEOUT_EXTRACT, 600000);
  assert.equal(config.AI_TIMEOUT_CONSULT, 180000);

  // mock 记录实际传入的 timeoutMs
  const { jobId } = await makeJobWithTranscript(owner, { name: '超时抽取.pdf' });
  const tExtract = makeTransport({ reply: extractReply() });
  provider.setTransport(tExtract);
  const ex = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(ex.status, 200, ex.text);
  assert.equal(tExtract.calls[0].timeoutMs, 600000, '抽取应使用 600s 超时');

  const up = await uploadFile(owner, {
    member_id: member.id, name: '超时转录.png', content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const job = await owner.json('POST', '/api/ai/jobs', { body: { member_id: member.id, file_ids: [up.data.id] } });
  const tTranscribe = makeTransport({ reply: '{"page":1,"text":"超时测试"}' });
  provider.setTransport(tTranscribe);
  const pg = await owner.json('POST', `/api/ai/jobs/${job.data.id}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(pg.status, 200, pg.text);
  assert.equal(tTranscribe.calls[0].timeoutMs, 180000, '转录应使用 180s 超时');

  const tConsult = makeTransport({ reply: '回答' });
  provider.setTransport(tConsult);
  const cs = await owner.json('POST', '/api/ai/consult', { body: { member_id: member.id, message: '超时测试' } });
  assert.equal(cs.status, 200, cs.text);
  assert.equal(tConsult.calls[0].timeoutMs, 180000, '问诊应使用 180s 超时');
  provider.setTransport(null);

  // env 覆盖：重新加载 config 模块验证（不影响其他模块已持有的实例）
  const configPath = require.resolve('../src/config');
  const cached = require.cache[configPath];
  const keys = ['AI_TIMEOUT', 'AI_TIMEOUT_TRANSCRIBE', 'AI_TIMEOUT_EXTRACT', 'AI_TIMEOUT_CONSULT'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.AI_TIMEOUT_EXTRACT = '12345';
    delete require.cache[configPath];
    const fresh = require('../src/config');
    assert.equal(fresh.aiTimeoutFor('extract_model'), 12345, '分用途 env 生效');
    assert.equal(fresh.aiTimeoutFor('transcribe_model'), 180000, '其他用途不受影响');

    delete process.env.AI_TIMEOUT_EXTRACT;
    process.env.AI_TIMEOUT = '60000';
    delete require.cache[configPath];
    const fallback = require('../src/config');
    assert.equal(fallback.aiTimeoutFor('extract_model'), 60000, '未设分用途时回落 AI_TIMEOUT');
    assert.equal(fallback.aiTimeoutFor('consult_model'), 60000);
    assert.equal(fallback.aiTimeoutFor('unknown_purpose'), 60000);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete require.cache[configPath];
    if (cached) require.cache[configPath] = cached;
  }
});

test('20 转录重试：第一次超时第二次成功 → transcript 无重复条目；连续两次超时 → failed + 中文 error + 业务表无新增', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, name: '重试成功.png', content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const job = await owner.json('POST', '/api/ai/jobs', { body: { member_id: member.id, file_ids: [up.data.id] } });
  const jid = job.data.id;
  const url = `/api/ai/jobs/${jid}/pages`;

  // ① 第一次超时（AbortError），第二次成功
  const t = makeTransport({
    reply: () => {
      if (t.calls.length === 1) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return '{"page":1,"text":"重试后转录"}';
    },
  });
  provider.setTransport(t);
  const r = await owner.json('POST', url, { body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 } });
  assert.equal(r.status, 200, r.text);
  assert.equal(t.calls.length, 2, '应自动重试 1 次');
  const d = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(d.data.transcript.length, 1, '重试不得产生重复 transcript 条目');
  assert.equal(d.data.transcript[0].text, '重试后转录');
  assert.equal(d.data.pages_done, 1);
  assert.equal(d.data.status, 'done');

  // 同一页再次提交：幂等覆盖，仍只有一条
  const r2 = await owner.json('POST', url, { body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 } });
  assert.equal(r2.status, 200, r2.text);
  const d2 = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(d2.data.transcript.length, 1, '同页重复提交仍只有一条');
  assert.equal(d2.data.pages_done, 1);

  // ② 连续两次超时 → failed
  const up2 = await uploadFile(owner, {
    member_id: member.id, name: '重试失败.png', content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const job2 = await owner.json('POST', '/api/ai/jobs', { body: { member_id: member.id, file_ids: [up2.data.id] } });
  const before = businessCounts();
  const t2 = makeTransport({ throw: Object.assign(new Error('aborted'), { name: 'AbortError' }) });
  provider.setTransport(t2);
  const bad = await owner.json('POST', `/api/ai/jobs/${job2.data.id}/pages`, {
    body: { file_id: up2.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(bad.status, 502);
  assert.equal(t2.calls.length, 2, '应重试 1 次后仍失败');
  const f = await owner.json('GET', `/api/ai/jobs/${job2.data.id}`);
  assert.equal(f.data.status, 'failed');
  assert.match(f.data.error, /超时/);
  assert.equal(f.data.transcript.length, 0);
  assert.deepEqual(businessCounts(), before, '失败不得写任何业务表');
  provider.setTransport(null);
});

test('21 抽取重试：第一次 5xx 第二次成功 → draft 正常；连续失败 → failed + transcript 保留 + 不写业务表', async () => {
  const a = await makeJobWithTranscript(owner, { name: '抽取重试A.pdf' });
  const b = await makeJobWithTranscript(owner, { name: '抽取重试B.pdf' });
  const before = businessCounts();

  // ① 第一次 500，第二次成功
  let attempt = 0;
  provider.setTransport(async () => {
    attempt++;
    if (attempt === 1) return { status: 500, text: JSON.stringify({ error: { message: 'upstream boom' } }) };
    return { status: 200, text: JSON.stringify({ choices: [{ message: { content: extractReply() } }] }) };
  });
  const ex = await owner.json('POST', `/api/ai/jobs/${a.jobId}/extract`, { body: {} });
  assert.equal(ex.status, 200, ex.text);
  assert.equal(attempt, 2, '5xx 应自动重试 1 次');
  assert.equal(ex.data.draft.items.length, 7);
  assert.equal(ex.data.status, 'done');
  assert.deepEqual(businessCounts(), before, '抽取（含重试）不写任何业务表');

  // ② 连续两次 503 → failed
  let attempt2 = 0;
  provider.setTransport(async () => { attempt2++; return { status: 503, text: 'gateway down' }; });
  const bad = await owner.json('POST', `/api/ai/jobs/${b.jobId}/extract`, { body: {} });
  assert.equal(bad.status, 502);
  assert.equal(attempt2, 2);
  const f = await owner.json('GET', `/api/ai/jobs/${b.jobId}`);
  assert.equal(f.data.status, 'failed');
  assert.match(f.data.error, /AI 服务返回错误 503/);
  assert.equal(f.data.transcript.length, 1, 'transcript 必须保留供重试');
  assert.deepEqual(businessCounts(), before);

  // retry 后可重新抽取
  await owner.json('POST', `/api/ai/jobs/${b.jobId}/retry`, { body: { stage: 'extract' } });
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const ok = await owner.json('POST', `/api/ai/jobs/${b.jobId}/extract`, { body: {} });
  assert.equal(ok.status, 200, ok.text);
  provider.setTransport(null);
});

test('22 重试默认：1 次、退避 2000ms（实测等待）；4xx 不重试', async () => {
  assert.equal(provider.MAX_RETRIES, 1);
  assert.equal(provider.RETRY_DELAY_MS, 2000);

  // 恢复真实默认值实测退避
  provider.setRetryDefaults(null);
  const started = Date.now();
  let n = 0;
  await assert.rejects(
    provider.chat({ db: env.db, messages: [], transport: async () => { n++; throw new Error('ECONNRESET'); } }),
    (e) => e.status === 502 && e.retryable === true,
  );
  assert.equal(n, 2, '应重试 1 次');
  assert.ok(Date.now() - started >= 1900, `应退避约 2s，实际 ${Date.now() - started}ms`);
  provider.setRetryDefaults({ retries: 1, delayMs: 5 });

  // 4xx（401/403/400）不重试
  for (const status of [401, 403, 400]) {
    let calls = 0;
    await assert.rejects(
      provider.chat({
        db: env.db,
        messages: [],
        transport: async () => { calls++; return { status, text: '{}' }; },
      }),
      (e) => e.status === 502,
    );
    assert.equal(calls, 1, `HTTP ${status} 不应重试`);
  }

  // 非 JSON / 空内容属于确定性失败，不重试
  let calls2 = 0;
  await assert.rejects(
    provider.chat({
      db: env.db,
      messages: [],
      transport: async () => { calls2++; return { status: 200, text: 'not json' }; },
    }),
    (e) => e.status === 502 && /JSON/.test(e.message),
  );
  assert.equal(calls2, 1, '非 JSON 响应不应重试');
});

/* ---------------- 23. 大报告：按页分片抽取 + 合并（构造数据） ---------------- */

/** 构造数据：一页约 len 字的体检明细（表格行在最前，填充文字无数字，便于按页定位 span） */
function bigPageText(page, len = 6000) {
  const head = [
    `第 ${page} 页 年度健康体检明细`,
    '| 项目 | 结果 | 单位 | 参考区间 |',
    '| --- | --- | --- | --- |',
    `| 尿酸 UA | ${400 + page} | umol/L | 208-428 |`,
    `| 血糖 GLU | ${5 + page}.${page} | mmol/L | 3.9-6.1 |`,
  ].join('\n');
  const filler = '本页其余为常规检验项目描述，结果见报告单正文，结论以医师意见为准。';
  let text = head;
  while (text.length < len) text += `\n${filler}`;
  return text.slice(0, len);
}

/** 从抽取请求的 body 里取出本片携带的页码（提示词里的 `--- 第 N 页 ---` 分节标记） */
function pagesInBody(body) {
  const msgs = (body && body.messages) || [];
  const user = String(msgs[msgs.length - 1] && msgs[msgs.length - 1].content || '');
  return [...user.matchAll(/--- 第 (\d+) 页 ---/g)].map((m) => Number(m[1]));
}

/**
 * 构造数据：分片打桩回复——按本片请求里出现的页码，每页返回 2 条能定位 span 的条目；
 * 标题/医院/费用只在第一片非空，findings 在第 1、3 片故意给同一段文本（验证去重）。
 */
function chunkReplyFor(nums, { emptyTitle = true } = {}) {
  const first = nums[0];
  const items = [];
  for (const p of nums) {
    items.push({ raw_name: '尿酸 UA', value: String(400 + p), unit: 'umol/L', ref: '208-428', flag: '↑', page: p, span: String(400 + p), confidence: 0.9 });
    items.push({ raw_name: '血糖 GLU', value: `${5 + p}.${p}`, unit: 'mmol/L', ref: '3.9-6.1', flag: 'normal', page: p, span: `${5 + p}.${p}`, confidence: 0.9 });
  }
  return JSON.stringify({
    title: first === 1 ? '年度健康体检（分片合并）' : (emptyTitle ? '' : '同一片标题'),
    category: first === 1 ? '体检报告' : '',
    member_name: '',
    visit_date: first === 1 ? '2026-12-20' : '',
    hospital: first === 1 ? '协和医院' : '',
    department: '',
    doctor: '',
    exam_item: '',
    next_visit_date: '',
    chief_complaint: first === 1 ? '体检复查' : '',
    findings: first === 3 ? 'FINDING-DIFF 中间片所见' : 'FINDING-SAME 首片与末片所见',
    diagnosis: first === 3 ? '尿酸偏高，建议复查' : '',
    treatment: first === 3 ? '低嘌呤饮食，两周后复查' : '',
    notes: '',
    abnormal_summary: first === 1 ? '尿酸高于参考区间' : '',
    items,
    cost: first === 1 ? { total: 300, insurance: 100, self: 200 } : null,
  });
}

/** 构造数据：6 页 × 6000 字 = 36000 字（> 30000 → 触发分片路径；36000 / 12000 → 恰好 3 片） */
function makeSixPages() {
  return [1, 2, 3, 4, 5, 6].map((n) => ({ page: n, text: bigPageText(n, 6000) }));
}

/** 构造数据：把多页 transcript 直接写入任务（避免真造 6 页 PDF；页内容仍是纯文本） */
function setJobTranscript(jobId, fileId, pages) {
  const entries = pages.map((p) => ({ file_id: fileId, page: p.page, source: 'vision', text: p.text }));
  env.db.prepare("UPDATE ai_jobs SET transcript = ?, stage = 'transcribe', status = 'running' WHERE id = ?")
    .run(JSON.stringify(entries), jobId);
}

test('23 transcript 超 30000 字 → 按页分片多次抽取再合并：不丢后面页、truncated=false（构造数据）', async () => {
  assert.equal(extract.MAX_TRANSCRIPT_CHARS, 30000);
  assert.equal(extract.EXTRACT_CHUNK_CHARS, 12000);
  assert.equal(extract.EXTRACT_CHUNK_CONCURRENCY, 2);

  const pages = makeSixPages();
  const total = pages.reduce((s, p) => s + p.text.length, 0);
  assert.equal(total, 36000);
  assert.ok(total > extract.MAX_TRANSCRIPT_CHARS, '用例前提：必须超过单次路径上限才会分片');

  const { jobId, fileId } = await makeJobWithTranscript(owner, { name: '超长体检报告.pdf' });
  setJobTranscript(jobId, fileId, pages);

  const t = makeTransport({ reply: (req) => chunkReplyFor(pagesInBody(JSON.parse(req.body))), delayMs: 20 });
  provider.setTransport(t);
  const ex = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(ex.status, 200, ex.text);
  const draft = ex.data.draft;

  // ① 调用次数：36000 字按 12000 字/片 → 3 次（不再是一次性发 30000 字）
  assert.ok(t.calls.length >= 3, `大报告应分片多次调用，实际 ${t.calls.length} 次`);
  assert.equal(t.calls.length, 3, '6 页 × 6000 字应切成 3 片');
  // ② 并发受 EXTRACT_CHUNK_CONCURRENCY 约束（且确实并行）
  assert.ok(t.peak() >= 2, `分片应并行执行，实测峰值 ${t.peak()}`);
  assert.ok(t.peak() <= extract.EXTRACT_CHUNK_CONCURRENCY, `并发不得超过 ${extract.EXTRACT_CHUNK_CONCURRENCY}`);

  // ③ 每片发送的 transcript 字数 ≤ 分片上限；每页恰好被发送一次（不重复、不丢弃）
  const covered = [];
  for (const c of t.calls) {
    const nums = pagesInBody(c.body);
    assert.ok(nums.length >= 1 && nums.length <= 2, `每片最多 2 页，实际 ${nums.length} 页`);
    assert.ok(nums.length * 6000 <= extract.EXTRACT_CHUNK_CHARS, '每片 transcript 字数不得超过片上限');
    const user = c.body.messages[c.body.messages.length - 1].content;
    assert.ok(user.includes('尿酸 UA'), '每片都应带上该页正文');
    covered.push(...nums);
  }
  covered.sort((a, b) => a - b);
  assert.deepEqual(covered, [1, 2, 3, 4, 5, 6], '全部页各出现一次（后面的页不再被截断丢弃）');

  // ④ 合并后的草稿：items = 各片之和，truncated 不再是 true
  assert.equal(draft.items.length, 12, '6 页 × 2 条 = 12 条（含第 5、6 页）');
  assert.equal(draft.truncated, false, '分片覆盖全部页 → 不再提示「内容过长」');
  assert.equal(draft.original_chars, total);
  assert.ok(draft.original_chars > 30000, `original_chars 应 > 30000，实际 ${draft.original_chars}`);
  assert.equal(draft.prompt_chars, total, 'prompt_chars = 各片实际发送字数之和（覆盖全部页）');
  assert.deepEqual(draft.pages, [1, 2, 3, 4, 5, 6]);

  // ⑤ 标量字段取第一个非空片
  assert.equal(draft.record.title, '年度健康体检（分片合并）');
  assert.equal(draft.record.category, '体检报告');
  assert.equal(draft.record.visit_date, '2026-12-20');
  assert.equal(draft.record.hospital, '协和医院');
  assert.equal(draft.cost.amount_total, 300, 'cost 取第一个非空片');

  // ⑥ 文本字段按片顺序拼接 + 完全相同字符串去重（第 1、3 片 findings 相同）
  assert.equal(draft.record.findings, 'FINDING-SAME 首片与末片所见\nFINDING-DIFF 中间片所见');
  assert.equal((draft.record.findings.match(/FINDING-SAME/g) || []).length, 1, '相同文本只保留一次');
  assert.equal(draft.record.diagnosis, '尿酸偏高，建议复查');

  // ⑦ 归一/span 校验仍用完整页列表：最后一页的条目也能定位
  const last = draft.items.filter((it) => it.page === 6);
  assert.equal(last.length, 2, '第 6 页条目应存在');
  assert.ok(last.every((it) => it.span_ok === true), '末尾页条目 span 应可定位（未被截断）');
  provider.setTransport(null);

  // ⑧ truncatePages 仍保留（单次路径 + 单页兜底），行为不变
  const trimmed = extract.truncatePages([{ page: 1, text: 'a'.repeat(20000) }, { page: 2, text: 'b'.repeat(20000) }]);
  assert.equal(trimmed.truncated, true);
  assert.equal(trimmed.original_chars, 40000);
  assert.equal(trimmed.prompt_chars, 30000);
  assert.equal(trimmed.pages.length, 2);
  assert.equal(trimmed.pages[1].text.length, 10000);
  const noTrim = extract.truncatePages([{ page: 1, text: '短文本' }]);
  assert.equal(noTrim.truncated, false);
  assert.equal(noTrim.original_chars, 3);
});

test('23b planChunks：按页装箱 ≤ 片上限、单页超限独占一片不截断、单页 >30000 才截断、空输入安全（构造数据）', () => {
  assert.equal(extract.EXTRACT_CHUNK_CHARS, 12000);
  assert.equal(extract.EXTRACT_CHUNK_CONCURRENCY, 2);
  assert.equal(extract.MAX_TRANSCRIPT_CHARS, 30000);

  // 4 页 × 5000 字 → 每片 ≤12000、页顺序保持、不跨片重复
  const four = [1, 2, 3, 4].map((n) => ({ page: n, text: '甲'.repeat(5000) }));
  const r = extract.planChunks(four);
  assert.equal(r.original_chars, 20000);
  assert.equal(r.prompt_chars, 20000);
  assert.equal(r.truncated, false);
  assert.ok(r.chunks.length >= 2, `20000 字应切成多片，实际 ${r.chunks.length} 片`);
  for (const ch of r.chunks) {
    assert.ok(ch.length > 0, '不得产生空片');
    assert.ok(ch.reduce((s, p) => s + p.text.length, 0) <= extract.EXTRACT_CHUNK_CHARS, '每片字数不得超上限');
  }
  assert.deepEqual(r.chunks.flat().map((p) => p.page), [1, 2, 3, 4], '页不跨片重复、顺序不变');

  // 单页 15000 字（> 片上限、< 30000）→ 独占一片且不截断
  const mid = extract.planChunks([{ page: 1, text: '乙'.repeat(15000) }]);
  assert.equal(mid.chunks.length, 1);
  assert.equal(mid.chunks[0].length, 1);
  assert.equal(mid.chunks[0][0].text.length, 15000, '单页超分片上限应独占一片、原样发送');
  assert.equal(mid.truncated, false);
  assert.equal(mid.prompt_chars, 15000);

  // 单页 35000 字（> 30000）→ 截断到 30000 且 truncated:true
  const huge = extract.planChunks([{ page: 1, text: '丙'.repeat(35000) }, { page: 2, text: '丁'.repeat(100) }]);
  assert.equal(huge.truncated, true);
  assert.equal(huge.chunks.length, 2, '超大单页独占一片，后续页另起一片');
  assert.equal(huge.chunks[0][0].text.length, 30000);
  assert.equal(huge.original_chars, 35100);
  assert.equal(huge.prompt_chars, 30100);

  // 大小页混排：小页先成一片，超上限的大页另起一片
  const mixed = extract.planChunks([
    { page: 1, text: 'a'.repeat(8000) },
    { page: 2, text: 'b'.repeat(15000) },
    { page: 3, text: 'c'.repeat(3000) },
  ]);
  assert.deepEqual(mixed.chunks.map((ch) => ch.map((p) => p.page)), [[1], [2], [3]]);
  assert.equal(mixed.truncated, false);

  // 空数组 / null / 空页 / 缺字段 安全
  assert.deepEqual(extract.planChunks([]), { chunks: [], truncated: false, original_chars: 0, prompt_chars: 0 });
  assert.deepEqual(extract.planChunks(null).chunks, []);
  assert.deepEqual(extract.planChunks(undefined).chunks, []);
  assert.deepEqual(extract.planChunks([{ page: 1, text: '' }, { page: 2, text: '   ' }]).chunks, [], '空白页不得产生空片');
  assert.deepEqual(extract.planChunks([{}, { page: 3, text: '戊' }]).chunks, [[{ page: 3, text: '戊' }]]);

  // 自定义片上限 + 非法值回落默认
  assert.equal(extract.planChunks(four, 5000).chunks.length, 4);
  assert.equal(extract.planChunks(four, 0).chunks.length, 2);
});

test('23c mergeChunks：标量取第一个非空、文本按序拼接去重、items 全并、cost 第一个非空、丢弃顶层 error（构造数据）', () => {
  const merged = extract.mergeChunks([
    { title: '', category: '体检报告', member_name: '', visit_date: '2026-12-20', findings: 'F1', diagnosis: '', notes: 'N1', items: [{ raw_name: 'A', value: '1', page: 1 }], cost: null },
    { error: '本页为封面页', title: '第二片标题', findings: 'F1', notes: 'N2', items: [{ raw_name: 'B', value: '2', page: 2 }], cost: { total: 10, insurance: 6, self: 4 } },
    { title: '第三片标题', findings: 'F2', abnormal_summary: '异常项汇总', items: [], cost: { total: 99 } },
  ]);
  assert.equal(merged.title, '第二片标题', '标量字段取第一个非空值');
  assert.equal(merged.category, '体检报告');
  assert.equal(merged.visit_date, '2026-12-20');
  assert.equal(merged.member_name, '', '全部为空 → 空串');
  assert.equal(merged.findings, 'F1\nF2', '相同字符串去重 + 按片顺序 \\n 连接');
  assert.equal(merged.notes, 'N1\nN2');
  assert.equal(merged.abnormal_summary, '异常项汇总');
  assert.equal(merged.diagnosis, '');
  assert.deepEqual(merged.items.map((i) => i.raw_name), ['A', 'B'], 'items 按片顺序全部拼接');
  assert.deepEqual(merged.cost, { total: 10, insurance: 6, self: 4 }, 'cost 取第一个非空');
  assert.equal(merged.error, undefined, '顶层 error 不得带入合并结果');
  assert.equal(Object.prototype.hasOwnProperty.call(merged, 'error'), false);

  // 空输入安全
  assert.deepEqual(extract.mergeChunks([]).items, []);
  assert.equal(extract.mergeChunks([]).cost, null);
  assert.equal(extract.mergeChunks([]).title, '');
  assert.equal(extract.mergeChunks(null).title, '');
});

test('23d 小报告回归：总字数 ≤30000 仍只调用抽取模型 1 次、truncated=false（构造数据）', async () => {
  const dictionary = extract.loadDictionary(env.db);
  const reply = JSON.stringify({
    title: '单次小报告',
    category: '检查报告',
    visit_date: '2026-12-20',
    findings: '尿酸偏高',
    items: [{ raw_name: '尿酸 UA', value: '458', unit: 'umol/L', ref: '208-428', flag: '↑', page: 1, span: '458', confidence: 0.9 }],
    cost: null,
  });

  const pages = [
    { page: 1, text: '检验报告单第一页\n| 尿酸 UA | 458 | umol/L | 208-428 |'.padEnd(1000, '基') },
    { page: 2, text: '检验报告单第二页\n| 血糖 GLU | 5.4 | mmol/L | 3.9-6.1 |'.padEnd(1000, '线') },
  ];
  const t = makeTransport({ reply });
  const out = await extract.extractAndNormalize({ db: env.db, pages, dictionary, transport: t });
  assert.equal(t.calls.length, 1, '小报告必须仍是单次调用（分片改造不得影响此路径）');
  assert.equal(out.truncated, false);
  assert.equal(out.original_chars, 2000);
  assert.equal(out.prompt_chars, 2000);
  assert.equal(out.record.title, '单次小报告');
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].span_ok, true);
  assert.equal(out.cost, null);

  // 边界：总字数恰好 = 30000 → 仍单次；30001 → 分片
  const edge = [{ page: 1, text: '甲'.repeat(extract.MAX_TRANSCRIPT_CHARS) }];
  const tEdge = makeTransport({ reply });
  await extract.extractAndNormalize({ db: env.db, pages: edge, dictionary, transport: tEdge });
  assert.equal(tEdge.calls.length, 1, '总字数等于上限时仍走单次路径');

  const over = [{ page: 1, text: '甲'.repeat(20000) }, { page: 2, text: '乙'.repeat(10001) }];
  const tOver = makeTransport({ reply: (req) => chunkReplyFor(pagesInBody(JSON.parse(req.body))) });
  const outOver = await extract.extractAndNormalize({ db: env.db, pages: over, dictionary, transport: tOver });
  assert.equal(tOver.calls.length, 2, '总字数超上限 1 字即分片（2 页各超/近片上限 → 2 片）');
  assert.equal(outOver.truncated, false);
  assert.equal(outOver.parsed.items.length, 4);
});

test('23e 分片容错：单片 error 跳过、全部 error 抛 502、结构错误与调用失败不吞错（构造数据）', async () => {
  const dictionary = extract.loadDictionary(env.db);
  // 3 页 × 13000 字（每页都 > 片上限 → 每页独占一片，共 3 片）
  const pages = [1, 2, 3].map((n) => ({ page: n, text: bigPageText(n, 13000) }));
  assert.equal(pages.reduce((s, p) => s + p.text.length, 0), 39000);

  // ① 第 2 片自述无法抽取 → 跳过该片，整体成功
  const t = makeTransport({
    reply: (req) => {
      const nums = pagesInBody(JSON.parse(req.body));
      if (nums[0] === 2) return JSON.stringify({ error: '此页为封面页，无法抽取' });
      return chunkReplyFor(nums);
    },
  });
  const out = await extract.extractAndNormalize({ db: env.db, pages, dictionary, transport: t });
  assert.equal(t.calls.length, 3, '三片都应调用');
  assert.equal(out.parsed.items.length, 4, 'items 只来自第 1/3 片');
  assert.equal(out.items.length, 4);
  assert.deepEqual(out.items.map((i) => i.page).sort((a, b) => a - b), [1, 1, 3, 3]);
  assert.equal(out.truncated, false);
  assert.equal(out.prompt_chars, 39000, '跳过的片仍计入发送字数（确实发过请求）');
  assert.equal(out.record.title, '年度健康体检（分片合并）');

  // ② 全部片都返回 error → 502，文案含「AI 未能抽取该资料」+ 第一片原因
  const tAll = makeTransport({ reply: JSON.stringify({ error: '此页与医疗健康完全无关' }) });
  await assert.rejects(
    extract.extractAndNormalize({ db: env.db, pages, dictionary, transport: tAll }),
    (e) => e.status === 502 && /AI 未能抽取该资料/.test(e.message) && /此页与医疗健康完全无关/.test(e.message),
    '全部分片失败必须明确报错，不得静默产出空草稿',
  );
  assert.equal(tAll.calls.length, 3);

  // ③ 某片结构错误（缺 items）→ 502 不静默，并带「第 X/Y 片」
  const tBad = makeTransport({
    reply: (req) => {
      const nums = pagesInBody(JSON.parse(req.body));
      if (nums[0] === 2) return JSON.stringify({ title: '缺 items 的响应' });
      return chunkReplyFor(nums);
    },
  });
  await assert.rejects(
    extract.extractAndNormalize({ db: env.db, pages, dictionary, transport: tBad }),
    (e) => e.status === 502 && /缺少 items 数组/.test(e.message) && /第 \d\/3 片/.test(e.message),
  );

  // ④ 某片模型调用失败（5xx）→ 抛原错误（路由 markFailed，transcript 保留供重试）
  const t503 = makeTransport({ status: 503, raw: 'gateway down' });
  await assert.rejects(
    extract.extractAndNormalize({ db: env.db, pages, dictionary, transport: t503 }),
    (e) => e.status === 502 && /503/.test(e.message) && /片/.test(e.message),
  );

  // ⑤ validateShape 向后兼容：默认仍要求 title，requireTitle:false 才放宽
  assert.throws(() => extract.validateShape({ items: [] }), (e) => e.status === 502 && /缺少标题/.test(e.message));
  assert.doesNotThrow(() => extract.validateShape({ items: [] }, { requireTitle: false }));
  assert.throws(() => extract.validateShape({ items: [] }), (e) => e.status === 502);
  assert.throws(() => extract.validateShape([], { requireTitle: false }), (e) => e.status === 502 && /不是 JSON 对象/.test(e.message));
});

test('23f 大报告分片中途失败：整体抛错不出半成品草稿、任务 failed、transcript 保留可重试成功（构造数据）', async () => {
  const pages = makeSixPages();
  const { jobId, fileId } = await makeJobWithTranscript(owner, { name: '分片失败.pdf' });
  setJobTranscript(jobId, fileId, pages);
  const before = businessCounts();

  provider.setTransport(makeTransport({ status: 503, raw: 'gateway down' }));
  const r = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(r.status, 502, r.text);
  assert.match(r.data.error, /503/);
  assert.match(r.data.error, /片/, '错误文案应带分片序号，便于定位');
  const f = await owner.json('GET', `/api/ai/jobs/${jobId}`);
  assert.equal(f.data.status, 'failed');
  assert.equal(f.data.transcript.length, 6, 'transcript 必须保留供重试');
  assert.deepEqual(f.data.draft.items || [], [], '失败不得留下半成品 draft');
  assert.deepEqual(businessCounts(), before, '分片失败不得写任何业务表');

  // 重试：同一任务再次抽取走分片路径成功
  const t = makeTransport({ reply: (req) => chunkReplyFor(pagesInBody(JSON.parse(req.body))) });
  provider.setTransport(t);
  const ok = await owner.json('POST', `/api/ai/jobs/${jobId}/extract`, { body: {} });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.draft.items.length, 12);
  assert.equal(ok.data.draft.truncated, false);
  assert.ok(t.calls.length >= 3);
  provider.setTransport(null);
});

/* ---------- 24. 提示词瘦身（truncatePages 的回归断言在 23 号用例末尾） ---------- */

test('24 提示词瘦身：字典每项别名最多 6 个（归一匹配仍用全量别名）', () => {
  const prompts = require('../src/ai/prompts');
  assert.equal(prompts.MAX_ALIASES_PER_ITEM, 6);

  const aliases = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8'];
  const msgs = prompts.buildExtractMessages({
    pages: [{ page: 1, text: '测试结果正常' }],
    dictionary: [{ name_std: '测试指标', aliases, unit_default: 'mg/L', ref_template: '0-1', grp: '测试' }],
  });
  const user = msgs[1].content;
  const dictLine = user.split('\n').find((l) => l.startsWith('测试指标'));
  assert.ok(dictLine, '字典行应存在');
  assert.ok(dictLine.includes('A6'), '前 6 个别名应保留');
  assert.ok(!dictLine.includes('A7'), '第 7 个别名应被截断');
  assert.ok(!dictLine.includes('A8'), '第 8 个别名应被截断');

  // 归一匹配用全量别名（截断只作用于提示词）
  const m = normalize.matchIndicator([{ id: 1, name_std: '测试指标', aliases }], 'A8', '');
  assert.equal(m.indicator_id, 1);
  assert.equal(m.match, 'alias');
});

/* ---------------- 25. 抽取段 transcript 质量门禁（构造数据） ---------------- */

// 构造数据：模拟视觉模型吐出的字体流二进制乱码——非空白字符全部落在
// CJK / ASCII 可打印 / 全角标点之外（looksLikeText 可读占比 ≈ 0），
// 形态参考 test/pdftext.test.js 的事故夹具 GARBAGE_INCIDENT，无患者信息。
const GARBAGE_TRANSCRIPT = Array.from({ length: 600 }, (_, i) => String.fromCharCode(0x81 + (i % 0x7F))).join('');

test('25 抽取门禁：乱码 transcript → 422「转录文本疑似乱码」，不发抽取模型，任务 failed 且 error 可见', async () => {
  // ① 纯函数层：extractFromTranscript 直接拒绝乱码
  const tNever = makeTransport({ reply: extractReply() });
  await assert.rejects(
    extract.extractFromTranscript({ db: env.db, pages: [{ page: 1, text: GARBAGE_TRANSCRIPT }], dictionary: [], transport: tNever }),
    (e) => e.status === 422 && /转录文本疑似乱码/.test(e.message),
  );
  assert.equal(tNever.calls.length, 0, '乱码不得发给抽取模型');

  // ② 端到端：视觉打桩返回乱码 → 抽取 422；正常中文 transcript 不受影响
  const up = await uploadFile(owner, {
    member_id: member.id, name: '乱码图片.png', content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const job = await owner.json('POST', '/api/ai/jobs', { body: { member_id: member.id, file_ids: [up.data.id] } });
  assert.equal(job.status, 201);
  provider.setTransport(makeTransport({ reply: JSON.stringify({ page: 1, text: GARBAGE_TRANSCRIPT }) }));
  const pg = await owner.json('POST', `/api/ai/jobs/${job.data.id}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(pg.status, 200, pg.text);
  provider.setTransport(null);

  const before = businessCounts();
  const tExtract = makeTransport({ reply: extractReply() });
  provider.setTransport(tExtract);
  const r = await owner.json('POST', `/api/ai/jobs/${job.data.id}/extract`, { body: {} });
  assert.equal(r.status, 422, r.text);
  assert.match(r.data.error, /转录文本疑似乱码/);
  assert.match(r.data.error, /识别模型/);
  assert.equal(tExtract.calls.length, 0, '门禁应在调抽取模型之前拦截');
  const d = await owner.json('GET', `/api/ai/jobs/${job.data.id}`);
  assert.equal(d.data.status, 'failed', '任务应置 failed');
  assert.match(d.data.error, /转录文本疑似乱码/, '前端可见错误应为门禁文案而非泛化 502');
  assert.equal(d.data.transcript.length, 1, 'transcript 保留供重试转录');
  assert.deepEqual(businessCounts(), before, '门禁拦截不得写任何业务表');

  // ③ 同任务重试转录为正常中文 → 抽取恢复 200（门禁不误伤正常文本）
  provider.setTransport(makeTransport({
    reply: '{"page":1,"text":"检验报告单：尿酸 UA 458 umol/L，参考区间 208-428，结果偏高。建议低嘌呤饮食、多饮水，两周后复查血尿酸；空腹血糖 5.4 mmol/L 正常。"}',
  }));
  const pg2 = await owner.json('POST', `/api/ai/jobs/${job.data.id}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(pg2.status, 200, pg2.text);
  provider.setTransport(makeTransport({ reply: extractReply() }));
  const ex = await owner.json('POST', `/api/ai/jobs/${job.data.id}/extract`, { body: {} });
  assert.equal(ex.status, 200, ex.text);
  assert.equal(ex.data.stage, 'ready');
  assert.equal(ex.data.draft.items.length, 7);
  provider.setTransport(null);
});

test('25b assertTranscriptReadable：中文/英文正常文本通过，空文本与事故乱码拒绝', () => {
  const cn = [{ page: 1, text: '体检报告结论：血常规、肝功能均在正常范围内；建议清淡饮食，两周后复查。' }];
  assert.doesNotThrow(() => extract.assertTranscriptReadable(cn));
  const en = [{ page: 1, text: 'Complete Blood Count: Hemoglobin 135 g/L, Platelets 245 x10^9/L.' }];
  assert.doesNotThrow(() => extract.assertTranscriptReadable(en));
  assert.throws(() => extract.assertTranscriptReadable([{ page: 1, text: GARBAGE_TRANSCRIPT }]),
    (e) => e.status === 422);
  assert.throws(() => extract.assertTranscriptReadable([{ page: 1, text: '   ' }]), (e) => e.status === 422);
  assert.equal(extract.TRANSCRIPT_GATE_CHARS, 5000);
});

/* ---------- 26. 问诊上下文纳入病历 lab_results（构造数据） ---------- */

/** 上下文里某病历块的文本（从 `【病历 #id】[` 起到下一病历块或结尾），用于验证指标按 record 分组不串 */
function ctxRecordBlock(text, recordId) {
  const marker = `【病历 #${recordId}】[`;
  const i = text.indexOf(marker);
  if (i < 0) return '';
  const j = text.indexOf('【病历 #', i + marker.length);
  return j < 0 ? text.slice(i) : text.slice(i, j);
}

test('26 问诊上下文含病历检查指标：lab_results 行拼入（名称/数值/单位/参考/flag 中文），文字字段回归（构造数据）', async () => {
  // 构造数据：新成员 + 血常规病历 + 3 条不同 flag 的指标（1 条命中字典、2 条待归一且 confirmed=0）
  const m = (await createMember(owner, { name: '指标甲' })).data;
  const rec = (await createRecord(owner, m.id, {
    title: '血常规（问诊指标）',
    findings: 'TEST-FINDING-问诊指标-血常规全文',
    diagnosis: '轻度异常，建议复查',
    chief_complaint: '乏力',
  })).data;
  const wbcDict = env.db.prepare("SELECT id FROM indicators WHERE name_std = '白细胞'").get();
  assert.ok(wbcDict, '内置字典应含白细胞');

  // ① 命中字典（无 ref_text → ref_low/ref_high 拼接；flag=high；带 abnormal_note）
  const l1 = await owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_raw: '白细胞计数 WBC', indicator_id: wbcDict.id,
      value_num: 10.2, unit: '10^9/L', ref_low: 3.5, ref_high: 9.5, flag: 'high', abnormal_note: '报告标注 ↑' },
  });
  assert.equal(l1.status, 201, l1.text);
  // ② 待归一（indicator_id NULL）+ 未确认（confirmed 默认 0）：ref_text 优先；flag=low
  const l2 = await owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_raw: '嗜酸性粒细胞百分数', value_num: 15.2, unit: '%', ref_text: '0-8', flag: 'low' },
  });
  assert.equal(l2.status, 201, l2.text);
  assert.equal(env.db.prepare('SELECT confirmed FROM lab_results WHERE id = ?').get(l2.data.id).confirmed, 0);
  // ③ 无单位、无参考区间：unit 省略、参考为「无」；0.79 原样数字
  const l3 = await owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_raw: '血小板计数', value_num: 0.79, flag: 'normal' },
  });
  assert.equal(l3.status, 201, l3.text);

  const t = makeTransport({ reply: '已结合三项指标解读。' });
  provider.setTransport(t);
  const r = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: m.id, record_id: rec.id, message: '这份血常规怎么看？' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.context_truncated, false);

  const sys = t.calls[0].body.messages.find((msg) => msg.role === 'system').content;
  // 指标标题行（数量正确，且仅一条）
  assert.ok(sys.includes('检查指标（3 项）：'), '应输出指标数量标题行');
  assert.equal((sys.match(/检查指标（/g) || []).length, 1);
  // 命中字典：名称取 name_std（白细胞）而非 indicator_raw；数值/单位/参考/flag 中文
  assert.ok(sys.includes('- 指标：白细胞；结果 10.2 10^9/L；参考 3.5-9.5；偏高'), sys);
  assert.ok(!sys.includes('白细胞计数 WBC；'), '名称应优先 name_std');
  assert.ok(sys.includes('；说明：报告标注 ↑'), 'abnormal_note 应追加');
  // 待归一 + 未确认（confirmed=0）：仍进入上下文（问诊=病历全文口径，不做统计过滤）；ref_text 优先
  assert.ok(sys.includes('- 指标：嗜酸性粒细胞百分数；结果 15.2 %；参考 0-8；偏低'), sys);
  // 无单位 + 无参考区间：unit 省略、参考「无」、flag 正常；数值原样无千分位/科学计数
  assert.ok(sys.includes('- 指标：血小板计数；结果 0.79；参考 无；正常'), sys);
  // 病历文字字段回归：标题/主诉/findings/诊断 仍在场
  assert.ok(sys.includes('TEST-FINDING-问诊指标-血常规全文'));
  assert.ok(sys.includes('主诉：乏力'));
  assert.ok(sys.includes('诊断：轻度异常，建议复查'));
  provider.setTransport(null);
});

test('26b 问诊上下文回归：无 lab_results 的病历不输出「检查指标」行，其余与改前一致（构造数据）', async () => {
  // 构造数据：仅文字字段、无任何指标的病历
  const m = (await createMember(owner, { name: '无指标甲' })).data;
  const rec = (await createRecord(owner, m.id, {
    title: '超声报告（无指标）', findings: 'TEST-FINDING-无指标-26b',
  })).data;
  const t = makeTransport({ reply: '好的' });
  provider.setTransport(t);
  const r = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: m.id, record_ids: [rec.id], message: '解读一下' },
  });
  assert.equal(r.status, 200, r.text);
  const sys = t.calls[0].body.messages.find((msg) => msg.role === 'system').content;
  assert.ok(sys.includes(`【病历 #${rec.id}】[`));
  assert.ok(sys.includes('TEST-FINDING-无指标-26b'));
  assert.ok(!sys.includes('检查指标'), '0 项指标不得输出标题行或指标行');
  provider.setTransport(null);
});

test('26c 问诊上下文多病历指标归属：record_id=A + record_ids=[A,B] → A 块 2 项、B 块 1 项，不串块（构造数据）', async () => {
  // 构造数据：A 两条指标 / B 一条指标；指标名与 findings 串各不相同便于断言归属
  const m = (await createMember(owner, { name: '分组甲' })).data;
  const a = (await createRecord(owner, m.id, { title: '分组病历A', findings: 'TEST-FINDING-分组-A' })).data;
  const b = (await createRecord(owner, m.id, { title: '分组病历B', findings: 'TEST-FINDING-分组-B' })).data;
  const mkLab = (recordId, raw, v) => owner.json('POST', '/api/lab-results', {
    body: { record_id: recordId, indicator_raw: raw, value_num: v, flag: 'normal' },
  });
  assert.equal((await mkLab(a.id, 'A指标一号', 1.1)).status, 201);
  assert.equal((await mkLab(a.id, 'A指标二号', 2.2)).status, 201);
  assert.equal((await mkLab(b.id, 'B指标唯一号', 3.3)).status, 201);

  const t = makeTransport({ reply: '两份都看了' });
  provider.setTransport(t);
  const r = await owner.json('POST', '/api/ai/consult', {
    body: { member_id: m.id, record_id: a.id, record_ids: [a.id, b.id], message: '两份一起解读' },
  });
  assert.equal(r.status, 200, r.text);
  const sys = t.calls[0].body.messages.find((msg) => msg.role === 'system').content;

  const blockA = ctxRecordBlock(sys, a.id);
  const blockB = ctxRecordBlock(sys, b.id);
  assert.ok(blockA && blockB, '两份病历块都应在上下文');
  assert.ok(blockA.includes('检查指标（2 项）：'), 'A 块应含 2 项');
  assert.ok(blockA.includes('- 指标：A指标一号；结果 1.1') && blockA.includes('- 指标：A指标二号；结果 2.2'), blockA);
  assert.ok(!blockA.includes('B指标唯一号'), 'B 的指标不得混入 A 块');
  assert.ok(blockB.includes('检查指标（1 项）：'), 'B 块应含 1 项');
  assert.ok(blockB.includes('- 指标：B指标唯一号；结果 3.3'), blockB);
  assert.ok(!blockB.includes('A指标'), 'A 的指标不得混入 B 块');
  // 文字字段与病历标题仍各自在块内（并集去重语义不变）
  assert.ok(blockA.includes('TEST-FINDING-分组-A') && blockB.includes('TEST-FINDING-分组-B'));
  assert.equal(ctxRecordHits(sys, a.id), 1);
  assert.equal(ctxRecordHits(sys, b.id), 1);
  provider.setTransport(null);
});

/* ---------- 26d. 归一同义写法：百分数/百分率/比率 → 百分比（构造数据 + 内置字典 seed） ---------- */

test('26d 归一同义词：中性粒细胞/淋巴细胞「百分数/比率」命中字典「百分比」，字典没有的写法仍待归一，既有匹配不回归', () => {
  // normalizeName 级单测：三种同义写法归一后与「百分比」等价
  assert.equal(normalize.normalizeName('中性粒细胞百分数'), normalize.normalizeName('中性粒细胞百分比'));
  assert.equal(normalize.normalizeName('中性粒细胞百分率'), normalize.normalizeName('中性粒细胞百分比'));
  assert.equal(normalize.normalizeName('中性粒细胞比率'), normalize.normalizeName('中性粒细胞百分比'));
  assert.equal(normalize.normalizeName('淋巴细胞百分数'), normalize.normalizeName('淋巴细胞百分比'));
  assert.equal(normalize.normalizeName('百分比'), '百分比', '「百分比」本身不得被改动');
  assert.equal(normalize.normalizeName('中性粒细胞 百分数（NEUT%）'), normalize.normalizeName('中性粒细胞百分比neut'),
    '去标点空白与同义映射叠加生效');
  assert.equal(normalize.normalizeName('尿酸'), '尿酸', '不含同义后缀的名称不受影响');

  // 构造字典（只有 name_std，不靠别名）：证明命中来自 normalizeName 同义归一而非别名表
  const dict = [
    { id: 101, name_std: '中性粒细胞百分比', aliases: [] },
    { id: 102, name_std: '淋巴细胞百分比', aliases: [] },
    { id: 103, name_std: '白细胞', aliases: ['白细胞计数'] },
  ];
  const neut = normalize.matchIndicator(dict, '中性粒细胞百分数', '');
  assert.equal(neut.indicator_id, 101);
  assert.equal(neut.indicator_name, '中性粒细胞百分比');
  assert.equal(neut.match, 'exact', '同义归一后应走精确命中');
  const lymph = normalize.matchIndicator(dict, '淋巴细胞百分数', '');
  assert.equal(lymph.indicator_id, 102);
  assert.equal(lymph.match, 'exact');
  const ratio = normalize.matchIndicator(dict, '中性粒细胞比率', '');
  assert.equal(ratio.indicator_id, 101);
  const rate = normalize.matchIndicator(dict, '中性粒细胞百分率', '');
  assert.equal(rate.indicator_id, 101);

  // 内置字典 seed（迁移 v7 写入本测试库）：图片报告实测写法 → 本应命中的 2 项现在命中
  const seed = extract.loadDictionary(env.db);
  assert.ok(seed.length > 0, '测试库应已 seed 指标字典');
  const sNeut = normalize.matchIndicator(seed, '中性粒细胞百分数', '');
  assert.equal(sNeut.indicator_name, '中性粒细胞百分比');
  assert.ok(sNeut.indicator_id > 0);
  const sLymph = normalize.matchIndicator(seed, '淋巴细胞百分数', '');
  assert.equal(sLymph.indicator_name, '淋巴细胞百分比');
  assert.ok(sLymph.indicator_id > 0);
  // 「比率」写法（内置别名里就有）仍命中同一条目
  assert.equal(normalize.matchIndicator(seed, '中性粒细胞比率', '').indicator_id, sNeut.indicator_id);

  // 字典确实没有的 5 项保持待归一（不改字典种子，交用户 P09 新建/归一）
  for (const missName of ['单核细胞百分数', '嗜酸性粒细胞百分数', '嗜碱性粒细胞百分数', '中性粒细胞绝对值', '淋巴细胞绝对值']) {
    assert.equal(normalize.matchIndicator(seed, missName, '').indicator_id, null, `${missName} 应保持待归一`);
  }

  // 既有用例不回归：exact / alias / contains 路径与评分优先级不变
  assert.equal(normalize.matchIndicator(seed, '尿酸', '').match, 'exact');
  assert.equal(normalize.matchIndicator(seed, '白细胞计数', '').match, 'alias');
  assert.equal(normalize.matchIndicator(seed, '低密度脂蛋白 LDL-C', '').match, 'contains');
  assert.equal(normalize.matchIndicator(seed, '白细胞', '').indicator_name, '白细胞');
});
