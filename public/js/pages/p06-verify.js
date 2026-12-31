/**
 * P06 报告核对（#/verify/:jobId）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791。
 *
 * 口径（m3-2 设计决议 §1）：
 *   - 状态条 [264,85,1152,50] + 「全部确认」72×30 @1328,95；三栏 gap14：原件预览 340 / 转录与病历 424 / 指标费用核对 360，y151 h725。
 *   - 原件预览默认渲染「转录文本视图」（job.transcript 按行渲染），第 3/4 行固定叠加高亮块 [294,264,280,24] / [294,296,280,24]
 *     （实际高亮哪几行由 draft.items 的 needs_review 决定；不足时仍保留两个高亮块占位）；可切换「原件 PDF」用 pdf.js 渲染。
 *   - 转录栏 5 个 fld（y194/257/320/383/446，步进 63）+ raw + raw-box；可编辑，commit 用编辑值。
 *   - 指标栏 6 个 ind（步进 63）+ cost-box + foot（确认入库 198×40 / 存为草稿 120×40）。
 *   - 数据：GET /api/ai/jobs/:id；commit 字段映射 raw_name→indicator_raw、page→source_page、span→source_span。
 *   - 「全部确认」action 热区 [1328,95,72,30]：全选 → commit（confirmed:1）→ 成功跳 #/records/<record_id>。
 *   - job 不存在 / 未抽取 / 已入库 → 渲染可见错误态（.fh-todo + 文案），仍由 main.js 置 ready='1'，不 console.error。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { ai as aiApi, files as filesApi } from '../api.js';
import { retryJob, resumeRecognition } from '../ai.js';
import { toastOk, toastError, toastWarn } from '../components/toast.js';
import { numTrim, num } from '../format.js';
import store from '../store.js';

const CATEGORIES = ['就诊记录', '检查报告', '化验', '诊断分析', '用药记录', '手术记录', '疫苗接种', '体检报告', '其他', '保险文件'];

const WARN_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<circle cx="8" cy="8" r="8" fill="#F59E0B"/>'
  + '<path d="M8 3.6v5" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/>'
  + '<circle cx="8" cy="11.7" r="1" fill="#fff"/></svg>';

const CHECK_SVG = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">'
  + '<path d="M2.4 6.2l2.5 2.5 4.7-5" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const CHEV_L = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">'
  + '<path d="M7.6 2.4L4 6l3.6 3.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CHEV_R = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">'
  + '<path d="M4.4 2.4L8 6l-3.6 3.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/**
 * 识别阶段 → 中文短文案（不外露英文 stage 名）。
 * 取值集合严格取 src/routes/ai.js:36 `const STAGES = ['upload','transcribe','extract','normalize','ready']`，
 * 后端增删阶段时这里要同步（未命中的取值走 fallback「识别中」，不会白屏）。
 * 导出给移动端 m-verify.js 复用，保证两端阶段文案同源（任务卡：PC/移动统一）。
 */
export const STAGE_TEXT = {
  upload: '上传中…',
  transcribe: '转录中',
  extract: '抽取中…',
  normalize: '归一中…',
  ready: '整理中…',
};
export const STAGE_FALLBACK = '识别中';

/** job → 阶段中文短标签（transcribe 带「X/Y 页」）；m-verify 复用同源句式，两端一致 */
export function stageLabel(job) {
  const base = STAGE_TEXT[job && job.stage] || STAGE_FALLBACK;
  const donePages = Number(job && job.pages_done) || 0;
  const totalPages = Number(job && job.pages_total) || 0;
  return job && job.stage === 'transcribe' && totalPages ? `${base} ${donePages}/${totalPages} 页` : base;
}

function errorState(title, desc, code) {
  return el('div', { class: 'fh-todo' }, [
    el('div', { class: 'fh-todo__title', text: String(title || '') }),
    el('div', { class: 'fh-todo__desc', text: String(desc || '') }),
    el('div', { class: 'fh-todo__code', text: String(code || '') }),
  ]);
}

/* ------------------------------ 指标行派生 ------------------------------ */

function itemHasValue(it) {
  const hasNum = it.value_num !== null && it.value_num !== undefined && it.value_num !== '';
  const hasText = String(it.value_text || '').trim() !== '';
  return hasNum || hasText;
}

