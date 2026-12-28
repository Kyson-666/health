/**
 * P02 首页概览。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（内容区 835 − padding 20/24）。
 *
 * 数据口径（决议 §5）：
 *   - 四 KPI 走 GET /api/overview 的 cards；delta 文案见下。
 *   - 近 6 个月费用：GET /api/costs/summary?year=<今年> 的 months 取最近 6 个月 → createBarChart 默认参数。
 *   - 本月费用构成：GET /api/costs?from=<本月1日>&to=<今天> 按 category 聚合取前 3 类，进度条 218 宽按占比。
 *   - 最近上传报告：GET /api/overview 的 recent_uploads 前 6 条（实际条数渲染，行高 44 步进 54）。
 *
 * 热区约束（决议 §2）：待核对 KPI 卡与提醒条点击只开弹窗，**禁止跳转路由**
 *   —— 否则其后紧随的 nav 热区「查看全部 [280,631,138,32]」会落不到本页而失败。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { overview as overviewApi, records as recordsApi, costs as costsApi } from '../api.js';
import { createStatCard } from '../components/stat-card.js';
import { createBarChart } from '../components/chart-bar.js';
import { openModal } from '../components/modal.js';
import {
  money, date, monthLabel, percent, categoryShort, categoryChipClass, costCategoryLabel,
} from '../format.js';

const ALERT_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<circle cx="8" cy="8" r="7" fill="currentColor"/>'
  + '<path d="M8 4.2v4.7" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>'
  + '<circle cx="8" cy="11.4" r="0.9" fill="#fff"/></svg>';

const INFO_SVG = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">'
  + '<circle cx="7" cy="7" r="6" stroke="currentColor" stroke-width="1.2"/>'
  + '<path d="M7 6.2v3.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>'
  + '<circle cx="7" cy="4.3" r="0.8" fill="currentColor"/></svg>';

/** 无关联病历时，用附件 doc_kind 反推一个分类（避免编造数据） */
const DOC_KIND_CAT = {
  保单: '保险文件', 报告: '检查报告', 影像: '检查报告', 发票: '其他', 病历截图: '其他', 其他: '其他',
};

/** 金额：整数不带小数，非整数保留 1 位（demo 年度 2204.5） */
function moneyAuto(v, opts = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return money(n, { ...opts, decimals: Number.isInteger(n) ? 0 : 1 });
}

function shiftMonth(ym, delta) {
  const [y, m] = String(ym).split('-').map(Number);
  const idx = y * 12 + (m - 1) + delta;
  const ny = Math.floor(idx / 12);
  return `${ny}-${String(idx - ny * 12 + 1).padStart(2, '0')}`;
}

/* ------------------------------ 弹窗（action 热区，不跳路由） ------------------------------ */

function openRemindersModal(navigate, ov) {
  const items = (ov.reminders && Array.isArray(ov.reminders.items)) ? ov.reminders.items : [];
  const list = el('div', { class: 'p02-mlist' });
  if (!items.length) list.appendChild(el('div', { class: 'p02-mempty', text: '暂无复诊或保单到期提醒' }));
  let modal = null;
  for (const it of items) {
    const href = it.kind === 'record' ? `#/records/${it.id}` : '#/policies';
    const row = el('a', { class: 'p02-mrow', href }, [
      el('span', { class: `p02-mdot ${it.level === 'red' ? 'is-red' : 'is-orange'}` }),
      el('span', { class: 'p02-mmain' }, [
        el('span', { class: 'p02-mtitle', text: it.title }),
        el('span', { class: 'p02-mmeta', text: `${it.member_name} · ${it.reason} · ${it.date}` }),
      ]),
      el('span', { class: 'p02-mgo', text: it.kind === 'record' ? '病历 ›' : '保单 ›' }),
    ]);
    row.addEventListener('click', () => { if (modal) modal.close('nav'); });
    list.appendChild(row);
  }
  const closeBtn = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '关闭' });
  const foot = el('div', { style: { display: 'contents' } }, [closeBtn]);
  modal = openModal({ title: '复诊提醒与保单到期', body: list, foot, width: 520 });
  closeBtn.addEventListener('click', () => modal.close('close'));
  return modal;
}

