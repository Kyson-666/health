/**
 * 顶栏：页面标题 / 全局搜索 / 铃铛 / 用户区（可点击的用户菜单）。
 *
 * 用户菜单（绝对定位浮层，不改变任何页面几何）：
 *   账号与权限 → #/settings/accounts（仅 owner/admin）
 *   分享管理   → #/settings/shares
 *   修改密码   → 弹窗（POST /api/auth/change-password {old_password,new_password}）
 *   退出登录   → POST /api/auth/logout → #/login
 * 点击外部 / Esc 关闭。
 */
import { el } from '../env.js';
import { openModal } from './modal.js';
import { toastOk } from './toast.js';
import { auth as authApi } from '../api.js';
import store from '../store.js';

const ROLE_LABEL = { owner: '管理员', admin: '管理员', member: '成员', viewer: '只读' };

function searchIcon() {
  const span = el('span', { class: 'tb-search__icon', 'aria-hidden': 'true' });
  span.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none">'
    + '<circle cx="7" cy="7" r="4.6" stroke="currentColor" stroke-width="1.4"/>'
    + '<path d="M10.6 10.6L14 14" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
  return span;
}

function bellIcon() {
  const span = el('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', width: '20px', height: '20px' } });
  span.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none">'
    + '<path d="M10 2.6a4.6 4.6 0 0 0-4.6 4.6v3.1L3.8 13v.9h12.4V13l-1.6-2.7V7.2A4.6 4.6 0 0 0 10 2.6Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>'
    + '<path d="M8.2 15.6a1.8 1.8 0 0 0 3.6 0" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
  return span;
}

function personGlyph() {
  return '<svg width="18" height="19" viewBox="0 0 18 19" fill="none" aria-hidden="true">'
    + '<circle cx="9" cy="4" r="4" fill="#fff"/>'
    + '<path d="M1 19c0-4.4 3.6-7.4 8-7.4s8 3 8 7.4H1Z" fill="#fff"/></svg>';
}

/**
 * @param {{navigate?: (hash:string)=>void, title?: string, user?: object|null}} [opts]
 * @returns {{el: HTMLElement, setTitle: Function, setUser: Function, setSearchValue: Function}}
 */
