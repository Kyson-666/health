/**
 * 空状态（纯展示）：createEmpty({title, desc, action})。
 */
import { el } from '../env.js';

const ICON = '<svg viewBox="0 0 40 40" fill="none" aria-hidden="true">'
  + '<rect x="7" y="6" width="26" height="28" rx="4" stroke="currentColor" stroke-width="1.6"/>'
  + '<path d="M13 14h14M13 20h14M13 26h8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

export function createEmpty(opts = {}) {
  const { title = '暂无数据', desc = '', action = null, icon = true, className = '' } = opts;
  const root = el('div', { class: `fh-empty ${className}`.trim() });
  if (icon) {
    const span = el('span', { class: 'fh-empty__icon' });
    span.innerHTML = ICON;
    root.appendChild(span);
  }
  root.appendChild(el('div', { class: 'fh-empty__title', text: title }));
  if (desc) root.appendChild(el('div', { text: desc }));
  if (action) root.appendChild(el('div', { class: 'fh-empty__action' }, [action]));
  return root;
}

export default { createEmpty };