async function openPendingModal(navigate) {
  let rows = [];
  try {
    rows = await recordsApi.list({ verified: 0, limit: 200 });
  } catch (e) {
    console.warn('[p02] 待核对列表加载失败：', e && e.message);
  }
  const list = el('div', { class: 'p02-mlist' });
  if (!rows.length) list.appendChild(el('div', { class: 'p02-mempty', text: '暂无待核对报告' }));
  let modal = null;
  for (const r of rows) {
    const href = `#/records/${r.id}`;
    const row = el('a', { class: 'p02-mrow', href }, [
      el('span', { class: 'p02-mdot is-orange' }),
      el('span', { class: 'p02-mmain' }, [
        el('span', { class: 'p02-mtitle', text: r.title || '未命名病历' }),
        el('span', { class: 'p02-mmeta', text: `${r.member_name || '—'} · ${r.category || '—'} · ${date(r.visit_date) || date(r.created_at) || '—'}` }),
      ]),
      el('span', { class: 'p02-mgo', text: '核对 ›' }),
    ]);
    row.addEventListener('click', () => { if (modal) modal.close('nav'); });
    list.appendChild(row);
  }
  const closeBtn = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '关闭' });
  const foot = el('div', { style: { display: 'contents' } }, [closeBtn]);
  modal = openModal({ title: '待核对报告', body: list, foot, width: 520 });
  closeBtn.addEventListener('click', () => modal.close('close'));
  return modal;
}

