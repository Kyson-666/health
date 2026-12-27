'use strict';
/**
 * FTS 测试：bigram 边界、11 组关键词矩阵（与 M0 实测一致）、单字 LIKE 兜底、
 * 增量索引与全量重建一致性、高亮（不依赖 FTS snippet）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { openDb } = require('../src/db');
const { runMigrations } = require('../src/migrations');
const fts = require('../src/fts');

function tmpDb(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  const db = openDb(path.join(dir, 'archive.db'));
  t.after(() => { try { db.close(); } catch { /* 忽略 */ } });
  runMigrations(db);
  return db;
}

/** 业务行写入（5 类对象），返回各表 id 映射 */
function seedBusiness(db) {
  db.prepare("INSERT INTO members(id,name,gender,birth_date,relationship) VALUES(1,'张三','男','1974-05-01','本人')").run();
  db.prepare("INSERT INTO members(id,name,gender,birth_date,relationship) VALUES(2,'李四','女','1978-09-09','配偶')").run();

  const rec = db.prepare(`INSERT INTO records(id,member_id,category,title,visit_date,hospital,doctor,chief_complaint,findings,diagnosis,treatment,notes,next_visit_date,department,exam_item,source,verified)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  rec.run(1, 1, '体检报告', '胸部CT检查', '2026-03-15', '协和医院', '王医生', '咳嗽',
    '患者郑建东，男，52岁。右肺上叶肺结节（直径6mm），边界清。',
    '右肺上叶肺结节，BI-RADS 3类', '随访', '低密度脂蛋白偏高，建议复查', '2026-06-15',
    '放射科', '胸部CT', 'manual', 1);
  rec.run(2, 1, '检查报告', '生化全套', '2026-03-15', '协和医院', '', '',
    '血尿酸 458 umol/L，血糖 6.5 mmol/L。', '高尿酸血症', '', '', '', '检验科', '生化', 'manual', 1);
  rec.run(3, 2, '就诊记录', '门诊随访', '2026-02-02', '社区医院', '李医生', '',
    '血压 128/80，无特殊。', '', '', '2026年复查', '', '', '', 'manual', 1);

  const lab = db.prepare(`INSERT INTO lab_results(id,record_id,member_id,indicator_raw,value_text,unit,report_date,confirmed)
    VALUES(?,?,?,?,?,?,?,?)`);
  lab.run(1, 2, 1, '尿酸', '458', 'umol/L', '2026-03-15', 1);
  lab.run(2, 2, 1, '低密度脂蛋白胆固醇', '3.4', 'mmol/L', '2026-03-15', 1);
  lab.run(3, 3, 2, '血糖', '5.1', 'mmol/L', '2026-02-02', 1);

  const cost = db.prepare(`INSERT INTO costs(id,member_id,record_id,pay_date,hospital,item,category,amount_total,amount_insurance,amount_self,note)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  cost.run(1, 1, 2, '2026-03-15', '协和医院', '门诊检查费', '检查', 300, 180, 120, '医保报销后自付 120 元');
  cost.run(2, 2, 3, '2026-02-02', '社区医院', '药品费', '药品', 45, 0, 45, '自付 45 元');

  const pol = db.prepare(`INSERT INTO insurance_policies(id,member_id,policy_no,insurer,product_name,type,coverage_summary,notes)
    VALUES(?,?,?,?,?,?,?,?)`);
  pol.run(1, 1, 'PA-2026-0001', '平安健康', '尊享医疗险', '医疗险', '一般医疗保额 200 万，重疾保额 400 万', '2026年续保');
  pol.run(2, 2, 'PICC-0002', '人保', '惠民保', '惠民保', '保额 100 万', '');

  const file = db.prepare(`INSERT INTO files(id,member_id,record_id,stored_name,original_name,mime_type,size,description)
    VALUES(?,?,?,?,?,?,?,?)`);
  file.run(1, 1, 1, 'a.pdf', '2026-体检报告.pdf', 'application/pdf', 2048, '胸部CT报告原件');
  file.run(2, 2, null, 'b.jpg', '发票.jpg', 'image/jpeg', 512, '门诊发票');
}

const ids = (rows) => rows.map((r) => `${r.kind}:${r.ref_id}`).sort();

/* ------------------------- bigram 边界 ------------------------- */

test('indexText：CJK 重叠 bigram / 单字保留 / ASCII 整词小写 / 空白分隔', () => {
  // 重叠 bigram：n 个字 → n-1 个 bigram（docs 示例「低密 度脂 脂蛋 蛋白」漏了 密度/度脂，索引与查询必须同算法）
  assert.equal(fts.indexText('低密度脂蛋白'), '低密 密度 度脂 脂蛋 蛋白');
  assert.equal(fts.indexText('肺'), '肺', '单字段落保留单字');
  assert.equal(fts.indexText('尿酸'), '尿酸');
  assert.equal(fts.indexText('肺，结节'), '肺 结节', '标点分隔');
  assert.equal(fts.indexText('右肺上叶肺结节'), '右肺 肺上 上叶 叶肺 肺结 结节');
  assert.equal(fts.indexText('４５８'), '458', '全角数字归一为半角');
  assert.equal(fts.indexText('尿酸UA458'), '尿酸 ua458', '混合中英文，ASCII 整词小写');
  assert.equal(fts.indexText('BI-RADS'), 'bi-rads');
  assert.equal(fts.indexText('  多  空格  '), '多 空格');
  assert.equal(fts.indexText(''), '');
  assert.equal(fts.indexText(null), '');
  assert.equal(fts.indexText(undefined), '');
});

test('indexText：emoji / 控制字符 / 代理对不报错', () => {
  assert.doesNotThrow(() => fts.indexText('a😀b'));
  assert.doesNotThrow(() => fts.indexText('肺\u0000结节\u0007'));
  assert.doesNotThrow(() => fts.indexText('\uD83D\uDE00'));
  assert.equal(fts.indexText('a😀b'), 'a b');
  assert.equal(fts.indexText('肺\u0000结节\u0007'), '肺 结节');
});

test('queryExpr：CJK 转 bigram phrase、ASCII 转 phrase、多段 AND、单字 CJK 交由 LIKE', () => {
  assert.equal(fts.queryExpr('脂蛋白'), '"脂蛋 蛋白"');
  assert.equal(fts.queryExpr('低密度脂蛋白'), '"低密 密度 度脂 脂蛋 蛋白"');
  assert.equal(fts.queryExpr('BI-RADS'), '"bi-rads"');
  assert.equal(fts.queryExpr('2026'), '"2026"');
  assert.equal(fts.queryExpr('尿酸 458'), '"尿酸" AND "458"');
  assert.equal(fts.queryExpr('尿酸458'), '"尿酸" AND "458"');
  assert.equal(fts.queryExpr('肺'), '', '单字 CJK 无法用 bigram 覆盖');
  assert.equal(fts.queryExpr('   '), '');
  assert.equal(fts.queryExpr(''), '');
  assert.doesNotThrow(() => fts.queryExpr('😀\u0001'));
  assert.equal(fts.queryExpr('😀\u0001'), '');
});

/* ------------------------- 关键词矩阵 ------------------------- */

test('FTS 关键词矩阵：11 组关键词全部命中预期文档', (t) => {
  const db = tmpDb(t, 'fhv-fts-matrix-');
  seedBusiness(db);
  fts.rebuildAll(db);

  const cases = [
    ['尿酸', ['indicator:1', 'record:2']],
    ['肺结节', ['record:1']],
    ['脂蛋白', ['indicator:2', 'record:1']],
    ['低密度脂蛋白', ['indicator:2', 'record:1']],
    ['郑建东', ['record:1']],
    ['BI-RADS', ['record:1']],
    ['保额', ['policy:1', 'policy:2']],
    ['自付', ['cost:1', 'cost:2']],
    ['2026', ['file:1', 'policy:1', 'record:3']],
    ['体检报告', ['file:1', 'record:1']],
    ['尿酸 458', ['indicator:1', 'record:2']],
  ];
  for (const [q, expected] of cases) {
    const rows = fts.search(db, q);
    assert.deepEqual(ids(rows), expected.slice().sort(), `关键词「${q}」命中不符`);
    for (const r of rows) {
      assert.ok(typeof r.orig === 'string' && r.orig.length > 0, 'orig 应为原文');
      assert.equal(typeof r.score, 'number');
    }
  }
});

test('FTS：按 bm25 升序返回，且结果含 kind/ref_id/member_id/orig/score', (t) => {
  const db = tmpDb(t, 'fhv-fts-order-');
  seedBusiness(db);
  fts.rebuildAll(db);
  const rows = fts.search(db, '2026');
  assert.ok(rows.length >= 2);
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i].score >= rows[i - 1].score, 'score 应按 bm25 升序');
  }
  for (const r of rows) {
    assert.ok(['record', 'indicator', 'cost', 'policy', 'file'].includes(r.kind));
    assert.ok(Number.isInteger(r.ref_id));
    assert.ok(r.member_id === 1 || r.member_id === 2);
  }
});

