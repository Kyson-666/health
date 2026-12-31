/**
 * P18a-2 移动端快速拍照（#/capture，深色相机界面，无 tabbar）。
 *
 * 整屏块基线 [0,0,390,844] bg #0F1F2E → 根元素 position:fixed; inset:0 铺满视口
 * （.m-shell 是浅色 canvas，且 .m-scroll 会裁剪超出内容盒的部分），内部直接用基线绝对坐标。
 *
 * 相机路径：
 *   1) 优先 getUserMedia 实时取景（安全上下文 https/localhost）：video 铺满相机区，
 *      快门把当前帧画到 canvas（maxSide 1600 / JPEG 0.88）→ File → createUploadQueue 真实上传。
 *   2) 回退路径（getUserMedia 不存在 / 被拒 / 启动失败 / 非安全上下文）：
 *      显示可行动提示，快门改为原生 <label for="mcap-cam-file"> 关联（input 视觉隐藏但不在 DOM 中
 *      display:none / pointer-events:none，且显式 capture="environment"），相册同样是原生 label。
 *   3) 上传成功后把 { fileId, name, size, member_id } 写入 sessionStorage('m-add-prefill') 再跳 #/add，
 *      添加资料页据此预填已上传文件（不重复上传）。
 *   4) 离开页面（返回/关闭/上传后跳转/hashchange/pagehide/beforeunload/视口切桌面）停止全部
 *      MediaStreamTrack 释放摄像头；全程不 console.error。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { members as membersApi } from '../../api.js';
import { createUploadQueue } from '../../components/upload-queue.js';
import { toastOk, toastWarn, toastError } from '../../components/toast.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteAnyMember, canWriteMember } from '../../store.js';

/** #/add 预填键（m-capture 写，m-add 读取后立即移除） */
const PREFILL_KEY = 'm-add-prefill';
const MAX_SIDE = 1600;
const JPEG_QUALITY = 0.88;
const START_TIMEOUT_MS = 8000;

/* 静态 SVG 常量（不依赖外部模块；不注入用户数据） */
const SVG_BACK = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M10 3L5 8l5 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SVG_ALBUM = '<svg width="17" height="17" viewBox="0 0 16 16" fill="none"><rect x="1.6" y="2.6" width="12.8" height="10.8" rx="2" stroke="currentColor" stroke-width="1.4"/><circle cx="5.6" cy="6.4" r="1.3" fill="currentColor"/><path d="M2.4 11.2l3.4-3 2.4 2.1 2-1.7 3.4 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SVG_CLOSE = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const SVG_SWITCH = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 6.2A5.4 5.4 0 0 1 12.6 5M13 9.8A5.4 5.4 0 0 1 3.4 11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M12.8 2.6V5h-2.4M3.2 13.4V11h2.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SVG_CAMERA = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><rect x="2.6" y="6.4" width="18.8" height="13.4" rx="2.8" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="13" r="3.4" stroke="currentColor" stroke-width="1.6"/><path d="M8.4 6.4l1.2-2.2h4.8l1.2 2.2" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';

