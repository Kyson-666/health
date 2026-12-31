/**
 * P18b-2 移动端上传（#/add，无 tabbar）。
 *
 * 几何：右上计数 chip 67×24 @307,56；4 成员 chip 60×30 @y125；拖拽卡 358×180 r14 @16,167（BIG）；
 *      3 模式 chip @94/156/218,256；AI/手工两卡 358×52 @16,359/419；
 *      进度卡 358×47 @16,483 + 轨道 334×5 @28,515 + 填充 200×5 brand；上传按钮 358×46 @16,542。
 * 功能：选文件（拍照 / 相册 / PDF / 拖拽）→ createUploadQueue 真实进度上传 →
 *      AI 模式建 job 后调 resumeRecognition 续传；失败保留 jobId/文件，按钮转「继续识别/重试识别」。
 *      进度条初始宽度按基线 200px（未开始时的占位），上传中按真实 ratio 更新。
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

const MAX_FILES = 3;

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
  if (!canWriteAnyMember() || !writableMembers.length) {
    root.appendChild(el('div', { class: 'fh-todo mad-ro' }, [
      el('div', { class: 'fh-todo__title', text: '当前账号无可写成员，无法添加资料' }),
      el('div', { class: 'fh-todo__desc', text: '只读账号仅可查看已授权的档案内容。' }),
      el('a', { class: 'fh-btn fh-btn--primary', href: '#/records', text: '返回档案' }),
    ]));
    return root;
  }
  member = writableMembers[0] || null;

  const countChip = el('div', { class: 'mad-count', text: `0 / ${MAX_FILES} 选择` });
  root.appendChild(countChip);

  /* ---------- 归档成员 ---------- */
  root.appendChild(el('div', { class: 'mad-label', text: '归档成员' }));
  const memberBtns = [];
  writableMembers.slice(0, 4).forEach((m, i) => {
    const btn = el('button', {
      class: `mad-member${i === 0 ? ' is-active' : ''}`,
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
  let files = [];
  let mode = 'ai';
  let busy = false;
  let jobId = null;
  let uploadedFileIds = [];

  /* ---------- 拖拽卡 + 3 个模式 chip ---------- */
  const drop = el('div', { class: 'mad-drop', 'data-name': '拖拽卡' }, [
    el('span', { class: 'mad-drop__ico', 'aria-hidden': 'true' }),
    el('span', { class: 'mad-drop__tip', text: '拖拽文件到此处，或点下方选择方式' }),
    el('span', { class: 'mad-drop__hint', text: '支持 PDF（含扫描件）、JPG/PNG/WEBP 照片，单个 ≤ 200MB' }),
  ]);
  root.appendChild(drop);

  const camInput = el('input', { class: 'mad-file', type: 'file', accept: 'image/*', capture: 'environment', tabindex: '-1' });
  const albInput = el('input', { class: 'mad-file', type: 'file', accept: 'image/*', multiple: true, tabindex: '-1' });
  const pdfInput = el('input', { class: 'mad-file', type: 'file', accept: 'application/pdf,.pdf', multiple: true, tabindex: '-1' });
  root.appendChild(camInput);
  root.appendChild(albInput);
  root.appendChild(pdfInput);

  const modeDefs = [
    { key: 'cam', cls: 'mad-mode--cam', label: '拍照', input: camInput },
    { key: 'alb', cls: 'mad-mode--alb', label: '相册', input: albInput },
    { key: 'pdf', cls: 'mad-mode--pdf', label: 'PDF 文件', input: pdfInput },
  ];
  const modeBtns = [];
  for (const d of modeDefs) {
    const btn = el('button', { class: `mad-mode ${d.cls}${d.key === 'cam' ? ' is-active' : ''}`, type: 'button', text: d.label });
    btn.addEventListener('click', () => {
      if (busy) return;
      for (const b of modeBtns) b.classList.toggle('is-active', b === btn);
      try { d.input.click(); } catch (e) {
        console.warn('[m-add] 无法打开文件选择：', e && e.message);
        toastError('无法打开文件选择器');
      }
    });
    modeBtns.push(btn);
    root.appendChild(btn);
  }

  drop.addEventListener('click', () => {
    if (busy) return;
    try { albInput.click(); } catch (e) { console.warn('[m-add] 无法打开文件选择：', e && e.message); }
  });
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
  ]);
  const optManual = el('button', { class: 'mad-opt mad-opt--manual', type: 'button' }, [
    el('span', { class: 'mad-opt__radio', 'aria-hidden': 'true' }),
    el('span', { class: 'mad-opt__t', text: '手工录入' }),
    el('span', { class: 'mad-opt__d', text: '直接填表并上传附件' }),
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

  /* ---------- 队列明细 ---------- */
  let queue = null;
  const queueBox = el('div', { class: 'mad-queue' });
  root.appendChild(queueBox);

  function refreshCount() {
    countChip.textContent = `${files.length} / ${MAX_FILES} 选择`;
    progLeft.textContent = `本批 ${files.length} 个文件`;
    if (!busy) progRight.textContent = files.length ? `已选 ${files.length} 个，待上传` : '等待选择文件';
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

    queueBox.textContent = '';
    queue = createUploadQueue();
    const total = files.length;
    let done = 0;
    for (const f of files) queue.add(f, { member_id: member.id, doc_kind: '其他' });
    queueBox.appendChild(queue.el);
    progRight.textContent = `上传中 0 / ${total}`;
    fill.style.width = '0px';

    const res = await queue.start();
    // 真实进度：queue 内部逐项上传，用结果回填总数
    done = res.results.length;
    if (total > 0) fill.style.width = `${Math.round((done / total) * 334)}px`;
    if (res.errors.length) {
      progRight.textContent = `失败 ${res.errors.length} / ${total}`;
      const msg = (res.errors[0] && res.errors[0].message) || '上传失败';
      console.warn('[m-add] 上传失败：', msg);
      toastError(`上传失败：${msg}`);
      busy = false;
      submitBtn.disabled = false;
      return;
    }

    uploadedFileIds = res.results.map((r) => Number((r && r.id) || 0)).filter((n) => n > 0);
    progRight.textContent = `${done} 完成`;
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
      progRight.textContent = jobId ? `${done} 完成 · 识别中断` : `${done} 完成 · 识别不可用`;
      submitBtn.textContent = jobId ? '继续识别' : '重试识别';
      toastWarn(jobId ? `AI 识别中断：${msg}` : `AI 识别暂不可用：${msg}`);
      busy = false;
      submitBtn.disabled = false;
    }
  }

  refreshCount();
  return root;
}

export default { render };
