/**
 * P18b-1 移动端档案列表（#/records，tabbar records 变体由 m-shell 提供）。
 *
 * 几何：6 个分类 chip 48×28 r14 @y92，行卡 358×58 r12 @y130 + i*68（首屏 5 张为基线 BIG 块）。
 * 数据（同桌面 P08 口径）：GET /api/records?limit=1000 + GET /api/lab-results?limit=1000
 *   + GET /api/costs?limit=1000；分类 chip 前端过滤（接口 category 精确匹配）。
 * 热区：tabbar 5 个 nav 由 m-shell 提供；内容区在 y<772 以上无遮挡。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { records as recordsApi, lab as labApi, costs as costsApi } from '../../api.js';
import { date, categoryShort } from '../../format.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';

/** 6 个分类 chip（首屏固定 6 个，几何与基线一致）；key 为 records.category 枚举 */
const CHIPS = [
  { key: '', label: '全部' },
  { key: '就诊记录', label: '就诊' },
  { key: '检查报告', label: '报告' },
  { key: '体检报告', label: '体检' },
  { key: '化验', label: '化验' },
  { key: '保险文件', label: '保险' },
];

/** 行内分类 chip 配色（同桌面 P08 口径） */
const CAT_BG = {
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

function recDate(r) {
  return date(r.visit_date) || date(r.created_at) || '';
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-records.css');

  const root = el('div', { class: 'm-records' });
  root.style.height = '800px';

  let recs = [];
  let labs = [];
  let costRows = [];
  try {
    [recs, labs, costRows] = await Promise.all([
      recordsApi.list({ limit: 1000 }),
      labApi.list({ limit: 1000 }),
      costsApi.list({ limit: 1000 }),
    ]);
  } catch (e) {
    console.warn('[m-records] 档案数据加载失败：', e && e.message);
    root.appendChild(el('div', { class: 'fh-todo mrt-error' }, [
      el('div', { class: 'fh-todo__title', text: '档案加载失败' }),
      el('div', { class: 'fh-todo__desc', text: (e && e.message) || '未知错误' }),
    ]));
    return root;
  }

  const recordList = Array.isArray(recs) ? recs : [];
  const labList = Array.isArray(labs) ? labs : [];
  const costList = Array.isArray(costRows) ? costRows : [];

  /* ---------- 聚合：异常项计数（同 P08：flag != 'normal'） ---------- */
  const labAgg = new Map();
  for (const l of labList) {
    if (!l || l.record_id == null) continue;
    const k = Number(l.record_id);
    const cur = labAgg.get(k) || { total: 0, abnormal: 0 };
    cur.total += 1;
    if (l.flag && l.flag !== 'normal') cur.abnormal += 1;
    labAgg.set(k, cur);
  }
  const costAgg = new Map();
  for (const c of costList) {
    if (!c || c.record_id == null) continue;
    const k = Number(c.record_id);
    costAgg.set(k, (costAgg.get(k) || 0) + (Number(c.amount_total) || 0));
  }

  /* ---------- 头部 ---------- */
  root.appendChild(el('div', { class: 'mrt-title' }, [
    mIcon('records', 'mrt-title__ico'),
    el('span', { text: '档案' }),
  ]));

  /* ---------- 分类 chip ---------- */
  const chips = CHIPS.map((c, i) => {
    const btn = el('button', {
      class: `mrt-chip${i === 0 ? ' is-active' : ''}`,
      type: 'button',
      'data-key': c.key,
      style: { left: `${16 + i * 56}px` },
      text: c.label,
    });
    root.appendChild(btn);
    return { def: c, btn };
  });

  /* ---------- 列表容器 ---------- */
  const listBox = el('div');
  root.appendChild(listBox);

  let active = '';

  function paint() {
    listBox.textContent = '';
    const rows = active ? recordList.filter((r) => r.category === active) : recordList;
    if (!rows.length) {
      listBox.appendChild(el('div', { class: 'mrt-empty', text: '该分类下暂无档案' }));
      paintHeight(0);
      return;
    }
    rows.forEach((r, i) => {
      const cat = categoryShort(r.category);
      const lab = labAgg.get(Number(r.id)) || { total: 0, abnormal: 0 };
      let abText = '—';
      let abCls = 'mrt-row__abn';
      if (lab.total > 0) {
        if (lab.abnormal > 0) { abText = `异常 ${lab.abnormal} 项`; abCls = 'mrt-row__abn is-danger'; }
        else abText = '正常';
      }
      const meta = `${r.member_name || '—'} · ${r.hospital || '—'}`;
      const costSum = costAgg.get(Number(r.id));
      const tip = costSum ? `${r.title || ''} · 费用合计 ${costSum} 元` : `${r.title || ''}`;
      listBox.appendChild(el('a', {
        class: 'mrt-row',
        href: `#/records/${r.id}`,
        'data-name': '档案行',
        title: tip,
        style: { top: `${86 + i * 68}px` },
      }, [
        el('span', { class: 'mrt-row__t', text: r.title || '未命名病历', title: r.title || '' }),
        el('span', { class: 'mrt-row__m', text: meta }),
        el('span', { class: 'mrt-row__cat', style: { background: CAT_BG[r.category] || 'var(--text-faint)' }, text: cat }),
        el('span', { class: abCls, text: abText }),
      ]));
    });
    paintHeight(rows.length);
  }

  function paintHeight(n) {
    if (!n) { root.style.height = '800px'; return; }
    // 末行底 + 20，再留 72 让最后一行能滚到 tabbar 之上
    root.style.height = `${Math.max(800, 86 + n * 68 + 20 + 72)}px`;
  }

  for (const c of chips) {
    c.btn.addEventListener('click', () => {
      active = c.def.key;
      for (const o of chips) o.btn.classList.toggle('is-active', o === c);
      paint();
    });
  }

  paint();
  return root;
}

export default { render };
