/**
 * P10 指标趋势（#/indicators/:id/trend）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §2）：
 *   - 成员 chip 64×30 r15 @264/338/412…（步进 74，按 /api/members 实际成员渲染；默认第一个成员或 query.member_id）；
 *     右侧两个下拉 75×30 r6 @1213（近 N 年）/ 118×30 r6 @1298（对比指标）。
 *   - 图表卡 [264,129,1152,400]（BIG）：head 标题 13px/700 + 单位 11px faint；图表容器 [284,172,1112,341]。
 *   - 参考带 [342.53,217.47,1014.45,90.92] bg #F0FAF9 是 BIG → 用 DOM div 绝对定位（相对图表容器 left 58.53/top 45.47/
 *     width 1014.45/height 90.92）；createLineChart 传 refLow=null, refHigh=null（不画 SVG band）。
 *     带内文案「参考范围 208-428」10px --brand-dark。
 *   - 折线/网格/坐标轴用 createLineChart；点值标签用 DOM div（12px NUM:700，异常 --danger / 偏低 --warn-text / 正常 primary）。
 *   - 右上提示（按实际数据计算）：连续上升/下降 + 超参考上限百分比，11px --danger。
 *   - 来源卡 [264,543,1152,333]（BIG）：标题 + 来源行（每条读数一行，最新在前）：
 *     日期 11px NUM:500 faint / 值 13px NUM:700 / 文件·页 12px primary / 机构 11px faint / 「打开原件 ›」11px brand。
 *     文件名与机构查 GET /api/records/:id（含 files / hospital）。
 *   - 成员 chip 切换 → 重新请求 trend；近 N 年下拉 → 按日期过滤；对比指标下拉 → 显示对比摘要。
 *   - 无 action 热区（侧栏 11 个 nav 由外壳提供）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  indicators as indApi, members as membersApi, records as recordsApi, files as filesApi,
} from '../api.js';
import { createLineChart } from '../components/chart-line.js';
import { numTrim } from '../format.js';

const DASH = '—';

/* 图表容器内几何（相对图表容器 [284,172,1112,341]） */
const BAND = { left: 58.53, top: 45.47, width: 1014.45, height: 90.92 };
const CHART = {
  width: 1112,
  height: 317, // 基线 x 轴日期在 y481.2 → 容器内 309.2 = height − 8
  pad: { top: BAND.top, right: 39.02, bottom: 180.61, left: BAND.left },
};
const PLOT = {
  w: CHART.width - CHART.pad.left - CHART.pad.right,
  h: CHART.height - CHART.pad.top - CHART.pad.bottom,
};

function errorState(title, desc, code) {
  return el('div', { class: 'fh-todo' }, [
    el('div', { class: 'fh-todo__title', text: String(title || '') }),
    el('div', { class: 'fh-todo__desc', text: String(desc || '') }),
    el('div', { class: 'fh-todo__code', text: String(code || '') }),
  ]);
}

function parseAliases(s) {
  try {
    const a = JSON.parse(s || '[]');
    return Array.isArray(a) ? a.map(String) : [];
  } catch { return []; }
}

/** 短英文缩写（如 UA / LDL-C / HbA1c）：取别名里第一个 ≤6 位的纯 ASCII 文本 */
function abbreviate(ind) {
  for (const a of parseAliases(ind && ind.aliases)) {
    const t = a.trim();
    if (t && t.length <= 6 && /^[A-Za-z0-9-]+$/.test(t)) return t;
  }
  return '';
}

function valueOf(p) {
  if (p.value_num !== null && p.value_num !== undefined && p.value_num !== '') return numTrim(p.value_num);
  const t = String(p.value_text || '').trim();
  return t || DASH;
}