/* ------------------------------ 页面 ------------------------------ */

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, user:object}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p02-overview'));

  const ov = await overviewApi();
  const today = String(ov.today || '').slice(0, 10);
  const year = Number(today.slice(0, 4)) || new Date().getFullYear();
  const monthStr = today.slice(0, 7) || `${year}-01`;
  const monthStart = `${monthStr}-01`;

  const [recs, summary, monthCosts] = await Promise.all([
    recordsApi.list({ limit: 1000 }),
    costsApi.summary({ year }),
    costsApi.list({ from: monthStart, to: today || undefined, limit: 1000 }),
  ]);
  const recordList = Array.isArray(recs) ? recs : [];
  const recById = new Map(recordList.map((r) => [r.id, r]));
  const cards = ov.cards || {};
  const rem = ov.reminders || { total: 0, overdue: 0, soon: 0, policy_expiring: 0, items: [] };
  const months = Array.isArray(summary.months) ? summary.months : [];
  const yearTotal = (summary.total && Number(summary.total.amount_total)) || 0;
  const yearSelf = (summary.total && Number(summary.total.amount_self)) || 0;

  const root = el('div', { class: 'p02' });

  /* ---------- 提醒条 [264,85,1152,39] ---------- */
  if (Number(rem.total) > 0) {
    const alertText = `${rem.overdue} 条复诊已逾期，${rem.policy_expiring} 张保单将在 30 天内到期 —— 前往复诊提醒处理`;
    const icon = el('span', { class: 'p02-alert__icon', 'aria-hidden': 'true', html: ALERT_SVG });
    const alertBar = el('button', { class: 'p02-alert', type: 'button' }, [
      icon,
      el('span', { class: 'p02-alert__text', text: alertText }),
      el('span', { class: 'p02-alert__link', text: '查看 ›' }),
    ]);
    alertBar.addEventListener('click', () => openRemindersModal(ctx.navigate, ov));
    root.appendChild(alertBar);
  }

  /* ---------- 四 KPI 卡 [264/556/848/1140,140,276,105] ---------- */
  const curM = months.find((m) => m.month === monthStr);
  const prevM = months.find((m) => m.month === shiftMonth(monthStr, -1));
  let delta1 = '本月累计';
  let tone1 = '';
  if (curM && prevM && Number(prevM.amount_total) > 0) {
    const ratio = (Number(curM.amount_total) - Number(prevM.amount_total)) / Number(prevM.amount_total);
    delta1 = `较上月 ${percent(ratio, { sign: true })}`;
    tone1 = ratio >= 0 ? 'up' : 'down';
  }

  const kpiDefs = [
    {
      label: '本月医疗支出',
      value: moneyAuto(cards.month_cost, { space: true }),
      delta: delta1,
      deltaTone: tone1,
    },
    {
      label: '待核对报告',
      value: `${Number(cards.pending_verify) || 0} 份`,
      delta: 'AI 识别完成',
      deltaTone: 'warn',
      onClick: () => { openPendingModal(ctx.navigate); },
      title: '查看待核对报告',
    },
    {
      label: '年度累计支出',
      value: moneyAuto(cards.year_cost, { space: true }),
      delta: `自付 ${moneyAuto(yearSelf)}`,
      deltaTone: '',
    },
    {
      label: '家庭成员',
      value: `${Number(cards.member_count) || 0} 人`,
      delta: `${recordList.length} 条档案`,
      deltaTone: '',
    },
  ];

  const kpiRow = el('div', { class: 'p02-kpis' }, kpiDefs.map((d) => createStatCard({
    label: d.label,
    value: d.value,
    delta: d.delta,
    deltaTone: d.deltaTone,
    onClick: d.onClick || null,
    className: 'p02-kpi',
    title: d.title || '',
  })));
  root.appendChild(kpiRow);

  /* ---------- 左卡：最近上传的报告 [264,261,716,615] ---------- */
  const ups = (Array.isArray(ov.recent_uploads) ? ov.recent_uploads : []).slice(0, 6);
  const recWrap = el('div', { class: 'p02-recent' });
  recWrap.appendChild(el('div', { class: 'p02-card-head' }, [
    el('span', { class: 'p02-card-title', text: '最近上传的报告' }),
    el('a', { class: 'p02-card-more', href: '#/records' }, [el('span', { text: '全部 ›' })]),
  ]));
  const recList = el('div', { class: 'p02-reclist' });
  if (!ups.length) recList.appendChild(el('div', { class: 'p02-empty', text: '还没有上传过报告' }));
  for (const u of ups) {
    const rec = u.record_id ? recById.get(Number(u.record_id)) : null;
    const cat = rec ? rec.category : (DOC_KIND_CAT[u.doc_kind] || '其他');
    const title = u.record_title || u.original_name || '未命名文件';
    const meta = `${u.member_name || '—'} · ${(rec && rec.hospital) ? rec.hospital : (u.doc_kind || '其他')}`;
    recList.appendChild(el('div', { class: 'p02-rec' }, [
      el('span', { class: 'p02-rec__ico', 'aria-hidden': 'true' }, [el('span', { class: 'p02-rec__ico-box' })]),
      el('span', { class: 'p02-rec__title', text: title, title }),
      el('span', { class: 'p02-rec__meta', text: meta }),
      el('span', { class: `fh-chip p02-rec__chip ${categoryChipClass(cat)}`, text: categoryShort(cat) }),
      el('span', { class: 'p02-rec__date', text: date(u.uploaded_at) }),
    ]));
  }
  recWrap.appendChild(recList);
  recWrap.appendChild(el('div', { class: 'p02-recent-foot' }, [
    el('a', { class: 'p02-viewall', href: '#/records' }, [
      el('span', { text: `查看全部 ${recordList.length} 条病历` }),
    ]),
    el('span', { class: 'p02-recent-hint', text: '按上传时间倒序' }),
  ]));
  root.appendChild(recWrap);

  /* ---------- 右卡：近 6 个月费用 [996,261,420,615] ---------- */
  const costCard = el('div', { class: 'p02-costs' });
  costCard.appendChild(el('div', { class: 'p02-card-head' }, [
    el('span', { class: 'p02-card-title', text: '近 6 个月费用' }),
    el('span', { class: 'p02-costs__unit', text: '单位：元' }),
  ]));

  const bars = [];
  for (let i = 5; i >= 0; i--) {
    const ym = shiftMonth(monthStr, -i);
    const m = months.find((x) => x.month === ym);
    const val = m ? Number(m.amount_total) || 0 : 0;
    const isCur = ym === monthStr;
    bars.push({
      label: monthLabel(ym),
      value: val,
      current: isCur,
      valueText: isCur ? String(Math.round(val)) : '',
    });
  }
  costCard.appendChild(el('div', { class: 'p02-costs__chart' }, [createBarChart({ bars })]));

  costCard.appendChild(el('div', { class: 'p02-legend' }, [
    el('span', { class: 'p02-legend__item' }, [
      el('span', { class: 'p02-legend__dot p02-legend__dot--a' }),
      el('span', { class: 'p02-legend__t', text: '本月' }),
    ]),
    el('span', { class: 'p02-legend__item' }, [
      el('span', { class: 'p02-legend__dot p02-legend__dot--b' }),
      el('span', { class: 'p02-legend__t', text: '既往' }),
    ]),
    el('span', { class: 'p02-legend__item' }, [
      el('span', { class: 'p02-legend__dot p02-legend__dot--b' }),
      el('span', { class: 'p02-legend__t', text: `合计支出 ${moneyAuto(yearTotal)}` }),
    ]),
  ]));

  /* 本月费用构成 [1012,537,388,127] */
  const byCat = new Map();
  let monthTotal = 0;
  let monthInsurance = 0;
  let monthSelf = 0;
  for (const c of (Array.isArray(monthCosts) ? monthCosts : [])) {
    const amt = Number(c.amount_total) || 0;
    byCat.set(c.category, (byCat.get(c.category) || 0) + amt);
    monthTotal += amt;
    monthInsurance += Number(c.amount_insurance) || 0;
    monthSelf += Number(c.amount_self) || 0;
  }
  const topCats = [...byCat.entries()]
    .map(([cat, amt]) => ({ cat, amt }))
    .sort((a, b) => b.amt - a.amt)
    .slice(0, 3);

  const comp = el('div', { class: 'p02-comp' }, [
    el('span', { class: 'p02-comp__title', text: '本月费用构成' }),
    el('span', { class: 'p02-comp__total', text: moneyAuto(monthTotal) }),
  ]);
  if (!topCats.length) {
    comp.appendChild(el('span', { class: 'p02-comp__empty', text: '本月暂无费用记录' }));
  }
  const fillTones = ['p02-fill--a', 'p02-fill--b', 'p02-fill--c'];
  // 填充公式（主对话裁定）：最大类占满 180px，其余按比例；轨道恒 218px
  const maxCat = topCats.length ? topCats[0].amt : 0;
  topCats.forEach((row, i) => {
    const w = maxCat > 0 ? Math.max(0, Math.min(180, Math.round((row.amt / maxCat) * 180))) : 0;
    comp.appendChild(el('div', { class: `p02-cr p02-cr--${i + 1}` }, [
      el('span', { class: 'p02-cr__name', text: costCategoryLabel(row.cat) }),
      el('span', { class: 'p02-cr__amt', text: moneyAuto(row.amt) }),
      el('span', { class: 'p02-cr__track' }, [
        el('span', { class: `p02-cr__fill ${fillTones[i]}`, style: { width: `${w}px` } }),
      ]),
    ]));
  });
  costCard.appendChild(comp);

  costCard.appendChild(el('div', { class: 'p02-tip' }, [
    el('span', { class: 'p02-tip__icon', 'aria-hidden': 'true', html: INFO_SVG }),
    el('span', {
      class: 'p02-tip__text',
      text: `医保支付 ${moneyAuto(monthInsurance)} · 商保赔付 ¥0 · 自付 ${moneyAuto(monthSelf)}`,
    }),
  ]));

  root.appendChild(costCard);
  return root;
}

export default { render };