/** 停止 MediaStream 全部轨道 */
function stopStream(stream) {
  if (!stream) return;
  try {
    for (const t of stream.getTracks()) {
      try { t.stop(); } catch (e) { console.warn('[m-capture] 停止轨道失败：', e && e.message); }
    }
  } catch (e) {
    console.warn('[m-capture] 停止媒体流失败：', e && e.message);
  }
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-capture.css');

  const navigate = (ctx && typeof ctx.navigate === 'function') ? ctx.navigate : (h) => { location.hash = h; };
  const root = el('div', { class: 'm-capture' });

  /* ---------- 成员（默认第一位） ---------- */
  let member = null;
  const writable = [];
  try {
    const list = await membersApi.list();
    const arr = Array.isArray(list) ? list : [];
    // 写入口门控：拍照上传 = POST /api/upload（acl.requireWrite(member_id)）→ 只列可写成员
    for (const m of arr) { if (canWriteMember(m.id)) writable.push(m); }
    const want = ctx && ctx.query ? String(ctx.query.member_id || '') : '';
    member = (want && writable.find((m) => String(m.id) === want)) || writable[0] || null;
  } catch (e) {
    console.warn('[m-capture] 成员加载失败：', e && e.message);
  }

  /* ---------- 头部 ---------- */
  const backBtn = el('button', { class: 'mcap-back', type: 'button', 'aria-label': '返回' }, [
    el('span', { class: 'mcap-back__ico', 'aria-hidden': 'true', html: SVG_BACK }),
  ]);
  root.appendChild(backBtn);
  root.appendChild(el('div', {
    class: 'mcap-title',
    text: member ? `快速拍照 · ${member.name}` : '快速拍照',
  }));

  /* 写入口门控：无可写成员（只读账号）→ 不渲染快门 / 相册 / 文件输入，仅给出只读说明 */
  if (!canWriteAnyMember() || !writable.length) {
    backBtn.addEventListener('click', () => navigate('#/overview'));
    root.appendChild(el('div', { class: 'mcap-ro' }, [
      el('span', { class: 'mcap-ro__t', text: '当前账号无可写成员，无法拍照上传' }),
      el('span', { class: 'mcap-ro__d', text: '只读账号仅可查看已授权的档案内容。' }),
    ]));
    return root;
  }

  /* ---------- 相机区 + 取景框 ---------- */
  const camBox = el('div', { class: 'mcap-cam', 'data-name': '相机区' });
  root.appendChild(camBox);

  root.appendChild(el('div', { class: 'mcap-frame', 'data-name': '取景框' }, [
    el('span', { class: 'mcap-frame__corner', 'aria-hidden': 'true' }),
    el('span', { class: 'mcap-frame__hint', text: '对准单据 · 光线充足' }),
  ]));

  /* ---------- 回退提示（实时相机不可用时显示） ---------- */
  const fallbackTip = el('div', { class: 'mcap-fbtip', 'data-name': '相机回退提示' }, [
    el('span', { class: 'mcap-fbtip__t', text: '当前环境无法打开实时相机，已改用系统相机' }),
    el('span', { class: 'mcap-fbtip__d', text: '点击下方快门调起系统相机，或从相册选择' }),
  ]);
  fallbackTip.hidden = true;
  root.appendChild(fallbackTip);

  /* ---------- 提示条 ---------- */
  const hintText = el('span', { class: 'mcap-hint__t', text: '正在启动相机…' });
  root.appendChild(el('div', { class: 'mcap-hint', 'data-name': '提示条' }, [hintText]));

  /* ---------- 底部 + 按钮 ---------- */
  root.appendChild(el('div', { class: 'mcap-bottom', 'data-name': '底部操作区' }));

  /* 文件输入：视觉隐藏但保留在 DOM（非 display:none / 非 pointer-events:none），供 label 原生关联 */
  const camInput = el('input', {
    id: 'mcap-cam-file', class: 'mcap-file', type: 'file', accept: 'image/*',
    'aria-label': '拍照上传', tabindex: '-1',
  });
  camInput.setAttribute('capture', 'environment');
  const albInput = el('input', {
    id: 'mcap-alb-file', class: 'mcap-file', type: 'file', accept: 'image/*',
    'aria-label': '从相册选择', tabindex: '-1',
  });

  /* 快门：实时相机模式 = button；回退模式 = 原生 label[for]（同一类名互斥切换，保证只有一个 .mcap-shutter） */
  const shootBtn = el('button', {
    class: 'mcap-shutter mcap-shutter--shoot', type: 'button', 'aria-label': '拍照',
  }, [el('span', { class: 'mcap-shutter__dot', 'aria-hidden': 'true' })]);
  const shutterFile = el('label', {
    class: 'mcap-shutter--file', for: 'mcap-cam-file', role: 'button', tabindex: '0', 'aria-label': '拍照',
  }, [el('span', { class: 'mcap-shutter__ico', 'aria-hidden': 'true', html: SVG_CAMERA })]);
  shutterFile.hidden = true;

  const album = el('label', {
    class: 'mcap-side mcap-album', for: 'mcap-alb-file', role: 'button', tabindex: '0', 'aria-label': '相册',
  }, [
    el('span', { class: 'mcap-side__ico', 'aria-hidden': 'true', html: SVG_ALBUM }),
    el('span', { class: 'mcap-side__t', text: '相册' }),
  ]);
  const close = el('button', { class: 'mcap-side mcap-close', type: 'button', 'aria-label': '取消' }, [
    el('span', { class: 'mcap-side__ico', 'aria-hidden': 'true', html: SVG_CLOSE }),
  ]);
  const switchBtn = el('button', { class: 'mcap-switch', type: 'button', 'aria-label': '切换摄像头' }, [
    el('span', { class: 'mcap-switch__ico', 'aria-hidden': 'true', html: SVG_SWITCH }),
    el('span', { class: 'mcap-switch__t', text: '切换' }),
  ]);
  switchBtn.hidden = true;

  root.appendChild(shootBtn);
  root.appendChild(shutterFile);
  root.appendChild(album);
  root.appendChild(close);
  root.appendChild(switchBtn);
  root.appendChild(camInput);
  root.appendChild(albInput);

  /* ---------- 状态 ---------- */
  let busy = false;
  let left = false;
  let mode = 'pending';       // 'pending' | 'live' | 'fallback'
  let currentStream = null;
  let videoEl = null;
  let startToken = 0;
  let startTimer = null;
  let mq = null;
  let currentFacingIsFront = false;

  const setHint = (text) => { hintText.textContent = text; };

  function setBusy(v) {
    busy = !!v;
    shootBtn.disabled = busy;
    shootBtn.classList.toggle('is-disabled', busy);
    shutterFile.classList.toggle('is-disabled', busy);
    shutterFile.setAttribute('aria-disabled', busy ? 'true' : 'false');
  }

  function detachVideo() {
    if (!videoEl) return;
    try { videoEl.pause(); } catch { /* 忽略 */ }
    try { videoEl.srcObject = null; } catch { /* 忽略 */ }
    if (videoEl.parentNode) videoEl.parentNode.removeChild(videoEl);
    videoEl = null;
  }

  function stopCamera() {
    if (currentStream) { stopStream(currentStream); currentStream = null; }
    detachVideo();
  }

  /** 离开页面：释放摄像头并摘除所有监听（幂等） */
  function cleanup() {
    if (left) return;
    left = true;
    startToken += 1;
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    stopCamera();
    window.removeEventListener('hashchange', cleanup);
    window.removeEventListener('pagehide', cleanup);
    window.removeEventListener('beforeunload', cleanup);
    if (mq) {
      try {
        if (mq.removeEventListener) mq.removeEventListener('change', onViewportLeave);
        else if (mq.removeListener) mq.removeListener(onViewportLeave);
      } catch { /* 忽略 */ }
      mq = null;
    }
  }
  function onViewportLeave() {
    if (mq && !mq.matches) cleanup();
  }

  /* ---------- 模式切换：实时相机 / 系统相机回退 ---------- */
  function enterLive() {
    mode = 'live';
    root.classList.remove('is-fallback');
    root.classList.add('is-live');
    fallbackTip.hidden = true;
    shootBtn.classList.add('mcap-shutter');
    shootBtn.hidden = false;
    shutterFile.classList.remove('mcap-shutter');
    shutterFile.hidden = true;
    switchBtn.hidden = false;
    setHint('实时取景 · 点击快门拍照');
  }

  function enterFallback(reason) {
    if (left || mode === 'fallback') return;
    mode = 'fallback';
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    stopCamera();
    root.classList.remove('is-live');
    root.classList.add('is-fallback');
    shootBtn.classList.remove('mcap-shutter');
    shootBtn.hidden = true;
    shutterFile.classList.add('mcap-shutter');
    shutterFile.hidden = false;
    fallbackTip.hidden = false;
    switchBtn.hidden = true;
    setHint('已改用系统相机拍照');
    if (reason) console.warn('[m-capture] 回退系统相机：', reason);
  }

  function attachStream(stream) {
    if (!stream || typeof stream.getVideoTracks !== 'function' || !stream.getVideoTracks().length) {
      throw new Error('未获取到视频轨道');
    }
    detachVideo();
    const v = el('video', { class: 'mcap-video' });
    v.autoplay = true;
    v.playsInline = true;
    v.muted = true;
    v.setAttribute('autoplay', '');
    v.setAttribute('playsinline', '');
    v.setAttribute('muted', '');
    camBox.appendChild(v);
    v.srcObject = stream;
    videoEl = v;
    try {
      const pr = v.play();
      if (pr && typeof pr.catch === 'function') {
        pr.catch((e) => console.warn('[m-capture] 视频播放被拦截：', e && e.message));
      }
    } catch (e) {
      console.warn('[m-capture] 视频播放异常：', e && e.message);
    }
  }

  async function startCamera() {
    if (left) return;
    const md = (typeof navigator !== 'undefined' && navigator.mediaDevices) ? navigator.mediaDevices : null;
    if (!md || typeof md.getUserMedia !== 'function') {
      enterFallback('getUserMedia 不可用（非安全上下文或浏览器不支持）');
      return;
    }
    const token = ++startToken;
    startTimer = setTimeout(() => {
      if (token !== startToken || left || mode === 'live') return;
      enterFallback('相机启动超时');
    }, START_TIMEOUT_MS);
    try {
      const stream = await md.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      if (token !== startToken || left) { stopStream(stream); return; }
      if (startTimer) { clearTimeout(startTimer); startTimer = null; }
      currentStream = stream;
      try {
        attachStream(stream);
      } catch (e) {
        currentStream = null;
        stopStream(stream);
        enterFallback((e && e.message) || '取景失败');
        return;
      }
      enterLive();
    } catch (e) {
      if (token !== startToken || left) return;
      if (startTimer) { clearTimeout(startTimer); startTimer = null; }
      enterFallback((e && e.message) || 'getUserMedia 被拒绝');
    }
  }

  /* ---------- 切换前后摄像头（枚举 videoinput / facingMode 翻转，失败不崩溃） ---------- */
  async function switchCamera() {
    if (busy || left || mode !== 'live') return;
    const md = navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function') return;
    const old = currentStream;
    let curDeviceId = '';
    try {
      const track = old && typeof old.getVideoTracks === 'function' ? old.getVideoTracks()[0] : null;
      const st = track && typeof track.getSettings === 'function' ? track.getSettings() : {};
      curDeviceId = String((st && st.deviceId) || '');
    } catch { curDeviceId = ''; }
    let list = [];
    try {
      const all = await md.enumerateDevices();
      list = (Array.isArray(all) ? all : []).filter((d) => d && d.kind === 'videoinput' && d.deviceId);
    } catch { list = []; }

    let constraints = null;
    if (list.length > 1) {
      let idx = list.findIndex((d) => d.deviceId === curDeviceId);
      if (idx < 0) idx = -1;
      const next = list[(idx + 1) % list.length];
      if (next && next.deviceId && next.deviceId !== curDeviceId) {
        constraints = { video: { deviceId: { exact: next.deviceId } }, audio: false };
      }
    }
    const facing = currentFacingIsFront ? 'environment' : 'user';
    try {
      let nextStream = null;
      if (constraints) {
        try { nextStream = await md.getUserMedia(constraints); } catch (e) { nextStream = null; }
      }
      if (!nextStream) {
        nextStream = await md.getUserMedia({ video: { facingMode: { ideal: facing } }, audio: false });
      }
      if (left || mode !== 'live') { stopStream(nextStream); return; }
      currentFacingIsFront = !currentFacingIsFront;
      currentStream = nextStream;
      attachStream(nextStream);
      stopStream(old);
      setHint(currentFacingIsFront ? '前置相机 · 点击快门拍照' : '实时取景 · 点击快门拍照');
    } catch (e) {
      console.warn('[m-capture] 切换摄像头失败：', e && e.message);
      toastWarn('无法切换摄像头，请重试');
    }
  }

  /* ---------- 拍照：video 当前帧 → canvas(maxSide 1600, JPEG 0.88) → Blob → File ---------- */
  function grabFrameToFile() {
    return new Promise((resolve, reject) => {
      const v = videoEl;
      const w0 = v ? Number(v.videoWidth) || 0 : 0;
      const h0 = v ? Number(v.videoHeight) || 0 : 0;
      if (!v || w0 <= 0 || h0 <= 0) { reject(new Error('相机画面尚未就绪')); return; }
      const scale = Math.min(1, MAX_SIDE / Math.max(w0, h0));
      const w = Math.max(1, Math.round(w0 * scale));
      const h = Math.max(1, Math.round(h0 * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const c2d = canvas.getContext('2d');
      if (!c2d) { reject(new Error('无法创建画布')); return; }
      try { c2d.drawImage(v, 0, 0, w, h); } catch (e) { reject(new Error('取景失败')); return; }
      try {
        canvas.toBlob((blob) => {
          if (!blob) { reject(new Error('照片生成失败')); return; }
          try {
            const file = new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' });
            resolve(file);
          } catch (e) { reject(e); }
        }, 'image/jpeg', JPEG_QUALITY);
      } catch (e) { reject(new Error('照片生成失败')); }
    });
  }

  async function shoot() {
    if (busy || left) return;
    if (mode !== 'live' || !currentStream) { setHint('相机尚未就绪'); return; }
    setBusy(true);
    setHint('正在拍照…');
    try {
      const file = await grabFrameToFile();
      await handleFile(file);
    } catch (e) {
      console.warn('[m-capture] 拍照失败：', e && e.message);
      setBusy(false);
      setHint('拍照失败，请重试');
      toastError('拍照失败，请重试');
    }
  }

  /* ---------- 上传 → 预填 → 跳 #/add ---------- */
  async function handleFile(file) {
    if (!file) {
      setHint('未拍到照片，请重试');
      toastWarn('未选择照片，已取消拍摄');
      return;
    }
    if (!member) {
      setHint('未找到归档成员');
      toastError('未找到可归档的成员，请先在桌面端创建家庭成员');
      return;
    }
    setBusy(true);
    setHint('正在上传照片…');
    const queue = createUploadQueue();
    queue.add(file, { member_id: member.id, doc_kind: '其他' });
    let failed = null;
    let uploaded = null;
    try {
      const res = await queue.start();
      if (res.errors && res.errors.length) failed = res.errors[0];
      else uploaded = res.results && res.results[0];
    } catch (e) {
      failed = e;
    }
    if (failed) {
      const msg = (failed && failed.message) || '上传失败';
      console.warn('[m-capture] 上传失败：', msg);
      setBusy(false);
      setHint('上传失败，请重试');
      toastError(`照片上传失败：${msg}`);
      return;
    }
    const fileId = Number(uploaded && uploaded.id) || 0;
    const fileName = (uploaded && uploaded.original_name) || file.name || '照片';
    const fileSize = Number(uploaded && uploaded.size) || Number(file.size) || 0;
    setHint('已上传，正在进入添加资料');
    toastOk(`已上传「${file.name || '照片'}」`);
    if (fileId > 0) {
      try {
        sessionStorage.setItem(PREFILL_KEY, JSON.stringify({
          fileId, name: fileName, size: fileSize, member_id: Number(member.id), ts: Date.now(),
        }));
      } catch (e) {
        console.warn('[m-capture] 写入预填信息失败：', e && e.message);
      }
    }
    cleanup();
    navigate('#/add');
  }

  const onPicked = (input) => {
    const file = input.files && input.files[0];
    const reset = () => { try { input.value = ''; } catch { /* 忽略 */ } };
    if (busy) { reset(); return; }
    reset();
    handleFile(file).catch((e) => {
      console.warn('[m-capture] 处理照片失败：', e && e.message);
      setBusy(false);
      setHint('处理失败，请重试');
      toastError('照片处理失败，请重试');
    });
  };

  camInput.addEventListener('change', () => onPicked(camInput));
  albInput.addEventListener('change', () => onPicked(albInput));

  /* 快门（实时模式）：当前帧拍照 */
  shootBtn.addEventListener('click', () => { shoot().catch((e) => {
    console.warn('[m-capture] 快门异常：', e && e.message);
    setBusy(false);
    toastError('拍照失败，请重试');
  }); });

  /* 快门（回退模式）：原生 label[for=mcap-cam-file] 行为直接调起系统相机；仅在忙时拦截 */
  shutterFile.addEventListener('click', (e) => {
    if (busy) e.preventDefault();
  });
  shutterFile.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (busy) return;
    try { camInput.click(); } catch (err) {
      console.warn('[m-capture] 无法调起相机：', err && err.message);
      toastError('无法调起相机，请改用相册选择');
    }
  });

  /* 相册：原生 label[for=mcap-alb-file]；忙时拦截 */
  album.addEventListener('click', (e) => { if (busy) e.preventDefault(); });
  album.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (busy) return;
    try { albInput.click(); } catch (err) {
      console.warn('[m-capture] 无法打开相册：', err && err.message);
      toastError('无法打开相册，请检查浏览器权限');
    }
  });

  switchBtn.addEventListener('click', () => {
    switchCamera().catch((e) => {
      console.warn('[m-capture] 切换摄像头异常：', e && e.message);
      toastWarn('无法切换摄像头');
    });
  });

  backBtn.addEventListener('click', () => { cleanup(); navigate('#/overview'); });
  close.addEventListener('click', () => { cleanup(); navigate('#/overview'); });

  /* ---------- 启动相机 + 离开清理 ---------- */
  window.addEventListener('hashchange', cleanup);
  window.addEventListener('pagehide', cleanup);
  window.addEventListener('beforeunload', cleanup);
  if (typeof window.matchMedia === 'function') {
    try {
      mq = window.matchMedia('(max-width: 900px)');
      if (mq.addEventListener) mq.addEventListener('change', onViewportLeave);
      else if (mq.addListener) mq.addListener(onViewportLeave);
    } catch { mq = null; }
  }

  startCamera().catch((e) => {
    console.warn('[m-capture] 相机初始化异常：', e && e.message);
    enterFallback((e && e.message) || '相机初始化异常');
  });

  return root;
}

export default { render };
