/**
 * 命令式弹窗：openModal({title, body, foot}) → { el, panel, close }。
 * 挂到 document.body（不在 #app 内），因此不影响页面几何与像素基线采集。
 * Esc / 点击遮罩关闭；关闭后自动移除节点并解绑监听。
 *
 * Esc 走「模块级单监听 + 弹窗栈」：同一节点（document）上的多个 capture 监听会按注册顺序
 * 全部执行，stopPropagation 拦不住同节点的其它监听，所以「每个弹窗各自注册 Esc 监听」的写法
 * 在两级弹窗嵌套（P09 归一 → 新建字典项）时会被按 Esc 一次关掉两个。改为只关栈顶（最上层）。
 */
import { el } from '../env.js';

let openCount = 0;
const stack = [];   // 打开中的弹窗（后入 = 视觉最上层）

function onGlobalKey(e) {
  if (e.key !== 'Escape') return;
  const top = stack[stack.length - 1];
  if (!top || !top.closable) return;
  if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  else e.stopPropagation();
  top.close('escape');
}
if (typeof document !== 'undefined') document.addEventListener('keydown', onGlobalKey, true);

export function openModal(opts = {}) {
  const {
    title = '',
    body = null,
    foot = null,
    width = 420,
    closeOnBackdrop = true,
    closable = true,
    onClose = null,
    className = '',
  } = opts;

  const root = el('div', { class: `fh-modal ${className}`.trim(), role: 'dialog', 'aria-modal': 'true' });
  const backdrop = el('div', { class: 'fh-modal__backdrop' });
  const panel = el('div', { class: 'fh-modal__panel', style: { width: `${width}px` } });

  if (title) panel.appendChild(el('div', { class: 'fh-modal__title', text: title }));
  if (closable) {
    const btn = el('button', { class: 'fh-modal__close', type: 'button', 'aria-label': '关闭' });
    btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none">'
      + '<path d="M2 2l10 10M12 2L2 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    btn.addEventListener('click', () => close('close-button'));
    panel.appendChild(btn);
  }

  const bodyWrap = el('div', { class: 'fh-modal__body' });
  if (body) bodyWrap.appendChild(body);
  panel.appendChild(bodyWrap);

  if (foot) panel.appendChild(el('div', { class: 'fh-modal__foot' }, [foot]));

  root.appendChild(backdrop);
  root.appendChild(panel);

  let closed = false;
  const entry = { closable, close };
  const onBackdrop = () => { if (closeOnBackdrop && closable) close('backdrop'); };

  function close(reason = 'api') {
    if (closed) return;
    closed = true;
    const i = stack.indexOf(entry);
    if (i >= 0) stack.splice(i, 1);
    backdrop.removeEventListener('click', onBackdrop);
    root.remove();
    openCount = Math.max(0, openCount - 1);
    if (typeof onClose === 'function') {
      try { onClose(reason); } catch (e) { console.error('[modal] onClose 异常', e); }
    }
  }

  backdrop.addEventListener('click', onBackdrop);
  stack.push(entry);
  document.body.appendChild(root);
  openCount += 1;

  const focusable = panel.querySelector('input, select, textarea, button.fh-btn--primary');
  if (focusable) { try { focusable.focus(); } catch { /* 忽略 */ } }

  return { el: root, panel, body: bodyWrap, close, isOpen: () => !closed };
}

/** 确认框：返回 Promise<boolean> */
export function confirmModal(opts = {}) {
  const { title = '确认操作', message = '', okText = '确定', cancelText = '取消', danger = false } = opts;
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const body = el('div', { text: message, style: { fontSize: '13px', color: 'var(--text-secondary)', lineHeight: '1.6' } });
    const ok = el('button', { class: `fh-btn ${danger ? 'fh-btn--danger' : 'fh-btn--primary'}`, type: 'button', text: okText });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: cancelText });
    const foot = el('div', { style: { display: 'contents' } }, [cancel, ok]);
    const m = openModal({ title, body, foot, width: 360, onClose: () => done(false) });
    ok.addEventListener('click', () => { done(true); m.close('ok'); });
    cancel.addEventListener('click', () => { done(false); m.close('cancel'); });
  });
}

export function isModalOpen() { return openCount > 0; }

export default { openModal, confirmModal, isModalOpen };
