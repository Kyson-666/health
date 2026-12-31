'use strict';
/**
 * M2a 单测：AI 配置 / 连通性 / 任务 / 文本型 PDF 快路径 / 页图转录 / 脱敏 / 失败重试 / 并发 / 访问控制。
 *
 * - 全部通过 provider.setTransport 注入打桩，**不打真实网络**
 * - 端点与 Key 一律用占位值（RFC 2606 保留域 .invalid + 假 Key），不写入任何真实端点或密钥
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord, uploadFile,
  grantMembers, DEFAULT_PW,
} = require('./_helper');

const DUMMY_BASE = 'https://ai.invalid/v1';
const DUMMY_KEY = 'sk-test-0123456789abcdef';

/* src 模块必须在 DATA_DIR 设好之后才首次加载（src/config 在 require 时读环境变量） */
let provider;
let desensitize;
let pdftext;
let transcribe;

let env;
let owner;
let member;
let other;
let record;

/* ------------------------------ 夹具 ------------------------------ */

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const pngBytes = () => Buffer.from(PNG_B64, 'base64');
const jpegBytes = () => Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/', 'base64');
const webpBytes = () => Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const b64 = (buf) => Buffer.from(buf).toString('base64');

/**
 * 打桩 transport：记录调用、统计并发峰值。
 * - opts.reply：模型回复正文（自动包成 OpenAI 兼容的 choices[0].message.content）
 * - opts.raw：直接作为 HTTP 响应体（用于构造非 JSON / 错误体）
 * - opts.status / opts.throw / opts.delayMs
 */
function makeTransport(opts = {}) {
  const calls = [];
  let active = 0;
  let peak = 0;
  const t = async (req) => {
    calls.push({ url: req.url, headers: req.headers, raw: req.body, body: JSON.parse(req.body) });
    active++;
    peak = Math.max(peak, active);
    try {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.throw) throw opts.throw;
      let text;
      if (opts.raw !== undefined) {
        text = typeof opts.raw === 'function' ? opts.raw(req, calls.length) : String(opts.raw);
      } else {
        const content = typeof opts.reply === 'function'
          ? opts.reply(req, calls.length)
          : (opts.reply === undefined ? '{"page":1,"text":"转录文本"}' : opts.reply);
        text = JSON.stringify({ choices: [{ message: { content } }] });
      }
      return { status: opts.status || 200, text };
    } finally {
      active--;
    }
  };
  t.calls = calls;
  t.peak = () => peak;
  return t;
}

/** 手工拼最小 PDF：content 为页面内容流（纯 ASCII），文本层用 UTF-16BE hex 串 + Tj */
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

/** 含文本层的 PDF（可提取文本 ≥ 200 字） */
function buildTextPdf() {
  const line = '检验报告：血常规、肝功能、肾功能、血糖、血脂、甲状腺功能、肿瘤标志物、尿常规；';
  let text = '';
  while (pdftext.countEffective(text) < 260) text += line;
  const hex = Buffer.from('\ufeff' + text, 'utf16le').swap16().toString('hex').toUpperCase();
  return buildPdf(`BT\n/F1 12 Tf\n72 720 Td\n<${hex}> Tj\n(ASCII-TEXT-LAYER-0123456789) Tj\nET\n`);
}

/** 扫描件 PDF（内容流只有图像绘制，无任何可提取文本） */
function buildScannedPdf() {
  return buildPdf('q\n595 0 0 842 0 0 cm\n/Im0 Do\nQ\n');
}

/** data/ 目录文件清单（忽略 SQLite 主库与 WAL 文件的抖动） */
function listFiles(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.filter((f) => !/^archive\.db/.test(f)).sort();
}

function businessCounts() {
  const out = {};
  for (const t of ['records', 'lab_results', 'costs', 'insurance_policies', 'files']) {
    out[t] = Number(env.db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c);
  }
  return out;
}

async function newJob(client, fileIds, memberId = member.id) {
  return client.json('POST', '/api/ai/jobs', { body: { member_id: memberId, file_ids: fileIds } });
}

