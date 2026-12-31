/**
 * 分享管理（#/settings/shares）—— M3-4 新增路由，无像素基线 → 自由版式（风格与 P17 一致）。
 *
 * 口径（m3-3-4 设计决议 §10）：
 *   - 列表（GET /api/shares）+ 创建（POST /api/shares）+ 撤销（DELETE /api/shares/:id）。
 *   - 创建表单：资源类型（record/file/policy）+ 资源选择器 + 有效期天数 + 密码 + 允许下载 + 最大访问次数 + 备注。
 *   - **明文 token 仅创建时返回一次** → 创建成功后弹窗显示完整链接 + 复制按钮，关闭后服务端不再下发。
 *     列表行的「复制链接」取**本机缓存**（localStorage，按 share id 存创建时返回过的明文 token）：
 *     命中 → 复制该行自己的链接；未命中（其它设备/浏览器创建的、或缓存被清）→ 明确提示不可再次获取，不静默。
 *   - 列表显示：资源 / 创建时间 / 过期时间 / 访问次数 / 状态（有效/过期/已撤销/已达上限）/ 操作（撤销 / 复制链接）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  shares as sharesApi, records as recordsApi, files as filesApi, policies as policiesApi,
} from '../api.js';
import { createTable } from '../components/table.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toastOk, toastError } from '../components/toast.js';
import { copyText } from '../clipboard.js';
import store from '../store.js';
import { dateTime, date, bytes } from '../format.js';

const DASH = '—';
const RES_TYPES = [
  { value: 'record', label: '病历（record）' },
  { value: 'file', label: '附件（file）' },
  { value: 'policy', label: '保单（policy）' },
];
const RES_LABEL = { record: '病历', file: '附件', policy: '保单' };

/* ---------------- 分享链接：拼接 + 本机 token 缓存 ---------------- */

/** 公开分享页地址（与创建成功弹窗、列表行复制共用同一份拼接逻辑） */
export function shareUrlOf(token) {
  return `${location.origin}/#/share/${encodeURIComponent(String(token || ''))}`;
}

/** 本机 token 缓存键（明文 token 只在本设备保存过；服务端只存 sha256，永不回吐） */
const TOKEN_STORE_KEY = 'fh.shareTokens';
const TOKEN_STORE_MAX = 200;

/** 存储介质：localStorage → 换标签页/重开浏览器后仍可复制本设备创建过的分享。
 *  若安全口径要求「随标签页销毁」，把这里换成 sessionStorage 即可（其余逻辑不变）。 */
