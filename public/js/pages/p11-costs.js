/**
 * P11 费用记录（#/costs）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §3 + §11 P11 cover 例外裁定）：
 *   - 4 KPI 卡 276×91 r8 @x264/556/848/1140（全 BIG）：年度合计 / 医保支付 / 商业保险 / 自付合计。
 *     数据取 GET /api/costs/summary?year=[&member_id=] 的 total；商业保险无字段 → 恒 ¥ 0，sub「本年度无商保赔付记录」。
 *   - 筛选 chip 5 个 h28 r14 @x264/342/409/476/543（全部成员 + 成员）+「+ 记一笔」94×30 r6 brand @946,192。
 *   - 表卡 776×642（BIG）+ thead 776×38 bg-head（BIG）@264,234；行 h44 步进 44 @y272；
 *     列 x（表卡外右移的「操作」列按基线与决议 §3 落位 x1080，被右栏卡覆盖，与基线一致）。
 *     一次拉 limit=1000 前端分页（pageSize=12），分页条在表卡底部（基线无分页，属数据量需求）。
 *   - 右上月度堆叠卡 360×340 @1056,192（BIG）：createStackBarChart（DOM div，会被采集），
 *     容器 [1072,233,328,280]，取 summary.months 最近 6 个月；参数 left 12.3（= 卡内 28.3）/ step 51.25 /
 *     barWidth 28.69 / bottom 56 / maxHeight 146 / labelTop 230.7；段色 医保 --brand-dark / 自付 #F2C94C。
 *   - 右下占比卡 360×330 @1056,546（BIG）：按真实 cost category 聚合降序渲染（4 类 → 4 行），
 *     首行 track 260 宽、其余 182；填充宽 round(v/max*180)（统一公式，不拟合基线）；tip 可点导出 CSV。
 *   - P11 cover 例外：月度柱段 7 块 + 占比填充 2 块由数据映射，基线自相矛盾（数学上不可达）→ cover 允许 FAIL；
 *     BIG 8 块 / 样式 / 无溢出 / 热区 10/10 必须全过。不得造假数据或写死柱高/填充宽。
 *   - 无 action 热区（侧栏 10 个 nav 由外壳提供）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  costs as costsApi, members as membersApi, downloadBlob,
} from '../api.js';
import { createStackBarChart } from '../components/chart-bar-stack.js';
import { createPagination } from '../components/pagination.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toastOk, toastError } from '../components/toast.js';
import { money, date, monthLabel, numTrim } from '../format.js';
import store from '../store.js';

const PAGE_SIZE = 12;
const DASH = '—';
const COST_CATEGORIES = ['门诊', '住院', '检查', '药品', '疫苗', '体检', '器械', '其他'];
const BAR_COLORS = ['var(--brand-dark)', '#F2C94C'];
const FILL_COLORS = ['var(--brand)', 'var(--brand-dark)', 'var(--brand-soft)', '#F2C94C', 'var(--policy)', 'var(--warn-text)'];

const TH = [
  { t: '日期', x: 16 },
  { t: '项目', x: 114 },
  { t: '成员', x: 366 },
  { t: '类别', x: 448 },
  { t: '总额', x: 540 },
  { t: '医保', x: 632 },
  { t: '自付', x: 724 },
  { t: '关联报告', x: 816 },
];

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p11-costs'));

  const root = el('div', { class: 'p11' });

  /**
   * 费用写入口门控（权限 P0 第二步）：消费后端 perms，不复制 ACL 规则。
   *   - 「+ 记一笔费用」= 新建：仅能对至少一个成员可写时显示（store.canWriteAnyMember）；
   *   - 行内编辑 / 删除：该费用是否可写 = canWriteRecord({id: 关联病历, member_id})，
   *     与后端 costs PATCH/DELETE 的 requireWrite({member_id, record_id}) 同口径（记录级授权优先）；
   *   - 「导出 CSV / 按成员分摊报表」= 纯前端读操作（数据来自 GET /api/costs），保留。
   */
  const canWriteCost = (c) => store.canWriteRecord({
    id: (c && c.record_id !== null && c.record_id !== undefined && c.record_id !== '') ? c.record_id : null,
    member_id: c && c.member_id,
  });

  const state = {
    year: new Date().getFullYear(),
    memberId: '',
    members: [],
    costs: [],
    summary: null,
    page: 1,
  };

  /* ---------------- 数据 ---------------- */

  async function loadBase() {
    const [list, members] = await Promise.all([
      costsApi.list({ limit: 1000 }).catch((e) => { console.warn('[p11] costs 加载失败：', e && e.message); return []; }),
      membersApi.list().catch((e) => { console.warn('[p11] members 加载失败：', e && e.message); return []; }),
    ]);
    state.costs = Array.isArray(list) ? list : [];
    state.members = Array.isArray(members) ? members : [];
    const years = state.costs.map((c) => Number(String(c.pay_date || '').slice(0, 4))).filter((y) => y > 0);
    if (years.length) state.year = Math.max(...years);
  }

  async function loadSummary() {
    const q = { year: state.year };
    if (state.memberId) q.member_id = state.memberId;
    try {
      state.summary = await costsApi.summary(q);
    } catch (e) {
      console.warn('[p11] costs/summary 加载失败：', e && e.message);
      state.summary = { total: { amount_total: 0, amount_insurance: 0, amount_self: 0, count: 0 }, months: [] };
    }
    if (!state.summary) state.summary = { total: { amount_total: 0, amount_insurance: 0, amount_self: 0, count: 0 }, months: [] };
    if (!state.summary.total) state.summary.total = { amount_total: 0, amount_insurance: 0, amount_self: 0, count: 0 };
    if (!Array.isArray(state.summary.months)) state.summary.months = [];
  }

  function filteredCosts() {
    const y = String(state.year);
    return state.costs.filter((c) => {
      if (state.memberId && String(c.member_id) !== String(state.memberId)) return false;
      const d = String(c.pay_date || '');
      return d.slice(0, 4) === y;
    });
  }

  /* ---------------- 骨架 ---------------- */

  const kpiWrap = el('div', { class: 'p11-kpis' });
  root.appendChild(kpiWrap);

  const chipsWrap = el('div', { class: 'p11-chips' });
  root.appendChild(chipsWrap);

  const addBtn = el('button', { class: 'p11-add', type: 'button', text: '+ 记一笔费用' });
  // 无可写成员（viewer / 全只读授权 / perms 未加载）不渲染新建入口
  if (store.canWriteAnyMember()) root.appendChild(addBtn);

  root.appendChild(el('div', { class: 'p11-card' }));
  const thead = el('div', { class: 'p11-thead' });
  root.appendChild(thead);
  const rowsWrap = el('div', { class: 'p11-rows' });
  root.appendChild(rowsWrap);
  const pagerWrap = el('div', { class: 'p11-pager' });
  root.appendChild(pagerWrap);

  const monthCard = el('div', { class: 'p11-month' });
  root.appendChild(monthCard);
  const ratioCard = el('div', { class: 'p11-ratio' });
  root.appendChild(ratioCard);

  addBtn.addEventListener('click', () => openCostModal(null, refreshAll));

  /* ---------------- 新增 / 编辑费用弹窗 ---------------- */

  function openCostModal(cost, onDone) {
    const isEdit = !!cost;
    // 成员下拉只列可写成员（新建：canWriteMember；编辑：保留当前成员 + 可写成员），
    // 避免选到只读成员后保存必 403（POST/PUT /api/costs → requireWrite(member_id)）
    const selectableMembers = isEdit
      ? state.members.filter((m) => Number(m.id) === Number(cost.member_id) || store.canWriteMember(m.id))
      : state.members.filter((m) => store.canWriteMember(m.id));
    const memberSel = el('select', { class: 'fh-select', name: 'member_id' },
      selectableMembers.map((m) => el('option', { value: String(m.id), text: m.name || '未命名' })));
    memberSel.value = cost ? String(cost.member_id) : (state.memberId || (selectableMembers[0] ? String(selectableMembers[0].id) : ''));
    const dateIn = el('input', { class: 'fh-input', name: 'pay_date', type: 'date' });
    const itemIn = el('input', { class: 'fh-input', name: 'item', type: 'text', placeholder: '项目（如：心内科门诊）' });
    const catSel = el('select', { class: 'fh-select', name: 'category' },
      COST_CATEGORIES.map((c) => el('option', { value: c, text: c })));
    const hospIn = el('input', { class: 'fh-input', name: 'hospital', type: 'text', placeholder: '机构（可选）' });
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
      hospIn.value = cost.hospital || '';
      totalIn.value = Number(cost.amount_total) || '';
      insIn.value = Number(cost.amount_insurance) || '';
      selfIn.value = Number(cost.amount_self) || '';
    } else {
      dateIn.value = date(new Date().toISOString());
    }

    const body = el('div', { class: 'p11-form' }, [
      el('div', { class: 'p11-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '成员' }), memberSel]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '日期' }), dateIn]),
      ]),
      el('div', { class: 'p11-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '项目' }), itemIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '分类' }), catSel]),
      ]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '机构（可选）' }), hospIn]),
      el('div', { class: 'p11-form__row p11-form__row--3' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '总额' }), totalIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '医保支付' }), insIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '自付（自动）' }), selfIn]),
      ]),
      err,
    ]);

    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: isEdit ? '编辑费用' : '记一笔费用',
      body,
      width: 520,
      foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
    });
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
      const payload = {
        member_id: Number(memberSel.value),
        pay_date: dateIn.value || '',
        item,
        category: catSel.value,
        hospital: String(hospIn.value || '').trim(),
        amount_total: total,
        amount_insurance: ins,
        amount_self: self,
      };
      busy = true;
      ok.disabled = true;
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
        busy = false;
      }
    };
    ok.addEventListener('click', submit);
  }

  /* ---------------- 绘制：KPI ---------------- */

  function paintKpis() {
    const t = (state.summary && state.summary.total) || { amount_total: 0, amount_insurance: 0, amount_self: 0, count: 0 };
    const total = Number(t.amount_total) || 0;
    const ins = Number(t.amount_insurance) || 0;
    const self = Number(t.amount_self) || 0;
    const list = filteredCosts();
    const memberCount = new Set(list.map((c) => String(c.member_id))).size;
    const pct = (v) => (total > 0 ? `占比 ${((v / total) * 100).toFixed(1)}%` : '占比 —');

    const defs = [
      { label: `${state.year} 年度合计`, value: money(total, { space: true }), sub: `${Number(t.count) || 0} 笔 · ${memberCount} 位成员`, cls: '' },
      { label: '医保支付', value: money(ins, { space: true }), sub: pct(ins), cls: ' is-brand-dark' },
      { label: '商业保险', value: money(0, { space: true }), sub: '本年度无商保赔付记录', cls: ' is-policy' },
      { label: '自付合计', value: money(self, { space: true }), sub: pct(self), cls: ' is-warn' },
    ];
    kpiWrap.textContent = '';
    defs.forEach((d, i) => {
      kpiWrap.appendChild(el('div', { class: 'p11-kpi', style: { left: `${i * 292}px` } }, [
        el('div', { class: 'p11-kpi__label', text: d.label }),
        el('div', { class: `p11-kpi__value${d.cls}`, text: d.value }),
        el('div', { class: 'p11-kpi__sub', text: d.sub }),
      ]));
    });
  }

  /* ---------------- 绘制：筛选 chip + 记一笔 ---------------- */

  function paintChips() {
    chipsWrap.textContent = '';
    const mk = (key, label, width, left) => {
      const on = String(state.memberId || '') === String(key);
      const btn = el('button', {
        class: `p11-chip${on ? ' is-active' : ''}`,
        type: 'button',
        'data-member': key,
        style: { left: `${left}px`, width: `${width}px` },
        text: label,
      });
      btn.addEventListener('click', async () => {
        if (String(state.memberId || '') === String(key)) return;
        state.memberId = key;
        state.page = 1;
        await loadSummary();
        paint();
      });
      return btn;
    };
    chipsWrap.appendChild(mk('', '全部成员', 68, 0));
    state.members.forEach((m, i) => {
      chipsWrap.appendChild(mk(String(m.id), m.name || '未命名', 57, 78 + i * 67));
    });
  }

  /* ---------------- 绘制：表格 ---------------- */

  function paintTable() {
    thead.textContent = '';
    for (const d of TH) {
      thead.appendChild(el('span', { class: 'p11-th', style: { left: `${d.x}px` }, text: d.t }));
    }

    const list = filteredCosts();
    const total = list.length;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > pageCount) state.page = pageCount;
    if (state.page < 1) state.page = 1;
    const slice = list.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);

    rowsWrap.textContent = '';
    slice.forEach((c, i) => {
      const rec = c.record_id
        ? el('a', {
          class: 'p11-c p11-c--link',
          href: `#/records/${c.record_id}`,
          text: `${c.record_title || `病历 #${c.record_id}`} ›`,
          title: c.record_title || '',
        })
        : el('span', { class: 'p11-c p11-c--link is-empty', text: DASH });

      // 行内编辑 / 删除：该费用不可写（viewer / 只读授权 / perms 未加载）时不渲染
      let acts = null;
      if (canWriteCost(c)) {
        const editBtn = el('button', { class: 'p11-act', type: 'button', text: '编辑' });
        editBtn.addEventListener('click', () => openCostModal(c, refreshAll));
        const delBtn = el('button', { class: 'p11-act p11-act--del', type: 'button', text: '删除' });
        delBtn.addEventListener('click', async () => {
          const yes = await confirmModal({
            title: '删除费用记录',
            message: `「${c.item || '未命名费用'}」删除后不可恢复。`,
            okText: '删除',
            danger: true,
          });
          if (!yes) return;
          try {
            await costsApi.remove(c.id);
            toastOk('记录已删除');
            await refreshAll();
          } catch (e) {
            toastError((e && e.message) || '删除失败');
          }
        });
        acts = el('span', { class: 'p11-acts' }, [editBtn, delBtn]);
      }

      const row = el('div', { class: 'p11-row', style: { top: `${i * 44}px` } }, [
        el('span', { class: 'p11-c p11-c--date', text: date(c.pay_date) || DASH }),
        el('span', { class: 'p11-c p11-c--item', text: c.item || '未命名费用', title: c.item || '' }),
        el('span', { class: 'p11-c p11-c--member', text: c.member_name || DASH }),
        el('span', { class: 'p11-c p11-c--cat', text: c.category || DASH }),
        el('span', { class: 'p11-c p11-c--total', text: money(c.amount_total, { space: true }) }),
        el('span', { class: 'p11-c p11-c--ins', text: money(c.amount_insurance, { space: true }) }),
        el('span', { class: 'p11-c p11-c--self', text: money(c.amount_self, { space: true }) }),
        rec,
        acts,
      ]);
      rowsWrap.appendChild(row);
    });
    if (!slice.length) {
      rowsWrap.appendChild(el('div', { class: 'p11-empty', text: '该筛选条件下暂无费用记录' }));
    }

    /* ---- 分页（表卡底部） ---- */
    pagerWrap.textContent = '';
    const start = total ? (state.page - 1) * PAGE_SIZE + 1 : 0;
    const end = total ? Math.min(total, state.page * PAGE_SIZE) : 0;
    pagerWrap.appendChild(el('div', { class: 'p11-info', text: `显示 ${start}-${end} / 共 ${total} 条` }));
    const pg = createPagination({
      page: state.page,
      pageSize: PAGE_SIZE,
      total,
      maxButtons: 5,
      className: 'p11-pg',
      onChange: (p) => {
        state.page = p;
        paintTable();
      },
    });
    const compInfo = pg.el.querySelector('.fh-pager__info');
    if (compInfo) compInfo.remove();
    const prevBtn = pg.el.children[0];
    const nextBtn = pg.el.children[2];
    if (prevBtn && prevBtn.classList && prevBtn.classList.contains('fh-pager__btn')) prevBtn.textContent = '‹';
    if (nextBtn && nextBtn.classList && nextBtn.classList.contains('fh-pager__btn')) nextBtn.textContent = '›';
    pagerWrap.appendChild(pg.el);
  }

  /* ---------------- 绘制：月度堆叠卡 ---------------- */

  function paintMonth() {
    monthCard.textContent = '';
    monthCard.appendChild(el('div', { class: 'p11-month__title', text: '月度支出（医保 vs 自付）' }));

    const all = (state.summary && Array.isArray(state.summary.months)) ? state.summary.months : [];
    const months = all.slice(-6); // 最近 6 个月（基线 7 月–12 月）
    const bars = months.map((m) => ({
      label: monthLabel(m.month),
      segments: [
        { name: '医保', value: Number(m.amount_insurance) || 0, color: BAR_COLORS[0] },
        { name: '自付', value: Number(m.amount_self) || 0, color: BAR_COLORS[1] },
      ],
    }));

    const box = el('div', { class: 'p11-mchart' });
    if (bars.length) {
      box.appendChild(createStackBarChart({
        bars,
        width: 328,
        height: 280,
        barWidth: 28.69,
        step: 51.25,
        left: 12.3,
        bottom: 56,
        maxHeight: 146,
        labelTop: 230.7,
        className: 'p11-stack',
      }));
    } else {
      box.appendChild(el('div', { class: 'p11-empty', text: '该年度暂无费用记录' }));
    }

    // 图例（医保 / 自付）
    const legend = [
      { name: '医保', color: BAR_COLORS[0], left: 63.9 },
      { name: '自付', color: BAR_COLORS[1], left: 125.4 },
    ];
    for (const lg of legend) {
      box.appendChild(el('div', { class: 'p11-legend', style: { left: `${lg.left}px` } }, [
        el('span', { class: 'p11-legend__dot', style: { background: lg.color } }),
        el('span', { class: 'p11-legend__text', text: lg.name }),
      ]));
    }
    monthCard.appendChild(box);
  }

  /* ---------------- 绘制：类别占比卡 ---------------- */

  function categoryRows() {
    const map = new Map();
    for (const c of filteredCosts()) {
      const k = String(c.category || '其他');
      map.set(k, (map.get(k) || 0) + (Number(c.amount_total) || 0));
    }
    return [...map.entries()]
      .map(([name, amount]) => ({ name, amount: Math.round(amount * 100) / 100 }))
      .sort((a, b) => b.amount - a.amount);
  }

  function paintRatio() {
    ratioCard.textContent = '';
    ratioCard.appendChild(el('div', { class: 'p11-ratio__title', text: '年度类别占比' }));

    const rows = categoryRows();
    const max = Math.max(1, ...rows.map((r) => r.amount));
    rows.forEach((r, i) => {
      const trackW = i === 0 ? 260 : 182;
      const fillW = Math.max(0, Math.min(trackW, Math.round((r.amount / max) * 180)));
      const row = el('div', { class: 'p11-rrow', style: { top: `${42 + i * 32}px` } }, [
        el('span', { class: 'p11-rrow__name', text: r.name }),
        el('span', { class: 'p11-rrow__amount', text: money(r.amount) }),
        el('span', { class: 'p11-rrow__track', style: { width: `${trackW}px` } }, [
          el('span', {
            class: 'p11-rrow__fill',
            style: { width: `${fillW}px`, background: FILL_COLORS[i % FILL_COLORS.length] },
          }),
        ]),
      ]);
      ratioCard.appendChild(row);
    });
    if (!rows.length) {
      ratioCard.appendChild(el('div', { class: 'p11-empty', text: '该年度暂无费用记录' }));
    }

    const tip = el('button', { class: 'p11-tip', type: 'button', text: '导出 CSV / 按成员分摊报表' });
    tip.addEventListener('click', exportCsv);
    ratioCard.appendChild(tip);
  }

  function exportCsv() {
    const list = filteredCosts();
    const head = ['日期', '项目', '成员', '分类', '总额', '医保', '自付', '机构'];
    const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const lines = [head.map(esc).join(',')];
    for (const c of list) {
      lines.push([
        date(c.pay_date), c.item, c.member_name, c.category,
        numTrim(c.amount_total), numTrim(c.amount_insurance), numTrim(c.amount_self), c.hospital,
      ].map(esc).join(','));
    }
    const blob = new Blob([`\ufeff${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    downloadBlob(blob, `费用记录-${state.year}.csv`);
    toastOk(`已导出 ${list.length} 笔费用`);
  }

  /* ---------------- 总绘制 ---------------- */

  function paint() {
    paintKpis();
    paintChips();
    paintTable();
    paintMonth();
    paintRatio();
    if (typeof ctx.setTitle === 'function') ctx.setTitle('费用记录');
  }

  async function refreshAll() {
    await loadBase();
    await loadSummary();
    paint();
  }

  await loadBase();
  await loadSummary();
  paint();
  return root;
}

export default { render };
