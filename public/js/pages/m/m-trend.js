/**
 * P18d-2 移动端指标趋势（#/indicators/:id/trend，无 tabbar）。
 *
 * 几何：3 成员 chip 57×28 r14 @14/79/144,88；区间按钮 67×28 r8 @309,88；
 *      图表卡 362×280 r12 @14,126（BIG）；参考带 [36.1,203.36,317.8,74.13] bg #F0FAF9（BIG，DOM div）；
 *      来源卡 362×414 r12 @14,416（BIG）。
 * 数据：GET /api/indicators/:id/trend?member_id=（+ GET /api/records?limit=1000 取来源标题）；
 *      折线用 createLineChart（refLow/refHigh 传 null，参考带自绘）。
 * 错误态（指标不存在）→ .fh-todo 可见 + ready=1。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { indicators as indicatorsApi, members as membersApi, records as recordsApi } from '../../api.js';
import { createLineChart } from '../../components/chart-line.js';
import { numTrim, date } from '../../format.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';

/** 图表几何常量：绘图区左右边界与基线参考带对齐（36.1 / 317.8） */
const CHART_W = 362;
const CHART_H = 220;
const PAD = { top: 16, right: 22.1, bottom: 26, left: 22.1 };
const PLOT_W = CHART_W - PAD.left - PAD.right;   // 317.8
const PLOT_H = CHART_H - PAD.top - PAD.bottom;   // 178

const RANGES = [
  { key: '5y', label: '近 5 年 ∨', years: 5 },
  { key: '3y', label: '近 3 年 ∨', years: 3 },
  { key: 'all', label: '全部 ∨', years: 0 },
];

/** 单位显示归一：umol/L → μmol/L（仅显示层） */
function prettyUnit(u) {
  return String(u || '').replace(/^umol\/L$/i, 'μmol/L');
}

function errorPanel(title, desc, hash) {
  return el('div', { class: 'fh-todo mtr-error' }, [
    el('div', { class: 'fh-todo__title', text: title }),
    el('div', { class: 'fh-todo__desc', text: desc }),
    el('div', { class: 'fh-todo__code', text: String(hash || '') }),
  ]);
}

/** 指标标题：尿酸（UA）趋势（首个别名 ≤4 字符时进括号） */
function indicatorTitle(ind) {
  const name = String((ind && ind.name_std) || '指标');
  let alias = '';
  try {
    const arr = JSON.parse(String((ind && ind.aliases) || '[]'));
    if (Array.isArray(arr)) alias = String(arr.find((a) => a && String(a).length <= 4) || '');
  } catch { alias = ''; }
  return alias ? `${name}（${alias}）趋势` : `${name}趋势`;
}

/** 与 createLineChart 相同的 y 域与点位坐标（用于渲染 10px 数值标签） */
function pointCoords(values) {
  const ys = values.map((v) => Number(v));
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const span = hi - lo || Math.abs(hi) || 1;
  const yMin = lo - span * 0.12;
  const yMax = hi + span * 0.12;
  const n = ys.length;
  return ys.map((v, i) => ({
    x: PAD.left + (n === 1 ? PLOT_W / 2 : (i / (n - 1)) * PLOT_W),
    y: PAD.top + (1 - (v - yMin) / (yMax - yMin)) * PLOT_H,
  }));
}