test('FTS：单字 CJK 走 orig LIKE 兜底并限条数', (t) => {
  const db = tmpDb(t, 'fhv-fts-single-');
  seedBusiness(db);
  fts.rebuildAll(db);

  const rows = fts.search(db, '肺');
  assert.deepEqual(ids(rows), ['record:1'], '单字「肺」应由 LIKE 兜底命中含肺结节的病历');
  assert.equal(fts.queryExpr('肺'), '', '单字不产生 FTS 表达式');

  const limited = fts.search(db, '肺', { limit: 1 });
  assert.equal(limited.length, 1);

  // 混合查询：FTS 段 + 单字 LIKE 条件同时生效（AND）
  const mixed = fts.search(db, '肺 协和');
  assert.deepEqual(ids(mixed), ['record:1']);
});

test('FTS：不存在的词返回空；纯标点/空查询返回空且不报错', (t) => {
  const db = tmpDb(t, 'fhv-fts-empty-');
  seedBusiness(db);
  fts.rebuildAll(db);

  assert.deepEqual(fts.search(db, '糖尿病'), []);
  assert.deepEqual(fts.search(db, '阿司匹林'), []);
  assert.deepEqual(fts.search(db, ''), []);
  assert.deepEqual(fts.search(db, '   '), []);
  assert.deepEqual(fts.search(db, '，。！'), []);
  assert.doesNotThrow(() => fts.search(db, '😀'));
});

