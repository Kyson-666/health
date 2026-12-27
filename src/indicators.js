'use strict';
/**
 * 内置指标字典（v2 §3.2 indicators）。
 * 幂等写入：按 name_std UPSERT，重复执行不新增行、不报错。
 * scripts/seed-indicators.js 与迁移 v7 共用本模块。
 *
 * 字段：name_std / aliases(JSON 数组) / unit_default / ref_template / grp / chart_sort
 */

const INDICATORS = [
  /* ===== 生化 ===== */
  { name_std: '尿酸', aliases: ['UA', '血清尿酸', '尿酸(UA)', '尿酸测定', 'uric acid'], unit_default: 'umol/L', ref_template: '208-428', grp: '生化', chart_sort: 1 },
  { name_std: '肌酐', aliases: ['Cr', 'CREA', '血清肌酐', '肌酐(Cr)', '肌酸酐', 'creatinine'], unit_default: 'umol/L', ref_template: '57-97', grp: '生化', chart_sort: 2 },
  { name_std: '尿素', aliases: ['Urea', 'UREA', '血尿素', '尿素(Urea)', '尿素测定', 'urea'], unit_default: 'mmol/L', ref_template: '3.1-8.0', grp: '生化', chart_sort: 3 },
  { name_std: '血糖', aliases: ['GLU', '葡萄糖', '空腹血糖', '血糖(GLU)', '血糖测定', 'glucose'], unit_default: 'mmol/L', ref_template: '3.9-6.1', grp: '生化', chart_sort: 4 },
  { name_std: '总胆固醇', aliases: ['TC', 'CHOL', 'T-CHO', '胆固醇', '总胆固醇(TC)', 'cholesterol'], unit_default: 'mmol/L', ref_template: '0-5.2', grp: '生化', chart_sort: 5 },
  { name_std: '甘油三酯', aliases: ['TG', 'TRIG', '三酰甘油', '甘油三酯(TG)', 'triglyceride'], unit_default: 'mmol/L', ref_template: '0-1.7', grp: '生化', chart_sort: 6 },
  { name_std: '高密度脂蛋白胆固醇', aliases: ['HDL-C', 'HDL', '高密度脂蛋白', '高密度脂蛋白胆固醇(HDL-C)', 'HDL cholesterol'], unit_default: 'mmol/L', ref_template: '1.0-1.55', grp: '生化', chart_sort: 7 },
  { name_std: '低密度脂蛋白胆固醇', aliases: ['LDL-C', 'LDL', '低密度脂蛋白', '低密度脂蛋白胆固醇(LDL-C)', 'LDL cholesterol'], unit_default: 'mmol/L', ref_template: '0-3.12', grp: '生化', chart_sort: 8 },
  { name_std: '谷丙转氨酶', aliases: ['ALT', 'GPT', '丙氨酸氨基转移酶', '谷丙转氨酶(ALT)', 'alanine aminotransferase'], unit_default: 'U/L', ref_template: '9-50', grp: '生化', chart_sort: 9 },
  { name_std: '谷草转氨酶', aliases: ['AST', 'GOT', '天门冬氨酸氨基转移酶', '天冬氨酸氨基转移酶', '谷草转氨酶(AST)', 'aspartate aminotransferase'], unit_default: 'U/L', ref_template: '15-40', grp: '生化', chart_sort: 10 },
  { name_std: '总胆红素', aliases: ['TBIL', 'T-BIL', '胆红素总量', '总胆红素(TBIL)', 'total bilirubin'], unit_default: 'umol/L', ref_template: '3.4-20.5', grp: '生化', chart_sort: 11 },
  { name_std: '白蛋白', aliases: ['ALB', '血清白蛋白', '白蛋白(ALB)', 'albumin'], unit_default: 'g/L', ref_template: '40-55', grp: '生化', chart_sort: 12 },
  { name_std: '球蛋白', aliases: ['GLB', '血清球蛋白', '球蛋白(GLB)', 'globulin'], unit_default: 'g/L', ref_template: '20-35', grp: '生化', chart_sort: 13 },
  { name_std: '碱性磷酸酶', aliases: ['ALP', 'AKP', '碱性磷酸酶(ALP)', 'alkaline phosphatase'], unit_default: 'U/L', ref_template: '45-125', grp: '生化', chart_sort: 14 },
  { name_std: 'γ-谷氨酰转肽酶', aliases: ['GGT', 'γ-GT', 'r-GT', '谷氨酰转肽酶', 'γ-谷氨酰基转移酶', 'γ-谷氨酰转肽酶(GGT)', 'gamma-glutamyl transferase'], unit_default: 'U/L', ref_template: '10-60', grp: '生化', chart_sort: 15 },
  { name_std: '钾', aliases: ['K', '血清钾', '钾(K)', 'potassium'], unit_default: 'mmol/L', ref_template: '3.5-5.3', grp: '生化', chart_sort: 16 },
  { name_std: '钠', aliases: ['Na', '血清钠', '钠(Na)', 'sodium'], unit_default: 'mmol/L', ref_template: '137-147', grp: '生化', chart_sort: 17 },
  { name_std: '钙', aliases: ['Ca', '血清钙', '总钙', '钙(Ca)', 'calcium'], unit_default: 'mmol/L', ref_template: '2.11-2.52', grp: '生化', chart_sort: 18 },

  /* ===== 血常规 ===== */
  { name_std: '白细胞', aliases: ['WBC', '白细胞计数', '白细胞(WBC)', 'white blood cell'], unit_default: '10^9/L', ref_template: '3.5-9.5', grp: '血常规', chart_sort: 19 },
  { name_std: '红细胞', aliases: ['RBC', '红细胞计数', '红细胞(RBC)', 'red blood cell'], unit_default: '10^12/L', ref_template: '4.3-5.8', grp: '血常规', chart_sort: 20 },
  { name_std: '血红蛋白', aliases: ['HGB', 'Hb', '血红蛋白浓度', '血红蛋白(HGB)', 'hemoglobin'], unit_default: 'g/L', ref_template: '130-175', grp: '血常规', chart_sort: 21 },
  { name_std: '血小板', aliases: ['PLT', '血小板计数', '血小板(PLT)', 'platelet'], unit_default: '10^9/L', ref_template: '125-350', grp: '血常规', chart_sort: 22 },
  { name_std: '中性粒细胞百分比', aliases: ['NEUT%', 'NEUT', '中性粒细胞比率', '中性粒细胞百分比(NEUT%)', 'neutrophil percentage'], unit_default: '%', ref_template: '40-75', grp: '血常规', chart_sort: 23 },
  { name_std: '淋巴细胞百分比', aliases: ['LYMPH%', 'LYMPH', '淋巴细胞比率', '淋巴细胞百分比(LYMPH%)', 'lymphocyte percentage'], unit_default: '%', ref_template: '20-50', grp: '血常规', chart_sort: 24 },

  /* ===== 甲功 ===== */
  { name_std: '促甲状腺激素', aliases: ['TSH', '促甲状腺素', '促甲状腺激素(TSH)', 'thyroid stimulating hormone'], unit_default: 'mIU/L', ref_template: '0.27-4.2', grp: '甲功', chart_sort: 25 },
  { name_std: '游离甲状腺素', aliases: ['FT4', '游离四碘甲状腺原氨酸', '游离甲状腺素(FT4)', 'free thyroxine'], unit_default: 'pmol/L', ref_template: '12-22', grp: '甲功', chart_sort: 26 },
  { name_std: '游离三碘甲状腺原氨酸', aliases: ['FT3', '游离T3', '游离三碘甲状腺原氨酸(FT3)', 'free triiodothyronine'], unit_default: 'pmol/L', ref_template: '3.1-6.8', grp: '甲功', chart_sort: 27 },

  /* ===== 肿瘤标志物 ===== */
  { name_std: '甲胎蛋白', aliases: ['AFP', '甲胎蛋白(AFP)', 'alpha-fetoprotein'], unit_default: 'ng/mL', ref_template: '0-7', grp: '肿瘤标志物', chart_sort: 28 },
  { name_std: '癌胚抗原', aliases: ['CEA', '癌胚抗原(CEA)', 'carcinoembryonic antigen'], unit_default: 'ng/mL', ref_template: '0-5', grp: '肿瘤标志物', chart_sort: 29 },

  /* ===== 其他 ===== */
  { name_std: '糖化血红蛋白', aliases: ['HbA1c', 'HBA1C', '糖化血红蛋白A1c', '糖化血红蛋白(HbA1c)', 'glycated hemoglobin'], unit_default: '%', ref_template: '4.0-6.0', grp: '其他', chart_sort: 30 },
  { name_std: 'C反应蛋白', aliases: ['CRP', 'C-反应蛋白', 'C反应蛋白(CRP)', 'c-reactive protein'], unit_default: 'mg/L', ref_template: '0-10', grp: '其他', chart_sort: 31 },
];

/**
 * 幂等写入内置指标字典。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {number} 写入（新增 + 更新）条数
 */
function seedIndicators(db) {
  const stmt = db.prepare(`INSERT INTO indicators(name_std, aliases, unit_default, ref_template, grp, chart_sort)
    VALUES(?, ?, ?, ?, ?, ?)
    ON CONFLICT(name_std) DO UPDATE SET
      aliases = excluded.aliases,
      unit_default = excluded.unit_default,
      ref_template = excluded.ref_template,
      grp = excluded.grp,
      chart_sort = excluded.chart_sort`);
  let n = 0;
  for (const it of INDICATORS) {
    stmt.run(
      it.name_std,
      JSON.stringify(it.aliases),
      it.unit_default,
      it.ref_template,
      it.grp,
      it.chart_sort,
    );
    n++;
  }
  return n;
}

module.exports = { INDICATORS, seedIndicators };
