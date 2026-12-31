/**
 * P07 病历详情（#/records/:id）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791。
 *
 * 口径（m3-2 设计决议 §2）：
 *   - 数据：GET /api/records/:id → {record, files, lab_results, costs}；
 *     另取 GET /api/lab-results?limit=1000 用于「趋势」列：该指标最近 3 个 confirmed=1 且 record_verified=1 的点
 *     （聚合口径复用 p09-indicators.js 导出的 labVerifiedOk，与指标库表格 / 后端趋势接口一致）；
 *     本病历 lab_results（明细指标表）为明细展示，**不过滤** verified/confirmed，仅标注状态。
 *   - 头卡 mi：成员 / 日期 / 机构 / 分类（format.categoryShort）/ 状态（verified=1 → 已核对 --brand-dark，否则 待核对 --warn-text）。
 *   - 诊断结论：record.diagnosis 按行拆，最多 5 行；空则「暂无诊断记录」。
 *   - 异常指标表：lab_results 中 flag != 'normal' 的项，最多 4 行；趋势列用文本（不用 sparkline SVG）。
 *   - 原文：record.findings（无则 record.notes）；「对照原件 ∨」打开原件预览弹窗。
 *   - 关联费用：costs 前 2 行 + 合计（医保 / 自付）。
 *   - 附件：files 前 2 行；「下载」→ api.files.url(id, {download:true})。
 *   - 三按钮：「AI 解读」→ #/consult?record_id=<id>；「打印带给医生」→ window.print()；「编辑」→ 编辑弹窗（PUT /api/records/:id）。
 *   - 打印：paint() 末尾另建 **专用打印 DOM**（div.p07-print，屏幕 display:none，由 el()+textContent 构建，无 innerHTML）；
 *     print.css 在 @media print 隐藏屏幕卡片（.p07-hero / .p07-card）并显示 .p07-print。
 *     打印结构（A4 单栏）：标题+基本信息 → 诊断/结论 → 异常指标表（指标/结果/单位/参考范围/标记）→
 *     报告原文/检查所见（可跨页）→ 关联费用 → 备注；**不输出附件区块与附件文件名**，不输出按钮/徽标等交互元素。
 *   - 第四按钮「删除病历」→ confirmModal(danger) + DELETE /api/records/:id（见 deleteRecordFlow）；
 *     viewer 只读角色（后端 requireWrite 必 403）不渲染入口，位置取头卡空白区 left 803（不改动原三按钮几何）。
 *   - P07 无 action 热区（11 个侧栏 nav 由外壳提供）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { records as recordsApi, lab as labApi, files as filesApi } from '../api.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toastOk, toastError } from '../components/toast.js';
import { money, date, numTrim, bytes, categoryShort } from '../format.js';
// 统计/趋势/聚合类统一口径（confirmed=1 且 record_verified=1）：复用 p09 唯一实现，见其 labVerifiedOk 注释
import { labVerifiedOk } from './p09-indicators.js';
import store from '../store.js';

const CATEGORIES = ['就诊记录', '检查报告', '化验', '诊断分析', '用药记录', '手术记录', '疫苗接种', '体检报告', '其他', '保险文件'];

const LAB_FLAGS = [
  { v: 'normal', t: '正常' },
  { v: 'high', t: '偏高' },
  { v: 'low', t: '偏低' },
  { v: 'abnormal_text', t: '异常文字' },
];

/** 数值可解析为数字 → value_num；否则 → value_text */
function splitLabValue(text) {
  const s = String(text || '').trim();
  if (s === '') return { value_num: null, value_text: '' };
  const n = Number(s);
  if (Number.isFinite(n)) return { value_num: n, value_text: '' };
  return { value_num: null, value_text: s };
}

const FILE_SVG = '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">'
  + '<path d="M5.5 2.6h7.3L17.5 7v12.4h-12V2.6Z" stroke="#5C7480" stroke-width="1.4" stroke-linejoin="round"/>'
  + '<path d="M12.6 2.8v4.4h4.6" stroke="#5C7480" stroke-width="1.4" stroke-linejoin="round"/></svg>';

const DASH = '—';

function moneyAuto(v, opts = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DASH;
  return money(n, { ...opts, decimals: Number.isInteger(n) ? 0 : 1 });
}

function labValueText(l) {
  if (l.value_num !== null && l.value_num !== undefined && l.value_num !== '') return numTrim(l.value_num);
  const t = String(l.value_text || '').trim();
  return t || DASH;
}