test('FTS：kinds / memberIds / limit 过滤生效', (t) => {
  const db = tmpDb(t, 'fhv-fts-filter-');
  seedBusiness(db);
  fts.rebuildAll(db);

  assert.deepEqual(ids(fts.search(db, '尿酸', { kinds: ['indicator'] })), ['indicator:1']);
  assert.deepEqual(ids(fts.search(db, '尿酸', { kinds: ['record'] })), ['record:2']);
  assert.deepEqual(ids(fts.search(db, '自付', { memberIds: [2] })), ['cost:2']);
  assert.deepEqual(ids(fts.search(db, '自付', { memberIds: [1] })), ['cost:1']);
  assert.deepEqual(ids(fts.search(db, '自付', { memberIds: [1, 2] })), ['cost:1', 'cost:2']);
  assert.equal(fts.search(db, '自付', { limit: 1 }).length, 1);
  assert.deepEqual(fts.search(db, '尿酸', { kinds: ['cost'] }), []);
});

/* ------------------------- 索引写入 / 删除 ------------------------- */

test('indexDoc 先删后插（kind+ref_id 唯一）、removeDoc 生效', (t) => {
  const db = tmpDb(t, 'fhv-fts-doc-');
  const doc = { kind: 'record', ref_id: 7, member_id: 1, title: '尿酸复查', body: '血尿酸 458 umol/L' };
  fts.indexDoc(db, doc);
  fts.indexDoc(db, doc); // 重复写入不应产生重复行
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM docs_fts').get().c, 1);
  assert.deepEqual(ids(fts.search(db, '尿酸')), ['record:7']);

  fts.indexDoc(db, { ...doc, title: '血糖复查', body: '血糖 6.5' });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM docs_fts').get().c, 1);
  assert.deepEqual(fts.search(db, '尿酸'), [], '旧内容应被覆盖');
  assert.deepEqual(ids(fts.search(db, '血糖')), ['record:7']);

  fts.removeDoc(db, 'record', 7);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM docs_fts').get().c, 0);
  assert.deepEqual(fts.search(db, '血糖'), []);
});

/* ------------------------- 增量索引 vs 全量重建 ------------------------- */

