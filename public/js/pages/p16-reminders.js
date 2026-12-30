/**
 * P16 复诊提醒（#/reminders）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §8）：
 *   - 三段卡：红 [264,85,1152,230] bg danger-bg、橙 [264,329,1152,169] bg warn-bg、
 *     保单 [264,512,1152,364] bg policy-bg，均 r10（**全 BIG**）。
 *   - 行 1120×53 r8 白底（**BIG**）：红卡 y126/187/248（3 行）、橙卡 y370/431（2 行）、保单卡 y553/614（2 行）。
 *   - 行内：标题 12px/500 @x+12,y+12 / meta 10px faint @x+12,y+30 /
 *     右侧日期 11px 右对齐（红：danger「应于 YYYY-MM-DD · 逾期 N 天」；橙：warn-text「YYYY-MM-DD · 还有 N 天」；
 *     保单：policy「YYYY-MM-DD · 还有 N 天」）/ 「问 AI」44×28 r6（红 bg brand 白字；橙 bg #FFF3D6 + warn-deep）@x+1064,y+12.5 /
 *     「查看保单」64×28 r6 bg policy-bg + policy 文字 @x+1044,y+12.5。
 *   - 数据：GET /api/reminders → 按 kind/level 分段（demo：red 3 / record-orange 2 / policy 2）。
 *   - 无 action 热区（侧栏 10 个 nav 由外壳提供）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { reminders as remindersApi } from '../api.js';
import { date } from '../format.js';

const DASH = '—';
const ROW_STEP = 61;

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p16-reminders'));

  const root = el('div', { class: 'p16' });
  const state = { data: null, items: [] };

  function goto(hash) {
    if (typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  async function loadAll() {
    try {
      const r = await remindersApi();
      state.data = r || null;
      state.items = (r && Array.isArray(r.items)) ? r.items : [];
    } catch (e) {
      console.warn('[p16] reminders 加载失败：', e && e.message);
      state.data = null;
      state.items = [];
    }
  }

  const red = () => state.items.filter((i) => i.kind === 'record' && i.level === 'red');
  const orange = () => state.items.filter((i) => i.kind === 'record' && i.level === 'orange');
  const policy = () => state.items.filter((i) => i.kind === 'policy');

  /* ---------------- 行 ---------------- */

  function rowEl(item, idx, tone) {
    const isPolicy = tone === 'policy';
    const titleText = isPolicy
      ? `${item.title || '保单'} · ${item.member_name || DASH}`
      : `${item.member_name || DASH} · ${item.title || '复诊'}`;
    const metaText = isPolicy
      ? [item.policy_type, item.insurer].filter(Boolean).join(' · ') || '保单即将到期'
      : (item.hospital || item.reason || '');

    let dateText;
    if (tone === 'red') {
      const over = Math.abs(Number(item.days_left) || 0);
      dateText = `应于 ${date(item.date) || DASH} · 逾期 ${over} 天`;
    } else {
      dateText = `${date(item.date) || DASH} · 还有 ${Number(item.days_left) || 0} 天`;
    }

    const row = el('div', {
      class: 'p16-row',
      style: { top: `${40 + idx * ROW_STEP}px` },
    }, [
      el('div', { class: 'p16-row__t', text: titleText, title: titleText }),
      el('div', { class: 'p16-row__s', text: metaText, title: metaText }),
      el('div', { class: `p16-row__d p16-row__d--${tone}`, text: dateText }),
    ]);

    if (isPolicy) {
      const btn = el('button', { class: 'p16-btn p16-btn--policy', type: 'button', text: '查看保单' });
      btn.addEventListener('click', () => goto(`#/policies?policy_id=${item.id || ''}&member_id=${item.member_id || ''}`));
      row.appendChild(btn);
    } else {
      const btn = el('button', {
        class: `p16-btn p16-btn--ai p16-btn--${tone}`, type: 'button', text: '问 AI',
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        goto(`#/consult?record_id=${item.id || ''}&member_id=${item.member_id || ''}`);
      });
      row.appendChild(btn);
      row.addEventListener('click', () => goto(`#/records/${item.id}`));
      row.style.cursor = 'pointer';
    }
    return row;
  }

  function section(tone, cardTop, cardH, headerText, headerCls, list, emptyText) {
    const card = el('div', { class: `p16-sec p16-sec--${tone}`, style: { top: `${cardTop}px`, height: `${cardH}px` } }, [
      el('div', { class: `p16-sec__h ${headerCls}`, text: headerText }),
    ]);
    list.forEach((it, i) => card.appendChild(rowEl(it, i, tone)));
    if (!list.length) card.appendChild(el('div', { class: 'p16-none', text: emptyText }));
    return card;
  }

  function paint() {
    root.textContent = '';

    const r = red();
    const o = orange();
    const p = policy();

    root.appendChild(section('red', 0, 230, `已逾期（${r.length}）`, 'p16-sec__h--red', r, '暂无逾期复诊'));
    root.appendChild(section('orange', 244, 169, `30 天内（${o.length}）`, 'p16-sec__h--orange', o, '暂无 30 天内的复诊'));
    root.appendChild(section('policy', 427, 364, `保单到期（${p.length}）`, 'p16-sec__h--policy', p, '暂无 30 天内到期的保单'));

    if (typeof ctx.setTitle === 'function') ctx.setTitle('复诊提醒');
  }

  await loadAll();
  paint();
  return root;
}

export default { render };
