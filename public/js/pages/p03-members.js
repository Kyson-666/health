/**
 * P03 家庭成员。
 * 几何：内容区左上角 (264,85)；根元素 1152×277。
 *
 * 口径（决议 §5）：
 *   - 成员卡：GET /api/members（含 record_count / file_count）；年度费用 = costs/summary?member_id=&year=。
 *   - 顶部色带按序 --brand / --policy / --brand-dark / --warn-text（第 5 个起循环）。
 *   - 提示条文案取 members.notes 首句；无 notes 则「暂无既往史记录」。
 *   - 成员卡网格 4×270 + 3×16 = 1128，容器 1152 → 右侧余 24，不拉伸。
 *   - 底部保单条：policies 总数 + reminders.counts.policy_expiring。
 *
 * 热区：「添加成员」[1312,87.5,104,36] 是 action 型 → 打开成员表单弹窗，提交后刷新列表，不跳路由。
 * 删除成员：仅 owner（canDeleteMember）在成员卡右上角渲染「删除」→ openDeleteMemberModal（输入姓名确认）；
 *          成功后刷新列表。删除按钮挂在 <a> 卡片内，preventDefault + stopPropagation 保证不触发跳转（同 P09 归一按钮写法）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  members as membersApi, costs as costsApi, policies as policiesApi, reminders as remindersApi,
} from '../api.js';
import { openModal } from '../components/modal.js';
import { toastOk, toastError } from '../components/toast.js';
import { money, date } from '../format.js';
import store from '../store.js';

const PLUS_SVG = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">'
  + '<path d="M6.3 1.6h1.4v4.7h4.7v1.4H7.7v4.7H6.3V7.7H1.6V6.3h4.7V1.6Z" fill="currentColor"/></svg>';

const PERSON_SVG = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">'
  + '<circle cx="6" cy="2.7" r="2.6" fill="#fff"/>'
  + '<path d="M0.7 12c0-2.9 2.4-4.9 5.3-4.9s5.3 2 5.3 4.9H0.7Z" fill="#fff"/></svg>';

const WARN_SVG = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">'
  + '<circle cx="6" cy="6" r="6" fill="currentColor"/>'
  + '<path d="M6 2.8v3.7" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/>'
  + '<circle cx="6" cy="8.8" r="0.8" fill="#fff"/></svg>';

const SHIELD_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M8 1.6l5.2 1.9v4.3c0 3.2-2.1 5.8-5.2 6.8-3.1-1-5.2-3.6-5.2-6.8V3.5L8 1.6Z" '
  + 'stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
  + '<path d="M5.6 8.1l1.8 1.8 3.1-3.3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const TONES = ['c0', 'c1', 'c2', 'c3'];

function todayLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function ageOf(birth, today) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birth || ''));
  const t = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(today || ''));
  if (!m || !t) return null;
  let age = Number(t[1]) - Number(m[1]);
  if (Number(t[2]) < Number(m[2]) || (Number(t[2]) === Number(m[2]) && Number(t[3]) < Number(m[3]))) age -= 1;
  return age >= 0 ? age : null;
}

function firstSentence(notes) {
  const s = String(notes || '').trim();
  if (!s) return '暂无既往史记录';
  const first = s.split(/[｜|；;。\n]/)[0].trim();
  return first || s;
}

function moneyAuto(v, opts = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return money(n, { ...opts, decimals: Number.isInteger(n) ? 0 : 1 });
}

/* ------------------------------ 成员表单弹窗 ------------------------------ */