before(async () => {
  env = await createEnv('fhv-ai-');
  provider = require('../src/ai/provider');
  desensitize = require('../src/ai/desensitize');
  pdftext = require('../src/ai/pdftext');
  transcribe = require('../src/ai/transcribe');
  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  await owner.json('PUT', '/api/ai/config', {
    body: { base: DUMMY_BASE, key: DUMMY_KEY, transcribe_model: 'ling-3.1-flash', desensitize: 1 },
  });
  member = (await createMember(owner, { name: '张三' })).data;
  other = (await createMember(owner, { name: '李四' })).data;
  record = (await createRecord(owner, member.id, { title: '体检报告' })).data;
});

after(async () => {
  provider.setTransport(null);
  if (env) await env.close();
});

/* ------------------------------ 1. 配置 ------------------------------ */

test('1 配置：GET 只回打码 Key；clear_key 生效；非 owner/admin 写入 403；/api/settings 不回显不写 ai_*', async () => {
  const put = await owner.json('PUT', '/api/ai/config', {
    body: {
      base: DUMMY_BASE, key: DUMMY_KEY,
      transcribe_model: 'ling-3.1-flash', extract_model: 'GLM-5.3-Flash', consult_model: 'GLM-5.3-Flash',
      desensitize: 1,
    },
  });
  assert.equal(put.status, 200);
  assert.equal(put.data.configured, true);
  assert.equal(put.data.key_masked, 'sk-****cdef', 'Key 只回前 3 后 4 的打码值');
  assert.ok(!put.text.includes(DUMMY_KEY), '响应不得包含 Key 明文');

  const get = await owner.json('GET', '/api/ai/config');
  assert.equal(get.status, 200);
  assert.equal(get.data.configured, true);
  assert.equal(get.data.base, DUMMY_BASE);
  assert.equal(get.data.transcribe_model, 'ling-3.1-flash');
  assert.equal(get.data.extract_model, 'GLM-5.3-Flash');
  assert.equal(get.data.consult_model, 'GLM-5.3-Flash');
  assert.equal(get.data.desensitize, true);
  assert.equal(get.data.key_masked, 'sk-****cdef');
  assert.ok(!get.text.includes(DUMMY_KEY), 'GET 响应不得包含 Key 明文');

  const settings = await owner.json('GET', '/api/settings');
  assert.equal(settings.status, 200);
  assert.ok(!Object.keys(settings.data.settings).some((k) => k.startsWith('ai_')), '/api/settings 不得回显 ai_* 键');
  const blocked = await owner.json('PUT', '/api/settings', { body: { settings: { ai_key: 'x' } } });
  assert.equal(blocked.status, 400, '/api/settings 不得写入 ai_* 键');

  const u = await createUser(owner, { username: 'aicfg', role: 'member' });
  assert.equal(u.status, 201);
  const c = makeClient(env.baseUrl);
  await login(c, 'aicfg', DEFAULT_PW);
  const denied = await c.json('PUT', '/api/ai/config', { body: { key: 'x' } });
  assert.equal(denied.status, 403, '非 owner/admin 写入应 403');

  const cleared = await owner.json('PUT', '/api/ai/config', { body: { clear_key: true } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.configured, false);
  assert.equal(cleared.data.key_masked, '');
  const afterClear = await owner.json('GET', '/api/ai/config');
  assert.equal(afterClear.data.key_masked, '');

  const restore = await owner.json('PUT', '/api/ai/config', { body: { key: DUMMY_KEY } });
  assert.equal(restore.data.configured, true);
});

/* ------------------------------ 2. 连通性 ------------------------------ */

test('2 连通性：mock 成功返回 reply；401 / 非 JSON / 连接失败 → 502', async () => {
  provider.setTransport(makeTransport({ reply: 'OK' }));
  const ok = await owner.json('POST', '/api/ai/test', { body: {} });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.reply, 'OK');

  provider.setTransport(makeTransport({ status: 401, raw: JSON.stringify({ error: { message: 'invalid token' } }) }));
  const unauth = await owner.json('POST', '/api/ai/test', { body: {} });
  assert.equal(unauth.status, 502);
  assert.match(unauth.data.error, /API Key 无效或无权限/);

  provider.setTransport(makeTransport({ raw: '<html>bad gateway</html>' }));
  const nonJson = await owner.json('POST', '/api/ai/test', { body: {} });
  assert.equal(nonJson.status, 502);
  assert.match(nonJson.data.error, /JSON/);

  provider.setTransport(makeTransport({ throw: new Error('ECONNREFUSED') }));
  const down = await owner.json('POST', '/api/ai/test', { body: {} });
  assert.equal(down.status, 502);
  assert.match(down.data.error, /无法连接 AI 服务/);

  provider.setTransport(null);
});

