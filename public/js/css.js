/**
 * 页面级 CSS 懒加载：幂等注入 <link rel="stylesheet">，返回 Promise。
 * 页面模块自己声明并 await 自己的 public/css/pages/<page>.css。
 */
import { assetUrl } from './env.js';

const pending = new Map();

/**
 * @param {string} href 例如 '/css/pages/p02-overview.css'
 * @returns {Promise<boolean>} 是否加载成功（失败不抛错，页面仍可渲染）
 */
export function loadPageCss(href) {
  if (!href) return Promise.resolve(false);
  const url = assetUrl(href);
  if (pending.has(url)) return pending.get(url);

  const p = new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = url;
    link.dataset.pageCss = href;
    const done = (ok) => {
      if (!ok) {
        pending.delete(url);
        console.warn('[css] 页面样式加载失败：' + href);
      }
      resolve(ok);
    };
    link.addEventListener('load', () => done(true), { once: true });
    link.addEventListener('error', () => done(false), { once: true });
    document.head.appendChild(link);
  });
  pending.set(url, p);
  return p;
}

/** 页面模块专用：按模块名推导 CSS 路径（/js/pages/p02-overview.js → /css/pages/p02-overview.css） */
export function pageCssFor(moduleName) {
  return `/css/pages/${moduleName}.css`;
}

export default { loadPageCss, pageCssFor };
