/**
 * 侧栏（桌面）：Logo 行 / 「添加资料」主按钮 / 分组小标题 / 导航项。
 * 几何由 layout.css 的 flex（padding 16/12、gap 8、Logo 32、主按钮 40、导航 34、小标题 16）决定，
 * 与基线 y 坐标一一对应：104 / 170 / 212 / 254 / 296 / 338 / 380 / 446 / 488 / 554。
 * 「添加资料」为写入口：无可写成员（store.canWriteAnyMember()）时不渲染，导航项保持完整。
 */
import { el } from '../env.js';
import store from '../store.js';

/** 导航配置（顺序即基线顺序；sec 为分组小标题） */
export const NAV_ITEMS = [
  { hash: '#/overview', label: '首页概览' },
  { sec: '档案' },
  { hash: '#/members', label: '家庭成员' },
  { hash: '#/records', label: '病历档案' },
  { hash: '#/indicators', label: '检查指标' },
  { hash: '#/costs', label: '费用记录' },
  { hash: '#/policies', label: '保险文件' },
  { hash: '#/files', label: '附件库' },
  { sec: '智能' },
  { hash: '#/consult', label: 'AI 问诊' },
  { hash: '#/reminders', label: '复诊提醒' },
  { sec: '系统' },
  { hash: '#/settings', label: '设置' },
];

/** 路由 → 高亮导航项（P05/P06/P07/P14 高亮「病历档案」，P10 高亮「检查指标」） */
const ACTIVE_RULES = [
  [/^#\/overview/, '#/overview'],
  [/^#\/members/, '#/members'],
  [/^#\/(add|records|verify|search)/, '#/records'],
  [/^#\/indicators/, '#/indicators'],
  [/^#\/costs/, '#/costs'],
  [/^#\/policies/, '#/policies'],
  [/^#\/files/, '#/files'],
  [/^#\/consult/, '#/consult'],
  [/^#\/reminders/, '#/reminders'],
  [/^#\/settings/, '#/settings'],
];

export function activeNavFor(hash) {
  const h = String(hash || '').split('?')[0];
  for (const [re, target] of ACTIVE_RULES) {
    if (re.test(h)) return target;
  }
  return '';
}

function logoIcon() {
  const span = el('span', { class: 'sb-logo__icon', 'aria-hidden': 'true' });
  span.innerHTML = '<svg width="11" height="11" viewBox="0 0 11 11" fill="none">'
    + '<path d="M4.4 1.2h2.2v3.2h3.2v2.2H6.6v3.2H4.4V6.6H1.2V4.4h3.2V1.2Z" fill="#fff"/></svg>';
  return span;
}

function plusIcon() {
  const span = el('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', width: '16px', height: '16px' } });
  span.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none">'
    + '<path d="M7.25 2.75h1.5v4.5h4.5v1.5h-4.5v4.5h-1.5v-4.5h-4.5v-1.5h4.5v-4.5Z" fill="#fff"/></svg>';
  return span;
}

/**
 * @param {{activeHash?: string}} [opts]
 * @returns {{el: HTMLElement, setActive: (hash: string) => void}}
 */
export function createSidebar(opts = {}) {
  const root = el('aside', { class: 'app-sidebar' });
  const links = new Map();

  const logo = el('a', { class: 'sb-logo', href: '#/overview', title: '家庭健康档案' }, [
    logoIcon(),
    el('span', { class: 'sb-logo__text', text: '家庭健康档案' }),
  ]);
  root.appendChild(logo);

  // 写入口门控：只读账号（无可写成员）不渲染「添加资料」，导航项照常（store.js canWriteAnyMember）
  if (store.canWriteAnyMember()) {
    const add = el('a', { class: 'sb-add', href: '#/add' }, [plusIcon(), el('span', { text: '添加资料' })]);
    root.appendChild(add);
  }

  for (const item of NAV_ITEMS) {
    if (item.sec) {
      root.appendChild(el('div', { class: 'sb-sec', text: item.sec }));
      continue;
    }
    const a = el('a', {
      class: 'sb-nav',
      href: item.hash,
      'data-nav': item.hash,
    }, [el('span', { text: item.label })]);
    links.set(item.hash, a);
    root.appendChild(a);
  }

  const setActive = (hash) => {
    const target = activeNavFor(hash);
    for (const [key, a] of links) {
      const on = key === target;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  };

  setActive(opts.activeHash || '');
  return { el: root, setActive };
}

export default { createSidebar, NAV_ITEMS, activeNavFor };