/* ------------------------------ 2b. 连通性暴露缺失模型 ------------------------------ */

/**
 * POST /api/ai/test 的 missing_models（防「测试连接成功但识别报未配置模型」）：
 * 连通性只走 transcribe_model，抽取 / 问诊的模型没填不会让测试失败，只能靠该字段暴露。
 * 全程 provider.setTransport 打桩，**不发真实网络请求**。
 */
test('2b 连通性 missing_models：配置齐全为 []；只配识别模型时含抽取 / 问诊两项中文名且 ok/reply 不变', async () => {
  const t = makeTransport({ reply: 'OK' });
  provider.setTransport(t);

  // ① 三项齐全（test 1 已写入 transcribe / extract / consult）→ 空数组
  const full = await owner.json('POST', '/api/ai/test', { body: {} });
  assert.equal(full.status, 200, full.text);
  assert.equal(full.data.ok, true);
  assert.deepEqual(full.data.missing_models, [], '三项模型都配置时 missing_models 应为空');

  // ② 清空抽取 / 问诊（PUT 空串 = 删除该键），只留识别模型
  const cleared = await owner.json('PUT', '/api/ai/config', { body: { extract_model: '', consult_model: '' } });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.data.extract_model, '');
  assert.equal(cleared.data.consult_model, '');

  const partial = await owner.json('POST', '/api/ai/test', { body: {} });
  assert.equal(partial.status, 200, partial.text);
  assert.equal(partial.data.ok, true, '缺失其他模型不得改变 ok 语义');
  assert.equal(partial.data.reply, 'OK', '缺失其他模型不得改变 reply 语义');
  assert.deepEqual(partial.data.missing_models, [provider.MODEL_LABELS.extract_model, provider.MODEL_LABELS.consult_model],
    '只配识别模型时 missing_models 应含抽取 / 问诊两项中文名');
  assert.deepEqual(partial.data.missing_models, ['抽取模型', '问诊模型']);
  assert.ok(!partial.data.missing_models.includes(provider.MODEL_LABELS.transcribe_model),
    '已配置的识别模型不得出现在 missing_models');

  // ③ 测试连接仍只用 transcribe_model（逻辑未被改动）
  assert.ok(t.calls.length >= 2, '打桩 transport 应记录到调用');
  assert.deepEqual([...new Set(t.calls.map((c) => c.body.model))], ['ling-3.1-flash'], '测试连接只走识别模型');
  assert.ok(!partial.text.includes(DUMMY_KEY), '响应不得包含 Key 明文');

  // ④ 还原 test 1 的配置，避免影响后续用例
  const restore = await owner.json('PUT', '/api/ai/config', {
    body: { extract_model: 'GLM-5.3-Flash', consult_model: 'GLM-5.3-Flash' },
  });
  assert.equal(restore.status, 200, restore.text);
  assert.deepEqual([restore.data.extract_model, restore.data.consult_model], ['GLM-5.3-Flash', 'GLM-5.3-Flash']);
  const afterRestore = await owner.json('POST', '/api/ai/test', { body: {} });
  assert.deepEqual(afterRestore.data.missing_models, [], '还原后 missing_models 应回到空数组');

  provider.setTransport(null);
});

/* ------------------------------ 3. 创建任务 ------------------------------ */

