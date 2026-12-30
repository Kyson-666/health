/**
 * 手工录入病历弹窗（共享：桌面 P05 / 移动 m-add）。
 *
 * 提交顺序（写后复读）：
 *   POST /api/records（member_id, source='manual', verified=1）
 *   → 逐行 POST /api/lab-results（record_id，confirmed=1）
 *   → 逐行 POST /api/costs（member_id + record_id）
 *   → 逐文件 PUT /api/files/:id { record_id }
 *
 * 失败不静默：已创建的 recordId 保留，重试只补后续步骤/失败行，不重复建病历；
 * 错误在弹窗内提示，允许重试。红线：用户可控内容全部走 textContent / 表单控件，无 innerHTML。
 */
import { el } from '../env.js';
import { loadPageCss } from '../css.js';
import { records, lab, costs, files } from '../api.js';
import { openModal } from './modal.js';
import { toastOk } from './toast.js';

const CATEGORIES = ['就诊记录', '检查报告', '化验', '诊断分析', '用药记录', '手术记录', '疫苗接种', '体检报告', '其他', '保险文件'];
const FLAGS = [
  { value: 'normal', label: '正常' },
  { value: 'high', label: '偏高' },
  { value: 'low', label: '偏低' },
  { value: 'abnormal_text', label: '异常文本' },
];
const COST_CATEGORIES = ['门诊', '住院', '检查', '药品', '疫苗', '体检', '器械', '其他'];

const AMOUNT_TOLERANCE = 0.01;
const NUM_RE = /^-?\d+(?:\.\d+)?$/;

function numOrNull(raw) {
  const s = String(raw ?? '').trim();
  if (s === '') return { valueNum: null, valueText: '' };
  if (NUM_RE.test(s)) return { valueNum: Number(s), valueText: '' };
  return { valueNum: null, valueText: s };
}

