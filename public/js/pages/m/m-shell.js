/**
 * 移动外壳（≤900px）：状态栏 44 占位 + 内容滚动区 + tabbar（三套几何变体）。
 *
 * - tabbar 只在 #/overview / #/records / #/settings 显示（#/capture 无 tabbar）。
 * - 三套变体（决议 §6）：overview（item 60×44 r8 白底 + FAB 60×46 r23）/
 *   records（item 无底 10px 文案 + FAB 48×48 圆）/ settings（item 无底 11px 文案 + FAB 44×44 圆）。
 * - 移动页面模块在 M3-5 实现；本批由 main.js 回落桌面模块 + 本外壳，并显示可见提示。
 */
import { el } from '../../env.js';
// 写入口门控：底部 FAB「拍照」= POST /api/upload（需可写成员）→ 只读账号不渲染（store.canWriteAnyMember）
import { canWriteAnyMember } from '../../store.js';

/** 五项：首页 → #/overview、档案 → #/records、拍照(FAB) → #/capture、问诊 → #/consult、我的 → #/settings */
const TAB_ITEMS = [
  { label: '首页', hash: '#/overview', tab: 'M02' },
  { label: '档案', hash: '#/records', tab: 'M03' },
  { label: '拍照', hash: '#/capture', tab: 'M02b', fab: true },
  { label: '问诊', hash: '#/consult', tab: 'M15' },
  { label: '我的', hash: '#/settings', tab: 'M17' },
];

/** 路由 → tabbar 变体（只有这三条路由有 tabbar） */
const VARIANTS = { '#/overview': 'overview', '#/records': 'records', '#/settings': 'settings' };

function cameraIcon() {
  const s = el('span', { class: 'm-tabbar__ico', 'aria-hidden': 'true' });
  s.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none">'
    + '<rect x="2.2" y="5.4" width="15.6" height="11.2" rx="2.4" stroke="currentColor" stroke-width="1.5"/>'
    + '<circle cx="10" cy="11" r="2.8" stroke="currentColor" stroke-width="1.5"/>'
    + '<path d="M7 5.4l1-1.8h4l1 1.8" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  return s;
}

/**
 * @param {{hash?:string, title?:string, user?:object|null, hint?:string, navigate?:Function}} [opts]
 * @returns {{el: HTMLElement, content: HTMLElement, variant: string}}
 */
export function createMobileShell(opts = {}) {
  const navigate = typeof opts.navigate === 'function' ? opts.navigate : (h) => { location.hash = h; };
  const hash = String(opts.hash || '');
  const path = hash.split('?')[0];
  const variant = VARIANTS[path] || '';

  const root = el('div', { class: `app-canvas m-shell${variant ? ` m-shell--${variant}` : ''}` });
  root.appendChild(el('div', { class: 'm-statusbar', 'aria-hidden': 'true' }));

  const content = el('div', { class: 'm-scroll' });
  if (opts.title) content.appendChild(el('div', { class: 'm-title', text: opts.title }));
  if (opts.hint) content.appendChild(el('div', { class: 'm-hint', text: opts.hint }));
  root.appendChild(content);

  if (variant) {
    const bar = el('nav', { class: `m-tabbar m-tabbar--${variant}`, 'aria-label': '主导航' });
    for (const t of TAB_ITEMS) {
      const active = path === t.hash;
      if (t.fab) {
        // 写入口门控：无可写成员（只读账号）时不渲染 FAB「拍照」入口；其余 tab 导航项照常
        if (!canWriteAnyMember()) continue;
        const fab = el('button', {
          class: 'm-tabbar__fab', type: 'button', 'data-nav': t.hash,
          'aria-label': `${t.label} → ${t.tab}`, title: `${t.label} → ${t.tab}`,
        }, [cameraIcon()]);
        fab.addEventListener('click', () => navigate(t.hash));
        bar.appendChild(fab);
        continue;
      }
      const item = el('a', {
        class: `m-tabbar__item${active ? ' is-active' : ''}`, href: t.hash,
        'data-nav': t.hash, 'aria-label': `${t.label} → ${t.tab}`, title: `${t.label} → ${t.tab}`,
      }, [el('span', { text: t.label })]);
      bar.appendChild(item);
    }
    root.appendChild(bar);
  }

  return { el: root, content, variant };
}

export default { createMobileShell };
