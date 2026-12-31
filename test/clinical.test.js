'use strict';
/**
 * 业务数据单测（v2 §5.3）：指标 / 指标字典 / 费用 / 保单 / 检索 / FTS 同步。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord, uploadFile, DEFAULT_PW,
} = require('./_helper');

let env;
let owner;
let member;

before(async () => {
  env = await createEnv('fhv-clinical-');
  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  member = (await createMember(owner, { name: '张三' })).data;
});

after(async () => { if (env) await env.close(); });

const search = async (client, kw, extra = '') => (await client.json('GET', `/api/search?q=${encodeURIComponent(kw)}${extra}`)).data;

test('lab：CRUD + 单条确认 + 趋势只含 confirmed=1', async () => {
  const ind = (await owner.json('GET', '/api/indicators?q=尿酸')).data[0];
  assert.ok(ind, '内置字典应含尿酸');
  const rec = (await createRecord(owner, member.id, { title: '生化全套' })).data;
  const mk = (body) => owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_id: ind.id, indicator_raw: '尿酸', unit: 'umol/L', ...body },
  });

  const a = await mk({ value_num: 458, report_date: '2026-01-15', confirmed: 1 });
  const b = await mk({ value_num: 420, report_date: '2026-03-15', confirmed: 1 });
  const c = await mk({ value_num: 500, report_date: '2026-06-15', confirmed: 0 });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(c.status, 201);
  assert.equal(c.data.confirmed, 0);
  assert.equal(c.data.member_id, member.id, 'member_id 应由关联病历推导');

  const trend = await owner.json('GET', `/api/indicators/${ind.id}/trend?member_id=${member.id}`);
  assert.equal(trend.status, 200);
  assert.equal(trend.data.count, 2, '未确认指标不得进入趋势');
  assert.deepEqual(trend.data.points.map((p) => p.value_num), [458, 420]);

  const conf = await owner.json('POST', `/api/lab-results/${c.data.id}/confirm`);
  assert.equal(conf.status, 200);
  assert.equal(conf.data.confirmed, 1);
  const trend2 = await owner.json('GET', `/api/indicators/${ind.id}/trend?member_id=${member.id}`);
  assert.equal(trend2.data.count, 3, '确认后进入趋势');

  const trend3 = await owner.json('GET', `/api/indicators/${ind.id}/trend?member_id=${member.id}&from=2026-02-01&to=2026-12-31`);
  assert.equal(trend3.data.count, 2, 'from / to 过滤生效');

  const upd = await owner.json('PUT', `/api/lab-results/${a.data.id}`, { body: { value_num: 460 } });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.value_num, 460);

  const del = await owner.json('DELETE', `/api/lab-results/${b.data.id}`);
  assert.equal(del.status, 200);
  const gone = await owner.json('GET', `/api/lab-results/${b.data.id}`);
  assert.equal(gone.status, 404);

  const list = await owner.json('GET', `/api/lab-results?member_id=${member.id}`);
  assert.equal(list.status, 200);
  assert.ok(list.data.every((r) => r.member_id === member.id));
});

test('indicators：字典写操作仅 owner / admin；重名 400 友好错误；删除后关联指标进「待归一」', async () => {
  const u = await createUser(owner, { username: 'indmember', role: 'member' });
  assert.equal(u.status, 201);
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'indmember', DEFAULT_PW)).status, 200);
  const denied = await c.json('POST', '/api/indicators', { body: { name_std: '越权指标' } });
  assert.equal(denied.status, 403);

  const created = await owner.json('POST', '/api/indicators', {
    body: { name_std: '测试指标X', aliases: ['TX', '测试别名'], unit_default: 'mg/L', ref_template: '0-10', grp: '其他', chart_sort: 99 },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.aliases, '["TX","测试别名"]');

  const dup = await owner.json('POST', '/api/indicators', { body: { name_std: '测试指标X' } });
  assert.equal(dup.status, 400, 'E4：字典重名应返回友好 400');
  assert.match(dup.data.error, /指标名称已存在/);
  assert.ok(!/UNIQUE constraint failed|SQLITE_/i.test(String(dup.data.error)), '不得透出 SQLite 原始约束报错');

  const rec = (await createRecord(owner, member.id, { title: '字典删除用例' })).data;
  const lab = await owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_id: created.data.id, indicator_raw: '测试指标X', value_num: 5 },
  });
  assert.equal(lab.status, 201);

  const del = await owner.json('DELETE', `/api/indicators/${created.data.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.data.unlinked_lab_results, 1);

  const after2 = await owner.json('GET', `/api/lab-results/${lab.data.id}`);
  assert.equal(after2.data.indicator_id, null, '删除字典项后指标应回到待归一');
  const unmatched = await owner.json('GET', '/api/lab-results/unmatched');
  assert.equal(unmatched.status, 200);
  assert.ok(unmatched.data.some((r) => r.id === lab.data.id));
  const listUnmatched = await owner.json('GET', '/api/lab-results?unmatched=1');
  assert.ok(listUnmatched.data.some((r) => r.id === lab.data.id));
});

test('costs：服务端校验 total = insurance + self（容差 0.01）；summary 月度 / 年度与医保自付拆分', async () => {
  const bad = await owner.json('POST', '/api/costs', {
    body: { member_id: member.id, item: '检查费', amount_total: 300, amount_insurance: 100, amount_self: 100 },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /金额不一致/);

  const ok = await owner.json('POST', '/api/costs', {
    body: {
      member_id: member.id, item: '门诊检查费', category: '检查', pay_date: '2026-03-15', hospital: '协和医院',
      amount_total: 300, amount_insurance: 180, amount_self: 120,
    },
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.amount_total, 300);

  const tol = await owner.json('POST', '/api/costs', {
    body: { member_id: member.id, item: '药品费', category: '药品', pay_date: '2026-03-20', amount_total: 45.01, amount_insurance: 0, amount_self: 45 },
  });
  assert.equal(tol.status, 201, '容差 0.01 内应通过');

  const neg = await owner.json('POST', '/api/costs', {
    body: { member_id: member.id, item: '负数', amount_total: -1, amount_insurance: 0, amount_self: -1 },
  });
  assert.equal(neg.status, 400);

  const badCategory = await owner.json('POST', '/api/costs', {
    body: { member_id: member.id, item: 'x', category: '不存在的分类', amount_total: 0, amount_insurance: 0, amount_self: 0 },
  });
  assert.equal(badCategory.status, 400);

  const sum = await owner.json('GET', `/api/costs/summary?member_id=${member.id}&year=2026`);
  assert.equal(sum.status, 200);
  assert.equal(sum.data.total.count, 2);
  assert.equal(sum.data.total.amount_total, 345.01);
  assert.equal(sum.data.total.amount_insurance, 180);
  assert.equal(sum.data.total.amount_self, 165);
  assert.equal(sum.data.months.length, 1);
  assert.equal(sum.data.months[0].month, '2026-03');
  assert.equal(sum.data.months[0].count, 2);

  const badUpd = await owner.json('PUT', `/api/costs/${ok.data.id}`, { body: { amount_total: 999 } });
  assert.equal(badUpd.status, 400, 'PUT 同样必须校验金额关系');

  const del = await owner.json('DELETE', `/api/costs/${tol.data.id}`);
  assert.equal(del.status, 200);
  const gone = await owner.json('GET', `/api/costs/${tol.data.id}`);
  assert.equal(gone.status, 404);
});

test('policies：CRUD + attachment_id 关联原件；非法关联 400', async () => {
  const up = await uploadFile(owner, { member_id: member.id, name: '保单.pdf', doc_kind: '保单' });
  assert.equal(up.status, 201);

  const created = await owner.json('POST', '/api/policies', {
    body: {
      member_id: member.id, policy_no: 'PA-2026-0001', insurer: '平安健康', product_name: '尊享医疗险', type: '医疗险',
      effective_date: '2026-01-01', expiry_date: '2026-12-31', premium: 1200,
      coverage_summary: '一般医疗保额 200 万', attachment_id: up.data.id,
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.attachment_id, up.data.id);
  assert.equal(created.data.attachment_name, '保单.pdf');

  const badType = await owner.json('POST', '/api/policies', { body: { member_id: member.id, product_name: 'x', type: '不存在的险种' } });
  assert.equal(badType.status, 400);
  const badAttach = await owner.json('POST', '/api/policies', { body: { member_id: member.id, product_name: 'x', attachment_id: 999999 } });
  assert.equal(badAttach.status, 400);

  const upd = await owner.json('PUT', `/api/policies/${created.data.id}`, { body: { premium: 1500, notes: '2026年续保' } });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.premium, 1500);

  const list = await owner.json('GET', `/api/policies?member_id=${member.id}`);
  assert.equal(list.status, 200);
  assert.ok(list.data.some((p) => p.id === created.data.id));

  const del = await owner.json('DELETE', `/api/policies/${created.data.id}`);
  assert.equal(del.status, 200);
  const gone = await owner.json('GET', `/api/policies/${created.data.id}`);
  assert.equal(gone.status, 404);
});

test('FTS：五类对象增 / 改 / 删后检索结果正确；删除成员后其索引全部清理', async () => {
  const m = (await createMember(owner, { name: '检索成员' })).data;
  const rec = (await createRecord(owner, m.id, {
    title: '右肺上叶肺结节随访', findings: '右肺上叶肺结节（直径6mm），边界清', diagnosis: '肺结节',
  })).data;
  const lab = (await owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_raw: '低密度脂蛋白胆固醇', value_text: '3.4', unit: 'mmol/L', report_date: '2026-03-15' },
  })).data;
  const cost = (await owner.json('POST', '/api/costs', {
    body: {
      member_id: m.id, record_id: rec.id, item: '胸部CT检查费', hospital: '协和医院', pay_date: '2026-03-15',
      amount_total: 300, amount_insurance: 180, amount_self: 120, note: '医保报销后自付',
    },
  })).data;
  const pol = (await owner.json('POST', '/api/policies', {
    body: { member_id: m.id, product_name: '尊享医疗险', insurer: '平安健康', coverage_summary: '一般医疗保额 200 万' },
  })).data;
  const file = (await uploadFile(owner, { member_id: m.id, record_id: rec.id, name: '肺结节随访报告.pdf', doc_kind: '报告' })).data;

  // 增：五类对象均可检索
  let s = await search(owner, '肺结节');
  assert.ok(s.groups.record.items.some((i) => i.ref_id === rec.id), '病历应命中');
  assert.ok(s.groups.file.items.some((i) => i.ref_id === file.id), '附件应命中');
  s = await search(owner, '低密度脂蛋白');
  assert.ok(s.groups.indicator.items.some((i) => i.ref_id === lab.id), '指标应命中');
  s = await search(owner, '胸部CT');
  assert.ok(s.groups.cost.items.some((i) => i.ref_id === cost.id), '费用应命中');
  s = await search(owner, '保额');
  assert.ok(s.groups.policy.items.some((i) => i.ref_id === pol.id), '保单应命中');

  // 改：去掉关键词后不再命中
  const upd = await owner.json('PUT', `/api/records/${rec.id}`, { body: { title: '随访记录', findings: '未见异常', diagnosis: '随访' } });
  assert.equal(upd.status, 200);
  s = await search(owner, '肺结节');
  assert.ok(!s.groups.record.items.some((i) => i.ref_id === rec.id), '改后旧关键词不应再命中该病历');

  // 删：逐类删除后索引清理
  assert.equal((await owner.json('DELETE', `/api/lab-results/${lab.id}`)).status, 200);
  s = await search(owner, '低密度脂蛋白');
  assert.ok(!s.groups.indicator.items.some((i) => i.ref_id === lab.id));

  assert.equal((await owner.json('DELETE', `/api/costs/${cost.id}`)).status, 200);
  s = await search(owner, '胸部CT');
  assert.ok(!s.groups.cost.items.some((i) => i.ref_id === cost.id));

  assert.equal((await owner.json('DELETE', `/api/policies/${pol.id}`)).status, 200);
  s = await search(owner, '保额');
  assert.ok(!s.groups.policy.items.some((i) => i.ref_id === pol.id));

  assert.equal((await owner.json('DELETE', `/api/files/${file.id}?confirm=true`)).status, 200);
  s = await search(owner, '肺结节随访报告');
  assert.ok(!s.groups.file.items.some((i) => i.ref_id === file.id));

  // 删除成员 → 该成员全部索引清理
  const beforeCount = Number(env.db.prepare('SELECT COUNT(*) AS c FROM docs_fts WHERE member_id = ?').get(m.id).c);
  assert.ok(beforeCount >= 1, '删除前应存在索引');
  const delMember = await owner.json('DELETE', `/api/members/${m.id}`);
  assert.equal(delMember.status, 200);
  const afterCount = Number(env.db.prepare('SELECT COUNT(*) AS c FROM docs_fts WHERE member_id = ?').get(m.id).c);
  assert.equal(afterCount, 0, '删除成员后其 FTS 索引应全部清理');
});

test('search：按 kind 分组 + highlight 片段 + type / member_id 过滤；空 q 与非法 type 400', async () => {
  const m2 = (await createMember(owner, { name: '检索成员2' })).data;
  const rec = (await createRecord(owner, m2.id, { title: '郑建东体检报告', findings: '血尿酸 458 umol/L' })).data;

  const s = await search(owner, '尿酸');
  assert.ok(s.groups.record.items.some((i) => i.ref_id === rec.id));
  const item = s.groups.record.items.find((i) => i.ref_id === rec.id);
  assert.equal(item.member_name, '检索成员2');
  assert.equal(item.label, '病历');
  assert.ok(Array.isArray(item.highlight) && item.highlight.length > 0);
  assert.ok(item.highlight.some((seg) => seg.hit && seg.text.includes('尿酸')), '应含命中高亮片段');
  assert.equal(item.highlight.map((x) => x.text).join(''), item.snippet, '高亮片段应能无损拼回片段原文');
  assert.deepEqual(Object.keys(s.groups), ['record', 'indicator', 'cost', 'policy', 'file']);

  const byType = await search(owner, '尿酸', '&type=record');
  assert.equal(byType.groups.indicator.count, 0);
  assert.ok(byType.groups.record.count >= 1);

  const byMember = await search(owner, '尿酸', `&member_id=${m2.id}`);
  assert.ok(byMember.groups.record.items.every((i) => i.member_id === m2.id));

  const empty = await owner.json('GET', '/api/search?q=');
  assert.equal(empty.status, 400);
  const badType = await owner.json('GET', '/api/search?q=尿酸&type=nope');
  assert.equal(badType.status, 400);
});

/* ------------------------------------------------------------------ *
 * 任务 1 口径变更：趋势 = l.confirmed = 1 AND r.verified = 1
 * 构造数据说明（来源标注）：
 *   - verified=1 病历：人工建档默认值（src/routes/records.js:65 bit(b.verified, 1, 'verified')）
 *   - verified=0 病历：等价于 AI 入库形态——src/routes/ai.js:784-791 硬编码 verified=0，
 *     而 lab_results.confirmed 仍按模型输出写入 1（src/routes/ai.js:795-806）→ 即场景 B
 * 用例用独立成员 + 自建字典项，避免与文件上方「尿酸」趋势用例互相污染。
 * ------------------------------------------------------------------ */
