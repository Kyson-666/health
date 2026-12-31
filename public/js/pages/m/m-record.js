/**
 * P18c-1 移动端病历详情（#/records/:id，无 tabbar）。
 *
 * 几何：页头卡 362×40 r10 @14,88；结论卡 362×114 @14,138（BIG）；异常指标卡 362×165 @14,262（BIG）；
 *      操作卡 362×51 @14,437 + 下载按钮 42×28 @322,448.5；底部两按钮 176×42 @14,498 / 200,498。
 * 数据：GET /api/records/:id（record / files / lab_results / costs）
 *      + GET /api/lab-results?limit=1000（同 P07 口径取 indicator_name 作指标显示名）。
 * 错误态（id 非法 / 404）→ .fh-todo 可见，不抛错（console.warn）。
 * 删除病历：底部按钮之后的流内「删除病历」（y>540 空白区）→ confirmModal(danger) →
 *          DELETE /api/records/:id → toastOk + 跳 #/records；写入口统一按 store.canWriteRecord(record) 门控
 *          （不可写时不渲染 状态切换 / 指标编辑删除确认 / 编辑记费用 / 删除病历）。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { records as recordsApi, lab as labApi, costs as costsApi, files as filesApi } from '../../api.js';
import { date, bytes, numTrim, categoryShort, money } from '../../format.js';
import { toastOk, toastError } from '../../components/toast.js';
import { openModal, confirmModal } from '../../components/modal.js';
// 删除病历（文案与副作用口径与桌面 P07 完全一致，复用同一流程函数；导入不触发 CSS 加载）
import { deleteRecordFlow } from '../p07-record.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteRecord, getRole } from '../../store.js';

const DASH = '—';

/* 与桌面 P07 编辑弹窗 / src/config.js 的 CATEGORIES、COST_CATEGORIES 枚举一致 */
const CATEGORIES = ['就诊记录', '检查报告', '化验', '诊断分析', '用药记录', '手术记录', '疫苗接种', '体检报告', '其他', '保险文件'];
const COST_CATEGORIES = ['门诊', '住院', '检查', '药品', '疫苗', '体检', '器械', '其他'];

/* 静态 SVG 图标（常量，不拼用户数据） */
const BACK_SVG = '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">'
  + '<path d="M11 3.5L5.5 9 11 14.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const DOC_SVG = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
  + '<path d="M7 3h7l4 4v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>'
  + '<path d="M14 3v4h4" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>'
  + '<path d="M9 12h6M9 15.5h6M9 8.5h3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const LAB_FLAGS = [
  { v: 'normal', t: '正常' },
  { v: 'high', t: '偏高' },
  { v: 'low', t: '偏低' },
  { v: 'abnormal_text', t: '异常文字' },
];

function splitLabValue(text) {
  const s = String(text || '').trim();
  if (s === '') return { value_num: null, value_text: '' };
  const n = Number(s);
  if (Number.isFinite(n)) return { value_num: n, value_text: '' };
  return { value_num: null, value_text: s };
}

function refRange(l) {
  const low = l.ref_low;
  const high = l.ref_high;
  const hasLow = low !== null && low !== undefined && low !== '';
  const hasHigh = high !== null && high !== undefined && high !== '';
  if (hasLow && Number(low) > 0 && hasHigh) return `${numTrim(low)}-${numTrim(high)}`;
  if (hasHigh) return `<${numTrim(high)}`;
  if (hasLow && Number(low) > 0) return `>${numTrim(low)}`;
  if (l.ref_text) return String(l.ref_text);
  return DASH;
}

function labValueText(l) {
  if (l.value_num !== null && l.value_num !== undefined && l.value_num !== '') return numTrim(l.value_num);
  const t = String(l.value_text || '').trim();
  return t || DASH;
}

function errorPanel(title, desc, hash) {
  return el('div', { class: 'fh-todo mrd-error' }, [
    el('div', { class: 'fh-todo__title', text: title }),
    el('div', { class: 'fh-todo__desc', text: desc }),
    el('div', { class: 'fh-todo__code', text: String(hash || '') }),
  ]);
}

