/**
 * P04 成员详情。
 * 几何：内容区左上角 (264,85)；根元素 1152×791。
 *
 * 口径（决议 §5）：
 *   - 时间轴：records?member_id= 按 visit_date 倒序；异常行取该病历 lab_results 中 flag != 'normal' 的项，
 *     拼「异常：<指标> <值><单位> 偏高/偏低」；无异常则不渲染异常行 → 行高 76 降为 58。
 *     分页：每页固定 PAGE_SIZE=10 条，卡底 .p04-pager 常驻「共 N 条 · 第 X/Y 页」+ 上一页/下一页
 *     （边界 disabled，切筛选重置第 1 页，切页滚回顶部）；列表区 .p04-tl 卡内滚动，不撑出卡片。
 *   - 关键指标（近 3 次）：该成员 lab_results 中 confirmed=1 且 record_verified=1 且 indicator_id 非空的项，
 *     按指标分组取最近 3 个 report_date 的值；最多 4 个指标（异常优先，其次字典 id 升序）。
 *     聚合口径复用 p09-indicators.js 导出的 labVerifiedOk（全站唯一实现，不另写第二份判定）。
 *   - 时间轴异常行是明细展示：不过滤 confirmed/record_verified（与 P07 病历详情指标表同口径）。
 *   - 费用摘要：costs/summary?member_id=&year= 的 total（合计 / 医保 / 自付）。
 *   - 保单摘要：policies?member_id= 前 3 份；卡高固定 345，内容不满时下方留白。
 *
 * 热区（决议 §2）：
 *   - 「健康趋势」nav → #/indicators/<id>/trend，id 取该成员有 confirmed=1 且 record_verified=1 趋势点的第一个指标；无则取字典第一个指标。
 *   - 「复诊准备」nav → #/reminders。
 *   - 「编辑档案」无热区校验 → 打开编辑弹窗。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  members as membersApi, records as recordsApi, lab as labApi,
  indicators as indicatorsApi, costs as costsApi, policies as policiesApi,
} from '../api.js';
import { money, date, numTrim, categoryShort, categoryChipClass } from '../format.js';
import { openMemberModal, openDeleteMemberModal, canDeleteMember } from './p03-members.js';
// 统计/趋势/聚合类统一口径（confirmed=1 且 record_verified=1）：复用 p09 唯一实现，见其 labVerifiedOk 注释
import { labVerifiedOk } from './p09-indicators.js';
import store from '../store.js';

const PERSON_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<circle cx="8" cy="3.6" r="3.2" fill="#fff"/>'
  + '<path d="M1 16c0-3.9 3.1-6.6 7-6.6s7 2.7 7 6.6H1Z" fill="#fff"/></svg>';

const FILE_SVG = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">'
  + '<path d="M5 2.4h6.6L16 6.8v10.8H5V2.4Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
  + '<path d="M11.4 2.6v4.4H16" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';

const FILTERS = [
  { key: 'all', label: '全部', cat: '' },
  { key: 'visit', label: '就诊', cat: '就诊记录' },
  { key: 'exam', label: '检查报告', cat: '检查报告' },
  { key: 'lab', label: '化验', cat: '化验' },
  { key: 'med', label: '用药', cat: '用药记录' },
  { key: 'vac', label: '疫苗', cat: '疫苗接种' },
];

const FLAG_TEXT = { high: '偏高', low: '偏低', abnormal_text: '异常' };

/** 时间轴分页：每页固定 10 条（卡高固定 687，列表区可滚动，页脚分页条常驻底部） */
const PAGE_SIZE = 10;
/** 保单卡固定 345 高：最多就地展示 3 份，超出走「查看全部 N 份保单」跳 #/policies（数据始终可访问） */
const POLICY_MAX = 3;

function todayLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function daysBetween(from, to) {
  const a = new Date(`${from}T00:00:00`).getTime();
  const b = new Date(`${to}T00:00:00`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
}

function ageOf(birth, today) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birth || ''));
  const t = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(today || ''));
  if (!m || !t) return null;
  let age = Number(t[1]) - Number(m[1]);
  if (Number(t[2]) < Number(m[2]) || (Number(t[2]) === Number(m[2]) && Number(t[3]) < Number(m[3]))) age -= 1;
  return age >= 0 ? age : null;
}

