'use strict';
/**
 * 病历分类枚举「化验」单测：
 * POST / PUT 落库并复读、空分类回落默认「就诊记录」（pickEnum 既有行为）、
 * 非空非法分类被 pickEnum 拒绝（400 category取值非法）、config 与 AI 提示词枚举一致。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createEnv, makeClient, setupOwner, createMember, createRecord, DEFAULT_PW } = require('./_helper');

let env;
let owner;
let member;

before(async () => {
  env = await createEnv('fhv-categories-');
  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  member = (await createMember(owner, { name: '张三' })).data;
});

after(async () => { if (env) await env.close(); });

test('category①：POST /api/records {category:"化验"} → 201，复读确认落在「化验」（不回落成就诊记录）', async () => {
  const created = await createRecord(owner, member.id, { category: '化验', title: '生化全套（2026-12）' });
  assert.equal(created.status, 201);
  assert.equal(created.data.category, '化验');

  const reread = await owner.json('GET', `/api/records/${created.data.id}`);
  assert.equal(reread.status, 200);
  assert.equal(reread.data.record.category, '化验', '复读后 category 必须仍为「化验」');

  const filtered = await owner.json('GET', `/api/records?member_id=${member.id}&category=${encodeURIComponent('化验')}`);
  assert.equal(filtered.status, 200);
  assert.ok(filtered.data.some((r) => r.id === created.data.id), '按 category=化验 过滤应能命中该病历');
});

test('category②：PUT /api/records/:id {category:"化验"} → 200，复读确认已改为「化验」', async () => {
  const base = await createRecord(owner, member.id, { category: '就诊记录', title: '待改分类的病历' });
  assert.equal(base.status, 201);
  assert.equal(base.data.category, '就诊记录');

  const updated = await owner.json('PUT', `/api/records/${base.data.id}`, { body: { category: '化验' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.category, '化验');

  const reread = await owner.json('GET', `/api/records/${base.data.id}`);
  assert.equal(reread.status, 200);
  assert.equal(reread.data.record.category, '化验', '复读后 category 必须为「化验」');
  assert.equal(reread.data.record.title, '待改分类的病历', '仅改 category 不得改动其他字段');
});

test('category③：空分类回落默认「就诊记录」；非空非法分类被 pickEnum 拒绝（400 category取值非法）', async () => {
  // 缺省 / 空串 → pickEnum 走 def，回落「就诊记录」
  const noCat = await owner.json('POST', '/api/records', { body: { member_id: member.id, title: '未填分类的病历' } });
  assert.equal(noCat.status, 201);
  assert.equal(noCat.data.category, '就诊记录');
  const rereadNoCat = await owner.json('GET', `/api/records/${noCat.data.id}`);
  assert.equal(rereadNoCat.status, 200);
  assert.equal(rereadNoCat.data.record.category, '就诊记录');

  const emptyCat = await createRecord(owner, member.id, { category: '', title: '空分类的病历' });
  assert.equal(emptyCat.status, 201);
  assert.equal(emptyCat.data.category, '就诊记录');

  // 非空非法值：pickEnum 既有行为是抛 400（不是回落默认），且不得入库
  const bad = await createRecord(owner, member.id, { category: '不存在的类', title: '非法分类的病历' });
  assert.equal(bad.status, 400);
  assert.match(String(bad.data.error), /category/);

  const list = await owner.json('GET', `/api/records?member_id=${member.id}`);
  assert.equal(list.status, 200);
  assert.ok(!list.data.some((r) => r.title === '非法分类的病历'), '非法分类不得入库');
});

test('category④：config.CATEGORIES 与 prompts.EXTRACT_CATEGORIES 都含「化验」且集合相等', () => {
  // 注意：src/config 在 require 时读 DATA_DIR，必须在 createEnv 之后（本用例在 before 之后执行）再 require
  const config = require('../src/config');
  const prompts = require('../src/ai/prompts');

  assert.ok(config.CATEGORIES.includes('化验'), 'config.CATEGORIES 应含「化验」');
  assert.ok(prompts.EXTRACT_CATEGORIES.includes('化验'), 'prompts.EXTRACT_CATEGORIES 应含「化验」');

  assert.deepEqual([...config.CATEGORIES].sort(), [...prompts.EXTRACT_CATEGORIES].sort(), '两处枚举集合必须相等');
  assert.equal(new Set(config.CATEGORIES).size, config.CATEGORIES.length, 'CATEGORIES 不得有重复项');
  assert.equal(new Set(prompts.EXTRACT_CATEGORIES).size, prompts.EXTRACT_CATEGORIES.length, 'EXTRACT_CATEGORIES 不得有重复项');

  // 「化验」紧随「检查报告」之后、「诊断分析」之前（与原型 P08 分类 chip 语义一致）
  const i = config.CATEGORIES.indexOf('化验');
  assert.equal(config.CATEGORIES[i - 1], '检查报告');
  assert.equal(config.CATEGORIES[i + 1], '诊断分析');
  assert.equal(prompts.EXTRACT_CATEGORIES.indexOf('化验'), i, '两处「化验」下标应一致');
});
