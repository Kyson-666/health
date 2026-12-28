/**
 * 徽标（纯展示）：createBadge(text, variant)。
 * variant: ok / warn / danger / muted / soft /（空=brand）
 */
import { el } from '../env.js';

export function createBadge(text, variant = '', opts = {}) {
  const { className = '', title = '' } = opts;
  return el('span', {
    class: `fh-badge ${variant ? `fh-badge--${variant}` : ''} ${className}`.trim(),
    text: String(text ?? ''),
    ...(title ? { title } : {}),
  });
}

export default { createBadge };