function refRange(l) {
  const low = l.ref_low;
  const high = l.ref_high;
  const hasLow = low !== null && low !== undefined && low !== '';
  const hasHigh = high !== null && high !== undefined && high !== '';
  if (hasLow && Number(low) > 0 && hasHigh) return `${numTrim(low)} - ${numTrim(high)}`;
  if (hasHigh) return `< ${numTrim(high)}`;
  if (hasLow && Number(low) > 0) return `> ${numTrim(low)}`;
  if (l.ref_text) return String(l.ref_text);
  return DASH;
}

/** 趋势：该指标最近 3 个 confirmed=1 且 record_verified=1 点 → 「2026:412 → 2026:436 → 2026:458 ↑」 */
function trendText(points) {
  if (!points || !points.length) return DASH;
  const parts = points.map((p) => {
    const y = p.date ? p.date.slice(0, 4) : DASH;
    const v = p.value !== null && p.value !== undefined && p.value !== ''
      ? numTrim(p.value)
      : String(p.valueText || DASH);
    return `${y}:${v}`;
  });
  let arrow = '';
  if (points.length >= 2) {
    const a = Number(points[points.length - 2].value);
    const b = Number(points[points.length - 1].value);
    if (Number.isFinite(a) && Number.isFinite(b)) arrow = b > a ? ' ↑' : (b < a ? ' ↓' : '');
  }
  return parts.join(' → ') + arrow;
}

function buildTrendMap(allLabs) {
  const g = new Map();
  for (const l of allLabs) {
    // 聚合口径：confirmed=1 且 record_verified=1（labVerifiedOk，同 P09 表格 / 趋势图 / P04 关键指标）
    if (Number(l.confirmed) !== 1 || !l.indicator_id || !labVerifiedOk(l)) continue;
    const k = Number(l.indicator_id);
    let arr = g.get(k);
    if (!arr) { arr = []; g.set(k, arr); }
    arr.push({ id: Number(l.id) || 0, date: date(l.report_date), value: l.value_num, valueText: l.value_text });
  }
  for (const [, arr] of g) {
    // 日期升序；同日按 lab id 升序（同一指标同日多条时保证趋势串稳定）
    arr.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
    arr.splice(0, Math.max(0, arr.length - 3));
  }
  return g;
}

/* ------------------------------ 原件预览弹窗 ------------------------------ */

function openOriginalModal(files) {
  const list = Array.isArray(files) ? files : [];
  const stage = el('div', { class: 'p07-orig__stage' });
  const body = el('div', { class: 'p07-orig' }, [stage]);
  if (list.length) {
    body.appendChild(el('div', { class: 'p07-orig__list' }, list.map((f) => el('a', {
      class: 'p07-orig__item',
      href: filesApi.url(f.id),
      target: '_blank',
      rel: 'noopener',
    }, [el('span', { text: f.original_name || `附件 #${f.id}` })]))));
  }
  openModal({ title: '对照原件', body, width: 560 });

  const first = list[0];
  if (!first) {
    stage.appendChild(el('div', { class: 'p07-orig__msg', text: '该病历暂无附件原件' }));
    return;
  }
  const mime = String(first.mime_type || '');
  const name = String(first.original_name || '');
  if (mime.startsWith('image/')) {
    stage.appendChild(el('img', {
      class: 'p07-orig__img',
      src: filesApi.url(first.id),
      alt: name || '原件预览',
    }));
    return;
  }
  if (mime.includes('pdf') || /\.pdf$/i.test(name)) {
    const msg = el('div', { class: 'p07-orig__msg', text: '正在渲染原件…' });
    const canvas = el('canvas', { class: 'p07-orig__canvas' });
    stage.appendChild(msg);
    stage.appendChild(canvas);
    (async () => {
      try {
        const pdf = await import('../pdf.js');
        const doc = await pdf.openPdf(filesApi.url(first.id));
        await pdf.renderPage(canvas, doc, 1, { scale: 1 });
        canvas.style.width = '480px';
        canvas.style.height = 'auto';
        msg.remove();
        await pdf.closePdf(doc);
      } catch (e) {
        msg.textContent = `原件预览失败：${(e && e.message) || '未知错误'}`;
        console.warn('[p07] 原件预览失败：', e && e.message);
      }
    })();
    return;
  }
  stage.appendChild(el('div', { class: 'p07-orig__msg', text: '该附件类型暂不支持在线预览，请直接下载查看' }));
}

