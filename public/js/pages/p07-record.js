/**
 * P07 病历详情（#/records/:id）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791。
 *
 * 口径（m3-2 设计决议 §2）：
 *   - 数据：GET /api/records/:id → {record, files, lab_results, costs}；
 *     另取 GET /api/lab-results?limit=1000 用于「趋势」列（该指标最近 3 个 confirmed 点）与指标标准名。
 *   - 头卡 mi：成员 / 日期 / 机构 / 分类（format.categoryShort）/ 状态（verified=1 → 已核对 --brand-dark，否则 待核对 --warn-text）。
 *   - 诊断结论：record.diagnosis 按行拆，最多 5 行；空则「暂无诊断记录」。
 *   - 异常指标表：lab_results 中 flag != 'normal' 的项，最多 4 行；趋势列用文本（不用 sparkline SVG）。
 *   - 原文：record.findings（无则 record.notes）；「对照原件 ∨」打开原件预览弹窗。
 *   - 关联费用：costs 前 2 行 + 合计（医保 / 自付）。
 *   - 附件：files 前 2 行；「下载」→ api.files.url(id, {download:true})。
 *   - 三按钮：「AI 解读」→ #/consult?record_id=<id>；「打印带给医生」→ window.print()；「编辑」→ 编辑弹窗（PUT /api/records/:id）。
 *   - P07 无 action 热区（11 个侧栏 nav 由外壳提供）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { records as recordsApi, lab as labApi, files as filesApi } from '../api.js';
import { openModal } from '../components/modal.js';
import { toastOk, toastError } from '../components/toast.js';
import { money, date, numTrim, bytes, categoryShort } from '../format.js';

const CATEGORIES = ['就诊记录', '检查报告', '化验', '诊断分析', '用药记录', '手术记录', '疫苗接种', '体检报告', '其他', '保险文件'];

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

/** 趋势：该指标最近 3 个 confirmed 点 → 「2026:412 → 2026:436 → 2026:458 ↑」 */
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
    if (Number(l.confirmed) !== 1 || !l.indicator_id) continue;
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
  const diagIn = el('textarea', { class: 'fh-textarea', name: 'diagnosis', placeholder: '诊断 / 结论（每行一条）' });
  diagIn.value = record.diagnosis || '';
  const findIn = el('textarea', { class: 'fh-textarea', name: 'findings', placeholder: '报告原文 / 检查所见' });
  findIn.value = record.findings || '';
  const notesIn = el('textarea', { class: 'fh-textarea', name: 'notes', placeholder: '备注' });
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
    title: '编辑病历', body, width: 520, foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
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

    const abnormal = labs.filter((l) => l.flag && l.flag !== 'normal').slice(0, 4);
    const dxLines = String(record.diagnosis || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 5);
    const totalPages = files.reduce((m, f) => Math.max(m, Number(f.page_count) || 0), 0);
    const findText = String(record.findings || record.notes || '').trim() || '暂无报告原文';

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
      hero.appendChild(el('div', { class: `p07-mi p07-mi--${i + 1}`, style: { left: `${m.left}px` } }, [
        el('span', { class: 'p07-mi__l', text: m.label }),
        el('span', { class: `p07-mi__v ${m.cls}`.trim(), text: m.value, title: m.value }),
      ]));
    });
    hero.appendChild(el('a', { class: 'p07-btn p07-btn--ai', href: `#/consult?record_id=${record.id}` }, [el('span', { text: 'AI 解读' })]));
    const printBtn = el('button', { class: 'p07-btn p07-btn--pr', type: 'button' }, [el('span', { text: '打印带给医生' })]);
    printBtn.addEventListener('click', () => { try { window.print(); } catch { /* 忽略 */ } });
    hero.appendChild(printBtn);
    const editBtn = el('button', { class: 'p07-btn p07-btn--ed', type: 'button' }, [el('span', { text: '编辑' })]);
    editBtn.addEventListener('click', () => openEditModal(record, paint));
    hero.appendChild(editBtn);
    root.appendChild(hero);

    /* ================= 左 1：诊断 / 结论 [264,166,796,182] ================= */
    const dxCard = el('div', { class: 'p07-card p07-card--dx' }, [
      el('div', { class: 'p07-card__title', text: '诊断 / 结论（医生书面意见）' }),
    ]);
    {
      const lines = dxLines.length ? dxLines : ['暂无诊断记录'];
      lines.forEach((t, i) => {
        dxCard.appendChild(el('div', {
          class: 'p07-dx',
          style: { top: `${43 + i * 27}px` },
          text: t,
          title: t,
        }));
      });
    }
    root.appendChild(dxCard);

    /* ================= 左 2：异常指标表 [264,362,796,233] ================= */
    const abCard = el('div', { class: 'p07-card p07-card--ab' }, [
      el('div', { class: 'p07-card__title', text: `异常指标（${abnormal.length} / ${labs.length}）` }),
      el('a', { class: 'p07-ablink', href: '#/indicators' }, [el('span', { text: '查看完整指标库 ›' })]),
    ]);
    const thead = el('div', { class: 'p07-thead' }, [
      el('span', { class: 'p07-th', style: { left: '16px' }, text: '指标' }),
      el('span', { class: 'p07-th', style: { left: '226px' }, text: '结果' }),
      el('span', { class: 'p07-th', style: { left: '326px' }, text: '单位' }),
      el('span', { class: 'p07-th', style: { left: '416px' }, text: '参考范围' }),
      el('span', { class: 'p07-th', style: { left: '536px' }, text: '趋势' }),
    ]);
    abCard.appendChild(thead);

    if (!abnormal.length) {
      abCard.appendChild(el('div', { class: 'p07-empty', text: '本次记录未发现异常指标' }));
    }
    abnormal.forEach((l, i) => {
      const nm = (l.indicator_id && nameById.get(Number(l.indicator_id))) || l.indicator_raw || '未命名指标';
      const trend = l.indicator_id ? trendText(trendMap.get(Number(l.indicator_id))) : DASH;
      abCard.appendChild(el('div', { class: 'p07-tr', style: { top: `${72 + i * 40}px` } }, [
        el('span', { class: 'p07-td p07-td--name', text: nm, title: nm }),
        el('span', { class: 'p07-td p07-td--val', text: labValueText(l) }),
        el('span', { class: 'p07-td p07-td--unit', text: l.unit || DASH }),
        el('span', { class: 'p07-td p07-td--ref', text: refRange(l) }),
        el('span', { class: 'p07-td p07-td--trend', text: trend }),
      ]));
    });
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
      el('a', { class: 'p07-cardlink p07-cardlink--cost', href: '#/costs' }, [el('span', { text: '+ 记一笔' })]),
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
      el('a', { class: 'p07-cardlink p07-cardlink--file', href: '#/files' }, [el('span', { text: '管理附件' })]),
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