test('3 创建任务：owner 成功；member 有写权限成功；viewer 403；无授权 404；文件不属于该成员 400/404；空 file_ids 400', async () => {
  const img = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '报告.png',
    content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  assert.equal(img.status, 201);

  const okJob = await newJob(owner, [img.data.id]);
  assert.equal(okJob.status, 201);
  assert.equal(okJob.data.status, 'queued');
  assert.equal(okJob.data.stage, 'upload');
  assert.equal(okJob.data.pages_total, 1);
  assert.equal(okJob.data.files.length, 1);
  assert.equal(okJob.data.files[0].needs_pages, true);
  assert.equal(okJob.data.files[0].original_name, '报告.png');

  const u = await createUser(owner, { username: 'aiwriter', role: 'member' });
  await grantMembers(owner, u.data.id, [{ member_id: member.id, scope: 'write' }]);
  const c = makeClient(env.baseUrl);
  await login(c, 'aiwriter', DEFAULT_PW);
  const mJob = await newJob(c, [img.data.id]);
  assert.equal(mJob.status, 201, '有写权限的 member 应能创建任务');

  const v = await createUser(owner, { username: 'aiviewer', role: 'viewer' });
  await grantMembers(owner, v.data.id, [{ member_id: member.id, scope: 'read' }]);
  const vc = makeClient(env.baseUrl);
  await login(vc, 'aiviewer', DEFAULT_PW);
  const vJob = await newJob(vc, [img.data.id]);
  assert.equal(vJob.status, 403, 'viewer 只读应 403');

  const n = await createUser(owner, { username: 'ainone', role: 'member' });
  const nc = makeClient(env.baseUrl);
  await login(nc, 'ainone', DEFAULT_PW);
  const nJob = await newJob(nc, [img.data.id]);
  assert.equal(nJob.status, 404, '不可见成员一律 404');

  const otherFile = await uploadFile(owner, {
    member_id: other.id, name: '别人的.png', content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const mismatch = await newJob(owner, [otherFile.data.id]);
  assert.ok(mismatch.status === 400 || mismatch.status === 404, `文件不属于该成员应 400/404，实际 ${mismatch.status}`);

  const empty = await newJob(owner, []);
  assert.equal(empty.status, 400);
  const missing = await owner.json('POST', '/api/ai/jobs', { body: { member_id: member.id } });
  assert.equal(missing.status, 400);
  const ghost = await newJob(owner, [img.data.id], 999999);
  assert.equal(ghost.status, 400, '成员不存在（owner 可见范围内）应 400');
  const ghostFile = await newJob(owner, [999999]);
  assert.equal(ghostFile.status, 404, '文件不存在应 404');
});

/* ------------------------------ 4. 文本型 PDF 快路径 ------------------------------ */

test('4 文本型 PDF 快路径：有效文本 ≥ 200 字 → needs_pages=false 且 transcript 含 source=pdftext', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '文本型.pdf',
    content: buildTextPdf(), contentType: 'application/pdf', page_count: 2,
  });
  assert.equal(up.status, 201);

  const job = await newJob(owner, [up.data.id]);
  assert.equal(job.status, 201);
  assert.equal(job.data.files[0].needs_pages, false);
  assert.equal(job.data.files[0].page_count, 2);

  const detail = await owner.json('GET', `/api/ai/jobs/${job.data.id}`);
  assert.equal(detail.status, 200);
  const entry = detail.data.transcript.find((t) => t.source === 'pdftext');
  assert.ok(entry, '应写入 pdftext 转录条目');
  assert.equal(entry.file_id, up.data.id);
  assert.equal(entry.page, 0);
  assert.ok(entry.text.includes('血常规'), '应提取到中文文本层');
  assert.ok(pdftext.hasEnoughText(entry.text), '提取文本应 ≥ 200 字');
  assert.equal(detail.data.status, 'done', '无需页图即视为转录完成');
  assert.equal(detail.data.pages_done, 0);
  assert.equal(detail.data.pages_total, 0);
});

/* ------------------------------ 5. 扫描件 ------------------------------ */

test('5 扫描件（无文本层）→ needs_pages=true，transcript 为空、任务排队等页图', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '扫描件.pdf',
    content: buildScannedPdf(), contentType: 'application/pdf', page_count: 2,
  });
  const job = await newJob(owner, [up.data.id]);
  assert.equal(job.status, 201);
  assert.equal(job.data.files[0].needs_pages, true);
  assert.equal(job.data.pages_total, 2);
  assert.equal(job.data.status, 'queued');

  const detail = await owner.json('GET', `/api/ai/jobs/${job.data.id}`);
  assert.equal(detail.data.transcript.length, 0);
  assert.equal(detail.data.pages_done, 0);
  assert.equal(pdftext.extractPdfText(buildScannedPdf()), '', '扫描件不应提取出文本');
});

/* ------------------------------ 6. 页图校验 ------------------------------ */

