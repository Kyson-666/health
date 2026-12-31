/**
 * P18d-1 移动端搜索（#/search?q=结节，无 tabbar）。
 *
 * 几何：搜索框 322×38 r19 白底 @16,51；3 张结果卡 362×85 r12 @14,123/218/313（全 BIG）。
 * 数据：GET /api/search?q= → groups{record,indicator,cost,policy,file}；
 *      高亮用后端返回的 highlight 分段（hit → 11px warn-text 700）。
 * 分组 tab 按「全部分组 + 有命中的分组」渲染（数据相关，故 tab 数可不等于基线的 4 个）。
 * 搜索属**明细/检索类：不过滤**（待核对数据必须可搜到去核对）。后端为 kind=indicator / record 的 item
 * 追加 record_verified（0/1）与 confirmed；record_verified === 0 的结果卡渲染「待核对」徽标（.mse-badge），
 * 字段缺失（旧后端联调期）时不标注，容错不报错。口径同桌面 p14-search.js。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { search as searchApi } from '../../api.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';

const GROUP_ORDER = ['record', 'indicator', 'cost', 'policy', 'file'];
const GROUP_LABEL = { record: '病历', indicator: '指标', cost: '费用', policy: '保单', file: '附件' };
/** 分组 → 结果卡前置图标（与底部 tab / 快捷卡同一套图标） */
const GROUP_ICON = { record: 'records', indicator: 'activity', cost: 'wallet', policy: 'shield', file: 'file' };

/** 分组 → 点击目标路由 */
function hrefOf(kind, item) {
  if (kind === 'record') return `#/records/${item.record_id || item.ref_id}`;
  if (kind === 'indicator') return `#/indicators/${item.ref_id}/trend`;
  if (kind === 'cost') return '#/costs';
  if (kind === 'policy') return '#/policies';
  if (kind === 'file') return '#/files';
  return '#/records';
}

function metaOf(kind, item) {
  const who = item.member_name || '—';
  if (kind === 'file') return `${who} · 附件 · 原件可下载`;
  if (kind === 'indicator') return `${who} · 指标 · 可查看趋势`;
  if (kind === 'cost') return `${who} · 费用记录`;
  if (kind === 'policy') return `${who} · 保单`;
  return `${who} · 病历`;
}

/** highlight 分段 → DOM（hit 用 .mse-hit；无 highlight 时退回纯文本） */
function snippetNodes(item) {
  const segs = Array.isArray(item.highlight) ? item.highlight : null;
  const nodes = [];
  if (segs && segs.length) {
    for (const s of segs) {
      const text = String((s && s.text) || '').replace(/\s+/g, ' ');
      if (!text) continue;
      if (s.hit) nodes.push(el('span', { class: 'mse-hit', text }));
      else nodes.push(document.createTextNode(text));
    }
  } else {
    nodes.push(document.createTextNode(String(item.snippet || '').replace(/\s+/g, ' ')));
  }
  return nodes;
}

/**
 * @param {{hash:string, params:object, query:{q?:string}, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-search.css');

  const navigate = (ctx && typeof ctx.navigate === 'function') ? ctx.navigate : (h) => { location.hash = h; };
  const root = el('div', { class: 'm-search' });
  root.style.height = '800px';

  const q = String((ctx && ctx.query && ctx.query.q) || '').trim();

  /* ---------- 搜索框 ---------- */
  const input = el('input', {
    class: 'mse-input',
    type: 'search',
    name: 'q',
    value: q,
    placeholder: '搜病历 / 指标 / 费用 / 附件',
    'aria-label': '搜索关键词',
    autocomplete: 'off',
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const next = String(input.value || '').trim();
      navigate(next ? `#/search?q=${encodeURIComponent(next)}` : '#/search');
    }
  });
  root.appendChild(el('div', { class: 'mse-box', 'data-name': '搜索框' }, [
    mIcon('search', 'mse-ico'),
    input,
  ]));
  const cancelBtn = el('button', { class: 'mse-cancel', type: 'button', text: '取消' });
  cancelBtn.addEventListener('click', () => navigate('#/overview'));
  root.appendChild(cancelBtn);

  if (!q) {
    root.appendChild(el('div', { class: 'mse-empty', text: '输入关键词开始搜索（如：结节）' }));
    return root;
  }

  let res = null;
  try {
    res = await searchApi({ q });
  } catch (e) {
    console.warn('[m-search] 搜索失败：', e && e.message);
    root.appendChild(el('div', { class: 'fh-todo mse-error' }, [
      el('div', { class: 'fh-todo__title', text: '搜索失败' }),
      el('div', { class: 'fh-todo__desc', text: (e && e.message) || '未知错误' }),
    ]));
    return root;
  }

  const groups = (res && res.groups) || {};
  const total = Number(res && res.total) || 0;

  /* ---------- 分组 tab ---------- */
  const tabs = [{ key: 'all', label: `全部 ${total}` }];
  for (const k of GROUP_ORDER) {
    const g = groups[k];
    const n = g && Array.isArray(g.items) ? g.items.length : 0;
    if (n > 0) tabs.push({ key: k, label: `${GROUP_LABEL[k]} ${n}` });
  }

  let active = 'all';
  const tabBtns = tabs.map((t, i) => {
    const b = el('button', {
      class: `mse-tab${i === 0 ? ' is-active' : ''}`,
      type: 'button',
      style: { left: `${20 + i * 55}px` },
      text: t.label,
    });
    b.addEventListener('click', () => {
      active = t.key;
      for (const o of tabBtns) o.btn.classList.toggle('is-active', o.btn === b);
      paint();
    });
    root.appendChild(b);
    return { key: t.key, btn: b };
  });

  /* ---------- 结果列表 ---------- */
  const listBox = el('div');
  root.appendChild(listBox);

  function collect() {
    if (active !== 'all') {
      const g = groups[active];
      return (g && Array.isArray(g.items) ? g.items : []).map((it) => ({ kind: active, it }));
    }
    const out = [];
    for (const k of GROUP_ORDER) {
      const g = groups[k];
      for (const it of (g && Array.isArray(g.items) ? g.items : [])) out.push({ kind: k, it });
    }
    return out.slice(0, 12);
  }

  function paint() {
    listBox.textContent = '';
    const rows = collect();
    if (!rows.length) {
      listBox.appendChild(el('div', { class: 'mse-empty', text: '未找到相关内容，换个关键词试试' }));
      root.style.height = '800px';
      return;
    }
    rows.forEach(({ kind, it }, i) => {
      const metaEl = el('span', { class: 'mse-card__m', text: metaOf(kind, it) });
      // 明细/检索类不过滤，只标注：record_verified=0（后端本轮追加）→ 「待核对」徽标；字段缺失容错
      if ((kind === 'record' || kind === 'indicator') && Number(it.record_verified) === 0) {
        metaEl.appendChild(el('span', { class: 'mse-badge', text: '待核对' }));
      }
      const card = el('a', {
        class: 'mse-card',
        href: hrefOf(kind, it),
        'data-name': '结果卡',
        style: { top: `${79 + i * 95}px` },
      }, [
        mIcon(GROUP_ICON[kind] || 'file', 'mse-card__ico'),
        el('span', { class: 'mse-card__t', text: it.title || '未命名命中项', title: it.title || '' }),
        el('span', { class: 'mse-card__s' }, snippetNodes(it)),
        metaEl,
      ]);
      listBox.appendChild(card);
    });
    root.style.height = `${Math.max(800, 79 + rows.length * 95 + 14)}px`;
  }

  paint();
  return root;
}

export default { render };