test('rebuildAll：全量重建结果与增量索引一致，且清掉脏索引', (t) => {
  const db = tmpDb(t, 'fhv-fts-rebuild-');
  seedBusiness(db);

  // 增量索引：按 v2 规定的字段来源逐条写入
  const joinLines = (arr) => arr.map((v) => String(v ?? '')).filter((s) => s !== '').join('\n');
  for (const r of db.prepare('SELECT id, member_id, title, category, hospital, department, diagnosis, findings, notes FROM records').all()) {
    fts.indexDoc(db, { kind: 'record', ref_id: r.id, member_id: r.member_id, title: r.title, body: joinLines([r.category, r.hospital, r.department, r.diagnosis, r.findings, r.notes]) });
  }
  for (const r of db.prepare('SELECT id, member_id, indicator_raw, value_text, unit FROM lab_results').all()) {
    fts.indexDoc(db, { kind: 'indicator', ref_id: r.id, member_id: r.member_id, title: r.indicator_raw, body: joinLines([r.value_text, r.unit]) });
  }
  for (const r of db.prepare('SELECT id, member_id, item, hospital, note FROM costs').all()) {
    fts.indexDoc(db, { kind: 'cost', ref_id: r.id, member_id: r.member_id, title: r.item, body: joinLines([r.hospital, r.note]) });
  }
  for (const r of db.prepare('SELECT id, member_id, product_name, insurer, policy_no, coverage_summary, notes FROM insurance_policies').all()) {
    fts.indexDoc(db, { kind: 'policy', ref_id: r.id, member_id: r.member_id, title: r.product_name, body: joinLines([r.insurer, r.policy_no, r.coverage_summary, r.notes]) });
  }
  for (const r of db.prepare('SELECT id, member_id, original_name, description FROM files').all()) {
    fts.indexDoc(db, { kind: 'file', ref_id: r.id, member_id: r.member_id, title: r.original_name, body: joinLines([r.description]) });
  }
  const keywords = ['尿酸', '肺结节', '脂蛋白', '低密度脂蛋白', '郑建东', 'BI-RADS', '保额', '自付', '2026', '体检报告', '尿酸 458', '肺'];
  const snapshot = (q) => fts.search(db, q).map((r) => ({ kind: r.kind, ref_id: r.ref_id, member_id: r.member_id, orig: r.orig }))
    .sort((a, b) => (a.kind === b.kind ? a.ref_id - b.ref_id : a.kind < b.kind ? -1 : 1));

  // 脏索引：业务表里并不存在（增量索引阶段写入，用于验证 rebuildAll 会清掉）
  const incremental = keywords.map(snapshot);
  fts.indexDoc(db, { kind: 'record', ref_id: 999, member_id: 1, title: '幽灵记录', body: '尿酸' });
  assert.deepEqual(ids(fts.search(db, '幽灵记录')), ['record:999'], '重建前脏索引应可被检索到');

  const counts = fts.rebuildAll(db);
  const rebuilt = keywords.map(snapshot);

  assert.deepEqual(counts, { record: 3, indicator: 3, cost: 2, policy: 2, file: 2 });
  assert.deepEqual(rebuilt, incremental, '重建后检索结果应与增量索引一致');
  assert.deepEqual(ids(fts.search(db, '幽灵记录')), [], '重建应清掉脏索引');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM docs_fts').get().c, 12);
});

/* ------------------------- 高亮 ------------------------- */

test('highlight：在原文上定位高亮，片段可无损拼回原文', () => {
  const orig = '右肺上叶肺结节，边界清';
  const parts = fts.highlight(orig, '肺结节');
  assert.equal(parts.map((p) => p.text).join(''), orig);
  const hits = parts.filter((p) => p.hit).map((p) => p.text);
  assert.deepEqual(hits, ['肺结节']);

  const multi = fts.highlight('血尿酸 458 umol/L', '尿酸 458');
  assert.equal(multi.map((p) => p.text).join(''), '血尿酸 458 umol/L');
  assert.deepEqual(multi.filter((p) => p.hit).map((p) => p.text), ['尿酸', '458']);

  const noHit = fts.highlight('血压 128/80', '肺结节');
  assert.deepEqual(noHit, [{ text: '血压 128/80', hit: false }]);

  assert.deepEqual(fts.highlight('', '肺'), [{ text: '', hit: false }]);
  assert.doesNotThrow(() => fts.highlight('abc', '😀'));
});

test('highlight：不依赖 FTS（纯 JS，orig 不在索引内也能高亮）', () => {
  const parts = fts.highlight('低密度脂蛋白胆固醇 3.4 mmol/L', '低密度脂蛋白');
  assert.equal(parts.map((p) => p.text).join(''), '低密度脂蛋白胆固醇 3.4 mmol/L');
  assert.deepEqual(parts.filter((p) => p.hit).map((p) => p.text), ['低密度脂蛋白']);
  // 大小写不敏感（ASCII 词）
  const ci = fts.highlight('BI-RADS 3类', 'bi-rads');
  assert.deepEqual(ci.filter((p) => p.hit).map((p) => p.text), ['BI-RADS']);
});
