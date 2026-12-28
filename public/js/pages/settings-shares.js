/**
 * 分享管理（#/settings/shares）—— M3-4 新增路由，无像素基线 → 自由版式（风格与 P17 一致）。
 *
 * 口径（m3-3-4 设计决议 §10）：
 *   - 列表（GET /api/shares）+ 创建（POST /api/shares）+ 撤销（DELETE /api/shares/:id）。
 *   - 创建表单：资源类型（record/file/policy）+ 资源选择器 + 有效期天数 + 密码 + 允许下载 + 最大访问次数 + 备注。
 *   - **明文 token 仅创建时返回一次** → 创建成功后弹窗显示完整链接 + 复制按钮，关闭后不可再查看。
 *   - 列表显示：资源 / 创建时间 / 过期时间 / 访问次数 / 状态（有效/过期/已撤销/已达上限）/ 操作（撤销）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  shares as sharesApi, records as recordsApi, files as filesApi, policies as policiesApi,
} from '../api.js';
import { createTable } from '../components/table.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toastOk, toastError, toastWarn } from '../components/toast.js';
import { dateTime, date, bytes } from '../format.js';

const DASH = '—';
const RES_TYPES = [
  { value: 'record', label: '病历（record）' },
  { value: 'file', label: '附件（file）' },
  { value: 'policy', label: '保单（policy）' },
];
const RES_LABEL = { record: '病历', file: '附件', policy: '保单' };

/** 复制到剪贴板（Clipboard API → execCommand 兜底） */
async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 降级到 execCommand */ }
  try {
    const ta = el('textarea', { style: { position: 'fixed', left: '-9999px', top: '0' } });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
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
    const link = `${location.origin}/#/share/${created.token}`;
    const linkIn = el('input', { class: 'fh-input ss-linkin', type: 'text', value: link, readonly: true });
    linkIn.addEventListener('focus', () => { try { linkIn.select(); } catch { /* 忽略 */ } });
    const copyBtn = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '复制链接' });
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(link);
      if (ok) toastOk('链接已复制到剪贴板');
      else toastWarn('复制失败，请手动选择链接文本复制');
    });
    const closeBtn = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '我已保存，关闭' });
    const body = el('div', { class: 'ss-form' }, [
      el('div', { class: 'ss-warn', text: '明文链接仅本次显示，关闭后不可再次查看（服务端只保存 token 的 SHA-256）。请立即复制保存。' }),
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
      toastOk('分享已撤销');
      await loadAll();
      paint();
    } catch (e) {
      console.warn('[shares] 撤销失败：', e && e.message);
      toastError((e && e.message) || '撤销失败');
    }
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

    const newBtn = el('button', { class: 'ss-new', type: 'button', text: '+ 创建分享' });
    newBtn.addEventListener('click', openCreateModal);
    root.appendChild(el('div', { class: 'ss-toolbar' }, [newBtn]));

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
            const b = el('button', { class: 'ss-act ss-act--danger', type: 'button', text: '撤销' });
            if (s.revoked_at) b.disabled = true;
            b.addEventListener('click', () => { revoke(s); });
            wrap.appendChild(b);
            const copyHint = el('button', { class: 'ss-act', type: 'button', text: '复制链接' });
            copyHint.disabled = true;
            copyHint.title = '明文 token 仅创建时返回一次，无法再次获取';
            wrap.appendChild(copyHint);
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
