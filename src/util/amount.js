'use strict';
/**
 * 费用金额校验：amount_total = amount_insurance + amount_self（容差 0.01）。
 * v2 §5.3「服务端校验 total = insurance + self，容差 0.01」；本任务只提供函数与单测，
 * API 接入在 M1b。
 */
const AMOUNT_TOLERANCE = 0.01;

function toAmount(v, field) {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n)) throw new TypeError(`${field} 不是有效数字`);
  if (n < 0) throw new RangeError(`${field} 不能为负数`);
  return n;
}

/**
 * @param {{amount_total?: number|string, amount_insurance?: number|string, amount_self?: number|string}} input
 * @returns {{ok: boolean, error?: string, total?: number, insurance?: number, self?: number, diff?: number}}
 */
function validateAmounts(input) {
  const src = input || {};
  try {
    const total = toAmount(src.amount_total, 'amount_total');
    const insurance = toAmount(src.amount_insurance, 'amount_insurance');
    const self = toAmount(src.amount_self, 'amount_self');
    const diff = Math.abs(total - (insurance + self));
    if (diff > AMOUNT_TOLERANCE + 1e-9) {
      return {
        ok: false,
        error: `金额不一致：总额 ${total} ≠ 医保 ${insurance} + 自付 ${self}（容差 ${AMOUNT_TOLERANCE}）`,
        total,
        insurance,
        self,
        diff,
      };
    }
    return { ok: true, total, insurance, self, diff };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = { validateAmounts, AMOUNT_TOLERANCE };
