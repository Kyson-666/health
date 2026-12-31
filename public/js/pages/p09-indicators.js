/**
 * P09 检查指标库（#/indicators）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（基线 SPEC-P09 坐标均为屏幕坐标，本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §1）：
 *   - 左分组卡 230×791（BIG）；分组行 206×34 r8 @x276 步进 38。
 *     按字典实际 grp 渲染（生化/血常规/甲功/肿瘤标志物/其他）+ 末尾「待归一（N）」= 6 行
 *     （基线 9 行、缺 3 行非 BIG → 覆盖率 91.2%，不补假分组）。
 *   - 右侧筛选条：成员下拉 111×32 @510 / 年份下拉 133×32 @633 / 搜索框 280×32 r16 @1136（action 热区，前端即时筛选不跳转）。
 *   - 表卡 906×745（BIG）+ thead 906×40（BIG）@510,131；年份列按数据最近 3 年动态生成（maxYear-2..maxYear）。
 *   - 行 y171 起 h44 步进 44：标准名 12px/500、原始写法 11px faint、三年值 12px NUM（最近一年 700 且异常色）、
 *     单位 / 参考 11px NUM muted、趋势列 createSparkline（SVG，不入门禁）。
 *   - 数据：GET /api/indicators + GET /api/lab-results?limit=1000（前端按 indicator_id 聚合最近 3 年值）；
 *     待归一用 GET /api/lab-results/unmatched。
 *     聚合口径：**confirmed=1 且 record_verified=1**（与后端趋势接口一致；待核对病历的指标不进表格，
 *     仅出现在待归一列表——unmatched 不过滤 verified）。
 *   - 行点击 → #/indicators/<id>/trend（带 member_id 查询）；待归一行的指标无 id → 只提示不跳转。
 *   - 无自有 action 热区（搜索框为基线 action 热区）；侧栏 10 个 nav 由外壳提供。
 *   - 待归一行「归一」弹窗（D4）：「匹配字典指标」= 可搜索下拉 combobox（输入过滤 name_std/grp/aliases，
 *     ↑↓/Enter/Esc 键盘操作，只接受列表选中项的 id，手输文本不参与提交）+ 「+ 新建」（仅 owner/admin）→ 二级弹窗
 *     POST /api/indicators；成功后插 state.indicators、重建选项并自动选中新项（selectedId=新 id），绑定仍由用户点「归一」完成。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  indicators as indApi, lab as labApi, members as membersApi,
} from '../api.js';
import { createSparkline } from '../components/sparkline.js';
import { toastWarn, toastOk, toastError } from '../components/toast.js';
import { openModal } from '../components/modal.js';
import { numTrim } from '../format.js';
import store from '../store.js';

const DASH = '—';
const UNMATCHED = '__unmatched__';
const MAX_ROWS = 8;

/**
 * 指标聚合口径（与后端 GET /api/indicators/:id/trend 一致）：confirmed=1 且 record_verified=1。
 * record_verified 来自 records.verified（src/routes/lab.js LAB_SELECT，0=待核对 / 1=已核对）：
 * 待核对病历的指标不出现在本页表格 / 趋势，但仍保留在「待归一」列表（state.unmatched 不过滤）。
 * 容错：后端字段暂缺（undefined / null，联调期未升级）时按已核对处理并 console.warn 一次，避免整页空白。
 *
 * 全站统计/趋势/聚合类口径的**唯一实现**（明细/检索类不过滤，见下）：
 *   - p09 指标表格 / 趋势列、p04 成员页摘要 + 关键指标（近 3 次）+ 健康趋势热区、p07 趋势列、
 *     移动端 m-indicators 指标卡序列均复用本函数，禁止另写第三份；
 *     新增聚合点一律 import { labVerifiedOk } from './p09-indicators.js'（移动端同理 '../p09-indicators.js'）。
 *   - 明细/检索类（lab-results 列表、待归一、搜索结果 p14/m-search、病历详情指标表）**不过滤**，只标注「待核对」。
 */
