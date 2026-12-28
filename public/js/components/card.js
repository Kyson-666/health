/**
 * 纯展示组件：card。返回元素，便于页面 CSS 精确落位。
 * stat-card 见 ./stat-card.js（此处仅做转发导出，保持组件清单一一对应）。
 */
import { el } from '../env.js';

export { createStatCard } from './stat-card.js';

/**
 * 卡片：createCard({title, more, moreHref, body, foot, className, plain})
 * 页面若需按基线定位内部元素，可直接用 className + 页面 CSS 的绝对定位。
 */
export function createCard(opts = {}) {
  const {
    title = '', more = '', moreHref = '', body = null, foot = null,
    className = '', plain = false, tag = 'section',
  } = opts;
  const root = el(tag, { class: `fh-card ${plain ? 'fh-card--plain' : ''} ${className}`.trim() });
  if (title || more) {
    const head = el('div', { class: 'fh-card__head' });
    if (title) head.appendChild(el('div', { class: 'fh-card__title', text: title }));
    if (more) {
      head.appendChild(moreHref
        ? el('a', { class: 'fh-card__more', href: moreHref, text: more })
        : el('span', { class: 'fh-card__more', text: more }));
    }
    root.appendChild(head);
  }
  if (body) root.appendChild(body);
  if (foot) root.appendChild(el('div', { class: 'fh-card__foot' }, [foot]));
  return root;
}

export default { createCard };