function openLabEditModal(lab, onDone) {
  const nameIn = el('input', { class: 'fh-input', name: 'indicator_raw', type: 'text', placeholder: '指标名称', value: lab.indicator_raw || '' });
  const valueIn = el('input', { class: 'fh-input', name: 'value', type: 'text', placeholder: '数值或文字', value: labValueText(lab) === DASH ? '' : labValueText(lab) });
  const unitIn = el('input', { class: 'fh-input', name: 'unit', type: 'text', placeholder: '单位', value: lab.unit || '' });
  const lowIn = el('input', { class: 'fh-input', name: 'ref_low', type: 'text', placeholder: '下限', value: lab.ref_low ?? '' });
  const highIn = el('input', { class: 'fh-input', name: 'ref_high', type: 'text', placeholder: '上限', value: lab.ref_high ?? '' });
  const refTextIn = el('input', { class: 'fh-input', name: 'ref_text', type: 'text', placeholder: '参考范围（文字）', value: lab.ref_text || '' });
  const flagSel = el('select', { class: 'fh-select', name: 'flag' },
    LAB_FLAGS.map((f) => el('option', { value: f.v, text: f.t })));
  flagSel.value = LAB_FLAGS.some((f) => f.v === lab.flag) ? lab.flag : 'normal';
  const dateIn = el('input', { class: 'fh-input', name: 'report_date', type: 'date', value: date(lab.report_date) || '' });
  const err = el('div', { class: 'fh-error', text: '' });

  const body = el('div', { class: 'mrd-form' }, [
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '指标名称' }), nameIn]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '结果' }), valueIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '单位' }), unitIn]),
    ]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考下限' }), lowIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考上限' }), highIn]),
    ]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考范围（文字）' }), refTextIn]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '标记' }), flagSel]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '报告日期' }), dateIn]),
    ]),
    err,
  ]);

  const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
  const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
  const modal = openModal({
    title: '编辑指标', body, width: 420,
    foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
  });
  cancel.addEventListener('click', () => modal.close('cancel'));

  let busy = false;
  const submit = async () => {
    if (busy) return;
    const rawName = String(nameIn.value || '').trim();
    if (!rawName) { err.textContent = '请填写指标名称'; nameIn.focus(); return; }
    const { value_num, value_text } = splitLabValue(valueIn.value);
    const payload = {
      indicator_raw: rawName,
      value_num,
      value_text,
      unit: String(unitIn.value || '').trim(),
      ref_low: String(lowIn.value || '').trim(),
      ref_high: String(highIn.value || '').trim(),
      ref_text: String(refTextIn.value || '').trim(),
      flag: flagSel.value,
      report_date: dateIn.value || '',
    };
    busy = true;
    ok.disabled = true;
    err.textContent = '';
    try {
      await labApi.update(lab.id, payload);
      modal.close('ok');
      toastOk('指标已保存');
      if (typeof onDone === 'function') await onDone();
    } catch (e) {
      err.textContent = (e && e.message) || '保存失败';
      ok.disabled = false;
      busy = false;
    }
  };
  ok.addEventListener('click', submit);
  return modal;
}

