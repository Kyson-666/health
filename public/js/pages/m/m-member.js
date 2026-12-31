/**
 * P18f-1 移动端成员详情（#/members/:id，无 tabbar）。
 *
 * 几何（CSS 内 top = 基线 y − 44）：
 *   顶部 brand 横幅 [0,44,390,78] + 头像 48×48 rgba(255,255,255,.25) @18,58；
 *   4 统计卡 84.5×52 r10 白底 @14/107/199/292,132；时间轴卡 [14,194,362,636] r12 白底。
 *   时间轴分页：每页 PAGE_SIZE=10 条，.mm-rows 卡内滚动 + .mm-pager 常驻卡底（共 N 条 · 第 X/Y 页 + 上一页/下一页），
 *   不再「静默只显示前 8 条」；卡 overflow:hidden → 长列表不撑破 636 卡高，也不产生横向溢出。
 * 数据：GET /api/members/:id + records?member_id= + lab-results?member_id=
 *      + costs/summary?member_id=&year= + policies?member_id=。
 * 口径：本页只有「时间轴明细 + 异常行」（含 indName/labsByRecord 查名）与统计卡计数，属**明细/检索类，不过滤**，
 *      与桌面 P04 时间轴 / P07 病历详情指标表同口径；指标近 N 次聚合在 P04 右侧「关键指标」卡（复用 p09
 *      labVerifiedOk，confirmed=1 且 record_verified=1），移动端对应聚合在 m-indicators，本页无同类聚合点。
 * 成员不存在 / 加载失败 → .fh-todo 错误态 + ready=1。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import {
  members as membersApi, records as recordsApi, lab as labApi,
  costs as costsApi, policies as policiesApi, indicators as indicatorsApi,
} from '../../api.js';
import { money, date, numTrim } from '../../format.js';
import { openMemberModal, openDeleteMemberModal, canDeleteMember } from '../p03-members.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteMember } from '../../store.js';

const DASH = '—';
/** 时间轴分页：每页 10 条（与桌面 P04 同口径）；列表区 .mm-rows 卡内滚动，分页条常驻卡底 */
const PAGE_SIZE = 10;

function ageOf(birth, todayStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birth || ''));
  const t = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(todayStr || ''));
  if (!m || !t) return null;
  let age = Number(t[1]) - Number(m[1]);
  if (Number(t[2]) < Number(m[2]) || (Number(t[2]) === Number(m[2]) && Number(t[3]) < Number(m[3]))) age -= 1;
  return age;
}

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 备注压缩成一行短标签（去掉「既往史：」等前缀，取首段） */
function noteBrief(notes) {
  const s = String(notes || '').trim();
  if (!s) return '';
  const first = s.split(/[｜|；;\n]/)[0] || '';
  return first.replace(/^(既往史|既往|过敏史|备注)[:：]\s*/, '').trim();
}

