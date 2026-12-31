/**
 * P18a-1 移动端首页（#/overview，tabbar overview 变体由 m-shell 提供）。
 *
 * 几何：根元素 `.m-overview` 390×800（= 844 − 状态栏 44），CSS 内 top 均为「基线 y − 44」。
 * 数据：`GET /api/overview`（cards / reminders）
 *      + `GET /api/records?verified=0`（待核对卡）
 *      + `GET /api/costs/summary?year=`（近 6 个月柱图、年度合计）
 *      + `GET /api/costs?from=本月1日&to=今日`（本月费用构成，同桌面 P02 口径）。
 * 热区：本页只提供内容区；tabbar 5 个 nav 热区由 m-shell 提供（内容区不得越过 y=772，
 *      费用卡底边正好 772）。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { overview as overviewApi, costs as costsApi, records as recordsApi } from '../../api.js';
import { money, monthLabel, costCategoryLabel, date } from '../../format.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteAnyMember } from '../../store.js';

/** 金额：整数不带小数 */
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

function greeting() {
  const h = new Date().getHours();
  if (h < 6) return '夜深了';
  if (h < 12) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

function errorPanel(title, desc) {
  return el('div', { class: 'fh-todo mo-error' }, [
    el('div', { class: 'fh-todo__title', text: title }),
    el('div', { class: 'fh-todo__desc', text: desc }),
  ]);
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, user:object|null}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-overview.css');

  const root = el('div', { class: 'm-overview' });
  const userName = (ctx && ctx.user && (ctx.user.display_name || ctx.user.username)) || '访客';

  let ov = null;
  let summary = null;
  let monthCosts = [];
  let pendingRecs = [];
  try {
    ov = await overviewApi();
    const today = String((ov && ov.today) || '').slice(0, 10);
    const year = Number(today.slice(0, 4)) || new Date().getFullYear();
    const monthStr = today.slice(0, 7) || `${year}-01`;
    [summary, monthCosts, pendingRecs] = await Promise.all([
      costsApi.summary({ year }),
      costsApi.list({ from: `${monthStr}-01`, to: today || undefined, limit: 1000 }),
      recordsApi.list({ verified: 0, limit: 3 }).catch((e) => { console.warn('[m-overview] 待核对列表失败：', e && e.message); return []; }),
    ]);
  } catch (e) {
    console.warn('[m-overview] 首页数据加载失败：', e && e.message);
    root.appendChild(errorPanel('首页数据加载失败', (e && e.message) || '未知错误'));
    return root;
  }

  const cards = ov.cards || {};
  const rem = ov.reminders || { total: 0, overdue: 0, soon: 0, policy_expiring: 0 };
  const months = Array.isArray(summary && summary.months) ? summary.months : [];
  const today = String(ov.today || '').slice(0, 10);
  const year = Number(today.slice(0, 4)) || new Date().getFullYear();
  const monthStr = today.slice(0, 7) || `${year}-01`;

  /* ---------- 头像 [336,48,34,34] + 问候 [20,53.5] ---------- */
  root.appendChild(el('div', { class: 'mo-avatar', 'data-name': '头像', text: String(userName).slice(0, 1).toUpperCase() }));
  root.appendChild(el('div', { class: 'mo-greet', text: `${greeting()}，${userName}` }));

  /* ---------- 提醒条 [16,94,358,37] ---------- */
  const alertText = `${Number(rem.overdue) || 0} 条复诊逾期 · ${Number(rem.policy_expiring) || 0} 张保单将到期`;
  const alertBtn = el('button', { class: 'mo-alert', type: 'button', 'data-name': '提醒条' }, [
    mIcon('bell', 'mo-alert__ico'),
    el('span', { class: 'mo-alert__text', text: alertText }),
  ]);
  alertBtn.addEventListener('click', () => {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate('#/reminders');
  });
  root.appendChild(alertBtn);

  /* ---------- 4 个快捷卡 @y143 ---------- */
  // 写入口门控：「拍照上传」= POST /api/upload（acl.requireWrite 成员）→ 无可写成员（store.canWriteAnyMember）
  // 时整块不渲染，避免只读账号点了 403；搜索 / 指标 / 费用为只读入口，保持不变。
  const quickDefs = [
    ...(canWriteAnyMember() ? [{ cls: 'mo-quick--main', label: '拍照上传', hash: '#/capture', icon: 'camera' }] : []),
    { cls: 'mo-quick--2', label: '搜索', hash: '#/search', icon: 'search' },
    { cls: 'mo-quick--3', label: '指标', hash: '#/indicators', icon: 'activity' },
    { cls: 'mo-quick--4', label: '费用', hash: '#/costs', icon: 'wallet' },
  ];
  for (const q of quickDefs) {
    const btn = el('button', { class: `mo-quick ${q.cls}`, type: 'button' }, [
      mIcon(q.icon, 'mo-quick__ico'),
      el('span', { class: 'mo-quick__label', text: q.label }),
    ]);
    btn.addEventListener('click', () => {
      if (ctx && typeof ctx.navigate === 'function') ctx.navigate(q.hash);
    });
    root.appendChild(btn);
  }

  /* ---------- 卡 1：待核对 [16,229,358,187] ---------- */
  const pendingNum = Number(cards.pending_verify) || 0;
  const pendingCard = el('div', { class: 'mo-card mo-card--pending' }, [
    el('div', { class: 'mo-card__title', text: `待核对（${pendingNum}）` }),
  ]);
  const moreLink = el('a', { class: 'mo-card__more', href: '#/records', text: '全部 ›' });
  pendingCard.appendChild(moreLink);

  const pendingRows = Array.isArray(pendingRecs) ? pendingRecs.slice(0, 3) : [];
  if (!pendingRows.length) pendingCard.appendChild(el('div', { class: 'mo-empty', text: '暂无待核对报告' }));
  pendingRows.forEach((r, i) => {
    const href = `#/records/${r.id}`;
    const title = r.title || '未命名病历';
    const meta = `${r.member_name || '—'} · ${r.category || '其他'}${date(r.visit_date) ? ` · ${date(r.visit_date)}` : ''}`;
    const row = el('a', { class: 'mo-prow', href, style: { top: `${40 + i * 48}px` } }, [
      el('span', { class: 'mo-prow__t', text: title, title }),
      el('span', { class: 'mo-prow__m', text: meta }),
      el('span', { class: 'mo-prow__go', text: '去核对' }),
    ]);
    pendingCard.appendChild(row);
  });
  root.appendChild(pendingCard);

  /* ---------- 卡 2：近 6 个月费用 + 本月构成 [16,428,358,344] ---------- */
  const costCard = el('div', { class: 'mo-card mo-card--cost' }, [
    el('div', { class: 'mo-card__title', text: '近 6 个月费用' }),
    el('div', { class: 'mo-unit', text: `单位：元 · 年度 ${moneyAuto((summary && summary.total && summary.total.amount_total) || 0)}` }),
  ]);

  // 柱图：6 个月，柱宽 24、步进 55.2、柱底 card-rel 148、最高 84
  const bars = [];
  for (let i = 5; i >= 0; i--) {
    const ym = shiftMonth(monthStr, -i);
    const m = months.find((x) => x.month === ym);
    bars.push({ ym, value: m ? Number(m.amount_total) || 0 : 0, current: ym === monthStr });
  }
  const maxVal = Math.max(1, ...bars.map((b) => b.value));
  bars.forEach((b, i) => {
    const h = Math.max(3, Math.round((b.value / maxVal) * 84));
    const left = 14 + i * 55.2;
    costCard.appendChild(el('div', {
      class: `mo-bar${b.current ? ' mo-bar--cur' : ''}`,
      style: { left: `${left}px`, top: `${148 - h}px`, height: `${h}px` },
      title: `${b.ym}：${b.value}`,
    }));
    costCard.appendChild(el('div', {
      class: 'mo-barlab',
      style: { left: `${left - 8}px` },
      text: monthLabel(b.ym),
    }));
  });

  // 本月费用构成（同 P02：按 category 聚合取前 3，最大类占满全宽）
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
  const maxCat = topCats.length ? topCats[0].amt : 0;

  costCard.appendChild(el('div', { class: 'mo-comp-title', text: '本月费用构成' }));
  costCard.appendChild(el('div', { class: 'mo-comp-total', text: moneyAuto(monthTotal) }));
  if (!topCats.length) {
    costCard.appendChild(el('div', { class: 'mo-empty', style: { top: '200px' }, text: '本月暂无费用记录' }));
  }
  topCats.forEach((row, i) => {
    const w = maxCat > 0 ? Math.max(0, Math.min(330, Math.round((row.amt / maxCat) * 330))) : 0;
    const tone = ['', ' mo-crow__fill--b', ' mo-crow__fill--c'][i] || '';
    costCard.appendChild(el('div', { class: 'mo-crow', style: { top: `${202 + i * 30}px` } }, [
      el('span', { class: 'mo-crow__n', text: costCategoryLabel(row.cat) }),
      el('span', { class: 'mo-crow__a', text: moneyAuto(row.amt) }),
      el('span', { class: 'mo-crow__track' }, [
        el('span', { class: `mo-crow__fill${tone}`, style: { width: `${w}px` } }),
      ]),
    ]));
  });
  costCard.appendChild(el('div', {
    class: 'mo-tip',
    text: `医保支付 ${moneyAuto(monthInsurance)} · 自付 ${moneyAuto(monthSelf)} · 年度合计 ${moneyAuto((summary && summary.total && summary.total.amount_total) || 0)}`,
  }));
  root.appendChild(costCard);

  return root;
}

export default { render };
