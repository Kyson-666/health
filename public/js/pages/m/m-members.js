/**
 * P18h-1 移动端家庭成员列表（#/members，无 tabbar）。
 *
 * 几何（CSS 内 top = 基线 y − 44）：
 *   4 成员卡 362×76 r12 白底 @14,88/174/260/346（步进 86，全 BIG）
 *   + 头像 40×40 圆（色序 brand / policy / brand-dark / warn-text）@28,106/192/278/364。
 * 数据：GET /api/members（含 record_count）+ GET /api/costs/summary?member_id=&year=（年度费用）。
 * 卡点击 → #/members/<id>；「+ 添加」复用桌面 P03 的 openMemberModal。
 * 删除成员：仅 owner 在卡右下角渲染「删除」（preventDefault + stopPropagation 拦住 <a> 导航）→
 *          openDeleteMemberModal（输入姓名确认）→ 成功后刷新列表。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { members as membersApi, costs as costsApi } from '../../api.js';
import { money } from '../../format.js';
import { openMemberModal, openDeleteMemberModal, canDeleteMember } from '../p03-members.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { hasCap } from '../../store.js';

const DASH = '—';
const AVATAR_BG = ['var(--brand)', 'var(--policy)', 'var(--brand-dark)', 'var(--warn-text)'];

function ageOf(birth, t) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birth || ''));
  if (!m) return null;
  let age = t.getFullYear() - Number(m[1]);
  const tm = t.getMonth() + 1;
  const td = t.getDate();
  if (tm < Number(m[2]) || (tm === Number(m[2]) && td < Number(m[3]))) age -= 1;
  return age;
}

function noteBrief(notes) {
  const s = String(notes || '').trim();
  if (!s) return '';
  const first = s.split(/[｜|；;\n]/)[0] || '';
  return first.replace(/^(既往史|既往|过敏史|备注)[:：]\s*/, '').trim();
}

function moneyAuto(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DASH;
  return money(n, { decimals: Number.isInteger(n) ? 0 : 1 });
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-members.css');

  const root = el('div', { class: 'm-members' });
  const state = { members: [], costByMember: new Map() };
  const now = new Date();
  const year = now.getFullYear();

  async function loadAll() {
    let list = [];
    try {
      list = await membersApi.list();
    } catch (e) {
      console.warn('[m-members] members 加载失败：', e && e.message);
      list = [];
    }
    state.members = Array.isArray(list) ? list : [];
    const sums = await Promise.all(state.members.map((m) =>
      costsApi.summary({ member_id: m.id, year }).catch(() => null)));
    state.costByMember = new Map();
    state.members.forEach((m, i) => {
      const t = sums[i] && sums[i].total ? Number(sums[i].total.amount_total) : 0;
      state.costByMember.set(Number(m.id), t || 0);
    });
  }

  function paint() {
    root.textContent = '';

    /* 页头 + 「+ 添加」 */
    // 写入口门控：POST /api/members = acl.requireCap('manage_members')（仅 owner）→ 非授权角色不渲染
    const canAddMember = hasCap('manage_members');
    const addBtn = canAddMember
      ? el('button', { class: 'mmb-add', type: 'button' }, [
        mIcon('plus', 'mmb-add__ico'),
        el('span', { class: 'mmb-add__t', text: '添加' }),
      ])
      : null;
    if (addBtn) {
      addBtn.addEventListener('click', async () => {
        try {
          await loadPageCss('/css/pages/p03-members.css');
        } catch { /* 样式加载失败不影响弹窗功能 */ }
        openMemberModal(ctx, null, async () => {
          await loadAll();
          paint();
        });
      });
    }
    root.appendChild(el('div', { class: 'mmb-head' }, [
      el('span', { class: 'mmb-head__t', text: '家庭成员' }),
      addBtn,
    ]));

    if (!state.members.length) {
      root.appendChild(el('div', { class: 'mmb-none', text: canAddMember ? '暂无成员，点右上角「+ 添加」创建' : '暂无成员' }));
      return;
    }

    state.members.slice(0, 4).forEach((m, i) => {
      const age = ageOf(m.birth_date, now);
      const sub = [m.relationship, m.gender, age !== null ? `${age} 岁` : ''].filter(Boolean).join(' · ');
      const tag = noteBrief(m.notes);
      const total = state.costByMember.get(Number(m.id)) || 0;
      const meta = `${Number(m.record_count) || 0} 条 · ${moneyAuto(total)}/年`;

      const card = el('a', {
        class: 'mmb-card',
        href: `#/members/${m.id}`,
        'data-name': '成员卡',
        style: { top: `${44 + i * 86}px` },
      }, [
        el('span', {
          class: 'mmb-avatar',
          'aria-hidden': 'true',
          style: { background: AVATAR_BG[i % AVATAR_BG.length] },
        }, [el('span', { class: 'mmb-avatar__c', text: String(m.name || DASH).slice(0, 1) })]),
        el('span', { class: 'mmb-card__name', text: m.name || DASH }),
        el('span', { class: 'mmb-card__sub', text: sub || DASH }),
        el('span', { class: 'mmb-card__tag', text: tag || '暂无备注', title: tag }),
        el('span', { class: 'mmb-card__meta', text: meta }),
        el('span', { class: 'mmb-card__chev', text: '›', 'aria-hidden': 'true' }),
      ]);
      if (canDeleteMember(ctx)) {
        const delBtn = el('button', { class: 'mmb-card__del', type: 'button' }, [
          mIcon('trash', 'mmb-card__del-ico'),
          el('span', { text: '删除' }),
        ]);
        delBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openDeleteMemberModal(m, async () => { await loadAll(); paint(); }, {
            records: Number(m.record_count) || 0,
            files: Number(m.file_count) || 0,
          });
        });
        card.appendChild(delBtn);
      }
      root.appendChild(card);
    });
  }

  await loadAll();
  paint();
  return root;
}

export default { render };
