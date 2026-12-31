/**
 * P18b-2 移动端上传（#/add，无 tabbar）。
 *
 * 几何：右上计数 chip 67×24 @307,56；4 成员 chip 60×30 @y125；拖拽卡 358×180 r14 @16,167（BIG）；
 *      3 模式 chip @94/156/218,256；AI/手工两卡 358×52 @16,359/419；
 *      进度卡 358×47 @16,483 + 轨道 334×5 @28,515 + 填充 200×5 brand；上传按钮 358×46 @16,542。
 * 功能：选文件（拍照 / 相册 / PDF / 拖拽）→ createUploadQueue 真实进度上传 →
 *      AI 模式建 job 后调 resumeRecognition 续传；失败保留 jobId/文件，按钮转「继续识别/重试识别」。
 *      进度条初始宽度按基线 200px（未开始时的占位），上传中按真实 ratio 更新。
 *
 * 预填衔接（来自 #/capture 拍照上传成功）：
 *      m-capture 把 { fileId, name, size, member_id, ts } 写入 sessionStorage('m-add-prefill') 后跳 #/add；
 *      本页初始化读取并立即清除该键：仅当文件属于可写成员且未过期时预选该成员，
 *      在队列展示「已上传」行并设置 uploadedFileIds=[fileId]；点「开始识别」跳过重复上传直接
 *      createJob + resumeRecognition，手工模式用该 fileId 打开手工录入弹窗；移除后可重新选择。
 *
 * 选择方式（拍照 / 相册 / PDF / 拖拽）用原生 <label for> 关联对应 input（保留在 DOM，非 display:none /
 * 非 pointer-events:none；拍照 input 显式 capture="environment"），提升手机浏览器兼容性。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { members as membersApi } from '../../api.js';
import { createUploadQueue } from '../../components/upload-queue.js';
import { createJob, resumeRecognition, getJob } from '../../ai.js';
import { openManualRecordModal } from '../../components/manual-record-form.js';
import { toastOk, toastWarn, toastError } from '../../components/toast.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteAnyMember, canWriteMember } from '../../store.js';
import { bytes as fmtBytes } from '../../format.js';

const MAX_FILES = 3;
const PREFILL_KEY = 'm-add-prefill';
const PREFILL_TTL_MS = 30 * 60 * 1000;

/* 静态 SVG 常量（纯装饰，不注入用户数据） */
const SVG_DROP = '<svg width="34" height="34" viewBox="0 0 34 34" fill="none"><path d="M17 22V8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M11 13.5L17 7.5l6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 21.5v2.2A3.3 3.3 0 0 0 9.3 27h15.4a3.3 3.3 0 0 0 3.3-3.3v-2.2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
const SVG_CAM = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="1.8" y="4.6" width="12.4" height="9" rx="2" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="9.1" r="2.2" stroke="currentColor" stroke-width="1.4"/><path d="M5.6 4.6l.8-1.5h3.2l.8 1.5" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
const SVG_IMAGE = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="1.6" y="2.6" width="12.8" height="10.8" rx="2" stroke="currentColor" stroke-width="1.4"/><circle cx="5.6" cy="6.4" r="1.2" fill="currentColor"/><path d="M2.4 11.2l3.4-3 2.4 2.1 2-1.7 3.4 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SVG_PDF = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M4 1.8h5.2L12.6 5v9.2H4V1.8z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M9.2 1.8V5h3.4" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M5.8 9.6h4.4M5.8 11.7h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
const SVG_AI = '<svg width="18" height="18" viewBox="0 0 20 20" fill="none"><path d="M10 2.6l1.7 4.2 4.2 1.7-4.2 1.7L10 14.4l-1.7-4.2L4.1 8.5l4.2-1.7L10 2.6z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M15.6 13.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
const SVG_PEN = '<svg width="18" height="18" viewBox="0 0 20 20" fill="none"><path d="M13.6 3.4l3 3L7 16H4v-3l9.6-9.6z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M12.2 4.8l3 3" stroke="currentColor" stroke-width="1.4"/></svg>';

/**
 * 读取并清理 #/add 预填（sessionStorage）。
 * 任何异常（解析失败 / 过期 / 成员不可写）都返回 null，且键已移除，避免重复带入。
 * @param {Array<{id:number|string,name:string}>} writableMembers
 * @returns {{fileId:number, name:string, size:number, member:object}|null}
 */