/* ------------------------------ 指标编辑弹窗 ------------------------------ */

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

  const body = el('div', { class: 'p07-form' }, [
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '指标名称' }), nameIn]),
    el('div', { class: 'p07-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '结果' }), valueIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '单位' }), unitIn]),
    ]),
    el('div', { class: 'p07-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考下限' }), lowIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考上限' }), highIn]),
    ]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考范围（文字）' }), refTextIn]),
    el('div', { class: 'p07-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '标记' }), flagSel]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '报告日期' }), dateIn]),
    ]),
    err,
  ]);

  const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
  const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
  const modal = openModal({
    title: '编辑指标', body, width: 520,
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

/** 指标行操作：编辑 / 删除 / 单独确认（confirmed=0 才显示确认） */
function labActionCluster(lab, onDone) {
  const acts = el('div', { class: 'p07-labacts' });
  const editBtn = el('button', { class: 'p07-labacts__btn', type: 'button', text: '编辑' });
  editBtn.addEventListener('click', () => openLabEditModal(lab, onDone));
  acts.appendChild(editBtn);

  const delBtn = el('button', { class: 'p07-labacts__btn p07-labacts__btn--danger', type: 'button', text: '删除' });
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
    const confirmBtn = el('button', { class: 'p07-labacts__btn p07-labacts__btn--ok', type: 'button', text: '确认' });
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

/* ------------------------------ 编辑病历弹窗 ------------------------------ */

function openEditModal(record, onDone) {
  const mkInput = (name, value, placeholder = '') => el('input', {
    class: 'fh-input', name, type: 'text', placeholder, value: value || '',
  });
  const titleIn = mkInput('title', record.title, '标题（必填）');
  const catIn = el('select', { class: 'fh-select', name: 'category' },
    CATEGORIES.map((c) => el('option', { value: c, text: c })));
  catIn.value = CATEGORIES.includes(record.category) ? record.category : '其他';
  const visitIn = el('input', { class: 'fh-input', name: 'visit_date', type: 'date', value: date(record.visit_date) || '' });
  const hospIn = mkInput('hospital', record.hospital, '机构');
  const deptIn = mkInput('department', record.department, '科室');
  const doctorIn = mkInput('doctor', record.doctor, '医生');
  const nextIn = el('input', { class: 'fh-input', name: 'next_visit_date', type: 'date', value: date(record.next_visit_date) || '' });
  const diagIn = el('textarea', { class: 'fh-textarea p07-textarea--long', name: 'diagnosis', placeholder: '诊断 / 结论（每行一条）' });
  diagIn.value = record.diagnosis || '';
  const findIn = el('textarea', { class: 'fh-textarea p07-textarea--long', name: 'findings', placeholder: '报告原文 / 检查所见' });
  findIn.value = record.findings || '';
  const notesIn = el('textarea', { class: 'fh-textarea p07-textarea--long', name: 'notes', placeholder: '备注' });
  notesIn.value = record.notes || '';
  const err = el('div', { class: 'fh-error', text: '' });

  const body = el('div', { class: 'p07-form' }, [
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '标题' }), titleIn]),
    el('div', { class: 'p07-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '分类' }), catIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '就诊日期' }), visitIn]),
    ]),
    el('div', { class: 'p07-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '机构' }), hospIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '科室' }), deptIn]),
    ]),
    el('div', { class: 'p07-form__row' }, [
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
    title: '编辑病历', body, width: 520, className: 'p07-modal p07-modal--edit',
    foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
  });
  cancel.addEventListener('click', () => modal.close('cancel'));

  let busy = false;
  const submit = async () => {
    if (busy) return;
    const title = String(titleIn.value || '').trim();
    if (!title) { err.textContent = '请填写标题'; titleIn.focus(); return; }
    busy = true;
    ok.disabled = true;
    err.textContent = '';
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

/**
 * 删除病历（P07 桌面 + m-record 移动共用入口逻辑）。
 * 后端 DELETE /api/records/:id（acl.requireWrite）的副作用（已核实 src/routes/records.js）：
 *   - lab_results.record_id ON DELETE CASCADE → 该病历下指标一并删除；
 *   - files.record_id / costs.record_id ON DELETE SET NULL → **附件原件保留在磁盘**，费用记录保留但解除关联；
 *   - FTS 清理 + 审计。
 * 文案必须讲清上述三件事 + 不可恢复（m3 文案决议）。
 * @param {{id:number|string, title?:string}} record
 * @param {number} labCount 该病历下的指标条数（用于文案）
 * @returns {Promise<boolean>} true = 已删除（调用方决定跳转），false = 取消或失败
 */
export async function deleteRecordFlow(record, labCount = 0) {
  const name = String((record && record.title) || '未命名病历');
  const yes = await confirmModal({
    title: '删除病历',
    message: `将删除「${name}」及其下 ${labCount} 项指标（一并删除）。`
      + '附件原件保留（仅解除关联，不删除磁盘文件），费用记录保留但解除关联。删除后不可恢复。',
    okText: '删除',
    danger: true,
  });
  if (!yes) return false;
  try {
    await recordsApi.remove(record.id);
    toastOk('病历已删除');
    return true;
  } catch (e) {
    console.warn('[p07] 删除病历失败：', e && e.message);
    toastError((e && e.message) || '删除失败');
    return false;
  }
}

/* ------------------------------ 打印专用 DOM ------------------------------ */

/**
 * flag → 中文标记（打印表「标记」列，复用 LAB_FLAGS 唯一口径）。
 */
function flagLabel(flag) {
  const hit = LAB_FLAGS.find((f) => f.v === flag);
  return hit ? hit.t : DASH;
}

/** 打印分区：小标题 + 内容节点（标题与首行不孤立由 print.css 的 break-after 保证） */
function printSection(title, nodes, extraClass = '') {
  const sec = el('div', { class: `p07-print__sec${extraClass ? ` ${extraClass}` : ''}` }, [
    el('div', { class: 'p07-print__h', text: title }),
  ]);
  for (const n of nodes) if (n) sec.appendChild(n);
  return sec;
}

/**
 * 构建打印专用 DOM（A4 单栏顺序流）。
 *   - 屏幕上 `.p07-print{display:none}`，`@media print` 由 print.css 显示；
 *   - 内容全部用 el() + textContent 构建（**无 innerHTML**，CSP 友好）；
 *   - **不输出附件区块 / 附件文件名**，也不输出按钮、状态徽标等交互元素。
 * @param {object} record 病历
 * @param {{labs: Array, abnormalAll: Array, costs: Array, labName: Function}} data 派生数据
 * @returns {HTMLElement}
 */
function buildPrintSheet(record, data) {
  const labs = Array.isArray(data.labs) ? data.labs : [];
  const abnormalAll = Array.isArray(data.abnormalAll) ? data.abnormalAll : [];
  const costsList = Array.isArray(data.costs) ? data.costs : [];
  const labName = typeof data.labName === 'function' ? data.labName : ((l) => l.indicator_raw || '未命名指标');

  const sheet = el('div', { class: 'p07-print' });
  sheet.appendChild(el('div', { class: 'p07-print__title', text: '病历详情' }));
  if (record.title) sheet.appendChild(el('div', { class: 'p07-print__subtitle', text: String(record.title) }));

  /* 1) 基本信息（网格多列，单元格可换行） */
  const meta = el('div', { class: 'p07-print__meta' });
  [
    ['成员', record.member_name || DASH],
    ['就诊日期', date(record.visit_date) || DASH],
    ['机构', record.hospital || DASH],
    ['科室', record.department || DASH],
    ['医生', record.doctor || DASH],
    ['分类', String(record.category || DASH)],
    ['状态', Number(record.verified) === 1 ? '已核对' : '待核对'],
  ].forEach(([k, v]) => meta.appendChild(el('div', { class: 'p07-print__mi' }, [
    el('span', { class: 'p07-print__k', text: k }),
    el('span', { class: 'p07-print__v', text: String(v) }),
  ])));
  sheet.appendChild(meta);

  /* 2) 诊断 / 结论（全部条目，pre-wrap 完整换行；空则略过） */
  const dxAll = String(record.diagnosis || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (dxAll.length) {
    sheet.appendChild(printSection('诊断 / 结论', [
      el('div', { class: 'p07-print__text', text: dxAll.join('\n') }),
    ]));
  }

  /* 3) 指标表：优先异常项，无异常则打印全部指标（列：指标/结果/单位/参考范围/标记） */
  const rows = abnormalAll.length ? abnormalAll : labs;
  if (rows.length) {
    const table = el('table', { class: 'p07-print__table' }, [
      el('thead', {}, [el('tr', {}, ['指标', '结果', '单位', '参考范围', '标记'].map((h) => el('th', { text: h })))]),
      el('tbody', {}, rows.map((l) => el('tr', {}, [
        el('td', { class: 'p07-print__cell-name', text: labName(l) }),
        el('td', { class: 'p07-print__cell-num', text: labValueText(l) }),
        el('td', { text: l.unit || DASH }),
        el('td', { text: refRange(l) }),
        el('td', { text: flagLabel(l.flag) }),
      ]))),
    ]);
    sheet.appendChild(printSection(
      abnormalAll.length ? `异常指标（${abnormalAll.length}）` : `检查指标（${rows.length}）`,
      [table],
    ));
  }

  /* 4) 报告原文 / 检查所见（长内容允许跨页 → --long 取消 break-inside: avoid） */
  const findings = String(record.findings || '').trim();
  if (findings) {
    sheet.appendChild(printSection('报告原文 / 检查所见', [
      el('div', { class: 'p07-print__text', text: findings }),
    ], 'p07-print__sec--long'));
  }

  /* 5) 关联费用（小表 + 合计行；无费用略过） */
  if (costsList.length) {
    const sumOf = (key) => costsList.reduce((a, c) => a + Number(c[key] || 0), 0);
    const ctable = el('table', { class: 'p07-print__table p07-print__table--cost' }, [
      el('thead', {}, [el('tr', {}, ['项目', '总额', '医保', '自付'].map((h) => el('th', { text: h })))]),
      el('tbody', {}, [
        ...costsList.map((c) => el('tr', {}, [
          el('td', { class: 'p07-print__cell-name', text: c.item || '未命名费用' }),
          el('td', { class: 'p07-print__cell-num', text: moneyAuto(c.amount_total) }),
          el('td', { class: 'p07-print__cell-num', text: moneyAuto(c.amount_insurance) }),
          el('td', { class: 'p07-print__cell-num', text: moneyAuto(c.amount_self) }),
        ])),
        el('tr', { class: 'p07-print__sumrow' }, [
          el('td', { text: '合计' }),
          el('td', { class: 'p07-print__cell-num', text: moneyAuto(sumOf('amount_total')) }),
          el('td', { class: 'p07-print__cell-num', text: moneyAuto(sumOf('amount_insurance')) }),
          el('td', { class: 'p07-print__cell-num', text: moneyAuto(sumOf('amount_self')) }),
        ]),
      ]),
    ]);
    sheet.appendChild(printSection('关联费用', [ctable]));
  }

  /* 6) 备注 */
  const notes = String(record.notes || '').trim();
  if (notes) sheet.appendChild(printSection('备注', [el('div', { class: 'p07-print__text', text: notes })]));

  // 明确不输出附件（files）区块：附件原件名对纸质读者无意义，原件可由「对照原件」在线查看
  return sheet;
}

/* ------------------------------ 页面 ------------------------------ */

function errorState(title, desc, code) {
  return el('div', { class: 'fh-todo' }, [
    el('div', { class: 'fh-todo__title', text: String(title || '') }),
    el('div', { class: 'fh-todo__desc', text: String(desc || '') }),
    el('div', { class: 'fh-todo__code', text: String(code || '') }),
  ]);
}

/**
 * @param {{hash:string, params:{id:string}, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p07-record'));

  const recId = Number(ctx.params && ctx.params.id);
  if (!recId) {
    return el('div', { class: 'p07' }, [errorState('病历不存在', '病历 id 非法', String(ctx.hash || ''))]);
  }

  const root = el('div', { class: 'p07' });
  let indOpen = false;
  /**
   * 写入口可见性（权限 P0 第二步）：全部按后端 perms 门控（store.canWriteRecord(record) →
   * 与后端 acl.canWrite 同口径的只读快照；未加载 perms / 只读授权 / viewer 一律不可写）。
   *   - 编辑 / 删除病历 / 状态切换 / 指标行（编辑/删除/确认）/ + 记一笔 / 管理附件：按 canWrite 逐项门控；
   *   - 「AI 解读」→ #/consult：POST /api/ai/consult 对 viewer 恒 403（src/routes/ai.js:939），仅 viewer 隐藏；
   *   - 「打印带给医生」「下载」「对照原件」属读操作，保留。
   */
  const role = (ctx && (ctx.role || (ctx.user && ctx.user.role))) || store.getRole() || '';
  const canOpenConsult = role !== 'viewer';

  async function paint() {
    const [detail, allLabs] = await Promise.all([
      recordsApi.get(recId),
      labApi.list({ limit: 1000 }).catch((e) => { console.warn('[p07] lab_results 加载失败：', e && e.message); return []; }),
    ]);
    const record = (detail && detail.record) || null;
    if (!record) {
      root.textContent = '';
      root.appendChild(errorState('病历不存在', '未找到该病历记录，可能已被删除。', String(ctx.hash || '')));
      return;
    }
    const canWrite = store.canWriteRecord(record);
    const files = Array.isArray(detail.files) ? detail.files : [];
    const labs = Array.isArray(detail.lab_results) ? detail.lab_results : [];
    const costsList = Array.isArray(detail.costs) ? detail.costs : [];
    const labsAll = Array.isArray(allLabs) ? allLabs : [];

    if (ctx.setTitle) ctx.setTitle(`病历详情 · ${record.title || ''}`);

    /* ---------------- 派生数据 ---------------- */
    const nameById = new Map();
    for (const l of labsAll) {
      if (l.indicator_id && l.indicator_name) nameById.set(Number(l.indicator_id), l.indicator_name);
    }
    const trendMap = buildTrendMap(labsAll);

    const abnormalAll = labs.filter((l) => l.flag && l.flag !== 'normal');
    const otherLabs = labs.filter((l) => !(l.flag && l.flag !== 'normal'));
    const orderedLabs = [...abnormalAll, ...otherLabs];
    const shownLabs = indOpen ? orderedLabs : abnormalAll.slice(0, 4);
    const dxLines = String(record.diagnosis || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 5);
    const totalPages = files.reduce((m, f) => Math.max(m, Number(f.page_count) || 0), 0);
    const findText = String(record.findings || record.notes || '').trim() || '暂无报告原文';
    /** 指标显示名：indicator_id 命中名称库 → indicator_name，否则 indicator_raw（屏幕表格与打印表共用） */
    const labName = (l) => (l.indicator_id && nameById.get(Number(l.indicator_id))) || l.indicator_raw || '未命名指标';

    root.textContent = '';

    /* ================= 头卡 [264,85,1152,65] ================= */
    const verified = Number(record.verified) === 1;
    const miDefs = [
      { label: '成员', value: record.member_name || DASH, left: 19, cls: '' },
      { label: '日期', value: date(record.visit_date) || DASH, left: 82, cls: '' },
      { label: '机构', value: record.hospital || DASH, left: 175, cls: '' },
      { label: '分类', value: categoryShort(record.category), left: 264, cls: '' },
      { label: '状态', value: verified ? '已核对' : '待核对', left: 314, cls: verified ? 'is-ok' : 'is-warn' },
    ];
    const hero = el('div', { class: 'p07-hero' });
    miDefs.forEach((m, i) => {
      const wrap = el('div', { class: `p07-mi p07-mi--${i + 1}`, style: { left: `${m.left}px` } }, [
        el('span', { class: 'p07-mi__l', text: m.label }),
      ]);
      if (m.label === '状态') {
        // 状态切换 = 写操作（records update / verify）：无写权限时只读展示，不渲染可点按钮
        if (canWrite) {
          const statusBtn = el('button', {
            class: `p07-mi__v p07-statusbtn ${m.cls}`.trim(),
            type: 'button',
            title: m.value,
          }, [el('span', { text: m.value })]);
          statusBtn.addEventListener('click', async () => {
            try {
              if (verified) await recordsApi.update(record.id, { verified: 0 });
              else await recordsApi.verify(record.id, []);
              toastOk(verified ? '已转回待核对' : '已核对');
              await paint();
            } catch (e) {
              toastError((e && e.message) || '操作失败');
            }
          });
          wrap.appendChild(statusBtn);
        } else {
          wrap.appendChild(el('span', { class: `p07-mi__v ${m.cls}`.trim(), text: m.value, title: m.value }));
        }
      } else {
        wrap.appendChild(el('span', { class: `p07-mi__v ${m.cls}`.trim(), text: m.value, title: m.value }));
      }
      hero.appendChild(wrap);
    });
    if (canOpenConsult) {
      hero.appendChild(el('a', { class: 'p07-btn p07-btn--ai', href: `#/consult?record_id=${record.id}` }, [el('span', { text: 'AI 解读' })]));
    }
    const printBtn = el('button', { class: 'p07-btn p07-btn--pr', type: 'button' }, [el('span', { text: '打印带给医生' })]);
    printBtn.addEventListener('click', () => { try { window.print(); } catch { /* 忽略 */ } });
    hero.appendChild(printBtn);
    if (canWrite) {
      const editBtn = el('button', { class: 'p07-btn p07-btn--ed', type: 'button' }, [el('span', { text: '编辑' })]);
      editBtn.addEventListener('click', () => openEditModal(record, paint));
      hero.appendChild(editBtn);
      const delBtn = el('button', { class: 'p07-btn p07-btn--del', type: 'button' }, [el('span', { text: '删除病历' })]);
      delBtn.addEventListener('click', async () => {
        if (await deleteRecordFlow(record, labs.length)) {
          if (typeof ctx.navigate === 'function') ctx.navigate('#/records');
        }
      });
      hero.appendChild(delBtn);
    }
    root.appendChild(hero);

    /* ================= 左 1：诊断 / 结论 [264,166,796,182] ================= */
    const dxCard = el('div', { class: 'p07-card p07-card--dx' }, [
      el('div', { class: 'p07-card__title', text: '诊断 / 结论（医生书面意见）' }),
    ]);
    {
      const lines = dxLines.length ? dxLines : ['暂无诊断记录'];
      // 纵向滚动容器内自然流式排布：长结论自动换行完整显示（不再单行省略截断）
      const dxBox = el('div', { class: 'p07-dxbox' });
      lines.forEach((t) => {
        dxBox.appendChild(el('div', { class: 'p07-dx', text: t, title: t }));
      });
      dxCard.appendChild(dxBox);
    }
    root.appendChild(dxCard);

    /* ================= 左 2：异常指标表 [264,362,796,233] ================= */
    const abCard = el('div', { class: 'p07-card p07-card--ab' }, [
      el('div', { class: 'p07-card__title', text: `异常指标（${abnormalAll.length} / ${labs.length}）` }),
    ]);
    const expandBtn = el('button', { class: 'p07-ablink', type: 'button', text: indOpen ? '收起 ▴' : `展开全部（${labs.length}）` });
    expandBtn.addEventListener('click', () => { indOpen = !indOpen; paint(); });
    abCard.appendChild(expandBtn);
    abCard.appendChild(el('a', { class: 'p07-ablink p07-ablink--lib', href: '#/indicators' }, [el('span', { text: '指标库 ›' })]));
    const thead = el('div', { class: 'p07-thead' }, [
      el('span', { class: 'p07-th', style: { left: '16px' }, text: '指标' }),
      el('span', { class: 'p07-th', style: { left: '226px' }, text: '结果' }),
      el('span', { class: 'p07-th', style: { left: '326px' }, text: '单位' }),
      el('span', { class: 'p07-th', style: { left: '416px' }, text: '参考范围' }),
      el('span', { class: 'p07-th', style: { left: '536px' }, text: '趋势' }),
    ]);
    abCard.appendChild(thead);

    const labsBody = el('div', { class: `p07-labs__body${indOpen ? ' is-open' : ''}` });
    if (!orderedLabs.length) {
      labsBody.appendChild(el('div', { class: 'p07-empty', text: '本次记录未发现指标' }));
    }
    shownLabs.forEach((l, i) => {
      const nm = labName(l);
      const trend = l.indicator_id ? trendText(trendMap.get(Number(l.indicator_id))) : DASH;
      const row = el('div', { class: `p07-tr${indOpen ? ' is-flow' : ''}`, style: indOpen ? {} : { top: `${72 + i * 40}px` } }, [
        el('span', { class: 'p07-td p07-td--name', text: nm, title: nm }),
        el('span', { class: 'p07-td p07-td--val', text: labValueText(l) }),
        el('span', { class: 'p07-td p07-td--unit', text: l.unit || DASH }),
        el('span', { class: 'p07-td p07-td--ref', text: refRange(l) }),
        el('span', { class: 'p07-td p07-td--trend', text: trend }),
        // 指标行编辑 / 删除 / 确认 = 写操作（PUT/DELETE/POST /api/lab-results → requireWrite）：无写权限不渲染
        canWrite ? labActionCluster(l, paint) : null,
      ]);
      labsBody.appendChild(row);
    });
    abCard.appendChild(labsBody);
    root.appendChild(abCard);

    /* ================= 左 3：报告原文 [264,609,796,267] ================= */
    const srcCard = el('div', { class: 'p07-card p07-card--src' }, [
      el('div', { class: 'p07-card__title', text: `报告原文（逐字转录${totalPages ? ` · ${totalPages} 页` : ''}）` }),
    ]);
    const origBtn = el('button', { class: 'p07-srclink', type: 'button' }, [el('span', { text: '对照原件 ∨' })]);
    origBtn.addEventListener('click', () => openOriginalModal(files));
    srcCard.appendChild(origBtn);
    srcCard.appendChild(el('div', { class: 'p07-find', text: findText }));
    root.appendChild(srcCard);

    /* ================= 右 1：关联费用 [1076,166,340,130] ================= */
    const sumTotal = costsList.reduce((a, c) => a + Number(c.amount_total || 0), 0);
    const sumIns = costsList.reduce((a, c) => a + Number(c.amount_insurance || 0), 0);
    const sumSelf = costsList.reduce((a, c) => a + Number(c.amount_self || 0), 0);
    const costCard = el('div', { class: 'p07-card p07-card--cost' }, [
      el('div', { class: 'p07-card__title', text: '关联费用' }),
      // 「+ 记一笔」为写入口（记账）：本记录不可写（viewer / 只读授权）时隐藏
      canWrite ? el('a', { class: 'p07-cardlink p07-cardlink--cost', href: '#/costs' }, [el('span', { text: '+ 记一笔' })]) : null,
    ]);
    if (!costsList.length) {
      costCard.appendChild(el('div', { class: 'p07-empty p07-empty--cost', text: '暂无关联费用' }));
    }
    costsList.slice(0, 2).forEach((c, i) => {
      costCard.appendChild(el('div', { class: 'p07-cr', style: { top: `${40 + i * 25}px` } }, [
        el('span', { class: 'p07-cr__n', text: c.item || '未命名费用', title: c.item || '' }),
        el('span', { class: 'p07-cr__a', text: moneyAuto(c.amount_total, { space: true }) }),
      ]));
    });
    costCard.appendChild(el('div', { class: 'p07-sum' }, [
      el('span', { class: 'p07-sum__l', text: `合计（医保 ${numTrim(sumIns)} · 自付 ${moneyAuto(sumSelf, { space: true })}）` }),
      el('span', { class: 'p07-sum__a', text: moneyAuto(sumTotal, { space: true }) }),
    ]));
    root.appendChild(costCard);

    /* ================= 右 2：附件 [1076,310,340,165] ================= */
    const fileCard = el('div', { class: 'p07-card p07-card--file' }, [
      el('div', { class: 'p07-card__title', text: `附件（${files.length}）` }),
      // 「管理附件」为写入口（上传/重命名/关联病历）：本记录不可写时隐藏；下载 / 对照原件属读操作保留
      canWrite ? el('a', { class: 'p07-cardlink p07-cardlink--file', href: '#/files' }, [el('span', { text: '管理附件' })]) : null,
    ]);
    if (!files.length) {
      fileCard.appendChild(el('div', { class: 'p07-empty p07-empty--file', text: '暂无附件' }));
    }
    files.slice(0, 2).forEach((f, i) => {
      fileCard.appendChild(el('div', { class: 'p07-ar', style: { top: `${42 + i * 59}px` } }, [
        el('span', { class: 'p07-ar__ico', 'aria-hidden': 'true', html: FILE_SVG }),
        el('span', { class: 'p07-ar__name', text: f.original_name || `附件 #${f.id}`, title: f.original_name || '' }),
        el('span', { class: 'p07-ar__size', text: bytes(f.size) }),
        el('a', { class: 'p07-ar__dl', href: filesApi.url(f.id, { download: true }), download: true }, [
          el('span', { text: '下载' }),
        ]),
      ]));
    });
    root.appendChild(fileCard);

    /* ================= 打印专用 DOM（屏幕 display:none，@media print 显示） =================
       附件（files）只用于屏幕「附件」卡与对照原件，不进打印版（用户要求：纸质不带附件区块/文件名）。 */
    root.appendChild(buildPrintSheet(record, { labs, abnormalAll, costs: costsList, labName }));
  }

  try {
    await paint();
  } catch (e) {
    console.warn('[p07] 病历详情加载失败：', e && e.message);
    root.textContent = '';
    const notFound = e && e.status === 404;
    root.appendChild(errorState(
      notFound ? '病历不存在' : '病历加载失败',
      notFound ? '未找到该病历记录，可能已被删除。' : ((e && e.message) || '未知错误'),
      String(ctx.hash || ''),
    ));
  }
  return root;
}

export default { render };