export function openMemberModal(ctx, member, onDone) {
  const isEdit = !!member;
  const nameIn = el('input', { class: 'fh-input', name: 'name', type: 'text', placeholder: '姓名（必填）', value: (member && member.name) || '' });
  const relIn = el('input', { class: 'fh-input', name: 'relationship', type: 'text', placeholder: '如：本人 / 配偶 / 女儿 / 母亲', value: (member && member.relationship) || '' });
  const genderIn = el('select', { class: 'fh-select', name: 'gender' }, [
    el('option', { value: '', text: '未指定' }),
    el('option', { value: '男', text: '男' }),
    el('option', { value: '女', text: '女' }),
  ]);
  genderIn.value = (member && member.gender) || '';
  const birthIn = el('input', { class: 'fh-input', name: 'birth_date', type: 'date', value: (member && member.birth_date) || '' });
  const notesIn = el('textarea', { class: 'fh-textarea', name: 'notes', placeholder: '既往史 / 过敏史 / 长期用药等' });
  notesIn.value = (member && member.notes) || '';

  const err = el('div', { class: 'fh-error', text: '' });
  const body = el('div', { class: 'p03-form' }, [
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '姓名' }), nameIn]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '关系' }), relIn]),
    el('div', { class: 'p03-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '性别' }), genderIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '出生日期' }), birthIn]),
    ]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '既往史 / 备注' }), notesIn]),
    err,
  ]);

  const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: isEdit ? '保存' : '添加成员' });
  const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
  const foot = el('div', { style: { display: 'contents' } }, [cancel, ok]);
  const modal = openModal({ title: isEdit ? '编辑成员档案' : '添加家庭成员', body, foot, width: 420 });
  cancel.addEventListener('click', () => modal.close('cancel'));

  let busy = false;
  const submit = async () => {
    if (busy) return;
    const name = String(nameIn.value || '').trim();
    if (!name) { err.textContent = '请填写姓名'; nameIn.focus(); return; }
    busy = true;
    ok.disabled = true;
    err.textContent = '';
    const payload = {
      name,
      relationship: String(relIn.value || '').trim(),
      gender: genderIn.value,
      birth_date: birthIn.value || '',
      notes: String(notesIn.value || '').trim(),
    };
    try {
      if (isEdit) await membersApi.update(member.id, payload);
      else await membersApi.create(payload);
      modal.close('ok');
      toastOk(isEdit ? '档案已保存' : '已添加成员');
      if (typeof onDone === 'function') await onDone();
    } catch (e) {
      err.textContent = (e && e.message) || '保存失败';
      ok.disabled = false;
      busy = false;
    }
  };
  ok.addEventListener('click', submit);
  body.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target !== notesIn) submit(); });
  return modal;
}

/* ------------------------------ 删除成员弹窗 ------------------------------ */

/**
 * 删除成员（P03 / P04 / m-member / m-members 四处共用）。
 * 后端 DELETE /api/members/:id = acl.requireCap('manage_members') → **仅 owner**（admin 也会 403），
 * 所以入口只在 role === 'owner' 时渲染（见 canDeleteMember），不让用户点了才吃 403。
 * 级联（src/routes/members.js 已核实）：records / lab_results / costs / insurance_policies 外键 CASCADE；
 * files 行显式删除并 **从磁盘 unlink 原件**（与「删病历」不同，附件原件不保留）；FTS 清理 + 审计。
 * confirmModal 不支持输入确认，故用 openModal 自建「输入成员姓名」门槛。
 * @param {{id:number|string, name?:string}} member
 * @param {Function} [onDone] 删除成功后的回调（刷新列表 / 跳转）
 * @param {{records?:number, labs?:number, costs?:number, policies?:number, files?:number}} [stats] 已知数量（有值才写进文案）
 */