function amountOf(raw) {
  const s = String(raw ?? '').trim();
  if (s === '') return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function text(node) { return String(node.value || '').trim(); }

/**
 * @param {{memberId:number, fileIds?:number[], navigate?:Function, onDone?:Function}} opts
 * @returns {Promise<{close:Function, isOpen:Function}>}
 */
export async function openManualRecordModal(opts = {}) {
  const { memberId, fileIds = [], navigate = null, onDone = null } = opts;
  await loadPageCss('/css/components/manual-record-form.css');

  if (!memberId) throw new Error('未选择归档成员');

  const fileAttach = fileIds.map((id) => ({ id: Number(id), state: 'pending' }));
  const labRows = [];
  const costRows = [];
  let recordId = null;
  let busy = false;

  /* ---------------- 病历字段 ---------------- */
  const titleIn = el('input', { class: 'fh-input', type: 'text', placeholder: '标题（必填）' });
  const catSel = el('select', { class: 'fh-select' }, CATEGORIES.map((c) => el('option', { value: c, text: c })));
  const visitIn = el('input', { class: 'fh-input', type: 'date' });
  const hospIn = el('input', { class: 'fh-input', type: 'text', placeholder: '机构' });
  const deptIn = el('input', { class: 'fh-input', type: 'text', placeholder: '科室' });
  const doctorIn = el('input', { class: 'fh-input', type: 'text', placeholder: '医生' });
  const nextIn = el('input', { class: 'fh-input', type: 'date' });
  const diagIn = el('textarea', { class: 'fh-textarea', placeholder: '诊断 / 结论' });
  const findIn = el('textarea', { class: 'fh-textarea', placeholder: '报告原文 / 检查所见' });
  const notesIn = el('textarea', { class: 'fh-textarea', placeholder: '备注' });

  /* ---------------- 指标行 ---------------- */
  const labList = el('div', { class: 'mrf-entries' });
  function addLabRow() {
    const nameIn = el('input', { class: 'fh-input', type: 'text', placeholder: '指标名称（必填）' });
    const valueIn = el('input', { class: 'fh-input', type: 'text', placeholder: '数值' });
    const unitIn = el('input', { class: 'fh-input', type: 'text', placeholder: '单位' });
    const refIn = el('input', { class: 'fh-input', type: 'text', placeholder: '参考范围' });
    const flagSel = el('select', { class: 'fh-select' }, FLAGS.map((f) => el('option', { value: f.value, text: f.label })));
    const dateIn = el('input', { class: 'fh-input', type: 'date' });
    const delBtn = el('button', { class: 'mrf-entry__del', type: 'button', text: '删除' });
    const row = { inputs: { nameIn, valueIn, unitIn, refIn, flagSel, dateIn }, state: 'pending', error: '' };
    delBtn.addEventListener('click', () => {
      const idx = labRows.indexOf(row);
      if (idx >= 0) { labRows.splice(idx, 1); rowNode.remove(); }
    });
    const rowNode = el('div', { class: 'mrf-entry' }, [
      el('div', { class: 'mrf-entry__head' }, [
        el('span', { class: 'mrf-entry__idx', text: `指标 ${labRows.length + 1}` }),
        delBtn,
      ]),
      el('div', { class: 'mrf-row' }, [el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '指标名称（必填）' }), nameIn])]),
      el('div', { class: 'mrf-row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '数值' }), valueIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '单位' }), unitIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考范围' }), refIn]),
      ]),
      el('div', { class: 'mrf-row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '标记' }), flagSel]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '报告日期' }), dateIn]),
      ]),
    ]);
    labRows.push(row);
    labList.appendChild(rowNode);
    return row;
  }

  /* ---------------- 费用行 ---------------- */
  const costList = el('div', { class: 'mrf-entries' });
  function addCostRow() {
    const itemIn = el('input', { class: 'fh-input', type: 'text', placeholder: '项目' });
    const totalIn = el('input', { class: 'fh-input', type: 'text', placeholder: '总额' });
    const insIn = el('input', { class: 'fh-input', type: 'text', placeholder: '医保' });
    const selfIn = el('input', { class: 'fh-input', type: 'text', placeholder: '自付' });
    const dateIn = el('input', { class: 'fh-input', type: 'date' });
    const catSel2 = el('select', { class: 'fh-select' }, COST_CATEGORIES.map((c) => el('option', { value: c, text: c })));
    const delBtn = el('button', { class: 'mrf-entry__del', type: 'button', text: '删除' });

    const syncSelf = () => {
      const total = amountOf(totalIn.value);
      const ins = amountOf(insIn.value);
      if (total === null || ins === null) return;
      selfIn.value = Math.round(Math.max(0, total - ins) * 100) / 100;
    };
    totalIn.addEventListener('input', syncSelf);
    insIn.addEventListener('input', syncSelf);

    const row = { inputs: { itemIn, totalIn, insIn, selfIn, dateIn, catSel: catSel2 }, state: 'pending', error: '' };
    delBtn.addEventListener('click', () => {
      const idx = costRows.indexOf(row);
      if (idx >= 0) { costRows.splice(idx, 1); rowNode.remove(); }
    });
    const rowNode = el('div', { class: 'mrf-entry' }, [
      el('div', { class: 'mrf-entry__head' }, [
        el('span', { class: 'mrf-entry__idx', text: `费用 ${costRows.length + 1}` }),
        delBtn,
      ]),
      el('div', { class: 'mrf-row' }, [el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '项目' }), itemIn])]),
      el('div', { class: 'mrf-row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '总额' }), totalIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '医保' }), insIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '自付' }), selfIn]),
      ]),
      el('div', { class: 'mrf-row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '日期' }), dateIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '类别' }), catSel2]),
      ]),
    ]);
    costRows.push(row);
    costList.appendChild(rowNode);
    return row;
  }

  const errorBox = el('div', { class: 'mrf-error', text: '' });

  const body = el('div', { class: 'mrf-form' }, [
    el('div', { class: 'mrf-sec', text: '病历信息' }),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '标题（必填）' }), titleIn]),
    el('div', { class: 'mrf-row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '分类' }), catSel]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '就诊日期' }), visitIn]),
    ]),
    el('div', { class: 'mrf-row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '机构' }), hospIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '科室' }), deptIn]),
    ]),
    el('div', { class: 'mrf-row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '医生' }), doctorIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '复诊日期' }), nextIn]),
    ]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '诊断 / 结论' }), diagIn]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '报告原文 / 检查所见' }), findIn]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '备注' }), notesIn]),

    el('div', { class: 'mrf-sec-head' }, [
      el('span', { class: 'mrf-sec', text: '指标' }),
      el('button', { class: 'fh-btn fh-btn--ghost fh-btn--sm', type: 'button', text: '添加指标', onclick: addLabRow }),
    ]),
    labList,
    el('div', { class: 'mrf-sec-head' }, [
      el('span', { class: 'mrf-sec', text: '费用' }),
      el('button', { class: 'fh-btn fh-btn--ghost fh-btn--sm', type: 'button', text: '添加费用', onclick: addCostRow }),
    ]),
    costList,
    errorBox,
  ]);

  const okBtn = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
  const cancelBtn = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
  const modal = openModal({
    title: '手工录入病历',
    body,
    width: 520,
    foot: el('div', { class: 'mrf-foot' }, [cancelBtn, okBtn]),
  });
  cancelBtn.addEventListener('click', () => modal.close('cancel'));

  /* ---------------- 校验 ---------------- */
  function validate() {
    if (!text(titleIn)) return '请填写标题';
    for (let i = 0; i < labRows.length; i += 1) {
      const r = labRows[i];
      if (!text(r.inputs.nameIn)) return `指标第 ${i + 1} 行名称不能为空`;
    }
    for (let i = 0; i < costRows.length; i += 1) {
      const r = costRows[i];
      const t = amountOf(r.inputs.totalIn.value);
      const ins = amountOf(r.inputs.insIn.value);
      const self = amountOf(r.inputs.selfIn.value);
      const empty = !text(r.inputs.totalIn) && !text(r.inputs.insIn.value) && !text(r.inputs.selfIn.value);
      if (empty) continue;
      if (t === null || ins === null || self === null) return `费用第 ${i + 1} 行金额必须为非负数字`;
      if (Math.abs(t - (ins + self)) > AMOUNT_TOLERANCE + 1e-9) return `费用第 ${i + 1} 行金额不一致：总额 ≠ 医保 + 自付`;
    }
    return '';
  }

  function recordPayload() {
    return {
      member_id: memberId,
      source: 'manual',
      verified: 1,
      title: text(titleIn),
      category: catSel.value,
      visit_date: visitIn.value || '',
      hospital: text(hospIn),
      department: text(deptIn),
      doctor: text(doctorIn),
      next_visit_date: nextIn.value || '',
      diagnosis: text(diagIn),
      findings: text(findIn),
      notes: text(notesIn),
    };
  }

  function labPayload(row) {
    const { valueNum, valueText } = numOrNull(row.inputs.valueIn.value);
    return {
      record_id: recordId,
      indicator_raw: text(row.inputs.nameIn),
      value_num: valueNum,
      value_text: valueText,
      unit: text(row.inputs.unitIn),
      ref_text: text(row.inputs.refIn),
      flag: row.inputs.flagSel.value,
      report_date: row.inputs.dateIn.value || '',
      confirmed: 1,
    };
  }

  function costPayload(row) {
    return {
      member_id: memberId,
      record_id: recordId,
      pay_date: row.inputs.dateIn.value || '',
      item: text(row.inputs.itemIn),
      category: row.inputs.catSel.value,
      amount_total: amountOf(row.inputs.totalIn.value),
      amount_insurance: amountOf(row.inputs.insIn.value),
      amount_self: amountOf(row.inputs.selfIn.value),
    };
  }

  /* ---------------- 提交 / 重试 ---------------- */
  async function submit() {
    if (busy) return;
    const err = validate();
    if (err) { errorBox.textContent = err; return; }
    busy = true;
    okBtn.disabled = true;
    errorBox.textContent = '';
    try {
      if (!recordId) {
        const rec = await records.create(recordPayload());
        recordId = Number(rec.id);
      }

      for (let i = 0; i < labRows.length; i += 1) {
        const r = labRows[i];
        if (r.state === 'ok') continue;
        try {
          await lab.create(labPayload(r));
          r.state = 'ok';
          r.error = '';
        } catch (e) {
          r.state = 'error';
          r.error = (e && e.message) || '指标写入失败';
          throw new Error(`指标第 ${i + 1} 行失败：${r.error}`);
        }
      }

      for (let i = 0; i < costRows.length; i += 1) {
        const r = costRows[i];
        if (r.state === 'ok') continue;
        const emptyCost = !text(r.inputs.itemIn) && !text(r.inputs.totalIn.value)
          && !text(r.inputs.insIn.value) && !text(r.inputs.selfIn.value);
        if (emptyCost) continue;
        try {
          await costs.create(costPayload(r));
          r.state = 'ok';
          r.error = '';
        } catch (e) {
          r.state = 'error';
          r.error = (e && e.message) || '费用写入失败';
          throw new Error(`费用第 ${i + 1} 行失败：${r.error}`);
        }
      }

      for (const f of fileAttach) {
        if (f.state === 'ok') continue;
        await files.update(f.id, { record_id: recordId });
        f.state = 'ok';
      }

      modal.close('ok');
      toastOk('病历已保存');
      if (typeof navigate === 'function') navigate(`#/records/${recordId}`);
      if (typeof onDone === 'function') await onDone(recordId);
    } catch (e) {
      const msg = (e && e.message) || '保存失败';
      errorBox.textContent = recordId ? `病历已创建（#${recordId}），${msg}` : `保存失败：${msg}`;
      okBtn.textContent = '重试';
    } finally {
      busy = false;
      okBtn.disabled = false;
    }
  }
  okBtn.addEventListener('click', submit);

  return { close: modal.close, isOpen: modal.isOpen };
}

export default { openManualRecordModal };
