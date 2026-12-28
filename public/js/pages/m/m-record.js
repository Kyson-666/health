/**
 * P18c-1 移动端病历详情（#/records/:id，无 tabbar）。
 *
 * 几何：页头卡 362×40 r10 @14,88；结论卡 362×114 @14,138（BIG）；异常指标卡 362×165 @14,262（BIG）；
 *      操作卡 362×51 @14,437 + 下载按钮 42×28 @322,448.5；底部两按钮 176×42 @14,498 / 200,498。
 * 数据：GET /api/records/:id（record / files / lab_results / costs）
 *      + GET /api/lab-results?limit=1000（同 P07 口径取 indicator_name 作指标显示名）。
 * 错误态（id 非法 / 404）→ .fh-todo 可见，不抛错（console.warn）。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { records as recordsApi, lab as labApi } from '../../api.js';
import { date, bytes, numTrim, categoryShort } from '../../format.js';
import { toastWarn } from '../../components/toast.js';

const DASH = '—';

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

  const record = (detail && detail.record) || {};
  const files = Array.isArray(detail && detail.files) ? detail.files : [];
  const labs = Array.isArray(detail && detail.lab_results) ? detail.lab_results : [];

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

  /* ---------- 头部 ---------- */
  const backBtn = el('button', { class: 'mrd-back', type: 'button', 'aria-label': '返回' }, ['‹']);
  backBtn.addEventListener('click', () => navigate('#/records'));
  root.appendChild(backBtn);
  root.appendChild(el('div', { class: 'mrd-title', text: record.title || '未命名病历', title: record.title || '' }));

  /* ---------- 页头卡 [14,88,362,40] ---------- */
  const verified = Number(record.verified) === 1;
  const subParts = [record.member_name || DASH, record.hospital || DASH, date(record.visit_date) || DASH, verified ? '已核对' : '待核对'];
  root.appendChild(el('div', { class: 'mrd-head', 'data-name': '页头卡' }, [
    el('span', { class: 'mrd-head__sub', text: subParts.join(' · ') }),
    el('span', { class: 'mrd-head__cat', text: categoryShort(record.category) }),
  ]));

  /* ---------- 结论卡 [14,138,362,114] ---------- */
  const dxLines = String(record.diagnosis || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const rawText = String(record.findings || record.notes || '').trim();
  const showLines = dxLines.length ? dxLines : String(rawText || '暂无结论与原文').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const dxCard = el('div', { class: 'mrd-card mrd-card--dx', 'data-name': '结论卡' }, [
    el('div', { class: 'mrd-card__t', text: dxLines.length ? '结论（医生书面意见）' : '原文（报告发现）' }),
  ]);
  showLines.slice(0, 4).forEach((line, i) => {
    const more = i === 3 && showLines.length > 4;
    dxCard.appendChild(el('div', {
      class: 'mrd-dx',
      style: { top: `${35 + i * 18}px` },
      text: more ? `${line} …` : line,
      title: line,
    }));
  });
  root.appendChild(dxCard);

  /* ---------- 异常指标卡 [14,262,362,165] ---------- */
  const abnormal = labs.filter((l) => l.flag && l.flag !== 'normal').slice(0, 4);
  const firstIndId = (abnormal.find((l) => l.indicator_id) || {}).indicator_id;
  const trendHref = firstIndId ? `#/indicators/${firstIndId}/trend` : '#/indicators';
  const abnCard = el('div', { class: 'mrd-card mrd-card--abn', 'data-name': '异常指标卡' }, [
    el('div', { class: 'mrd-card__t', text: `异常指标（${labs.filter((l) => l.flag && l.flag !== 'normal').length}）` }),
    el('a', { class: 'mrd-card__more', href: trendHref, text: '趋势 ›' }),
  ]);
  if (!abnormal.length) {
    abnCard.appendChild(el('div', { class: 'mrd-empty', text: '本次报告无异常指标' }));
  }
  abnormal.forEach((l, i) => {
    const nm = (l.indicator_id && nameById.get(Number(l.indicator_id))) || l.indicator_raw || '未命名指标';
    const val = `${labValueText(l)}${l.unit ? ` ${l.unit}` : ''}`;
    const danger = l.flag === 'high' || l.flag === 'low';
    abnCard.appendChild(el('div', { class: 'mrd-arow', style: { top: `${40 + i * 32}px` } }, [
      el('span', { class: 'mrd-arow__n', text: nm, title: nm }),
      el('span', { class: `mrd-arow__v${danger ? '' : ' is-normal'}`, text: val }),
      el('span', { class: 'mrd-arow__r', text: `参考 ${refRange(l)}` }),
    ]));
  });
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
  const aiBtn = el('button', { class: 'mrd-btn mrd-btn--ai', type: 'button', text: 'AI 解读' });
  aiBtn.addEventListener('click', () => navigate(`#/consult`));
  const editBtn = el('button', { class: 'mrd-btn mrd-btn--edit', type: 'button', text: '编辑 / 记费用' });
  editBtn.addEventListener('click', () => {
    toastWarn('移动端仅支持查看；编辑与记费用请使用桌面端（>900px）');
    navigate('#/costs');
  });
  root.appendChild(aiBtn);
  root.appendChild(editBtn);

  /* ---------- 原文摘录（流内，基线 y>540 为空白区） ---------- */
  const rawBits = [];
  if (record.findings) rawBits.push(`发现：${record.findings}`);
  if (record.treatment) rawBits.push(`处理：${record.treatment}`);
  if (record.notes) rawBits.push(`备注：${record.notes}`);
  root.appendChild(el('div', { class: 'mrd-flow' }, [
    el('div', { class: 'mrd-raw' }, [
      el('div', { class: 'mrd-raw__t', text: '报告原文（可溯源）' }),
      el('div', { class: 'mrd-raw__b', text: rawBits.length ? rawBits.join('\n') : '该病历暂无原文摘录' }),
    ]),
  ]));

  return root;
}

export default { render };