export async function openDeleteMemberModal(member, onDone, stats = {}) {
  // P04 / m-member / m-members 不加载本页 CSS，这里补一次（loadPageCss 幂等，失败不影响功能）
  await loadPageCss(pageCssFor('p03-members'));
  const name = String((member && member.name) || '未命名成员');
  const lines = [
    `将永久删除成员「${name}」及其名下全部档案：`,
    stats.records !== undefined ? `· 病历 ${stats.records} 条（含其下指标）` : '· 全部病历与其下指标',
    stats.costs !== undefined || stats.policies !== undefined
      ? `· 费用 ${stats.costs ?? 0} 笔 · 保单 ${stats.policies ?? 0} 份`
      : '· 全部费用记录与保险文件',
    stats.files !== undefined ? `· 附件 ${stats.files} 个（原件从磁盘物理删除）` : '· 全部附件（原件从磁盘物理删除）',
    '附件原件会一并从磁盘删除，不保留、不可恢复。',
  ];
  const note = el('div', { class: 'p03-delnote' }, lines.map((t) => el('div', { class: 'p03-delnote__l', text: t })));
  const nameIn = el('input', {
    class: 'fh-input', name: 'confirm_name', type: 'text', autocomplete: 'off',
    placeholder: `输入成员姓名「${name}」以确认`,
  });
  const err = el('div', { class: 'fh-error', text: '' });
  const body = el('div', { class: 'p03-form' }, [
    note,
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '姓名确认' }), nameIn]),
    err,
  ]);

  const ok = el('button', { class: 'fh-btn fh-btn--danger', type: 'button', text: '删除成员' });
  const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
  const modal = openModal({
    title: '删除成员', body, width: 420,
    foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
  });
  cancel.addEventListener('click', () => modal.close('cancel'));

  let busy = false;
  const syncEnabled = () => { ok.disabled = busy || String(nameIn.value || '').trim() !== name; };
  nameIn.addEventListener('input', () => { if (!busy) err.textContent = ''; syncEnabled(); });
  syncEnabled();

  const submit = async () => {
    if (busy) return;
    if (String(nameIn.value || '').trim() !== name) {
      err.textContent = `请输入成员姓名「${name}」`;
      nameIn.focus();
      return;
    }
    busy = true;
    ok.disabled = true;
    err.textContent = '';
    try {
      await membersApi.remove(member.id);
      modal.close('ok');
      toastOk('成员已删除');
      if (typeof onDone === 'function') await onDone();
    } catch (e) {
      // 失败不静默：错误显示在弹窗内，弹窗保持打开
      console.warn('[p03] 删除成员失败：', e && e.message);
      err.textContent = (e && e.message) || '删除失败';
      busy = false;
      syncEnabled();
    }
  };
  ok.addEventListener('click', submit);
  nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  return modal;
}

/** 是否渲染「删除成员」入口：仅 owner（后端 manage_members 不放 admin） */
export function canDeleteMember(ctx) {
  const role = (ctx && (ctx.role || (ctx.user && ctx.user.role))) || '';
  return role === 'owner';
}

