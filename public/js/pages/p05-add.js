/**
 * P05 添加资料（上传入口）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791。
 *
 * 决议要点：
 *   - 「AI 自动识别」chip [576,168,90,32] 是 action 热区 → 只切换本地识别模式，不跳转路由。
 *   - 拖拽区外框 [264,226,776,575] r12 + 1.5px brand 描边；拖拽高亮只改描边色不改尺寸。
 *   - 底部 ai / man 两卡 382×63：选中态 2px brand 描边，未选 1px border。
 *   - 队列卡外框 [1056,125,360,751] 恒定；队列列表区高度恒定（272px），「下一步」按钮钉在 y=442。
 *     队列空态只渲染 1 个提示块（slot1：标题 + 说明 + 进度条占位），不再渲染空槽占位卡片；
 *     有文件时该块被真实队列项替换，几何完全一致。
 *   - 上传走 createUploadQueue 的 XHR 真实进度；AI 模式上传完成后建 job 并调 ai.resumeRecognition，
 *     成功跳 #/verify/<jobId>；中断保留队列与 jobId，可「继续识别」续传。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { members as membersApi, ai as aiApi } from '../api.js';
import { createUploadQueue } from '../components/upload-queue.js';
import { createJob, resumeRecognition, getJob } from '../ai.js';
import { openManualRecordModal } from '../components/manual-record-form.js';
import { toastWarn } from '../components/toast.js';
import { bytes as fmtBytes } from '../format.js';
import store from '../store.js';

const ARROW_SVG = '<svg width="24" height="8" viewBox="0 0 24 8" fill="none" aria-hidden="true">'
  + '<path d="M0 4h22M18.6 0.8L22 4l-3.4 3.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const UP_SVG = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">'
  + '<path d="M10 13.6V3.6M6 7.4l4-4 4 4" stroke="var(--brand)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'
  + '<path d="M3 15.4h14" stroke="var(--brand)" stroke-width="1.6" stroke-linecap="round"/></svg>';

const STEPS = [
  { n: '1', label: '选择成员与文件', active: true },
  { n: '2', label: 'AI 识别 / 手工录入', active: false },
  { n: '3', label: '核对入库', active: false },
];

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, user:object}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p05-add'));

  const allMembers = await membersApi.list().then((r) => (Array.isArray(r) ? r : []));
  /* 写入口门控：上传 / 建 job / 手工录入全部要求目标成员可写（后端 acl.requireWrite(member_id)），
     viewer 恒不可写 → 整页只读提示；member 仅部分可写 → 归档成员只列可写的那些 */
  const memberList = allMembers.filter((m) => store.canWriteMember(m.id));
  if (!memberList.length) {
    if (ctx.setTitle) ctx.setTitle('添加资料');
    return el('div', { class: 'p05' }, [
      el('div', { class: 'fh-todo' }, [
        el('div', { class: 'fh-todo__title', text: '当前账号无可写成员，无法添加资料' }),
        el('div', { class: 'fh-todo__desc', text: '只读账号仅可查看已授权的档案内容。' }),
        el('div', { class: 'fh-todo__desc' }, [
          el('a', { class: 'fh-btn fh-btn--primary', href: '#/overview', text: '返回首页' }),
        ]),
      ]),
    ]);
  }
  let aiConfigured = false;
  try {
    const cfg = await aiApi.config();
    aiConfigured = !!(cfg && cfg.configured);
  } catch (e) {
    console.warn('[p05] AI 配置读取失败：', e && e.message);
  }

  const state = {
    memberId: memberList.length ? Number(memberList[0].id) : 0,
    mode: 'ai',
    items: [],
  };
  let uploading = false;
  let jobId = null;
  let jobMeta = null;
  const uploader = createUploadQueue({});

  const root = el('div', { class: 'p05' });

  /* ---------------- 步骤条 [264,85,1152,24] ---------------- */
  const stepsWrap = el('div', { class: 'p05-steps' });
  STEPS.forEach((s, i) => {
    stepsWrap.appendChild(el('div', { class: `p05-step p05-step--${i + 1}${s.active ? ' is-on' : ''}` }, [
      el('span', { class: 'p05-step__dot' }, [el('span', { class: 'p05-step__n', text: s.n })]),
      el('span', { class: 'p05-step__t', text: s.label }),
    ]));
    if (i < STEPS.length - 1) {
      stepsWrap.appendChild(el('span', { class: `p05-steparrow p05-steparrow--${i + 1}`, 'aria-hidden': 'true', html: ARROW_SVG }));
    }
  });
  root.appendChild(stepsWrap);

  /* ---------------- 成员选择卡 [264,125,776,89] ---------------- */
  const chipWrap = el('div', { class: 'p05-chips' });
  const aiChip = el('button', { class: 'p05-chip p05-chip--ai', type: 'button' }, [
    el('span', { text: 'AI 自动识别' }),
  ]);
  function paintChips() {
    chipWrap.textContent = '';
    for (const m of memberList) {
      const on = Number(m.id) === state.memberId;
      const btn = el('button', { class: `p05-chip p05-chip--m${on ? ' is-active' : ''}`, type: 'button' }, [
        el('span', { text: m.name || '未命名' }),
      ]);
      btn.addEventListener('click', () => { state.memberId = Number(m.id); paintChips(); });
      chipWrap.appendChild(btn);
    }
    aiChip.classList.toggle('is-active', state.mode === 'ai');
    chipWrap.appendChild(aiChip);
  }
  aiChip.addEventListener('click', () => {
    state.mode = state.mode === 'ai' ? 'man' : 'ai';
    paintChips();
    paintModeCards();
  });
  paintChips();

  root.appendChild(el('div', { class: 'p05-members' }, [
    el('span', { class: 'p05-members__t', text: '归档成员' }),
    chipWrap,
  ]));

  /* ---------------- 拖拽区 [264,226,776,575] ---------------- */
  const fileInput = el('input', { class: 'p05-file', type: 'file', multiple: true, 'aria-hidden': 'true', tabindex: '-1' });
  fileInput.style.display = 'none';

  const pickBtn = el('button', { class: 'p05-drop__btn', type: 'button' }, [el('span', { text: '选择文件' })]);
  const dropzone = el('div', { class: 'p05-drop', role: 'button', tabindex: '0', 'aria-label': '选择或拖拽文件上传' }, [
    el('span', { class: 'p05-upi', 'aria-hidden': 'true' }, [el('span', { class: 'p05-upi__box', html: UP_SVG })]),
    el('span', { class: 'p05-drop__t', text: '拖拽文件到此处，或点击选择' }),
    el('span', { class: 'p05-drop__s', text: '支持 PDF（含扫描件）、JPG/PNG/WEBP 照片，单个 ≤ 200MB' }),
    pickBtn,
    fileInput,
  ]);

  function addFiles(fileList) {
    const files = [...(fileList || [])];
    if (!files.length) return;
    for (const f of files) {
      state.items.push({
        file: f,
        name: f.name || '未命名文件',
        size: Number(f.size) || 0,
        state: 'pending',
        progress: 0,
        result: null,
        errorText: '',
        // 识别阶段进度（recogStage: 'transcribe' | 'extract'；recogDone/recogTotal: 已提交页数 / 本批需提交总页数）
        recogStage: '',
        recogDone: 0,
        recogTotal: 0,
        dom: null,
      });
    }
    renderQueue();
    runUploads();
  }

  dropzone.addEventListener('click', (e) => {
    if (e.target === fileInput) return;
    fileInput.click();
  });
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-drag');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-drag'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-drag');
    if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
  });
  fileInput.addEventListener('change', () => {
    addFiles(fileInput.files);
    fileInput.value = '';
  });

  root.appendChild(dropzone);

  /* ---------------- 下一步按钮（队列区引用，先声明供模式卡同步文案） ---------------- */
  const nextBtn = el('button', { class: 'p05-next', type: 'button' }, [
    el('span', { text: '下一步：核对识别结果' }),
  ]);
  const nextLabel = nextBtn.querySelector('span');
  function setNextLabel(text) { nextLabel.textContent = text; }
  function syncNextLabel() {
    setNextLabel(state.mode === 'man' ? '填写病历信息' : '下一步：核对识别结果');
  }

  /* ---------------- 底部模式卡 [264,813,382,63] / [658,813,382,63] ---------------- */
  const aiTitle = el('span', { class: 'p05-mode__t', text: 'AI 智能识别（推荐）' });
  const manTitle = el('span', { class: 'p05-mode__t', text: '手工录入' });
  const aiCard = el('button', { class: 'p05-mode__card p05-mode__card--ai', type: 'button' }, [
    aiTitle,
    el('span', { class: 'p05-mode__s', text: '转录生成病历·指标·费用' }),
  ]);
  const manCard = el('button', { class: 'p05-mode__card p05-mode__card--man', type: 'button' }, [
    manTitle,
    el('span', { class: 'p05-mode__s', text: '手工填表，视频等也可上传' }),
  ]);
  aiCard.addEventListener('click', () => { state.mode = 'ai'; paintChips(); paintModeCards(); });
  manCard.addEventListener('click', () => { state.mode = 'man'; paintChips(); paintModeCards(); });

  function paintModeCards() {
    const aiOn = state.mode === 'ai';
    aiCard.classList.toggle('is-active', aiOn);
    aiCard.classList.toggle('is-idle', !aiOn);
    manCard.classList.toggle('is-active', !aiOn);
    manCard.classList.toggle('is-idle', aiOn);
    aiTitle.classList.toggle('is-on', aiOn);
    manTitle.classList.toggle('is-on', !aiOn);
    syncNextLabel();
  }
  paintModeCards();

  root.appendChild(el('div', { class: 'p05-mode' }, [aiCard, manCard]));

  /* ---------------- 右列：上传队列 [1056,125,360,751] ---------------- */
  const queueCount = el('span', { class: 'p05-queue__t', text: '本次上传队列（0）' });
  const clearBtn = el('button', { class: 'p05-queue__clear', type: 'button' }, [el('span', { text: '清空' })]);
  const qList = el('div', { class: 'p05-ql' });

  clearBtn.addEventListener('click', () => {
    if (uploading) { toastWarn('上传进行中，请稍候'); return; }
    state.items = [];
    jobId = null;
    jobMeta = null;
    syncNextLabel();
    renderQueue();
  });

  nextBtn.addEventListener('click', async () => {
    if (state.mode === 'man') {
      const failed = state.items.filter((it) => it.state === 'error');
      if (failed.length) { toastWarn('有文件上传失败，请移除后重试'); return; }
      const busyItems = state.items.filter((it) => ['pending', 'uploading', 'recognizing'].includes(it.state));
      if (uploading || busyItems.length) { toastWarn('上传进行中，请稍候'); return; }
      if (!state.memberId) { toastWarn('请先选择归档成员'); return; }
      const fileIds = state.items.filter((it) => it.result).map((it) => Number(it.result.id));
      await openManualRecordModal({ memberId: state.memberId, fileIds, navigate: ctx.navigate });
      return;
    }
    if (!state.items.length) { toastWarn('请先选择要上传的文件'); return; }
    const failed = state.items.filter((it) => it.state === 'error');
    if (failed.length) { toastWarn('有文件上传失败，请移除后重试'); return; }
    if (state.mode === 'ai' && !aiConfigured) {
      toastWarn('AI 识别未配置：文件已保留在队列中，请先在「设置」中配置 AI');
      return;
    }
    if (jobId) {
      nextBtn.disabled = true;
      try {
        const fresh = await getJob(jobId);
        jobMeta = fresh;
        if (fresh.stage !== 'ready') {
          await resumeRecognition(jobId, {});
        }
        ctx.navigate(`#/verify/${jobId}`);
      } catch (e) {
        toastWarn(`继续识别失败：${(e && e.message) || '未知错误'}`);
        nextBtn.disabled = false;
      }
      return;
    }
    const pending = state.items.filter((it) => it.state === 'pending' || it.state === 'uploading' || it.state === 'recognizing' || it.state === 'partial');
    if (pending.length) { toastWarn('上传/识别尚未完成，请稍候'); return; }
    if (!jobId) {
      // 文件已上传但 job 未建成：重新建 job + 续传（等价重试）
      nextBtn.disabled = true;
      await maybeRecognize();
      return;
    }
    toastWarn('当前批次没有可核对的识别结果');
  });

  root.appendChild(el('div', { class: 'p05-queue' }, [
    el('div', { class: 'p05-queue__head' }, [queueCount, clearBtn]),
    qList,
    nextBtn,
  ]));

  /* ---------------- 队列渲染 ---------------- */

  function slotEmpty() {
    return el('div', { class: 'p05-slot p05-slot--1' }, [
      el('span', { class: 'p05-slot__t', text: '尚未选择文件' }),
      el('span', { class: 'p05-slot__d', text: '选择文件后将在此显示上传进度与识别状态' }),
      el('span', { class: 'p05-slot__track' }),
    ]);
  }

  function statusOf(it) {
    if (it.state === 'pending') return { text: '排队中', tone: 'faint' };
    if (it.state === 'uploading') return { text: `上传中 ${Math.round((it.progress || 0) * 100)}%`, tone: 'brand' };
    if (it.state === 'recognizing') {
      if (it.recogStage === 'extract') return { text: '抽取指标中…', tone: 'brand' };
      if (it.recogTotal > 0) return { text: `转录中 ${it.recogDone}/${it.recogTotal} 页`, tone: 'brand' };
      return { text: '识别中…', tone: 'brand' };
    }
    if (it.state === 'partial') return { text: it.errorText || '部分完成', tone: 'warn' };
    if (it.state === 'error') return { text: it.errorText || '上传失败', tone: 'danger' };
    return { text: '已完成 · 待核对', tone: 'warn' };
  }

  /** 进度条宽度（px，轨道 304）：uploading 按真实比例；recognizing 按转录进度（最少 4% 视觉反馈），extract 满格表示进入下一阶段 */
  function fillWidthOf(it, hasTrack) {
    if (it.state === 'uploading') return Math.round((it.progress || 0) * 304);
    if (it.state === 'recognizing') {
      if (it.recogStage === 'extract') return 304;
      const ratio = it.recogTotal > 0 ? (it.recogDone || 0) / it.recogTotal : 0;
      return Math.round(Math.max(ratio, 0.04) * 304);
    }
    return hasTrack ? 304 : 0;
  }

  function renderQueue() {
    queueCount.textContent = `本次上传队列（${state.items.length}）`;
    qList.textContent = '';

    if (!state.items.length) {
      qList.appendChild(slotEmpty());
      return;
    }

    for (const it of state.items) {
      const hasTrack = it.state !== 'pending';
      const st = statusOf(it);
      const fill = el('span', {
        class: `p05-q__fill${st.tone === 'warn' ? ' is-warn' : ''}`,
        style: { width: `${fillWidthOf(it, hasTrack)}px` },
      });
      const statusNode = el('span', { class: `p05-q__status p05-q__status--${st.tone}`, text: st.text });
      const node = el('div', { class: `p05-q${hasTrack ? '' : ' p05-q--notrack'}` }, [
        el('span', { class: 'p05-q__ico', 'aria-hidden': 'true' }, [el('span', { class: 'p05-q__icobox' })]),
        el('span', { class: 'p05-q__name', text: it.name, title: it.name }),
        el('span', { class: 'p05-q__size', text: fmtBytes(it.size) }),
        statusNode,
        hasTrack ? el('span', { class: 'p05-q__track' }, [fill]) : null,
      ]);
      it.dom = { root: node, fill, status: statusNode };
      qList.appendChild(node);
    }
  }

  /* ---------------- 上传 + 识别 ---------------- */

  async function runUploads() {
    if (uploading) return;
    uploading = true;
    try {
      for (const it of state.items) {
        if (it.state !== 'pending') continue;
        if (!state.memberId) { it.state = 'error'; it.errorText = '请先选择归档成员'; renderQueue(); continue; }
        it.state = 'uploading';
        it.progress = 0;
        renderQueue();
        try {
          const res = await uploader.uploadWithProgress(
            it.file,
            { member_id: state.memberId, doc_kind: '其他', page_count: 0 },
            (ratio) => {
              it.progress = ratio;
              if (it.dom && it.dom.fill) it.dom.fill.style.width = `${Math.round(ratio * 304)}px`;
              if (it.dom && it.dom.status) it.dom.status.textContent = `上传中 ${Math.round(ratio * 100)}%`;
            },
          );
          it.result = res;
          it.state = 'done';
          renderQueue();
        } catch (e) {
          it.state = 'error';
          it.errorText = (e && e.message) || '上传失败';
          renderQueue();
        }
      }
    } finally {
      uploading = false;
    }
    await maybeRecognize();
  }

  async function maybeRecognize() {
    if (state.mode !== 'ai') return;
    const ready = state.items.filter((it) => it.state === 'done' && it.result);
    if (!ready.length) return;
    if (!aiConfigured) {
      toastWarn('AI 识别未配置：文件已上传并保留在队列中，可在「设置 → AI」配置后重试');
      return;
    }
    const fileIds = ready.map((it) => Number(it.result.id));
    for (const it of ready) {
      it.state = 'recognizing';
      it.recogStage = 'transcribe';
      it.recogDone = 0;
      it.recogTotal = 0;
    }
    renderQueue();
    try {
      const created = await createJob(state.memberId, fileIds);
      jobId = Number(created.id);
      await resumeRecognition(jobId, {
        onStage: (stage, info) => {
          if (stage === 'transcribe:progress' && info) {
            for (const it of ready) {
              it.recogStage = 'transcribe';
              it.recogDone = Number(info.done) || 0;
              it.recogTotal = Number(info.total) || 0;
              it.errorText = `已转录 ${info.done}/${info.total} 页`;
            }
            renderQueue();
          } else if (stage === 'extract') {
            for (const it of ready) it.recogStage = 'extract';
            renderQueue();
          }
        },
      });
      const fresh = await getJob(jobId);
      jobMeta = fresh;
      if (fresh.stage === 'ready') {
        for (const it of ready) it.state = 'done';
        renderQueue();
        ctx.navigate(`#/verify/${jobId}`);
      } else {
        for (const it of ready) {
          it.state = 'partial';
          it.errorText = `已转录 ${Number(fresh.pages_done) || 0}/${Number(fresh.pages_total) || 0} 页`;
        }
        renderQueue();
        setNextLabel('继续识别');
        nextBtn.disabled = false;
      }
    } catch (e) {
      const msg = (e && e.message) || '未知错误';
      if (!jobId) {
        // 建 job 失败：已上传项保持 done 态，可由「下一步」重新建 job + 续传
        for (const it of ready) {
          it.state = 'done';
          it.errorText = `识别中断（${msg}）`;
        }
        renderQueue();
        nextBtn.disabled = false;
        toastWarn(`AI 任务创建失败：${msg}`);
        return;
      }
      for (const it of ready) {
        it.state = 'partial';
        it.errorText = `识别中断（${msg}）`;
      }
      renderQueue();
      setNextLabel('继续识别');
      nextBtn.disabled = false;
      toastWarn(`AI 识别中断：${msg}`);
    }
  }

  renderQueue();
  return root;
}

export default { render };
