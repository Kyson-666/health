/**
 * 移动端统一图标系统（零依赖）。
 *
 * 口径：
 *   - 每个图标是一段**固定** SVG 字符串常量（不含任何用户数据）：统一 viewBox 0 0 20 20、
 *     fill=none、stroke=currentColor、stroke-width 1.6、round 端点/折角 → 跟文字同色、任意缩放。
 *   - `mIcon(name, extraClass)` 返回 `<span class="mi mi--<name> [extraClass]" aria-hidden="true">`
 *     内含对应 SVG（走 env.js 的 el + html 注入固定常量，符合 CSP / 禁 innerHTML 插用户数据的约束）。
 *   - 未知/非法 name 回落通用圆点（dot），绝不返回空 span。
 *   - 基础尺寸与居中的 `.mi` 规则在 `public/css/pages/m/m-shell.css`（移动壳全站加载）
 *     与 `public/css/pages/m/m-login.css`（bare 登录页不加载外壳 CSS）里。
 */
import { el } from '../env.js';

/** 通用圆点（未知图标回落用，保证永远有图形） */
const DOT = '<circle cx="10" cy="10" r="6.4"/>';

/** 图标图形表：key → 20×20 坐标系下的固定 SVG 子元素 */
const ICON_BODY = {
  dot: DOT,
  home: '<path d="M3 9.2 10 3.4l7 5.8"/><path d="M5 8.6v7.8h10V8.6"/><path d="M8.4 16.4v-4h3.2v4"/>',
  folder: '<path d="M2.8 6.2A1.6 1.6 0 0 1 4.4 4.6h3.1l1.6 1.8h4.9a1.6 1.6 0 0 1 1.6 1.6v6.4a1.6 1.6 0 0 1-1.6 1.6H4.4a1.6 1.6 0 0 1-1.6-1.6V6.2Z"/>',
  records: '<rect x="4" y="2.8" width="12" height="14.4" rx="2"/><path d="M7.2 7.4h5.6M7.2 10.4h5.6M7.2 13.4h3.4"/>',
  camera: '<rect x="2.6" y="5.4" width="14.8" height="11" rx="2.4"/><circle cx="10" cy="10.8" r="2.8"/><path d="M7.2 5.4 8.1 3.8h3.8l.9 1.6"/>',
  chat: '<path d="M16.6 9.4c0 3-3 5.4-6.6 5.4-.8 0-1.5-.1-2.2-.3L4 16.2l1.4-3A5.2 5.2 0 0 1 3.4 9.4c0-3 3-5.4 6.6-5.4s6.6 2.4 6.6 5.4Z"/>',
  user: '<circle cx="10" cy="7.2" r="3.2"/><path d="M4.2 16.4c0-3 2.6-5 5.8-5s5.8 2 5.8 5"/>',
  search: '<circle cx="8.8" cy="8.8" r="5"/><path d="M12.6 12.6 16.6 16.6"/>',
  activity: '<path d="M2.6 11h3.2l2-5.6 3.4 9 2-3.4h4.2"/>',
  wallet: '<rect x="2.8" y="5.4" width="14.4" height="10.4" rx="2.2"/><path d="M2.8 8.8h14.4"/><circle cx="13.8" cy="11.8" r="1.1"/>',
  upload: '<path d="M10 13.6V4.2"/><path d="M6 8.2l4-4 4 4"/><path d="M3.6 13.8v1.6a1.6 1.6 0 0 0 1.6 1.6h9.6a1.6 1.6 0 0 0 1.6-1.6v-1.6"/>',
  image: '<rect x="2.8" y="4.2" width="14.4" height="11.6" rx="2.2"/><circle cx="7.4" cy="8.4" r="1.4"/><path d="M3.4 14.4l3.8-3.6 2.6 2.4 2.8-2.4 4 3.6"/>',
  pdf: '<path d="M5 2.8h6l4 4v10.4H5V2.8Z"/><path d="M11 2.8v4h4"/><path d="M7.6 12.6h4.8"/>',
  file: '<path d="M5.2 2.8h5.6L15 7v10.2H5.2V2.8Z"/><path d="M10.8 2.8V7H15"/><path d="M7.4 11h5.2M7.4 13.8h3.6"/>',
  edit: '<path d="M4 16h3.2l8-8a1.7 1.7 0 0 0 0-2.4l-.8-.8a1.7 1.7 0 0 0-2.4 0l-8 8V16Z"/><path d="M11.4 5.4l3.2 3.2"/>',
  trash: '<path d="M3.8 5.8h12.4"/><path d="M8 5.8V3.8h4v2"/><path d="M5.4 5.8l.8 10.4h7.6l.8-10.4"/><path d="M8.6 9v4.4M11.4 9v4.4"/>',
  plus: '<path d="M10 4.2v11.6M4.2 10h11.6"/>',
  'chevron-left': '<path d="M12.2 4.6 6.6 10l5.6 5.4"/>',
  'chevron-right': '<path d="M7.8 4.6 13.4 10l-5.6 5.4"/>',
  'chevron-down': '<path d="M4.8 7.6 10 12.8l5.2-5.2"/>',
  check: '<path d="M4.2 10.4 8.2 14.4 15.8 6"/>',
  close: '<path d="M5.4 5.4l9.2 9.2M14.6 5.4l-9.2 9.2"/>',
  lock: '<rect x="4" y="8.8" width="12" height="8.4" rx="2"/><path d="M6.8 8.8V6.6a3.2 3.2 0 0 1 6.4 0v2.2"/><circle cx="10" cy="13" r="1.1"/>',
  ai: '<path d="M9.4 2.8l1.6 3.8 3.8 1.6-3.8 1.6-1.6 3.8-1.6-3.8L4 8.2l3.8-1.6L9.4 2.8Z"/><path d="M15.4 12l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8.8-1.9Z"/>',
  book: '<path d="M4 3.4h10.2a1.8 1.8 0 0 1 1.8 1.8v11.4H5.8A1.8 1.8 0 0 1 4 14.8V3.4Z"/><path d="M4 14.4a1.8 1.8 0 0 1 1.8-1.8H16"/><path d="M7.4 6.6h6"/>',
  archive: '<rect x="3" y="3.6" width="14" height="4" rx="1.2"/><path d="M4.6 7.6v7.2a1.6 1.6 0 0 0 1.6 1.6h7.6a1.6 1.6 0 0 0 1.6-1.6V7.6"/><path d="M8.2 11h3.6"/>',
  download: '<path d="M10 3.8v9.6"/><path d="M6 9.6l4 4 4-4"/><path d="M3.6 15.8h12.8"/>',
  share: '<circle cx="14.6" cy="5.4" r="2.2"/><circle cx="5.4" cy="10" r="2.2"/><circle cx="14.6" cy="14.6" r="2.2"/><path d="M7.4 8.9l5.2-2.4M7.4 11.1l5.2 2.4"/>',
  info: '<circle cx="10" cy="10" r="7.2"/><path d="M10 9v4.6"/><circle cx="10" cy="6.3" r="0.9" fill="currentColor" stroke="none"/>',
  bell: '<path d="M5.2 14.2V9.4a4.8 4.8 0 0 1 9.6 0v4.8"/><path d="M3.6 14.2h12.8"/><path d="M8.4 16.6a1.8 1.8 0 0 0 3.2 0"/>',
  calendar: '<rect x="3.2" y="4.8" width="13.6" height="12" rx="2"/><path d="M3.2 8.4h13.6"/><path d="M6.8 2.8v3.2M13.2 2.8v3.2"/>',
  shield: '<path d="M10 3 16.4 5.4v5c0 3.6-2.6 6.4-6.4 7.8-3.8-1.4-6.4-4.2-6.4-7.8v-5L10 3Z"/><path d="M7.4 10.2l1.9 1.9 3.4-3.6"/>',
  link: '<path d="M8.6 11.4a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-1 1"/><path d="M11.4 8.6a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l1-1"/>',
  refresh: '<path d="M16.2 10a6.2 6.2 0 1 1-1.9-4.5"/><path d="M16.6 3.6v3.6h-3.6"/>',
  pills: '<rect x="2.8" y="7.4" width="14.4" height="5.2" rx="2.6" transform="rotate(-45 10 10)"/><path d="M10 7.8v4.4" transform="rotate(-45 10 10)"/>',
};

/** 支持的图标名（含回落用 dot） */
export const M_ICON_NAMES = Object.keys(ICON_BODY);

const NAME_RE = /^[a-z0-9-]+$/;

function keyOf(name) {
  const n = String(name == null ? '' : name).trim().toLowerCase();
  return NAME_RE.test(n) && Object.prototype.hasOwnProperty.call(ICON_BODY, n) ? n : 'dot';
}

/** 固定 SVG 字符串（常量不含用户数据） */
function svgOf(key) {
  return '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + ICON_BODY[key] + '</svg>';
}

/**
 * 生成一个图标元素。
 * @param {string} name 图标名（见 M_ICON_NAMES；未知回落 dot）
 * @param {string} [extraClass] 追加到 span 上的类名（用于定位/尺寸微调）
 * @returns {HTMLElement} `<span class="mi mi--<name> [extraClass]" aria-hidden="true"><svg…></svg></span>`
 */
export function mIcon(name, extraClass = '') {
  const key = keyOf(name);
  const cls = `mi mi--${key}${extraClass ? ` ${String(extraClass).trim()}` : ''}`;
  return el('span', { class: cls, 'aria-hidden': 'true', html: svgOf(key) });
}

export default { mIcon, M_ICON_NAMES };
