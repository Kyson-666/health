/**
 * P18e-2 移动端提醒中心（#/reminders，无 tabbar）。
 *
 * 几何（CSS 内 top = 基线 y − 44）：
 *   红卡 [14,88,362,164] r12 danger-bg + 3 行 334×33 r8 白底（行步进 41）；
 *   橙卡 [14,262,362,205] r12 warn-bg + 4 行 334×33 r8 白底；
 *   白卡 [14,477,362,129] r12 白底（已完成）。
 * 数据：GET /api/reminders（红=record+red / 橙=level orange（含保单）/ 其余）
 *      + GET /api/records?limit=1000（已完成：verified=1 且 visit_date 在近 N 天窗口内）。
 * 行点击：复诊 → #/records/<id>；保单 → #/policies；「问 AI」→ #/consult。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { reminders as remindersApi, records as recordsApi } from '../../api.js';
import { date } from '../../format.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';

const DASH = '—';

function dayMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function mmdd(s) {
  const d = date(s);
  return d ? d.slice(5) : DASH;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-reminders.css');

  const root = el('div', { class: 'm-reminders' });

  function goto(hash) {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  let rem = null;
  let records = [];
  try {
    const [r, recs] = await Promise.all([
      remindersApi(),
      recordsApi.list({ limit: 1000 }).catch((e) => { console.warn('[m-reminders] records 加载失败：', e && e.message); return []; }),
    ]);
    rem = r || null;
    records = Array.isArray(recs) ? recs : [];
  } catch (e) {
    console.warn('[m-reminders] 提醒数据加载失败：', e && e.message);
    root.appendChild(el('div', { class: 'fh-todo mr-error' }, [
      el('div', { class: 'fh-todo__title', text: '提醒加载失败' }),
      el('div', { class: 'fh-todo__desc', text: (e && e.message) || '未知错误' }),
    ]));
    return root;
  }

  const items = (rem && Array.isArray(rem.items)) ? rem.items : [];
  const today = date(rem && rem.today) || date(new Date().toISOString());
  const todayMs = dayMs(today) ?? Date.now();

  /* ---------------- 分段 ---------------- */
  const red = items.filter((i) => i.kind === 'record' && i.level === 'red');
  const orange = items.filter((i) => i.level === 'orange')
    .slice()
    .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));

  function doneWithin(days) {
    return records
      .filter((r) => {
        if (Number(r.verified || 0) !== 1) return false;
        const ms = dayMs(r.visit_date);
        if (ms === null || ms > todayMs) return false;
        return (todayMs - ms) / 86400000 <= days;
      })
      .sort((a, b) => String(b.visit_date || '').localeCompare(String(a.visit_date || '')));
  }
  let doneWindow = 30;
  let done = doneWithin(30);
  if (done.length < 4) {
    const wider = doneWithin(90);
    if (wider.length > done.length) { doneWindow = 90; done = wider; }
  }
  done = done.slice(0, 4);

  /* ---------------- 行 ---------------- */

  function rowEl(item, tone) {
    const isPolicy = item.kind === 'policy';
    const title = isPolicy
      ? `${item.title || '保单'} 到期`
      : `${item.member_name || DASH} · ${item.title || '复诊'}`;
    const row = el('div', { class: `mr-row mr-row--${tone}`, 'data-name': '提醒行', title });

    row.appendChild(el('span', { class: 'mr-row__t', text: title }));

    if (tone === 'red') {
      const over = Math.abs(Number(item.days_left) || 0);
      row.appendChild(el('span', { class: 'mr-row__d is-danger', text: `逾期 ${over} 天` }));
      const ai = el('button', { class: 'mr-row__ai', type: 'button', text: '问 AI' });
      ai.addEventListener('click', (e) => {
        e.stopPropagation();
        goto(`#/consult?record_id=${item.id || ''}&member_id=${item.member_id || ''}`);
      });
      row.appendChild(ai);
    } else {
      row.appendChild(el('span', { class: 'mr-row__d is-warn', text: mmdd(item.date) }));
    }

    row.addEventListener('click', () => {
      if (isPolicy) goto(`#/policies?policy_id=${item.id || ''}&member_id=${item.member_id || ''}`);
      else if (item.id != null) goto(`#/records/${item.id}`);
    });
    return row;
  }

  /* ---------------- 绘制 ---------------- */

  root.appendChild(el('div', { class: 'mr-head' }, [
    el('span', { class: 'mr-head__t', text: '提醒中心' }),
  ]));

  /* 红卡 [14,88,362,164] */
  const redCard = el('div', { class: 'mr-card mr-card--red', 'data-name': '逾期卡' }, [
    el('div', { class: 'mr-card__h mr-card__h--red' }, [
      mIcon('bell', 'mr-card__ico'),
      el('span', { text: `复诊逾期（${red.length}）` }),
    ]),
  ]);
  red.forEach((it) => redCard.appendChild(rowEl(it, 'red')));
  if (!red.length) redCard.appendChild(el('div', { class: 'mr-none', text: '暂无逾期复诊' }));
  root.appendChild(redCard);

  /* 橙卡 [14,262,362,205] */
  const orangeCard = el('div', { class: 'mr-card mr-card--orange', 'data-name': '临近卡' }, [
    el('div', { class: 'mr-card__h mr-card__h--orange' }, [
      mIcon('calendar', 'mr-card__ico'),
      el('span', { text: `30 天内（${orange.length}）` }),
    ]),
  ]);
  orange.forEach((it) => orangeCard.appendChild(rowEl(it, 'orange')));
  if (!orange.length) orangeCard.appendChild(el('div', { class: 'mr-none', text: '暂无 30 天内的事项' }));
  root.appendChild(orangeCard);

  /* 白卡 [14,477,362,129] */
  const doneCard = el('div', { class: 'mr-card mr-card--done', 'data-name': '已完成卡' }, [
    el('div', { class: 'mr-card__h mr-card__h--done' }, [
      mIcon('check', 'mr-card__ico'),
      el('span', { text: `已完成（近 ${doneWindow} 天）` }),
    ]),
  ]);
  done.forEach((r) => {
    const line = `${mmdd(r.visit_date)} ${r.member_name || DASH} · ${r.title || '病历'} ✓`;
    doneCard.appendChild(el('div', { class: 'mr-done', text: line, title: line }));
  });
  if (!done.length) doneCard.appendChild(el('div', { class: 'mr-none', text: '近 30 天暂无已完成复诊' }));
  root.appendChild(doneCard);

  return root;
}

export default { render };
