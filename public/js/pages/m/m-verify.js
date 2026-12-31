/**
 * P18c-2 移动端核对（#/verify/:jobId，无 tabbar）。
 *
 * 几何：右上「全部确认」64×28 r8 warn @310,52；页头 362×36 r10 @14,88 + 3 tab 118.66×30 @17/136/254,91；
 *      提醒条 362×32 @14,134；指标行 362×53 @14,176/239/302；入库按钮 362×46 @14,391。
 * 数据：GET /api/ai/jobs/:id。提交字段映射与桌面 P06 一致：
 *      raw_name→indicator_raw、page→source_page、span→source_span。
 * 错误态（job 不存在 / 未抽取 / 已入库）→ .fh-todo 可见 + ready=1，不 console.error。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { ai as aiApi, files as filesApi } from '../../api.js';
import { retryJob, resumeRecognition } from '../../ai.js';
import { numTrim } from '../../format.js';
import { toastOk, toastWarn, toastError } from '../../components/toast.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteMember, canWriteAnyMember } from '../../store.js';
// 阶段中文文案与句式与桌面 P06 同源（STAGES 值集合见 src/routes/ai.js:36），移动端不外露英文 stage；
// 徽标文案同样复用桌面 itemTag（唯一实现），两端「低/中/高置信 · 字典未命中 · 未识别数值」完全一致。
import { STAGE_TEXT, STAGE_FALLBACK, stageLabel, itemTag } from '../p06-verify.js';

const DASH = '—';

/* 分类枚举与桌面 P06 / src/config.js CATEGORIES 一致 */
const CATEGORIES = ['就诊记录', '检查报告', '化验', '诊断分析', '用药记录', '手术记录', '疫苗接种', '体检报告', '其他', '保险文件'];

/* 静态 SVG 常量（不拼用户数据） */
const WARN_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<circle cx="8" cy="8" r="8" fill="#F59E0B"/>'
  + '<path d="M8 3.6v5" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/>'
  + '<circle cx="8" cy="11.7" r="1" fill="#fff"/></svg>';
const CHECK_SVG = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">'
  + '<path d="M2.6 7.4l2.9 2.9 5.6-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function parseDatePrefix(s) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s || '').trim());
  return m ? m[1] : '';
}

function errorPanel(title, desc, hash) {
  return el('div', { class: 'fh-todo mvf-error' }, [
    el('div', { class: 'fh-todo__title', text: title }),
    el('div', { class: 'fh-todo__desc', text: desc }),
    el('div', { class: 'fh-todo__code', text: String(hash || '') }),
  ]);
}

/* ------------------------------ 提交入参（同 P06） ------------------------------ */

/** 可编辑字段状态（弹窗/面板重建时保留用户修改）；缺省字段回落 draft.record */
function makeEditState(record) {
  return {
    title: String(record.title || ''),
    category: CATEGORIES.includes(record.category) ? record.category : '其他',
    visit_date: parseDatePrefix(record.visit_date),
    hospital: String(record.hospital || ''),
    department: String(record.department || ''),
    doctor: String(record.doctor || ''),
    next_visit_date: parseDatePrefix(record.next_visit_date),
    diagnosis: String(record.diagnosis || ''),
    findings: String(record.findings || ''),
    treatment: String(record.treatment || ''),
    notes: String(record.notes || ''),
  };
}

function buildRecordPayload(record, edit) {
  const e = edit || {};
  return {
    category: CATEGORIES.includes(e.category) ? e.category : '其他',
    title: String(e.title || '').trim() || String(record.title || '').trim() || '未命名报告',
    exam_item: record.exam_item || '',
    visit_date: parseDatePrefix(e.visit_date),
    hospital: String(e.hospital || '').trim(),
    department: String(e.department || '').trim(),
    doctor: String(e.doctor || '').trim(),
    chief_complaint: record.chief_complaint || '',
    findings: String(e.findings || ''),
    diagnosis: String(e.diagnosis || ''),
    treatment: String(e.treatment || ''),
    notes: String(e.notes || ''),
    next_visit_date: parseDatePrefix(e.next_visit_date),
  };
}

