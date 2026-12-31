/**
 * P18g-1 移动端保险文件（#/policies，无 tabbar）。
 *
 * 几何（CSS 内 top = 基线 y − 44）：
 *   提醒条 [14,88,362,32] r10 danger-bg；3 张保单卡 [14,130/250/370,362,110] r12 白底（全 BIG）
 *   + 附件行 [28,196/316/436,334,32] r8 bg-head。
 * 数据：GET /api/policies（6 份，按 expiry ASC；首屏只渲染前 3 张，其余「查看全部」）。
 *   状态 chip 按到期天数：≤30 天 danger（N 天）/ 已过期 warn / 长期有效 brand-dark。
 *   有附件 → 文件名 + 预览/下载；无附件 → 「暂无附件原件」占位（保持 334×32 块）。
 *   录入/编辑弹窗字段与桌面齐平：成员/产品名/险种/保费/保险公司/保单号/生效/到期/保障摘要/备注(notes)/附件原件
 *   （隐藏 file input 暂存 File，保存时 api.files.upload → attachment_id；弹窗挂 body，面板 overflow:auto 可滚动）。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { policies as policiesApi, members as membersApi, files as filesApi } from '../../api.js';
import { openModal, confirmModal } from '../../components/modal.js';
import { toastOk, toastError } from '../../components/toast.js';
import { money, date } from '../../format.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteAnyMember, canWriteMember } from '../../store.js';

const DASH = '—';
const POLICY_TYPES = ['医疗险', '重疾险', '意外险', '寿险', '惠民保', '其他'];
const FIRST_N = 3;

function todayMs() {
  const d = new Date();
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

function dayMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function statusOf(p) {
  const today = todayMs();
  const eff = dayMs(p.effective_date);
  const exp = dayMs(p.expiry_date);
  if (eff !== null && eff > today) return { key: 'pending', label: '待生效', cls: 'is-warn' };
  if (exp !== null && exp < today) return { key: 'expired', label: '已过期', cls: 'is-warn' };
  if (exp !== null) {
    const days = Math.round((exp - today) / 86400000);
    if (days <= 30) return { key: 'soon', label: `${days} 天`, cls: 'is-danger', days };
    return { key: 'valid', label: '有效', cls: 'is-brand', days };
  }
  return { key: 'valid', label: '有效', cls: 'is-brand' };
}

function shieldIcon() {
  const s = el('span', { class: 'mp-shield', 'aria-hidden': 'true' });
  s.innerHTML = '<svg width="24" height="24" viewBox="0 0 26 26" fill="none">'
    + '<path d="M13 2.6l8.4 3.1v7.2c0 5-3.5 8.6-8.4 10.5-4.9-1.9-8.4-5.5-8.4-10.5V5.7L13 2.6Z" '
    + 'stroke="#0E7490" stroke-width="1.6" stroke-linejoin="round" fill="#F0FAF9"/>'
    + '<path d="M9.2 12.8l2.7 2.7 5-5" stroke="#0E7490" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return s;
}

function fileIcon() {
  const s = el('span', { class: 'mp-fico', 'aria-hidden': 'true' });
  s.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none">'
    + '<rect x="2.7" y="1.4" width="10.6" height="13.2" rx="2" fill="#E6F2F4"/>'
    + '<path d="M5 5.4h6M5 8h6M5 10.6h4" stroke="#5C7480" stroke-width="1.1" stroke-linecap="round"/></svg>';
  return s;
}

function warnIcon() {
  const s = el('span', { class: 'mp-wicon', 'aria-hidden': 'true' });
  s.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none">'
    + '<circle cx="8" cy="8" r="7" fill="#EB5757"/>'
    + '<path d="M8 4.2v4.6" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>'
    + '<circle cx="8" cy="11.4" r="0.9" fill="#fff"/></svg>';
  return s;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-policies.css');

  const root = el('div', { class: 'm-policies' });
  const q = (ctx && ctx.query) || {};
  const state = {
    policies: [],
    members: [],
    showAll: false,
    filterMemberId: Number(q.member_id) || null,
    presetPolicyId: Number(q.policy_id) || null,
  };

  function visiblePolicies() {
    return state.filterMemberId
      ? state.policies.filter((p) => Number(p.member_id) === state.filterMemberId)
      : state.policies;
  }

  async function loadAll() {
    const [list, members] = await Promise.all([
      policiesApi.list().catch((e) => { console.warn('[m-policies] policies 加载失败：', e && e.message); return []; }),
      membersApi.list().catch(() => []),
    ]);
    state.policies = (Array.isArray(list) ? list : []).slice().sort((a, b) => {
      const ea = String(a.expiry_date || '9999-12-31');
      const eb = String(b.expiry_date || '9999-12-31');
      return ea.localeCompare(eb) || Number(a.id || 0) - Number(b.id || 0);
    });
    state.members = Array.isArray(members) ? members : [];
  }

  /* ---------------- 附件：下载 / 预览 ---------------- */

  function downloadHref(fileId) {
    return filesApi.url(fileId, { download: true });
  }

  function openPreview(fileId, name) {
    const stage = el('div', { class: 'mp-pv' });
    const modal = openModal({ title: '附件预览', body: el('div', { class: 'mp-pvwrap' }, [stage]), width: 320 });
    (async () => {
      try {
        const meta = await filesApi.get(fileId);
        const f = (meta && meta.file) ? meta.file : meta;
        const nm = String((f && f.original_name) || name || '');
        const mime = String((f && f.mime_type) || '');
        if (mime.startsWith('image/')) {
          stage.appendChild(el('img', { class: 'mp-pv__img', src: filesApi.url(fileId), alt: nm || '附件预览' }));
        } else {
          const msg = el('div', { class: 'mp-pv__msg', text: '正在渲染原件…' });
          const canvas = el('canvas', { class: 'mp-pv__canvas' });
          stage.appendChild(msg);
          stage.appendChild(canvas);
          try {
            const pdf = await import('../../pdf.js');
            const doc = await pdf.openPdf(filesApi.url(fileId));
            await pdf.renderPage(canvas, doc, 1, { scale: 1 });
            canvas.style.width = '100%';
            canvas.style.height = 'auto';
            msg.remove();
            await pdf.closePdf(doc);
          } catch (e) {
            msg.textContent = `原件预览失败：${(e && e.message) || '未知错误'}`;
            console.warn('[m-policies] 原件预览失败：', e && e.message);
          }
        }
      } catch (e) {
        console.warn('[m-policies] 附件元数据加载失败：', e && e.message);
        stage.appendChild(el('div', { class: 'mp-pv__msg', text: `附件加载失败：${(e && e.message) || '未知错误'}` }));
      }
      if (modal && typeof modal.isOpen === 'function' && !modal.isOpen()) return;
    })();
  }

  /* ---------------- 保单详情弹窗 ---------------- */

  function detailItem(label, value) {
    return el('div', { class: 'mp-detail__item' }, [
      el('span', { class: 'mp-detail__k', text: label }),
      el('span', { class: 'mp-detail__v', text: value || DASH }),
    ]);
  }

  function openDetail(p) {
    const st = statusOf(p);
    const body = el('div', { class: 'mp-detail' }, [
      el('div', { class: 'mp-detail__grid' }, [
        detailItem('成员', p.member_name),
        detailItem('险种', p.type),
        detailItem('保险公司', p.insurer),
        detailItem('保单号', p.policy_no),
        detailItem('生效日期', date(p.effective_date)),
        detailItem('到期日期', date(p.expiry_date)),
        detailItem('保费', p.premium !== null && p.premium !== undefined ? `${money(p.premium)}/年` : DASH),
        detailItem('状态', st.label),
      ]),
      el('div', { class: 'mp-detail__block' }, [
        el('span', { class: 'mp-detail__k', text: '保障摘要' }),
        el('div', { class: 'mp-detail__text', text: p.coverage_summary || '暂无保障摘要' }),
      ]),
      el('div', { class: 'mp-detail__block' }, [
        el('span', { class: 'mp-detail__k', text: '备注' }),
        el('div', { class: 'mp-detail__text', text: p.notes || '—' }),
      ]),
    ]);

    // 写入口门控：PUT/DELETE /api/policies/:id = acl.requireWrite(member_id)（附件上传同属写）→
    // 不可写成员只保留查看（详情字段 / 备注 / 附件预览下载）
    const canWrite = canWriteMember(p.member_id);
    const editBtn = canWrite ? el('button', { class: 'fh-btn', type: 'button', text: '编辑' }) : null;
    const delBtn = canWrite ? el('button', { class: 'fh-btn fh-btn--ghost mp-del', type: 'button', text: '删除' }) : null;
    const close = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '关闭' });
    const modal = openModal({
      title: p.product_name || '保单详情',
      body,
      width: 340,
      foot: el('div', { style: { display: 'contents' } }, [editBtn, delBtn, close]),
    });
    close.addEventListener('click', () => modal.close('close'));
    if (editBtn) editBtn.addEventListener('click', () => { modal.close('close'); openPolicyModal(p, refresh); });
    if (delBtn) delBtn.addEventListener('click', async () => {
      const yes = await confirmModal({
        title: '删除保单',
        message: `「${p.product_name || '未命名保单'}」删除后不可恢复。`,
        okText: '删除',
        danger: true,
      });
      if (!yes) return;
      try {
        await policiesApi.remove(p.id);
        modal.close('close');
        toastOk('保单已删除');
        await refresh();
      } catch (e) {
        toastError((e && e.message) || '删除失败');
      }
    });
  }

  /* ---------------- 录入 / 编辑保单弹窗 ---------------- */

  function openPolicyModal(policy, onDone) {
    const isEdit = !!policy;
    // 写入口门控：POST/PUT /api/policies 与附件 /api/upload = acl.requireWrite(member_id) → 成员下拉只列可写成员
    const writable = state.members.filter((m) => canWriteMember(m.id));
    const memberSel = el('select', { class: 'fh-select', name: 'member_id' },
      writable.map((m) => el('option', { value: String(m.id), text: m.name || '未命名' })));
    memberSel.value = policy ? String(policy.member_id) : (writable.length ? String(writable[0].id) : '');
    const nameIn = el('input', { class: 'fh-input', name: 'product_name', type: 'text', placeholder: '产品名（必填）' });
    const typeSel = el('select', { class: 'fh-select', name: 'type' },
      POLICY_TYPES.map((t) => el('option', { value: t, text: t })));
    const insurerIn = el('input', { class: 'fh-input', name: 'insurer', type: 'text', placeholder: '保险公司' });
    const noIn = el('input', { class: 'fh-input', name: 'policy_no', type: 'text', placeholder: '保单号' });
    const effIn = el('input', { class: 'fh-input', name: 'effective_date', type: 'date' });
    const expIn = el('input', { class: 'fh-input', name: 'expiry_date', type: 'date' });
    const premIn = el('input', { class: 'fh-input', name: 'premium', type: 'number', min: '0', step: '1', placeholder: '0' });
    const covIn = el('textarea', { class: 'fh-textarea', name: 'coverage_summary', placeholder: '保障摘要（可选）' });
    const notesIn = el('textarea', { class: 'fh-textarea', name: 'notes', placeholder: '备注（可选）', maxlength: '2000' });
    const err = el('div', { class: 'fh-error', text: '' });

    if (isEdit) {
      nameIn.value = policy.product_name || '';
      typeSel.value = policy.type || POLICY_TYPES[0];
      insurerIn.value = policy.insurer || '';
      noIn.value = policy.policy_no || '';
      effIn.value = policy.effective_date || '';
      expIn.value = policy.expiry_date || '';
      premIn.value = Number(policy.premium) || '';
      covIn.value = policy.coverage_summary || '';
      notesIn.value = policy.notes || '';
    }

    /* 附件：暂存 File → 保存时用最终 member_id 上传（doc_kind=保单），失败进 err、不关弹窗、可重试 */
    const attach = {
      keepId: isEdit && policy.attachment_id ? Number(policy.attachment_id) : null,
      keepName: isEdit && policy.attachment_id ? String(policy.attachment_name || `附件 #${policy.attachment_id}`) : '',
      file: null,
      removed: false,
    };
    const fileIn = el('input', { class: 'mp-form-file', type: 'file', 'aria-hidden': 'true', tabindex: '-1' });
    const attachName = el('span', { class: 'mp-form-attach__name', text: '' });
    const pickBtn = el('button', { class: 'fh-btn fh-btn--sm', type: 'button' });
    const removeBtn = el('button', { class: 'fh-btn fh-btn--sm fh-btn--ghost mp-form-attach__del', type: 'button', text: '移除' });
    function renderAttach() {
      const hasKeep = attach.keepId !== null && !attach.removed;
      if (attach.file) {
        attachName.textContent = `已选：${attach.file.name}`;
        attachName.classList.remove('is-empty');
        pickBtn.textContent = '更换';
      } else if (hasKeep) {
        attachName.textContent = attach.keepName;
        attachName.classList.remove('is-empty');
        pickBtn.textContent = '更换';
      } else {
        attachName.textContent = '未选择附件';
        attachName.classList.add('is-empty');
        pickBtn.textContent = '上传附件';
      }
      removeBtn.hidden = !hasKeep;
    }
    fileIn.addEventListener('change', () => {
      const f = fileIn.files && fileIn.files[0];
      if (f) { attach.file = f; attach.removed = false; }
      renderAttach();
    });
    pickBtn.addEventListener('click', () => fileIn.click());
    removeBtn.addEventListener('click', () => {
      attach.file = null;
      if (attach.keepId !== null) attach.removed = true;
      fileIn.value = '';
      renderAttach();
    });
    renderAttach();

    const body = el('div', { class: 'mp-form' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '成员' }), memberSel]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '产品名' }), nameIn]),
      el('div', { class: 'mp-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '险种' }), typeSel]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '保费/年' }), premIn]),
      ]),
      el('div', { class: 'mp-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '保险公司' }), insurerIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '保单号' }), noIn]),
      ]),
      el('div', { class: 'mp-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '生效日' }), effIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '到期日' }), expIn]),
      ]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '保障摘要' }), covIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '备注' }), notesIn]),
      el('div', { class: 'fh-field' }, [
        el('span', { class: 'fh-label', text: '附件原件' }),
        el('div', { class: 'mp-form-attach' }, [attachName, pickBtn, removeBtn, fileIn]),
      ]),
      err,
    ]);

    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({ title: isEdit ? '编辑保单' : '录入保单', body, width: 340, foot: el('div', { style: { display: 'contents' } }, [cancel, ok]) });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      const product_name = String(nameIn.value || '').trim();
      if (!product_name) { err.textContent = '请填写产品名'; nameIn.focus(); return; }
      if (!effIn.value || !expIn.value) { err.textContent = '请填写生效日与到期日'; return; }
      const memberId = Number(memberSel.value);
      // 写入口双保险：所选成员不可写时不发保存 / 上传请求
      if (!canWriteMember(memberId)) { err.textContent = '当前账号对该成员只读，无法保存保单'; return; }
      const payload = {
        member_id: memberId,
        product_name,
        type: typeSel.value,
        insurer: String(insurerIn.value || '').trim(),
        policy_no: String(noIn.value || '').trim(),
        effective_date: effIn.value,
        expiry_date: expIn.value,
        premium: Number(premIn.value || 0),
        coverage_summary: String(covIn.value || '').trim(),
        notes: String(notesIn.value || '').trim(),
      };
      busy = true;
      ok.disabled = true;
      err.textContent = '';
      try {
        if (attach.file) {
          const up = await filesApi.upload(attach.file, { member_id: memberId, doc_kind: '保单', description: '保单附件' });
          const fid = Number(up && up.id);
          if (!fid) throw new Error('附件上传失败：响应缺少文件 id');
          payload.attachment_id = fid;
        } else if (attach.removed) {
          payload.attachment_id = null;
        } else {
          payload.attachment_id = isEdit ? attach.keepId : null;
        }
        if (isEdit) await policiesApi.update(policy.id, payload);
        else await policiesApi.create(payload);
        modal.close('ok');
        toastOk(isEdit ? '保单已保存' : '保单已录入');
        if (typeof onDone === 'function') await onDone();
      } catch (e) {
        err.textContent = (e && e.message) || '保存失败';
        ok.disabled = false;
        busy = false;
      }
    };
    ok.addEventListener('click', submit);
    if (!writable.length) err.textContent = '暂无可写成员，无法录入保单';
  }

  async function refresh() {
    await loadAll();
    paint();
  }

  /* ---------------- 绘制 ---------------- */

  function attachRow(p) {
    const row = el('div', { class: 'mp-attach', 'data-name': '附件行' });
    if (p.attachment_id) {
      row.appendChild(fileIcon());
      row.appendChild(el('span', { class: 'mp-attach__name', text: p.attachment_name || '附件原件', title: p.attachment_name || '' }));
      const pv = el('button', { class: 'mp-attach__btn mp-attach__pv', type: 'button', text: '预览' });
      pv.addEventListener('click', (e) => { e.stopPropagation(); openPreview(p.attachment_id, p.attachment_name || ''); });
      const dl = el('a', {
        class: 'mp-attach__btn mp-attach__dl',
        href: downloadHref(p.attachment_id), download: p.attachment_name || '',
      }, [
        mIcon('download', 'mp-attach__ico'),
        el('span', { text: '下载' }),
      ]);
      dl.addEventListener('click', (e) => e.stopPropagation());
      row.appendChild(pv);
      row.appendChild(dl);
    } else {
      row.appendChild(el('span', { class: 'mp-attach__none', text: '暂无附件原件' }));
    }
    return row;
  }

  function cardEl(p, i) {
    const st = statusOf(p);
    const card = el('div', {
      class: 'mp-card',
      'data-name': '保单卡',
      style: { top: `${86 + i * 120}px` },
      role: 'button',
      tabindex: '0',
    }, [
      shieldIcon(),
      el('span', { class: 'mp-card__t', text: p.product_name || '未命名保单', title: p.product_name || '' }),
      el('span', { class: `mp-chip ${st.cls}`, text: st.label }),
      el('span', {
        class: 'mp-card__s',
        text: `${p.member_name || DASH} · ${p.type || DASH} · ${date(p.expiry_date) || DASH} 到期`,
      }),
      attachRow(p),
    ]);
    card.addEventListener('click', () => openDetail(p));
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(p); } });
    return card;
  }

  function paint() {
    root.textContent = '';
    const today = todayMs();
    const visible = visiblePolicies();
    const soon = visible.filter((p) => {
      const exp = dayMs(p.expiry_date);
      if (exp === null) return false;
      const days = Math.round((exp - today) / 86400000);
      return days >= 0 && days <= 30;
    });
    const alertText = soon.length ? `${soon.length} 张保单 30 天内到期` : '暂无 30 天内到期的保单';

    /* 页头 + 「+ 录入」 */
    // 写入口门控：POST /api/policies = acl.requireWrite(member_id) → 无可写成员（只读账号）不渲染「+ 录入」
    const canAdd = canWriteAnyMember() && state.members.some((m) => canWriteMember(m.id));
    const addBtn = canAdd
      ? el('button', { class: 'mp-add', type: 'button' }, [
        mIcon('plus', 'mp-add__ico'),
        el('span', { text: '录入' }),
      ])
      : null;
    if (addBtn) addBtn.addEventListener('click', () => openPolicyModal(null, refresh));
    root.appendChild(el('div', { class: 'mp-head' }, [
      el('span', { class: 'mp-head__t', text: '保险文件' }),
      addBtn,
    ]));

    /* 提醒条 [14,88,362,32] */
    root.appendChild(el('div', { class: 'mp-alert' }, [
      warnIcon(),
      el('span', { class: 'mp-alert__t', text: alertText }),
    ]));

    /* 保单卡（首屏 3 张，其余「查看全部」） */
    const list = state.showAll ? visible : visible.slice(0, FIRST_N);
    list.forEach((p, i) => root.appendChild(cardEl(p, i)));

    if (!visible.length) {
      root.appendChild(el('div', { class: 'mp-none', text: canAdd ? '暂无保单记录，点右上角「+ 录入」添加' : '暂无保单记录' }));
    } else if (visible.length > FIRST_N) {
      const toggle = el('button', {
        class: 'mp-more',
        type: 'button',
        style: { top: `${86 + Math.min(list.length, FIRST_N) * 120 + 10}px` },
        text: state.showAll ? '收起（只显示前 3 张）' : `查看全部保单（${visible.length}）›`,
      });
      toggle.addEventListener('click', () => {
        state.showAll = !state.showAll;
        paint();
      });
      root.appendChild(toggle);
    }

    const rows = state.showAll ? visible.length : Math.min(visible.length, FIRST_N);
    root.style.height = `${Math.max(800, 86 + rows * 120 + 60)}px`;
  }

  await loadAll();
  paint();
  if (state.presetPolicyId) {
    const target = state.policies.find((p) => Number(p.id) === state.presetPolicyId);
    if (target) openDetail(target);
  }
  return root;
}

export default { render };