function labActionCluster(lab, onDone) {
  const acts = el('div', { class: 'mrd-arow__acts' });
  const editBtn = el('button', { class: 'mrd-arow__act', type: 'button', title: '编辑', 'aria-label': '编辑' },
    [el('span', { text: '✎' })]);
  editBtn.addEventListener('click', () => openLabEditModal(lab, onDone));
  acts.appendChild(editBtn);

  const delBtn = el('button', { class: 'mrd-arow__act mrd-arow__act--danger', type: 'button', title: '删除', 'aria-label': '删除' },
    [el('span', { text: '✕' })]);
  delBtn.addEventListener('click', async () => {
    const ok = await confirmModal({ title: '删除指标', message: '确定删除该条指标结果吗？', okText: '删除', danger: true });
    if (!ok) return;
    try {
      await labApi.remove(lab.id);
      toastOk('指标已删除');
      if (typeof onDone === 'function') await onDone();
    } catch (e) {
      toastError((e && e.message) || '删除失败');
    }
  });
  acts.appendChild(delBtn);

  if (Number(lab.confirmed) !== 1) {
    const confirmBtn = el('button', { class: 'mrd-arow__act mrd-arow__act--ok', type: 'button', title: '确认', 'aria-label': '确认' },
      [el('span', { text: '✓' })]);
    confirmBtn.addEventListener('click', async () => {
      try {
        await labApi.confirm(lab.id);
        toastOk('已确认');
        if (typeof onDone === 'function') await onDone();
      } catch (e) {
        toastError((e && e.message) || '操作失败');
      }
    });
    acts.appendChild(confirmBtn);
  }
  return acts;
}

/* ------------------------------ 编辑病历弹窗（对齐桌面 P07 字段） ------------------------------ */

function openRecordEditModal(record, onDone) {
  const titleIn = el('input', { class: 'fh-input', name: 'title', type: 'text', placeholder: '标题（必填）', value: record.title || '' });
  const catIn = el('select', { class: 'fh-select', name: 'category' },
    CATEGORIES.map((c) => el('option', { value: c, text: c })));
  catIn.value = CATEGORIES.includes(record.category) ? record.category : '其他';
  const visitIn = el('input', { class: 'fh-input', name: 'visit_date', type: 'date', value: date(record.visit_date) || '' });
  const hospIn = el('input', { class: 'fh-input', name: 'hospital', type: 'text', placeholder: '机构', value: record.hospital || '' });
  const deptIn = el('input', { class: 'fh-input', name: 'department', type: 'text', placeholder: '科室', value: record.department || '' });
  const doctorIn = el('input', { class: 'fh-input', name: 'doctor', type: 'text', placeholder: '医生', value: record.doctor || '' });
  const nextIn = el('input', { class: 'fh-input', name: 'next_visit_date', type: 'date', value: date(record.next_visit_date) || '' });
  const diagIn = el('textarea', { class: 'fh-textarea mrd-textarea--long', name: 'diagnosis', placeholder: '诊断 / 结论（每行一条）' });
  diagIn.value = record.diagnosis || '';
  const findIn = el('textarea', { class: 'fh-textarea mrd-textarea--long', name: 'findings', placeholder: '报告原文 / 检查所见' });
  findIn.value = record.findings || '';
  const notesIn = el('textarea', { class: 'fh-textarea mrd-textarea--long', name: 'notes', placeholder: '备注' });
  notesIn.value = record.notes || '';
  const err = el('div', { class: 'fh-error', text: '' });

  const body = el('div', { class: 'mrd-form' }, [
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '标题' }), titleIn]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '分类' }), catIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '就诊日期' }), visitIn]),
    ]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '机构' }), hospIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '科室' }), deptIn]),
    ]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '医生' }), doctorIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '复诊日期' }), nextIn]),
    ]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '诊断 / 结论' }), diagIn]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '报告原文 / 检查所见' }), findIn]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '备注' }), notesIn]),
    err,
  ]);

  const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
  const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
  const modal = openModal({
    title: '编辑病历',
    body,
    width: 358,
    className: 'mrd-modal mrd-modal--edit',
    foot: el('div', { class: 'mrd-modal__foot' }, [cancel, ok]),
  });
  cancel.addEventListener('click', () => modal.close('cancel'));

  let busy = false;
  const submit = async () => {
    if (busy) return;
    const title = String(titleIn.value || '').trim();
    if (!title) { err.textContent = '请填写标题'; titleIn.focus(); return; }
    const payload = {
      title,
      category: catIn.value,
      visit_date: visitIn.value || '',
      hospital: String(hospIn.value || '').trim(),
      department: String(deptIn.value || '').trim(),
      doctor: String(doctorIn.value || '').trim(),
      next_visit_date: nextIn.value || '',
      diagnosis: String(diagIn.value || '').trim(),
      findings: String(findIn.value || '').trim(),
      notes: String(notesIn.value || '').trim(),
    };
    busy = true;
    ok.disabled = true;
    err.textContent = '';
    try {
      await recordsApi.update(record.id, payload);
      modal.close('ok');
      toastOk('病历已保存');
      if (typeof onDone === 'function') await onDone();
    } catch (e) {
      err.textContent = (e && e.message) || '保存失败';
      ok.disabled = false;
      busy = false;
    }
  };
  ok.addEventListener('click', submit);
  return modal;
}

