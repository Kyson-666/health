/**
 * P14 全局搜索（#/search?q=）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §6）：
 *   - 筛选条 [264,85,1152,40] r10 白底 + 1px border（BIG）：6 tab（全部/病历/指标/费用/保单/附件 + 计数）
 *     13px @x280/345/409/473/530/587，选中 brand 700 / 未选 muted 400。
 *   - 指标卡 [264,141,1152,205] r10（BIG）：标题「指标（N）」+「进入指标库 ›」；
 *     首行 [280,184,1120,56] r8 bg-head（BIG）+ 「看趋势」胶囊 120×26 r13 bg-chip @1232,199；
 *     第 2 行起 y261.5/307.5（步进 46，无背景块）。
 *   - 病历卡 [264,358,1152,189] r10（BIG）：标题「病历与报告原文（N）」+ 2 行 [280,401/472,1120,61]
 *     r8 bg #FFFDF5 + 1px #F3DFB8（BIG）；snippet 用后端 highlight 分段（hit → span bg #FFF3D6 + warn-text 700）。
 *     命中超过 2 条时只渲染 2 行，卡片头「查看全部 N 条 ›」进病历档案。
 *   - 底部两卡 570×122 r10（BIG）@264,559 / 846,559：费用（N）/ 保单与附件（N），各最多 3 行。
 *   - **顶栏搜索框背景变 #FFF3D6**（基线 P14 特殊）→ 渲染时给 .tb-search 加内联样式并回填 q。
 *   - 数据：GET /api/search?q=&type=&member_id=（另一路拉 records/files/costs/policies/lab-results/indicators
 *     做丰富字段映射）。
 *   - 搜索属**明细/检索类：不过滤**（用户必须能搜到待核对数据去核对）。后端为 kind=indicator / record 的
 *     item 追加 record_verified（0/1）与 confirmed；record_verified === 0 的行渲染「待核对」徽标（.p14-badge）。
 *     字段缺失（旧后端）时用本地 lab-results / records 行回退判断；仍取不到则不标注，容错不报错。
 *   - 无 action 热区（侧栏 11 个 nav 由外壳提供）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  search as searchApi, records as recordsApi, files as filesApi,
  costs as costsApi, policies as policiesApi, lab as labApi, indicators as indicatorsApi,
  downloadBlob,
} from '../api.js';
import { toastWarn, toastError } from '../components/toast.js';
import { money, date, bytes, numTrim } from '../format.js';

const DASH = '—';
const KINDS = ['record', 'indicator', 'cost', 'policy', 'file'];
const TABS = [
  { key: '', label: '全部', x: 15 },
  { key: 'record', label: '病历', x: 80 },
  { key: 'indicator', label: '指标', x: 144 },
  { key: 'cost', label: '费用', x: 208 },
  { key: 'policy', label: '保单', x: 265 },
  { key: 'file', label: '附件', x: 322 },
];
const MAX_IND_ROWS = 3;
const MAX_REC_ROWS = 2;
const MAX_CARD_ROWS = 3;

function byId(list) {
  const m = new Map();
  for (const it of list || []) m.set(Number(it.id), it);
  return m;
}

function numVal(lab) {
  if (lab && lab.value_num !== null && lab.value_num !== undefined && lab.value_num !== '') return numTrim(lab.value_num);
  return String((lab && lab.value_text) || '');
}

/** 把 \n / 多空白压成单空格（单行 snippet / 历史串用） */
function flat(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/** 后端 highlight 分段 → DOM 节点（hit → span） */
function hlNodes(segs, fallback) {
  const out = [];
  const list = Array.isArray(segs) && segs.length ? segs : [{ text: fallback || '', hit: false }];
  for (const s of list) {
    const t = flat(s && s.text);
    if (!t) continue;
    if (s && s.hit) out.push(el('span', { class: 'p14-hl', text: t }));
    else out.push(document.createTextNode(t));
  }
  return out;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p14-search'));

  const root = el('div', { class: 'p14' });
  const state = {
    q: String((ctx.query && ctx.query.q) || '').trim(),
    type: '',
    res: null,
    counts: { record: 0, indicator: 0, cost: 0, policy: 0, file: 0, total: 0 },
    records: new Map(),
    files: new Map(),
    costs: new Map(),
    policies: new Map(),
    labs: new Map(),
    indicators: new Map(),
    labsByIndicator: new Map(),
  };

  /* 顶栏搜索框：P14 背景变 #FFF3D6（基线特殊）+ 回填关键词 */
  try {
    const box = document.querySelector('.tb-search');
    if (box) box.style.background = '#FFF3D6';
    const input = document.querySelector('.tb-search__input');
    if (input && state.q) input.value = state.q;
  } catch { /* 外壳不可用时忽略 */ }

  /* ---------------- 数据 ---------------- */

  async function loadMeta() {
    const [records, files, costs, policies, labs, indicators] = await Promise.all([
      recordsApi.list({ limit: 1000 }).catch(() => []),
      filesApi.list({ limit: 1000 }).catch(() => []),
      costsApi.list({ limit: 1000 }).catch(() => []),
      policiesApi.list().catch(() => []),
      labApi.list({ limit: 1000 }).catch(() => []),
      indicatorsApi.list().catch(() => []),
    ]);
    state.records = byId(Array.isArray(records) ? records : []);
    state.files = byId(Array.isArray(files) ? files : []);
    state.costs = byId(Array.isArray(costs) ? costs : []);
    state.policies = byId(Array.isArray(policies) ? policies : []);
    state.labs = byId(Array.isArray(labs) ? labs : []);
    state.indicators = byId(Array.isArray(indicators) ? indicators : []);
    const grouped = new Map();
    for (const l of Array.isArray(labs) ? labs : []) {
      if (!l.indicator_id) continue;
      const k = `${l.indicator_id}:${l.member_id}`;
      if (!grouped.has(k)) grouped.set(k, []);
      grouped.get(k).push(l);
    }
    state.labsByIndicator = grouped;
  }

  async function loadSearch() {
    if (!state.q) { state.res = null; return; }
    const res = await searchApi({ q: state.q, type: state.type, member_id: '' });
    state.res = res || null;
    if (!state.type && res) {
      const g = res.groups || {};
      state.counts = {
        record: (g.record && g.record.count) || 0,
        indicator: (g.indicator && g.indicator.count) || 0,
        cost: (g.cost && g.cost.count) || 0,
        policy: (g.policy && g.policy.count) || 0,
        file: (g.file && g.file.count) || 0,
        total: Number(res.total) || 0,
      };
    }
  }

  function itemsOf(kind) {
    const g = state.res && state.res.groups ? state.res.groups[kind] : null;
    return (g && Array.isArray(g.items)) ? g.items : [];
  }

  function tabCount(key) {
    if (key === '') return state.counts.total;
    return state.counts[key] || 0;
  }

  /* ---------------- 弹窗/跳转 ---------------- */

  function goto(hash) {
    if (typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  /* ---------------- 指标行 ---------------- */

  /** 该指标 + 成员的历史读数（按年份聚合末值） */
  function historyOf(indicatorId, memberId) {
    const rows = state.labsByIndicator.get(`${indicatorId}:${memberId}`) || [];
    const byYear = new Map();
    for (const r of rows) {
      const y = String(r.report_date || '').slice(0, 4);
      if (!y) continue;
      const prev = byYear.get(y);
      if (!prev || String(r.report_date) >= String(prev.report_date)) byYear.set(y, r);
    }
    return [...byYear.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }

function flagOf(lab) {
  if (!lab) return { text: '', color: 'primary' };
  if (lab.flag === 'high') return { text: '偏高', color: 'danger' };
  if (lab.flag === 'low') return { text: '偏低', color: 'warn' };
  return { text: '正常', color: 'brand-dark' };
}

/**
 * 命中行的病历核对状态（仅用于「待核对」徽标——搜索是明细/检索类，绝不据此过滤行）。
 * 优先级：后端 item.record_verified（本轮新增，0/1）→ 本地 lab 行 record_verified（LAB_SELECT）
 * → 本地 record 行 verified；均取不到（旧后端联调期）返回 undefined，容错不标注、不报错。
 */
function recordVerifiedOf(item, lab, rec) {
  if (item && item.record_verified !== undefined && item.record_verified !== null) return item.record_verified;
  if (lab && lab.record_verified !== undefined && lab.record_verified !== null) return lab.record_verified;
  if (rec && rec.verified !== undefined && rec.verified !== null) return rec.verified;
  return undefined;
}

/** record_verified === 0 → 「待核对」小徽标；其余（含字段缺失）不渲染 */
function pendingBadgeIfUnverified(rv) {
  return Number(rv) === 0 ? el('span', { class: 'p14-badge', text: '待核对' }) : null;
}

  function indicatorRow(item, idx) {
    const lab = state.labs.get(Number(item.ref_id)) || null;
    const ind = lab && lab.indicator_id ? state.indicators.get(Number(lab.indicator_id)) : null;
    const name = `${(lab && lab.indicator_raw) || (ind && ind.name_std) || item.title || '指标'}（${item.member_name || DASH}）`;
    const val = lab ? `${numVal(lab)}${lab.unit ? ` ${lab.unit}` : ''}` : DASH;
    const unit = (lab && lab.unit) || (ind && ind.unit_default) || '';
    const fl = flagOf(lab);

    if (idx === 0) {
      /* 首行：有背景块 + 历史串 + 看趋势 */
      let hist = '';
      let histNode = null;
      if (ind) {
        const h = historyOf(ind.id, lab ? lab.member_id : item.member_id);
        if (h.length) {
          const arr = h.map(([y, r]) => `${y}:${numVal(r)}`);
          const last = h[h.length - 1][1];
          const up = h.length > 1 && Number(last.value_num) > Number(h[0][1].value_num);
          hist = `${arr.join(' → ')}${up ? ' ↑' : ''}`;
        }
      }
      if (!hist) hist = `待归一读数 · ${date(lab && lab.report_date) || DASH} · ${val}`;
      histNode = el('div', { class: 'p14-ind-hist', text: hist });

      const valueEl = el('div', {
        class: `p14-ind-value p14-c--${fl.color}`, text: val, title: `${val}${unit ? '' : ''}`,
      });
      const trend = el('button', { class: 'p14-ind-trend', type: 'button', text: '看趋势' });
      trend.addEventListener('click', () => {
        if (ind) goto(`#/indicators/${ind.id}/trend`);
        else toastWarn('该指标尚未归一，暂无法查看趋势');
      });
      const nameEl = el('div', { class: 'p14-ind-name', text: name, title: name });
      const indBadge = pendingBadgeIfUnverified(recordVerifiedOf(item, lab, state.records.get(Number(item.record_id))));
      if (indBadge) nameEl.appendChild(indBadge);

      return {
        row: el('div', { class: 'p14-ind-row is-first' }, [nameEl, histNode, valueEl, trend]),
        pill: true,
      };
    }

    const top = 119.5 + (idx - 1) * 46;
    const name2 = el('div', { class: 'p14-ind-name2', text: name, title: name });
    const indBadge2 = pendingBadgeIfUnverified(recordVerifiedOf(item, lab, state.records.get(Number(item.record_id))));
    if (indBadge2) name2.appendChild(indBadge2);
    const wrap = el('div', { class: 'p14-ind-plain', style: { top: `${top}px` } }, [
      name2,
      el('div', { class: 'p14-ind-val2', text: `${val}${lab && lab.report_date ? ` · ${date(lab.report_date)}` : ''}` }),
      el('div', { class: `p14-ind-flag p14-c--${fl.color}`, text: fl.text }),
    ]);
    const locate = el('button', { class: 'p14-ind-locate', type: 'button', text: '定位原文 ›' });
    locate.addEventListener('click', () => {
      if (item.record_id) goto(`#/records/${item.record_id}`);
      else toastWarn('该读数未关联病历原文');
    });
    wrap.appendChild(locate);
    return { row: wrap, pill: false };
  }

  /* ---------------- 病历行 ---------------- */

  function recordRow(item, idx) {
    const rec = state.records.get(Number(item.ref_id)) || null;
    const title = (rec && rec.title) || item.title || '未命名病历';
    const meta = `${item.member_name || DASH} · ${(rec && rec.hospital) || DASH} · ${date((rec && rec.visit_date) || '') || DASH}`;

    const snippet = el('div', { class: 'p14-hit-snip' });
    for (const n of hlNodes(item.highlight, item.snippet)) snippet.appendChild(n);

    const titleEl = el('div', { class: 'p14-hit-title', text: title, title });
    const recBadge = pendingBadgeIfUnverified(recordVerifiedOf(item, null, rec));
    if (recBadge) titleEl.appendChild(recBadge);

    const row = el('div', {
      class: 'p14-hit',
      style: { top: `${42 + idx * 71}px` },
      role: 'button', tabindex: '0',
    }, [
      titleEl,
      el('div', { class: 'p14-hit-meta', text: meta, title: meta }),
      snippet,
    ]);
    const open = () => { if (item.record_id) goto(`#/records/${item.record_id}`); };
    row.addEventListener('click', open);
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    return row;
  }

  /* ---------------- 底部两卡 ---------------- */

  function costRow(item, idx) {
    const c = state.costs.get(Number(item.ref_id)) || null;
    const name = `${(c && c.item) || item.title || '费用'} · ${item.member_name || DASH}`;
    const amount = c
      ? `${money(c.amount_total, { space: true })} · ${date(c.pay_date) || DASH}`
      : DASH;
    const row = el('div', { class: 'p14-crow', style: { top: `${42 + idx * 25}px` } }, [
      el('div', { class: 'p14-cname', text: name, title: name }),
      el('div', { class: 'p14-camt', text: amount }),
    ]);
    row.addEventListener('click', () => goto('#/costs'));
    row.style.cursor = 'pointer';
    return row;
  }

  function attachRow(item, idx) {
    const isPolicy = item.kind === 'policy';
    const p = isPolicy ? state.policies.get(Number(item.ref_id)) : null;
    const f = isPolicy ? null : state.files.get(Number(item.ref_id));
    const name = isPolicy
      ? `${(p && p.product_name) || item.title || '保单'}`
      : `${(f && f.original_name) || item.title || '附件'}`;
    let meta = '';
    if (isPolicy) {
      meta = `${date(p && p.expiry_date) ? `保障期至 ${date(p.expiry_date)}` : ''}${p && p.insurer ? ` · ${p.insurer}` : ''}`;
    } else if (f) {
      meta = `${date(f.uploaded_at) || DASH} · ${bytes(f.size)}`;
    }
    const row = el('div', { class: 'p14-arow', style: { top: `${42 + idx * 25}px` } }, [
      el('div', { class: 'p14-aname', text: name, title: name }),
      el('div', { class: 'p14-ameta', text: meta, title: meta }),
    ]);
    const fileId = isPolicy ? (p && p.attachment_id) || null : (f && f.id) || null;
    if (fileId) {
      const dl = el('button', { class: 'p14-adl', type: 'button', text: '下载' });
      dl.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const blob = await filesApi.blob(fileId);
          downloadBlob(blob, isPolicy ? ((p && p.attachment_name) || name) : ((f && f.original_name) || name));
        } catch (err) {
          console.warn('[p14] 下载失败：', err && err.message);
          toastError((err && err.message) || '下载失败');
        }
      });
      row.appendChild(dl);
    }
    return row;
  }

  /* ---------------- 绘制 ---------------- */

  function sectionHead(title, linkText, onLink) {
    const head = el('div', { class: 'p14-sec-head' }, [el('div', { class: 'p14-sec-title', text: title })]);
    if (linkText) {
      const a = el('button', { class: 'p14-sec-more', type: 'button', text: linkText });
      a.addEventListener('click', onLink);
      head.appendChild(a);
    }
    return head;
  }

  function paint() {
    root.textContent = '';

    /* 筛选条 */
    const bar = el('div', { class: 'p14-tabs' });
    for (const t of TABS) {
      const on = state.type === t.key;
      const btn = el('button', {
        class: `p14-tab${on ? ' is-active' : ''}`,
        type: 'button',
        style: { left: `${t.x}px` },
        text: `${t.label} ${tabCount(t.key)}`,
        'aria-pressed': String(on),
      });
      btn.addEventListener('click', async () => {
        if (state.type === t.key) return;
        state.type = t.key;
        try {
          await loadSearch();
        } catch (e) {
          console.warn('[p14] 检索失败：', e && e.message);
          state.res = null;
          toastError((e && e.message) || '检索失败');
        }
        paint();
      });
      bar.appendChild(btn);
    }
    root.appendChild(bar);

    if (!state.q) {
      root.appendChild(el('div', { class: 'p14-hint', text: '请输入关键词开始检索（例如：结节 / 尿酸 / 体检）' }));
      return;
    }
    if (!state.res) {
      root.appendChild(el('div', { class: 'p14-hint', text: '检索无结果' }));
      return;
    }

    /* 指标卡 */
    const indItems = itemsOf('indicator');
    const indCard = el('div', { class: 'p14-card p14-card--ind' }, [
      sectionHead(`指标（${indItems.length}）`, '进入指标库 ›', () => goto('#/indicators')),
    ]);
    let hasPill = false;
    indItems.slice(0, MAX_IND_ROWS).forEach((it, i) => {
      const { row, pill } = indicatorRow(it, i);
      indCard.appendChild(row);
      if (pill) hasPill = true;
    });
    if (hasPill) indCard.appendChild(el('div', { class: 'p14-go-pill', 'aria-hidden': 'true' }));
    if (!indItems.length) indCard.appendChild(el('div', { class: 'p14-none', text: '该分组无命中' }));
    root.appendChild(indCard);

    /* 病历卡 */
    const recItems = itemsOf('record');
    const recCard = el('div', { class: 'p14-card p14-card--rec' }, [
      sectionHead(
        `病历与报告原文（${recItems.length}）`,
        recItems.length > MAX_REC_ROWS ? `查看全部 ${recItems.length} 条 ›` : '',
        () => goto('#/records'),
      ),
    ]);
    recItems.slice(0, MAX_REC_ROWS).forEach((it, i) => recCard.appendChild(recordRow(it, i)));
    if (!recItems.length) recCard.appendChild(el('div', { class: 'p14-none', text: '该分组无命中' }));
    root.appendChild(recCard);

    /* 底部两卡：费用 / 保单与附件 */
    const costItems = itemsOf('cost');
    const costCard = el('div', { class: 'p14-card p14-card--cost' }, [
      sectionHead(`费用（${costItems.length}）`, '', null),
    ]);
    costItems.slice(0, MAX_CARD_ROWS).forEach((it, i) => costCard.appendChild(costRow(it, i)));
    if (!costItems.length) costCard.appendChild(el('div', { class: 'p14-none', text: '该分组无命中' }));
    root.appendChild(costCard);

    const polItems = itemsOf('policy');
    const fileItems = itemsOf('file');
    const attachItems = [...polItems, ...fileItems];
    const attachCard = el('div', { class: 'p14-card p14-card--attach' }, [
      sectionHead(`保单与附件（${attachItems.length}）`, '', null),
    ]);
    attachItems.slice(0, MAX_CARD_ROWS).forEach((it, i) => attachCard.appendChild(attachRow(it, i)));
    if (!attachItems.length) attachCard.appendChild(el('div', { class: 'p14-none', text: '该分组无命中' }));
    root.appendChild(attachCard);

    if (typeof ctx.setTitle === 'function') ctx.setTitle('搜索');
  }

  try {
    await loadMeta();
    await loadSearch();
  } catch (e) {
    console.warn('[p14] 初始化失败：', e && e.message);
    state.res = null;
  }
  paint();
  if (typeof ctx.setTitle === 'function') ctx.setTitle('搜索');
  return root;
}

export default { render };