let p09WarnedMissingVerified = false;
export function labVerifiedOk(l) {
  if (l.record_verified === undefined || l.record_verified === null) {
    if (!p09WarnedMissingVerified) {
      p09WarnedMissingVerified = true;
      console.warn('[labVerifiedOk] lab_results 行缺少 record_verified 字段（后端未升级？），聚合口径暂不按病历核对状态过滤');
    }
    return true;
  }
  return Number(l.record_verified) === 1;
}

/** 指标字典分组（按出现顺序） */
function buildGroups(indicators, unmatchedCount) {
  const order = [];
  const counts = new Map();
  for (const ind of indicators) {
    const g = String(ind.grp || '其他');
    if (!counts.has(g)) { counts.set(g, 0); order.push(g); }
    counts.set(g, counts.get(g) + 1);
  }
  const groups = order.map((g) => ({ key: g, name: g, count: counts.get(g) || 0, danger: false }));
  groups.push({ key: UNMATCHED, name: '待归一', count: unmatchedCount, danger: true });
  return groups;
}

function valueOf(lab) {
  if (lab.value_num !== null && lab.value_num !== undefined && lab.value_num !== '') return numTrim(lab.value_num);
  const t = String(lab.value_text || '').trim();
  return t || '';
}

function refTextOf(lab, ind) {
  if (lab) {
    const low = lab.ref_low;
    const high = lab.ref_high;
    const hasLow = low !== null && low !== undefined && low !== '';
    const hasHigh = high !== null && high !== undefined && high !== '';
    if (lab.ref_text) return String(lab.ref_text);
    if (hasLow && Number(low) > 0 && hasHigh) return `${numTrim(low)}-${numTrim(high)}`;
    if (hasHigh) return `<${numTrim(high)}`;
    if (hasLow && Number(low) > 0) return `>${numTrim(low)}`;
  }
  if (ind && ind.ref_template) return String(ind.ref_template);
  return DASH;
}

/** 归一弹窗 combobox 的 listbox id 序号（同页可能先后开多个弹窗，id 必须唯一） */
let relateSeq = 0;

/**
 * 字典项显示名：标准名（分组）。归一弹窗 combobox 与新建后回填共用。
 * @param {{name_std?:string,name?:string,grp?:string}} ind
 */
export function indLabel(ind) {
  if (!ind) return '';
  const name = String(ind.name_std || ind.name || '未命名');
  const grp = String(ind.grp || '').trim();
  return grp ? `${name}（${grp}）` : name;
}

/** aliases 容错解析：数组 / JSON 字符串 / 分隔串（逗号分号竖线）/ 空 → string[]（不抛） */
export function indAliases(ind) {
  const raw = ind ? ind.aliases : null;
  const norm = (v) => String(v == null ? '' : v).trim();
  if (Array.isArray(raw)) return raw.map(norm).filter(Boolean);
  const s = norm(raw);
  if (!s) return [];
  if (s[0] === '[' || s[0] === '"') {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map(norm).filter(Boolean);
      return [norm(parsed)].filter(Boolean);
    } catch { /* 非法 JSON：整串按别名兜底，不影响搜索 */ }
  }
  return s.split(/[,，;；|]/).map(norm).filter(Boolean);
}

/**
 * combobox 过滤：name_std / name（后端兜底字段）/ grp / aliases 任一包含即命中，
 * 大小写不敏感 + 两端 trim；空关键字返回全部（浅拷贝，调用方不改动原数组）。
 */
export function filterIndicators(list, keyword) {
  const arr = Array.isArray(list) ? list : [];
  const k = String(keyword == null ? '' : keyword).trim().toLowerCase();
  if (!k) return arr.slice();
  return arr.filter((ind) => [ind && ind.name_std, ind && ind.name, ind && ind.grp, ...indAliases(ind)]
    .some((t) => String(t == null ? '' : t).toLowerCase().includes(k)));
}

/** 日期升序（同日按 lab id 升序） */
function byDateAsc(a, b) {
  const da = String(a.report_date || '');
  const db = String(b.report_date || '');
  if (da !== db) return da < db ? -1 : 1;
  return Number(a.id || 0) - Number(b.id || 0);
}

