/**
 * P18h-2 移动端检查指标库（#/indicators，无 tabbar）。
 *
 * 几何（CSS 内 top = 基线 y − 44）：
 *   4 成员 chip 57×28 r14 @16/81/146/211,88；指标卡 [14,124,362,209] r12 白底（BIG）；
 *   待归一卡 [14,343,362,487] r12 danger-bg（BIG）+ 按钮 84×32 r8 白底 @28,416。
 * 数据：GET /api/indicators + GET /api/lab-results?limit=1000（按 indicator_id 聚合 confirmed=1 的序列）
 *      + GET /api/lab-results/unmatched（待归一 3）+ GET /api/members（成员 chip）。
 * 行点击 → #/indicators/<id>/trend?member_id=<id>。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import {
  indicators as indApi, lab as labApi, members as membersApi,
} from '../../api.js';
import { date, numTrim } from '../../format.js';

const DASH = '—';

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

  function goto(hash) {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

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

  const indName = new Map(state.inds.map((i) => [Number(i.id), i.name_std || i.name || '']));

  /* ---------------- 序列聚合 ---------------- */

  function seriesFor(memberId) {
    const map = new Map();
    for (const l of state.labs) {
      if (Number(l.member_id) !== Number(memberId)) continue;
      if (Number(l.confirmed || 0) !== 1) continue;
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
      unmCard.appendChild(el('div', { class: 'mi-urow', style: { top: `${124 + i * 44}px` } }, [
        el('span', { class: 'mi-urow__n', text: u.indicator_raw || DASH }),
        el('span', { class: 'mi-urow__s', text: `${u.member_name || DASH} · ${date(u.report_date) || DASH}` }),
        el('span', { class: 'mi-urow__v', text: `${v}${unit}` }),
      ]));
    });
    root.appendChild(unmCard);
  }

  paint();
  return root;
}

export default { render };