test('6 页图校验：magic bytes 非法 400；超 12MB 413/400；页码越界 400；file_id 不属于任务 404', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '待校验.pdf',
    content: buildScannedPdf(), contentType: 'application/pdf', page_count: 2,
  });
  const job = await newJob(owner, [up.data.id]);
  const jid = job.data.id;
  const url = `/api/ai/jobs/${jid}/pages`;

  const bad = await owner.json('POST', url, {
    body: { file_id: up.data.id, page: 1, image_b64: Buffer.from('not-an-image').toString('base64') },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /格式不支持/);

  const huge = 'A'.repeat(12 * 1024 * 1024 + 4);
  const over = await owner.json('POST', url, { body: { file_id: up.data.id, page: 1, image_b64: huge } });
  assert.ok(over.status === 413 || over.status === 400, `超 12MB 应 413/400，实际 ${over.status}`);

  const oob = await owner.json('POST', url, { body: { file_id: up.data.id, page: 3, image_b64: PNG_B64 } });
  assert.equal(oob.status, 400);
  const zero = await owner.json('POST', url, { body: { file_id: up.data.id, page: 0, image_b64: PNG_B64 } });
  assert.equal(zero.status, 400);

  const foreign = await uploadFile(owner, {
    member_id: member.id, name: '任务外.png', content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const notInJob = await owner.json('POST', url, { body: { file_id: foreign.data.id, page: 1, image_b64: PNG_B64 } });
  assert.equal(notInJob.status, 404);

  const imgJob = await newJob(owner, [foreign.data.id]);
  const imgPage2 = await owner.json('POST', `/api/ai/jobs/${imgJob.data.id}/pages`, {
    body: { file_id: foreign.data.id, page: 2, image_b64: PNG_B64 },
  });
  assert.equal(imgPage2.status, 400, '图片文件恒为 1 页');

  const detail = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(detail.data.status, 'queued', '校验失败不应改变任务状态');
  assert.equal(detail.data.transcript.length, 0);
});

/* ------------------------------ 7. 转录成功 ------------------------------ */

test('7 转录成功：transcript 追加、pages_done 递增、data/ 目录无新增图片文件', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '两页扫描件.pdf',
    content: buildScannedPdf(), contentType: 'application/pdf', page_count: 2,
  });
  const job = await newJob(owner, [up.data.id]);
  const jid = job.data.id;

  const before = listFiles(env.dir);
  provider.setTransport(makeTransport({ reply: '{"page":1,"text":"第一页转录内容"}' }));
  const r1 = await owner.json('POST', `/api/ai/jobs/${jid}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.ok, true);
  assert.equal(r1.data.page, 1);
  assert.equal(r1.data.chars, '第一页转录内容'.length);

  const d1 = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(d1.data.pages_done, 1);
  assert.equal(d1.data.pages_total, 2);
  assert.equal(d1.data.status, 'running');
  assert.equal(d1.data.stage, 'transcribe');
  assert.equal(d1.data.transcript.length, 1);
  assert.equal(d1.data.transcript[0].text, '第一页转录内容');
  assert.equal(d1.data.transcript[0].source, 'vision');
  assert.equal(d1.data.error, '');

  const after = listFiles(env.dir);
  assert.deepEqual(after, before, 'data/ 目录不得新增任何文件（页图不落盘）');
  const newImages = after.filter((f) => !before.includes(f) && /\.(png|jpe?g|webp|gif|bmp)$/i.test(f));
  assert.equal(newImages.length, 0, '不得新增任何图片文件');
  provider.setTransport(null);
});

/* ------------------------------ 8. 脱敏 ------------------------------ */

test('8 脱敏：实际发送内容不含真实姓名 / 手机号 / 证件号；回填后 transcript 含原值', async () => {
  const phone = '13800138000';
  const idNo = '11010119900307123X';
  const addr = '北京市朝阳区建国路88号';
  const no = '住院号：ZY20260315001';
  const name = `${member.name}-${other.name}-${phone}-${idNo}-${addr}-${no}.png`;

  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name,
    content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  assert.equal(up.status, 201);
  const job = await newJob(owner, [up.data.id]);

  const t = makeTransport({
    reply: JSON.stringify({
      page: 1,
      text: `患者 [NAME] 家属 [NAME2] 手机 [PHONE] 身份证 [ID] 地址 [ADDR] [NO]`,
    }),
  });
  provider.setTransport(t);
  const r = await owner.json('POST', `/api/ai/jobs/${job.data.id}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(r.status, 200);
  assert.equal(t.calls.length, 1);

  const sent = t.calls[0].raw;
  assert.ok(!sent.includes(member.name), '发送内容不得含真实姓名');
  assert.ok(!sent.includes(other.name), '发送内容不得含库内其它成员姓名');
  assert.ok(!sent.includes(phone), '发送内容不得含手机号');
  assert.ok(!sent.includes(idNo), '发送内容不得含证件号');
  assert.ok(!sent.includes(addr), '发送内容不得含地址');
  assert.ok(!sent.includes('ZY20260315001'), '发送内容不得含住院号');
  assert.ok(sent.includes('[NAME]') && sent.includes('[NAME2]'), '姓名应被替换为占位符');
  assert.ok(!sent.includes(DUMMY_KEY), '发送内容不得含 Key 明文');

  const detail = await owner.json('GET', `/api/ai/jobs/${job.data.id}`);
  const text = detail.data.transcript[0].text;
  assert.ok(text.includes(member.name), '回填后应含成员姓名');
  assert.ok(text.includes(other.name), '回填后应含其它成员姓名');
  assert.ok(text.includes(phone), '回填后应含手机号');
  assert.ok(text.includes(idNo), '回填后应含证件号');
  assert.ok(text.includes(addr), '回填后应含地址');
  assert.ok(text.includes('ZY20260315001'), '回填后应含住院号');
  assert.ok(!/\[(NAME|ID|PHONE|ADDR|NO)\d*\]/.test(text), '回填后不应残留占位符');
  provider.setTransport(null);
});

