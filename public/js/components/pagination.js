/**
 * 分页（纯展示 + 事件）：createPagination({page, pageSize, total, onChange, maxButtons})。
 */
import { el } from '../env.js';

export function createPagination(opts = {}) {
  const { page = 1, pageSize = 20, total = 0, onChange = null, maxButtons = 5, className = '' } = opts;
  const pageCount = Math.max(1, Math.ceil((Number(total) || 0) / (Number(pageSize) || 1)));
  let current = Math.min(Math.max(1, Number(page) || 1), pageCount);

  const root = el('nav', { class: `fh-pager ${className}`.trim(), 'aria-label': '分页' });
  const prev = el('button', { class: 'fh-pager__btn', type: 'button', text: '上一页' });
  const next = el('button', { class: 'fh-pager__btn', type: 'button', text: '下一页' });
  const info = el('span', { class: 'fh-pager__info' });
  const nums = el('span', { style: { display: 'inline-flex', gap: '6px' } });

  function go(p) {
    const nextPage = Math.min(Math.max(1, p), pageCount);
    if (nextPage === current) return;
    current = nextPage;
    render();
    if (onChange) onChange(current);
  }

  function render() {
    prev.disabled = current <= 1;
    next.disabled = current >= pageCount;
    info.textContent = `第 ${current} / ${pageCount} 页 · 共 ${total} 条`;
    nums.textContent = '';
    const half = Math.floor(maxButtons / 2);
    let start = Math.max(1, current - half);
    const end = Math.min(pageCount, start + maxButtons - 1);
    start = Math.max(1, end - maxButtons + 1);
    for (let i = start; i <= end; i++) {
      const b = el('button', { class: `fh-pager__btn ${i === current ? 'is-active' : ''}`.trim(), type: 'button', text: String(i) });
      b.addEventListener('click', () => go(i));
      nums.appendChild(b);
    }
  }

  prev.addEventListener('click', () => go(current - 1));
  next.addEventListener('click', () => go(current + 1));

  root.appendChild(prev);
  root.appendChild(nums);
  root.appendChild(next);
  root.appendChild(info);
  render();

  return { el: root, setPage: (p) => { current = Math.min(Math.max(1, Number(p) || 1), pageCount); render(); }, getPage: () => current };
}

export default { createPagination };
