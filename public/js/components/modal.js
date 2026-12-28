/**
 * 命令式弹窗：openModal({title, body, foot}) → { el, panel, close }。
 * 挂到 document.body（不在 #app 内），因此不影响页面几何与像素基线采集。
 * Esc / 点击遮罩关闭；关闭后自动移除节点并解绑监听。
 */
import { el } from '../env.js';

let openCount = 0;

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
  const onKey = (e) => {
    if (e.key === 'Escape' && closable) {
      e.stopPropagation();
      close('escape');
    }
  };
  const onBackdrop = () => { if (closeOnBackdrop && closable) close('backdrop'); };

  function close(reason = 'api') {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    backdrop.removeEventListener('click', onBackdrop);
    root.remove();
    openCount = Math.max(0, openCount - 1);
    if (typeof onClose === 'function') {
      try { onClose(reason); } catch (e) { console.error('[modal] onClose 异常', e); }
    }
  }

  backdrop.addEventListener('click', onBackdrop);
  document.addEventListener('keydown', onKey, true);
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