/* ------------------------------ 9. 失败与重试 ------------------------------ */

test('9 失败与重试：mock 抛错 → status=failed + error 非空 + 业务表无新增；retry 后可重新提交成功', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '会失败.png',
    content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const job = await newJob(owner, [up.data.id]);
  const jid = job.data.id;
  const before = businessCounts();

  provider.setTransport(makeTransport({ throw: new Error('上游炸了') }));
  const bad = await owner.json('POST', `/api/ai/jobs/${jid}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(bad.status, 502);

  const failed = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(failed.data.status, 'failed');
  assert.ok(failed.data.error && failed.data.error.length > 0, 'error 应写中文原因');
  assert.match(failed.data.error, /无法连接 AI 服务/);
  assert.equal(failed.data.transcript.length, 0);
  assert.deepEqual(businessCounts(), before, '失败不得写任何业务表');

  const retry = await owner.json('POST', `/api/ai/jobs/${jid}/retry`, { body: {} });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.status, 'queued');
  assert.equal(retry.data.error, '');

  provider.setTransport(makeTransport({ reply: '{"page":1,"text":"重试后成功"}' }));
  const ok = await owner.json('POST', `/api/ai/jobs/${jid}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(ok.status, 200);
  const done = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(done.data.status, 'done');
  assert.equal(done.data.transcript[0].text, '重试后成功');
  assert.deepEqual(businessCounts(), before, '转录链路不得写任何业务表');
  provider.setTransport(null);
});

/* ------------------------------ 10. 并发 ------------------------------ */

test('10 并发：同一 job 同时提交 5 页 → mock 记录并发峰值 ≤ 2', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '五页扫描件.pdf',
    content: buildScannedPdf(), contentType: 'application/pdf', page_count: 5,
  });
  const job = await newJob(owner, [up.data.id]);
  const jid = job.data.id;

  const t = makeTransport({ delayMs: 60, reply: (req, i) => JSON.stringify({ page: i, text: `第${i}页转录` }) });
  provider.setTransport(t);
  const results = await Promise.all([1, 2, 3, 4, 5].map((p) => owner.json('POST', `/api/ai/jobs/${jid}/pages`, {
    body: { file_id: up.data.id, page: p, image_b64: PNG_B64 },
  })));
  for (const r of results) assert.equal(r.status, 200, r.text);
  assert.equal(t.calls.length, 5);
  assert.ok(t.peak() <= 2, `并发峰值应 ≤ 2，实际 ${t.peak()}`);

  const detail = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(detail.data.pages_done, 5);
  assert.equal(detail.data.pages_total, 5);
  assert.equal(detail.data.transcript.length, 5);
  provider.setTransport(null);
});

