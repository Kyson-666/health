'use strict';
/**
 * 概览与提醒单测（v2 §5.3）：
 * - GET /api/overview：提醒条、四数字卡（本月费用 / 待核对 / 年度支出 / 成员数）、最近上传报告、近 30 天费用趋势
 * - GET /api/reminders：复诊逾期（红）/ 30 天内（橙）+ 保单 30 天内到期
 * - 全部按 ACL 可见范围过滤
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { today, addDays } = require('../src/util/dates');
const {
  createEnv, makeClient, setupOwner, login, createUser, createMember, createRecord, uploadFile,
  grantMembers, DEFAULT_PW,
} = require('./_helper');

let env;
let owner;
let member;

before(async () => {
  env = await createEnv('fhv-dash-');
  owner = makeClient(env.baseUrl);
  await setupOwner(owner, 'owner', DEFAULT_PW);
  member = (await createMember(owner, { name: '张三' })).data;
});

after(async () => { if (env) await env.close(); });

test('reminders：复诊逾期红 / 30 天内橙；保单 30 天内到期；远期不提醒', async () => {
  const t = today();
  const overdue = (await createRecord(owner, member.id, { title: '逾期复诊', next_visit_date: addDays(t, -3) })).data;
  const soon = (await createRecord(owner, member.id, { title: '近期复诊', next_visit_date: addDays(t, 10) })).data;
  const far = (await createRecord(owner, member.id, { title: '远期复诊', next_visit_date: addDays(t, 90) })).data;

  const pol = (await owner.json('POST', '/api/policies', {
    body: { member_id: member.id, product_name: '即将到期保单', expiry_date: addDays(t, 20) },
  })).data;
  const polFar = (await owner.json('POST', '/api/policies', {
    body: { member_id: member.id, product_name: '远期保单', expiry_date: addDays(t, 200) },
  })).data;

  const rem = await owner.json('GET', '/api/reminders');
  assert.equal(rem.status, 200);
  assert.equal(rem.data.today, t);
  assert.equal(rem.data.horizon_days, 30);

  const recItems = rem.data.items.filter((i) => i.kind === 'record');
  const o = recItems.find((i) => i.id === overdue.id);
  const s = recItems.find((i) => i.id === soon.id);
  assert.ok(o && o.level === 'red', '逾期复诊应为红');
  assert.equal(o.days_left, -3);
  assert.ok(s && s.level === 'orange', '30 天内复诊应为橙');
  assert.equal(s.days_left, 10);
  assert.ok(!recItems.some((i) => i.id === far.id), '远期复诊不进提醒');

  const polItems = rem.data.items.filter((i) => i.kind === 'policy');
  assert.ok(polItems.some((i) => i.id === pol.id), '30 天内到期保单应提醒');
  assert.ok(!polItems.some((i) => i.id === polFar.id), '远期保单不提醒');

  assert.equal(rem.data.counts.record_overdue, 1);
  assert.equal(rem.data.counts.record_soon, 1);
  assert.equal(rem.data.counts.policy_expiring, 1);
  assert.equal(rem.data.counts.total, 3);
});

test('overview：四数字卡 + 提醒条 + 最近上传报告 + 近 30 天费用趋势', async () => {
  const t = today();
  const cost = await owner.json('POST', '/api/costs', {
    body: { member_id: member.id, item: '今日费用', pay_date: t, amount_total: 100, amount_insurance: 60, amount_self: 40 },
  });
  assert.equal(cost.status, 201);
  await uploadFile(owner, { member_id: member.id, name: '概览附件.pdf', content: Buffer.from('overview') });

  const ov = await owner.json('GET', '/api/overview');
  assert.equal(ov.status, 200);
  assert.equal(ov.data.today, t);
  assert.equal(ov.data.cards.member_count, 1);
  assert.ok(ov.data.cards.month_cost >= 100, '本月费用应含今日费用');
  assert.ok(ov.data.cards.year_cost >= 100, '年度支出应含今日费用');
  assert.equal(ov.data.cards.pending_verify, 0);

  assert.equal(ov.data.cost_trend_30d.length, 30);
  const last = ov.data.cost_trend_30d[29];
  assert.equal(last.date, t);
  assert.equal(last.amount_total, 100);
  assert.equal(last.amount_insurance, 60);
  assert.equal(last.amount_self, 40);
  assert.equal(ov.data.cost_trend_30d[0].date, addDays(t, -29));

  assert.ok(Array.isArray(ov.data.recent_uploads));
  assert.ok(ov.data.recent_uploads.some((f) => f.original_name === '概览附件.pdf'));
  assert.ok(ov.data.recent_uploads.every((f) => 'missing' in f));

  assert.equal(ov.data.reminders.total, 3);
  assert.ok(ov.data.reminders.items.length <= 5, '提醒条只返回前 5 条');

  // 待核对（AI 草稿 verified=0）
  const draft = await owner.json('POST', '/api/records', { body: { member_id: member.id, title: 'AI 草稿', verified: 0 } });
  assert.equal(draft.status, 201);
  const ov2 = await owner.json('GET', '/api/overview');
  assert.equal(ov2.data.cards.pending_verify, 1);
});

test('overview / reminders：按 ACL 过滤（member 只看到被授权成员的数据）', async () => {
  const other = (await createMember(owner, { name: '李四' })).data;
  const t = today();
  await createRecord(owner, other.id, { title: '别人的复诊', next_visit_date: addDays(t, 5) });
  await owner.json('POST', '/api/costs', {
    body: { member_id: other.id, item: '别人的费用', pay_date: t, amount_total: 999, amount_insurance: 0, amount_self: 999 },
  });

  const u = await createUser(owner, { username: 'dashMember', role: 'member' });
  assert.equal(u.status, 201);
  await grantMembers(owner, u.data.id, [{ member_id: member.id, scope: 'read' }]);
  const c = makeClient(env.baseUrl);
  assert.equal((await login(c, 'dashMember', DEFAULT_PW)).status, 200);

  const ov = await c.json('GET', '/api/overview');
  assert.equal(ov.status, 200);
  assert.equal(ov.data.cards.member_count, 1, '只应看到被授权成员');
  assert.ok(ov.data.cards.month_cost < 999, '不得计入未授权成员费用');
  assert.ok(ov.data.recent_uploads.every((f) => f.member_id === member.id));

  const rem = await c.json('GET', '/api/reminders');
  assert.equal(rem.status, 200);
  assert.ok(rem.data.items.every((i) => i.member_id === member.id), '提醒不得包含未授权成员');
});