/* ------------------------------ 记一笔费用弹窗（对齐 POST /api/costs 入参） ------------------------------ */

function openCostModal(record, onDone) {
  const itemIn = el('input', { class: 'fh-input', name: 'item', type: 'text', placeholder: '项目（如：心内科门诊）' });
  const catIn = el('select', { class: 'fh-select', name: 'category' },
    COST_CATEGORIES.map((c) => el('option', { value: c, text: c })));
  const dateIn = el('input', { class: 'fh-input', name: 'pay_date', type: 'date' });
  dateIn.value = todayStr();
  const hospIn = el('input', { class: 'fh-input', name: 'hospital', type: 'text', placeholder: '机构（选填）' });
  const totalIn = el('input', { class: 'fh-input', name: 'amount_total', type: 'number', min: '0', step: '0.01', placeholder: '0.00' });
  const insIn = el('input', { class: 'fh-input', name: 'amount_insurance', type: 'number', min: '0', step: '0.01', placeholder: '0.00' });
  const selfIn = el('input', { class: 'fh-input', name: 'amount_self', type: 'number', min: '0', step: '0.01', placeholder: '0.00' });
  const err = el('div', { class: 'fh-error', text: '' });

  // 总额 / 医保 变化时自动回填自付（同 m-costs 记账弹窗口径），自付仍可手工改后再校验
  const syncSelf = () => {
    const t = Number(totalIn.value || 0);
    const i = Number(insIn.value || 0);
    if (!Number.isFinite(t) || !Number.isFinite(i)) return;
    selfIn.value = String(Math.round(Math.max(0, t - i) * 100) / 100);
  };
  totalIn.addEventListener('input', syncSelf);
  insIn.addEventListener('input', syncSelf);

  const body = el('div', { class: 'mrd-form' }, [
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '项目（必填）' }), itemIn]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '类别' }), catIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '日期' }), dateIn]),
    ]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '机构' }), hospIn]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '总额（必填）' }), totalIn]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '医保支付' }), insIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '自付' }), selfIn]),
    ]),
    err,
  ]);

  const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
  const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
  const modal = openModal({
    title: '记一笔费用',
    body,
    width: 358,
    className: 'mrd-modal mrd-modal--cost',
    foot: el('div', { class: 'mrd-modal__foot' }, [cancel, ok]),
  });
  cancel.addEventListener('click', () => modal.close('cancel'));

  let busy = false;
  const fail = (msg, focusEl) => {
    err.textContent = msg;
    if (focusEl) focusEl.focus();
  };
  const submit = async () => {
    if (busy) return;
    const item = String(itemIn.value || '').trim();
    if (!item) { fail('请填写项目', itemIn); return; }
    if (String(totalIn.value || '').trim() === '') { fail('请填写总额', totalIn); return; }
    const total = Number(totalIn.value);
    const ins = Number(insIn.value || 0);
    const self = Number(selfIn.value || 0);
    if (!Number.isFinite(total) || total < 0) { fail('总额需为不小于 0 的数字', totalIn); return; }
    if (!Number.isFinite(ins) || ins < 0) { fail('医保支付需为不小于 0 的数字', insIn); return; }
    if (!Number.isFinite(self) || self < 0) { fail('自付需为不小于 0 的数字', selfIn); return; }
    if (Math.abs(total - ins - self) > 0.011) { fail('总额需等于医保支付 + 自付', selfIn); return; }
    if (!Number.isFinite(Number(record.member_id)) || !Number(record.member_id)) { fail('病历缺少成员信息，无法记费用'); return; }
    const payload = {
      member_id: Number(record.member_id),
      record_id: Number(record.id),
      pay_date: dateIn.value || '',
      hospital: String(hospIn.value || '').trim(),
      item,
      category: catIn.value,
      amount_total: total,
      amount_insurance: ins,
      amount_self: self,
    };
    busy = true;
    ok.disabled = true;
    err.textContent = '';
    try {
      await costsApi.create(payload);
      modal.close('ok');
      toastOk('费用已记入');
      if (typeof onDone === 'function') await onDone();
    } catch (e) {
      err.textContent = (e && e.message) || '保存失败';
      ok.disabled = false;
      busy = false;
    }
  };
  ok.addEventListener('click', submit);
  return modal;
}