/* ------------------------------ 11. 访问控制 ------------------------------ */

test('11 任务访问控制：他人 job 读 / 提交页图 / 重试一律 404；创建者与 owner 可读', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '私密.png',
    content: pngBytes(), contentType: 'image/png', page_count: 1,
  });
  const w1 = await createUser(owner, { username: 'aiowner1', role: 'member' });
  const w2 = await createUser(owner, { username: 'aiowner2', role: 'member' });
  await grantMembers(owner, w1.data.id, [{ member_id: member.id, scope: 'write' }]);
  await grantMembers(owner, w2.data.id, [{ member_id: member.id, scope: 'write' }]);
  const c1 = makeClient(env.baseUrl);
  const c2 = makeClient(env.baseUrl);
  await login(c1, 'aiowner1', DEFAULT_PW);
  await login(c2, 'aiowner2', DEFAULT_PW);

  const job = await newJob(c1, [up.data.id]);
  assert.equal(job.status, 201);
  const jid = job.data.id;

  const readOther = await c2.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(readOther.status, 404, '同成员的其他账号不可读他人任务');
  const submitOther = await c2.json('POST', `/api/ai/jobs/${jid}/pages`, {
    body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 },
  });
  assert.equal(submitOther.status, 404);
  const retryOther = await c2.json('POST', `/api/ai/jobs/${jid}/retry`, { body: {} });
  assert.equal(retryOther.status, 404);

  const mine = await c1.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(mine.status, 200, '创建者本人可读');
  const byOwner = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(byOwner.status, 200, 'owner 可读');

  const ghost = await owner.json('GET', '/api/ai/jobs/999999');
  assert.equal(ghost.status, 404);
});

/* ------------------------------ 12. 全部页完成 ------------------------------ */

test('12 全部页完成：status=done、pages_done===pages_total、stage 停在 transcribe；同页重复提交覆盖不重复计数', async () => {
  const up = await uploadFile(owner, {
    member_id: member.id, record_id: record.id, name: '收尾.pdf',
    content: buildScannedPdf(), contentType: 'application/pdf', page_count: 2,
  });
  const job = await newJob(owner, [up.data.id]);
  const jid = job.data.id;
  const url = `/api/ai/jobs/${jid}/pages`;

  provider.setTransport(makeTransport({ reply: '{"page":1,"text":"第一版"}' }));
  await owner.json('POST', url, { body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 } });
  provider.setTransport(makeTransport({ reply: '{"page":1,"text":"第二版"}' }));
  await owner.json('POST', url, { body: { file_id: up.data.id, page: 1, image_b64: PNG_B64 } });

  const mid = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(mid.data.transcript.length, 1, '同页重复提交应覆盖而非追加');
  assert.equal(mid.data.transcript[0].text, '第二版');
  assert.equal(mid.data.pages_done, 1, '同页重复提交不重复计数');
  assert.equal(mid.data.status, 'running');

  provider.setTransport(makeTransport({ reply: '{"page":2,"text":"第二页"}' }));
  const last = await owner.json('POST', url, { body: { file_id: up.data.id, page: 2, image_b64: PNG_B64 } });
  assert.equal(last.status, 200);

  const done = await owner.json('GET', `/api/ai/jobs/${jid}`);
  assert.equal(done.data.status, 'done');
  assert.equal(done.data.stage, 'transcribe');
  assert.equal(done.data.pages_done, done.data.pages_total);
  assert.equal(done.data.pages_done, 2);
  assert.equal(done.data.transcript.length, 2);
  assert.deepEqual(done.data.draft, {});
  provider.setTransport(null);
});

/* ------------------------------ 13. 纯函数 ------------------------------ */

test('13 provider.extractJson：容忍 ```json 围栏、前后缀、字符串内未转义换行', () => {
  assert.deepEqual(provider.extractJson('```json\n{"page":1,"text":"A"}\n```'), { page: 1, text: 'A' });
  assert.deepEqual(provider.extractJson('好的，结果如下：{"page":2,"text":"B"} 以上'), { page: 2, text: 'B' });
  assert.deepEqual(provider.extractJson('{"page":3,"text":"第一行\n第二行"}'), { page: 3, text: '第一行\n第二行' });
  assert.deepEqual(provider.extractJson('[{"page":1,"text":"C"}]'), [{ page: 1, text: 'C' }]);
  assert.throws(() => provider.extractJson('完全没有 JSON'), (e) => e.status === 502);
});

