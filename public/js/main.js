/**
 * 应用入口：hash 路由 + 外壳装配 + ready 协议 + 401 统一跳转 + 视口切换。
 *
 * ready 协议（tools/m3/impl.js 依赖）：
 *   每次渲染开始 document.documentElement.dataset.ready = '0'；
 *   页面模块 render(ctx) resolve 且已挂载后置 '1'；
 *   任何异常都渲染可见错误态（.fh-todo）后仍置 '1'，且不产生 console.error（用 console.warn）。
 *
 * 外壳装配：
 *   桌面 .app-canvas > (.app-sidebar + .app-main > (.app-topbar [含 .app-topbar__hairline] + .app-content))
 *   —— hairline 必须挂在 .app-topbar 内：layout.css 里它是 position:absolute; top:64px; width:100%，
 *      挂在 .app-main 下会以视口为包含块（变成 0,64,1440,1），挂在 position:relative 的顶栏内才是 240,64,1200,1。
 *   bare 页（#/login、#/share/:token）直接挂 .app-bare，无侧栏顶栏。
 */
import store from './store.js';
import { auth as authApi, setUnauthorizedHandler } from './api.js';
import { el, isMobileViewport, onViewportChange } from './env.js';
import { loadPageCss } from './css.js';
import { createSidebar } from './components/sidebar.js';
import { createTopbar } from './components/topbar.js';
import { createMobileShell } from './pages/m/m-shell.js';

const appRoot = document.getElementById('app');

/* ------------------------------ 路由表 ------------------------------ */

