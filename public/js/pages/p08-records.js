/**
 * P08 病历档案列表（#/records）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791。
 *
 * 口径（m3-2 设计决议 §3）：
 *   - 分类 chip 固定渲染 9 个（全部 / 就诊 / 检查报告 / 体检 / 化验 / 用药 / 疫苗 / 手术 / 保险文件），
 *     宽度按基线固定（68/61/83/61/61/61/55/55/77，gap 10），文案带计数；
 *     「诊断分析 / 其他」仅在存在该类记录时追加行末。
 *   - 成员下拉 → 重新请求 GET /api/records?member_id=&limit=1000；日期下拉 → 前端按年份过滤（接口无日期区间）。
 *   - 分页 pageSize=11：一次拉 limit=1000 全量后前端切片；分页用 createPagination（样式覆盖为 28×28 r6 步进 34）。
 *   - 异常项：一次拉 GET /api/lab-results?limit=1000 按 record_id 聚合 flag != 'normal' 的计数；
 *     无指标结果 → 「—」；有指标但无异常 → 「0」；异常 → 「N 项」（danger）。
 *   - 费用：一次拉 GET /api/costs?limit=1000 按 record_id 聚合 Σamount_total。
 *   - 行内 chip：2 字宽 36 / 4 字宽 56，chip 后的列 x 偏移 20（834/1026/1158/1260 ↔ 854/1046/1178/1280）。
 *   - 无 action 热区（10 个侧栏 nav 由外壳提供，不含「病历档案」自身）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  records as recordsApi, lab as labApi, costs as costsApi, members as membersApi,
} from '../api.js';
import { createPagination } from '../components/pagination.js';
import { money, date } from '../format.js';

const PAGE_SIZE = 11;

/** 固定 9 个分类 chip（映射到 records.category 枚举）；width 为基线固定宽 */
const CAT_CHIPS = [
  { key: '', label: '全部', width: 68 },
  { key: '就诊记录', label: '就诊', width: 61 },
  { key: '检查报告', label: '检查报告', width: 83 },
  { key: '体检报告', label: '体检', width: 61 },
  { key: '化验', label: '化验', width: 61 },
  { key: '用药记录', label: '用药', width: 61 },
  { key: '疫苗接种', label: '疫苗', width: 55 },
  { key: '手术记录', label: '手术', width: 55 },
  { key: '保险文件', label: '保险文件', width: 77 },
];

/** 仅在存在该类记录时追加在行末 */
const EXTRA_CHIPS = [
  { key: '诊断分析', label: '诊断分析' },
  { key: '其他', label: '其他' },
];

/** 行内 chip 文案（P08 用短标签：就诊 / 检查报告 / 体检 / 化验 / 用药 / 疫苗 / 手术 / 保险文件） */
const ROW_CAT_LABEL = {
  就诊记录: '就诊',
  检查报告: '检查报告',
  体检报告: '体检',
  化验: '化验',
  用药记录: '用药',
  疫苗接种: '疫苗',
  手术记录: '手术',
  保险文件: '保险文件',
  诊断分析: '诊断分析',
  其他: '其他',
};

/** 行内 chip 配色（基线：体检 brand / 检查报告 policy / 化验 brand-dark / 就诊 warn-text / 保险文件 #4338CA） */
const ROW_CAT_BG = {
  就诊记录: 'var(--warn-text)',
  检查报告: 'var(--policy)',
  体检报告: 'var(--brand)',
  化验: 'var(--brand-dark)',
  用药记录: 'var(--brand-dark)',
  疫苗接种: 'var(--brand-dark)',
  手术记录: 'var(--warn-text)',
  保险文件: '#4338CA',
  诊断分析: 'var(--text-faint)',
  其他: 'var(--text-faint)',
};

function moneyAuto(v, opts = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return money(n, { ...opts, decimals: Number.isInteger(n) ? 0 : 1 });
}

function recDate(r) {
  return date(r.visit_date) || date(r.created_at) || '';
}