/**
 * 指标行徽标（置信标签）唯一实现：m-verify 直接 import 复用，两端文案不再各自维护。
 * 口径（src/ai/normalize.js）：needs_review ⟺ 已降级或 confidence < 0.6 ⟺ band==='red'；
 * band yellow → 中置信；band green/缺省 → 高置信。桌面历史上只走本函数，不存在「待核对」徽标文案。
 */
export function itemTag(it) {
  if (!itemHasValue(it)) return { text: '未识别数值', bg: 'var(--text-faint)' };
  if (!it.indicator_id) return { text: '字典未命中', bg: 'var(--danger)' };
  if (it.band === 'red') return { text: '低置信', bg: 'var(--danger)' };
  if (it.band === 'yellow') return { text: '中置信', bg: 'var(--warn)' };
  return { text: '高置信', bg: 'var(--brand)' };
}

/** 行底色：中置信 → warn-bg；字典未命中/低置信 → danger-bg；其余白底（基线：未识别数值行白底） */
function itemRowTone(it) {
  if (!itemHasValue(it)) return 'plain';
  if (!it.indicator_id) return 'danger';
  if (it.band === 'red') return 'danger';
  if (it.band === 'yellow') return 'warn';
  return 'plain';
}

function itemValueText(it) {
  const hasNum = it.value_num !== null && it.value_num !== undefined && it.value_num !== '';
  if (hasNum) return `${numTrim(it.value_num)}${it.unit ? ` ${it.unit}` : ''}`;
  const t = String(it.value_text || '').trim();
  if (t) return `${t}${it.unit ? ` ${it.unit}` : ''}`;
  return '—';
}

function itemRef(it) {
  const low = it.ref_low;
  const high = it.ref_high;
  const hasLow = low !== null && low !== undefined && low !== '';
  const hasHigh = high !== null && high !== undefined && high !== '';
  if (hasLow && Number(low) > 0 && hasHigh) return `参考 ${numTrim(low)}-${numTrim(high)}`;
  if (hasHigh) return `参考 <${numTrim(high)}`;
  if (hasLow && Number(low) > 0) return `参考 >${numTrim(low)}`;
  if (it.ref_text) return `参考 ${it.ref_text}`;
  return '参考 —';
}

/* ------------------------------ 转录文本 ------------------------------ */

function splitLines(text) {
  return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function linesForPage(transcript, pageNo) {
  const tr = Array.isArray(transcript) ? transcript : [];
  const match = tr.filter((e) => e && Number(e.page) === pageNo && String(e.text || '').trim());
  const src = match.length ? match : tr.filter((e) => e && String(e.text || '').trim());
  const out = [];
  for (const e of src) out.push(...splitLines(e.text));
  return out;
}

function transcriptText(transcript, pageNo, maxChars = 900) {
  const lines = linesForPage(transcript, pageNo);
  const text = lines.join(' ');
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/* ------------------------------ 提交入参 ------------------------------ */

function parseDatePrefix(s) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s || '').trim());
  return m ? m[1] : '';
}