/* ------------------------------ 页面 ------------------------------ */

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, user:object}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p03-members'));

  const root = el('div', { class: 'p03' });
  const today = todayLocal();
  const year = Number(today.slice(0, 4));

  async function paint() {
    const [list, policies, rem] = await Promise.all([
      membersApi.list(),
      policiesApi.list(),
      remindersApi(),
    ]);
    const memberList = Array.isArray(list) ? list : [];

    const sums = await Promise.all(memberList.map((m) => costsApi.summary({ member_id: m.id, year })
      .catch((e) => { console.warn('[p03] 成员年度费用加载失败：', e && e.message); return null; })));

    root.textContent = '';

    /* ---------- 头 [264,85,1152,41] ---------- */
    // 写入口门控：后端 POST /api/members = acl.requireCap('manage_members')（仅 owner），
    // 非授权角色（admin / member / viewer）不渲染「添加成员」，避免点开弹窗才吃 403
    const canAddMember = store.hasCap('manage_members');
    const addBtn = el('button', { class: 'p03-add', type: 'button' }, [
      el('span', { class: 'p03-add__icon', 'aria-hidden': 'true', html: PLUS_SVG }),
      el('span', { text: '添加成员' }),
    ]);
    addBtn.addEventListener('click', () => openMemberModal(ctx, null, paint));
    root.appendChild(el('div', { class: 'p03-head' }, [
      el('div', { class: 'p03-count', text: `${memberList.length} 位成员` }),
      el('div', { class: 'p03-sub', text: '点击成员卡片查看健康时间轴、指标与费用' }),
      canAddMember ? addBtn : null,
    ]));

    /* ---------- 成员网格 [264,142, ...] 4×270 + gap 16（右侧余 24） ---------- */
    const canDel = canDeleteMember(ctx);
    const grid = el('div', { class: 'p03-grid' });
    memberList.forEach((m, i) => {
      const s = sums[i];
      const total = s && s.total ? Number(s.total.amount_total) : 0;
      const age = ageOf(m.birth_date, today);
      const relBits = [m.relationship, m.gender, age !== null ? `${age} 岁` : ''].filter(Boolean);
      const card = el('a', { class: `p03-card p03-card--${TONES[i % TONES.length]}`, href: `#/members/${m.id}` }, [
        el('span', { class: 'p03-card__banner' }),
        el('span', { class: 'p03-card__avatar', 'aria-hidden': 'true', html: PERSON_SVG }),
        // 长姓名 CSS 截断（.p03-card__name max-width 140 + ellipsis，见 p03-members.css），title 兜底看全名
        el('span', { class: 'p03-card__name', text: m.name || '未命名', title: m.name || '未命名' }),
        el('span', { class: 'p03-card__rel', text: relBits.join(' · ') || '—' }),
        el('span', { class: 'p03-card__label p03-card__label--1', text: '档案' }),
        el('span', { class: 'p03-card__val p03-card__val--1', text: `${Number(m.record_count) || 0} 条档案` }),
        el('span', { class: 'p03-card__label p03-card__label--2', text: '年度费用' }),
        el('span', { class: 'p03-card__val p03-card__val--2', text: `${moneyAuto(total, { space: true })} / 年` }),
        el('span', { class: 'p03-card__al' }, [
          el('span', { class: 'p03-card__wi', 'aria-hidden': 'true', html: WARN_SVG }),
          el('span', { class: 'p03-card__at', text: firstSentence(m.notes), title: m.notes || '' }),
        ]),
      ]);
      grid.appendChild(card);
      if (canDel) {
        const delBtn = el('button', { class: 'p03-card__del', type: 'button', text: '删除', title: '删除成员' });
        delBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openDeleteMemberModal(m, paint, {
            records: Number(m.record_count) || 0,
            files: Number(m.file_count) || 0,
          });
        });
        // 卡片本身是 <a>（跳详情），按钮挂在卡内并用 preventDefault + stopPropagation 拦住导航
        card.appendChild(delBtn);
      }
    });
    if (!memberList.length) {
      grid.appendChild(el('div', {
        class: 'p03-empty',
        text: canAddMember ? '还没有家庭成员，点击右上角「添加成员」开始' : '暂无可见成员',
      }));
    }
    root.appendChild(grid);

    /* ---------- 底部保单条 [264,321,1152,41] ---------- */
    const polList = Array.isArray(policies) ? policies : [];
    const counts = (rem && rem.counts) || {};
    const expiring = Number(counts.policy_expiring) || 0;
    const expItems = ((rem && rem.items) || []).filter((x) => x.kind === 'policy');
    let famText = `家庭已录入保单 ${polList.length} 份`;
    if (expiring > 0) {
      const first = expItems[0];
      famText += ` · ${expiring} 份将于 30 天内到期`;
      if (first) famText += `（${first.title} · ${date(first.date)}）`;
    }
    root.appendChild(el('div', { class: 'p03-family' }, [
      el('span', { class: 'p03-family__icon', 'aria-hidden': 'true', html: SHIELD_SVG }),
      el('span', { class: 'p03-family__text', text: famText }),
      el('a', { class: 'p03-family__go', href: '#/policies' }, [el('span', { text: '保险文件 ›' })]),
    ]));
  }

  await paint();
  // 让「添加成员」之后的 re-paint 能复用同一个 root；ctx.navigate 保留给后续批次
  return root;
}

export default { render };
