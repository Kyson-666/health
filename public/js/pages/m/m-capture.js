/**
 * P18a-2 移动端快速拍照（#/capture，深色相机界面，无 tabbar）。
 *
 * 整屏块基线 [0,0,390,844] bg #0F1F2E → 根元素 position:fixed; inset:0 铺满视口
 * （.m-shell 是浅色 canvas，且 .m-scroll 会裁剪超出内容盒的部分），内部直接用基线绝对坐标。
 *
 * 功能：<input type="file" accept="image/*" capture="environment"> 调起相机；
 *      拍摄/选图后走 createUploadQueue 真实上传（member 默认第一位成员）→ 成功跳 #/add；
 *      取消或无权限时给可见提示（toast + 提示条文案），全程不 console.error。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { members as membersApi } from '../../api.js';
import { createUploadQueue } from '../../components/upload-queue.js';
import { toastOk, toastWarn, toastError } from '../../components/toast.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteAnyMember, canWriteMember } from '../../store.js';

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
  const backBtn = el('button', { class: 'mcap-back', type: 'button', 'aria-label': '返回' }, ['‹']);
  backBtn.addEventListener('click', () => navigate('#/overview'));
  root.appendChild(backBtn);
  root.appendChild(el('div', {
    class: 'mcap-title',
    text: member ? `快速拍照 · ${member.name}` : '快速拍照',
  }));

  /* 写入口门控：无可写成员（只读账号）→ 不渲染快门 / 相册 / 文件输入，仅给出只读说明 */
  if (!canWriteAnyMember() || !writable.length) {
    root.appendChild(el('div', { class: 'mcap-ro' }, [
      el('span', { class: 'mcap-ro__t', text: '当前账号无可写成员，无法拍照上传' }),
      el('span', { class: 'mcap-ro__d', text: '只读账号仅可查看已授权的档案内容。' }),
    ]));
    return root;
  }

  /* ---------- 相机区 + 取景框 ---------- */
  root.appendChild(el('div', { class: 'mcap-cam', 'data-name': '相机区' }));
  const hintText = el('span', { class: 'mcap-hint__t', text: '对准化验单 · 本地 OCR' });
  root.appendChild(el('div', { class: 'mcap-frame', 'data-name': '取景框' }, [
    el('span', { class: 'mcap-frame__corner', 'aria-hidden': 'true' }),
    el('span', { class: 'mcap-frame__hint', text: '对准化验单 · 本地 OCR' }),
  ]));

  /* ---------- 提示条 ---------- */
  root.appendChild(el('div', { class: 'mcap-hint', 'data-name': '提示条' }, [hintText]));

  /* ---------- 底部 + 三个按钮 ---------- */
  root.appendChild(el('div', { class: 'mcap-bottom', 'data-name': '底部操作区' }));

  const camInput = el('input', {
    class: 'mcap-file', type: 'file', accept: 'image/*', capture: 'environment',
    'aria-label': '拍照上传', tabindex: '-1',
  });
  const albInput = el('input', {
    class: 'mcap-file', type: 'file', accept: 'image/*',
    'aria-label': '从相册选择', tabindex: '-1',
  });

  const shutter = el('button', { class: 'mcap-shutter', type: 'button', 'aria-label': '拍照' });
  const album = el('button', { class: 'mcap-side mcap-album', type: 'button', 'aria-label': '相册' }, ['相册']);
  const close = el('button', { class: 'mcap-side mcap-close', type: 'button', 'aria-label': '取消' }, ['✕']);
  root.appendChild(shutter);
  root.appendChild(album);
  root.appendChild(close);
  root.appendChild(camInput);
  root.appendChild(albInput);

  let busy = false;
  const setHint = (text) => { hintText.textContent = text; };

  async function handleFile(file) {
    if (busy) return;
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
    busy = true;
    shutter.disabled = true;
    setHint('正在上传照片…');
    const queue = createUploadQueue();
    queue.add(file, { member_id: member.id, doc_kind: '其他' });
    let failed = null;
    try {
      const res = await queue.start();
      if (res.errors && res.errors.length) failed = res.errors[0];
    } catch (e) {
      failed = e;
    }
    busy = false;
    shutter.disabled = false;
    if (failed) {
      const msg = (failed && failed.message) || '上传失败';
      console.warn('[m-capture] 上传失败：', msg);
      setHint('上传失败，请重试');
      toastError(`照片上传失败：${msg}`);
      return;
    }
    setHint('已上传，正在进入添加资料');
    toastOk(`已上传「${file.name || '照片'}」`);
    navigate('#/add');
  }

  const onPicked = (input) => {
    const file = input.files && input.files[0];
    handleFile(file).catch((e) => {
      console.warn('[m-capture] 处理照片失败：', e && e.message);
      setHint('处理失败，请重试');
      toastError('照片处理失败，请重试');
    });
    input.value = '';
  };

  camInput.addEventListener('change', () => onPicked(camInput));
  albInput.addEventListener('change', () => onPicked(albInput));

  shutter.addEventListener('click', () => {
    try { camInput.click(); } catch (e) {
      console.warn('[m-capture] 无法调起相机：', e && e.message);
      toastError('无法调起相机，请改用相册选择');
    }
  });
  album.addEventListener('click', () => {
    try { albInput.click(); } catch (e) {
      console.warn('[m-capture] 无法打开相册：', e && e.message);
      toastError('无法打开相册，请检查浏览器权限');
    }
  });
  close.addEventListener('click', () => navigate('#/overview'));

  return root;
}

export default { render };