function buildItemsPayload(items, checkedSet, record) {
  return items.map((it, idx) => ({
    indicator_raw: String(it.raw_name || it.std_name || it.indicator_name || `指标 ${idx + 1}`).trim() || `指标 ${idx + 1}`,
    indicator_id: it.indicator_id || null,
    value_num: it.value_num === undefined ? null : it.value_num,
    value_text: it.value_text || '',
    unit: it.unit || '',
    ref_low: it.ref_low === undefined ? null : it.ref_low,
    ref_high: it.ref_high === undefined ? null : it.ref_high,
    ref_text: it.ref_text || (typeof it.ref === 'string' ? it.ref : ''),
    flag: it.flag || 'normal',
    abnormal_note: it.abnormal_note || '',
    report_date: it.report_date || record.visit_date || '',
    source_page: it.page === undefined ? null : it.page,
    source_span: it.span === undefined ? null : it.span,
    confidence: it.confidence === undefined ? null : it.confidence,
    confirmed: checkedSet.has(idx) ? 1 : 0,
  }));
}

function buildCostPayload(cost) {
  if (!cost || typeof cost !== 'object') return null;
  const total = Number(cost.amount_total) || 0;
  const ins = Number(cost.amount_insurance) || 0;
  const self = Number(cost.amount_self);
  const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  let amountSelf = Number.isFinite(self) ? self : round2(total - ins);
  if (cost.valid === false || Math.abs((ins + amountSelf) - total) > 0.01) amountSelf = round2(total - ins);
  return {
    pay_date: cost.pay_date || '',
    hospital: cost.hospital || '',
    item: cost.item || 'AI 识别费用',
    category: cost.category || '检查',
    amount_total: total,
    amount_insurance: ins,
    amount_self: amountSelf,
    pay_method: cost.pay_method || '',
    invoice_no: cost.invoice_no || '',
    note: cost.note || '',
  };
}

/** 行底色：低置信/未归一 → danger-bg；中置信 → warn-bg；高置信 → 白 */
function rowTone(it) {
  if (it.band === 'red') return 'danger';
  if (it.band === 'yellow') return 'warn';
  if (it.needs_review) return 'warn';
  return 'white';
}

const TONE_ORDER = { danger: 0, warn: 1, white: 2 };