function searchIcon() {
  const span = el('span', { class: 'p09-search__icon', 'aria-hidden': 'true' });
  span.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none">'
    + '<circle cx="6" cy="6" r="4.2" stroke="currentColor" stroke-width="1.3"/>'
    + '<path d="M9.2 9.2L12.4 12.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
  return span;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, user:object, role:string, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p09-indicators'));

  const root = el('div', { class: 'p09' });

  /** 「+ 新建」字典项可见性：后端 POST /api/indicators = acl.requireCap('manage_ai_indicators')（owner / admin） */
  const role = (ctx && (ctx.role || (ctx.user && ctx.user.role))) || '';
  const canManageIndicators = role === 'owner' || role === 'admin';

  const state = {
    indicators: [],
    labs: [],
    unmatched: [],
    members: [],
    grp: '',
    memberId: '',
    expanded: false,
    keyword: '',
  };

  /* ---------------- 指标归一模态 ---------------- */

  /**
   * 新建字典项二级弹窗（D4）。
   * 后端 POST /api/indicators：acl.requireCap('manage_ai_indicators')（owner / admin），
   * 重名 → 400「指标名称已存在」（src/routes/lab.js:267）。
   * 失败时错误写进弹窗内 .fh-error 且 **不关弹窗**；成功后回调（调用方插字典 + 重跑下拉）。
   * 全部节点走 el() + fh-* 类（项目红线：不写 innerHTML，样式在 p09-indicators.css）。
   * @param {(row:object)=>void} onCreated
   */
  function openNewIndicatorModal(onCreated) {
    const nameIn = el('input', { class: 'fh-input', name: 'name_std', type: 'text', placeholder: '标准名（必填）', autocomplete: 'off' });
    const aliasIn = el('input', { class: 'fh-input', name: 'aliases', type: 'text', placeholder: '别名，逗号分隔', autocomplete: 'off' });
    const unitIn = el('input', { class: 'fh-input', name: 'unit_default', type: 'text', placeholder: '如 μmol/L', autocomplete: 'off' });
    const grpIn = el('input', { class: 'fh-input', name: 'grp', type: 'text', placeholder: '如 生化 / 血常规', autocomplete: 'off' });
    const refIn = el('input', { class: 'fh-input', name: 'ref_template', type: 'text', placeholder: '如 208-428', autocomplete: 'off' });
    const err = el('div', { class: 'fh-error', text: '' });
    const field = (label, input) => el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: label }), input]);

    const body = el('div', { class: 'p09-dform' }, [
      field('标准名', nameIn),
      field('别名（逗号分隔）', aliasIn),
      el('div', { class: 'p09-dform__row' }, [field('默认单位', unitIn), field('分组', grpIn)]),
      field('参考范围模板', refIn),
      err,
    ]);
    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '创建' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: '新建字典项', body, width: 460,
      foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      const nameStd = String(nameIn.value || '').trim();
      if (!nameStd) { err.textContent = '请填写标准名'; nameIn.focus(); return; }
      const aliases = String(aliasIn.value || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      busy = true;
      ok.disabled = true;
      err.textContent = '';
      try {
        const row = await indApi.create({
          name_std: nameStd,
          aliases: JSON.stringify(aliases),
          unit_default: String(unitIn.value || '').trim(),
          grp: String(grpIn.value || '').trim(),
          ref_template: String(refIn.value || '').trim(),
        });
        modal.close('ok');
        if (typeof onCreated === 'function') await onCreated(row || { name_std: nameStd, aliases: JSON.stringify(aliases) });
      } catch (e) {
        console.warn('[p09] 新建字典项失败：', e && e.message);
        err.textContent = (e && e.message) || '创建失败';   // 400 重名 / 403 无权限都显示在这里，弹窗不关
        busy = false;
        ok.disabled = false;
      }
    };
    ok.addEventListener('click', submit);
    nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    return modal;
  }

  /**
   * 指标归一弹窗（D4）：「匹配字典指标」= 可搜索下拉（combobox），替代原生 <select>。
   * 状态：selectedId 只在「点选项 / Enter 选中」时写入——用户手输文本永远不参与提交；
   * keyword 只驱动过滤。文本变化即清空 selectedId（除非文本正好等于当前选中项显示名）。
   * 键盘：↑/↓ 移动高亮、Enter 选中、Esc 只收面板（window 捕获阶段拦下，不透传给 modal 的关弹窗逻辑）。
   */
  function openRelateModal(lab, onDone) {
    relateSeq += 1;
    const listId = `p09-indlist-${relateSeq}`;
    let selectedId = 0;
    let keyword = '';
    let expanded = false;
    let hi = -1;          // 高亮项下标（-1 = 无）
    let items = [];       // 当前过滤结果，与 list 的 .p09-combo__opt 子节点一一对应

    const input = el('input', {
      class: 'p09-combo__input',
      type: 'text',
      role: 'combobox',
      'aria-label': '匹配字典指标',
      'aria-expanded': 'false',
      'aria-controls': listId,
      'aria-autocomplete': 'list',
      autocomplete: 'off',
      placeholder: '搜索或选择字典指标',
    });
    const chev = el('button', {
      class: 'p09-combo__chev', type: 'button', 'aria-label': '展开 / 收起字典指标列表', text: '∨',
    });
    const list = el('div', { class: 'p09-combo__list', id: listId, role: 'listbox', 'aria-label': '字典指标选项' });
    const box = el('div', { class: 'p09-combo' }, [input, chev, list]);
    const err = el('div', { class: 'fh-error', text: '' });
    const newBtn = el('button', { class: 'fh-btn fh-btn--ghost p09-newind', type: 'button', text: '+ 新建' });
    // 仅 owner / admin 可见（后端 manage_ai_indicators）；其它角色隐藏入口，点了必 403
    if (canManageIndicators) newBtn.addEventListener('click', () => { setExpanded(false); openNewIndicatorModal(onCreated); });

    const labelOfSel = () => indLabel(state.indicators.find((x) => Number(x.id) === selectedId));

    function markHi() {
      const kids = list.children;
      for (let i = 0; i < kids.length; i += 1) {
        kids[i].classList.toggle('is-hi', i === hi);
      }
      if (hi >= 0 && kids[hi]) {
        input.setAttribute('aria-activedescendant', kids[hi].id);
        const top = kids[hi].offsetTop;
        const bottom = top + kids[hi].offsetHeight;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
      } else {
        input.removeAttribute('aria-activedescendant');
      }
    }

    /** 重建可见选项；再次打开时高亮当前选中项，搜索态默认高亮首项（Enter 即选中） */
    function paintList() {
      items = filterIndicators(state.indicators, keyword);
      list.textContent = '';
      if (!items.length) {
        list.appendChild(el('div', { class: 'p09-combo__empty', text: '无匹配字典项' }));
        hi = -1;
        input.removeAttribute('aria-activedescendant');
        return;
      }
      const selIdx = items.findIndex((x) => Number(x.id) === selectedId);
      hi = selIdx >= 0 ? selIdx : (String(keyword).trim() ? 0 : -1);
      items.forEach((ind, i) => {
        const opt = el('div', {
          class: 'p09-combo__opt',
          id: `${listId}-${i}`,
          role: 'option',
          'aria-selected': Number(ind.id) === selectedId ? 'true' : 'false',
          text: indLabel(ind),
        });
        opt.addEventListener('click', (e) => { e.preventDefault(); pick(ind); });
        list.appendChild(opt);
      });
      markHi();
    }

    function setExpanded(next) {
      expanded = !!next;
      box.classList.toggle('is-open', expanded);
      input.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      if (!expanded) { hi = -1; input.removeAttribute('aria-activedescendant'); }
    }

    function openPanel() { paintList(); setExpanded(true); }

    /** 唯一写 selectedId 的入口（鼠标点选 / Enter 选中） */
    function pick(ind) {
      selectedId = Number(ind && ind.id) || 0;
      keyword = '';
      input.value = indLabel(ind);
      err.textContent = '';
      setExpanded(false);
    }

    function move(delta) {
      if (!items.length) return;
      const from = hi < 0 ? (delta > 0 ? -1 : 0) : hi;
      hi = Math.min(items.length - 1, Math.max(0, from + delta));
      markHi();
    }

    // 用 click 而不是 focus 展开：openModal 挂载后会自动 focus 首个输入框，
    // 若绑 focus 会变成「一打开弹窗就自动铺开列表」。
    // 面板已展开时再点输入框只当移动光标，不重置过滤词（否则输入到一半会看到全量列表）。
    input.addEventListener('click', () => {
      if (expanded) return;
      keyword = '';
      openPanel();
      try { input.select(); } catch { /* 忽略 */ }
    });
    input.addEventListener('input', () => {
      keyword = String(input.value || '');
      if (selectedId && keyword.trim() !== String(labelOfSel() || '').trim()) selectedId = 0;
      openPanel();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!expanded) { openPanel(); return; }
        move(e.key === 'ArrowDown' ? 1 : -1);
      } else if (e.key === 'Enter') {
        if (expanded && hi >= 0 && items[hi]) { e.preventDefault(); pick(items[hi]); } else if (!expanded) { e.preventDefault(); openPanel(); }
      } else if (e.key === 'Tab') {
        setExpanded(false);
      }
    });
    chev.addEventListener('click', () => {
      if (expanded) setExpanded(false);
      else { keyword = ''; openPanel(); input.focus(); }
    });

    /* Esc：面板开着时只收面板。modal.js 的 Esc 监听在 document 捕获阶段，必须用 window 捕获先拦停。 */
    const onWinKey = (e) => {
      if (e.key !== 'Escape' || !expanded) return;
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      else e.stopPropagation();
      e.preventDefault();
      setExpanded(false);
      input.focus();
    };
    /* 点击面板外任意处收起（pointerdown 同时覆盖鼠标与触摸） */
    const onDocDown = (e) => { if (expanded && !box.contains(e.target)) setExpanded(false); };
    window.addEventListener('keydown', onWinKey, true);
    document.addEventListener('pointerdown', onDocDown, true);

    const body = el('div', { class: 'p09-form' }, [
      el('div', { class: 'fh-field' }, [
        el('span', { class: 'fh-label', text: '匹配字典指标' }),
        el('div', { class: 'p09-indrow' }, [box, canManageIndicators ? newBtn : null]),
      ]),
      err,
    ]);

    /**
     * 新建成功后：插字典 → 重建选项 → 自动选中新项（selectedId + 输入框显示名）→ toastOk。
     * 交互选择「不自动归一」：绑定仍由用户回到一级弹窗点「归一」完成
     * （删除 / 建字典项都是写操作，拆成两步可避免误建即误绑，也便于继续改选项）。
     */
    async function onCreated(row) {
      const id = Number(row && row.id);
      if (id && !state.indicators.some((x) => Number(x.id) === id)) {
        state.indicators = [...state.indicators, { ...row, id }];
      } else if (!id) {
        state.indicators = await indApi.list().catch(() => state.indicators);
      }
      if (id) {
        selectedId = id;
        keyword = '';
        input.value = indLabel(state.indicators.find((x) => Number(x.id) === id) || row);
        err.textContent = '';
      }
      paintList();
      toastOk('字典项已创建');
      paintAll();   // 左侧分组计数 / 字典表格同步（弹窗挂 body，不受重绘影响）
    }

    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '归一' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: '指标归一', body, width: 480, className: 'fh-modal--p09relate',
      onClose: () => {
        window.removeEventListener('keydown', onWinKey, true);
        document.removeEventListener('pointerdown', onDocDown, true);
      },
      foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      if (!selectedId) { err.textContent = '请选择字典指标'; setExpanded(false); return; }   // 手输文本不算选中
      busy = true;
      ok.disabled = true;
      err.textContent = '';
      try {
        await labApi.update(lab.id, { indicator_id: selectedId });
        modal.close('ok');
        toastOk('指标已归一');
        if (typeof onDone === 'function') await onDone();
      } catch (e) {
        err.textContent = (e && e.message) || '归一失败';
        ok.disabled = false;
        busy = false;
      }
    };
    ok.addEventListener('click', submit);
    return modal;
  }

  /* ---------------- 数据加载 ---------------- */

  async function loadAll() {
    const [inds, labs, unmatched, members] = await Promise.all([
      indApi.list().catch((e) => { console.warn('[p09] indicators 加载失败：', e && e.message); return []; }),
      labApi.list({ limit: 1000 }).catch((e) => { console.warn('[p09] lab_results 加载失败：', e && e.message); return []; }),
      labApi.unmatched().catch((e) => { console.warn('[p09] unmatched 加载失败：', e && e.message); return []; }),
      membersApi.list().catch((e) => { console.warn('[p09] members 加载失败：', e && e.message); return []; }),
    ]);
    state.indicators = Array.isArray(inds) ? inds : [];
    state.labs = Array.isArray(labs) ? labs : [];
    state.unmatched = Array.isArray(unmatched) ? unmatched : [];
    state.members = Array.isArray(members) ? members : [];
  }

  /* ---------------- 计算 ---------------- */

  /* 表格 / 计数 / sparkline 共用口径：confirmed=1 且 record_verified=1（与后端趋势接口一致，见 labVerifiedOk） */
  const inScope = (l) => Number(l.confirmed) === 1
    && labVerifiedOk(l)
    && (!state.memberId || String(l.member_id) === String(state.memberId));

  function groupsNow() {
    const unmatchedScope = state.unmatched.filter(
      (l) => !state.memberId || String(l.member_id) === String(state.memberId),
    );
    return buildGroups(state.indicators, unmatchedScope.length);
  }

  /** 数据年份范围：maxYear-2 .. maxYear（无数据用今年） */
  function yearCols() {
    const years = state.labs.map((l) => Number(String(l.report_date || '').slice(0, 4))).filter((y) => y > 0);
    const maxYear = years.length ? Math.max(...years) : new Date().getFullYear();
    return [maxYear - 2, maxYear - 1, maxYear];
  }

  function matchKeyword(texts) {
    const k = state.keyword.trim().toLowerCase();
    if (!k) return true;
    return texts.some((t) => String(t || '').toLowerCase().includes(k));
  }

  /** 某个指标（在成员范围内）的读数组 */
  function labsOfIndicator(indId) {
    return state.labs.filter((l) => inScope(l) && Number(l.indicator_id) === Number(indId)).sort(byDateAsc);
  }

  /** 行模型：{ key, id|null, name, raw, ys:[{text,flag,has}|null×3], unit, ref, spark, danger } */
  function buildRows(grp, cols) {
    const rows = [];
    if (grp === UNMATCHED) {
      const list = state.unmatched
        .filter((l) => !state.memberId || String(l.member_id) === String(state.memberId))
        .slice()
        .sort(byDateAsc);
      for (const l of list) {
        const raw = String(l.indicator_raw || '未命名');
        if (!matchKeyword([raw])) continue;
        const y = Number(String(l.report_date || '').slice(0, 4));
        const ys = cols.map((c) => (c === y ? { text: valueOf(l) || DASH, flag: l.flag || 'normal', has: true } : null));
        rows.push({
          key: `u${l.id}`, id: null, name: raw, raw: DASH,
          ys, unit: String(l.unit || '') || DASH, ref: refTextOf(l, null),
          spark: null, danger: false, lab: l,
        });
      }
      return rows;
    }
    const inds = state.indicators
      .filter((i) => String(i.grp || '其他') === grp)
      .slice()
      .sort((a, b) => (Number(a.chart_sort || 0) - Number(b.chart_sort || 0)) || (Number(a.id) - Number(b.id)));
    for (const ind of inds) {
      const labs = labsOfIndicator(ind.id);
      if (!labs.length) continue;
      const latest = labs[labs.length - 1];
      const rawTexts = labs.map((l) => l.indicator_raw);
      let aliases = [];
      try { aliases = JSON.parse(ind.aliases || '[]'); } catch { aliases = []; }
      if (!matchKeyword([ind.name_std, ...(Array.isArray(aliases) ? aliases : []), ...rawTexts])) continue;
      const ys = cols.map((c) => {
        const inYear = labs.filter((l) => Number(String(l.report_date || '').slice(0, 4)) === c);
        if (!inYear.length) return null;
        const l = inYear[inYear.length - 1];
        return { text: valueOf(l) || DASH, flag: l.flag || 'normal', has: true };
      });
      const values = labs.map((l) => Number(l.value_num)).filter((n) => Number.isFinite(n));
      const sparkVals = values.length >= 2 ? values : null;
      const flag = String(latest.flag || 'normal');
      rows.push({
        key: `i${ind.id}`,
        id: Number(ind.id),
        name: String(ind.name_std || '未命名指标'),
        raw: String(latest.indicator_raw || DASH),
        ys,
        unit: String(latest.unit || ind.unit_default || '') || DASH,
        ref: refTextOf(latest, ind),
        spark: sparkVals,
        sparkDanger: flag === 'high' || flag === 'low',
        danger: false,
      });
    }
    return rows;
  }

  /* ---------------- 骨架（只建一次，避免输入框失焦） ---------------- */

  const groupsCard = el('div', { class: 'p09-groups' }, [
    el('div', { class: 'p09-groups__title', text: '指标分组' }),
  ]);
  const groupList = el('div', { class: 'p09-grouplist' });
  groupsCard.appendChild(groupList);
  root.appendChild(groupsCard);

  const memberSel = el('select', { class: 'p09-sel', 'aria-label': '按成员筛选' });
  const memberWrap = el('div', { class: 'p09-selwrap p09-selwrap--member' }, [
    memberSel, el('span', { class: 'p09-chev', text: '∨' }),
  ]);
  root.appendChild(memberWrap);

  const yearSel = el('select', { class: 'p09-sel', 'aria-label': '按年份范围筛选' });
  const yearWrap = el('div', { class: 'p09-selwrap p09-selwrap--year' }, [
    yearSel, el('span', { class: 'p09-chev', text: '∨' }),
  ]);
  root.appendChild(yearWrap);

  const searchInput = el('input', {
    class: 'p09-search__input',
    type: 'search',
    name: 'indicator_q',
    placeholder: '搜索指标名 / 别名',
    'aria-label': '搜索指标名 / 别名',
    autocomplete: 'off',
  });
  const searchBox = el('div', { class: 'p09-search', role: 'search' }, [searchIcon(), searchInput]);
  root.appendChild(searchBox);

  root.appendChild(el('div', { class: 'p09-card' }));
  const thead = el('div', { class: 'p09-thead' });
  root.appendChild(thead);
  const rowsWrap = el('div', { class: 'p09-rows' });
  root.appendChild(rowsWrap);
  const moreWrap = el('div', { class: 'p09-more' });
  root.appendChild(moreWrap);

  searchInput.addEventListener('input', () => {
    state.keyword = searchInput.value || '';
    state.expanded = false;
    paintTable();
  });
  memberSel.addEventListener('change', () => {
    state.memberId = memberSel.value;
    state.expanded = false;
    paintAll();
  });
  yearSel.addEventListener('change', () => { /* 仅一段年份区间：无其它可选 */ });

  /* ---------------- 绘制 ---------------- */

  function paintSelectors(cols) {
    // 成员下拉
    memberSel.textContent = '';
    memberSel.appendChild(el('option', { value: '', text: '成员：全部' }));
    for (const m of state.members) {
      memberSel.appendChild(el('option', { value: String(m.id), text: `成员：${m.name || '未命名'}` }));
    }
    memberSel.value = String(state.memberId || '');

    // 年份下拉（数据最近 3 年区间）
    yearSel.textContent = '';
    yearSel.appendChild(el('option', { value: 'range', text: `年份：${cols[0]}-${cols[cols.length - 1]}` }));
    yearSel.value = 'range';
  }

  function paintGroups() {
    const groups = groupsNow();
    if (!groups.some((g) => g.key === state.grp)) state.grp = groups.length ? groups[0].key : '';
    groupList.textContent = '';
    groups.forEach((g, i) => {
      const on = g.key === state.grp;
      const btn = el('button', {
        class: `p09-grow${on ? ' is-active' : ''}${g.danger ? ' p09-grow--danger' : ''}`,
        type: 'button',
        'data-grp': g.key,
        style: { top: `${i * 38}px` },
      }, [
        el('span', { class: 'p09-grow__name', text: g.name }),
        el('span', { class: 'p09-grow__count', text: `${g.count} 项` }),
      ]);
      btn.addEventListener('click', () => {
        state.grp = g.key;
        state.expanded = false;
        paintAll();
      });
      groupList.appendChild(btn);
    });
  }

  function paintTable() {
    const cols = yearCols();
    const groups = groupsNow();
    const grp = groups.some((g) => g.key === state.grp) ? state.grp : (groups[0] ? groups[0].key : '');
    const rows = buildRows(grp, cols);

    /* ---- thead ---- */
    thead.textContent = '';
    const thDefs = [
      { t: '指标（标准名）', x: 16 },
      { t: '原始写法', x: 206 },
      { t: String(cols[0]), x: 366 },
      { t: String(cols[1]), x: 446 },
      { t: String(cols[2]), x: 526 },
      { t: '单位', x: 606 },
      { t: '参考范围', x: 696 },
      { t: '趋势', x: 801 },
    ];
    for (const d of thDefs) {
      thead.appendChild(el('span', { class: 'p09-th', style: { left: `${d.x}px` }, text: d.t }));
    }

    /* ---- rows ---- */
    rowsWrap.textContent = '';
    moreWrap.textContent = '';

    const shown = state.expanded ? rows : rows.slice(0, MAX_ROWS);
    shown.forEach((r, i) => {
      const cells = [
        el('span', { class: 'p09-c p09-c--name', text: r.name }),
        el('span', { class: 'p09-c p09-c--raw', text: r.raw }),
      ];
      cols.forEach((c, yi) => {
        const cell = r.ys[yi];
        const isLatest = yi === cols.length - 1;
        let cls = `p09-c p09-c--y${yi}`;
        let text = DASH;
        if (cell) {
          text = cell.text;
          if (isLatest) {
            cls += ' is-latest';
            if (cell.flag === 'high') cls += ' is-danger';
            else if (cell.flag === 'low') cls += ' is-warn';
          }
        } else {
          cls += ' is-empty';
        }
        cells.push(el('span', { class: cls, text }));
      });
      cells.push(el('span', { class: 'p09-c p09-c--unit', text: r.unit }));
      cells.push(el('span', { class: 'p09-c p09-c--ref', text: r.ref }));
      const sparkBox = el('span', { class: 'p09-spark' });
      if (r.spark) {
        const sp = createSparkline({
          values: r.spark,
          width: 70,
          height: 24,
          color: r.sparkDanger ? 'var(--danger)' : 'var(--brand)',
        });
        sparkBox.appendChild(sp);
      }
      cells.push(sparkBox);

      const row = el('a', {
        class: 'p09-row',
        href: r.id ? `#/indicators/${r.id}/trend${state.memberId ? `?member_id=${state.memberId}` : ''}` : '#',
        style: { top: `${i * 44}px` },
      }, cells);
      if (!r.id) {
        row.addEventListener('click', (e) => e.preventDefault());
        // 归一 = 写操作（PUT /api/lab-results/:id → acl.requireWrite({member_id, record_id})）：
        // 该 lab 所在病历/成员不可写（viewer / 只读授权 / perms 未加载）时不渲染「归一」入口
        if (store.canWriteRecord({ id: r.lab.record_id, member_id: r.lab.member_id })) {
          const act = el('button', { class: 'p09-relate', type: 'button', text: '归一' });
          act.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openRelateModal(r.lab, async () => { await loadAll(); paintAll(); });
          });
          sparkBox.replaceWith(act);
        }
      }
      rowsWrap.appendChild(row);
    });

    if (!shown.length) {
      rowsWrap.appendChild(el('div', {
        class: 'p09-empty',
        text: state.keyword ? '没有匹配的指标，试试其它关键词' : '该分组下暂无指标读数',
      }));
    }

    /* ---- 展开全部 ---- */
    if (!state.expanded && rows.length > MAX_ROWS) {
      const confirmedCount = rows.reduce((s, r) => {
        if (r.id) return s + labsOfIndicator(r.id).length;
        return s + 1;
      }, 0);
      const btn = el('button', {
        class: 'p09-more__btn',
        type: 'button',
        text: `展开全部 ${confirmedCount} 项已确认指标`,
      });
      btn.addEventListener('click', () => {
        state.expanded = true;
        paintTable();
      });
      moreWrap.appendChild(btn);
    }
  }

  function paintAll() {
    const cols = yearCols();
    paintSelectors(cols);
    paintGroups();
    paintTable();
  }

  await loadAll();
  paintAll();
  if (typeof ctx.setTitle === 'function') ctx.setTitle('检查指标库');
  return root;
}

export default { render };
