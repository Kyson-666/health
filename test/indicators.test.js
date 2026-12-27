'use strict';
/**
 * 内置指标字典测试：清单完整性、字段值、幂等写入。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { openDb } = require('../src/db');
const { runMigrations } = require('../src/migrations');
const { INDICATORS, seedIndicators } = require('../src/indicators');

/** 任务书 §2.4 清单（31 项，任务书标题写「30 项」但清单实为 31 项） */
const EXPECTED = [
  '尿酸', '肌酐', '尿素', '血糖', '总胆固醇', '甘油三酯', '高密度脂蛋白胆固醇', '低密度脂蛋白胆固醇',
  '谷丙转氨酶', '谷草转氨酶', '总胆红素', '白蛋白', '球蛋白', '碱性磷酸酶', 'γ-谷氨酰转肽酶',
  '钾', '钠', '钙',
  '白细胞', '红细胞', '血红蛋白', '血小板', '中性粒细胞百分比', '淋巴细胞百分比',
  '促甲状腺激素', '游离甲状腺素', '游离三碘甲状腺原氨酸',
  '甲胎蛋白', '癌胚抗原',
  '糖化血红蛋白', 'C反应蛋白',
];

function tmpDb(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  const db = openDb(path.join(dir, 'archive.db'));
  t.after(() => { try { db.close(); } catch { /* 忽略 */ } });
  runMigrations(db);
  return db;
}

test('内置字典：清单 31 项全部写入，分组与字段完整', (t) => {
  const db = tmpDb(t, 'fhv-ind-');
  const rows = db.prepare('SELECT * FROM indicators ORDER BY chart_sort').all();
  assert.equal(rows.length, EXPECTED.length);
  assert.deepEqual(rows.map((r) => r.name_std), EXPECTED);

  const byGroup = {};
  for (const r of rows) byGroup[r.grp] = (byGroup[r.grp] || 0) + 1;
  assert.deepEqual(byGroup, { 生化: 18, 血常规: 6, 甲功: 3, 肿瘤标志物: 2, 其他: 2 });

  for (const r of rows) {
    assert.ok(r.name_std, 'name_std 必填');
    assert.ok(r.unit_default, `${r.name_std} 应有默认单位`);
    assert.ok(/^\d+(\.\d+)?-\d+(\.\d+)?$/.test(r.ref_template), `${r.name_std} 参考区间格式应为 a-b，实际 ${r.ref_template}`);
    const aliases = JSON.parse(r.aliases);
    assert.ok(Array.isArray(aliases) && aliases.length >= 2, `${r.name_std} 别名应为非空数组`);
    assert.ok(aliases.every((a) => typeof a === 'string' && a.length > 0));
  }

  const sorts = rows.map((r) => r.chart_sort);
  assert.equal(new Set(sorts).size, sorts.length, 'chart_sort 应唯一');
});

test('内置字典：抽查单位、参考区间、别名（含中英文缩写与常见写法）', (t) => {
  const db = tmpDb(t, 'fhv-ind-spot-');
  const get = (name) => db.prepare('SELECT * FROM indicators WHERE name_std = ?').get(name);

  const ua = get('尿酸');
  assert.equal(ua.unit_default, 'umol/L');
  assert.equal(ua.ref_template, '208-428');
  assert.equal(ua.grp, '生化');
  const uaAliases = JSON.parse(ua.aliases);
  for (const a of ['UA', '血清尿酸', 'uric acid']) assert.ok(uaAliases.includes(a), `尿酸别名应含 ${a}`);

  assert.equal(get('低密度脂蛋白胆固醇').ref_template, '0-3.12');
  assert.ok(JSON.parse(get('低密度脂蛋白胆固醇').aliases).includes('LDL-C'));
  assert.equal(get('γ-谷氨酰转肽酶').unit_default, 'U/L');
  assert.equal(get('γ-谷氨酰转肽酶').ref_template, '10-60');
  assert.ok(JSON.parse(get('γ-谷氨酰转肽酶').aliases).includes('GGT'));
  assert.equal(get('白细胞').unit_default, '10^9/L');
  assert.equal(get('血红蛋白').ref_template, '130-175');
  assert.equal(get('促甲状腺激素').unit_default, 'mIU/L');
  assert.equal(get('甲胎蛋白').ref_template, '0-7');
  assert.equal(get('糖化血红蛋白').ref_template, '4.0-6.0');
  assert.equal(get('C反应蛋白').unit_default, 'mg/L');
  assert.ok(JSON.parse(get('C反应蛋白').aliases).includes('CRP'));
});

test('内置字典：幂等写入（重复执行不新增行、不重复、无报错）', (t) => {
  const db = tmpDb(t, 'fhv-ind-idem-');
  const n1 = seedIndicators(db);
  const n2 = seedIndicators(db);
  assert.equal(n1, INDICATORS.length);
  assert.equal(n2, INDICATORS.length);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM indicators').get().c, EXPECTED.length);
  const dup = db.prepare('SELECT name_std, COUNT(*) AS c FROM indicators GROUP BY name_std HAVING c > 1').all();
  assert.deepEqual(dup, [], '不应出现重复 name_std');
});

test('内置字典：重复 seed 不覆盖用户自建指标', (t) => {
  const db = tmpDb(t, 'fhv-ind-custom-');
  db.prepare("INSERT INTO indicators(name_std, aliases, unit_default, ref_template, grp, chart_sort) VALUES('同型半胱氨酸','[\"Hcy\"]','umol/L','5-15','其他',99)").run();
  seedIndicators(db);
  const custom = db.prepare("SELECT * FROM indicators WHERE name_std='同型半胱氨酸'").get();
  assert.equal(custom.unit_default, 'umol/L');
  assert.equal(custom.chart_sort, 99);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM indicators').get().c, EXPECTED.length + 1);
});
