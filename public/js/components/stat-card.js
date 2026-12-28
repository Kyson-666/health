/**
 * 统计卡（基线：276×105；label 12px / value 26px / delta 12px；左 16，top 14 / 36 / 74）。
 * 纯展示：返回元素，尺寸由页面 CSS 决定（默认走 components.css 的 .fh-stat）。
 */
import { el } from '../env.js';

/**
 * @param {{label:string, value:string, delta?:string, deltaTone?: 'up'|'down'|'warn'|'',
 *          href?:string, onClick?:Function, className?:string, title?:string, ariaLabel?:string}} o
 */
export function createStatCard(o = {}) {
  const {
    label = '', value = '', delta = '', deltaTone = '',
    href = '', onClick = null, className = '', title = '', ariaLabel = '',
  } = o;
  const interactive = !!(onClick || href);
  const tag = href ? 'a' : (onClick ? 'button' : 'div');
  const attrs = { class: `fh-stat ${interactive ? 'fh-stat--clickable' : ''} ${className}`.trim() };
  if (href) attrs.href = href;
  if (tag === 'button') attrs.type = 'button';
  if (title) attrs.title = title;
  if (ariaLabel) attrs['aria-label'] = ariaLabel;

  const root = el(tag, attrs, [
    el('div', { class: 'fh-stat__label', text: label }),
    el('div', { class: 'fh-stat__value', text: value }),
    el('div', { class: `fh-stat__delta ${deltaTone ? `fh-stat__delta--${deltaTone}` : ''}`.trim(), text: delta }),
  ]);
  if (onClick) root.addEventListener('click', onClick);
  return root;
}

export default { createStatCard };