export function createTopbar(opts = {}) {
  const navigate = typeof opts.navigate === 'function' ? opts.navigate : (h) => { window.location.hash = h; };
  const root = el('header', { class: 'app-topbar' });

  const title = el('h1', { class: 'tb-title', text: opts.title || '' });
  root.appendChild(title);
  root.appendChild(el('div', { class: 'tb-spacer' }));

  /* ---- 搜索 ---- */
  const search = el('div', { class: 'tb-search', role: 'search' });
  const searchInput = el('input', {
    class: 'tb-search__input',
    type: 'search',
    name: 'q',
    placeholder: '搜索报告、指标…',
    'aria-label': '全局搜索',
    autocomplete: 'off',
  });
  search.appendChild(searchIcon());
  search.appendChild(searchInput);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = searchInput.value.trim();
    if (!q) return;
    navigate(`#/search?q=${encodeURIComponent(q)}`);
  });
  root.appendChild(search);

  /* ---- 铃铛（复诊提醒入口，无独立基线热区） ---- */
  const bell = el('a', { class: 'tb-bell', href: '#/reminders', title: '复诊提醒', 'aria-label': '复诊提醒' }, [bellIcon()]);
  root.appendChild(bell);

  /* ---- 用户区 + 菜单 ---- */
  const user = el('div', { class: 'tb-user' });
  const avatar = el('span', { class: 'tb-user__avatar', 'aria-hidden': 'true' });
  avatar.innerHTML = personGlyph();
  const name = el('span', { class: 'tb-user__name', text: '' });
  const trigger = el('button', {
    class: 'tb-user__trigger',
    type: 'button',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    title: '账号菜单',
  }, [avatar, name]);

  const menu = el('div', { class: 'tb-menu', role: 'menu', hidden: true });
  const itemAccounts = el('a', { class: 'tb-menu__item', role: 'menuitem', href: '#/settings/accounts', text: '账号与权限' });
  const itemShares = el('a', { class: 'tb-menu__item', role: 'menuitem', href: '#/settings/shares', text: '分享管理' });
  const itemPassword = el('button', { class: 'tb-menu__item', type: 'button', role: 'menuitem', text: '修改密码' });
  const itemLogout = el('button', { class: 'tb-menu__item tb-menu__item--danger', type: 'button', role: 'menuitem', text: '退出登录' });
  menu.appendChild(itemAccounts);
  menu.appendChild(itemShares);
  menu.appendChild(itemPassword);
  menu.appendChild(el('div', { class: 'tb-menu__sep' }));
  menu.appendChild(itemLogout);

  user.appendChild(trigger);
  user.appendChild(menu);
  root.appendChild(user);

  let open = false;
  const onDocClick = (e) => { if (!user.contains(e.target)) setOpen(false); };
  const onDocKey = (e) => {
    if (e.key !== 'Escape') return;
    setOpen(false);
    try { trigger.focus(); } catch { /* 忽略 */ }
  };

  function setOpen(v) {
    if (open === v) return;
    open = v;
    if (v) {
      menu.removeAttribute('hidden');
      document.addEventListener('click', onDocClick, true);
      document.addEventListener('keydown', onDocKey, true);
    } else {
      menu.setAttribute('hidden', '');
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('keydown', onDocKey, true);
    }
    trigger.setAttribute('aria-expanded', String(v));
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(!open);
  });
  for (const item of [itemAccounts, itemShares]) {
    item.addEventListener('click', () => setOpen(false));
  }

  itemPassword.addEventListener('click', () => {
    setOpen(false);
    openPasswordModal();
  });

  itemLogout.addEventListener('click', async () => {
    setOpen(false);
    try { await authApi.logout(); } catch { /* 本地状态仍需清理 */ }
    store.reset();
    navigate('#/login');
  });

  function openPasswordModal() {
    const oldInput = el('input', {
      class: 'fh-input', type: 'password', name: 'old_password',
      autocomplete: 'current-password', placeholder: '请输入当前密码',
    });
    const newInput = el('input', {
      class: 'fh-input', type: 'password', name: 'new_password',
      autocomplete: 'new-password', placeholder: '至少 8 位',
    });
    const err = el('div', { class: 'fh-error', text: '' });
    const body = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '当前密码' }), oldInput]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '新密码' }), newInput]),
      err,
    ]);
    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const foot = el('div', { style: { display: 'contents' } }, [cancel, ok]);
    const modal = openModal({ title: '修改密码', body, foot, width: 360 });
    cancel.addEventListener('click', () => modal.close('cancel'));

    const submit = async () => {
      if (ok.disabled) return;
      ok.disabled = true;
      err.textContent = '';
      try {
        await authApi.changePassword(oldInput.value, newInput.value);
        modal.close('ok');
        toastOk('密码已更新');
      } catch (e) {
        err.textContent = (e && e.message) || '修改失败';
        ok.disabled = false;
      }
    };
    ok.addEventListener('click', submit);
    body.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  }

  function setTitle(text) {
    title.textContent = String(text || '');
    document.title = text ? `${text} · 家庭健康档案系统` : '家庭健康档案系统';
  }

  function setUser(u) {
    const display = u ? (u.display_name || u.username || '') : '';
    const role = u ? (ROLE_LABEL[u.role] || u.role || '') : '';
    name.textContent = display ? (role ? `${display} · ${role}` : display) : '';
    trigger.title = display ? `${display} · 账号菜单` : '账号菜单';
    // 写/管理入口按后端 perms 能力位门控（store.hasCap），只读账号不渲染，避免点进去 403
    const canAccounts = store.hasCap('manage_users') || store.hasCap('manage_grants');
    if (canAccounts) itemAccounts.removeAttribute('hidden');
    else itemAccounts.setAttribute('hidden', '');
    if (store.hasCap('manage_shares')) itemShares.removeAttribute('hidden');
    else itemShares.setAttribute('hidden', '');
  }

  function setSearchValue(v) {
    searchInput.value = String(v || '');
  }

  setUser(opts.user || null);
  if (opts.title) setTitle(opts.title);

  return { el: root, setTitle, setUser, setSearchValue, searchInput };
}

export default { createTopbar, ROLE_LABEL };