test('趋势口径：仅「已核对病历 + 已确认指标」进趋势；列表 / unmatched 不过滤 verified 且带 record_verified', async () => {
  const m = (await createMember(owner, { name: '趋势口径成员' })).data;
  const ind = (await owner.json('POST', '/api/indicators', {
    body: { name_std: '趋势口径指标', aliases: ['TRENDX'], unit_default: 'mg/L', ref_template: '0-10', grp: '其他', chart_sort: 120 },
  })).data;
  assert.equal(ind.name_std, '趋势口径指标');

  const recV1 = (await createRecord(owner, m.id, { title: '已核对病历', verified: 1 })).data;
  const recV0 = (await createRecord(owner, m.id, { title: '待核对病历', verified: 0 })).data;
  assert.equal(recV1.verified, 1);
  assert.equal(recV0.verified, 0, '病历应可置为待核对（AI 入库即为此状态）');

  const mkLab = (rec, body) => owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_id: ind.id, indicator_raw: '趋势口径指标', unit: 'mg/L', ...body },
  });

  // A 已核对病历 + 已确认指标 → 唯一应出现在 trend 的组合
  const A = (await mkLab(recV1, { value_num: 11, report_date: '2026-01-10', confirmed: 1 })).data;
  // B 待核对病历 + 已确认指标 → 不得出现在 trend（本次口径修复的核心场景）
  const B = (await mkLab(recV0, { value_num: 22, report_date: '2026-02-10', confirmed: 1 })).data;
  // C 已核对病历 + 未确认指标 → 不得出现在 trend
  const C = (await mkLab(recV1, { value_num: 33, report_date: '2026-03-10', confirmed: 0 })).data;
  // D 待核对病历 + 未确认指标 → 不得出现在 trend
  const D = (await mkLab(recV0, { value_num: 44, report_date: '2026-04-10', confirmed: 0 })).data;
  assert.equal(B.confirmed, 1, 'B 的指标本身已确认，仅因所属病历待核对被趋势排除');
  assert.equal(D.confirmed, 0);

  /* ---- 4 场景矩阵：trend 只含 A ---- */
  const trend = await owner.json('GET', `/api/indicators/${ind.id}/trend?member_id=${m.id}`);
  assert.equal(trend.status, 200);
  const ids = trend.data.points.map((p) => p.id);
  assert.equal(trend.data.count, 1, 'A/B/C/D 四选 1：趋势只保留已核对病历下的已确认指标');
  assert.deepEqual(ids, [A.id], 'A 应出现在 trend');
  assert.ok(!ids.includes(B.id), 'B（verified=0 + confirmed=1）不得出现在 trend');
  assert.ok(!ids.includes(C.id), 'C（verified=1 + confirmed=0）不得出现在 trend');
  assert.ok(!ids.includes(D.id), 'D（verified=0 + confirmed=0）不得出现在 trend');
  assert.equal(trend.data.points[0].record_verified, 1, 'trend point 应带 record_verified');

  /* ---- 列表口径：绝不过滤 verified，B / D 必须仍可见 ---- */
  const list = await owner.json('GET', `/api/lab-results?member_id=${m.id}&indicator_id=${ind.id}`);
  assert.equal(list.status, 200);
  const byId = new Map(list.data.map((r) => [r.id, r]));
  const expectRV = [[A, 1], [B, 0], [C, 1], [D, 0]];
  for (const [row, rv] of expectRV) {
    assert.ok(byId.has(row.id), `待核对病历的指标必须留在列表里（否则用户无法核对），缺 id=${row.id}`);
    assert.ok('record_verified' in byId.get(row.id), 'LAB_SELECT 行必须含 record_verified 字段');
    assert.equal(byId.get(row.id).record_verified, rv, 'record_verified 应等于所属病历 records.verified');
  }
  assert.equal(list.data.length, 4, '列表不得因 records.verified 漏掉任何一行');

  /* ---- unmatched 口径：待核对病历下的待归一指标也必须可见 ---- */
  const unmatchedLab = (await owner.json('POST', '/api/lab-results', {
    body: { record_id: recV0.id, indicator_raw: '待归一且待核对指标', value_num: 55, confirmed: 1 },
  })).data;
  const unmatched = await owner.json('GET', '/api/lab-results/unmatched');
  assert.equal(unmatched.status, 200);
  const hit = unmatched.data.find((r) => r.id === unmatchedLab.id);
  assert.ok(hit, '/api/lab-results/unmatched 必须仍返回待核对病历的指标');
  assert.equal(hit.record_verified, 0);

  /* ---- 单条详情（labRow 走同一 LAB_SELECT）也应带 record_verified ---- */
  const detail = await owner.json('GET', `/api/lab-results/${B.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.record_verified, 0);

  /* ---- 核对病历后（POST /api/records/:id/verify → verified=1）B 才进入趋势 ---- */
  const verify = await owner.json('POST', `/api/records/${recV0.id}/verify`, { body: { lab_result_ids: [B.id] } });
  assert.equal(verify.status, 200);
  assert.equal(verify.data.record.verified, 1);
  const trend2 = await owner.json('GET', `/api/indicators/${ind.id}/trend?member_id=${m.id}`);
  assert.deepEqual(trend2.data.points.map((p) => p.id), [A.id, B.id], '病历核对完成后趋势应补齐');
  assert.ok(trend2.data.points.every((p) => p.record_verified === 1));
  assert.ok(!trend2.data.points.map((p) => p.id).includes(D.id), 'D 仍未确认，核对病历后依旧不入趋势');
});

/* ------------------------------------------------------------------ *
 * 任务 1（统一口径·检索类）：/api/search 不过滤任何行，但 indicator / record
 * 命中必须随行携带核对状态，消除「搜得到但趋势无」的观感不一致。
 * 构造数据说明（来源标注）：
 *   - verified=1 病历：人工建档默认值（src/routes/records.js bit(b.verified, 1, 'verified')）
 *   - verified=0 病历：等价 AI 入库形态（src/routes/ai.js 建病历硬编码 verified=0，
 *     而 lab_results.confirmed 按模型输出写 1）→ 即「搜得到但趋势无」的场景 B
 *   - 独立成员 + 独立关键词「检索口径」+ 独立字典项，避免污染其它用例
 * ------------------------------------------------------------------ */
test('搜索口径（检索类不过滤）：indicator 命中带 record_verified+confirmed，record 命中带 record_verified，待核对病历的指标仍可搜到', async () => {
  const m = (await createMember(owner, { name: '搜索口径成员' })).data;
  const ind = (await owner.json('POST', '/api/indicators', {
    body: { name_std: '检索口径指标', aliases: ['SEARCHCAL'], unit_default: 'mg/L', ref_template: '0-10', grp: '其他', chart_sort: 121 },
  })).data;
  assert.equal(ind.name_std, '检索口径指标');

  const recV1 = (await createRecord(owner, m.id, { title: '检索口径·已核对', verified: 1 })).data;
  const recV0 = (await createRecord(owner, m.id, { title: '检索口径·待核对', verified: 0 })).data;
  assert.equal(recV1.verified, 1);
  assert.equal(recV0.verified, 0);

  const mkLab = (rec, body) => owner.json('POST', '/api/lab-results', {
    body: { record_id: rec.id, indicator_id: ind.id, indicator_raw: '检索口径指标', unit: 'mg/L', ...body },
  });
  const A = (await mkLab(recV1, { value_num: 11, report_date: '2026-01-10', confirmed: 1 })).data; // 已核对+已确认
  const B = (await mkLab(recV0, { value_num: 22, report_date: '2026-02-10', confirmed: 1 })).data; // 待核对+已确认
  const C = (await mkLab(recV1, { value_num: 33, report_date: '2026-03-10', confirmed: 0 })).data; // 已核对+未确认
  const D = (await mkLab(recV0, { value_num: 44, report_date: '2026-04-10', confirmed: 0 })).data; // 待核对+未确认

  /* ---- indicator 命中：4 行一条都不能少（检索类不过滤） ---- */
  const s = await search(owner, '检索口径指标', `&member_id=${m.id}&type=indicator`);
  const byId = new Map(s.groups.indicator.items.map((i) => [i.ref_id, i]));
  assert.equal(s.groups.indicator.count, 4, '搜索不得因 records.verified / lab_results.confirmed 漏掉任何指标行');
  assert.deepEqual([A, B, C, D].filter((r) => !byId.has(r.id)).map((r) => r.id), [], '待核对病历的指标必须仍可搜到');
  for (const [row, rv, cf] of [[A, 1, 1], [B, 0, 1], [C, 1, 0], [D, 0, 0]]) {
    const it = byId.get(row.id);
    assert.ok('record_verified' in it, `indicator 命中必须含 record_verified（id=${row.id}）`);
    assert.ok('confirmed' in it, 'indicator 命中必须含 confirmed');
    assert.equal(it.record_verified, rv, 'record_verified 应等于所属病历 records.verified');
    assert.equal(it.confirmed, cf, 'confirmed 应等于 lab_results.confirmed');
    assert.equal(it.record_id, row.record_id, 'record_id 照常返回');
  }
  assert.ok(s.groups.indicator.items.every((i) => i.record_verified === 0 || i.record_verified === 1),
    'record_verified 必须是 0/1（不得为 null/undefined/布尔）');

  /* ---- 「搜得到但趋势无」的一致性：B 被趋势排除，但搜索里能看出它是待核对 ---- */
  const trend = await owner.json('GET', `/api/indicators/${ind.id}/trend?member_id=${m.id}`);
  assert.deepEqual(trend.data.points.map((p) => p.id), [A.id], '趋势仍只保留已核对+已确认');
  assert.ok(byId.has(B.id) && byId.get(B.id).record_verified === 0,
    'B 不入趋势的原因（所属病历待核对）必须在搜索命中里可见');

  /* ---- record 命中：带自身 verified，且不过滤 ---- */
  const sRec = await search(owner, '检索口径', `&member_id=${m.id}&type=record`);
  const recById = new Map(sRec.groups.record.items.map((i) => [i.ref_id, i]));
  assert.equal(sRec.groups.record.count, 2, '待核对病历本身也必须可搜到');
  assert.equal(recById.get(recV1.id).record_verified, 1);
  assert.equal(recById.get(recV0.id).record_verified, 0);

  /* ---- 不过滤的兜底：不带 member_id / type 的全量搜索同样返回 4 指标 + 2 病历 ---- */
  const sAll = await search(owner, '检索口径', `&member_id=${m.id}`);
  assert.equal(sAll.groups.indicator.count, 4);
  assert.equal(sAll.groups.record.count, 2);
  assert.equal(sAll.groups.indicator.items.every((i) => i.record_verified === 0 || i.record_verified === 1), true);

  /* ---- 核对完成后状态翻转（前端据此标注）；verify 只确认入参列出的指标行 ---- */
  const verify = await owner.json('POST', `/api/records/${recV0.id}/verify`, { body: { lab_result_ids: [B.id] } });
  assert.equal(verify.status, 200);
  const s2 = await search(owner, '检索口径指标', `&member_id=${m.id}&type=indicator`);
  const byId2 = new Map(s2.groups.indicator.items.map((i) => [i.ref_id, i]));
  assert.equal(byId2.size, 4, '核对后行数不变（只是状态变化）');
  assert.equal(byId2.get(B.id).record_verified, 1, '病历核对后 record_verified 应转为 1');
  assert.equal(byId2.get(D.id).record_verified, 1, '同病历的其它指标行 record_verified 一并转 1');
  assert.equal(byId2.get(D.id).confirmed, 0, '未被 verify 列入的指标行 confirmed 仍为 0（两个状态互相独立）');
});