function moneyAuto(v, opts = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return money(n, { ...opts, decimals: Number.isInteger(n) ? 0 : 1 });
}

function labName(l) {
  return l.indicator_name || l.indicator_raw || '未命名指标';
}

function labValueText(l) {
  if (l.value_num !== null && l.value_num !== undefined && l.value_num !== '') {
    return `${numTrim(l.value_num)}${l.unit ? ` ${l.unit}` : ''}`;
  }
  return String(l.value_text || '—');
}

/** 「异常：尿酸 458 umol/L 偏高 · 低密度脂蛋白 3.42 mmol/L 偏高」 */
function abnormalLine(labs) {
  const items = (labs || []).filter((l) => l.flag && l.flag !== 'normal');
  if (!items.length) return '';
  const parts = items.map((l) => {
    const flag = FLAG_TEXT[l.flag] || '异常';
    if (l.flag === 'abnormal_text') {
      const txt = String(l.abnormal_note || l.value_text || '').trim();
      return `${labName(l)}${txt ? ` ${txt}` : ''}`;
    }
    return `${labName(l)} ${labValueText(l)} ${flag}`;
  });
  return `异常：${parts.join(' · ')}`;
}

function refText(p) {
  if (p.ref_text) return `参考 ${p.ref_text}`;
  if (p.ref_low !== null && p.ref_low !== undefined && p.ref_high !== null && p.ref_high !== undefined) {
    return `参考 ${numTrim(p.ref_low)}-${numTrim(p.ref_high)}`;
  }
  if (p.ref_high !== null && p.ref_high !== undefined) return `参考 <${numTrim(p.ref_high)}`;
  if (p.ref_low !== null && p.ref_low !== undefined) return `参考 >${numTrim(p.ref_low)}`;
  return '参考 —';
}

/* ------------------------------ 页面 ------------------------------ */