function rowEl(r, i, labAgg, costAgg) {
  const cat = ROW_CAT_LABEL[r.category] || String(r.category || '其他');
  const chipW = cat.length <= 2 ? 36 : 56;
  const shift = chipW === 56 ? 20 : 0;

  const lab = labAgg.get(Number(r.id)) || { total: 0, abnormal: 0 };
  let abText = '—';
  let abClass = 'is-faint';
  if (lab.total > 0) {
    if (lab.abnormal > 0) { abText = `${lab.abnormal} 项`; abClass = 'is-danger'; }
    else { abText = '0'; abClass = 'is-faint'; }
  }

  const costKey = Number(r.id);
  const hasCost = costAgg.has(costKey);
  const costText = hasCost ? moneyAuto(costAgg.get(costKey), { space: true }) : '—';
  const costClass = hasCost ? '' : ' is-faint';

  const row = el('a', { class: 'p08-row', href: `#/records/${r.id}` }, [
    el('span', { class: 'p08-c p08-c--date', text: recDate(r) || '—' }),
    el('span', { class: 'p08-c p08-c--title', text: r.title || '未命名病历', title: r.title || '' }),
    el('span', { class: 'p08-c p08-c--member', text: r.member_name || '—' }),
    el('span', {
      class: `p08-rcat ${chipW === 56 ? 'p08-rcat--w4' : 'p08-rcat--w2'}`,
      style: { background: ROW_CAT_BG[r.category] || 'var(--text-faint)' },
      text: cat,
    }),
    el('span', { class: 'p08-c p08-c--hosp', style: { left: `${570 + shift}px` }, text: r.hospital || '—' }),
    el('span', { class: `p08-c p08-c--abn ${abClass}`, style: { left: `${762 + shift}px` }, text: abText }),
    el('span', { class: `p08-c p08-c--cost${costClass}`, style: { left: `${894 + shift}px` }, text: costText }),
    el('span', { class: 'p08-c p08-c--open', style: { left: `${996 + shift}px` }, text: '打开 ›' }),
  ]);
  row.style.top = `${i * 48}px`;
  return row;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, user:object}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p08-records'));

  const root = el('div', { class: 'p08' });

  const state = {
    memberId: '',
    year: '',
    category: '',
    page: 1,
    records: [],
    members: [],
    labs: [],
    costs: [],
  };

  /* ---------------- 数据加载 ---------------- */

  async function loadAux() {
    const [labs, costs, members] = await Promise.all([
      labApi.list({ limit: 1000 }).catch((e) => { console.warn('[p08] lab_results 加载失败：', e && e.message); return []; }),
      costsApi.list({ limit: 1000 }).catch((e) => { console.warn('[p08] costs 加载失败：', e && e.message); return []; }),
      membersApi.list().catch((e) => { console.warn('[p08] members 加载失败：', e && e.message); return []; }),
    ]);
    state.labs = Array.isArray(labs) ? labs : [];
    state.costs = Array.isArray(costs) ? costs : [];
    state.members = Array.isArray(members) ? members : [];
  }

  async function loadRecords() {
    const q = { limit: 1000 };
    if (state.memberId) q.member_id = state.memberId;
    const list = await recordsApi.list(q);
    state.records = Array.isArray(list) ? list : [];
  }

  function buildAgg() {
    const labAgg = new Map();
    for (const l of state.labs) {
      const k = Number(l.record_id);
      let a = labAgg.get(k);
      if (!a) { a = { total: 0, abnormal: 0 }; labAgg.set(k, a); }
      a.total += 1;
      if (l.flag && l.flag !== 'normal') a.abnormal += 1;
    }
    const costAgg = new Map();
    for (const c of state.costs) {
      if (c.record_id === null || c.record_id === undefined || c.record_id === '') continue;
      const k = Number(c.record_id);
      costAgg.set(k, (costAgg.get(k) || 0) + Number(c.amount_total || 0));
    }
    return { labAgg, costAgg };
  }

  /* ---------------- 渲染 ---------------- */

  function paint() {
    root.textContent = '';

    const { labAgg, costAgg } = buildAgg();

    // 年份下拉候选（来自当前记录集合）
    const years = [...new Set(state.records.map((r) => recDate(r).slice(0, 4)).filter(Boolean))]
      .sort()
      .reverse();
    if (!state.year || (state.year && years.length && !years.includes(state.year))) {
      state.year = years.length ? years[0] : '';
    }

    const byYear = state.records.filter((r) => !state.year || recDate(r).startsWith(state.year));

    const counts = { '': byYear.length };
    for (const c of CAT_CHIPS) if (c.key) counts[c.key] = 0;
    for (const r of byYear) counts[r.category] = (counts[r.category] || 0) + 1;

    const list = byYear.filter((r) => !state.category || r.category === state.category);
    const total = list.length;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > pageCount) state.page = pageCount;
    if (state.page < 1) state.page = 1;

    /* ---------- 分类 chip 行 [264,85,1152,30] ---------- */
    const chipsBox = el('div', { class: 'p08-chips' });
    const mkChip = (def, width) => {
      const on = state.category === def.key;
      const btn = el('button', {
        class: `p08-chip${on ? ' is-active' : ''}`,
        type: 'button',
        'data-cat': def.key,
        ...(width ? { style: { width: `${width}px` } } : {}),
      }, [el('span', { text: `${def.label} ${counts[def.key] || 0}` })]);
      btn.addEventListener('click', () => {
        state.category = def.key;
        state.page = 1;
        paint();
      });
      return btn;
    };
    for (const c of CAT_CHIPS) chipsBox.appendChild(mkChip(c, c.width));
    for (const c of EXTRA_CHIPS) if ((counts[c.key] || 0) > 0) chipsBox.appendChild(mkChip(c, 0));
    root.appendChild(chipsBox);

    /* ---------- 成员 / 日期 下拉 ---------- */
    const memberSel = el('select', { class: 'p08-sel', 'aria-label': '按成员筛选' }, [
      el('option', { value: '', text: '成员：全部' }),
      ...state.members.map((m) => el('option', { value: String(m.id), text: `成员：${m.name || '未命名'}` })),
    ]);
    memberSel.value = String(state.memberId || '');
    memberSel.addEventListener('change', async () => {
      state.memberId = memberSel.value;
      state.page = 1;
      try {
        await loadRecords();
      } catch (e) {
        console.warn('[p08] 病历列表加载失败：', e && e.message);
      }
      paint();
    });

    const dateOpts = years.map((y) => ({ value: y, label: `${y}-01 至 ${y}-12` }));
    if (years.length > 1) dateOpts.push({ value: '', label: '全部时间' });
    if (!dateOpts.length) dateOpts.push({ value: '', label: '全部时间' });
    const dateSel = el('select', { class: 'p08-sel', 'aria-label': '按日期筛选' },
      dateOpts.map((o) => el('option', { value: o.value, text: o.label })));
    dateSel.value = String(state.year || '');
    dateSel.addEventListener('change', () => {
      state.year = dateSel.value;
      state.page = 1;
      paint();
    });

    root.appendChild(el('div', { class: 'p08-selwrap p08-selwrap--member' }, [
      memberSel, el('span', { class: 'p08-chev', text: '∨' }),
    ]));
    root.appendChild(el('div', { class: 'p08-selwrap p08-selwrap--date' }, [
      dateSel, el('span', { class: 'p08-chev', text: '∨' }),
    ]));

    /* ---------- 表卡 [264,131,1152,745] + thead [264,131,1152,40] ---------- */
    root.appendChild(el('div', { class: 'p08-card' }));

    const TH = [
      { t: '日期', x: 16 },
      { t: '标题', x: 118 },
      { t: '成员', x: 430 },
      { t: '分类', x: 522 },
      { t: '机构', x: 604 },
      { t: '异常项', x: 796 },
      { t: '费用', x: 928 },
    ];
    root.appendChild(el('div', { class: 'p08-thead' },
      TH.map((d) => el('span', { class: 'p08-th', style: { left: `${d.x}px` }, text: d.t }))));

    /* ---------- 行（最多 11 行，h48 步进 48） ---------- */
    const rowsWrap = el('div', { class: 'p08-rows' });
    root.appendChild(rowsWrap);

    /* ---------- 分页 [264,699,1152,52] ---------- */
    const info = el('div', { class: 'p08-info' });
    const pagerBox = el('div', { class: 'p08-pager' }, [info]);

    const updateInfo = (page) => {
      const start = total ? (page - 1) * PAGE_SIZE + 1 : 0;
      const end = total ? Math.min(total, page * PAGE_SIZE) : 0;
      info.textContent = `显示 ${start}-${end} / 共 ${total} 条`;
    };

    const paintRows = () => {
      rowsWrap.textContent = '';
      const slice = list.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);
      slice.forEach((r, i) => rowsWrap.appendChild(rowEl(r, i, labAgg, costAgg)));
      if (!slice.length) {
        rowsWrap.appendChild(el('div', { class: 'p08-empty', text: '该筛选条件下暂无病历记录' }));
      }
      updateInfo(state.page);
    };

    const pg = createPagination({
      page: state.page,
      pageSize: PAGE_SIZE,
      total,
      maxButtons: 5,
      className: 'p08-pg',
      onChange: (p) => {
        state.page = p;
        paintRows();
      },
    });
    // 组件自带 info（「第 x / y 页 · 共 N 条」）不用于本页：改用左侧「显示 a-b / 共 N 条」
    const compInfo = pg.el.querySelector('.fh-pager__info');
    if (compInfo) compInfo.remove();
    // 上一页 / 下一页 文案换成基线箭头（组件只改 disabled，不会覆盖 textContent）
    const prevBtn = pg.el.children[0];
    const nextBtn = pg.el.children[2];
    if (prevBtn && prevBtn.classList && prevBtn.classList.contains('fh-pager__btn')) prevBtn.textContent = '‹';
    if (nextBtn && nextBtn.classList && nextBtn.classList.contains('fh-pager__btn')) nextBtn.textContent = '›';
    pagerBox.appendChild(pg.el);
    root.appendChild(pagerBox);

    paintRows();
  }

  await Promise.all([loadRecords(), loadAux()]);
  paint();
  return root;
}

export default { render };