function buildRecordPayload(record, f) {
  const rawDateHosp = String(f.dateHosp.value || '').trim();
  const m = /^(\d{4}-\d{2}-\d{2})\s*[·•\-]?\s*(.*)$/.exec(rawDateHosp);
  const visitDate = m ? m[1] : '';
  const hospital = m ? m[2].trim() : rawDateHosp;
  return {
    category: f.category.value || record.category || '其他',
    title: String(f.title.value || '').trim() || record.title || '未命名报告',
    exam_item: record.exam_item || '',
    visit_date: visitDate,
    hospital,
    department: record.department || '',
    doctor: record.doctor || '',
    chief_complaint: record.chief_complaint || '',
    findings: record.findings || '',
    diagnosis: String(f.diagnosis.value || '').trim(),
    treatment: record.treatment || '',
    notes: record.notes || '',
    next_visit_date: parseDatePrefix(f.nextVisit.value),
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

/* ------------------------------ 页面 ------------------------------ */

/**
 * @param {{hash:string, params:{jobId:string}, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p06-verify'));

  const root = el('div', { class: 'p06' });
  const jobId = String((ctx.params && ctx.params.jobId) || '');
  const hash = String(ctx.hash || '');

  /* ---------------- 取 job：不存在 / 失败 → 可见错误态（ready 仍置 1） ---------------- */
  let job = null;
  try {
    job = await aiApi.job(encodeURIComponent(jobId));
  } catch (e) {
    root.classList.add('p06--error');
    if (e && e.status === 404) {
      root.appendChild(errorState('识别任务不存在', `未找到识别任务 #${jobId}，可能尚未创建或已被清理。请从「添加资料」重新上传或打开病历档案。`, hash));
    } else {
      console.warn('[p06] 识别任务加载失败：', e && e.message);
      root.appendChild(errorState('识别任务加载失败', (e && e.message) || '未知错误', hash));
    }
    return root;
  }

  const draft = (job && job.draft && typeof job.draft === 'object' && !Array.isArray(job.draft)) ? job.draft : {};
  const items = Array.isArray(draft.items) ? draft.items : [];
  const record = (draft.record && typeof draft.record === 'object' && !Array.isArray(draft.record)) ? draft.record : {};
  const cost = (draft.cost && typeof draft.cost === 'object' && !Array.isArray(draft.cost)) ? draft.cost : null;

  /* ---------------- 写入口门控 ----------------
   * 确认入库 / 全部确认 = POST /api/ai/jobs/:id/commit → acl.requireWrite(job.member_id)。
   * jobView 未带 member_id：优先 draft 内字段，缺失时经任务首个附件（GET /api/files/:id）反查成员；
   * 都拿不到时退化为 canWriteAnyMember()（viewer / 全只读账号一律不可提交，不渲染任何写按钮）。
   */
  let jobMemberId = Number(draft.member_id) || (record ? Number(record.member_id) || 0 : 0);
  if (!jobMemberId) {
    const firstFileId = ((Array.isArray(job.files) ? job.files : []).find((f) => f && f.id) || {}).id;
    if (firstFileId) {
      try {
        const meta = await filesApi.get(firstFileId);
        jobMemberId = Number(meta && meta.member_id) || 0;
      } catch (e) {
        console.warn('[p06] 附件元数据加载失败：', e && e.message);
      }
    }
  }
  const canCommit = jobMemberId ? store.canWriteMember(jobMemberId) : store.canWriteAnyMember();

  function buildRetryBtn(label) {
    const btn = el('button', { class: 'p06-retry', type: 'button' }, [el('span', { text: label || '重试识别' })]);
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await retryJob(jobId);
        await resumeRecognition(jobId, {});
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      } catch (e) {
        console.warn('[p06] 重试识别失败：', e && e.message);
        toastError((e && e.message) || '重试识别失败');
        btn.disabled = false;
      }
    });
    return btn;
  }

  if (draft.committed) {
    root.classList.add('p06--error');
    root.appendChild(errorState('该任务已确认入库', `识别结果已确认入库（病历 #${draft.record_id ?? '—'}），无需重复核对。`, hash));
    return root;
  }
  if (job.status === 'failed') {
    root.classList.add('p06--error');
    root.appendChild(errorState('识别失败', job.error || '识别任务执行失败，请返回「添加资料」重新上传。', hash));
    root.appendChild(buildRetryBtn('重试识别'));
    return root;
  }
  if (job.stage !== 'ready' || !record.title) {
    root.classList.add('p06--error');
    root.appendChild(errorState('尚未完成抽取', `${stageLabel(job)}，请稍候。`, hash));
    root.appendChild(buildRetryBtn('重试识别'));
    return root;
  }

  /* ---------------- 数据派生 ---------------- */
  const files = Array.isArray(job.files) ? job.files : [];
  const fileName = (files[0] && files[0].original_name) || '';
  if (ctx.setTitle) ctx.setTitle(fileName ? `报告核对 · ${fileName}` : '报告核对');

  const lowCount = items.filter((it) => it.needs_review).length;
  const pendingCount = items.filter((it) => !it.indicator_id).length;
  const costCount = cost ? 1 : 0;
  const maxFilePage = files.reduce((m, f) => Math.max(m, Number(f.page_count) || 0), 0);
  const pagesTotal = Math.max(1, Number(job.pages_total) || maxFilePage || 1);

  const state = {
    previewPage: (() => {
      const p = Number(items[0] && items[0].page);
      return Number.isInteger(p) && p >= 1 ? Math.min(p, pagesTotal) : 1;
    })(),
    pdfMode: false,
  };
  const checked = new Set();
  let busy = false;
  let pdfToken = 0;

  const pdfFile = () => files.find((f) => /pdf/i.test(`${f.original_name || ''}`))
    || files.find((f) => /pdf/i.test(`${f.mime_type || ''}`))
    || files[0]
    || null;

  /* ================= 状态条 [264,85,1152,50] ================= */
  const zeroItems = items.length === 0;
  const overSix = items.length > 6;
  // 精简短句（保留关键数字：指标数 / 费用数 / 低置信数；与移动端 m-verify 提醒条同口径）
  const statusText = `已提取 ${items.length} 项指标 · ${costCount} 笔费用 · 低置信 ${lowCount}`
    + (draft.truncated ? `（内容过长，仅抽取前 ${Number(draft.prompt_chars) || 0} 字）` : '');
  const btnAll = el('button', { class: 'p06-all', type: 'button' }, [el('span', { text: `全部确认（${items.length} 项）` })]);
  root.appendChild(el('div', { class: 'p06-status' }, [
    el('span', { class: 'p06-status__ico', 'aria-hidden': 'true', html: WARN_SVG }),
    el('span', { class: 'p06-status__t', text: statusText, title: statusText }),
    // 写入口门控：不可写成员 → 不渲染「全部确认」（避免可提交按钮）
    canCommit ? btnAll : null,
  ]));

  // 状态条文字右边缘与按钮左边缘留 8px 间距；按钮按文案变宽时，文字宽度按按钮实际位置收窄
  function fitStatusText() {
    const t = root.querySelector('.p06-status__t');
    const btn = root.querySelector('.p06-all');
    if (t && btn) {
      const avail = btn.offsetLeft - 41 - 8;
      if (avail > 0) t.style.width = `${avail}px`;
    }
  }
  fitStatusText();

  /* ================= 三栏 ================= */
  const col1 = el('div', { class: 'p06-col p06-col--pv' });
  const col2 = el('div', { class: 'p06-col p06-col--tr' });
  const col3 = el('div', { class: 'p06-col p06-col--ck' });
  root.appendChild(col1);
  root.appendChild(col2);
  root.appendChild(col3);

  /* ---------------- 栏 1：原件预览 ---------------- */
  const pvTitle = el('span', { class: 'p06-pvtitle' });
  const prevBtn = el('button', { class: 'p06-pvnavbtn p06-pvnavbtn--prev', type: 'button', 'aria-label': '上一页', html: CHEV_L });
  const nextBtn = el('button', { class: 'p06-pvnavbtn p06-pvnavbtn--next', type: 'button', 'aria-label': '下一页', html: CHEV_R });
  const modeBtn = el('button', { class: 'p06-mode', type: 'button' });
  const pv = el('div', { class: 'p06-pv' });

  col1.appendChild(el('div', { class: 'p06-pvhead' }, [pvTitle, modeBtn]));
  col1.appendChild(prevBtn);
  col1.appendChild(nextBtn);
  col1.appendChild(pv);

  function paintPdfView() {
    const token = ++pdfToken;
    const msg = el('div', { class: 'p06-pvempty', text: '正在加载原件…' });
    const canvas = el('canvas', { class: 'p06-pvcanvas' });
    pv.appendChild(msg);
    pv.appendChild(canvas);
    const f = pdfFile();
    if (!f) { msg.textContent = '该任务没有可预览的原件文件'; return; }
    (async () => {
      try {
        const pdf = await import('../pdf.js');
        const doc = await pdf.openPdf(filesApi.url(f.id));
        if (token !== pdfToken) { await pdf.closePdf(doc); return; }
        const total = Number(pdf.pageCount(doc)) || 0;
        if (!total) {
          msg.textContent = '原件 PDF 没有可渲染的页面（存根文件）';
          await pdf.closePdf(doc);
          return;
        }
        // 预览页码可能来自转录页（如 6/26），超出 PDF 实际页数时回落首页，避免 pdf.js「Invalid page request」
        const pageNo = Math.min(Math.max(1, state.previewPage), total);
        await pdf.renderPage(canvas, doc, pageNo, { scale: 1 });
        if (token !== pdfToken) { await pdf.closePdf(doc); return; }
        msg.remove();
        await pdf.closePdf(doc);
      } catch (e) {
        if (token !== pdfToken) return;
        msg.textContent = `原件渲染失败：${(e && e.message) || '未知错误'}`;
        console.warn('[p06] 原件渲染失败：', e && e.message);
      }
    })();
  }

  function paintTranscriptView() {
    const lines = linesForPage(job.transcript, state.previewPage);
    // 高亮块固定落位（第 3、4 行占位，门禁块必须命中）
    pv.appendChild(el('div', { class: 'p06-hl p06-hl--1' }));
    pv.appendChild(el('div', { class: 'p06-hl p06-hl--2' }));
    if (!lines.length) {
      pv.appendChild(el('div', { class: 'p06-pvempty', text: '暂无转录文本，可切换「原件 PDF」查看原件' }));
      return;
    }
    const hlCount = Math.min(2, items.filter((it) => it.needs_review).length);
    const abnItems = items.filter((it) => it.flag && it.flag !== 'normal' && !it.needs_review);
    pv.appendChild(el('span', { class: 'p06-tline p06-tline--title', text: lines[0] }));
    if (lines[1]) pv.appendChild(el('span', { class: 'p06-tline p06-tline--meta', text: lines[1] }));
    const body = lines.slice(2);
    body.forEach((t, i) => {
      let cls = 'p06-tline p06-tline--body';
      if (i < hlCount) cls += ' is-hl';
      else if (abnItems.some((it) => it.raw_name && t.includes(it.raw_name))) cls += ' is-danger';
      const top = i === 0 ? 70 : i === 1 ? 102 : 130 + (i - 2) * 24;
      pv.appendChild(el('span', {
        class: cls,
        text: t,
        title: t,
        style: { top: `${top}px`, left: `${i < hlCount ? 21 : 15}px` },
      }));
    });
  }

  function paintPreview() {
    pdfToken += 1;
    pv.textContent = '';
    pvTitle.textContent = `原件（第 ${state.previewPage} / ${pagesTotal} 页）`;
    modeBtn.textContent = state.pdfMode ? '转录文本' : '原件 PDF';
    prevBtn.disabled = state.previewPage <= 1;
    nextBtn.disabled = state.previewPage >= pagesTotal;
    if (state.pdfMode) paintPdfView();
    else paintTranscriptView();
  }

  prevBtn.addEventListener('click', () => {
    if (state.previewPage <= 1) return;
    state.previewPage -= 1;
    paintPreview();
  });
  nextBtn.addEventListener('click', () => {
    if (state.previewPage >= pagesTotal) return;
    state.previewPage += 1;
    paintPreview();
  });
  modeBtn.addEventListener('click', () => {
    state.pdfMode = !state.pdfMode;
    paintPreview();
  });

  paintPreview();

  /* ---------------- 栏 2：转录与病历 ---------------- */
  col2.appendChild(el('div', { class: 'p06-c2head', text: '病历字段（AI 草稿 · 可编辑）' }));

  const titleIn = el('input', { class: 'p06-input', type: 'text', value: record.title || '', placeholder: '标题' });
  const catSel = el('select', { class: 'p06-input p06-input--sel' },
    CATEGORIES.map((c) => el('option', { value: c, text: c })));
  catSel.value = CATEGORIES.includes(record.category) ? record.category : '其他';
  const dateHospIn = el('input', {
    class: 'p06-input', type: 'text',
    value: [record.visit_date, record.hospital].filter(Boolean).join(' · '),
    placeholder: 'YYYY-MM-DD · 机构',
  });
  const diagIn = el('input', { class: 'p06-input', type: 'text', value: record.diagnosis || '', placeholder: '诊断 / 结论' });
  const nextVisitIn = el('input', { class: 'p06-input', type: 'text', value: '', placeholder: 'YYYY-MM-DD' });
  nextVisitIn.value = `${record.next_visit_date || ''}${record.notes ? `（${record.notes}）` : ''}`;

  const fldDefs = [
    { label: '标题', node: titleIn },
    { label: '分类', node: catSel },
    { label: '日期 / 机构', node: dateHospIn },
    { label: '诊断 / 结论', node: diagIn, warn: true },
    { label: '复诊日期', node: nextVisitIn, warn: true },
  ];
  fldDefs.forEach((d, i) => {
    col2.appendChild(el('div', { class: `p06-fld${d.warn ? ' p06-fld--warn' : ''}`, style: { top: `${42 + i * 63}px` } }, [
      el('span', { class: 'p06-flabel', text: d.label }),
      d.node,
    ]));
  });
  // 只读账号：草稿字段不开放编辑（无可提交按钮，编辑值不落库）
  if (!canCommit) {
    for (const d of fldDefs) {
      if (d.node && d.node.tagName === 'INPUT') d.node.readOnly = true;
      else if (d.node && d.node.tagName === 'SELECT') d.node.disabled = true;
    }
  }

  const fieldRefs = { title: titleIn, category: catSel, dateHosp: dateHospIn, diagnosis: diagIn, nextVisit: nextVisitIn };

  // raw（[634,509,392,100] 占位容器；无底色，不参与门禁块）
  col2.appendChild(el('div', { class: 'p06-raw', 'aria-hidden': 'true' }));

  // raw-box [634,619,392,181] r8 bg --bg-head（BIG 门禁块）
  const rawText = transcriptText(job.transcript, state.previewPage, 900);
  const chunks = [];
  if (rawText) {
    const size = 110;
    for (let k = 0; k < 3; k++) {
      const part = rawText.slice(k * size, (k + 1) * size);
      if (part) chunks.push(part);
    }
  }
  const rawBody = el('div', { class: 'p06-rawbody' });
  if (chunks.length) {
    for (const c of chunks) rawBody.appendChild(el('p', { class: 'p06-rawp', text: `……${c}……` }));
  } else {
    rawBody.appendChild(el('p', { class: 'p06-rawp', text: '暂无转录文本' }));
  }
  const rawToggle = el('button', { class: 'p06-rawtoggle', type: 'button' }, [el('span', { text: '展开 ∨' })]);
  const rawBox = el('div', { class: 'p06-rawbox' }, [
    el('div', { class: 'p06-rawhead' }, [
      el('span', { class: 'p06-rawtitle', text: `逐字转录原文（${Number(draft.pages) || pagesTotal} 页 · 折叠）` }),
      rawToggle,
    ]),
    rawBody,
  ]);
  col2.appendChild(rawBox);
  let rawOpen = false;
  rawToggle.addEventListener('click', () => {
    rawOpen = !rawOpen;
    rawBox.classList.toggle('is-open', rawOpen);
    rawToggle.textContent = rawOpen ? '收起 ∧' : '展开 ∨';
  });

  /* ---------------- 栏 3：指标费用核对 ---------------- */
  const indTitle = el('span', { class: 'p06-indtitle', text: `指标核对（${items.length}）` });
  const indMeta = el('span', { class: 'p06-indmeta', text: `低置信 ${lowCount} · 待归一 ${pendingCount}` });
  const indToggle = el('button', { class: 'p06-indtoggle', type: 'button', text: `展开全部指标（${items.length}）` });
  col3.appendChild(el('div', { class: 'p06-ckhead' }, [indTitle, indMeta, indToggle]));

  const indBox = el('div', { class: 'p06-indbox' });
  col3.appendChild(indBox);

  function buildRow(it, idx) {
    const tone = itemRowTone(it);
    const tag = itemTag(it);
    const tagW = 16 + String(tag.text).length * 9;
    const initialOn = checked.has(idx);
    const chk = el('button', { class: `p06-check${initialOn ? ' is-on' : ''}`, type: 'button', 'aria-pressed': initialOn ? 'true' : 'false' }, [
      el('span', { class: 'p06-check__box', 'aria-hidden': 'true', html: CHECK_SVG }),
    ]);
    // 写入口门控：不可提交时指标勾选不可交互（避免出现可提交按钮）
    if (canCommit) {
      chk.addEventListener('click', () => {
        if (checked.has(idx)) { checked.delete(idx); chk.classList.remove('is-on'); chk.setAttribute('aria-pressed', 'false'); }
        else { checked.add(idx); chk.classList.add('is-on'); chk.setAttribute('aria-pressed', 'true'); }
      });
    } else {
      chk.disabled = true;
    }

    const name = it.indicator_name || it.std_name || it.raw_name || `指标 ${idx + 1}`;
    const loc = el('span', { class: 'p06-loc', text: '定位原文' });
    loc.addEventListener('click', () => {
      const p = Number(it.page);
      if (Number.isInteger(p) && p >= 1) {
        state.previewPage = Math.min(p, pagesTotal);
        state.pdfMode = false;
        paintPreview();
      }
    });

    const row = el('div', { class: `p06-ind p06-ind--${tone}` }, [
      el('div', { class: 'p06-ind__c1' }, [
        el('span', { class: 'p06-ind__n', text: name, title: name }),
        el('div', { class: 'p06-ind__meta' }, [
          el('span', { class: 'p06-tag', style: { width: `${tagW}px`, background: tag.bg }, text: tag.text }),
          loc,
        ]),
      ]),
      el('div', { class: 'p06-ind__c2' }, [
        el('span', { class: `p06-ind__v${it.flag && it.flag !== 'normal' ? ' is-abn' : ''}`, text: itemValueText(it) }),
        itemHasValue(it) ? el('span', { class: 'p06-ind__ref', text: itemRef(it) }) : null,
      ]),
      chk,
    ]);
    return { row, chk };
  }

  let indOpen = false;
  function renderRows() {
    indBox.textContent = '';
    if (zeroItems) {
      indBox.appendChild(el('div', { class: 'p06-indempty', text: '未识别到指标' }));
      return;
    }
    const list = items.map((it, idx) => ({ it, idx }));
    const view = indOpen ? list : list.slice(0, 6);
    view.forEach(({ it, idx }, i) => {
      const { row } = buildRow(it, idx);
      if (!indOpen) row.style.top = `${42 + i * 63}px`;
      indBox.appendChild(row);
    });
  }
  renderRows();

  indToggle.addEventListener('click', () => {
    indOpen = !indOpen;
    indBox.classList.toggle('is-open', indOpen);
    indToggle.textContent = indOpen ? '收起指标列表' : `展开全部指标（${items.length}）`;
    renderRows();
  });
  indToggle.style.display = overSix ? '' : 'none';

  // cost-box [1072,572,328,85] r8 bg --bg-head（BIG）
  const costBox = el('div', { class: 'p06-costbox' }, [
    el('div', { class: 'p06-costtitle', text: `费用识别（${costCount} 笔）` }),
  ]);
  if (cost) {
    costBox.appendChild(el('div', { class: 'p06-cr' }, [
      el('span', { class: 'p06-cr__n', text: cost.item || '—', title: cost.item || '' }),
      el('span', { class: 'p06-cr__a', text: moneyOrDash(cost.amount_total) }),
      el('span', { class: 'p06-cr__p', text: `医保 ${numTrim(cost.amount_insurance || 0)} · 自付 ${numTrim(cost.amount_self || 0)}` }),
    ]));
    if (cost.valid === false && cost.error) {
      costBox.appendChild(el('div', { class: 'p06-cr__err', text: String(cost.error) }));
    }
  } else {
    costBox.appendChild(el('div', { class: 'p06-cr__none', text: '未识别到费用信息' }));
  }
  col3.appendChild(costBox);

  function moneyOrDash(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return `¥ ${num(n, Number.isInteger(n) ? 0 : 1)}`;
  }

  // foot y667：确认入库 198×40 / 存为草稿 120×40
  const saveBtn = el('button', { class: 'p06-save', type: 'button' }, [el('span', { text: '确认入库' })]);
  const backBtn = el('button', { class: 'p06-back', type: 'button' }, [el('span', { text: '存为草稿' })]);
  // 写入口门控：任务所属成员不可写 → 只保留查看，不渲染可提交按钮（简短一行说明）
  col3.appendChild(canCommit
    ? el('div', { class: 'p06-foot' }, [saveBtn, backBtn])
    : el('div', { class: 'p06-foot p06-foot--ro' }, [el('span', { class: 'p06-rohint', text: '当前账号对该成员只读' })]));

  backBtn.addEventListener('click', () => {
    ctx.navigate('#/records');
  });

  /* ---------------- 提交 ---------------- */
  const setBusy = (v) => {
    busy = v;
    saveBtn.disabled = v;
    btnAll.disabled = v;
    backBtn.disabled = v;
  };

  const doCommit = async (all) => {
    if (busy) return;
    setBusy(true);
    const set = all ? new Set(items.map((_, i) => i)) : new Set([...checked].filter((i) => i < items.length));
    const payload = {
      record: buildRecordPayload(record, fieldRefs),
      items: buildItemsPayload(items, set, record),
      cost: buildCostPayload(cost),
      attach_file_ids: files.map((f) => f.id),
    };
    try {
      const res = await aiApi.commit(job.id, payload);
      toastOk('已确认入库，正在打开病历详情');
      ctx.navigate(`#/records/${res.record_id}`);
    } catch (e) {
      console.warn('[p06] 确认入库失败：', e && e.message);
      toastError((e && e.message) || '确认入库失败');
      setBusy(false);
    }
  };

  saveBtn.addEventListener('click', () => { doCommit(false); });
  btnAll.addEventListener('click', () => { doCommit(true); });

  return root;
}

export default { render };
