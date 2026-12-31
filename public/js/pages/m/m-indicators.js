/**
 * P18h-2 移动端检查指标库（#/indicators，无 tabbar）。
 *
 * 几何（CSS 内 top = 基线 y − 44）：
 *   4 成员 chip 57×28 r14 @16/81/146/211,88；指标卡 [14,124,362,209] r12 白底（BIG）；
 *   待归一卡 [14,343,362,487] r12 danger-bg（BIG）+ 按钮 84×32 r8 白底 @28,416。
 * 数据：GET /api/indicators + GET /api/lab-results?limit=1000（按 indicator_id 聚合 confirmed=1 且 record_verified=1 的序列，
 *      口径同桌面 P09 与后端趋势接口）
 *      + GET /api/lab-results/unmatched（待归一 3）+ GET /api/members（成员 chip）。
 * 行点击 → #/indicators/<id>/trend?member_id=<id>。
 * 待归一「归一」弹窗（D4）：「匹配字典指标」= 可搜索下拉 combobox（输入过滤 name_std/grp/aliases，
 * ↑↓/Enter/Esc 键盘操作，只接受列表选中项 id，手输文本不参与提交）+ 「+ 新建」（仅 owner/admin）→ 340 宽二级弹窗
 * POST /api/indicators；成功插 state.inds 并自动选中新项（selectedId=新 id），绑定仍由用户点「归一」；
 * 失败错误写进弹窗内 .fh-error，不关弹窗。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import {
  indicators as indApi, lab as labApi, members as membersApi,
} from '../../api.js';
import { date, numTrim } from '../../format.js';
import { openModal } from '../../components/modal.js';
import { toastOk, toastError } from '../../components/toast.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';
// 统计/趋势/聚合类统一口径（confirmed=1 且 record_verified=1）：复用 p09 全站唯一实现，
// 不另写第二份判定（p09 模块顶层只有 import / 常量 / 函数声明，无 DOM 与 loadPageCss 副作用；
// 桌面 p04 / p07 已是同一复用模式）。字段缺失时的 console.warn 由 p09 统一发出。
// indLabel / filterIndicators 同为归一弹窗 combobox 的共用显示名与过滤口径（两端一份实现）。
import { labVerifiedOk, indLabel, filterIndicators } from '../p09-indicators.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { hasCap, canWriteMember, canWriteRecord } from '../../store.js';

const DASH = '—';
/** 归一弹窗 combobox 的 listbox id 序号（同页可能先后开多个弹窗，id 必须唯一） */
let relateSeq = 0;

function valueText(l) {
  if (!l) return DASH;
  if (l.value_num !== null && l.value_num !== undefined && l.value_num !== '') return numTrim(l.value_num);
  const t = String(l.value_text || '').trim();
  return t || DASH;
}

