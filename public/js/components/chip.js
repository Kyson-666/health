/**
 * chip / tabs（纯展示）。
 * chip 变体：brand / policy / teal / warn / muted / soft；tabs 支持计数与切换回调。
 */
import { el } from '../env.js';

export function createChip(text, variant = 'brand', opts = {}) {
  const { className = '', title = '' } = opts;
  return el('span', {
    class: `fh-chip fh-chip--${variant} ${className}`.trim(),
    text: String(text ?? ''),
    ...(title ? { title } : {}),
  });
}

export function chipHtml(text, variant = 'brand') {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<span class="fh-chip fh-chip--${variant}">${esc(text)}</span>`;
}

/**
 * @param {{items: Array<{key:string,label:string,count?:number}>, active?: string, onChange?: (key:string)=>void, className?: string}} o
 * @returns {{el: HTMLElement, setActive: (key:string)=>void}}
 */
export function createTabs(o = {}) {
  const { items = [], active = '', onChange = null, className = '' } = o;
  const root = el('div', { class: `fh-tabs ${className}`.trim(), role: 'tablist' });
  const buttons = new Map();

  for (const it of items) {
    const btn = el('button', { class: 'fh-tab', type: 'button', role: 'tab', 'data-key': it.key }, [
      el('span', { text: it.label }),
    ]);
    if (it.count !== undefined && it.count !== null) {
      btn.appendChild(el('span', { class: 'fh-tab__count', text: String(it.count) }));
    }
    btn.addEventListener('click', () => {
      setActive(it.key);
      if (onChange) onChange(it.key);
    });
    buttons.set(it.key, btn);
    root.appendChild(btn);
  }

  function setActive(key) {
    for (const [k, b] of buttons) {
      const on = k === key;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', String(on));
    }
  }

  setActive(active || (items[0] && items[0].key) || '');
  return { el: root, setActive };
}

export default { createChip, chipHtml, createTabs };