test('14 desensitize：各类敏感信息脱敏与回填往返；关闭开关时原样返回', () => {
  const s = desensitize.createSession({ names: ['张三', '李四', '王'] });
  const raw = '姓名 张三 / 李四，手机 13800138000，身份证 11010119900307123X，'
    + '地址 北京市朝阳区建国路88号，住院号：ZY20260315001，门诊号 2026031500123';
  const masked = desensitize.maskText(s, raw);
  assert.ok(!masked.includes('张三') && !masked.includes('李四'));
  assert.ok(!masked.includes('13800138000'));
  assert.ok(!masked.includes('11010119900307123X'));
  assert.ok(!masked.includes('建国路88号'));
  assert.ok(!masked.includes('ZY20260315001'));
  assert.ok(!masked.includes('2026031500123'));
  assert.ok(masked.includes('[NAME]') && masked.includes('[NAME2]'));
  assert.ok(masked.includes('[PHONE]') && masked.includes('[ID]') && masked.includes('[ADDR]') && masked.includes('[NO]'));
  assert.equal(desensitize.unmaskText(s, masked), raw, '回填应完全还原');

  const off = desensitize.createSession({ names: ['张三'], enabled: false });
  assert.equal(desensitize.maskText(off, raw), raw);
  assert.equal(desensitize.unmaskText(off, raw), raw);
  assert.equal(desensitize.maskText(null, raw), raw);
});

test('15 transcribe.decodeImage：按 magic bytes 判定 png / jpeg / webp，非法格式 400', () => {
  assert.equal(transcribe.sniffImage(pngBytes()), 'image/png');
  assert.equal(transcribe.sniffImage(jpegBytes()), 'image/jpeg');
  assert.equal(transcribe.sniffImage(webpBytes()), 'image/webp');
  assert.equal(transcribe.sniffImage(Buffer.from('GIF89a')), null);
  assert.equal(transcribe.decodeImage(PNG_B64).mime, 'image/png');
  assert.equal(transcribe.decodeImage(`data:image/png;base64,${PNG_B64}`).mime, 'image/png');
  assert.throws(() => transcribe.decodeImage(Buffer.from('hello').toString('base64')), (e) => e.status === 400);
  assert.throws(() => transcribe.decodeImage('!!!not-base64!!!'), (e) => e.status === 400);
  assert.throws(() => transcribe.decodeImage(123), (e) => e.status === 400);
  assert.throws(() => transcribe.decodeImage('A'.repeat(12 * 1024 * 1024 + 4)), (e) => e.status === 413);
});

test('16 provider：未配置 400；超时 / 500 / 空内容 → 502；打桩不影响默认实现', async () => {
  const empty = provider.readConfig(null);
  assert.equal(provider.isConfigured(empty), false);
  await assert.rejects(
    provider.chat({ db: null, messages: [{ role: 'user', content: 'x' }] }),
    (e) => e.status === 400 && /尚未配置 AI 服务/.test(e.message),
  );

  const t = makeTransport({ throw: Object.assign(new Error('aborted'), { name: 'AbortError' }) });
  await assert.rejects(
    provider.chat({ db: env.db, messages: [], transport: t }),
    (e) => e.status === 502 && /超时/.test(e.message),
  );
  const t500 = makeTransport({ status: 500, raw: JSON.stringify({ error: { message: 'boom' } }) });
  await assert.rejects(
    provider.chat({ db: env.db, messages: [], transport: t500 }),
    (e) => e.status === 502 && /AI 服务返回错误 500/.test(e.message),
  );
  const tEmpty = makeTransport({ reply: '   ' });
  await assert.rejects(
    provider.chat({ db: env.db, messages: [], transport: tEmpty }),
    (e) => e.status === 502 && /未返回有效内容/.test(e.message),
  );

  const p = provider.createProvider({ transport: makeTransport({ reply: 'hi' }) });
  assert.equal(await p.chat({ db: env.db, messages: [] }), 'hi');
  assert.equal(provider.getTransport() === provider.defaultTransport, true, '未注入时应使用默认 fetch transport');
});