const tokenStoreBackend = (() => {
  try {
    const probe = '__fh_probe__';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch {
    return null;                       // 隐私模式 / 存储被禁：退化为「本次渲染内可复制」
  }
})();
const memFallback = new Map();         // 存储不可用时的内存兜底

function readTokenStore() {
  try {
    const raw = tokenStoreBackend ? tokenStoreBackend.getItem(TOKEN_STORE_KEY) : (memFallback.get(TOKEN_STORE_KEY) || '');
    const o = raw ? JSON.parse(raw) : null;
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
  } catch {
    return {};
  }
}

function writeTokenStore(map) {
  try {
    // 上限保护：超量时按插入序丢弃最旧条目
    const keys = Object.keys(map);
    const trimmed = keys.length > TOKEN_STORE_MAX
      ? Object.fromEntries(keys.slice(keys.length - TOKEN_STORE_MAX).map((k) => [k, map[k]]))
      : map;
    const raw = JSON.stringify(trimmed);
    if (tokenStoreBackend) tokenStoreBackend.setItem(TOKEN_STORE_KEY, raw);
    else memFallback.set(TOKEN_STORE_KEY, raw);
  } catch { /* 配额不足等：忽略，行内复制退化为不可用并给出说明 */ }
}

/** 创建成功后记住该行自己的明文 token（服务端之后不再下发） */
function rememberShareToken(id, token) {
  const k = String(id ?? '');
  const t = String(token || '');
  if (!k || !t) return;
  const map = readTokenStore();
  delete map[k];                 // 先删后写，保证「最近创建」排在最后（淘汰时保留最新）
  map[k] = t;
  writeTokenStore(map);
}

/** 该行是否在本机保存过明文 token（保存过 → 「复制链接」直接可用） */
function shareTokenOf(id) {
  return String(readTokenStore()[String(id ?? '')] || '');
}

/** 撤销后链接已失效，本机缓存也没有再留着的意义 */
function forgetShareToken(id) {
  const k = String(id ?? '');
  const map = readTokenStore();
  if (!(k in map)) return;
  delete map[k];
  writeTokenStore(map);
}

/** 列表里已不存在的分享（被删 / 超出 500 条上限）→ 清掉本机缓存，避免无限增长 */
function pruneShareTokens(rows) {
  const alive = new Set((Array.isArray(rows) ? rows : []).map((s) => String(s.id)));
  const map = readTokenStore();
  let changed = false;
  for (const k of Object.keys(map)) {
    if (!alive.has(k)) { delete map[k]; changed = true; }
  }
  if (changed) writeTokenStore(map);
}

function statusOf(s) {
  if (s.revoked_at) return { key: 'revoked', label: '已撤销' };
  const exp = String(s.expires_at || '');
  if (exp && exp <= nowLocal()) return { key: 'expired', label: '已过期' };
  if (Number(s.max_views) > 0 && Number(s.view_count) >= Number(s.max_views)) return { key: 'limit', label: '已达上限' };
  return { key: 'active', label: '有效' };
}

function nowLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
    + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('settings-shares'));
  if (typeof ctx.setTitle === 'function') ctx.setTitle('分享管理');

  const root = el('div', { class: 'ss' });
  // viewer：后端 manage_shares 对 viewer 为 false（创建 / 撤销一律 403）→ 前端隐藏写操作入口，避免点了报错
  const canManageShares = String((ctx && ctx.role) || store.getRole() || '') !== 'viewer';
  const state = {
    shares: [],
    records: [],
    files: [],
    policies: [],
    listError: '',
  };

  async function loadAll() {
    const [sh, rec, fil, pol] = await Promise.all([
      sharesApi.list().then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e })),
      recordsApi.list({ limit: 1000 }).catch(() => []),
      filesApi.list({ limit: 1000 }).catch(() => []),
      policiesApi.list().catch(() => []),
    ]);
    if (sh.ok) { state.shares = Array.isArray(sh.r) ? sh.r : []; state.listError = ''; }
    else {
      state.shares = [];
      state.listError = (sh.e && sh.e.message) || '无法读取分享列表';
      console.warn('[shares] 列表加载失败：', state.listError);
    }
    if (sh.ok) pruneShareTokens(state.shares);   // 本机缓存对齐当前列表（清掉已不存在条目）
    state.records = Array.isArray(rec) ? rec : [];
    state.files = Array.isArray(fil) ? fil : [];
    state.policies = Array.isArray(pol) ? pol : [];
  }

  function resourceName(type, id) {
    const n = Number(id);
    if (type === 'record') {
      const r = state.records.find((x) => Number(x.id) === n);
      return r ? `${r.title || '未命名病历'}（${r.member_name || DASH} · ${date(r.visit_date) || DASH}）` : `病历 #${id}`;
    }
    if (type === 'file') {
      const f = state.files.find((x) => Number(x.id) === n);
      return f ? `${f.original_name || '未命名附件'}（${f.member_name || DASH} · ${bytes(f.size)}）` : `附件 #${id}`;
    }
    if (type === 'policy') {
      const p = state.policies.find((x) => Number(x.id) === n);
      return p ? `${p.product_name || '未命名保单'}（${p.member_name || DASH} · 到期 ${date(p.expiry_date) || DASH}）` : `保单 #${id}`;
    }
    return `${type} #${id}`;
  }

  /* ---------------- 一次性链接弹窗 ---------------- */

  function showLinkModal(created) {
    const link = shareUrlOf(created.token);
    const linkIn = el('input', { class: 'fh-input ss-linkin', type: 'text', value: link, readonly: true });
    linkIn.addEventListener('focus', () => { try { linkIn.select(); } catch { /* 忽略 */ } });
    const copyBtn = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '复制链接' });
    copyBtn.addEventListener('click', () => { copyText(link, { inputClass: 'ss-linkin', rowClass: 'ss-linkrow' }); });
    const closeBtn = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '我已保存，关闭' });
    const body = el('div', { class: 'ss-form' }, [
      el('div', { class: 'ss-warn', text: '明文链接仅本次显示，关闭后服务端不再下发（只保存 token 的 SHA-256）。请立即复制保存。' }),
      el('div', { class: 'ss-linkrow' }, [linkIn, copyBtn]),
      el('div', { class: 'ss-meta' }, [
        el('span', { text: `资源：${resourceName(created.resource_type, created.resource_id)}` }),
        el('span', { text: `过期时间：${created.expires_at || DASH}` }),
        el('span', { text: `允许下载：${created.allow_download ? '是' : '否'}` }),
        el('span', { text: `最大访问次数：${Number(created.max_views) > 0 ? created.max_views : '不限'}` }),
        el('span', { text: `访问密码：${created.has_password ? '已设置' : '无'}` }),
      ]),
    ]);
    const modal = openModal({
      title: '分享链接已创建',
      body,
      width: 560,
      foot: el('div', { style: { display: 'contents' } }, [closeBtn]),
    });
    closeBtn.addEventListener('click', () => modal.close('close'));
    try { linkIn.focus(); linkIn.select(); } catch { /* 忽略 */ }
    return modal;
  }

  /* ---------------- 创建分享 ---------------- */

  function resourceOptions(type) {
    if (type === 'record') return state.records.map((r) => ({ value: String(r.id), label: resourceName('record', r.id) }));
    if (type === 'file') return state.files.map((f) => ({ value: String(f.id), label: resourceName('file', f.id) }));
    return state.policies.map((p) => ({ value: String(p.id), label: resourceName('policy', p.id) }));
  }

  function openCreateModal() {
    const typeSel = el('select', { class: 'fh-select', name: 'resource_type' },
      RES_TYPES.map((t) => el('option', { value: t.value, text: t.label })));
    const resSel = el('select', { class: 'fh-select', name: 'resource_id' });
    const fillResources = () => {
      resSel.textContent = '';
      for (const o of resourceOptions(typeSel.value)) {
        resSel.appendChild(el('option', { value: o.value, text: o.label }));
      }
      if (!resourceOptions(typeSel.value).length) {
        resSel.appendChild(el('option', { value: '', text: '该类型暂无可分享资源' }));
      }
    };
    fillResources();
    typeSel.addEventListener('change', fillResources);

    const daysIn = el('input', { class: 'fh-input', type: 'number', name: 'expires_in_days', value: '7', min: '1', max: '3650', step: '1' });
    const pwIn = el('input', { class: 'fh-input', type: 'text', name: 'password', placeholder: '留空表示不需要密码', autocomplete: 'off' });
    const downloadCb = el('input', { type: 'checkbox', name: 'allow_download', class: 'ss-cb' });
    downloadCb.checked = true;
    const maxViewsIn = el('input', { class: 'fh-input', type: 'number', name: 'max_views', value: '0', min: '0', step: '1', placeholder: '0 = 不限' });
    const noteIn = el('input', { class: 'fh-input', type: 'text', name: 'note', placeholder: '备注（选填，最多 200 字）' });
    const err = el('div', { class: 'fh-error', text: '' });

    const body = el('div', { class: 'ss-form' }, [
      el('div', { class: 'ss-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '资源类型' }), typeSel]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '有效期（天，1–3650）' }), daysIn]),
      ]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '分享资源' }), resSel]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '访问密码（选填）' }), pwIn]),
      el('div', { class: 'ss-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '最大访问次数（0 = 不限）' }), maxViewsIn]),
        el('label', { class: 'ss-check' }, [downloadCb, el('span', { text: '允许下载原件' })]),
      ]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '备注（选填）' }), noteIn]),
      err,
    ]);

    const okBtn = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '创建分享链接' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: '创建分享',
      body,
      width: 560,
      foot: el('div', { style: { display: 'contents' } }, [cancel, okBtn]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      err.textContent = '';
      const rid = String(resSel.value || '');
      if (!rid) { err.textContent = '请选择要分享的资源'; return; }
      const days = Number(daysIn.value);
      if (!Number.isInteger(days) || days < 1 || days > 3650) { err.textContent = '有效期需为 1–3650 的整数天'; daysIn.focus(); return; }
      const maxViews = Number(maxViewsIn.value || 0);
      if (!Number.isInteger(maxViews) || maxViews < 0) { err.textContent = '最大访问次数需为 ≥0 的整数'; maxViewsIn.focus(); return; }

      busy = true;
      okBtn.disabled = true;
      try {
        const payload = {
          resource_type: typeSel.value,
          resource_id: Number(rid),
          expires_in_days: days,
          allow_download: downloadCb.checked,
          max_views: maxViews,
          note: String(noteIn.value || '').trim(),
        };
        const pw = String(pwIn.value || '');
        if (pw) payload.password = pw;
        const created = await sharesApi.create(payload);
        rememberShareToken(created && created.id, created && created.token);   // 服务端只下发这一次，行内复制靠本机缓存
        modal.close('ok');
        await loadAll();
        paint();
        showLinkModal(created || {});
      } catch (e) {
        err.textContent = (e && e.message) || '创建失败';
        okBtn.disabled = false;
        busy = false;
      }
    };
    okBtn.addEventListener('click', submit);
  }

  /* ---------------- 撤销 ---------------- */

  async function revoke(share) {
    const yes = await confirmModal({
      title: '撤销分享',
      message: `确认撤销该分享？撤销后公开链接立即失效（${resourceName(share.resource_type, share.resource_id)}）。`,
      okText: '撤销',
      danger: true,
    });
    if (!yes) return;
    try {
      await sharesApi.revoke(share.id);
      forgetShareToken(share.id);          // 链接已失效，顺手清掉本机 token 缓存
      toastOk('分享已撤销');
      await loadAll();
      paint();
    } catch (e) {
      console.warn('[shares] 撤销失败：', e && e.message);
      toastError((e && e.message) || '撤销失败');
    }
  }

  /** 本机没有该行明文 token（在其它设备/浏览器创建，或缓存已清）→ 明确说明，不做静默禁用 */
  function openNoTokenModal(share) {
    const body = el('div', { class: 'ss-form' }, [
      el('div', { class: 'ss-warn', text: '服务端只保存 token 的 SHA-256，明文链接仅在创建成功那一刻返回一次。该行链接不是在本机创建的（或本机缓存已清除），因此无法再次复制。' }),
      el('div', { class: 'ss-meta' }, [
        el('span', { text: `资源：${resourceName(share.resource_type, share.resource_id)}` }),
        el('span', { text: `创建时间：${dateTime(share.created_at) || DASH}` }),
        el('span', { text: `过期时间：${dateTime(share.expires_at) || DASH}` }),
      ]),
      el('div', { style: { fontSize: '12px', color: 'var(--text-muted)', lineHeight: '1.6' }, text: '要拿到可分享的链接，请撤销该分享后重新创建（新链接会在创建成功的弹窗中显示，并由本机记住一次）。' }),
    ]);
    const okBtn = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '知道了' });
    const btns = [okBtn];
    if (!share.revoked_at) {
      const revokeBtn = el('button', { class: 'fh-btn fh-btn--danger', type: 'button', text: '撤销该分享' });
      revokeBtn.addEventListener('click', () => { modal.close('revoke'); revoke(share); });
      btns.unshift(revokeBtn);
    }
    const modal = openModal({
      title: '该行链接无法再次获取',
      body,
      width: 520,
      foot: el('div', { style: { display: 'contents' } }, btns),
    });
    okBtn.addEventListener('click', () => modal.close('close'));
    return modal;
  }

  /* ---------------- 绘制 ---------------- */

  function paint() {
    root.textContent = '';

    root.appendChild(el('div', { class: 'ss-head' }, [
      el('div', { class: 'ss-title', text: '分享管理' }),
      el('div', { class: 'ss-sub', text: `共 ${state.shares.length} 条分享 · 明文链接仅在创建时显示一次` }),
      el('div', { class: 'ss-head__sp' }),
      el('a', { class: 'ss-link', href: '#/settings', text: '‹ 返回设置' }),
    ]));

    if (canManageShares) {
      const newBtn = el('button', { class: 'ss-new', type: 'button', text: '+ 创建分享' });
      newBtn.addEventListener('click', openCreateModal);
      root.appendChild(el('div', { class: 'ss-toolbar' }, [newBtn]));
    }

    const table = createTable({
      className: 'ss-table',
      columns: [
        {
          key: 'resource',
          title: '资源',
          render: (s) => el('div', { class: 'ss-res' }, [
            el('span', { class: `ss-tag ss-tag--${s.resource_type}`, text: RES_LABEL[s.resource_type] || s.resource_type }),
            el('span', { class: 'ss-resn', text: resourceName(s.resource_type, s.resource_id) }),
          ]),
        },
        { key: 'created_at', title: '创建时间', render: (s) => el('span', { class: 'ss-num', text: dateTime(s.created_at) || DASH }) },
        { key: 'expires_at', title: '过期时间', render: (s) => el('span', { class: 'ss-num', text: dateTime(s.expires_at) || DASH }) },
        {
          key: 'view_count',
          title: '访问次数',
          render: (s) => el('span', { class: 'ss-num', text: `${Number(s.view_count) || 0}${Number(s.max_views) > 0 ? ` / ${s.max_views}` : ''}` }),
        },
        {
          key: 'status',
          title: '状态',
          render: (s) => {
            const st = statusOf(s);
            return el('span', { class: `ss-status ss-status--${st.key}`, text: st.label });
          },
        },
        {
          key: 'note',
          title: '备注',
          render: (s) => el('span', { class: 'ss-note', text: s.note || DASH, title: s.note || '' }),
        },
        {
          key: 'ops',
          title: '操作',
          render: (s) => {
            const wrap = el('div', { class: 'ss-acts' });
            if (!canManageShares) {
              // viewer 后端 manage_shares 已拒绝：无撤销 / 无复制入口，只保留状态展示
              wrap.appendChild(el('span', { class: 'ss-note', text: '只读' }));
              return wrap;
            }
            const b = el('button', { class: 'ss-act ss-act--danger', type: 'button', text: '撤销' });
            if (s.revoked_at) b.disabled = true;
            b.addEventListener('click', () => { revoke(s); });
            wrap.appendChild(b);

            // 每个行按钮复制该行自己的链接：token 从本机缓存按行 id 取，不共、不空、不错位
            const token = shareTokenOf(s.id);
            const copyBtn = el('button', { class: 'ss-act', type: 'button', text: '复制链接' });
            if (token) {
              const url = shareUrlOf(token);          // 该行自己的完整链接
              copyBtn.title = url;                    // 悬停可见，便于核对复制内容
              copyBtn.addEventListener('click', () => {
                copyText(url, { inputClass: 'ss-linkin', rowClass: 'ss-linkrow' });
              });
            } else {
              copyBtn.title = '明文 token 仅创建时返回一次，本机没有该行链接的缓存';
              copyBtn.addEventListener('click', () => { openNoTokenModal(s); });   // 不静默：明确说明 + 提供撤销重建路径
            }
            wrap.appendChild(copyBtn);
            return wrap;
          },
        },
      ],
      rows: state.shares,
      empty: state.listError || '暂无分享记录',
    });
    root.appendChild(el('div', { class: 'ss-card' }, [table]));
  }

  await loadAll();
  paint();
  return root;
}

export default { render };
