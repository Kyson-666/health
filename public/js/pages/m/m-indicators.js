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
 * 待归一「归一」弹窗（D4）：下拉 + 「+ 新建」（仅 owner/admin）→ 340 宽二级弹窗 POST /api/indicators；
 * 成功插 state.inds 并自动选中新项，绑定仍由用户点「归一」；失败错误写进弹窗内 .fh-error，不关弹窗。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import {
  indicators as indApi, lab as labApi, members as membersApi,
} from '../../api.js';
import { date, numTrim } from '../../format.js';
import { openModal } from '../../components/modal.js';
import { toastOk, toastError } from '../../components/toast.js';

const DASH = '—';

/**
 * 指标聚合口径（与桌面 p09-indicators.js / 后端 GET /api/indicators/:id/trend 一致）：
 * confirmed=1 且 record_verified=1（record_verified 来自 records.verified，0=待核对 / 1=已核对）。
 * 待核对病历的指标不进指标卡序列，但「待归一」列表（unmatched）不过滤 verified，两端一致。
 * 容错：后端字段暂缺（undefined / null，联调期未升级）时按已核对处理并 console.warn 一次，避免整页空白。
 */
let miWarnedMissingVerified = false;
function labVerifiedOk(l) {
  if (l.record_verified === undefined || l.record_verified === null) {
    if (!miWarnedMissingVerified) {
      miWarnedMissingVerified = true;
      console.warn('[m-indicators] lab_results 行缺少 record_verified 字段（后端未升级？），本页暂不按病历核对状态过滤');
    }
    return true;
  }
  return Number(l.record_verified) === 1;
}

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
  const role = (ctx && (ctx.role || (ctx.user && ctx.user.role))) || '';
  const canManageIndicators = role === 'owner' || role === 'admin';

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
    const buildOptions = () => {
      sel.textContent = '';
      for (const i of state.inds) {
        sel.appendChild(el('option', {
          value: String(i.id),
          text: `${i.name_std || i.name || '未命名'}${i.grp ? `（${i.grp}）` : ''}`,
        }));
      }
    };
    const sel = el('select', { class: 'fh-select', name: 'indicator_id' });
    buildOptions();
    const err = el('div', { class: 'fh-error', text: '' });
    const newBtn = el('button', { class: 'fh-btn fh-btn--ghost mi-newind', type: 'button', text: '+ 新建' });
    // 仅 owner / admin 可见（后端 manage_ai_indicators）；其它角色隐藏入口，点了必 403
    if (canManageIndicators) newBtn.addEventListener('click', () => openNewIndicatorModal(onCreated));
    const body = el('div', { class: 'mi-form' }, [
      el('label', { class: 'fh-field' }, [
        el('span', { class: 'fh-label', text: '匹配字典指标' }),
        el('div', { class: 'mi-indrow' }, [sel, canManageIndicators ? newBtn : null]),
      ]),
      err,
    ]);

    /**
     * 新建成功后：插 state.inds → 重建 indName → 重建下拉并自动选中新项 → toastOk。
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
      buildOptions();
      if (id) sel.value = String(id);
      toastOk('字典项已创建');
      paint();   // 页面同步新字典项（弹窗挂 body，不受重绘影响）
    }

    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '归一' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: '指标归一', body, width: 380,
      foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      if (!sel.value) { err.textContent = '请选择字典指标'; return; }
      busy = true;
      ok.disabled = true;
      err.textContent = '';
      try {
        await labApi.update(lab.id, { indicator_id: Number(sel.value) });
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
    const back = el('a', { class: 'mi-back', href: '#/overview', text: '‹', 'aria-label': '返回首页' });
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
    unmCard.appendChild(goBtn);

    state.unmatched.slice(0, 3).forEach((u, i) => {
      const v = valueText(u);
      const unit = u.unit ? ` ${u.unit}` : '';
      const act = el('button', { class: 'mi-urow__act', type: 'button', text: '归一' });
      act.addEventListener('click', () => openRelateModal(u, async () => { await loadAll(); paint(); }));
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
