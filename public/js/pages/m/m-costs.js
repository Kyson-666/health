/**
 * P18f-2 移动端费用记录（#/costs，无 tabbar）。
 *
 * 几何（CSS 内 top = 基线 y − 44）：
 *   右上按钮 [304,51,70,30] r15 brand；汇总卡 [14,88,362,57] r12 白底；
 *   图表卡 [14,155,362,150] r12 白底 + 柱段（createBarChart：maxHeight 60 / 柱宽 24.28 / 步进 54.655 /
 *   左起 26.15（卡内）→ 绝对 x 40.15 + 54.655*i / 柱底距盒底 36.64）；列表卡 [14,315,362,515] r12 白底。
 * 数据：GET /api/costs?limit=1000 + GET /api/costs/summary?year=；
 *       柱图 = summary.months 最近 6 个月的 amount_total（不拟合、不写死）。
 *       「+ 记一笔」→ 弹窗 → POST /api/costs → 刷新；不产生 console.error。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { costs as costsApi, members as membersApi } from '../../api.js';
import { createBarChart } from '../../components/chart-bar.js';
import { openModal, confirmModal } from '../../components/modal.js';
import { toastOk, toastWarn, toastError } from '../../components/toast.js';
import { money, date, monthLabel } from '../../format.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteAnyMember, canWriteMember } from '../../store.js';

const DASH = '—';
const COST_CATEGORIES = ['门诊', '住院', '检查', '药品', '疫苗', '体检', '器械', '其他'];

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function moneyAuto(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DASH;
  return money(n, { decimals: Number.isInteger(n) ? 0 : 1 });
}

/** 移动柱图参数（主对话已精算：对 6 个月 amount_total 基线偏差 ≤1.58px） */
const CHART = {
  width: 362,
  height: 150,
  barWidth: 24.28,
  step: 54.655,
  left: 26.15,
  bottom: 36.64,
  maxHeight: 60,
  labelTop: 126.8,
  labelHeight: 9,
};

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-costs.css');

  const root = el('div', { class: 'm-costs' });
  const state = { year: new Date().getFullYear(), costs: [], members: [], summary: null };

  function goto(hash) {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  async function loadAll() {
    const [list, members] = await Promise.all([
      costsApi.list({ limit: 1000 }).catch((e) => { console.warn('[m-costs] costs 加载失败：', e && e.message); return []; }),
      membersApi.list().catch(() => []),
    ]);
    state.costs = Array.isArray(list) ? list : [];
    state.members = Array.isArray(members) ? members : [];
    const years = state.costs.map((c) => Number(String(c.pay_date || '').slice(0, 4))).filter((y) => y > 0);
    if (years.length) state.year = Math.max(...years);
    try {
      state.summary = await costsApi.summary({ year: state.year });
    } catch (e) {
      console.warn('[m-costs] costs/summary 加载失败：', e && e.message);
      state.summary = null;
    }
    if (!state.summary) state.summary = { year: state.year, total: {}, months: [] };
    if (!state.summary.total) state.summary.total = {};
    if (!Array.isArray(state.summary.months)) state.summary.months = [];
  }

  /* ---------------- 新增 / 编辑费用弹窗 ---------------- */

  function openCostModal(cost, onDone) {
    const isEdit = !!cost;
    // 写入口门控：POST/PUT /api/costs = acl.requireWrite(member_id) → 成员下拉只列可写成员
    const writable = state.members.filter((m) => canWriteMember(m.id));
    const memberSel = el('select', { class: 'fh-select', name: 'member_id' },
      writable.map((m) => el('option', { value: String(m.id), text: m.name || '未命名' })));
    memberSel.value = cost ? String(cost.member_id) : (writable.length ? String(writable[0].id) : '');
    const dateIn = el('input', { class: 'fh-input', name: 'pay_date', type: 'date' });
    const itemIn = el('input', { class: 'fh-input', name: 'item', type: 'text', placeholder: '项目（如：心内科门诊）' });
    const catSel = el('select', { class: 'fh-select', name: 'category' },
      COST_CATEGORIES.map((c) => el('option', { value: c, text: c })));
    const totalIn = el('input', { class: 'fh-input', name: 'amount_total', type: 'number', min: '0', step: '0.01', placeholder: '0.00' });
    const insIn = el('input', { class: 'fh-input', name: 'amount_insurance', type: 'number', min: '0', step: '0.01', placeholder: '0.00' });
    const selfIn = el('input', { class: 'fh-input', name: 'amount_self', type: 'number', min: '0', step: '0.01', placeholder: '0.00' });
    const err = el('div', { class: 'fh-error', text: '' });

    const syncSelf = () => {
      const t = Number(totalIn.value || 0);
      const i = Number(insIn.value || 0);
      selfIn.value = String(Math.round((t - i) * 100) / 100);
    };
    totalIn.addEventListener('input', syncSelf);
    insIn.addEventListener('input', syncSelf);

    if (isEdit) {
      dateIn.value = cost.pay_date || '';
      itemIn.value = cost.item || '';
      catSel.value = cost.category || COST_CATEGORIES[0];
      totalIn.value = Number(cost.amount_total) || '';
      insIn.value = Number(cost.amount_insurance) || '';
      selfIn.value = Number(cost.amount_self) || '';
    } else {
      dateIn.value = todayStr();
    }

    const body = el('div', { class: 'mcf-form' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '成员' }), memberSel]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '日期' }), dateIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '项目' }), itemIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '分类' }), catSel]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '总额' }), totalIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '医保支付' }), insIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '自付（自动）' }), selfIn]),
      err,
    ]);

    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const delBtn = el('button', { class: 'fh-btn fh-btn--ghost mcf-del', type: 'button', text: '删除此记录', hidden: !isEdit });
    const modal = openModal({ title: isEdit ? '编辑费用' : '记一笔费用', body, width: 340, foot: el('div', { style: { display: 'contents' } }, [cancel, delBtn, ok]) });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      const item = String(itemIn.value || '').trim();
      if (!item) { err.textContent = '请填写项目'; itemIn.focus(); return; }
      const total = Number(totalIn.value || 0);
      const ins = Number(insIn.value || 0);
      const self = Number(selfIn.value || 0);
      if (!Number.isFinite(total) || total <= 0) { err.textContent = '总额需大于 0'; totalIn.focus(); return; }
      if (Math.abs(total - ins - self) > 0.011) { err.textContent = '总额需等于医保 + 自付'; return; }
      // 写入口双保险：所选成员不可写（只读）时不发保存请求
      if (!canWriteMember(Number(memberSel.value))) { err.textContent = '当前账号对该成员只读，无法保存费用'; return; }
      const payload = {
        member_id: Number(memberSel.value),
        pay_date: dateIn.value || '',
        item,
        category: catSel.value,
        amount_total: total,
        amount_insurance: ins,
        amount_self: self,
      };
      busy = true;
      ok.disabled = true;
      delBtn.disabled = true;
      err.textContent = '';
      try {
        if (isEdit) await costsApi.update(cost.id, payload);
        else await costsApi.create(payload);
        modal.close('ok');
        toastOk(isEdit ? '费用已保存' : '费用已记入');
        if (typeof onDone === 'function') await onDone();
      } catch (e) {
        err.textContent = (e && e.message) || '保存失败';
        ok.disabled = false;
        delBtn.disabled = false;
        busy = false;
      }
    };
    ok.addEventListener('click', submit);

    delBtn.addEventListener('click', async () => {
      if (busy) return;
      const yes = await confirmModal({
        title: '删除费用记录',
        message: `「${cost.item || '未命名费用'}」删除后不可恢复。`,
        okText: '删除',
        danger: true,
      });
      if (!yes) return;
      busy = true;
      delBtn.disabled = true;
      try {
        await costsApi.remove(cost.id);
        modal.close('ok');
        toastOk('记录已删除');
        if (typeof onDone === 'function') await onDone();
      } catch (e) {
        toastError((e && e.message) || '删除失败');
        delBtn.disabled = false;
        busy = false;
      }
    });
  }

  async function refresh() {
    await loadAll();
    paint();
  }

  /* ---------------- 绘制 ---------------- */

  function paint() {
    root.textContent = '';

    /* 页头 + 右上按钮 [304,51,70,30] */
    // 写入口门控：POST /api/costs = acl.requireWrite(member_id) → 无可写成员（只读账号）不渲染「+ 记一笔」
    const canAdd = canWriteAnyMember() && state.members.some((m) => canWriteMember(m.id));
    const addBtn = canAdd
      ? el('button', { class: 'mcf-add', type: 'button' }, [
        mIcon('plus', 'mcf-add__ico'),
        el('span', { class: 'mcf-add__t', text: '记一笔' }),
      ])
      : null;
    if (addBtn) addBtn.addEventListener('click', () => openCostModal(null, refresh));
    root.appendChild(el('div', { class: 'mcf-head' }, [
      el('span', { class: 'mcf-head__t', text: '费用记录' }),
      addBtn,
    ]));

    const total = state.summary.total || {};

    /* 汇总卡 [14,88,362,57] */
    const sumCard = el('div', { class: 'mcf-sum', 'data-name': '汇总卡' });
    [
      { v: moneyAuto(total.amount_total || 0), l: '年度合计', cls: 'is-primary' },
      { v: moneyAuto(total.amount_insurance || 0), l: '医保', cls: 'is-brand' },
      { v: moneyAuto(total.amount_self || 0), l: '自付', cls: 'is-warn' },
    ].forEach((s) => {
      sumCard.appendChild(el('div', { class: 'mcf-sum__col' }, [
        el('span', { class: `mcf-sum__v ${s.cls}`, text: s.v }),
        el('span', { class: 'mcf-sum__l', text: s.l }),
      ]));
    });
    root.appendChild(sumCard);

    /* 图表卡 [14,155,362,150] */
    const months = state.summary.months.slice(-6);
    const chartCard = el('div', { class: 'mcf-chart', 'data-name': '图表卡' }, [
      el('div', { class: 'mcf-chart__title', text: `近 ${months.length || 6} 个月（费用合计）` }),
    ]);
    if (months.length) {
      const chart = createBarChart({
        width: CHART.width,
        height: CHART.height,
        barWidth: CHART.barWidth,
        step: CHART.step,
        left: CHART.left,
        bottom: CHART.bottom,
        maxHeight: CHART.maxHeight,
        labelTop: CHART.labelTop,
        labelHeight: CHART.labelHeight,
        showValue: false,
        className: 'mcf-bars',
        bars: months.map((m) => ({
          label: monthLabel(m.month),
          value: Number(m.amount_total) || 0,
          valueText: moneyAuto(m.amount_total || 0),
        })),
      });
      // 柱色 brand-dark（门禁块色）、圆角 2px；月份标签 9px
      chart.querySelectorAll('.fh-chart__bar-el').forEach((b) => {
        b.style.background = 'var(--brand-dark)';
        b.style.borderRadius = '2px';
      });
      chart.querySelectorAll('.fh-chart__label').forEach((b) => {
        b.style.fontSize = 'var(--fs-9)';
        b.style.lineHeight = '9px';
        b.style.height = '9px';
      });
      chart.style.position = 'absolute';
      chart.style.left = '0';
      chart.style.top = '0';
      chartCard.appendChild(chart);
    } else {
      chartCard.appendChild(el('div', { class: 'mcf-none', text: '暂无月度费用数据' }));
    }
    root.appendChild(chartCard);

    /* 列表卡 [14,315,362,515] */
    const lastMonth = months.length ? String(months[months.length - 1].month || '') : '';
    const listCard = el('div', { class: 'mcf-list', 'data-name': '流水卡' }, [
      el('div', {
        class: 'mcf-list__title',
        text: lastMonth ? `流水（${Number(lastMonth.slice(5, 7))} 月）` : '流水',
      }),
    ]);
    const rows = lastMonth
      ? state.costs
        .filter((c) => String(c.pay_date || '').slice(0, 7) === lastMonth)
        .sort((a, b) => String(b.pay_date || '').localeCompare(String(a.pay_date || '')) || Number(b.id || 0) - Number(a.id || 0))
        .slice(0, 11)
      : [];
    rows.forEach((c, i) => {
      const row = el('div', { class: 'mcf-row', style: { top: `${39 + i * 40}px` } }, [
        el('span', { class: 'mcf-row__t', text: c.item || '未命名项目', title: c.item || '' }),
        el('span', { class: 'mcf-row__s', text: `${c.member_name || DASH} · ${date(c.pay_date) ? date(c.pay_date).slice(5) : DASH}` }),
        el('span', { class: 'mcf-row__v', text: moneyAuto(c.amount_total || 0) }),
      ]);
      // 写入口门控：PUT/DELETE /api/costs/:id = acl.requireWrite(member_id) → 不可写成员的行不提供点开编辑
      if (canWriteMember(c.member_id)) row.addEventListener('click', () => openCostModal(c, refresh));
      listCard.appendChild(row);
    });
    if (!rows.length) listCard.appendChild(el('div', { class: 'mcf-none', text: '本月暂无费用记录' }));
    root.appendChild(listCard);
  }

  await loadAll();
  paint();
  return root;
}

export default { render };