/** 本批已实现的页面（module 为 public/js/pages/ 下的模块名） */
const PAGES = [
  { key: 'login', re: /^#\/login$/, bare: true, title: '登录', module: 'p01-login', mobile: 'm-login' },
  { key: 'overview', re: /^#\/overview$/, title: '首页概览', module: 'p02-overview', mobile: 'm-overview' },
  { key: 'members', re: /^#\/members$/, title: '家庭成员', module: 'p03-members', mobile: 'm-members' },
  { key: 'member', re: /^#\/members\/([^/]+)$/, paramKeys: ['id'], title: '成员详情', module: 'p04-member', mobile: 'm-member' },
  { key: 'add', re: /^#\/add$/, title: '添加资料', module: 'p05-add', mobile: 'm-add' },
  { key: 'verify', re: /^#\/verify\/([^/]+)$/, paramKeys: ['jobId'], title: '报告核对', module: 'p06-verify', mobile: 'm-verify' },
  { key: 'records', re: /^#\/records$/, title: '病历档案', module: 'p08-records', mobile: 'm-records' },
  { key: 'record', re: /^#\/records\/([^/]+)$/, paramKeys: ['id'], title: '病历详情', module: 'p07-record', mobile: 'm-record' },
  { key: 'indicators', re: /^#\/indicators$/, title: '检查指标库', module: 'p09-indicators', mobile: 'm-indicators' },
  { key: 'trend', re: /^#\/indicators\/([^/]+)\/trend$/, paramKeys: ['id'], title: '指标趋势', module: 'p10-trend', mobile: 'm-trend' },
  { key: 'costs', re: /^#\/costs$/, title: '费用记录', module: 'p11-costs', mobile: 'm-costs' },
  { key: 'policies', re: /^#\/policies$/, title: '保险文件', module: 'p12-policies', mobile: 'm-policies' },
  { key: 'files', re: /^#\/files$/, title: '附件库', module: 'p13-files', mobile: 'm-files' },
  { key: 'search', re: /^#\/search$/, title: '搜索', module: 'p14-search', mobile: 'm-search' },
  { key: 'consult', re: /^#\/consult$/, title: 'AI 问诊', module: 'p15-consult', mobile: 'm-consult' },
  { key: 'reminders', re: /^#\/reminders$/, title: '复诊提醒', module: 'p16-reminders', mobile: 'm-reminders' },
  { key: 'settings', re: /^#\/settings$/, title: '设置', module: 'p17-settings', mobile: 'm-settings' },
  { key: 'accounts', re: /^#\/settings\/accounts$/, title: '账号与权限', module: 'settings-accounts' },
  { key: 'shares', re: /^#\/settings\/shares$/, title: '分享管理', module: 'settings-shares' },
  { key: 'share', re: /^#\/share\/([^/]+)$/, paramKeys: ['token'], title: '分享查看', module: 'share-public', bare: true },
  // 仅移动端：桌面视口访问时渲染「仅移动端可用」提示
  { key: 'capture', re: /^#\/capture$/, title: '拍照上传', module: null, mobile: 'm-capture', mobileOnly: true },
];

/** 后续批次实现的占位页（渲染 .fh-todo 提示并置 ready='1'） */
const PLACEHOLDERS = [];

/* ------------------------------ 运行时状态 ------------------------------ */

let renderSeq = 0;
let viewportMobile = isMobileViewport();

function normalizeHash(raw) {
  let h = String(raw == null ? '' : raw).trim();
  if (!h || h === '#' || h === '#/') h = '#/overview';
  if (h[0] !== '#') h = `#${h}`;
  return h;
}

function splitHash(hash) {
  const i = hash.indexOf('?');
  const path = i >= 0 ? hash.slice(0, i) : hash;
  const query = {};
  if (i >= 0) {
    const usp = new URLSearchParams(hash.slice(i + 1));
    for (const [k, v] of usp.entries()) query[k] = v;
  }
  return { path, query };
}

function matchRoute(path) {
  for (const r of PAGES) {
    const m = r.re.exec(path);
    if (m) return { ...r, params: pickParams(r, m) };
  }
  for (const r of PLACEHOLDERS) {
    const m = r.re.exec(path);
    if (m) return { ...r, placeholder: true, params: pickParams(r, m) };
  }
  return null;
}

function pickParams(route, m) {
  const params = {};
  (route.paramKeys || []).forEach((k, i) => {
    let v = m[i + 1] || '';
    try { v = decodeURIComponent(v); } catch { /* 保留原值 */ }
    params[k] = v;
  });
  return params;
}

/** 路由跳转：同 hash 不重复渲染；不同则改 hash（由 hashchange 触发渲染） */
function navigate(hash) {
  const next = normalizeHash(hash);
  if (location.hash === next) return;
  location.hash = next;
}

/* ------------------------------ 兜底 UI ------------------------------ */

function todoPanel(title, desc, code) {
  return el('div', { class: 'fh-todo' }, [
    el('div', { class: 'fh-todo__title', text: String(title || '') }),
    el('div', { class: 'fh-todo__desc', text: String(desc || '') }),
    el('div', { class: 'fh-todo__code', text: String(code || '') }),
  ]);
}

function placeholderEl(route, hash) {
  const code = route.milestone ? `${route.milestone} · ${hash}` : hash;
  return todoPanel(route.title || '页面', '该页面将在后续批次实现', code);
}

function errorPanel(e, hash) {
  const msg = (e && e.message) ? e.message : String(e || '未知错误');
  return todoPanel('页面渲染失败', msg, String(hash || ''));
}

/**
 * 解析页面模块：移动视口优先 pages/m/<mobile>.js，缺失时回落桌面模块（不抛错）。
 * 返回 null 表示该路由在当前视口不可用（mobileOnly 路由在桌面视口）。
 */
async function loadPageModule(route) {
  if (viewportMobile && route.mobile) {
    try {
      return await import(`./pages/m/${route.mobile}.js`);
    } catch (e) {
      console.warn('[router] 移动模块缺失，回落桌面模块：', route.mobile, e && e.message);
    }
  }
  if (!route.module) return null;
  return import(`./pages/${route.module}.js`);
}

/* ------------------------------ 外壳 ------------------------------ */

function buildDesktopShell(hash, title, user) {
  const grid = el('div', { class: 'app-canvas' });
  const sidebar = createSidebar({ activeHash: hash });
  const main = el('div', { class: 'app-main' });
  const topbar = createTopbar({ navigate, title, user });
  topbar.el.appendChild(el('div', { class: 'app-topbar__hairline' }));
  const content = el('div', { class: 'app-content' });
  // layout.css 的 .app-content 高度按 100vh-64-1 算，但 hairline 是绝对定位不占位，
  // 顶栏后内容区起点会落在 y=64（基线 65）。补 1px 使其与基线逐像素对齐。
  content.style.marginTop = '1px';
  main.appendChild(topbar.el);
  main.appendChild(content);
  grid.appendChild(sidebar.el);
  grid.appendChild(main);
  return { el: grid, sidebar, topbar, content, setTitle: (t) => topbar.setTitle(t) };
}

async function buildMobileShell(hash, title, user, hint) {
  await loadPageCss('/css/pages/m/m-shell.css');
  const shell = createMobileShell({ hash, title, user, hint, navigate });
  return { el: shell.el, content: shell.content, setTitle: (t) => { /* 移动端标题由外壳渲染 */ } };
}

/* ------------------------------ 渲染 ------------------------------ */

function setReady(seq) {
  if (seq === renderSeq) document.documentElement.dataset.ready = '1';
}

async function renderBare(seq, route, hash, query) {
  const ctx = {
    hash, params: route.params || {}, query, navigate,
    user: store.getUser(), role: store.getRole(), isMobile: viewportMobile,
    setTitle: (t) => { document.title = t ? `${t} · 家庭健康档案系统` : '家庭健康档案系统'; },
  };
  if (route.placeholder) {
    appRoot.textContent = '';
    appRoot.appendChild(el('div', { class: 'app-bare' }, [placeholderEl(route, hash)]));
    setReady(seq);
    return;
  }
  const mod = await loadPageModule(route);
  if (seq !== renderSeq) return;
  if (!mod) {
    appRoot.textContent = '';
    appRoot.appendChild(el('div', { class: 'app-bare' }, [todoPanel(route.title || '页面', '该页面仅在移动端（≤900px）可用', hash)]));
    setReady(seq);
    return;
  }
  const pageEl = await mod.render(ctx);
  if (seq !== renderSeq) return;
  appRoot.textContent = '';
  appRoot.appendChild(el('div', { class: 'app-bare' }, [pageEl]));
  setReady(seq);
}

async function renderApp(seq, route, hash, query) {
  let user = null;
  try { user = await store.loadMe(); } catch (e) { user = null; console.warn('[router] loadMe 失败：', e && e.message); }
  if (seq !== renderSeq) return;
  if (!user) { navigate('#/login'); return; }

  const role = store.getRole();
  const title = route.title || '';
  let shell = null;
  if (viewportMobile) {
    // 移动页面自带页头，标题不交给外壳渲染（基线移动屏无 m-title 块）
    shell = await buildMobileShell(hash, route.mobile ? '' : title, user, route.mobile ? '' : '移动端页面将在 M3-5 实现');
  } else {
    shell = buildDesktopShell(hash, title, user);
  }
  if (seq !== renderSeq) return;

  appRoot.textContent = '';
  appRoot.appendChild(shell.el);

  const ctx = {
    hash, params: route.params || {}, query, navigate,
    user, role, isMobile: viewportMobile, setTitle: shell.setTitle,
  };

  let pageEl = null;
  if (route.placeholder) {
    pageEl = placeholderEl(route, hash);
  } else {
    const mod = await loadPageModule(route);
    if (seq !== renderSeq) return;
    if (!mod) {
      pageEl = todoPanel(route.title || '页面', '该页面仅在移动端（≤900px）可用', hash);
    } else {
      pageEl = await mod.render(ctx);
    }
  }
  if (seq !== renderSeq) return;
  shell.content.appendChild(pageEl);
  setReady(seq);
}

async function render() {
  const seq = ++renderSeq;
  document.documentElement.dataset.ready = '0';

  const hash = normalizeHash(location.hash);
  const { path, query } = splitHash(hash);
  const route = matchRoute(path);

  try {
    if (!route) {
      appRoot.textContent = '';
      appRoot.appendChild(el('div', { class: 'app-bare' }, [todoPanel('页面不存在', '未找到与该地址匹配的页面', hash)]));
      setReady(seq);
      return;
    }

    if (route.key === 'login') {
      // 公开接口：不触发 401 统一跳转
      let st = null;
      try { st = await authApi.status(); } catch (e) { console.warn('[router] auth/status 失败：', e && e.message); }
      if (seq !== renderSeq) return;
      if (st && st.authed) { navigate('#/overview'); return; }
      await renderBare(seq, route, hash, query);
      return;
    }

    if (route.bare) { await renderBare(seq, route, hash, query); return; }

    await renderApp(seq, route, hash, query);
  } catch (e) {
    console.warn('[router] 渲染失败：', e && e.message ? e.message : e);
    if (seq !== renderSeq) return;
    try {
      appRoot.textContent = '';
      appRoot.appendChild(el('div', { class: 'app-bare' }, [errorPanel(e, hash)]));
    } catch { /* 兜底失败不再抛 */ }
    setReady(seq);
  }
}

/* ------------------------------ 启动 ------------------------------ */

setUnauthorizedHandler(() => {
  try { store.reset(); } catch { /* 忽略 */ }
  const h = normalizeHash(location.hash);
  if (h === '#/login' || h.startsWith('#/share/')) return;   // bare 页不跳转
  navigate('#/login');
});

window.addEventListener('hashchange', () => { render(); });

onViewportChange((mobile) => {
  if (mobile === viewportMobile) return;
  viewportMobile = mobile;
  render();
});

if (!location.hash || location.hash === '#' || location.hash === '#/') {
  // 默认路由：#/overview（未登录会在渲染时被送到 #/login）
  try { history.replaceState(null, '', '#/overview'); } catch { location.hash = '#/overview'; }
}
render();
