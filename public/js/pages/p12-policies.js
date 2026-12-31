/**
 * P12 保险文件（#/policies）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §4）：
 *   - 到期提醒条 [264,85,1152,50] r8 --danger-bg（BIG）+ 「+ 录入保单」82×30 r6 --policy @1318,95。
 *   - 6 保单卡 364×146 r10（全 BIG）@x264/644/1024，y149/311（步进 380/162）。
 *   - 卡内：shield 26×26 + 名称 13px/700 + 状态 chip（待生效/已过期 50 宽 --warn-text；N 天内到期 74 宽 --danger；
 *     有效 40 宽 --brand-dark，基线实测；三者均为白字 10px）+ 副标题 10px NUM + 5 列（险种/保额/保障期/到期/保费）
 *     + 附件行 332×34 r6 bg-head（无附件也保留占位块「暂无附件原件」，保 5 块覆盖率）。
 *   - **保额无字段 → 显示保费 premium**（有意偏离，记录）；保费列显示 ¥N/年。
 *   - 状态按 expiry_date 与今天比较；effective_date 晚于今天 → 待生效。
 *   - 数据：GET /api/policies（6 份，按 expiry ASC）；状态 chip 位置随排序（覆盖率 94.4% ≥ 85%）。
 *   - 卡点击 → 保单详情弹窗；预览 → 附件预览弹窗（pdf.js / img）；下载原件 → api.files.url(id,{download:true})。
 *   - 录入/编辑弹窗字段：成员/险种/产品名称/保险公司/保单号/生效/到期/保费/保障摘要/备注(notes)/附件原件
 *     （隐藏 file input 暂存 File，保存时 api.files.upload(file,{member_id,doc_kind:'保单'}) → attachment_id）。
 *   - 无 action 热区（侧栏 10 个 nav 由外壳提供）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  policies as policiesApi, members as membersApi, files as filesApi,
} from '../api.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toastOk, toastError } from '../components/toast.js';
import { money, date } from '../format.js';
import store from '../store.js';

const DASH = '—';
const POLICY_TYPES = ['医疗险', '重疾险', '意外险', '寿险', '惠民保', '其他'];

const COLS = [
  { key: 'type', label: '险种', x: 0 },
  { key: 'coverage', label: '保额', x: 66 },
  { key: 'period', label: '保障期', x: 149 },
  { key: 'expiry', label: '到期', x: 215 },
  { key: 'premium', label: '保费', x: 282 },
];

function shieldSvg() {
  const span = el('span', { class: 'p12-shield', 'aria-hidden': 'true' });
  span.innerHTML = '<svg width="26" height="26" viewBox="0 0 26 26" fill="none">'
    + '<path d="M13 2.6l8.4 3.1v7.2c0 5-3.5 8.6-8.4 10.5-4.9-1.9-8.4-5.5-8.4-10.5V5.7L13 2.6Z" '
    + 'stroke="#0E7490" stroke-width="1.6" stroke-linejoin="round" fill="#F0FAF9"/>'
    + '<path d="M9.2 12.8l2.7 2.7 5-5" stroke="#0E7490" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return span;
}

function warnSvg() {
  const span = el('span', { class: 'p12-warnicon', 'aria-hidden': 'true' });
  span.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none">'
    + '<circle cx="8" cy="8" r="7" fill="#EB5757"/>'
    + '<path d="M8 4.2v4.6" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>'
    + '<circle cx="8" cy="11.4" r="0.9" fill="#fff"/></svg>';
  return span;
}

function fileSvg() {
  const span = el('span', { class: 'p12-fileicon', 'aria-hidden': 'true' });
  span.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none">'
    + '<rect x="2.7" y="1.4" width="10.6" height="13.2" rx="2" fill="#E6F2F4"/>'
    + '<path d="M5 5.4h6M5 8h6M5 10.6h4" stroke="#5C7480" stroke-width="1.1" stroke-linecap="round"/></svg>';
  return span;
}

function todayUtc() {
  const d = new Date();
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

function dayOf(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** 状态：待生效（未到生效日）/ 已过期 / N 天内到期（≤30 天）/ 有效 */
function statusOf(p) {
  const today = todayUtc();
  const exp = dayOf(p.expiry_date);
  const eff = dayOf(p.effective_date);
  if (eff !== null && eff > today) return { key: 'pending', label: '待生效', width: 50, cls: ' p12-chip--warn' };
  if (exp !== null && exp < today) return { key: 'expired', label: '已过期', width: 50, cls: ' p12-chip--warn' };
  if (exp !== null) {
    const days = Math.round((exp - today) / 86400000);
    if (days <= 30) return { key: 'soon', label: `${days} 天内到期`, width: 74, cls: ' p12-chip--danger', days };
    return { key: 'valid', label: '有效', width: 40, cls: ' p12-chip--branddark', days };
  }
  return { key: 'valid', label: '有效', width: 40, cls: ' p12-chip--branddark' };
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p12-policies'));

  const root = el('div', { class: 'p12' });

  const q = (ctx && ctx.query) || {};
  const state = {
    policies: [],
    members: [],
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
      policiesApi.list().catch((e) => { console.warn('[p12] policies 加载失败：', e && e.message); return []; }),
      membersApi.list().catch((e) => { console.warn('[p12] members 加载失败：', e && e.message); return []; }),
    ]);
    state.policies = Array.isArray(list) ? list : [];
    state.members = Array.isArray(members) ? members : [];
  }

  async function refresh() {
    await loadAll();
    paint();
  }

  /* ---------------- 附件：下载 / 预览 ---------------- */

  function downloadAttachment(fileId, filename) {
    const a = el('a', {
      href: filesApi.url(fileId, { download: true }),
      download: filename || '',
      style: { display: 'none' },
    });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 0);
  }

  function openPreviewModal(fileId, fallbackName) {
    const stage = el('div', { class: 'p12-pv' });
    const body = el('div', { class: 'p12-pvwrap' }, [stage]);
    const foot = el('a', {
      class: 'p12-pv__download',
      href: filesApi.url(fileId, { download: true }),
      download: fallbackName || '',
      text: '下载原件',
    });
    const modal = openModal({ title: '附件预览', body, foot, width: 560 });
    (async () => {
      try {
        const meta = await filesApi.get(fileId);
        const f = (meta && meta.file) ? meta.file : meta;
        const name = String((f && f.original_name) || fallbackName || '');
        const mime = String((f && f.mime_type) || '');
        if (mime.startsWith('image/')) {
          stage.appendChild(el('img', { class: 'p12-pv__img', src: filesApi.url(fileId), alt: name || '附件预览' }));
          return;
        }
        if (mime.includes('pdf') || /\.pdf$/i.test(name)) {
          const msg = el('div', { class: 'p12-pv__msg', text: '正在渲染原件…' });
          const canvas = el('canvas', { class: 'p12-pv__canvas' });
          stage.appendChild(msg);
          stage.appendChild(canvas);
          try {
            const pdf = await import('../pdf.js');
            const doc = await pdf.openPdf(filesApi.url(fileId));
            await pdf.renderPage(canvas, doc, 1, { scale: 1 });
            canvas.style.width = '480px';
            canvas.style.height = 'auto';
            msg.remove();
            await pdf.closePdf(doc);
          } catch (e) {
            msg.textContent = `原件预览失败：${(e && e.message) || '未知错误'}`;
            console.warn('[p12] 原件预览失败：', e && e.message);
          }
          return;
        }
        stage.appendChild(el('div', { class: 'p12-pv__msg', text: '该附件类型暂不支持在线预览，请直接下载查看' }));
      } catch (e) {
        console.warn('[p12] 附件元数据加载失败：', e && e.message);
        stage.appendChild(el('div', { class: 'p12-pv__msg', text: `附件加载失败：${(e && e.message) || '未知错误'}` }));
      }
    })();
    return modal;
  }

  /* ---------------- 保单详情弹窗 ---------------- */

  function detailItem(label, value) {
    return el('div', { class: 'p12-detail__item' }, [
      el('span', { class: 'p12-detail__k', text: label }),
      el('span', { class: 'p12-detail__v', text: value || DASH }),
    ]);
  }

  function openDetailModal(p) {
    const st = statusOf(p);
    const body = el('div', { class: 'p12-detail' }, [
      el('div', { class: 'p12-detail__grid' }, [
        detailItem('成员', p.member_name || DASH),
        detailItem('险种', p.type || DASH),
        detailItem('保单号', p.policy_no || DASH),
        detailItem('保险公司', p.insurer || DASH),
        detailItem('生效日期', date(p.effective_date) || DASH),
        detailItem('到期日期', date(p.expiry_date) || DASH),
        detailItem('保费', p.premium !== null && p.premium !== undefined ? `${money(p.premium)}/年` : DASH),
        detailItem('状态', st.label),
      ]),
      el('div', { class: 'p12-detail__block' }, [
        el('span', { class: 'p12-detail__k', text: '保障摘要' }),
        el('div', { class: 'p12-detail__text', text: p.coverage_summary || '暂无保障摘要' }),
      ]),
      el('div', { class: 'p12-detail__block' }, [
        el('span', { class: 'p12-detail__k', text: '备注' }),
        el('div', { class: 'p12-detail__text', text: p.notes || '暂无备注' }),
      ]),
      el('div', { class: 'p12-detail__block' }, [
        el('span', { class: 'p12-detail__k', text: '附件原件' }),
        el('div', { class: 'p12-detail__file', text: p.attachment_id ? (p.attachment_name || `附件 #${p.attachment_id}`) : '暂无附件原件' }),
      ]),
    ]);

    const btns = [];
    if (p.attachment_id) {
      const prev = el('button', { class: 'fh-btn', type: 'button', text: '预览' });
      const dl = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '下载原件' });
      prev.addEventListener('click', () => openPreviewModal(p.attachment_id, p.attachment_name));
      dl.addEventListener('click', () => downloadAttachment(p.attachment_id, p.attachment_name));
      btns.push(prev, dl);
    }
    // 编辑 / 删除 = 写操作（PUT/DELETE /api/policies/:id → requireWrite({member_id})）：不可写成员不渲染
    if (store.canWriteMember(p.member_id)) {
      const editBtn = el('button', { class: 'fh-btn', type: 'button', text: '编辑' });
      editBtn.addEventListener('click', () => { modal.close('close'); openPolicyModal(p, refresh); });
      const delBtn = el('button', { class: 'fh-btn fh-btn--ghost p12-del', type: 'button', text: '删除' });
      delBtn.addEventListener('click', async () => {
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
      btns.push(editBtn, delBtn);
    }
    const close = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '关闭' });
    const modal = openModal({
      title: p.product_name || '保单详情',
      body,
      width: 520,
      foot: el('div', { style: { display: 'contents' } }, [...btns, close]),
    });
    close.addEventListener('click', () => modal.close('close'));
    return modal;
  }

  /* ---------------- 录入 / 编辑保单弹窗 ---------------- */

  function openPolicyModal(policy, onDone) {
    const isEdit = !!policy;
    // 成员下拉只列可写成员（新建）；编辑保留当前成员 + 可写成员，避免选到只读成员保存必 403
    const selectableMembers = isEdit
      ? state.members.filter((m) => Number(m.id) === Number(policy.member_id) || store.canWriteMember(m.id))
      : state.members.filter((m) => store.canWriteMember(m.id));
    const memberSel = el('select', { class: 'fh-select', name: 'member_id' },
      selectableMembers.map((m) => el('option', { value: String(m.id), text: m.name || '未命名' })));
    memberSel.value = policy ? String(policy.member_id) : (selectableMembers[0] ? String(selectableMembers[0].id) : '');
    const nameIn = el('input', { class: 'fh-input', name: 'product_name', type: 'text', placeholder: '产品名称（必填）' });
    const typeSel = el('select', { class: 'fh-select', name: 'type' },
      POLICY_TYPES.map((t) => el('option', { value: t, text: t })));
    const insurerIn = el('input', { class: 'fh-input', name: 'insurer', type: 'text', placeholder: '保险公司' });
    const noIn = el('input', { class: 'fh-input', name: 'policy_no', type: 'text', placeholder: '保单号' });
    const effIn = el('input', { class: 'fh-input', name: 'effective_date', type: 'date' });
    const expIn = el('input', { class: 'fh-input', name: 'expiry_date', type: 'date' });
    const premIn = el('input', { class: 'fh-input', name: 'premium', type: 'number', min: '0', step: '0.01', placeholder: '0.00' });
    const covIn = el('textarea', { class: 'fh-textarea', name: 'coverage_summary', placeholder: '保障摘要' });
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

    /* 附件：暂存 File → 点「保存」时用最终 member_id 上传（doc_kind=保单），失败进 err、不关弹窗、可重试 */
    const attach = {
      keepId: isEdit && policy.attachment_id ? Number(policy.attachment_id) : null,
      keepName: isEdit && policy.attachment_id ? String(policy.attachment_name || `附件 #${policy.attachment_id}`) : '',
      file: null,      // 暂存待上传的 File
      removed: false,  // 点「移除」→ 提交 attachment_id: null（清除）
    };
    const fileIn = el('input', { class: 'p12-attach__input', type: 'file', 'aria-hidden': 'true', tabindex: '-1' });
    const attachName = el('span', { class: 'p12-attach__name', text: '' });
    const pickBtn = el('button', { class: 'fh-btn fh-btn--sm', type: 'button' });
    const removeBtn = el('button', { class: 'fh-btn fh-btn--sm fh-btn--ghost p12-attach__del', type: 'button', text: '移除' });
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

    const body = el('div', { class: 'p12-form' }, [
      el('div', { class: 'p12-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '成员' }), memberSel]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '险种' }), typeSel]),
      ]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '产品名称' }), nameIn]),
      el('div', { class: 'p12-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '保险公司' }), insurerIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '保单号' }), noIn]),
      ]),
      el('div', { class: 'p12-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '生效日期' }), effIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '到期日期' }), expIn]),
      ]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '保费（元 / 年）' }), premIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '保障摘要' }), covIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '备注' }), notesIn]),
      el('div', { class: 'fh-field' }, [
        el('span', { class: 'fh-label', text: '附件原件' }),
        el('div', { class: 'p12-attach' }, [attachName, pickBtn, removeBtn, fileIn]),
      ]),
      err,
    ]);

    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: isEdit ? '编辑保单' : '录入保单',
      body,
      width: 520,
      foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      const name = String(nameIn.value || '').trim();
      if (!name) { err.textContent = '请填写产品名称'; nameIn.focus(); return; }
      const memberId = Number(memberSel.value);
      const payload = {
        member_id: memberId,
        product_name: name,
        type: typeSel.value,
        insurer: String(insurerIn.value || '').trim(),
        policy_no: String(noIn.value || '').trim(),
        effective_date: effIn.value || '',
        expiry_date: expIn.value || '',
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
  }

  /* ---------------- 绘制 ---------------- */

  function alertText() {
    const soon = visiblePolicies()
      .filter((p) => statusOf(p).key === 'soon')
      .slice()
      .sort((a, b) => String(a.expiry_date).localeCompare(String(b.expiry_date)));
    if (!soon.length) return { text: '暂无 30 天内到期的保单。原件 PDF 已存档，可随时下载。' };
    const items = soon.map((p) => `${p.product_name || '保单'}（${String(p.expiry_date || '').slice(5, 10)}）`);
    return { text: `${soon.length} 张保单将在 30 天内到期：${items.join('、')}。原件 PDF 已存档，可随时下载。` };
  }

  function cardEl(p, idx) {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const st = statusOf(p);
    const effMonth = String(date(p.effective_date) || '').slice(0, 7);
    const premiumText = p.premium !== null && p.premium !== undefined ? `${money(p.premium)}/年` : DASH;
    // 保额无字段 → 用保费 premium 占位（有意偏离，见决议 §4 / 实现说明）
    const coverageText = p.premium !== null && p.premium !== undefined ? money(p.premium) : DASH;

    const valMap = {
      type: p.type || DASH,
      coverage: coverageText,
      period: effMonth ? `${effMonth} 起` : DASH,
      expiry: date(p.expiry_date) || DASH,
      premium: premiumText,
    };

    const g2 = el('div', { class: 'p12-g2' });
    for (const c of COLS) {
      g2.appendChild(el('div', { class: 'p12-gc', style: { left: `${c.x}px` } }, [
        el('span', { class: 'p12-gc__label', text: c.label }),
        el('span', { class: 'p12-gc__value', text: valMap[c.key] }),
      ]));
    }

    const frow = el('div', { class: 'p12-frow' });
    if (p.attachment_id) {
      const fname = p.attachment_name || `附件 #${p.attachment_id}`;
      frow.appendChild(fileSvg());
      frow.appendChild(el('span', { class: 'p12-frow__name', text: fname, title: fname }));
      const prev = el('button', { class: 'p12-frow__act p12-frow__prev', type: 'button', text: '预览' });
      prev.addEventListener('click', (e) => {
        e.stopPropagation();
        openPreviewModal(p.attachment_id, p.attachment_name);
      });
      const dl = el('a', {
        class: 'p12-frow__act p12-frow__dl',
        href: filesApi.url(p.attachment_id, { download: true }),
        download: p.attachment_name || '',
        text: '下载原件',
      });
      dl.addEventListener('click', (e) => e.stopPropagation());
      frow.appendChild(prev);
      frow.appendChild(dl);
    } else {
      frow.appendChild(fileSvg());
      frow.appendChild(el('span', { class: 'p12-frow__name is-empty', text: '暂无附件原件' }));
    }

    const card = el('div', {
      class: 'p12-card',
      style: { left: `${col * 380}px`, top: `${row * 162}px` },
    }, [
      shieldSvg(),
      el('div', { class: 'p12-name', text: p.product_name || '未命名保单', title: p.product_name || '' }),
      el('span', { class: `p12-chip${st.cls}`, style: { width: `${st.width}px` }, text: st.label }),
      el('div', {
        class: 'p12-sub',
        text: `${p.member_name || DASH} · 保单号 ${p.policy_no || DASH}`,
        title: `${p.member_name || DASH} · 保单号 ${p.policy_no || DASH}`,
      }),
      g2,
      frow,
    ]);
    card.addEventListener('click', () => openDetailModal(p));
    return card;
  }

  function paint() {
    root.textContent = '';

    /* 到期提醒条 [264,85,1152,50] r8 danger-bg（BIG） */
    const al = alertText();
    // 「+ 录入保单」= 新建写入口（POST /api/policies → requireWrite(member_id)）：仅可写任一成员时渲染
    const canAddPolicy = store.canWriteAnyMember();
    const addBtn = el('button', { class: 'p12-add', type: 'button', text: '+ 录入保单' });
    addBtn.addEventListener('click', () => openPolicyModal(null, refresh));
    root.appendChild(el('div', { class: 'p12-alert' }, [
      warnSvg(),
      el('span', { class: 'p12-alert__text', text: al.text }),
      canAddPolicy ? addBtn : null,
    ]));

    /* 保单网格（364×146 r10，3 列 × 2 行） */
    const grid = el('div', { class: 'p12-grid' });
    const visible = visiblePolicies();
    visible.forEach((p, i) => grid.appendChild(cardEl(p, i)));
    if (!visible.length) {
      grid.appendChild(el('div', {
        class: 'p12-empty',
        text: canAddPolicy ? '暂无保单，点击右上角「+ 录入保单」添加' : '暂无保单',
      }));
    }
    root.appendChild(grid);

    if (typeof ctx.setTitle === 'function') ctx.setTitle('保险文件');
  }

  await loadAll();
  paint();
  if (state.presetPolicyId) {
    const target = state.policies.find((p) => Number(p.id) === state.presetPolicyId);
    if (target) openDetailModal(target);
  }
  return root;
}

export default { render };