function readPrefill(writableMembers) {
  let raw = null;
  try { raw = sessionStorage.getItem(PREFILL_KEY); } catch { raw = null; }
  if (!raw) return null;
  try { sessionStorage.removeItem(PREFILL_KEY); } catch { /* 忽略 */ }
  let obj = null;
  try { obj = JSON.parse(raw); } catch { obj = null; }
  if (!obj || typeof obj !== 'object') return null;
  const fileId = Number(obj.fileId);
  if (!Number.isFinite(fileId) || fileId <= 0) return null;
  const ts = Number(obj.ts);
  if (Number.isFinite(ts) && ts > 0 && (Date.now() - ts) > PREFILL_TTL_MS) return null;
  const mid = Number(obj.member_id);
  const m = (writableMembers || []).find((x) => Number(x.id) === mid);
  if (!m) return null; // 文件不属于可写成员 → 忽略
  return {
    fileId: Math.trunc(fileId),
    name: String(obj.name || `photo-${Math.trunc(fileId)}.jpg`),
    size: Math.max(0, Number(obj.size) || 0),
    member: m,
  };
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-add.css');

  const navigate = (ctx && typeof ctx.navigate === 'function') ? ctx.navigate : (h) => { location.hash = h; };
  const root = el('div', { class: 'm-add' });

  /* ---------- 成员 ---------- */
  let members = [];
  try {
    const list = await membersApi.list();
    members = Array.isArray(list) ? list : [];
  } catch (e) {
    console.warn('[m-add] 成员加载失败：', e && e.message);
  }
  let member = null;

  /* ---------- 头部 ---------- */
  const backBtn = el('button', { class: 'mad-back', type: 'button', 'aria-label': '返回' }, ['‹']);
  backBtn.addEventListener('click', () => navigate('#/records'));
  root.appendChild(backBtn);
  root.appendChild(el('div', { class: 'mad-title', text: '添加资料' }));

  /* ---------- 写入口门控 ----------
   * 上传 / 建 job / 手工录入都要 acl.requireWrite(member_id)：只读账号（无可写成员）整页只读提示，
   * 不渲染拖拽卡 / 拍照相册 PDF / 开始识别 / 手工录入 等可点写入口；成员只写部分时归档成员只列可写的。
   */
  const writableMembers = members.filter((m) => canWriteMember(m.id));
  // 读预填放门控之前：只读页面也顺手消费掉 sessionStorage 键，避免污染后续可写会话
  const prefill = readPrefill(writableMembers);
  if (!canWriteAnyMember() || !writableMembers.length) {
    root.appendChild(el('div', { class: 'fh-todo mad-ro' }, [
      el('div', { class: 'fh-todo__title', text: '当前账号无可写成员，无法添加资料' }),
      el('div', { class: 'fh-todo__desc', text: '只读账号仅可查看已授权的档案内容。' }),
      el('a', { class: 'fh-btn fh-btn--primary', href: '#/records', text: '返回档案' }),
    ]));
    return root;
  }
  member = (prefill && prefill.member) || writableMembers[0] || null;

  const countChip = el('div', { class: 'mad-count', text: `0 / ${MAX_FILES} 选择` });
  root.appendChild(countChip);

  /* ---------- 归档成员 ---------- */
  root.appendChild(el('div', { class: 'mad-label', text: '归档成员' }));
  const memberBtns = [];
  writableMembers.slice(0, 4).forEach((m, i) => {
    const active = !!(member && Number(member.id) === Number(m.id));
    const btn = el('button', {
      class: `mad-member${active ? ' is-active' : ''}`,
      type: 'button',
      style: { left: `${16 + i * 68}px` },
      text: m.name,
    });
    btn.addEventListener('click', () => {
      member = m;
      for (const o of memberBtns) o.btn.classList.toggle('is-active', o.btn === btn);
    });
    memberBtns.push({ btn, m });
    root.appendChild(btn);
  });

  /* ---------- 选择中的文件 ---------- */
  // files 项：新选文件 = File；预填已上传 = { preuploaded:true, id, name, size }
  let files = [];
  let mode = 'ai';
  let busy = false;
  let jobId = null;
  let uploadedFileIds = [];

  /* ---------- 拖拽卡 + 3 个模式 chip ---------- */
  const drop = el('label', { class: 'mad-drop', for: 'mad-alb-file', 'data-name': '拖拽卡' }, [
    el('span', { class: 'mad-drop__ico', 'aria-hidden': 'true', html: SVG_DROP }),
    el('span', { class: 'mad-drop__tip', text: '拖拽文件到此处，或点下方选择方式' }),
    el('span', { class: 'mad-drop__hint', text: '支持 PDF（含扫描件）、JPG/PNG/WEBP 照片，单个 ≤ 200MB' }),
  ]);
  root.appendChild(drop);

  /* 文件输入：视觉隐藏但保留在 DOM（非 display:none / 非 pointer-events:none），供 label[for] 原生关联 */
  const camInput = el('input', { id: 'mad-cam-file', class: 'mad-file', type: 'file', accept: 'image/*', tabindex: '-1' });
  camInput.setAttribute('capture', 'environment');
  const albInput = el('input', { id: 'mad-alb-file', class: 'mad-file', type: 'file', accept: 'image/*', multiple: true, tabindex: '-1' });
  const pdfInput = el('input', { id: 'mad-pdf-file', class: 'mad-file', type: 'file', accept: 'application/pdf,.pdf', multiple: true, tabindex: '-1' });
  root.appendChild(camInput);
  root.appendChild(albInput);
  root.appendChild(pdfInput);

  const modeDefs = [
    { key: 'cam', cls: 'mad-mode--cam', label: '拍照', input: camInput, icon: SVG_CAM },
    { key: 'alb', cls: 'mad-mode--alb', label: '相册', input: albInput, icon: SVG_IMAGE },
    { key: 'pdf', cls: 'mad-mode--pdf', label: 'PDF 文件', input: pdfInput, icon: SVG_PDF },
  ];
  const modeBtns = [];
  for (const d of modeDefs) {
    const btn = el('label', {
      class: `mad-mode ${d.cls}${d.key === 'cam' ? ' is-active' : ''}`,
      for: d.input.id,
      role: 'button',
      tabindex: '0',
    }, [
      el('span', { class: 'mad-mode__ico', 'aria-hidden': 'true', html: d.icon }),
      el('span', { class: 'mad-mode__t', text: d.label }),
    ]);
    // 原生 label[for] 默认行为直接打开对应 input（保留在用户手势内）；此处只同步高亮与忙态
    btn.addEventListener('click', (e) => {
      if (busy) { e.preventDefault(); return; }
      for (const b of modeBtns) b.classList.toggle('is-active', b === btn);
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      if (busy) return;
      for (const b of modeBtns) b.classList.toggle('is-active', b === btn);
      try { d.input.click(); } catch (err) {
        console.warn('[m-add] 无法打开文件选择：', err && err.message);
        toastError('无法打开文件选择器');
      }
    });
    modeBtns.push(btn);
    root.appendChild(btn);
  }

  drop.addEventListener('click', (e) => { if (busy) e.preventDefault(); });
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  drop.addEventListener('dragover', (e) => { stop(e); drop.classList.add('is-over'); });
  drop.addEventListener('dragleave', (e) => { stop(e); drop.classList.remove('is-over'); });
  drop.addEventListener('drop', (e) => {
    stop(e);
    drop.classList.remove('is-over');
    if (busy) return;
    addFiles(Array.from((e.dataTransfer && e.dataTransfer.files) || []));
  });

  /* ---------- 两张方式卡 ---------- */
  const optAi = el('button', { class: 'mad-opt mad-opt--ai is-active', type: 'button' }, [
    el('span', { class: 'mad-opt__radio', 'aria-hidden': 'true' }),
    el('span', { class: 'mad-opt__t', text: 'AI 智能识别（推荐）' }),
    el('span', { class: 'mad-opt__d', text: '自动转录+指标+费用草稿' }),
    el('span', { class: 'mad-opt__ico', 'aria-hidden': 'true', html: SVG_AI }),
  ]);
  const optManual = el('button', { class: 'mad-opt mad-opt--manual', type: 'button' }, [
    el('span', { class: 'mad-opt__radio', 'aria-hidden': 'true' }),
    el('span', { class: 'mad-opt__t', text: '手工录入' }),
    el('span', { class: 'mad-opt__d', text: '直接填表并上传附件' }),
    el('span', { class: 'mad-opt__ico', 'aria-hidden': 'true', html: SVG_PEN }),
  ]);
  optAi.addEventListener('click', () => setMode('ai'));
  optManual.addEventListener('click', () => setMode('manual'));
  root.appendChild(optAi);
  root.appendChild(optManual);

  function setMode(next) {
    if (busy) return;
    mode = next;
    optAi.classList.toggle('is-active', next === 'ai');
    optManual.classList.toggle('is-active', next === 'manual');
    submitBtn.textContent = next === 'ai' ? '开始识别' : '上传并填表';
  }

  /* ---------- 进度卡 + 轨道 ---------- */
  const progLeft = el('span', { class: 'mad-prog__t', text: `本批 0 个文件` });
  const progRight = el('span', { class: 'mad-prog__s', text: '等待选择文件' });
  root.appendChild(el('div', { class: 'mad-prog', 'data-name': '进度卡' }, [progLeft, progRight]));
  const fill = el('span', { class: 'mad-fill', 'data-name': '进度填充' });
  root.appendChild(el('div', { class: 'mad-track', 'data-name': '进度轨道' }, [fill]));

  const submitBtn = el('button', { class: 'mad-submit', type: 'button', text: '开始识别' });
  root.appendChild(submitBtn);

  /* ---------- 队列明细（预填已上传行 + 上传中的队列） ---------- */
  let queue = null;
  const prefillBox = el('div', { class: 'mad-prefill' });
  const uploadBox = el('div', { class: 'mad-uploadbox' });
  const queueBox = el('div', { class: 'mad-queue' }, [prefillBox, uploadBox]);
  root.appendChild(queueBox);

  function refreshCount() {
    countChip.textContent = `${files.length} / ${MAX_FILES} 选择`;
    progLeft.textContent = `本批 ${files.length} 个文件`;
    if (busy) return;
    if (!files.length) { progRight.textContent = '等待选择文件'; return; }
    const preDone = files.filter((f) => f && f.preuploaded).length;
    if (preDone === files.length) {
      progRight.textContent = '已上传';
      fill.style.width = '334px';
      return;
    }
    progRight.textContent = `已选 ${files.length} 个，待上传`;
  }

  function renderPrefill() {
    prefillBox.textContent = '';
    for (const entry of files) {
      if (!entry || !entry.preuploaded) continue;
      const rm = el('button', {
        class: 'mad-qrow__rm', type: 'button', 'aria-label': `移除 ${entry.name}`, text: '移除',
      });
      rm.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (busy) return;
        removeFile(entry);
      });
      const row = el('div', {
        class: 'fh-upload__item is-done mad-qrow', 'data-file-id': String(entry.id),
      }, [
        el('span', { class: 'fh-upload__name', text: entry.name }),
        el('span', { class: 'fh-upload__meta', text: fmtBytes(entry.size) }),
        el('span', { class: 'mad-qrow__state', text: '已上传' }),
        rm,
      ]);
      prefillBox.appendChild(row);
    }
  }

  function removeFile(entry) {
    const idx = files.indexOf(entry);
    if (idx < 0) return;
    files.splice(idx, 1);
    if (entry.preuploaded) {
      uploadedFileIds = uploadedFileIds.filter((id) => Number(id) !== Number(entry.id));
    }
    renderPrefill();
    refreshCount();
  }

  function addFiles(list) {
    if (!list || !list.length) return;
    const room = MAX_FILES - files.length;
    if (room <= 0) {
      toastWarn(`一批最多 ${MAX_FILES} 个文件，请先上传当前批次`);
      return;
    }
    const picked = list.slice(0, room);
    files = files.concat(picked);
    if (list.length > room) toastWarn(`已按上限截取 ${room} 个文件（一批最多 ${MAX_FILES} 个）`);
    refreshCount();
  }

  const bindInput = (input) => {
    input.addEventListener('change', () => {
      const picked = Array.from(input.files || []);
      input.value = '';
      if (!picked.length) { toastWarn('未选择文件'); return; }
      addFiles(picked);
    });
  };
  bindInput(camInput);
  bindInput(albInput);
  bindInput(pdfInput);

  /* ---------- 上传 + AI 识别 ---------- */
  submitBtn.addEventListener('click', () => {
    if (busy) return;
    if (!member) { toastError('请先选择归档成员'); return; }
    // 双保险：只读页面已不渲染提交按钮，这里再拦一道，避免任何路径对不可写成员发起上传 / 建 job
    if (!canWriteMember(member.id)) { toastError('当前账号对该成员只读，无法添加资料'); return; }
    if (!files.length && !jobId && mode !== 'manual') { toastWarn('请先选择要上传的文件（拍照 / 相册 / PDF）'); return; }
    doRun().catch((e) => {
      console.warn('[m-add] 上传流程异常：', e && e.message);
      toastError((e && e.message) || '上传失败');
      busy = false;
      submitBtn.disabled = false;
    });
  });

  async function startRecognition() {
    const fileIds = uploadedFileIds;
    if (!fileIds.length) throw new Error('没有可识别的已上传文件');
    if (!jobId) {
      progRight.textContent = `${files.length} 完成 · 创建识别任务`;
      const created = await createJob(member.id, fileIds);
      jobId = Number(created.id);
    }
    progRight.textContent = `${files.length} 完成 · 识别中…`;
    await resumeRecognition(jobId, {
      onStage: (stage, info) => {
        if (stage === 'transcribe:progress' && info) {
          progRight.textContent = `转录中 ${Number(info.done) || 0}/${Number(info.total) || 0} 页`;
        } else if (stage === 'extract') {
          progRight.textContent = '抽取指标中…';
        }
      },
    });
    const fresh = await getJob(jobId);
    if (fresh.stage !== 'ready') {
      throw new Error(`已转录 ${Number(fresh.pages_done) || 0}/${Number(fresh.pages_total) || 0} 页`);
    }
  }

  async function doRun() {
    busy = true;
    submitBtn.disabled = true;

    // 已有 job：直接续传，不重复上传
    if (jobId) {
      try {
        await startRecognition();
        busy = false;
        submitBtn.disabled = false;
        toastOk('识别完成，正在打开核对页');
        navigate(`#/verify/${jobId}`);
      } catch (e) {
        const msg = (e && e.message) || 'AI 识别不可用';
        console.warn('[m-add] 继续识别失败：', msg);
        progRight.textContent = `${files.length} 完成 · 识别中断`;
        submitBtn.textContent = '继续识别';
        toastWarn(`AI 识别中断：${msg}`);
        busy = false;
        submitBtn.disabled = false;
      }
      return;
    }

    // 预填已上传项跳过上传，仅上传新选文件
    const preEntries = files.filter((f) => f && f.preuploaded);
    const pending = files.filter((f) => !(f && f.preuploaded));
    const preIds = preEntries.map((f) => Number(f.id)).filter((n) => n > 0);
    const total = files.length;

    uploadBox.textContent = '';
    let done = 0;
    let newIds = [];
    if (pending.length) {
      queue = createUploadQueue();
      for (const f of pending) queue.add(f, { member_id: member.id, doc_kind: '其他' });
      uploadBox.appendChild(queue.el);
      progRight.textContent = `上传中 0 / ${pending.length}`;
      fill.style.width = '0px';

      const res = await queue.start();
      // 真实进度：queue 内部逐项上传，用结果回填总数
      done = res.results.length;
      if (total > 0) fill.style.width = `${Math.round(((preIds.length + done) / total) * 334)}px`;
      if (res.errors.length) {
        progRight.textContent = `失败 ${res.errors.length} / ${pending.length}`;
        const msg = (res.errors[0] && res.errors[0].message) || '上传失败';
        console.warn('[m-add] 上传失败：', msg);
        toastError(`上传失败：${msg}`);
        busy = false;
        submitBtn.disabled = false;
        return;
      }
      newIds = res.results.map((r) => Number((r && r.id) || 0)).filter((n) => n > 0);
    }

    uploadedFileIds = preIds.concat(newIds);
    const doneCount = uploadedFileIds.length;
    progRight.textContent = pending.length ? `${doneCount} 完成` : '已上传';
    if (total > 0) fill.style.width = `${Math.round((doneCount / total) * 334)}px`;

    if (mode === 'manual') {
      busy = false;
      submitBtn.disabled = false;
      await openManualRecordModal({ memberId: member.id, fileIds: uploadedFileIds, navigate });
      return;
    }

    // AI 识别：失败保留队列与 jobId，按钮转为「继续识别」
    try {
      await startRecognition();
      busy = false;
      submitBtn.disabled = false;
      toastOk('识别完成，正在打开核对页');
      navigate(`#/verify/${jobId}`);
    } catch (e) {
      const msg = (e && e.message) || 'AI 识别不可用';
      console.warn('[m-add] AI 识别不可用：', msg);
      progRight.textContent = jobId ? `${doneCount} 完成 · 识别中断` : `${doneCount} 完成 · 识别不可用`;
      submitBtn.textContent = jobId ? '继续识别' : '重试识别';
      toastWarn(jobId ? `AI 识别中断：${msg}` : `AI 识别暂不可用：${msg}`);
      busy = false;
      submitBtn.disabled = false;
    }
  }

  /* ---------- 应用预填（拍照上传结果） ---------- */
  if (prefill) {
    files.push({ preuploaded: true, id: prefill.fileId, name: prefill.name, size: prefill.size });
    uploadedFileIds = [prefill.fileId];
    renderPrefill();
  }

  refreshCount();
  return root;
}

export default { render };
