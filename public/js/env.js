/**
 * 运行时环境：版本号（index.html 的 <meta name="app-version">，服务端把 @@V 替换成真实版本）、
 * 视口判定、简易 DOM 助手。
 */

const meta = typeof document !== 'undefined' ? document.querySelector('meta[name="app-version"]') : null;
export const APP_VERSION = (meta && meta.getAttribute('content')) || '';

/** 资源地址（带 ?v= 破缓存） */
export function assetUrl(path) {
  if (!APP_VERSION || path.includes('?')) return path;
  return `${path}${path.includes('?') ? '&' : '?'}v=${APP_VERSION}`;
}

/** 移动端判定：视口 ≤ 900px（v2 §7.5） */
export const MOBILE_MAX = 900;
export function isMobileViewport() {
  if (typeof window === 'undefined') return false;
  return window.innerWidth <= MOBILE_MAX;
}

/** 媒体查询监听（返回取消函数） */
export function onViewportChange(fn) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const mq = window.matchMedia(`(max-width: ${MOBILE_MAX}px)`);
  const handler = () => fn(isMobileViewport());
  if (mq.addEventListener) mq.addEventListener('change', handler);
  else if (mq.addListener) mq.addListener(handler);
  return () => {
    if (mq.removeEventListener) mq.removeEventListener('change', handler);
    else if (mq.removeListener) mq.removeListener(handler);
  };
}

/** 创建元素：el('div', { class: 'a', 'data-x': 1 }, [child, 'text']) */
export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  const list = Array.isArray(children) ? children : [children];
  for (const c of list) {
    if (c === undefined || c === null || c === false) continue;
    node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  return node;
}

/** HTML 转义 */
export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 把 HTML 字符串转成 DocumentFragment */
export function frag(html) {
  const t = document.createElement('template');
  t.innerHTML = String(html || '').trim();
  return t.content;
}
