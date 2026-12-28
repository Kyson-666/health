/**
 * 按钮（纯展示 + 事件）：createButton({text, variant, size, onClick, href, disabled, type, block, className})
 * variant: primary / ghost / soft / danger /（空=默认白底）
 * size: sm / lg /（空=34px）
 */
import { el } from '../env.js';

export function createButton(opts = {}) {
  const {
    text = '', variant = '', size = '', onClick = null, href = '',
    disabled = false, type = 'button', block = false, className = '', title = '', ariaLabel = '',
  } = opts;

  const cls = [
    'fh-btn',
    variant ? `fh-btn--${variant}` : '',
    size ? `fh-btn--${size}` : '',
    block ? 'fh-btn--block' : '',
    className,
  ].filter(Boolean).join(' ');

  const tag = href ? 'a' : 'button';
  const attrs = { class: cls };
  if (href) attrs.href = href;
  else attrs.type = type;
  if (disabled && !href) attrs.disabled = true;
  if (title) attrs.title = title;
  if (ariaLabel) attrs['aria-label'] = ariaLabel;

  const node = el(tag, attrs, [el('span', { text: String(text) })]);
  if (onClick) {
    node.addEventListener('click', (e) => {
      if (disabled) { e.preventDefault(); return; }
      onClick(e);
    });
  }
  return node;
}

export default { createButton };
