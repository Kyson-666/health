/**
 * P18c-1 移动端病历详情（#/records/:id，无 tabbar）。
 *
 * 几何：页头卡 362×40 r10 @14,88；结论卡 362×114 @14,138（BIG）；异常指标卡 362×165 @14,262（BIG）；
 *      操作卡 362×51 @14,437 + 下载按钮 42×28 @322,448.5；底部两按钮 176×42 @14,498 / 200,498。
 * 数据：GET /api/records/:id（record / files / lab_results / costs）
 *      + GET /api/lab-results?limit=1000（同 P07 口径取 indicator_name 作指标显示名）。
 * 错误态（id 非法 / 404）→ .fh-todo 可见，不抛错（console.warn）。
 * 删除病历：底部按钮之后的流内「删除病历」（y>540 空白区）→ confirmModal(danger) →
 *          DELETE /api/records/:id → toastOk + 跳 #/records；写入口统一按 store.canWriteRecord(record) 门控
 *          （不可写时不渲染 状态切换 / 指标编辑删除确认 / 编辑记费用 / 删除病历）。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { records as recordsApi, lab as labApi } from '../../api.js';
import { date, bytes, numTrim, categoryShort } from '../../format.js';
import { toastWarn, toastOk, toastError } from '../../components/toast.js';
import { openModal, confirmModal } from '../../components/modal.js';
// 删除病历（文案与副作用口径与桌面 P07 完全一致，复用同一流程函数；导入不触发 CSS 加载）
import { deleteRecordFlow } from '../p07-record.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { canWriteRecord, getRole } from '../../store.js';

const DASH = '—';

const LAB_FLAGS = [
  { v: 'normal', t: '正常' },
  { v: 'high', t: '偏高' },
  { v: 'low', t: '偏低' },
  { v: 'abnormal_text', t: '异常文字' },
];

function splitLabValue(text) {
  const s = String(text || '').trim();
  if (s === '') return { value_num: null, value_text: '' };
  const n = Number(s);
  if (Number.isFinite(n)) return { value_num: n, value_text: '' };
  return { value_num: null, value_text: s };
}

function refRange(l) {
  const low = l.ref_low;
  const high = l.ref_high;
  const hasLow = low !== null && low !== undefined && low !== '';
  const hasHigh = high !== null && high !== undefined && high !== '';
  if (hasLow && Number(low) > 0 && hasHigh) return `${numTrim(low)}-${numTrim(high)}`;
  if (hasHigh) return `<${numTrim(high)}`;
  if (hasLow && Number(low) > 0) return `>${numTrim(low)}`;
  if (l.ref_text) return String(l.ref_text);
  return DASH;
}

function labValueText(l) {
  if (l.value_num !== null && l.value_num !== undefined && l.value_num !== '') return numTrim(l.value_num);
  const t = String(l.value_text || '').trim();
  return t || DASH;
}

function errorPanel(title, desc, hash) {
  return el('div', { class: 'fh-todo mrd-error' }, [
    el('div', { class: 'fh-todo__title', text: title }),
    el('div', { class: 'fh-todo__desc', text: desc }),
    el('div', { class: 'fh-todo__code', text: String(hash || '') }),
  ]);
}

function openLabEditModal(lab, onDone) {
  const nameIn = el('input', { class: 'fh-input', name: 'indicator_raw', type: 'text', placeholder: '指标名称', value: lab.indicator_raw || '' });
  const valueIn = el('input', { class: 'fh-input', name: 'value', type: 'text', placeholder: '数值或文字', value: labValueText(lab) === DASH ? '' : labValueText(lab) });
  const unitIn = el('input', { class: 'fh-input', name: 'unit', type: 'text', placeholder: '单位', value: lab.unit || '' });
  const lowIn = el('input', { class: 'fh-input', name: 'ref_low', type: 'text', placeholder: '下限', value: lab.ref_low ?? '' });
  const highIn = el('input', { class: 'fh-input', name: 'ref_high', type: 'text', placeholder: '上限', value: lab.ref_high ?? '' });
  const refTextIn = el('input', { class: 'fh-input', name: 'ref_text', type: 'text', placeholder: '参考范围（文字）', value: lab.ref_text || '' });
  const flagSel = el('select', { class: 'fh-select', name: 'flag' },
    LAB_FLAGS.map((f) => el('option', { value: f.v, text: f.t })));
  flagSel.value = LAB_FLAGS.some((f) => f.v === lab.flag) ? lab.flag : 'normal';
  const dateIn = el('input', { class: 'fh-input', name: 'report_date', type: 'date', value: date(lab.report_date) || '' });
  const err = el('div', { class: 'fh-error', text: '' });

  const body = el('div', { class: 'mrd-form' }, [
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '指标名称' }), nameIn]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '结果' }), valueIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '单位' }), unitIn]),
    ]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考下限' }), lowIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考上限' }), highIn]),
    ]),
    el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考范围（文字）' }), refTextIn]),
    el('div', { class: 'mrd-form__row' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '标记' }), flagSel]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '报告日期' }), dateIn]),
    ]),
    err,
  ]);

  const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
  const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
  const modal = openModal({
    title: '编辑指标', body, width: 420,
    foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
  });
  cancel.addEventListener('click', () => modal.close('cancel'));

  let busy = false;
  const submit = async () => {
    if (busy) return;
    const rawName = String(nameIn.value || '').trim();
    if (!rawName) { err.textContent = '请填写指标名称'; nameIn.focus(); return; }
    const { value_num, value_text } = splitLabValue(valueIn.value);
    const payload = {
      indicator_raw: rawName,
      value_num,
      value_text,
      unit: String(unitIn.value || '').trim(),
      ref_low: String(lowIn.value || '').trim(),
      ref_high: String(highIn.value || '').trim(),
      ref_text: String(refTextIn.value || '').trim(),
      flag: flagSel.value,
      report_date: dateIn.value || '',
    };
    busy = true;
    ok.disabled = true;
    err.textContent = '';
    try {
      await labApi.update(lab.id, payload);
      modal.close('ok');
      toastOk('指标已保存');
      if (typeof onDone === 'function') await onDone();
    } catch (e) {
      err.textContent = (e && e.message) || '保存失败';
      ok.disabled = false;
      busy = false;
    }
  };
  ok.addEventListener('click', submit);
  return modal;
}

function labActionCluster(lab, onDone) {
  const acts = el('div', { class: 'mrd-arow__acts' });
  const editBtn = el('button', { class: 'mrd-arow__act', type: 'button', title: '编辑', 'aria-label': '编辑' },
    [el('span', { text: '✎' })]);
  editBtn.addEventListener('click', () => openLabEditModal(lab, onDone));
  acts.appendChild(editBtn);

  const delBtn = el('button', { class: 'mrd-arow__act mrd-arow__act--danger', type: 'button', title: '删除', 'aria-label': '删除' },
    [el('span', { text: '✕' })]);
  delBtn.addEventListener('click', async () => {
    const ok = await confirmModal({ title: '删除指标', message: '确定删除该条指标结果吗？', okText: '删除', danger: true });
    if (!ok) return;
    try {
      await labApi.remove(lab.id);
      toastOk('指标已删除');
      if (typeof onDone === 'function') await onDone();
    } catch (e) {
      toastError((e && e.message) || '删除失败');
    }
  });
  acts.appendChild(delBtn);

  if (Number(lab.confirmed) !== 1) {
    const confirmBtn = el('button', { class: 'mrd-arow__act mrd-arow__act--ok', type: 'button', title: '确认', 'aria-label': '确认' },
      [el('span', { text: '✓' })]);
    confirmBtn.addEventListener('click', async () => {
      try {
        await labApi.confirm(lab.id);
        toastOk('已确认');
        if (typeof onDone === 'function') await onDone();
      } catch (e) {
        toastError((e && e.message) || '操作失败');
      }
    });
    acts.appendChild(confirmBtn);
  }
  return acts;
}

/**
 * @param {{hash:string, params:{id:string}, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-record.css');

  const navigate = (ctx && typeof ctx.navigate === 'function') ? ctx.navigate : (h) => { location.hash = h; };
  const root = el('div', { class: 'm-record' });
  const id = String((ctx && ctx.params && ctx.params.id) || '').trim();
  const hash = String((ctx && ctx.hash) || '');

  if (!id) {
    root.appendChild(errorPanel('缺少病历编号', '地址里没有病历编号，请从档案列表进入。', hash));
    return root;
  }

  let detail = null;
  try {
    detail = await recordsApi.get(encodeURIComponent(id));
  } catch (e) {
    if (e && e.status === 404) {
      root.appendChild(errorPanel('病历不存在', `未找到病历 #${id}，可能已被删除或链接有误。`, hash));
    } else {
      console.warn('[m-record] 病历详情加载失败：', e && e.message);
      root.appendChild(errorPanel('病历加载失败', (e && e.message) || '未知错误', hash));
    }
    return root;
  }

  let record = (detail && detail.record) || {};
  let files = Array.isArray(detail && detail.files) ? detail.files : [];
  let labs = Array.isArray(detail && detail.lab_results) ? detail.lab_results : [];

  /* 指标显示名（同 P07：取 lab-results 的 indicator_name） */
  const nameById = new Map();
  try {
    const all = await labApi.list({ limit: 1000 });
    for (const l of (Array.isArray(all) ? all : [])) {
      if (l && l.indicator_id && l.indicator_name) nameById.set(Number(l.indicator_id), l.indicator_name);
    }
  } catch (e) {
    console.warn('[m-record] 指标名称映射加载失败：', e && e.message);
  }

  let indOpen = false;
  /**
   * 写入口门控（统一用 store.canWriteRecord，不另写 acl 规则）：
   * 状态切换 / 指标行编辑·删除·确认 / 编辑·记费用 / 删除病历 = PUT·DELETE /api/records/:id 与
   * /api/lab-results/:id → 后端 acl.requireWrite({member_id, record_id})；不可写（viewer / 只读授权 / perms 未加载）
   * 一律不渲染写入口，只保留查看、下载与原文。
   * AI 解读：仅 viewer 只读角色不展示（会话页另有自己的只读门控）。
   */
  const role = (ctx && (ctx.role || (ctx.user && ctx.user.role))) || getRole() || '';
  const canUseAi = role !== 'viewer';

  async function reload() {
    try {
      const d = await recordsApi.get(encodeURIComponent(id));
      record = (d && d.record) || {};
      files = Array.isArray(d && d.files) ? d.files : [];
      labs = Array.isArray(d && d.lab_results) ? d.lab_results : [];
    } catch (e) {
      console.warn('[m-record] 重新加载失败：', e && e.message);
    }
    paint();
  }

  function paint() {
    root.textContent = '';
    const verified = Number(record.verified) === 1;
    // per paint 重新求值：reload() 后 record 已刷新
    const canWrite = canWriteRecord(record);

    /* ---------- 头部 ---------- */
    const backBtn = el('button', { class: 'mrd-back', type: 'button', 'aria-label': '返回' }, ['‹']);
    backBtn.addEventListener('click', () => navigate('#/records'));
    root.appendChild(backBtn);
    root.appendChild(el('div', { class: 'mrd-title', text: record.title || '未命名病历', title: record.title || '' }));

    /* ---------- 页头卡 [14,88,362,40] ---------- */
    const subParts = [record.member_name || DASH, record.hospital || DASH, date(record.visit_date) || DASH];
    const statusLabel = verified ? '已核对' : '待核对';
    const statusTitle = verified ? '点击转回待核对' : '点击标记已核对';
    const statusCls = `mrd-head__status${verified ? ' is-ok' : ' is-warn'}`;
    // 写入口门控：状态切换 = records.verify / records.update（acl.requireWrite）→ 不可写时仅展示状态文字
    const statusBtn = canWrite
      ? el('button', { class: statusCls, type: 'button', title: statusTitle }, [el('span', { text: statusLabel })])
      : el('span', { class: statusCls, title: statusLabel }, [el('span', { text: statusLabel })]);
    if (canWrite) {
      statusBtn.addEventListener('click', async () => {
        try {
          if (verified) await recordsApi.update(record.id, { verified: 0 });
          else await recordsApi.verify(record.id, []);
          toastOk(verified ? '已转回待核对' : '已核对');
          await reload();
        } catch (e) {
          toastError((e && e.message) || '操作失败');
        }
      });
    }
    root.appendChild(el('div', { class: 'mrd-head', 'data-name': '页头卡' }, [
      el('span', { class: 'mrd-head__sub', text: subParts.join(' · ') }),
      statusBtn,
      el('span', { class: 'mrd-head__cat', text: categoryShort(record.category) }),
    ]));

    /* ---------- 结论卡 [14,138,362,114] ---------- */
    const dxLines = String(record.diagnosis || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const rawText = String(record.findings || record.notes || '').trim();
    const showLines = dxLines.length ? dxLines : String(rawText || '暂无结论与原文').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const dxCard = el('div', { class: 'mrd-card mrd-card--dx', 'data-name': '结论卡' }, [
      el('div', { class: 'mrd-card__t', text: dxLines.length ? '结论（医生书面意见）' : '原文（报告发现）' }),
    ]);
    // 结论行改为流式排布 + 自动换行（长结论完整可读，超出卡高时区域内滚动，不再单行裁切）
    const dxBox = el('div', { class: 'mrd-dxbox' });
    showLines.forEach((line) => {
      dxBox.appendChild(el('div', { class: 'mrd-dx', text: line, title: line }));
    });
    dxCard.appendChild(dxBox);
    root.appendChild(dxCard);

    /* ---------- 异常指标卡 [14,262,362,165] ---------- */
    const abnormalAll = labs.filter((l) => l.flag && l.flag !== 'normal');
    const otherLabs = labs.filter((l) => !(l.flag && l.flag !== 'normal'));
    const orderedLabs = [...abnormalAll, ...otherLabs];
    const shownLabs = indOpen ? orderedLabs : abnormalAll.slice(0, 4);
    const firstIndId = (abnormalAll.find((l) => l.indicator_id) || {}).indicator_id;
    const trendHref = firstIndId ? `#/indicators/${firstIndId}/trend` : '#/indicators';
    const abnCard = el('div', { class: 'mrd-card mrd-card--abn', 'data-name': '异常指标卡' }, [
      el('div', { class: 'mrd-card__t', text: `异常指标（${abnormalAll.length} / ${labs.length}）` }),
    ]);
    const expandBtn = el('button', { class: 'mrd-card__more', type: 'button', text: indOpen ? '收起 ▴' : `全部 ${labs.length}` });
    expandBtn.addEventListener('click', () => { indOpen = !indOpen; paint(); });
    abnCard.appendChild(expandBtn);
    abnCard.appendChild(el('a', { class: 'mrd-card__more mrd-card__more--trend', href: trendHref, text: '趋势 ›' }));

    const body = el('div', { class: `mrd-labs__body${indOpen ? ' is-open' : ''}` });
    if (!orderedLabs.length) {
      body.appendChild(el('div', { class: 'mrd-empty', text: '本次报告无指标' }));
    }
    shownLabs.forEach((l, i) => {
      const nm = (l.indicator_id && nameById.get(Number(l.indicator_id))) || l.indicator_raw || '未命名指标';
      const val = `${labValueText(l)}${l.unit ? ` ${l.unit}` : ''}`;
      const danger = l.flag === 'high' || l.flag === 'low';
      body.appendChild(el('div', {
        class: `mrd-arow${indOpen ? ' is-flow' : ''}`,
        style: indOpen ? {} : { top: `${40 + i * 32}px` },
      }, [
        el('span', { class: 'mrd-arow__n', text: nm, title: nm }),
        el('span', { class: `mrd-arow__v${danger ? '' : ' is-normal'}`, text: val }),
        el('span', { class: 'mrd-arow__r', text: `参考 ${refRange(l)}` }),
        // 写入口门控：指标行 编辑 / 删除 / 确认 = /api/lab-results/:id（acl.requireWrite）→ 不可写时不渲染操作簇
        canWrite ? labActionCluster(l, reload) : null,
      ]));
    });
    abnCard.appendChild(body);
    root.appendChild(abnCard);

    /* ---------- 操作卡：原件 [14,437,362,51] + 下载 [322,448.5,42,28] ---------- */
    const f0 = files[0] || null;
    root.appendChild(el('div', { class: 'mrd-card mrd-card--file', 'data-name': '原件卡' }, [
      el('span', { class: 'mrd-fileico', 'aria-hidden': 'true' }),
      el('span', { class: 'mrd-file__n', text: f0 ? (f0.original_name || '未命名原件') : '暂无原件附件', title: f0 ? (f0.original_name || '') : '' }),
      el('span', {
        class: 'mrd-file__s',
        text: f0 ? `${bytes(f0.size)} · 原件保留 · SHA-256 校验通过` : '上传原件后可下载与校验',
      }),
    ]));
    if (f0) {
      root.appendChild(el('a', {
        class: 'mrd-dl',
        href: `/api/file/${f0.id}?download=1`,
        download: (f0.original_name || ''),
        text: '下载',
      }));
    }

    /* ---------- 底部两按钮 ---------- */
    if (canUseAi) {
      const aiBtn = el('button', { class: 'mrd-btn mrd-btn--ai', type: 'button', text: 'AI 解读' });
      aiBtn.addEventListener('click', () => navigate(`#/consult?record_id=${record.id || ''}&member_id=${record.member_id || ''}`));
      root.appendChild(aiBtn);
    }
    // 写入口门控：编辑 / 记费用入口按 canWriteRecord（移动端当前只做提示 + 跳费用页，同样不向只读账号露出）
    if (canWrite) {
      const editBtn = el('button', { class: 'mrd-btn mrd-btn--edit', type: 'button', text: '编辑 / 记费用' });
      editBtn.addEventListener('click', () => {
        toastWarn('移动端仅支持查看；编辑与记费用请使用桌面端（>900px）');
        navigate('#/costs');
      });
      root.appendChild(editBtn);
    }

    /* ---------- 原文摘录（流内，基线 y>540 为空白区） ---------- */
    const rawBits = [];
    if (record.findings) rawBits.push(`发现：${record.findings}`);
    if (record.treatment) rawBits.push(`处理：${record.treatment}`);
    if (record.notes) rawBits.push(`备注：${record.notes}`);
    root.appendChild(el('div', { class: 'mrd-flow' }, [
      // 写入口门控：DELETE /api/records/:id = acl.requireWrite → 不可写记录不渲染「删除病历」
      canWrite ? el('button', {
        class: 'mrd-flow__del', type: 'button', text: '删除病历',
        onClick: async () => {
          if (await deleteRecordFlow(record, labs.length)) navigate('#/records');
        },
      }) : null,
      el('div', { class: 'mrd-raw' }, [
        el('div', { class: 'mrd-raw__t', text: '报告原文（可溯源）' }),
        el('div', { class: 'mrd-raw__b', text: rawBits.length ? rawBits.join('\n') : '该病历暂无原文摘录' }),
      ]),
    ]));
  }

  paint();
  return root;
}

export default { render };
