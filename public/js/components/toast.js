/**
 * 命令式 toast：toast(message, {type, link, linkHref, duration})。
 * 容器挂在 document.body（不在 #app 内），不影响页面几何。
 */
import { el } from '../env.js';

let host = null;

function ensureHost() {
  if (host && document.body.contains(host)) return host;
  host = el('div', { class: 'fh-toasts', role: 'status', 'aria-live': 'polite' });
  document.body.appendChild(host);
  return host;
}

/**
 * @param {string} message
 * @param {{type?: 'info'|'ok'|'warn'|'error', duration?: number, link?: string, linkHref?: string, onLink?: Function}} [opts]
 */
export function toast(message, opts = {}) {
  const { type = 'info', duration = 3200, link = '', linkHref = '', onLink = null } = opts;
  const node = el('div', { class: `fh-toast fh-toast--${type}` });
  node.appendChild(el('span', { text: String(message ?? '') }));
  if (link) {
    const a = el('a', { class: 'fh-toast__link', href: linkHref || '#', text: link });
    if (onLink) a.addEventListener('click', (e) => { e.preventDefault(); onLink(); });
    node.appendChild(a);
  }
  ensureHost().appendChild(node);

  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    node.remove();
  };
  if (duration > 0) setTimeout(remove, duration);
  node.addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    remove();
  });
  return { el: node, remove };
}

export const toastOk = (m, o) => toast(m, { ...o, type: 'ok' });
export const toastWarn = (m, o) => toast(m, { ...o, type: 'warn' });
export const toastError = (m, o) => toast(m, { ...o, type: 'error' });

export function clearToasts() {
  if (host) host.textContent = '';
}

export default { toast, toastOk, toastWarn, toastError, clearToasts };