function labValue(l) {
  if (l.value_num !== null && l.value_num !== undefined && l.value_num !== '') return numTrim(l.value_num);
  return String(l.value_text || '').trim();
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-member.css');

  const root = el('div', { class: 'm-member' });
  const id = (ctx && ctx.params && ctx.params.id) || '';

  function errorState(title, desc) {
    root.textContent = '';
    root.appendChild(el('div', { class: 'fh-todo mm-error' }, [
      el('div', { class: 'fh-todo__title', text: title }),
      el('div', { class: 'fh-todo__desc', text: desc }),
      el('div', { class: 'fh-todo__code', text: `#/members/${id}` }),
    ]));
  }

  const navigate = (ctx && typeof ctx.navigate === 'function') ? ctx.navigate : (h) => { location.hash = h; };

  let member = null;
  let records = [];
  let labs = [];
  let policies = [];
  let inds = [];
  let summary = null;
  let tlPage = 1;   // 时间轴当前页（切页只重绘，不重新请求）

  async function load() {
    member = await membersApi.get(id);
    const today = todayStr();
    const [recordsRaw, labsRaw, policiesRaw, indsRaw] = await Promise.all([
      recordsApi.list({ member_id: member.id, limit: 1000 }).catch((e) => { console.warn('[m-member] records 失败：', e && e.message); return []; }),
      labApi.list({ member_id: member.id, limit: 1000 }).catch((e) => { console.warn('[m-member] lab 失败：', e && e.message); return []; }),
      policiesApi.list({ member_id: member.id }).catch(() => []),
      indicatorsApi.list().catch(() => []),
    ]);
    records = Array.isArray(recordsRaw) ? recordsRaw : [];
    labs = Array.isArray(labsRaw) ? labsRaw : [];
    policies = Array.isArray(policiesRaw) ? policiesRaw : [];
    inds = Array.isArray(indsRaw) ? indsRaw : [];
    const latestYear = records.map((r) => Number(String(r.visit_date || '').slice(0, 4))).filter((y) => y > 0).sort((a, b) => b - a)[0];
    const year = latestYear || Number(today.slice(0, 4));
    try {
      summary = await costsApi.summary({ member_id: member.id, year });
    } catch (e) {
      console.warn('[m-member] costs/summary 失败：', e && e.message);
      summary = null;
    }
  }

  /** 时间轴翻页：只重绘（无网络请求），新列表容器天然 scrollTop=0 */
  function setTlPage(n) {
    if (n === tlPage) return;
    tlPage = n;
    paint();
  }

  function paint() {
    root.textContent = '';
    const costTotal = (summary && summary.total && Number(summary.total.amount_total)) || 0;
    const indName = new Map(inds.map((i) => [Number(i.id), i.name_std || i.name || '']));

    /* ---------------- 聚合 ---------------- */
    const labsByRecord = new Map();
    for (const l of labs) {
      const k = Number(l.record_id);
      if (!labsByRecord.has(k)) labsByRecord.set(k, []);
      labsByRecord.get(k).push(l);
    }
    const abnormalCount = labs.filter((l) => l.flag && l.flag !== 'normal').length;

    /* ---------------- 横幅 [0,44,390,78] ---------------- */
    const today = todayStr();
    const age = ageOf(member.birth_date, today);
    const note = noteBrief(member.notes);
    const subParts = [member.relationship, member.gender, age !== null ? `${age} 岁` : '', note].filter(Boolean);
    // 写入口门控：PUT /api/members/:id = acl.requireWrite(member_id) → 不可写成员不渲染「编辑」
    const editBtn = canWriteMember(member.id)
      ? el('button', { class: 'mm-banner__edit', type: 'button' }, [
        mIcon('edit', 'mm-banner__ico'),
        el('span', { text: '编辑' }),
      ])
      : null;
    if (editBtn) {
      editBtn.addEventListener('click', () => openMemberModal(ctx, member, async () => { await load(); paint(); }));
    }
    // 删除成员：仅 owner（后端 manage_members 不放 admin）；带 --del 修饰符时姓名/副标题收 48px 让位
    const delBtn = canDeleteMember(ctx)
      ? el('button', {
        class: 'mm-banner__del', type: 'button',
        onClick: () => openDeleteMemberModal(member, () => navigate('#/members'), {
          records: records.length, labs: labs.length, policies: policies.length,
        }),
      }, [
        mIcon('trash', 'mm-banner__ico'),
        el('span', { text: '删除' }),
      ])
      : null;
    root.appendChild(el('div', { class: `mm-banner${delBtn ? ' mm-banner--del' : ''}` }, [
      el('span', { class: 'mm-avatar', 'aria-hidden': 'true' }, [
        el('span', { class: 'mm-avatar__c', text: String(member.name || DASH).slice(0, 1) }),
      ]),
      el('span', { class: 'mm-banner__name', text: member.name || DASH }),
      el('span', { class: 'mm-banner__sub', text: subParts.join(' · ') || DASH, title: subParts.join(' · ') }),
      editBtn,
      delBtn,
    ]));

    /* ---------------- 4 统计卡 84.5×52 @y132 ---------------- */
    const stats = [
      { v: `${records.length} 条`, l: '时间轴' },
      { v: `${abnormalCount} 异常`, l: '指标' },
      { v: money(costTotal, { decimals: Number.isInteger(costTotal) ? 0 : 1 }), l: '费用' },
      { v: `${policies.length} 份`, l: '保单' },
    ];
    stats.forEach((s, i) => {
      root.appendChild(el('div', { class: 'mm-stat', style: { left: `${[14, 107, 199, 292][i]}px` } }, [
        el('span', { class: 'mm-stat__v', text: s.v }),
        el('span', { class: 'mm-stat__l', text: s.l }),
      ]));
    });

    /* ---------------- 时间轴卡 [14,194,362,636]（分页 10 条/页，列表区卡内滚动） ---------------- */
    const policyLink = el('a', {
      class: 'mm-tl__more',
      href: `#/policies?member_id=${member.id || ''}`,
      text: '保单 ›',
    });
    const card = el('div', { class: 'mm-tl', 'data-name': '时间轴卡' }, [
      el('div', { class: 'mm-tl__title', text: '健康时间轴' }),
      policyLink,
    ]);
    const allRows = records
      .slice()
      .sort((a, b) => String(b.visit_date || '').localeCompare(String(a.visit_date || '')));
    const pageCount = Math.max(1, Math.ceil(allRows.length / PAGE_SIZE));
    if (tlPage > pageCount) tlPage = pageCount;
    if (tlPage < 1) tlPage = 1;
    const rows = allRows.slice((tlPage - 1) * PAGE_SIZE, tlPage * PAGE_SIZE);

    const list = el('div', { class: 'mm-rows' });
    rows.forEach((r) => {
      const abn = (labsByRecord.get(Number(r.id)) || [])
        .filter((l) => l.flag && l.flag !== 'normal')
        .map((l) => {
          const nm = indName.get(Number(l.indicator_id)) || l.indicator_raw || '指标';
          const flagTxt = l.flag === 'low' ? '偏低' : (l.flag === 'high' ? '偏高' : '异常');
          return `${nm} ${labValue(l)} ${flagTxt}`;
        });
      const abnText = abn.slice(0, 2).join(' · ');
      const row = el('div', { class: 'mm-row' }, [
        el('span', { class: 'mm-row__dot', 'aria-hidden': 'true' }),
        el('span', { class: 'mm-row__date', text: date(r.visit_date) ? date(r.visit_date).slice(5) : DASH }),
        el('span', { class: 'mm-row__t', text: r.title || '未命名病历', title: r.title || '' }),
      ]);
      if (abnText) row.appendChild(el('span', { class: 'mm-row__abn', text: abnText, title: abnText }));
      list.appendChild(row);
    });
    if (!rows.length) list.appendChild(el('div', { class: 'mm-none', text: '该成员暂无时间轴记录' }));
    card.appendChild(list);

    const pager = el('div', { class: 'mm-pager' }, [
      el('span', { class: 'mm-pager__info', text: `共 ${allRows.length} 条 · 第 ${tlPage}/${pageCount} 页` }),
      el('div', { class: 'mm-pager__btns' }, [
        el('button', {
          class: 'mm-pager__btn mm-pager__prev', type: 'button',
          disabled: tlPage <= 1, onClick: () => setTlPage(tlPage - 1),
        }, [
          mIcon('chevron-left', 'mm-pager__ico'),
          el('span', { text: '上一页' }),
        ]),
        el('button', {
          class: 'mm-pager__btn mm-pager__next', type: 'button',
          disabled: tlPage >= pageCount, onClick: () => setTlPage(tlPage + 1),
        }, [
          el('span', { text: '下一页' }),
          mIcon('chevron-right', 'mm-pager__ico'),
        ]),
      ]),
    ]);
    card.appendChild(pager);
    root.appendChild(card);
  }

  try {
    await load();
  } catch (e) {
    console.warn('[m-member] 成员加载失败：', e && e.message);
    errorState('成员不存在', (e && e.message) || '未找到该成员');
    return root;
  }
  if (!member || !member.id) {
    errorState('成员不存在', '未找到该成员');
    return root;
  }
  paint();
  return root;
}

export default { render };
