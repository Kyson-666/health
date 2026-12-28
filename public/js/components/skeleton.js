/**
 * 骨架屏（纯展示）：createSkeleton({rows, width, height, gap})。
 */
import { el } from '../env.js';

export function createSkeleton(opts = {}) {
  const { rows = 3, width = '100%', height = 14, gap = 10, className = '' } = opts;
  const root = el('div', { class: className, style: { display: 'flex', flexDirection: 'column', gap: `${gap}px` } });
  for (let i = 0; i < rows; i++) {
    const w = i === rows - 1 && rows > 1 ? '60%' : width;
    root.appendChild(el('div', {
      class: 'fh-skeleton',
      style: { width: typeof w === 'number' ? `${w}px` : w, height: `${height}px` },
      'aria-hidden': 'true',
    }));
  }
  return root;
}

export default { createSkeleton };