/**
 * @param {{hash:string, params:{id:string}, query:{member_id?:string}, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-trend.css');

  const navigate = (ctx && typeof ctx.navigate === 'function') ? ctx.navigate : (h) => { location.hash = h; };
  const root = el('div', { class: 'm-trend' });
  const indId = String((ctx && ctx.params && ctx.params.id) || '').trim();
  const hash = String((ctx && ctx.hash) || '');

  if (!indId) {
    root.appendChild(errorPanel('缺少指标编号', '地址里没有指标编号，请从指标库进入。', hash));
    return root;
  }

  /* ---------- 成员 + 记录标题 ---------- */
  let members = [];
  const recordTitle = new Map();
  try {
    const [ms, rs] = await Promise.all([
      membersApi.list(),
      recordsApi.list({ limit: 1000 }),
    ]);
    members = Array.isArray(ms) ? ms : [];
    for (const r of (Array.isArray(rs) ? rs : [])) recordTitle.set(Number(r.id), r.title || '');
  } catch (e) {
    console.warn('[m-trend] 成员/记录列表加载失败：', e && e.message);
  }
  const wantMember = ctx && ctx.query ? String(ctx.query.member_id || '') : '';
  let memberId = (wantMember && members.some((m) => String(m.id) === wantMember))
    ? Number(wantMember)
    : (members[0] ? Number(members[0].id) : null);

  /* ---------- 首个请求（指标不存在 → 错误态） ---------- */
  let first = null;
  try {
    first = await indicatorsApi.trend(encodeURIComponent(indId), memberId ? { member_id: memberId } : {});
  } catch (e) {
    if (e && e.status === 404) {
      root.appendChild(errorPanel('指标不存在', `未找到指标 #${indId}，可能已被删除或链接有误。`, hash));
    } else {
      console.warn('[m-trend] 趋势数据加载失败：', e && e.message);
      root.appendChild(errorPanel('趋势数据加载失败', (e && e.message) || '未知错误', hash));
    }
    return root;
  }

  const indicator = (first && first.indicator) || {};
  let points = Array.isArray(first && first.points) ? first.points : [];
  let rangeKey = RANGES[0].key;

  /* ---------- 头部 ---------- */
  const backBtn = el('button', { class: 'mtr-back', type: 'button', 'aria-label': '返回' }, [
    mIcon('chevron-left', 'mtr-back__ico'),
  ]);
  backBtn.addEventListener('click', () => navigate('#/indicators'));
  root.appendChild(backBtn);
  root.appendChild(el('div', { class: 'mtr-title', text: indicatorTitle(indicator), title: indicatorTitle(indicator) }));

  /* ---------- 成员 chip ---------- */
  const chipBtns = members.map((m, i) => {
    const b = el('button', {
      class: `mtr-chip${Number(m.id) === memberId ? ' is-active' : ''}`,
      type: 'button',
      style: { left: `${14 + i * 65}px` },
      text: m.name,
    });
    b.addEventListener('click', () => {
      if (Number(m.id) === memberId) return;
      selectMember(Number(m.id)).catch((e) => {
        console.warn('[m-trend] 切换成员失败：', e && e.message);
      });
    });
    root.appendChild(b);
    return { btn: b, id: Number(m.id) };
  });

  /* ---------- 区间按钮 ---------- */
  const rangeBtn = el('button', { class: 'mtr-range', type: 'button', text: RANGES[0].label });
  rangeBtn.addEventListener('click', () => {
    const i = RANGES.findIndex((r) => r.key === rangeKey);
    rangeKey = RANGES[(i + 1) % RANGES.length].key;
    rangeBtn.textContent = RANGES.find((r) => r.key === rangeKey).label;
    paint();
  });
  root.appendChild(rangeBtn);

  /* ---------- 动态区（图表卡 / 参考带 / 来源卡） ---------- */
  const dyn = el('div');
  root.appendChild(dyn);

  function filteredPoints() {
    const def = RANGES.find((r) => r.key === rangeKey);
    if (!def || !def.years) return points;
    const now = new Date();
    const cutoffYear = now.getFullYear() - def.years + 1;
    return points.filter((p) => {
      const y = Number(String(p.report_date || '').slice(0, 4));
      return y && y >= cutoffYear;
    });
  }

  function paint() {
    dyn.textContent = '';
    const list = filteredPoints();
    const sorted = list.slice().sort((a, b) => String(a.report_date).localeCompare(String(b.report_date)));
    const unit = prettyUnit(indicator.unit_default || (sorted[0] && sorted[0].unit) || '');
    const refTpl = String(indicator.ref_template || '').trim();
    const last = sorted.length ? sorted[sorted.length - 1] : null;
    const lastFlag = last && (last.flag === 'high' || last.flag === 'low') ? last.flag : '';
    const arrow = lastFlag === 'high' ? ' ↑' : (lastFlag === 'low' ? ' ↓' : '');

    /* --- 图表卡 [14,126,362,280] --- */
    const chartCard = el('div', { class: 'mtr-card mtr-card--chart', 'data-name': '图表卡' });
    const titleBits = [unit || '数值'];
    if (refTpl) titleBits.push(`参考 ${refTpl}`);
    if (last) titleBits.push(`最新 ${numTrim(last.value_num)}${arrow}`);
    chartCard.appendChild(el('div', { class: 'mtr-card__t', text: titleBits.join(' · ') }));

    const chartBox = el('div', { class: 'mtr-chartbox' });
    chartCard.appendChild(chartBox);
    if (sorted.length) {
      chartCard.appendChild(el('div', {
        class: 'mtr-sub',
        text: `${String(sorted[0].report_date || '').slice(0, 7) || '—'} → ${String(last.report_date || '').slice(0, 7) || '—'} · 共 ${sorted.length} 点`,
      }));
    }
    dyn.appendChild(chartCard);

    if (!sorted.length) {
      chartCard.appendChild(el('div', { class: 'mtr-empty', text: '该成员暂无此指标数据' }));
    } else {
      /* 参考带（DOM div，BIG 门禁块；先于折线入 DOM → 带在下、线在上） */
      if (refTpl) {
        chartBox.appendChild(el('div', { class: 'mtr-band', 'data-name': '参考带' }, [
          el('span', { class: 'mtr-band__t', text: '参考范围' }),
        ]));
      }

      const chart = createLineChart({
        points: sorted.map((p) => ({
          x: String(p.report_date || ''),
          y: Number(p.value_num),
          label: '',
          flag: p.flag || 'normal',
        })),
        width: CHART_W,
        height: CHART_H,
        refLow: null,
        refHigh: null,
        unit,
        padding: PAD,
      });
      // createLineChart 的 y 轴刻度文字贴在 pad.left−6 右对齐，在 22.1 的左槽里会溢出到页外；
      // 基线移动屏也没有 y 轴刻度文字（只有参考范围 / 数值 / 年份），故移除 SVG 文本（保留网格线与折线）。
      for (const t of chart.querySelectorAll('text')) t.remove();
      chartBox.appendChild(chart);

      /* 点位数值标签（10px NUM 700） */
      const coords = pointCoords(sorted.map((p) => p.value_num));
      sorted.forEach((p, i) => {
        const c = coords[i];
        const flag = p.flag === 'high' ? 'high' : (p.flag === 'low' ? 'low' : '');
        dyn.appendChild(el('span', {
          class: `mtr-pt${flag ? ` is-${flag}` : ''}`,
          style: { left: `${14 + c.x}px`, top: `${82 + 40 + c.y - 14}px` },
          text: numTrim(p.value_num),
        }));
      });

      /* 横轴日期标签（9px faint） */
      const xlabs = el('div', { class: 'mtr-xlabs' });
      sorted.forEach((p, i) => {
        const n = sorted.length;
        const pct = n === 1 ? 50 : (i / (n - 1)) * 100;
        xlabs.appendChild(el('span', {
          class: 'mtr-xlab',
          style: { left: `${pct}%` },
          text: String(p.report_date || '').slice(0, 7) || '—',
        }));
      });
      chartCard.appendChild(xlabs);
    }

    /* --- 来源卡 [14,416,362,414] --- */
    const srcCard = el('div', { class: 'mtr-card mtr-card--src', 'data-name': '来源卡' }, [
      el('div', { class: 'mtr-card__t', text: '数据来源（可溯源原件）' }),
    ]);
    const desc = sorted.slice().reverse();
    if (!desc.length) {
      srcCard.appendChild(el('div', { class: 'mtr-empty', text: '暂无可溯源的数据点' }));
    }
    desc.slice(0, 6).forEach((p, i) => {
      const flag = p.flag === 'high' ? 'high' : (p.flag === 'low' ? 'low' : '');
      const arrowT = flag === 'high' ? ' ↑' : (flag === 'low' ? ' ↓' : '');
      const rt = recordTitle.get(Number(p.record_id)) || `病历 #${p.record_id ?? '—'}`;
      const pageTxt = p.source_page ? `P${p.source_page}` : '原件';
      srcCard.appendChild(el('div', { class: 'mtr-srow', style: { top: `${38.5 + i * 24}px` } }, [
        el('span', { class: 'mtr-srow__d', text: String(p.report_date || '').slice(0, 7) || date(p.report_date) || '—' }),
        el('span', { class: `mtr-srow__v${flag ? ` is-${flag}` : ''}`, text: `${numTrim(p.value_num)}${arrowT}` }),
        el('span', { class: 'mtr-srow__s', text: `${rt} ${pageTxt}`, title: `${rt} ${pageTxt}` }),
        el('a', {
          class: 'mtr-srow__o',
          href: p.record_id ? `#/records/${p.record_id}` : '#/records',
          text: '打开',
        }),
      ]));
    });
    srcCard.appendChild(el('div', {
      class: 'mtr-note',
      style: { top: `${38.5 + Math.min(6, desc.length) * 24 + 14}px` },
      text: `共 ${desc.length} 个数据点${refTpl ? ` · 参考区间 ${refTpl} ${unit}` : ''} · 单位 ${unit || '—'}；点击「打开」可查看病历原件页码。`,
    }));
    dyn.appendChild(srcCard);
  }

  async function selectMember(id) {
    memberId = id;
    for (const c of chipBtns) c.btn.classList.toggle('is-active', c.id === id);
    try {
      const res = await indicatorsApi.trend(encodeURIComponent(indId), { member_id: id });
      points = Array.isArray(res && res.points) ? res.points : [];
    } catch (e) {
      console.warn('[m-trend] 成员趋势加载失败：', e && e.message);
      points = [];
    }
    paint();
  }

  paint();
  return root;
}

export default { render };