/**
 * @param {{hash:string, params:{jobId:string}, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-verify.css');

  const navigate = (ctx && typeof ctx.navigate === 'function') ? ctx.navigate : (h) => { location.hash = h; };
  const root = el('div', { class: 'm-verify' });
  const jobId = String((ctx && ctx.params && ctx.params.jobId) || '').trim();
  const hash = String((ctx && ctx.hash) || '');

  if (!jobId) {
    root.appendChild(errorPanel('缺少识别任务编号', '地址里没有任务编号，请从「添加资料」重新上传。', hash));
    return root;
  }

  let job = null;
  try {
    job = await aiApi.job(encodeURIComponent(jobId));
  } catch (e) {
    if (e && e.status === 404) {
      root.appendChild(errorPanel('识别任务不存在', `未找到识别任务 #${jobId}，可能尚未创建或已被清理。`, hash));
    } else {
      console.warn('[m-verify] 识别任务加载失败：', e && e.message);
      root.appendChild(errorPanel('识别任务加载失败', (e && e.message) || '未知错误', hash));
    }
    return root;
  }

  const draft = (job && job.draft && typeof job.draft === 'object' && !Array.isArray(job.draft)) ? job.draft : {};
  const items = Array.isArray(draft.items) ? draft.items : [];
  const record = (draft.record && typeof draft.record === 'object' && !Array.isArray(draft.record)) ? draft.record : {};
  const cost = (draft.cost && typeof draft.cost === 'object' && !Array.isArray(draft.cost)) ? draft.cost : null;

  /* ---------------- 写入口门控 ----------------
   * 全部确认 / 确认入库 / 重试识别 都是写操作（commit = POST /api/ai/jobs/:id/commit → acl.requireWrite(member_id)）。
   * jobView 未带 member_id：优先 draft 内字段，缺失时经任务首个附件（GET /api/files/:id）反查成员；
   * 都拿不到时退化为 canWriteAnyMember()（只读账号一律不可提交，不渲染任何写按钮）。同桌面 P06 口径。
   */
  let jobMemberId = Number(draft.member_id) || (record ? Number(record.member_id) || 0 : 0);
  // 无任何可写成员（只读账号）时 canCommit 必为 false，无需再探测附件（也避免触发无权限的 404 请求）
  if (!jobMemberId && canWriteAnyMember()) {
    const firstFileId = ((Array.isArray(job.files) ? job.files : []).find((f) => f && f.id) || {}).id;
    if (firstFileId) {
      try {
        const meta = await filesApi.get(firstFileId);
        jobMemberId = Number(meta && meta.member_id) || 0;
      } catch (e) {
        console.warn('[m-verify] 附件元数据加载失败：', e && e.message);
      }
    }
  }
  const canCommit = jobMemberId ? canWriteMember(jobMemberId) : canWriteAnyMember();

  function buildRetryBtn(label) {
    const btn = el('button', { class: 'mvf-retry', type: 'button' }, [el('span', { text: label || '重试识别' })]);
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await retryJob(jobId);
        await resumeRecognition(jobId, {});
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      } catch (e) {
        console.warn('[m-verify] 重试识别失败：', e && e.message);
        toastError((e && e.message) || '重试识别失败');
        btn.disabled = false;
      }
    });
    return btn;
  }

  if (draft.committed) {
    root.appendChild(errorPanel('该任务已确认入库', `识别结果已确认入库（病历 #${draft.record_id ?? DASH}），无需重复核对。`, hash));
    return root;
  }
  if (job.status === 'failed') {
    root.appendChild(errorPanel('识别失败', job.error || '识别任务执行失败，请返回「添加资料」重新上传。', hash));
    // 写入口门控：重试识别 = POST /api/ai/jobs/:id/retry → 不可写成员不渲染
    if (canCommit) root.appendChild(buildRetryBtn('重试识别'));
    return root;
  }
  if (job.stage !== 'ready' || !record.title) {
    // 与桌面 p06 同句式（STAGE_TEXT 映射，不直接外露 job.stage 英文值）：「转录中 3/12 页，请稍候。」
    root.appendChild(errorPanel('尚未完成抽取', `${stageLabel(job)}，请稍候。`, hash));
    if (canCommit) root.appendChild(buildRetryBtn('重试识别'));
    return root;
  }

  const files = Array.isArray(job.files) ? job.files : [];
  // 低置信计数口径与桌面 p06 一致：只算 needs_review（band 只影响行底色 / 徽标，不参与计数）
  const lowCount = items.filter((it) => it.needs_review).length;
  const costCount = cost ? 1 : 0;
  // 病历字段可编辑状态：初始值取 AI 草稿，修改后随 commit payload 提交（桌面 P06 同口径）
  const edit = makeEditState(record);

  /* ================= 头部 ================= */
  const backBtn = el('button', { class: 'mvf-back', type: 'button', 'aria-label': '返回' }, ['‹']);
  backBtn.addEventListener('click', () => navigate('#/records'));
  root.appendChild(backBtn);
  root.appendChild(el('div', { class: 'mvf-title', text: '核对识别结果' }));

  // 写入口门控：不可写成员不渲染「全部确认」（避免可点击的批量勾选入口）
  const btnAll = canCommit ? el('button', { class: 'mvf-all', type: 'button', text: '全部确认' }) : null;
  if (btnAll) root.appendChild(btnAll);

  /* ================= 3 个 tab [17/136/254,91] ================= */
  const tabs = [
    { key: 'items', label: `指标 ${items.length}` },
    { key: 'record', label: '病历字段' },
    { key: 'cost', label: `费用 ${costCount}` },
  ];
  let activeTab = 'items';
  const head = el('div', { class: 'mvf-head', 'data-name': '页头卡' });
  const tabBtns = tabs.map((t, i) => {
    const b = el('button', {
      class: `mvf-tab mvf-tab--${i + 1}${i === 0 ? ' is-active' : ''}`,
      type: 'button',
      text: t.label,
    });
    b.addEventListener('click', () => setTab(t.key));
    head.appendChild(b);
    return { key: t.key, btn: b };
  });
  root.appendChild(head);

  /* ================= 提醒条 ================= */
  const zeroItems = items.length === 0;
  // 与桌面 p06 状态条同句式短句（保留关键数字；两端一致）
  root.appendChild(el('div', {
    class: 'mvf-warn',
    'data-name': '提醒条',
  }, [
    el('span', { class: 'mvf-warn__ico', 'aria-hidden': 'true', html: WARN_SVG }),
    el('span', { class: 'mvf-warn__t', text: `已提取 ${items.length} 项指标 · ${costCount} 笔费用 · 低置信 ${lowCount}` }),
  ]));

  /* ================= 指标行（折叠 3 行，可展开全部） ================= */
  const sorted = items.map((it, idx) => ({ it, idx }))
    .sort((a, b) => (TONE_ORDER[rowTone(a.it)] - TONE_ORDER[rowTone(b.it)]) || (a.idx - b.idx));

  const confirmed = new Set();
  const rowEls = [];
  const rowsBox = el('div', { class: 'mvf-rows' });
  root.appendChild(rowsBox);

  function buildRow(entry) {
    const it = entry.it;
    const tone = rowTone(it);
    const page = Number(it.page);
    const hasPage = Number.isInteger(page) && page >= 1;
    const locText = hasPage ? `定位原文 P${page}` : '无原文定位';
    const value = it.value_num !== null && it.value_num !== undefined && it.value_num !== ''
      ? numTrim(it.value_num)
      : (String(it.value_text || '').trim() || DASH);
    const unit = it.unit ? ` ${it.unit}` : '';
    const refText = String(it.ref_text || (typeof it.ref === 'string' ? it.ref : '') || '').trim();
    const flagDanger = it.flag === 'high' || it.flag === 'low';

    const initialOn = confirmed.has(entry.idx);
    const row = el('button', {
      class: `mvf-row${tone === 'danger' ? ' mvf-row--danger' : (tone === 'warn' ? ' mvf-row--warn' : '')}`,
      type: 'button',
      'aria-pressed': initialOn ? 'true' : 'false',
      'data-name': '指标行',
    }, [
      el('span', { class: 'mvf-row__n', text: it.raw_name || it.std_name || it.indicator_name || `指标 ${entry.idx + 1}`, title: it.raw_name || '' }),
      el('span', { class: 'mvf-row__loc', text: tone === 'white' ? `${locText} · 高置信` : locText }),
    ]);
    // 徽标文案复用桌面 p06 itemTag（唯一实现，口径以桌面为准）：
    // warn（band=yellow）→「中置信」；danger →「低置信 / 字典未命中 / 未识别数值」（按 p06 优先级）。
    // 改前本行 warn 分支恒显「待核对」（needs_review ⇒ band=red 必走 danger，warn 行永远是 else），与桌面分裂。
    if (tone === 'warn') {
      row.appendChild(el('span', { class: 'mvf-row__badge', text: itemTag(it).text }));
    } else if (tone === 'danger') {
      row.appendChild(el('span', {
        class: 'mvf-row__badge mvf-row__badge--danger',
        text: itemTag(it).text,
      }));
    }
    row.appendChild(el('span', { class: `mvf-row__v${flagDanger ? '' : ' is-normal'}`, text: `${value}${unit}` }));
    if (refText) row.appendChild(el('span', { class: 'mvf-row__r', text: `参考 ${refText}` }));
    const okDot = el('span', { class: `mvf-row__ok${initialOn ? ' is-on' : ''}` });
    row.appendChild(okDot);
    // 写入口门控：不可提交时指标行不可勾选（勾选只为确认入库服务）
    if (canCommit) {
      row.addEventListener('click', () => {
        if (confirmed.has(entry.idx)) { confirmed.delete(entry.idx); okDot.classList.remove('is-on'); }
        else { confirmed.add(entry.idx); okDot.classList.add('is-on'); }
        refreshCommitText();
      });
    } else {
      row.disabled = true;
      row.setAttribute('aria-disabled', 'true');
      row.style.cursor = 'default';
    }
    return { row, okDot };
  }

  let rowsOpen = false;
  function renderRows() {
    rowsBox.textContent = '';
    rowEls.length = 0;
    if (zeroItems) {
      rowsBox.appendChild(el('div', { class: 'mvf-indempty', text: '未识别到指标' }));
      return;
    }
    const view = rowsOpen ? sorted : sorted.slice(0, 3);
    view.forEach((entry, i) => {
      const { row, okDot } = buildRow(entry);
      if (!rowsOpen) row.style.top = `${132 + i * 63}px`;
      rowsBox.appendChild(row);
      rowEls.push({ entry, okDot });
    });
  }
  renderRows();

  const restCount = Math.max(0, sorted.length - 3);
  let moreBtn = null;
  if (restCount > 0) {
    moreBtn = el('button', { class: 'mvf-more mvf-more--btn', type: 'button' }, [el('span', { text: `展开全部（${items.length}）` })]);
    moreBtn.addEventListener('click', () => {
      rowsOpen = !rowsOpen;
      rowsBox.classList.toggle('is-open', rowsOpen);
      moreBtn.querySelector('span').textContent = rowsOpen ? '收起列表' : `展开全部（${items.length}）`;
      renderRows();
    });
    root.appendChild(moreBtn);
  }

  /* ================= 其它两个 tab 的面板（流内，正文 y>400 空白区） ================= */
  const panelBox = el('div', { class: 'mvf-panelwrap', style: { display: 'none' } });
  root.appendChild(panelBox);

  const fieldInput = (key, { type = 'text', placeholder = '' } = {}) => {
    const inp = el('input', { class: 'fh-input', name: key, type, placeholder });
    inp.value = edit[key] || '';
    inp.addEventListener('input', () => { edit[key] = inp.value; });
    if (!canCommit) { inp.readOnly = true; }
    return inp;
  };
  const fieldSelect = (key, options) => {
    const sel = el('select', { class: 'fh-select', name: key },
      options.map((o) => el('option', { value: o, text: o })));
    sel.value = options.includes(edit[key]) ? edit[key] : options[options.length - 1];
    sel.addEventListener('change', () => { edit[key] = sel.value; });
    if (!canCommit) sel.disabled = true;
    return sel;
  };
  const fieldTextarea = (key, placeholder) => {
    const ta = el('textarea', { class: 'fh-textarea mvf-textarea', name: key, placeholder });
    ta.value = edit[key] || '';
    ta.addEventListener('input', () => { edit[key] = ta.value; });
    if (!canCommit) ta.readOnly = true;
    return ta;
  };
  const fieldWrap = (label, node) => el('label', { class: 'mvf-field' }, [
    el('span', { class: 'fh-label', text: label }),
    node,
  ]);

  function paintRecordPanel() {
    const titleIn = fieldInput('title', { placeholder: '标题（必填）' });
    const catSel = fieldSelect('category', CATEGORIES);
    const visitIn = fieldInput('visit_date', { type: 'date' });
    const hospIn = fieldInput('hospital', { placeholder: '机构' });
    const deptIn = fieldInput('department', { placeholder: '科室' });
    const doctorIn = fieldInput('doctor', { placeholder: '医生' });
    const nextIn = fieldInput('next_visit_date', { type: 'date' });
    const diagIn = fieldTextarea('diagnosis', '诊断 / 结论');
    const findIn = fieldTextarea('findings', '报告原文 / 检查所见');
    const treatIn = fieldTextarea('treatment', '处理 / 治疗方案');
    const notesIn = fieldTextarea('notes', '备注');

    const filesBox = el('div', { class: 'mvf-files' });
    filesBox.appendChild(el('div', { class: 'mvf-files__t', text: `原件附件（${files.length}）` }));
    if (files.length) {
      files.forEach((f) => {
        filesBox.appendChild(el('div', { class: 'mvf-file' }, [
          el('span', { class: 'mvf-file__n', text: f.original_name || `原件 #${f.id}`, title: f.original_name || '' }),
          f.id ? el('a', { class: 'mvf-file__a', href: filesApi.url(f.id), target: '_blank', rel: 'noopener', text: '查看' }) : null,
          f.id ? el('a', {
            class: 'mvf-file__a',
            href: filesApi.url(f.id, { download: true }),
            download: f.original_name || '',
            text: '下载',
          }) : null,
        ]));
      });
    } else {
      filesBox.appendChild(el('div', { class: 'mvf-file__none', text: '该任务没有附件' }));
    }

    panelBox.appendChild(el('div', { class: 'mvf-panel' }, [
      el('div', {
        class: 'mvf-panel__title',
        text: canCommit ? '病历字段（可编辑，随确认入库提交）' : '病历字段（只读）',
      }),
      fieldWrap('标题', titleIn),
      el('div', { class: 'mvf-row2' }, [fieldWrap('分类', catSel), fieldWrap('就诊日期', visitIn)]),
      el('div', { class: 'mvf-row2' }, [fieldWrap('机构', hospIn), fieldWrap('科室', deptIn)]),
      el('div', { class: 'mvf-row2' }, [fieldWrap('医生', doctorIn), fieldWrap('复诊日期', nextIn)]),
      fieldWrap('诊断 / 结论', diagIn),
      fieldWrap('报告原文 / 检查所见', findIn),
      fieldWrap('处理', treatIn),
      fieldWrap('备注', notesIn),
      filesBox,
    ]));
  }

  function paintPanel() {
    panelBox.textContent = '';
    if (activeTab === 'items') { panelBox.style.display = 'none'; return; }
    panelBox.style.display = '';
    const kv = (k, v) => el('div', { class: 'mvf-kv' }, [
      el('span', { class: 'mvf-kv__k', text: k }),
      el('span', { class: 'mvf-kv__v', text: String(v ?? '') || DASH }),
    ]);
    if (activeTab === 'record') {
      paintRecordPanel();
    } else {
      panelBox.appendChild(el('div', { class: 'mvf-panel' }, [
        kv('项目', cost ? cost.item : '未识别到费用'),
        kv('分类', cost ? cost.category : ''),
        kv('支付日期', cost ? cost.pay_date : ''),
        kv('医院', cost ? cost.hospital : ''),
        kv('总额', cost ? `${numTrim(cost.amount_total)} 元` : ''),
        kv('医保', cost ? `${numTrim(cost.amount_insurance)} 元` : ''),
        kv('自付', cost ? `${numTrim(cost.amount_self)} 元` : ''),
      ]));
    }
  }

  let footEl = null;
  function setTab(key) {
    activeTab = key;
    for (const t of tabBtns) t.btn.classList.toggle('is-active', t.key === key);
    rowsBox.style.display = key === 'items' ? '' : 'none';
    if (moreBtn) moreBtn.style.display = key === 'items' ? '' : 'none';
    // 面板在流内 y>400 区（不遮挡入库按钮）；items tab 时保持页脚基线 padding-top 400
    if (footEl) footEl.style.paddingTop = key === 'items' ? '400px' : '12px';
    paintPanel();
  }

  /* ================= 入库按钮 [14,391,362,46] ================= */
  // 写入口门控：不可写成员只保留查看，不渲染「确认入库」，同位置换成一行只读说明（同桌面 P06 p06-rohint 口径）
  const commitBtn = canCommit
    ? el('button', { class: 'mvf-commit', type: 'button' }, [
      el('span', { class: 'mvf-commit__ico', 'aria-hidden': 'true', html: CHECK_SVG }),
      el('span', { class: 'mvf-commit__t' }),
    ])
    : null;
  if (commitBtn) root.appendChild(commitBtn);
  else root.appendChild(el('div', { class: 'mvf-commit mvf-commit--ro', text: '当前账号对该成员只读（仅可查看）' }));
  function refreshCommitText() {
    if (!commitBtn) return;
    const t = commitBtn.querySelector('.mvf-commit__t');
    if (t) t.textContent = `确认入库（已核对 ${confirmed.size} / ${items.length}）`;
  }
  refreshCommitText();

  // 页脚提示 / 错误信息（流内，y > 400 空白区）
  footEl = el('div', { class: 'mvf-flow' });
  root.appendChild(footEl);
  const footMsg = el('div', { class: 'mvf-kv', style: { margin: '0 14px', padding: '0' } }, [
    el('span', { class: 'mvf-kv__k', text: '任务' }),
    // 阶段走 STAGE_TEXT 中文映射（同桌面 P06），不外露 job.stage 英文值
    el('span', { class: 'mvf-kv__v', text: `#${job.id} · ${STAGE_TEXT[job.stage] || STAGE_FALLBACK} · 共 ${Number(job.pages_total) || 0} 页` }),
  ]);
  footEl.appendChild(footMsg);
  // 单条错误提示（重试时覆盖文本，不重复堆叠）
  const footErr = el('div', { class: 'mvf-msg', text: '', style: { display: 'none' } });
  footEl.appendChild(footErr);
  const setFootErr = (msg) => {
    if (msg) { footErr.textContent = msg; footErr.style.display = ''; }
    else { footErr.textContent = ''; footErr.style.display = 'none'; }
  };

  let busy = false;
  const setBusy = (v) => {
    busy = v;
    if (commitBtn) commitBtn.disabled = v;
    if (btnAll) btnAll.disabled = v;
  };

  if (btnAll) {
    btnAll.addEventListener('click', () => {
      if (busy) return;
      const allOn = confirmed.size === items.length;
      if (allOn) {
        confirmed.clear();
        for (const r of rowEls) r.okDot.classList.remove('is-on');
      } else {
        items.forEach((_, idx) => confirmed.add(idx));
        for (const r of rowEls) r.okDot.classList.add('is-on');
      }
      refreshCommitText();
    });
  }

  if (commitBtn) {
    commitBtn.addEventListener('click', async () => {
      if (busy) return;
      // 标题必填（同桌面 P06：空标题不允许入库，切到病历字段 tab 定位输入框）
      if (!String(edit.title || '').trim()) {
        setFootErr('请填写病历标题');
        toastError('请填写病历标题');
        setTab('record');
        const titleEl = panelBox.querySelector('input[name="title"]');
        if (titleEl) titleEl.focus();
        return;
      }
      setBusy(true);
      setFootErr('');
      const set = new Set([...confirmed].filter((i) => i < items.length));
      const editedRecord = { ...record, visit_date: parseDatePrefix(edit.visit_date) || record.visit_date };
      const payload = {
        record: buildRecordPayload(record, edit),
        items: buildItemsPayload(items, set, editedRecord),
        cost: buildCostPayload(cost),
        attach_file_ids: files.map((f) => f.id),
      };
      try {
        const res = await aiApi.commit(job.id, payload);
        toastOk('已确认入库，正在打开病历详情');
        setBusy(false);
        navigate(`#/records/${res.record_id}`);
      } catch (e) {
        const msg = (e && e.message) || '确认入库失败';
        console.warn('[m-verify] 确认入库失败：', msg);
        toastError(msg);
        setFootErr(`确认入库失败：${msg}`);
        setBusy(false);
      }
    });
  }

  return root;
}

export default { render };