function flagMark(flag) {
  if (flag === 'high') return ' ↑';
  if (flag === 'low') return ' ↓';
  return '';
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-indicators.css');

  const root = el('div', { class: 'm-indicators' });
  const state = { members: [], inds: [], labs: [], unmatched: [], memberId: null };
  let indName = new Map();
  /** 「+ 新建」字典项可见性：后端 POST /api/indicators = acl.requireCap('manage_ai_indicators')（owner / admin） */
  const canManageIndicators = hasCap('manage_ai_indicators');

  /**
   * 待归一「归一」可写判定：PUT /api/lab-results/:id = acl.requireWrite({member_id, record_id})。
   * 用 store helper 组合（不复制 acl）：成员可写 或 该 lab 所属病历可写（用 lab.record_id，不是 lab.id）。
   */
  function canWriteLab(lab) {
    if (!lab) return false;
    return canWriteMember(lab.member_id) || canWriteRecord({ id: lab.record_id, member_id: lab.member_id });
  }

  function goto(hash) {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  async function loadAll() {
    const [membersR, indsR, labsR, unmR] = await Promise.all([
      membersApi.list().catch((e) => { console.warn('[m-indicators] members 失败：', e && e.message); return []; }),
      indApi.list().catch((e) => { console.warn('[m-indicators] indicators 失败：', e && e.message); return []; }),
      labApi.list({ limit: 1000 }).catch((e) => { console.warn('[m-indicators] lab_results 失败：', e && e.message); return []; }),
      labApi.unmatched().catch((e) => { console.warn('[m-indicators] unmatched 失败：', e && e.message); return []; }),
    ]);
    state.members = Array.isArray(membersR) ? membersR : [];
    state.inds = Array.isArray(indsR) ? indsR : [];
    state.labs = Array.isArray(labsR) ? labsR : [];
    state.unmatched = Array.isArray(unmR) ? unmR : [];
    state.memberId = state.members.length ? Number(state.members[0].id) : null;
    indName = new Map(state.inds.map((i) => [Number(i.id), i.name_std || i.name || '']));
  }

  function openNewIndicatorModal(onCreated) {
    const nameIn = el('input', { class: 'fh-input', name: 'name_std', type: 'text', placeholder: '标准名（必填）', autocomplete: 'off' });
    const aliasIn = el('input', { class: 'fh-input', name: 'aliases', type: 'text', placeholder: '别名，逗号分隔', autocomplete: 'off' });
    const unitIn = el('input', { class: 'fh-input', name: 'unit_default', type: 'text', placeholder: '如 μmol/L', autocomplete: 'off' });
    const grpIn = el('input', { class: 'fh-input', name: 'grp', type: 'text', placeholder: '如 生化 / 血常规', autocomplete: 'off' });
    const refIn = el('input', { class: 'fh-input', name: 'ref_template', type: 'text', placeholder: '如 208-428', autocomplete: 'off' });
    const err = el('div', { class: 'fh-error', text: '' });
    const field = (label, input) => el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: label }), input]);

    const body = el('div', { class: 'mi-dform' }, [
      field('标准名', nameIn),
      field('别名（逗号分隔）', aliasIn),
      el('div', { class: 'mi-dform__row' }, [field('默认单位', unitIn), field('分组', grpIn)]),
      field('参考范围模板', refIn),
      err,
    ]);
    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '创建' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    // 移动 390 视口：340 < max-width(100vw-32)=358，不产生横向溢出（验收项）
    const modal = openModal({
      title: '新建字典项', body, width: 340,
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
        console.warn('[m-indicators] 新建字典项失败：', e && e.message);
        err.textContent = (e && e.message) || '创建失败';   // 400 重名 / 403 无权限都显示在这里，弹窗不关
        busy = false;
        ok.disabled = false;
      }
    };
    ok.addEventListener('click', submit);
    nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    return modal;
  }

  function openRelateModal(lab, onDone) {
    relateSeq += 1;
    const listId = `mi-indlist-${relateSeq}`;
    let selectedId = 0;
    let keyword = '';
    let expanded = false;
    let hi = -1;          // 高亮项下标（-1 = 无）
    let items = [];       // 当前过滤结果，与 list 的 .mi-combo__opt 子节点一一对应

    const input = el('input', {
      class: 'mi-combo__input',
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
      class: 'mi-combo__chev', type: 'button', 'aria-label': '展开 / 收起字典指标列表', text: '∨',
    });
    const list = el('div', { class: 'mi-combo__list', id: listId, role: 'listbox', 'aria-label': '字典指标选项' });
    const box = el('div', { class: 'mi-combo' }, [input, chev, list]);
    const err = el('div', { class: 'fh-error', text: '' });
    const newBtn = el('button', { class: 'fh-btn fh-btn--ghost mi-newind', type: 'button', text: '+ 新建' });
    // 仅 owner / admin 可见（后端 manage_ai_indicators）；其它角色隐藏入口，点了必 403
    if (canManageIndicators) newBtn.addEventListener('click', () => { setExpanded(false); openNewIndicatorModal(onCreated); });

    const labelOfSel = () => indLabel(state.inds.find((x) => Number(x.id) === selectedId));

    function markHi() {
      const kids = list.children;
      for (let i = 0; i < kids.length; i += 1) kids[i].classList.toggle('is-hi', i === hi);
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
      items = filterIndicators(state.inds, keyword);
      list.textContent = '';
      if (!items.length) {
        list.appendChild(el('div', { class: 'mi-combo__empty', text: '无匹配字典项' }));
        hi = -1;
        input.removeAttribute('aria-activedescendant');
        return;
      }
      const selIdx = items.findIndex((x) => Number(x.id) === selectedId);
      hi = selIdx >= 0 ? selIdx : (String(keyword).trim() ? 0 : -1);
      items.forEach((ind, i) => {
        const opt = el('div', {
          class: 'mi-combo__opt',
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

    /** 唯一写 selectedId 的入口（触摸点选 / Enter 选中） */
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
    // 若绑 focus 会变成「一打开弹窗就自动铺开列表」（移动端还会连带弹软键盘）。
    // 面板已展开时再点输入框只当移动光标，不重置过滤词。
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
        if (expanded && hi >= 0 && items[hi]) { e.preventDefault(); pick(items[hi]); } else { e.preventDefault(); }
      } else if (e.key === 'Tab') {
        setExpanded(false);
      }
    });
    // 触摸端：点箭头只展开面板，不抢焦点（避免软键盘盖住列表）
    chev.addEventListener('click', () => { if (expanded) setExpanded(false); else { keyword = ''; openPanel(); } });

    /* Esc：面板开着时只收面板。modal.js 的 Esc 监听在 document 捕获阶段，必须用 window 捕获先拦停。 */
    const onWinKey = (e) => {
      if (e.key !== 'Escape' || !expanded) return;
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      else e.stopPropagation();
      e.preventDefault();
      setExpanded(false);
    };
    /* 点面板外任意处收起（pointerdown 同时覆盖鼠标与触摸） */
    const onDocDown = (e) => { if (expanded && !box.contains(e.target)) setExpanded(false); };
    window.addEventListener('keydown', onWinKey, true);
    document.addEventListener('pointerdown', onDocDown, true);

    const body = el('div', { class: 'mi-form' }, [
      el('div', { class: 'fh-field' }, [
        el('span', { class: 'fh-label', text: '匹配字典指标' }),
        el('div', { class: 'mi-indrow' }, [box, canManageIndicators ? newBtn : null]),
      ]),
      err,
    ]);

    /**
     * 新建成功后：插 state.inds → 重建 indName → 重建选项并自动选中新项 → toastOk。
     * 交互选择「不自动归一」：绑定仍由用户回到一级弹窗点「归一」完成（避免误建即误绑）。
     */
    async function onCreated(row) {
      const id = Number(row && row.id);
      if (id && !state.inds.some((x) => Number(x.id) === id)) {
        state.inds = [...state.inds, { ...row, id }];
        indName = new Map(state.inds.map((i) => [Number(i.id), i.name_std || i.name || '']));
      } else if (!id) {
        state.inds = await indApi.list().catch(() => state.inds);
        indName = new Map(state.inds.map((i) => [Number(i.id), i.name_std || i.name || '']));
      }
      if (id) {
        selectedId = id;
        keyword = '';
        input.value = indLabel(state.inds.find((x) => Number(x.id) === id) || row);
        err.textContent = '';
      }
      paintList();
      toastOk('字典项已创建');
      paint();   // 页面同步新字典项（弹窗挂 body，不受重绘影响）
    }

    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '归一' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    // 移动 390 视口：380 > max-width(100vw-32)=358 → 实际 358，面板 combobox 内宽不超弹窗内宽（验收项）
    const modal = openModal({
      title: '指标归一', body, width: 380, className: 'fh-modal--mirelate',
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

  /* ---------------- 序列聚合 ---------------- */

  function seriesFor(memberId) {
    const map = new Map();
    for (const l of state.labs) {
      if (Number(l.member_id) !== Number(memberId)) continue;
      if (Number(l.confirmed || 0) !== 1) continue;
      // 口径：confirmed=1 且 record_verified=1（同桌面 P09；见 labVerifiedOk 注释）
      if (!labVerifiedOk(l)) continue;
      if (l.indicator_id === null || l.indicator_id === undefined) continue;
      const k = Number(l.indicator_id);
      if (!map.has(k)) map.set(k, { id: k, name: indName.get(k) || l.indicator_raw || '指标', pts: [] });
      map.get(k).pts.push(l);
    }
    const list = [...map.values()].map((g) => {
      g.pts.sort((a, b) => String(a.report_date || '').localeCompare(String(b.report_date || ''))
        || Number(a.id || 0) - Number(b.id || 0));
      const last = g.pts[g.pts.length - 1];
      const prev = g.pts.length > 1 ? g.pts[g.pts.length - 2] : null;
      return {
        id: g.id,
        name: g.name,
        latest: last,
        prev,
        count: g.pts.length,
        abnormal: !!(last && last.flag && last.flag !== 'normal'),
      };
    });
    list.sort((a, b) => (Number(b.abnormal) - Number(a.abnormal)) || (a.id - b.id));
    return list;
  }

  /* ---------------- 绘制 ---------------- */

  function paint() {
    root.textContent = '';

    /* 页头（返回 + 标题） */
    const back = el('a', { class: 'mi-back', href: '#/overview', 'aria-label': '返回首页' }, [
      mIcon('chevron-left', 'mi-back__ico'),
    ]);
    root.appendChild(el('div', { class: 'mi-head' }, [
      back,
      el('span', { class: 'mi-head__t', text: '检查指标库' }),
    ]));

    /* 4 成员 chip 57×28 r14 @16 + i*65,88 */
    state.members.slice(0, 4).forEach((m, i) => {
      const on = Number(m.id) === Number(state.memberId);
      const chip = el('button', {
        class: `mi-chip${on ? ' is-active' : ''}`,
        type: 'button',
        style: { left: `${16 + i * 65}px` },
        text: m.name || DASH,
      });
      chip.addEventListener('click', () => {
        if (Number(m.id) === Number(state.memberId)) return;
        state.memberId = Number(m.id);
        paint();
      });
      root.appendChild(chip);
    });

    const member = state.members.find((m) => Number(m.id) === Number(state.memberId)) || null;
    const series = member ? seriesFor(member.id) : [];
    const shown = series.slice(0, 4);
    const abnCount = series.filter((s) => s.abnormal).length;

    /* 指标卡 [14,124,362,209] */
    const card = el('div', { class: 'mi-card', 'data-name': '指标卡' }, [
      el('div', { class: 'mi-card__title', text: `${member ? (member.name || DASH) : DASH} · ${series.length} 项指标` }),
      el('div', { class: 'mi-card__abn', text: `异常 ${abnCount} ›` }),
    ]);

    shown.forEach((s, i) => {
      const latestTxt = valueText(s.latest);
      const subTxt = s.prev
        ? `${valueText(s.prev)}→${latestTxt} · ${s.count} 次`
        : `${latestTxt} · ${s.count} 次`;
      const row = el('a', {
        class: 'mi-row',
        href: `#/indicators/${s.id}/trend?member_id=${member.id}`,
        style: { top: `${41 + i * 44}px` },
      }, [
        el('span', { class: 'mi-row__n', text: s.name }),
        el('span', { class: 'mi-row__s', text: subTxt }),
        el('span', {
          class: `mi-row__v${s.abnormal ? ' is-danger' : ''}`,
          text: `${latestTxt}${flagMark(s.latest && s.latest.flag)}`,
        }),
      ]);
      card.appendChild(row);
    });

    if (!shown.length) card.appendChild(el('div', { class: 'mi-none', text: '该成员暂无已确认的指标记录' }));
    root.appendChild(card);

    /* 待归一卡 [14,343,362,487] */
    const unmCard = el('div', { class: 'mi-unm', 'data-name': '待归一卡' }, [
      el('div', { class: 'mi-unm__title', text: `待归一（${state.unmatched.length}）` }),
    ]);
    const names = state.unmatched.map((u) => u.indicator_raw || '').filter(Boolean);
    if (names.length) {
      unmCard.appendChild(el('div', {
        class: 'mi-unm__desc',
        text: `${names.slice(0, 4).join(' · ')} —— 字典未命中，保留原始写法`,
      }));
    } else {
      unmCard.appendChild(el('div', { class: 'mi-unm__desc', text: '字典全部命中，暂无待归一指标' }));
    }

    const goBtn = el('button', { class: 'mi-unm__btn', type: 'button', text: '去字典补充' });
    goBtn.addEventListener('click', () => goto('#/settings'));
    // 写入口门控：「去字典补充」通向字典维护（manage_ai_indicators）→ 非授权角色不渲染
    if (canManageIndicators) unmCard.appendChild(goBtn);

    state.unmatched.slice(0, 3).forEach((u, i) => {
      const v = valueText(u);
      const unit = u.unit ? ` ${u.unit}` : '';
      // 写入口门控：待归一「归一」= PUT /api/lab-results/:id（该 lab 可写才渲染按钮与弹窗入口）
      const act = canWriteLab(u) ? el('button', { class: 'mi-urow__act', type: 'button', text: '归一' }) : null;
      if (act) act.addEventListener('click', () => openRelateModal(u, async () => { await loadAll(); paint(); }));
      unmCard.appendChild(el('div', { class: 'mi-urow', style: { top: `${124 + i * 44}px` } }, [
        el('span', { class: 'mi-urow__n', text: u.indicator_raw || DASH }),
        el('span', { class: 'mi-urow__s', text: `${u.member_name || DASH} · ${date(u.report_date) || DASH}` }),
        el('span', { class: 'mi-urow__v', text: `${v}${unit}` }),
        act,
      ]));
    });
    root.appendChild(unmCard);
  }

  await loadAll();
  paint();
  return root;
}

export default { render };
