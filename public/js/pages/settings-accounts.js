/**
 * 账号与权限（#/settings/accounts）—— M3-4 新增路由，无像素基线 → 自由版式（风格与 P17 一致）。
 *
 * 口径（m3-3-4 设计决议 §10）：
 *   - 仅 owner / admin 可见（store.isFullAccess()）；非授权 → 渲染「无权访问」错误态 + ready=1。
 *   - 账号列表（GET /api/users）+ 新建 / 编辑 / 禁用 / 删除（POST/PUT/DELETE /api/users）
 *     + 重置密码（POST /api/users/:id/reset-password）
 *     + 成员级授权（GET/PUT /api/users/:id/grants，{grants:[{member_id, scope:'read'|'write'}]}）。
 *   - 说明：`GET /api/users` 在后端为 owner-only（manage_users）；admin 打开本页时列表区给出可见提示。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  users as usersApi, members as membersApi,
} from '../api.js';
import store from '../store.js';
import { createTable } from '../components/table.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toastOk, toastError } from '../components/toast.js';
import { dateTime } from '../format.js';

const DASH = '—';
const ROLES = [
  { value: 'owner', label: '管理员（owner）' },
  { value: 'admin', label: '管理员（admin）' },
  { value: 'member', label: '成员（member）' },
  { value: 'viewer', label: '只读（viewer）' },
];
const ROLE_LABEL = { owner: '管理员 owner', admin: '管理员 admin', member: '成员', viewer: '只读' };
const STATUS_LABEL = { active: '启用', disabled: '已禁用' };
const SCOPES = [
  { value: '', label: '无权限' },
  { value: 'read', label: '只读' },
  { value: 'write', label: '读写' },
];

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('settings-accounts'));
  if (typeof ctx.setTitle === 'function') ctx.setTitle('账号与权限');

  const root = el('div', { class: 'sa' });

  if (!store.isFullAccess()) {
    return el('div', { class: 'sa' }, [
      el('div', { class: 'sa-head' }, [
        el('div', { class: 'sa-title', text: '账号与权限' }),
      ]),
      el('div', { class: 'sa-denied' }, [
        el('div', { class: 'sa-denied__t', text: '无权访问' }),
        el('div', { class: 'sa-denied__d', text: '账号与权限仅 owner / admin 可访问，请使用管理员账号登录。' }),
      ]),
    ]);
  }

  const state = { users: [], members: [], listError: '' };

  async function loadAll() {
    const [u, m] = await Promise.all([
      usersApi.list().then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e })),
      membersApi.list().catch(() => []),
    ]);
    if (u.ok) { state.users = Array.isArray(u.r) ? u.r : []; state.listError = ''; }
    else {
      state.users = [];
      state.listError = (u.e && u.e.message) || '无法读取账号列表';
      console.warn('[accounts] users 加载失败：', state.listError);
    }
    state.members = Array.isArray(m) ? m : [];
  }

  /* ---------------- 新建 / 编辑 ---------------- */

  function openUserModal(user) {
    const isNew = !user;
    const nameIn = el('input', {
      class: 'fh-input', type: 'text', name: 'username',
      value: user ? user.username : '', placeholder: '登录用户名',
      autocomplete: 'off',
    });
    if (!isNew) nameIn.readOnly = true;
    const dispIn = el('input', {
      class: 'fh-input', type: 'text', name: 'display_name',
      value: user ? (user.display_name || '') : '', placeholder: '显示名',
    });
    const roleSel = el('select', { class: 'fh-select', name: 'role' },
      ROLES.map((r) => el('option', { value: r.value, text: r.label })));
    roleSel.value = user ? user.role : 'member';
    const statusSel = el('select', { class: 'fh-select', name: 'status' }, [
      el('option', { value: 'active', text: '启用' }),
      el('option', { value: 'disabled', text: '已禁用' }),
    ]);
    statusSel.value = user ? user.status : 'active';
    const pwIn = el('input', {
      class: 'fh-input', type: 'password', name: 'password',
      placeholder: '至少 8 位（新建必填）', autocomplete: 'new-password',
    });
    const err = el('div', { class: 'fh-error', text: '' });

    const rows = [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '用户名' }), nameIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '显示名' }), dispIn]),
      el('div', { class: 'sa-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '角色' }), roleSel]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '状态' }), statusSel]),
      ]),
    ];
    if (isNew) rows.push(el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '初始密码' }), pwIn]));
    rows.push(err);

    const body = el('div', { class: 'sa-form' }, rows);
    const okBtn = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: isNew ? '新建账号' : `编辑账号 · ${user.username}`,
      body,
      width: 460,
      foot: el('div', { style: { display: 'contents' } }, [cancel, okBtn]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      err.textContent = '';
      const username = String(nameIn.value || '').trim();
      if (isNew && !username) { err.textContent = '请填写用户名'; nameIn.focus(); return; }
      if (isNew && String(pwIn.value || '').length < 8) { err.textContent = '初始密码至少 8 位'; pwIn.focus(); return; }
      busy = true;
      okBtn.disabled = true;
      try {
        if (isNew) {
          await usersApi.create({
            username,
            password: String(pwIn.value || ''),
            display_name: String(dispIn.value || '').trim() || username,
            role: roleSel.value,
          });
        } else {
          await usersApi.update(user.id, {
            display_name: String(dispIn.value || '').trim(),
            role: roleSel.value,
            status: statusSel.value,
          });
        }
        modal.close('ok');
        toastOk(isNew ? '账号已创建' : '账号已更新');
        await loadAll();
        paint();
      } catch (e) {
        err.textContent = (e && e.message) || '保存失败';
        okBtn.disabled = false;
        busy = false;
      }
    };
    okBtn.addEventListener('click', submit);
  }

  /* ---------------- 重置密码 ---------------- */

  function openResetModal(user) {
    const pwIn = el('input', {
      class: 'fh-input', type: 'password', name: 'password',
      placeholder: '新密码（至少 8 位）', autocomplete: 'new-password',
    });
    const err = el('div', { class: 'fh-error', text: '' });
    const body = el('div', { class: 'sa-form' }, [
      el('div', { class: 'sa-form__hint', text: `为账号「${user.username}」设置新密码；重置后该账号的所有登录会话会立即失效。` }),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '新密码' }), pwIn]),
      err,
    ]);
    const okBtn = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '重置密码' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: '重置密码',
      body,
      width: 420,
      foot: el('div', { style: { display: 'contents' } }, [cancel, okBtn]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));
    let busy = false;
    const submit = async () => {
      if (busy) return;
      const pw = String(pwIn.value || '');
      if (pw.length < 8) { err.textContent = '新密码至少 8 位'; pwIn.focus(); return; }
      busy = true;
      okBtn.disabled = true;
      err.textContent = '';
      try {
        const r = await usersApi.resetPassword(user.id, pw);
        modal.close('ok');
        toastOk(`密码已重置${r && r.sessions_destroyed ? `（清除 ${r.sessions_destroyed} 个会话）` : ''}`);
        await loadAll();
        paint();
      } catch (e) {
        err.textContent = (e && e.message) || '重置失败';
        okBtn.disabled = false;
        busy = false;
      }
    };
    okBtn.addEventListener('click', submit);
  }

  /* ---------------- 成员级授权 ---------------- */

  async function openGrantsModal(user) {
    let grants = [];
    try {
      const r = await usersApi.grants(user.id);
      grants = (r && Array.isArray(r.member_grants)) ? r.member_grants : [];
    } catch (e) {
      console.warn('[accounts] grants 加载失败：', e && e.message);
      toastError((e && e.message) || '授权加载失败');
      return;
    }
    const cur = new Map(grants.map((g) => [Number(g.member_id), String(g.scope || 'read')]));

    const selects = new Map();
    const body = el('div', { class: 'sa-form' });
    body.appendChild(el('div', {
      class: 'sa-form__hint',
      text: `为「${user.display_name || user.username}」设置可见成员范围；owner / admin 账号默认可见全部成员，此处仅约束 member / viewer。`,
    }));
    for (const m of state.members) {
      const sel = el('select', { class: 'fh-select', name: `grant_${m.id}` },
        SCOPES.map((s) => el('option', { value: s.value, text: s.label })));
      sel.value = cur.get(Number(m.id)) || '';
      selects.set(Number(m.id), sel);
      body.appendChild(el('div', { class: 'sa-grant' }, [
        el('span', { class: 'sa-grant__n', text: m.name || `成员 #${m.id}` }),
        sel,
      ]));
    }
    if (!state.members.length) body.appendChild(el('div', { class: 'sa-form__hint', text: '暂无可授权的成员' }));

    const okBtn = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存授权' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: '成员级授权',
      body,
      width: 460,
      foot: el('div', { style: { display: 'contents' } }, [cancel, okBtn]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));
    let busy = false;
    const submit = async () => {
      if (busy) return;
      busy = true;
      okBtn.disabled = true;
      try {
        const payload = [];
        for (const [memberId, sel] of selects) {
          const v = String(sel.value || '');
          if (v === 'read' || v === 'write') payload.push({ member_id: memberId, scope: v });
        }
        await usersApi.setGrants(user.id, payload);
        modal.close('ok');
        toastOk(`已保存 ${payload.length} 条成员授权`);
        await loadAll();
        paint();
      } catch (e) {
        toastError((e && e.message) || '保存授权失败');
        okBtn.disabled = false;
        busy = false;
      }
    };
    okBtn.addEventListener('click', submit);
  }

  /* ---------------- 删除 / 禁用 ---------------- */

  async function toggleStatus(user) {
    const next = user.status === 'active' ? 'disabled' : 'active';
    try {
      await usersApi.update(user.id, { status: next });
      toastOk(next === 'active' ? '账号已启用' : '账号已禁用（登录会话已失效）');
      await loadAll();
      paint();
    } catch (e) {
      console.warn('[accounts] 状态切换失败：', e && e.message);
      toastError((e && e.message) || '操作失败');
    }
  }

  async function removeUser(user) {
    const yes = await confirmModal({
      title: '删除账号',
      message: `确认删除账号「${user.username}」？该账号的会话与授权会一并删除，操作不可恢复。`,
      okText: '删除',
      danger: true,
    });
    if (!yes) return;
    try {
      await usersApi.remove(user.id);
      toastOk('账号已删除');
      await loadAll();
      paint();
    } catch (e) {
      console.warn('[accounts] 删除失败：', e && e.message);
      toastError((e && e.message) || '删除失败');
    }
  }

  /* ---------------- 绘制 ---------------- */

  function actionCell(user) {
    const wrap = el('div', { class: 'sa-acts' });
    const mk = (text, cls, fn) => {
      const b = el('button', { class: `sa-act ${cls}`, type: 'button', text });
      b.addEventListener('click', fn);
      return b;
    };
    wrap.appendChild(mk('编辑', '', () => openUserModal(user)));
    wrap.appendChild(mk('重置密码', '', () => openResetModal(user)));
    wrap.appendChild(mk('授权', '', () => { openGrantsModal(user); }));
    if (user.role !== 'owner') {
      wrap.appendChild(mk(user.status === 'active' ? '禁用' : '启用', '', () => { toggleStatus(user); }));
      wrap.appendChild(mk('删除', 'sa-act--danger', () => { removeUser(user); }));
    }
    return wrap;
  }

  function paint() {
    root.textContent = '';
    const me = (store.getUser() || {});

    root.appendChild(el('div', { class: 'sa-head' }, [
      el('div', { class: 'sa-title', text: '账号与权限' }),
      el('div', { class: 'sa-sub', text: `共 ${state.users.length} 个账号 · 当前登录：${me.display_name || me.username || DASH}` }),
      el('div', { class: 'sa-head__sp' }),
      el('a', { class: 'sa-link', href: '#/settings', text: '‹ 返回设置' }),
    ]));

    if (state.listError && !state.users.length) {
      root.appendChild(el('div', { class: 'sa-denied' }, [
        el('div', { class: 'sa-denied__t', text: '无法读取账号列表' }),
        el('div', { class: 'sa-denied__d', text: state.listError }),
      ]));
      return;
    }

    const newBtn = el('button', { class: 'sa-new', type: 'button', text: '+ 新建账号' });
    newBtn.addEventListener('click', () => openUserModal(null));
    root.appendChild(el('div', { class: 'sa-toolbar' }, [newBtn]));

    const table = createTable({
      className: 'sa-table',
      columns: [
        { key: 'username', title: '用户名', render: (u) => el('span', { class: 'sa-u', text: u.username }) },
        { key: 'display_name', title: '显示名', render: (u) => el('span', { text: u.display_name || DASH }) },
        { key: 'role', title: '角色', render: (u) => el('span', { class: `sa-role sa-role--${u.role}`, text: ROLE_LABEL[u.role] || u.role }) },
        { key: 'status', title: '状态', render: (u) => el('span', { class: `sa-status sa-status--${u.status}`, text: STATUS_LABEL[u.status] || u.status }) },
        { key: 'last_login_at', title: '最近登录', render: (u) => el('span', { class: 'sa-num', text: u.last_login_at ? dateTime(u.last_login_at) : '从未登录' }) },
        { key: 'ops', title: '操作', render: (u) => actionCell(u) },
      ],
      rows: state.users,
      empty: state.listError || '暂无账号',
    });
    root.appendChild(el('div', { class: 'sa-card' }, [table]));
  }

  await loadAll();
  paint();
  return root;
}

export default { render };