/**
 * @param {{hash:string, params:{id:string}, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-record.css');

  const navigate = (ctx && typeof ctx.navigate === 'function') ? ctx.navigate : (h) => { location.hash = h; };
  const root = el('div', { class: 'm-record' });
  const id = String((ctx && ctx.params && ctx.params.id) || '').trim();
  const hash = String((ctx && ctx.hash) || '');

  if (!id) {
    root.appendChild(errorPanel('缺少病历编号', '地址里没有病历编号，请从档案列表进入。', hash));
    return root;
  }

  let detail = null;
  try {
    detail = await recordsApi.get(encodeURIComponent(id));
  } catch (e) {
    if (e && e.status === 404) {
      root.appendChild(errorPanel('病历不存在', `未找到病历 #${id}，可能已被删除或链接有误。`, hash));
    } else {
      console.warn('[m-record] 病历详情加载失败：', e && e.message);
      root.appendChild(errorPanel('病历加载失败', (e && e.message) || '未知错误', hash));
    }
    return root;
  }

  let record = (detail && detail.record) || {};
  let files = Array.isArray(detail && detail.files) ? detail.files : [];
  let labs = Array.isArray(detail && detail.lab_results) ? detail.lab_results : [];
  let costs = Array.isArray(detail && detail.costs) ? detail.costs : [];

  /* 指标显示名（同 P07：取 lab-results 的 indicator_name） */
  const nameById = new Map();
  try {
    const all = await labApi.list({ limit: 1000 });
    for (const l of (Array.isArray(all) ? all : [])) {
      if (l && l.indicator_id && l.indicator_name) nameById.set(Number(l.indicator_id), l.indicator_name);
    }
  } catch (e) {
    console.warn('[m-record] 指标名称映射加载失败：', e && e.message);
  }

  let indOpen = false;
  /**
   * 写入口门控（统一用 store.canWriteRecord，不另写 acl 规则）：
   * 状态切换 / 指标行编辑·删除·确认 / 编辑·记费用 / 删除病历 = PUT·DELETE /api/records/:id 与
   * /api/lab-results/:id → 后端 acl.requireWrite({member_id, record_id})；不可写（viewer / 只读授权 / perms 未加载）
   * 一律不渲染写入口，只保留查看、下载与原文。
   * AI 解读：仅 viewer 只读角色不展示（会话页另有自己的只读门控）。
   */
  const role = (ctx && (ctx.role || (ctx.user && ctx.user.role))) || getRole() || '';
  const canUseAi = role !== 'viewer';

  async function reload() {
    try {
      const d = await recordsApi.get(encodeURIComponent(id));
      record = (d && d.record) || {};
      files = Array.isArray(d && d.files) ? d.files : [];
      labs = Array.isArray(d && d.lab_results) ? d.lab_results : [];
      costs = Array.isArray(d && d.costs) ? d.costs : [];
    } catch (e) {
      console.warn('[m-record] 重新加载失败：', e && e.message);
    }
    paint();
  }

  function paint() {
    root.textContent = '';
    const verified = Number(record.verified) === 1;
    // per paint 重新求值：reload() 后 record 已刷新
    const canWrite = canWriteRecord(record);

    /* ---------- 头部 ---------- */
    const backBtn = el('button', { class: 'mrd-back', type: 'button', 'aria-label': '返回', html: BACK_SVG });
    backBtn.addEventListener('click', () => navigate('#/records'));
    root.appendChild(backBtn);
    root.appendChild(el('div', { class: 'mrd-title', text: record.title || '未命名病历', title: record.title || '' }));

    /* ---------- 页头卡 [14,88,362,40] ---------- */
    const subParts = [record.member_name || DASH, record.hospital || DASH, date(record.visit_date) || DASH];
    const statusLabel = verified ? '已核对' : '待核对';
    const statusTitle = verified ? '点击转回待核对' : '点击标记已核对';
    const statusCls = `mrd-head__status${verified ? ' is-ok' : ' is-warn'}`;
    // 写入口门控：状态切换 = records.verify / records.update（acl.requireWrite）→ 不可写时仅展示状态文字
    const statusBtn = canWrite
      ? el('button', { class: statusCls, type: 'button', title: statusTitle }, [el('span', { text: statusLabel })])
      : el('span', { class: statusCls, title: statusLabel }, [el('span', { text: statusLabel })]);
    if (canWrite) {
      statusBtn.addEventListener('click', async () => {
        try {
          if (verified) await recordsApi.update(record.id, { verified: 0 });
          else await recordsApi.verify(record.id, []);
          toastOk(verified ? '已转回待核对' : '已核对');
          await reload();
        } catch (e) {
          toastError((e && e.message) || '操作失败');
        }
      });
    }
    root.appendChild(el('div', { class: 'mrd-head', 'data-name': '页头卡' }, [
      el('span', { class: 'mrd-head__sub', text: subParts.join(' · ') }),
      statusBtn,
      el('span', { class: 'mrd-head__cat', text: categoryShort(record.category) }),
    ]));

    /* ---------- 结论卡 [14,138,362,114] ---------- */
    const dxLines = String(record.diagnosis || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const rawText = String(record.findings || record.notes || '').trim();
    const showLines = dxLines.length ? dxLines : String(rawText || '暂无结论与原文').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const dxCard = el('div', { class: 'mrd-card mrd-card--dx', 'data-name': '结论卡' }, [
      el('div', { class: 'mrd-card__t', text: dxLines.length ? '结论（医生书面意见）' : '原文（报告发现）' }),
    ]);
    // 结论行改为流式排布 + 自动换行（长结论完整可读，超出卡高时区域内滚动，不再单行裁切）
    const dxBox = el('div', { class: 'mrd-dxbox' });
    showLines.forEach((line) => {
      dxBox.appendChild(el('div', { class: 'mrd-dx', text: line, title: line }));
    });
    dxCard.appendChild(dxBox);
    root.appendChild(dxCard);

    /* ---------- 异常指标卡 [14,262,362,165] ---------- */
    const abnormalAll = labs.filter((l) => l.flag && l.flag !== 'normal');
    const otherLabs = labs.filter((l) => !(l.flag && l.flag !== 'normal'));
    const orderedLabs = [...abnormalAll, ...otherLabs];
    const shownLabs = indOpen ? orderedLabs : abnormalAll.slice(0, 4);
    const firstIndId = (abnormalAll.find((l) => l.indicator_id) || {}).indicator_id;
    const trendHref = firstIndId ? `#/indicators/${firstIndId}/trend` : '#/indicators';
    const abnCard = el('div', { class: 'mrd-card mrd-card--abn', 'data-name': '异常指标卡' }, [
      el('div', { class: 'mrd-card__t', text: `异常指标（${abnormalAll.length} / ${labs.length}）` }),
    ]);
    const expandBtn = el('button', { class: 'mrd-card__more', type: 'button', text: indOpen ? '收起 ▴' : `全部 ${labs.length}` });
    expandBtn.addEventListener('click', () => { indOpen = !indOpen; paint(); });
    abnCard.appendChild(expandBtn);
    abnCard.appendChild(el('a', { class: 'mrd-card__more mrd-card__more--trend', href: trendHref, text: '趋势 ›' }));

    const body = el('div', { class: `mrd-labs__body${indOpen ? ' is-open' : ''}` });
    if (!orderedLabs.length) {
      body.appendChild(el('div', { class: 'mrd-empty', text: '本次报告无指标' }));
    }
    shownLabs.forEach((l, i) => {
      const nm = (l.indicator_id && nameById.get(Number(l.indicator_id))) || l.indicator_raw || '未命名指标';
      const val = `${labValueText(l)}${l.unit ? ` ${l.unit}` : ''}`;
      const danger = l.flag === 'high' || l.flag === 'low';
      body.appendChild(el('div', {
        class: `mrd-arow${indOpen ? ' is-flow' : ''}`,
        style: indOpen ? {} : { top: `${40 + i * 32}px` },
      }, [
        el('span', { class: 'mrd-arow__n', text: nm, title: nm }),
        el('span', { class: `mrd-arow__v${danger ? '' : ' is-normal'}`, text: val }),
        el('span', { class: 'mrd-arow__r', text: `参考 ${refRange(l)}` }),
        // 写入口门控：指标行 编辑 / 删除 / 确认 = /api/lab-results/:id（acl.requireWrite）→ 不可写时不渲染操作簇
        canWrite ? labActionCluster(l, reload) : null,
      ]));
    });
    abnCard.appendChild(body);
    root.appendChild(abnCard);

    /* ---------- 操作卡：原件 [14,437,362,51] + 下载/上传按钮 ---------- */
    // 多份原件时展示最新一份（ORDER BY id，最后一份 = 最近上传）
    const f0 = files.length ? files[files.length - 1] : null;
    let uploadInput = null;
    let uploadBtn = null;
    const uploadFile = async (file) => {
      if (!file || !uploadBtn) return;
      const label = uploadBtn.textContent;
      uploadBtn.disabled = true;
      uploadBtn.textContent = '上传中…';
      try {
        // POST /api/upload 直接接受 record_id 并把 files.record_id 写成当前病历
        await filesApi.upload(file, {
          member_id: Number(record.member_id),
          record_id: Number(record.id),
          doc_kind: '其他',
        });
        toastOk('原件已上传');
        await reload();
      } catch (e) {
        toastError((e && e.message) || '原件上传失败');
        if (uploadBtn) { uploadBtn.disabled = false; uploadBtn.textContent = label; }
      }
    };
    if (canWrite) {
      uploadInput = el('input', {
        class: 'mrd-upload__input',
        type: 'file',
        accept: '.pdf,.png,.jpg,.jpeg,.webp,.gif,.bmp,.txt,.doc,.docx,.xls,.xlsx,image/*,application/pdf',
        'aria-hidden': 'true',
        style: { display: 'none' },
      });
      uploadInput.addEventListener('change', () => {
        const picked = uploadInput.files && uploadInput.files[0];
        uploadInput.value = '';
        if (picked) uploadFile(picked);
      });
    }

    const fileActs = el('div', { class: 'mrd-file__acts' });
    if (f0) {
      fileActs.appendChild(el('a', {
        class: 'mrd-file__dl',
        href: `/api/file/${f0.id}?download=1`,
        download: (f0.original_name || ''),
        text: '下载',
        title: '下载原件',
      }));
    }
    if (canWrite) {
      uploadBtn = el('button', {
        class: 'mrd-file__up',
        type: 'button',
        text: '上传原件',
        title: f0 ? '上传原件（追加到本病历）' : '上传原件',
      });
      uploadBtn.addEventListener('click', () => {
        if (uploadBtn.disabled) return;
        if (uploadInput) uploadInput.click();
      });
      fileActs.appendChild(uploadBtn);
    }
    const fileCardCls = `mrd-card mrd-card--file${fileActs.childNodes.length ? ' has-acts' : ''}`;
    const fileStatus = f0
      ? `${bytes(f0.size)} · 共 ${files.length} 份${f0.sha256 ? ' · SHA-256 已校验' : ''}`
      : (canWrite ? '暂无原件，可点右侧上传' : '暂无原件附件');
    root.appendChild(el('div', { class: fileCardCls, 'data-name': '原件卡' }, [
      el('span', { class: 'mrd-fileico', 'aria-hidden': 'true', html: DOC_SVG }),
      el('span', { class: 'mrd-file__n', text: f0 ? (f0.original_name || '未命名原件') : '暂无原件附件', title: f0 ? (f0.original_name || '') : '' }),
      el('span', { class: 'mrd-file__s', text: fileStatus, title: fileStatus }),
      fileActs,
    ]));
    if (uploadInput) root.appendChild(uploadInput);

    /* ---------- 底部两按钮 ---------- */
    if (canUseAi) {
      const aiBtn = el('button', { class: 'mrd-btn mrd-btn--ai', type: 'button', text: 'AI 解读' });
      aiBtn.addEventListener('click', () => navigate(`#/consult?record_id=${record.id || ''}&member_id=${record.member_id || ''}`));
      root.appendChild(aiBtn);
    }
    // 写入口门控：编辑按钮按 canWriteRecord（只读账号不渲染）
    if (canWrite) {
      const editBtn = el('button', { class: 'mrd-btn mrd-btn--edit', type: 'button', text: '编辑' });
      editBtn.addEventListener('click', () => openRecordEditModal(record, reload));
      root.appendChild(editBtn);
    }

    /* ---------- 关联费用（流内，记一笔费用入口，仅可写渲染） ---------- */
    const costCard = el('div', { class: 'mrd-raw mrd-costs', 'data-name': '关联费用' }, [
      el('div', { class: 'mrd-costs__head' }, [
        el('span', { class: 'mrd-raw__t', text: `关联费用（${costs.length}）` }),
        canWrite ? el('button', {
          class: 'mrd-costs__add', type: 'button', text: '记一笔费用',
          onClick: () => openCostModal(record, reload),
        }) : null,
      ]),
    ]);
    costs.forEach((c) => {
      const metaBits = [date(c.pay_date) || DASH, c.category || ''].filter(Boolean).join(' · ');
      costCard.appendChild(el('div', { class: 'mrd-cost' }, [
        el('span', { class: 'mrd-cost__n', text: c.item || '未命名费用', title: c.item || '' }),
        el('span', { class: 'mrd-cost__m', text: metaBits }),
        el('span', { class: 'mrd-cost__v', text: money(c.amount_total, { decimals: Number.isInteger(Number(c.amount_total)) ? 0 : 2 }) }),
      ]));
    });
    if (!costs.length) costCard.appendChild(el('div', { class: 'mrd-empty mrd-empty--flow', text: '暂无关联费用' }));

    /* ---------- 原文摘录（流内，基线 y>540 为空白区） ---------- */
    const rawBits = [];
    if (record.findings) rawBits.push(`发现：${record.findings}`);
    if (record.treatment) rawBits.push(`处理：${record.treatment}`);
    if (record.notes) rawBits.push(`备注：${record.notes}`);
    root.appendChild(el('div', { class: 'mrd-flow' }, [
      // 写入口门控：DELETE /api/records/:id = acl.requireWrite → 不可写记录不渲染「删除病历」
      canWrite ? el('button', {
        class: 'mrd-flow__del', type: 'button', text: '删除病历',
        onClick: async () => {
          if (await deleteRecordFlow(record, labs.length)) navigate('#/records');
        },
      }) : null,
      costCard,
      el('div', { class: 'mrd-raw' }, [
        el('div', { class: 'mrd-raw__t', text: '报告原文（可溯源）' }),
        el('div', { class: 'mrd-raw__b', text: rawBits.length ? rawBits.join('\n') : '该病历暂无原文摘录' }),
      ]),
    ]));
  }

  paint();
  return root;
}

export default { render };