/**
 * @param {{hash:string, params:{id:string}, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p04-member'));

  const memberId = Number(ctx.params && ctx.params.id);
  if (!memberId) throw new Error('成员 id 非法');

  const today = todayLocal();
  const year = Number(today.slice(0, 4));

  const [member, recs, labs, indicators, summary, policies] = await Promise.all([
    membersApi.get(memberId),
    recordsApi.list({ member_id: memberId, limit: 1000 }),
    labApi.list({ member_id: memberId, limit: 1000 }),
    indicatorsApi.list(),
    costsApi.summary({ member_id: memberId, year }),
    policiesApi.list({ member_id: memberId }),
  ]);

  const recordList = Array.isArray(recs) ? recs : [];
  const labList = Array.isArray(labs) ? labs : [];
  const polList = Array.isArray(policies) ? policies : [];
  const indDict = Array.isArray(indicators) ? indicators : [];

  if (ctx.setTitle) ctx.setTitle(`成员详情 · ${member.name || ''}`);

  /* ---------------- 数据派生 ---------------- */
  const labsByRecord = new Map();
  for (const l of labList) {
    const k = Number(l.record_id);
    if (!labsByRecord.has(k)) labsByRecord.set(k, []);
    labsByRecord.get(k).push(l);
  }

  // 有 confirmed=1 且 record_verified=1 趋势点的第一个指标（按 lab id 升序）；无则字典第一个
  const confirmedLabs = labList
    .filter((l) => Number(l.confirmed) === 1 && l.indicator_id && labVerifiedOk(l))
    .slice()
    .sort((a, b) => Number(a.id) - Number(b.id));
  const trendIndicatorId = confirmedLabs.length
    ? Number(confirmedLabs[0].indicator_id)
    : (indDict.length ? Number(indDict[0].id) : 1);

  // 关键指标分组（近 3 次）：聚合口径 confirmed=1 且 record_verified=1（labVerifiedOk，同 P09 表格 / 趋势图）
  const groups = new Map();
  for (const l of labList) {
    if (Number(l.confirmed) !== 1 || !l.indicator_id || !labVerifiedOk(l)) continue;
    const gid = Number(l.indicator_id);
    let g = groups.get(gid);
    if (!g) {
      g = { id: gid, name: labName(l), unit: l.unit || '', points: [] };
      groups.set(gid, g);
    }
    g.points.push({
      date: String(l.report_date || ''),
      valueText: labValueText(l),
      value: l.value_num,
      flag: l.flag || 'normal',
      ref: refText(l),
    });
  }
  const groupList = [...groups.values()].map((g) => {
    g.points.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    g.last3 = g.points.slice(-3);
    g.abnormal = g.last3.some((p) => p.flag && p.flag !== 'normal');
    return g;
  }).sort((a, b) => (Number(b.abnormal) - Number(a.abnormal)) || (a.id - b.id)).slice(0, 4);

  const root = el('div', { class: 'p04' });

  /* ================= 头卡 [264,85,1152,88] ================= */
  const age = ageOf(member.birth_date, today);
  const tagBits = [member.relationship, member.gender, age !== null ? `${age} 岁` : ''].filter(Boolean);
  const notes = String(member.notes || '').trim();
  const histText = notes ? (/^既往史/.test(notes) ? notes : `既往史：${notes}`) : '既往史：暂无记录';

  const hero = el('div', { class: 'p04-hero' }, [
    el('span', { class: 'p04-hero__avatar', 'aria-hidden': 'true', html: PERSON_SVG }),
    el('span', { class: 'p04-hero__name', text: member.name || '未命名' }),
    el('span', { class: 'p04-hero__tag', text: tagBits.join(' · ') || '—' }),
    el('span', { class: 'p04-hero__hist', text: histText, title: histText }),
    el('a', { class: 'p04-btn p04-btn--trend', href: `#/indicators/${trendIndicatorId}/trend` }, [el('span', { text: '健康趋势' })]),
    el('a', { class: 'p04-btn p04-btn--prep', href: '#/reminders' }, [el('span', { text: '复诊准备' })]),
    // 写入口门控：PUT /api/members/:id = acl.requireWrite（viewer 恒 403、member 需 write 授权）→ 不可写成员不渲染
    store.canWriteMember(member.id)
      ? el('button', { class: 'p04-btn p04-btn--edit', type: 'button', onClick: () => openMemberModal(ctx, member, () => ctx.navigate(ctx.hash)) }, [
        el('span', { text: '编辑档案' }),
      ])
      : null,
  ]);
  // 删除成员：仅 owner 可见（后端 manage_members 不放 admin，非 owner 点了必 403）
  if (canDeleteMember(ctx)) {
    hero.appendChild(el('button', {
      class: 'p04-btn p04-btn--del', type: 'button',
      onClick: () => openDeleteMemberModal(member, () => ctx.navigate('#/members'), {
        records: recordList.length,
        labs: labList.length,
        policies: polList.length,
      }),
    }, [el('span', { text: '删除成员' })]));
  }
  root.appendChild(hero);

  /* ================= 左卡：健康时间轴 [264,189,756,687] ================= */
  const leftCard = el('div', { class: 'p04-timeline-card' });

  const tl = el('div', { class: 'p04-tl' });
  let activeFilter = 'all';
  let page = 1;

  // 分页条：常驻左卡底部（.p04-pager 绝对定位 bottom），列表区 .p04-tl 只到它上方，互不覆盖
  const pagerInfo = el('span', { class: 'p04-pager__info' });
  const prevBtn = el('button', {
    class: 'p04-pager__btn p04-pager__prev', type: 'button',
    onClick: () => gotoPage(page - 1),
  }, [el('span', { text: '上一页' })]);
  const nextBtn = el('button', {
    class: 'p04-pager__btn p04-pager__next', type: 'button',
    onClick: () => gotoPage(page + 1),
  }, [el('span', { text: '下一页' })]);
  const pager = el('div', { class: 'p04-pager' }, [
    pagerInfo,
    el('div', { class: 'p04-pager__btns' }, [prevBtn, nextBtn]),
  ]);

  function gotoPage(p) {
    const def = FILTERS.find((f) => f.key === activeFilter) || FILTERS[0];
    const total = recordList.filter((r) => !def.cat || r.category === def.cat).length;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const next = Math.min(Math.max(1, p), pageCount);
    if (next === page) return;
    page = next;
    paintTimeline();
    tl.scrollTop = 0;   // 切页后列表滚回顶部
  }

  function paintTimeline() {
    tl.textContent = '';
    const def = FILTERS.find((f) => f.key === activeFilter) || FILTERS[0];
    const rows = recordList.filter((r) => !def.cat || r.category === def.cat);
    const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    if (page > pageCount) page = pageCount;
    if (page < 1) page = 1;
    if (!rows.length) {
      tl.appendChild(el('div', { class: 'p04-empty', text: '该分类下暂无病历记录' }));
    }
    for (const r of rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)) {
      const ab = abnormalLine(labsByRecord.get(Number(r.id)) || []);
      const subBits = [r.hospital, r.department].filter(Boolean);
      const ev = el('a', { class: `p04-ev${ab ? ' p04-ev--ab' : ''}`, href: `#/records/${r.id}` }, [
        el('span', { class: 'p04-ev__date', text: date(r.visit_date) || date(r.created_at) || '—' }),
        el('span', { class: 'p04-ev__ecol' }, [
          el('span', { class: 'p04-ev__er' }, [
            el('span', { class: 'p04-ev__title', text: r.title || '未命名病历' }),
            el('span', { class: `p04-ev__chip ${categoryChipClass(r.category)}`, text: categoryShort(r.category) }),
          ]),
          el('span', { class: 'p04-ev__sub', text: subBits.join(' · ') || '—' }),
          ab ? el('span', { class: 'p04-ev__ab', text: ab }) : null,
        ]),
      ]);
      tl.appendChild(ev);
    }
    pagerInfo.textContent = `共 ${rows.length} 条 · 第 ${page}/${pageCount} 页`;
    prevBtn.disabled = page <= 1;
    nextBtn.disabled = page >= pageCount;
  }

  const lhead = el('div', { class: 'p04-lhead' }, [
    el('span', { class: 'p04-lhead__title', text: '健康时间轴' }),
  ]);
  const tabs = el('div', { class: 'p04-tabs' });
  for (const f of FILTERS) {
    const btn = el('button', {
      class: `p04-tab${f.key === activeFilter ? ' is-active' : ''}`,
      type: 'button', 'data-filter': f.key,
    }, [el('span', { text: f.label })]);
    btn.addEventListener('click', () => {
      activeFilter = f.key;
      page = 1;   // 切筛选重置回第 1 页
      for (const b of tabs.children) b.classList.toggle('is-active', b.getAttribute('data-filter') === f.key);
      paintTimeline();
      tl.scrollTop = 0;
    });
    tabs.appendChild(btn);
  }
  lhead.appendChild(tabs);
  leftCard.appendChild(lhead);
  leftCard.appendChild(tl);
  leftCard.appendChild(pager);
  paintTimeline();
  root.appendChild(leftCard);

  /* ================= 右 1：关键指标（近 3 次）[1036,189,380,215] ================= */
  const indCard = el('div', { class: 'p04-ind' }, [
    el('div', { class: 'p04-cardhead' }, [
      el('span', { class: 'p04-cardhead__t', text: '关键指标（近 3 次）' }),
      el('a', { class: 'p04-cardhead__m', href: '#/indicators' }, [el('span', { text: '指标库 ›' })]),
    ]),
  ]);
  if (!groupList.length) {
    indCard.appendChild(el('div', { class: 'p04-empty p04-empty--ind', text: '暂无已确认的指标结果' }));
  }
  groupList.forEach((g, i) => {
    const latest = g.last3[g.last3.length - 1];
    const hist = g.last3
      .map((p) => `${p.date ? p.date.slice(0, 4) : '—'}:${p.value !== null && p.value !== undefined ? numTrim(p.value) : p.valueText}`)
      .join(' · ');
    indCard.appendChild(el('div', { class: `p04-ind__row p04-ind__row--${i + 1}` }, [
      el('span', { class: 'p04-ind__name', text: g.name }),
      el('span', { class: 'p04-ind__hist', text: hist }),
      el('span', { class: `p04-ind__val${g.abnormal ? ' is-abnormal' : ''}`, text: latest ? latest.valueText : '—' }),
      el('span', { class: 'p04-ind__ref', text: latest ? latest.ref : '' }),
    ]));
  });
  root.appendChild(indCard);

  /* ================= 右 2：当年费用 [1036,420,380,95] ================= */
  const total = (summary && summary.total) || {};
  const costCard = el('div', { class: 'p04-cost' }, [
    el('div', { class: 'p04-cardhead' }, [
      el('span', { class: 'p04-cardhead__t', text: `${year} 年费用` }),
      el('a', { class: 'p04-cardhead__m', href: '#/costs' }, [el('span', { text: '明细 ›' })]),
    ]),
    el('div', { class: 'p04-cost__col p04-cost__col--1' }, [
      el('span', { class: 'p04-cost__v p04-cost__v--1', text: moneyAuto(total.amount_total) }),
      el('span', { class: 'p04-cost__l', text: '合计' }),
    ]),
    el('div', { class: 'p04-cost__col p04-cost__col--2' }, [
      el('span', { class: 'p04-cost__v p04-cost__v--2', text: moneyAuto(total.amount_insurance) }),
      el('span', { class: 'p04-cost__l', text: '医保支付' }),
    ]),
    el('div', { class: 'p04-cost__col p04-cost__col--3' }, [
      el('span', { class: 'p04-cost__v p04-cost__v--3', text: moneyAuto(total.amount_self) }),
      el('span', { class: 'p04-cost__l', text: '自付' }),
    ]),
  ]);
  root.appendChild(costCard);

  /* ================= 右 3：保险文件 [1036,531,380,345]（卡高固定 345） ================= */
  const polCard = el('div', { class: 'p04-policy' }, [
    el('div', { class: 'p04-cardhead' }, [
      el('span', { class: 'p04-cardhead__t', text: '保险文件' }),
      el('a', { class: 'p04-cardhead__m', href: '#/policies' }, [el('span', { text: '全部 ›' })]),
    ]),
  ]);
  if (!polList.length) {
    polCard.appendChild(el('div', { class: 'p04-empty p04-empty--pol', text: '该成员暂无保单' }));
  }
  polList.slice(0, POLICY_MAX).forEach((p, i) => {
    const exp = date(p.expiry_date);
    const left = exp ? daysBetween(today, exp) : null;
    const soon = left !== null && left >= 0 && left <= 30;
    const dateLine = exp ? `保障期至 ${exp}` : '长期有效';
    polCard.appendChild(el('div', { class: `p04-pol p04-pol--${i + 1}` }, [
      el('span', { class: 'p04-pol__ico', 'aria-hidden': 'true', html: FILE_SVG }),
      el('span', { class: 'p04-pol__name', text: p.product_name || '未命名保单', title: p.product_name || '' }),
      el('span', { class: 'p04-pol__amt', text: `保费 ${moneyAuto(p.premium)}`, title: `保费 ${moneyAuto(p.premium)}` }),
      el('span', { class: `p04-pol__date${soon ? ' is-danger' : ''}`, text: dateLine, title: dateLine }),
    ]));
  });
  polCard.appendChild(el('div', { class: 'p04-polfoot' }, [
    // 写入口门控：录入保单 / 上传电子保单 = POST /api/policies 与 /api/upload → 需成员可写
    store.canWriteMember(member.id)
      ? el('button', { class: 'p04-polfoot__btn', type: 'button', onClick: () => ctx.navigate('#/policies') }, [
        el('span', { text: '添加保单 / 上传电子保单' }),
      ])
      : null,
    el('span', { class: 'p04-polfoot__note', text: '到期自动提醒' }),
  ]));
  // 超出卡内固定 3 行的保单：显式提示并跳 #/policies（卡高 345 固定，列表区不撑出边框）
  if (polList.length > POLICY_MAX) {
    polCard.appendChild(el('a', { class: 'p04-polmore', href: '#/policies', title: `共 ${polList.length} 份保单，查看全部` }, [
      el('span', { text: `查看全部 ${polList.length} 份保单 ›` }),
    ]));
  }
  root.appendChild(polCard);

  return root;
}

export default { render };