function refOfPoints(points, ind) {
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i];
    const low = p.ref_low;
    const high = p.ref_high;
    const hasLow = low !== null && low !== undefined && low !== '';
    const hasHigh = high !== null && high !== undefined && high !== '';
    if (hasLow && hasHigh) return { low: Number(low), high: Number(high), text: `${numTrim(low)}-${numTrim(high)}` };
    if (hasHigh) return { low: null, high: Number(high), text: `<${numTrim(high)}` };
    if (hasLow) return { low: Number(low), high: null, text: `>${numTrim(low)}` };
    if (p.ref_text) return { low: null, high: null, text: String(p.ref_text) };
  }
  // 无读数时回退到字典 ref_template（如 208-428）→ 仍可画参考带
  const tpl = String((ind && ind.ref_template) || '').trim();
  const m = /^(\d+(?:\.\d+)?)\s*[-~]\s*(\d+(?:\.\d+)?)$/.exec(tpl);
  if (m) return { low: Number(m[1]), high: Number(m[2]), text: `${m[1]}-${m[2]}` };
  return { low: null, high: null, text: tpl };
}

function isoDaysAgo(days) {
  const d = new Date(Date.now() - days * 86400000);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${dd}`;
}

/** 图表 y 域：与 createLineChart 内部一致（min/max ± 12%） */
function yDomain(nums) {
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  const span = hi - lo || Math.abs(hi) || 1;
  return { yMin: lo - span * 0.12, yMax: hi + span * 0.12 };
}

/**
 * @param {{hash:string, params:{id:string}, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p10-trend'));

  const indId = Number(ctx.params && ctx.params.id);
  if (!indId) {
    return el('div', { class: 'p10' }, [errorState('指标不存在', '指标 id 非法', String(ctx.hash || ''))]);
  }

  const root = el('div', { class: 'p10' });

  const state = {
    members: [],
    indicators: [],
    memberId: '',
    years: 5,
    compareId: '',
    indicator: null,
    points: [],
    recordCache: new Map(),
    compareInfo: null,
  };

  /* ---------------- 骨架 ---------------- */

  const chipsWrap = el('div', { class: 'p10-bar' });
  root.appendChild(chipsWrap);

  const rangeSel = el('select', { class: 'p10-sel', 'aria-label': '时间范围' }, [
    el('option', { value: '1', text: '近 1 年' }),
    el('option', { value: '3', text: '近 3 年' }),
    el('option', { value: '5', text: '近 5 年' }),
  ]);
  rangeSel.value = '5';
  const rangeWrap = el('div', { class: 'p10-selwrap p10-selwrap--range' }, [
    rangeSel, el('span', { class: 'p10-chev', text: '∨' }),
  ]);
  root.appendChild(rangeWrap);

  const cmpSel = el('select', { class: 'p10-sel', 'aria-label': '对比指标' });
  const cmpWrap = el('div', { class: 'p10-selwrap p10-selwrap--cmp' }, [
    cmpSel, el('span', { class: 'p10-chev', text: '∨' }),
  ]);
  root.appendChild(cmpWrap);

  const card = el('div', { class: 'p10-card' });
  root.appendChild(card);

  const sourcesCard = el('div', { class: 'p10-sources' });
  root.appendChild(sourcesCard);

  rangeSel.addEventListener('change', () => {
    state.years = Number(rangeSel.value) || 5;
    paint();
  });

  cmpSel.addEventListener('change', async () => {
    state.compareId = cmpSel.value;
    await loadCompare();
    paintCompare();
  });

  /* ---------------- 数据 ---------------- */

  async function loadBase() {
    const [members, indicators] = await Promise.all([
      membersApi.list().catch((e) => { console.warn('[p10] members 加载失败：', e && e.message); return []; }),
      indApi.list().catch((e) => { console.warn('[p10] indicators 加载失败：', e && e.message); return []; }),
    ]);
    state.members = Array.isArray(members) ? members : [];
    state.indicators = Array.isArray(indicators) ? indicators : [];
    // 默认成员：query.member_id（合法时）→ 否则第一个成员
    const q = Number(ctx.query && ctx.query.member_id);
    if (q && state.members.some((m) => Number(m.id) === q)) state.memberId = String(q);
    else if (state.members.length) state.memberId = String(state.members[0].id);
  }

  async function loadTrend() {
    const res = await indApi.trend(indId, state.memberId ? { member_id: state.memberId } : {});
    state.indicator = (res && res.indicator) || null;
    state.points = Array.isArray(res && res.points) ? res.points : [];
    // 来源行文件名 / 机构：按 record_id 查病历详情（缓存）
    const ids = [...new Set(state.points.map((p) => Number(p.record_id)).filter((n) => n > 0))];
    await Promise.all(ids.map(async (rid) => {
      if (state.recordCache.has(rid)) return;
      try {
        const detail = await recordsApi.get(rid);
        state.recordCache.set(rid, detail || null);
      } catch (e) {
        console.warn('[p10] 病历详情加载失败：', e && e.message);
        state.recordCache.set(rid, null);
      }
    }));
  }

  async function loadCompare() {
    state.compareInfo = null;
    if (!state.compareId) return;
    try {
      const res = await indApi.trend(Number(state.compareId), state.memberId ? { member_id: state.memberId } : {});
      state.compareInfo = {
        indicator: res && res.indicator,
        points: Array.isArray(res && res.points) ? res.points : [],
      };
    } catch (e) {
      console.warn('[p10] 对比指标趋势加载失败：', e && e.message);
      state.compareInfo = { indicator: null, points: [], error: true };
    }
  }

  function visiblePoints() {
    const from = isoDaysAgo(state.years * 365);
    return state.points
      .filter((p) => !from || String(p.report_date || '') >= from)
      .slice()
      .sort((a, b) => {
        const da = String(a.report_date || '');
        const db = String(b.report_date || '');
        if (da !== db) return da < db ? -1 : 1;
        return Number(a.id || 0) - Number(b.id || 0);
      });
  }

  /* ---------------- 绘制：筛选条 ---------------- */

  function paintBar() {
    chipsWrap.textContent = '';
    state.members.forEach((m, i) => {
      const on = String(m.id) === String(state.memberId);
      const btn = el('button', {
        class: `p10-mc${on ? ' is-active' : ''}`,
        type: 'button',
        style: { left: `${i * 74}px` },
        text: m.name || '未命名',
      });
      btn.addEventListener('click', async () => {
        if (String(m.id) === String(state.memberId)) return;
        state.memberId = String(m.id);
        state.recordCache.clear();
        state.compareInfo = null;
        try {
          await loadTrend();
        } catch (e) {
          paintError(e);
          return;
        }
        await loadCompare();
        paint();
      });
      chipsWrap.appendChild(btn);
    });

    cmpSel.textContent = '';
    cmpSel.appendChild(el('option', { value: '', text: '对比指标：无' }));
    for (const ind of state.indicators) {
      if (Number(ind.id) === indId) continue;
      cmpSel.appendChild(el('option', { value: String(ind.id), text: `对比指标：${ind.name_std || ind.id}` }));
    }
    cmpSel.value = String(state.compareId || '');
  }

  /* ---------------- 绘制：图表卡 ---------------- */

  function trendHint(points, ref) {
    const nums = points.map((p) => Number(p.value_num)).filter((n) => Number.isFinite(n));
    if (!nums.length) return { text: '', danger: false };
    let trend = '';
    if (nums.length >= 2) {
      const diffs = nums.slice(1).map((v, i) => v - nums[i]);
      const up = diffs.every((d) => d > 0);
      const down = diffs.every((d) => d < 0);
      if (up) trend = `连续 ${nums.length} 次上升`;
      else if (down) trend = `连续 ${nums.length} 次下降`;
      else trend = `近 ${nums.length} 次波动`;
    }
    const last = nums[nums.length - 1];
    let extra = '';
    let danger = false;
    if (ref.high !== null && Number.isFinite(ref.high) && last > ref.high) {
      extra = `，超参考上限 ${Math.round(((last - ref.high) / ref.high) * 100)}%`;
      danger = true;
    } else if (ref.low !== null && Number.isFinite(ref.low) && last < ref.low) {
      extra = `，低于参考下限 ${Math.round(((ref.low - last) / ref.low) * 100)}%`;
      danger = true;
    }
    return { text: `${trend}${extra}`, danger };
  }

  function paintChartCard(points, ref, unit, nameLabel) {
    card.textContent = '';

    /* head：标题 + 单位 */
    card.appendChild(el('div', {
      class: 'p10-card__title',
      text: `${nameLabel} · ${unit || DASH} · 参考 ${ref.text || DASH}`,
    }));
    card.appendChild(el('div', { class: 'p10-card__unit', text: `单位 ${unit || DASH}` }));

    /* 对比摘要（选择对比指标后出现，默认空） */
    card.appendChild(el('div', { class: 'p10-cmp', id: 'p10-cmp' }));

    /* 右上趋势提示 */
    const hint = trendHint(points, ref);
    card.appendChild(el('div', {
      class: `p10-hint${hint.danger ? ' is-danger' : ''}`,
      text: hint.text,
    }));

    /* 图表容器 [284,172,1112,341] */
    const chartBox = el('div', { class: 'p10-chart' });
    card.appendChild(chartBox);

    /* 参考带（BIG 门禁块：必须是 DOM div + background-color） */
    if (ref.low !== null && ref.high !== null) {
      const band = el('div', { class: 'p10-band' });
      band.appendChild(el('span', { class: 'p10-band__label', text: `参考范围 ${ref.low}-${ref.high}` }));
      chartBox.appendChild(band);
    }

    const numeric = points.filter((p) => Number.isFinite(Number(p.value_num)));
    if (!numeric.length) {
      chartBox.appendChild(el('div', { class: 'p10-empty', text: '暂无趋势数据' }));
      return;
    }

    /* 折线（SVG）：refLow/refHigh 传 null → 不画 SVG band */
    const chartPoints = numeric.map((p) => ({
      x: String(p.report_date || ''),
      label: String(p.report_date || '').slice(0, 7),
      y: Number(p.value_num),
      flag: p.flag || 'normal',
    }));
    const line = createLineChart({
      points: chartPoints,
      width: CHART.width,
      height: CHART.height,
      padding: CHART.pad,
      refLow: null,
      refHigh: null,
      unit,
      className: 'p10-line',
    });
    chartBox.appendChild(line);

    /* 点值标签（DOM div，12px NUM:700；异常 danger / 偏低 warn-text / 正常 primary） */
    const ys = chartPoints.map((p) => p.y);
    const { yMin, yMax } = yDomain(ys);
    const n = chartPoints.length;
    chartPoints.forEach((p, i) => {
      const x = CHART.pad.left + (n === 1 ? PLOT.w / 2 : (i / (n - 1)) * PLOT.w);
      const y = CHART.pad.top + (1 - (p.y - yMin) / (yMax - yMin)) * PLOT.h;
      const cls = p.flag === 'high' ? ' is-danger' : (p.flag === 'low' ? ' is-warn' : '');
      const box = el('div', { class: `p10-vlabel${cls}`, text: numTrim(p.y) });
      box.style.left = `${(x - 30).toFixed(2)}px`;
      box.style.top = `${(y - 22).toFixed(2)}px`;
      chartBox.appendChild(box);
    });
  }

  function paintCompare() {
    const node = card.querySelector('#p10-cmp');
    if (!node) return;
    node.textContent = '';
    if (!state.compareId || !state.compareInfo) return;
    const info = state.compareInfo;
    const nm = (info.indicator && info.indicator.name_std) || '对比指标';
    const pts = (info.points || []).slice().sort((a, b) => (String(a.report_date) < String(b.report_date) ? -1 : 1));
    if (!pts.length) {
      node.textContent = `对比 ${nm}：暂无数据`;
      return;
    }
    const first = pts[0];
    const last = pts[pts.length - 1];
    const unit = String(last.unit || (info.indicator && info.indicator.unit_default) || '');
    node.textContent = `对比 ${nm}：${valueOf(first)} → ${valueOf(last)} ${unit}`.trim();
  }

  /* ---------------- 绘制：来源卡 ---------------- */

  function paintSources(points, unit) {
    sourcesCard.textContent = '';
    sourcesCard.appendChild(el('div', { class: 'p10-sources__title', text: '数据来源（每条读数可追溯原件）' }));
    const list = el('div', { class: 'p10-srcs' });
    sourcesCard.appendChild(list);

    const desc = points.slice().reverse(); // 最新在前（与基线一致）
    desc.forEach((p, i) => {
      const detail = state.recordCache.get(Number(p.record_id)) || null;
      const record = (detail && detail.record) || null;
      const files = (detail && Array.isArray(detail.files)) ? detail.files : [];
      const file = files[0] || null;
      const page = Number(p.source_page) || 0;
      const fileText = file
        ? `${file.original_name || `附件 #${file.id}`}${page ? ` · 第 ${page} 页` : ''}`
        : '手动录入（纸质报告）';
      const hospital = record && record.hospital ? String(record.hospital) : DASH;
      const flag = String(p.flag || 'normal');
      const valCls = flag === 'high' ? ' is-danger' : (flag === 'low' ? ' is-warn' : '');
      const valText = `${valueOf(p)}${unit ? ` ${unit}` : ''}`;

      const row = el('div', { class: 'p10-sr', style: { top: `${i * 46}px` } }, [
        el('span', { class: 'p10-sr__date', text: String(p.report_date || DASH) }),
        el('span', { class: `p10-sr__val${valCls}`, text: valText }),
        el('span', { class: 'p10-sr__file', text: fileText, title: fileText }),
        el('span', { class: 'p10-sr__hospital', text: hospital }),
      ]);
      if (file) {
        row.appendChild(el('a', {
          class: 'p10-sr__open',
          href: filesApi.url(file.id),
          target: '_blank',
          rel: 'noopener',
          text: '打开原件 ›',
          title: `打开 ${file.original_name || '原件'}`,
        }));
      }
      list.appendChild(row);
    });

    if (!desc.length) {
      list.appendChild(el('div', { class: 'p10-empty', text: '暂无来源记录' }));
    }
  }

  /* ---------------- 总绘制 ---------------- */

  function paint() {
    const ind = state.indicator || { name_std: '', unit_default: '' };
    const nameLabel = `${ind.name_std || '指标'}${abbreviate(ind) ? ` ${abbreviate(ind)}` : ''}`;
    const points = visiblePoints();
    const ref = refOfPoints(state.points, ind);
    const unit = String((points[points.length - 1] && points[points.length - 1].unit) || ind.unit_default || '');

    paintBar();
    paintChartCard(points, ref, unit, nameLabel);
    paintSources(points, unit);
    paintCompare();

    if (typeof ctx.setTitle === 'function') {
      const ab = abbreviate(ind);
      ctx.setTitle(`指标趋势 · ${ind.name_std || '指标'}${ab ? `（${ab}）` : ''}`);
    }
  }

  function paintError(e) {
    root.textContent = '';
    const msg = (e && e.message) ? String(e.message) : '加载失败';
    root.appendChild(errorState('指标趋势加载失败', msg, String(ctx.hash || '')));
  }

  /* ---------------- 启动 ---------------- */

  try {
    await loadBase();
    await loadTrend();
  } catch (e) {
    console.warn('[p10] 趋势加载失败：', e && e.message);
    return el('div', { class: 'p10' }, [errorState(
      (e && e.status === 404) ? '指标不存在' : '指标趋势加载失败',
      (e && e.message) || '加载失败',
      String(ctx.hash || ''),
    )]);
  }
  paint();
  return root;
}

export default { render };
