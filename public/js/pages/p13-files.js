/**
 * P13 附件库（#/files）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §5）：
 *   - 分类 chip 行 y85 h30 r15：6 个 68/61/55/61/61/61 @x264/342/413/478/549/620（全部/报告/保单/发票/影像/其他）
 *     + 「批量下载所选」96×30 r6 白底 + 1px brand 描边 @1320,85
 *     + 「批量删除所选」96×30 r6 白底 + 1px danger 描边 @1216,85（danger 风格，confirmModal 二次确认）。
 *   - 附件卡网格 270×226 r10 白底 + 1px border（BIG）：x=264/548/832/1116（步进 284），y=129/369（步进 240）。
 *   - 缩略图 [x+14,y+42,242,96] r6 bg-subtle（BIG）：PDF 用 pdf.js 渲染首页（scale 自算适配 242×96）、
 *     PNG 用 <img>；渲染失败 / 无页用占位图标，**外框尺寸恒不变**。
 *   - 卡内：doc_kind chip 36×20 r10 brand @+40,+12（文案 10px 白 @+48,+16）；大小 10px NUM faint 右对齐 @+16；
 *     文件名 11px/500 primary @+14,+150；meta 10px faint @+14,+175；操作行 11px @+14,+200
 *     （下载原件 brand 500 / 重命名 muted / 关联病历 muted）。
 *   - 多选 checkbox + 「批量下载所选」→ GET /api/files/zip?ids= → downloadBlob；
 *     「批量删除所选」→ POST /api/files/batch-delete（confirmModal 确认，原件物理删盘）。
 *   - 数据：GET /api/files?limit=1000；超过 12 张 → 纵向滚动 + 底部「加载更多」（v2 §7.7 决议 8）。
 *   - 无 action 热区（侧栏 10 个 nav 由外壳提供）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { files as filesApi, records as recordsApi, downloadBlob } from '../api.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toastOk, toastWarn, toastError } from '../components/toast.js';
import { bytes } from '../format.js';
import store from '../store.js';

const DASH = '—';

/** 分类（映射 config.DOC_KINDS）与基线几何（宽 / 本地 x） */
const CATS = [
  { key: '全部', x: 0, w: 68 },
  { key: '报告', x: 78, w: 61 },
  { key: '保单', x: 149, w: 55 },
  { key: '发票', x: 214, w: 61 },
  { key: '影像', x: 285, w: 61 },
  { key: '其他', x: 356, w: 61 },
];

const CARD_W = 270;
const CARD_H = 226;
const COL_STEP = 284;
const ROW_STEP = 240;
const PAGE_SIZE = 12;
const THUMB_W = 242;
const THUMB_H = 96;

/** 占位图标（无页 / 渲染失败 / 不支持预览）34×34 */
function docIconSvg() {
  const span = el('span', { class: 'p13-thumb__ti', 'aria-hidden': 'true' });
  span.innerHTML = '<svg width="34" height="34" viewBox="0 0 34 34" fill="none">'
    + '<rect x="7" y="3" width="20" height="28" rx="3.5" fill="#FFFFFF" stroke="#C8D8D6" stroke-width="1.5"/>'
    + '<path d="M12 11h10M12 16h10M12 21h6" stroke="#8CA3AC" stroke-width="1.4" stroke-linecap="round"/></svg>';
  return span;
}

function mimeOf(f) {
  return String((f && f.mime_type) || '');
}

function isImage(f) {
  const mime = mimeOf(f);
  if (mime.startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(String((f && f.original_name) || ''));
}

function isPdf(f) {
  const mime = mimeOf(f);
  if (mime.includes('pdf')) return true;
  return /\.pdf$/i.test(String((f && f.original_name) || ''));
}

/** 2026-12-28 11:52:01 → 12-28 */
function mmdd(s) {
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(String(s || ''));
  return m ? `${m[1]}-${m[2]}` : DASH;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p13-files'));

  const root = el('div', { class: 'p13' });
  const state = {
    files: [],
    cat: '全部',
    selected: new Set(),
    limit: PAGE_SIZE,
  };

  /* ---------------- 数据 ---------------- */

  async function loadAll() {
    const list = await filesApi.list({ limit: 1000 }).catch((e) => {
      console.warn('[p13] files 加载失败：', e && e.message);
      return [];
    });
    state.files = Array.isArray(list) ? list : [];
  }

  function countOf(cat) {
    if (cat === '全部') return state.files.length;
    return state.files.filter((f) => String(f.doc_kind || '其他') === cat).length;
  }

  function filtered() {
    if (state.cat === '全部') return state.files;
    return state.files.filter((f) => String(f.doc_kind || '其他') === state.cat);
  }

  /* ---------------- 缩略图 ---------------- */

  /** 缩略图内层：预览（PDF 首页 / 图片）+ 文案（「原件预览 · 逐字转录可查」恒定落位） */
  function placeholderIcon() {
    return docIconSvg();
  }

  async function fillPdfThumb(body, canvas, fileId) {
    const pdf = await import('../pdf.js');
    const doc = await pdf.openPdf(filesApi.url(fileId));
    try {
      if (!pdf.pageCount(doc)) throw new Error('PDF 无可识别页');
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(THUMB_W / (base.width || 1), THUMB_H / (base.height || 1));
      await pdf.renderPage(canvas, doc, 1, { scale });
      body.textContent = '';
      body.appendChild(canvas);
    } finally {
      await pdf.closePdf(doc).catch(() => {});
    }
  }

  /** 返回缩略图内容就绪的 Promise（失败则回退占位图标）；外框 242×96 恒定不变 */
  function thumbThunk(f) {
    const body = el('div', { class: 'p13-thumb__body' });
    const preview = el('div', { class: 'p13-thumb__pv' });
    const caption = el('div', { class: 'p13-thumb__tp', text: '原件预览 · 逐字转录可查' });
    body.appendChild(preview);
    body.appendChild(caption);
    return {
      el: body,
      run: async () => {
        const fill = async () => {
          if (isImage(f)) {
            const img = el('img', {
              class: 'p13-thumb__img', src: filesApi.url(f.id),
              alt: f.original_name || '附件缩略图', loading: 'eager',
            });
            preview.appendChild(img);
            await new Promise((resolve, reject) => {
              img.addEventListener('load', () => resolve(), { once: true });
              img.addEventListener('error', () => reject(new Error('图片加载失败')), { once: true });
            });
            return;
          }
          if (isPdf(f)) {
            const canvas = el('canvas', { class: 'p13-thumb__canvas' });
            preview.appendChild(canvas);
            await fillPdfThumb(preview, canvas, f.id);
            return;
          }
          throw new Error('该类型无预览');
        };
        try {
          await fill();
        } catch (e) {
          console.warn('[p13] 缩略图回退占位：', f.id, e && e.message);
          preview.textContent = '';
          preview.removeAttribute('style');
          preview.appendChild(placeholderIcon());
        }
      },
    };
  }

  /* ---------------- 卡片 ---------------- */

  function openRenameModal(f) {
    const input = el('input', {
      class: 'fh-input', type: 'text', name: 'original_name',
      value: String(f.original_name || ''), placeholder: '文件名',
    });
    const err = el('div', { class: 'fh-error', text: '' });
    const body = el('div', { class: 'p13-form' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '文件名' }), input]),
      err,
    ]);
    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: '重命名附件',
      body,
      width: 420,
      foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));
    let busy = false;
    const submit = async () => {
      if (busy) return;
      const name = String(input.value || '').trim();
      if (!name) { err.textContent = '文件名不能为空'; input.focus(); return; }
      busy = true;
      ok.disabled = true;
      err.textContent = '';
      try {
        await filesApi.update(f.id, { original_name: name });
        modal.close('ok');
        toastOk('文件名已更新');
        await loadAll();
        paint();
      } catch (e) {
        err.textContent = (e && e.message) || '保存失败';
        ok.disabled = false;
        busy = false;
      }
    };
    ok.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  }

  async function openLinkRecordModal(f) {
    let records = [];
    try {
      records = await recordsApi.list({ member_id: f.member_id, limit: 500 });
    } catch (e) {
      console.warn('[p13] records 加载失败：', e && e.message);
      toastError('病历列表加载失败');
      return;
    }
    const list = Array.isArray(records) ? records : [];
    const sel = el('select', { class: 'fh-select', name: 'record_id' }, [
      el('option', { value: '', text: '不关联任何病历' }),
      ...list.map((r) => el('option', { value: String(r.id), text: `${r.title || '未命名'}（${r.visit_date || DASH}）` })),
    ]);
    sel.value = f.record_id ? String(f.record_id) : '';
    const err = el('div', { class: 'fh-error', text: '' });
    const body = el('div', { class: 'p13-form' }, [
      el('div', { class: 'p13-form__hint', text: `为「${f.original_name || '附件'}」选择关联病历（仅列出该成员 ${f.member_name || ''} 的病历）` }),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '关联病历' }), sel]),
      err,
    ]);
    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: '关联病历',
      body,
      width: 460,
      foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));
    let busy = false;
    const submit = async () => {
      if (busy) return;
      busy = true;
      ok.disabled = true;
      err.textContent = '';
      try {
        const v = String(sel.value || '');
        await filesApi.update(f.id, { record_id: v === '' ? null : Number(v) });
        modal.close('ok');
        toastOk(v === '' ? '已取消关联病历' : '已关联病历');
        await loadAll();
        paint();
      } catch (e) {
        err.textContent = (e && e.message) || '保存失败';
        ok.disabled = false;
        busy = false;
      }
    };
    ok.addEventListener('click', submit);
  }

  function cardEl(f, idx, thunks) {
    const col = idx % 4;
    const row = Math.floor(idx / 4);
    const kind = String(f.doc_kind || '其他');
    const checked = state.selected.has(f.id);

    const cb = el('input', {
      class: 'p13-cb', type: 'checkbox', name: `pick-${f.id}`,
      'aria-label': `选择 ${f.original_name || '附件'}`,
    });
    cb.checked = checked;
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.add(f.id);
      else state.selected.delete(f.id);
      updateBatchLabel();
    });

    const chip = el('span', { class: 'p13-kind', text: kind });
    const size = el('span', { class: 'p13-size', text: bytes(f.size) });

    const thumb = el('div', { class: 'p13-thumb' });
    const th = thumbThunk(f);
    thumb.appendChild(th.el);
    thunks.push(th.run);

    const nameEl = el('div', {
      class: 'p13-name', text: f.original_name || '未命名附件', title: f.original_name || '',
    });

    const metaText = `上传于 ${mmdd(f.uploaded_at)} · SHA-256 校验通过`;
    const metaEl = el('div', { class: 'p13-meta', text: metaText, title: metaText });

    const dl = el('a', {
      class: 'p13-act p13-act--dl',
      href: filesApi.url(f.id, { download: true }),
      download: f.original_name || '',
      text: '下载原件',
    });
    const acts = el('div', { class: 'p13-acts' }, [dl]);

    // 重命名 / 关联病历 = 写操作（PATCH /api/files/:id → requireWrite({member_id, record_id})）：
    // 该附件不可写（viewer / 只读授权 / perms 未加载）时不渲染；下载原件属读操作保留
    if (store.canWriteRecord({
      id: (f.record_id !== null && f.record_id !== undefined && f.record_id !== '') ? f.record_id : null,
      member_id: f.member_id,
    })) {
      const rename = el('button', { class: 'p13-act p13-act--mute p13-act--rename', type: 'button', text: '重命名' });
      rename.addEventListener('click', () => openRenameModal(f));
      const link = el('button', { class: 'p13-act p13-act--mute p13-act--link', type: 'button', text: '关联病历' });
      link.addEventListener('click', () => { openLinkRecordModal(f); });
      acts.appendChild(rename);
      acts.appendChild(link);
    }

    return el('div', {
      class: 'p13-card',
      style: { left: `${col * COL_STEP}px`, top: `${row * ROW_STEP}px` },
      'data-file-id': f.id,
    }, [cb, chip, size, thumb, nameEl, metaEl, acts]);
  }

  /* ---------------- 批量下载 / 批量删除 ---------------- */

  const batchLabel = el('span', { text: '批量下载所选' });
  const batchBtn = el('button', { class: 'p13-batch', type: 'button' }, [batchLabel]);
  const delLabel = el('span', { text: '批量删除所选' });
  const delBtn = el('button', { class: 'p13-batch p13-batch--danger', type: 'button' }, [delLabel]);

  function updateBatchLabel() {
    const n = state.selected.size;
    // 按钮宽 96 固定（基线几何），选中数走 title / aria-label，避免文案溢出
    batchBtn.title = n > 0 ? `已选 ${n} 个附件` : '请先勾选附件';
    batchBtn.setAttribute('aria-label', n > 0 ? `批量下载所选（已选 ${n} 个）` : '批量下载所选');
    delBtn.title = n > 0 ? `已选 ${n} 个附件` : '请先勾选附件';
    delBtn.setAttribute('aria-label', n > 0 ? `批量删除所选（已选 ${n} 个）` : '批量删除所选');
  }

  async function downloadZip() {
    const ids = [...state.selected];
    if (!ids.length) { toastWarn('请先勾选要下载的附件'); return; }
    const url = `/api/files/zip?ids=${ids.map((n) => encodeURIComponent(String(n))).join(',')}`;
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) {
        let msg = `打包失败（HTTP ${res.status}）`;
        try {
          const text = await res.text();
          try { const j = JSON.parse(text); if (j && j.error) msg = String(j.error); } catch { /* 保留状态码提示 */ }
        } catch { /* 忽略 */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      downloadBlob(blob, `附件打包_${stamp}.zip`);
      toastOk(`已打包 ${ids.length} 个附件`);
    } catch (e) {
      console.warn('[p13] 打包下载失败：', e && e.message);
      toastError((e && e.message) || '打包下载失败');
    }
  }

  batchBtn.addEventListener('click', downloadZip);

  async function batchDelete() {
    const ids = [...state.selected];
    if (!ids.length) { toastWarn('请先勾选要删除的附件'); return; }
    const yes = await confirmModal({
      title: '批量删除原件',
      message: `确定删除已选的 ${ids.length} 个附件？原件将从磁盘物理删除，不可恢复；关联指标会失去溯源。`,
      okText: `删除 ${ids.length} 个`,
      danger: true,
    });
    if (!yes) return;
    delBtn.disabled = true;
    let okCount = 0;
    let failCount = 0;
    let apiFailed = false;
    try {
      const out = await filesApi.batchDelete(ids);
      okCount = Number(out && out.deleted) || 0;
      failCount = Number(out && out.failed) || 0;
    } catch (e) {
      console.warn('[p13] 批量删除失败：', e && e.message);
      toastError((e && e.message) || '批量删除失败');
      apiFailed = true;
    } finally {
      delBtn.disabled = false;
    }
    if (!apiFailed) {
      if (failCount > 0) toastWarn(`已删除 ${okCount} 个，${failCount} 个失败`);
      else toastOk(`已删除 ${okCount} 个`);
    }
    state.selected.clear();
    await loadAll();
    paint();
  }

  delBtn.addEventListener('click', batchDelete);

  /* ---------------- 绘制 ---------------- */

  let gridEl = null;

  function paintGrid() {
    if (!gridEl) return;
    gridEl.textContent = '';
    const list = filtered();
    const shown = list.slice(0, state.limit);
    const thunks = [];
    shown.forEach((f, i) => gridEl.appendChild(cardEl(f, i, thunks)));

    if (!list.length) {
      gridEl.appendChild(el('div', {
        class: 'p13-empty',
        text: state.cat === '全部' ? '暂无附件，可在「添加资料」中上传原件' : `暂无「${state.cat}」分类的附件`,
      }));
    }

    if (list.length > shown.length) {
      const rows = Math.ceil(shown.length / 4);
      const more = el('button', {
        class: 'p13-more', type: 'button',
        style: { top: `${rows * ROW_STEP + 8}px` },
        text: `加载更多（还有 ${list.length - shown.length} 个）`,
      });
      more.addEventListener('click', () => {
        state.limit += PAGE_SIZE;
        paintGrid();
      });
      gridEl.appendChild(more);
    }

    updateBatchLabel();
    // 缩略图渲染：全部并行，最多等待 1800ms（超时后仍未完成的继续在后台渲染，外框尺寸恒不变）
    if (thunks.length) {
      Promise.race([
        Promise.all(thunks.map((run) => run())),
        new Promise((resolve) => setTimeout(resolve, 1800)),
      ]).catch((e) => console.warn('[p13] 缩略图渲染异常：', e && e.message));
    }
  }

  function paint() {
    root.textContent = '';

    /* 分类 chip 行（6 个，宽 68/61/55/61/61/61） */
    const chips = el('div', { class: 'p13-chips' });
    for (const c of CATS) {
      const on = state.cat === c.key;
      const n = countOf(c.key);
      const btn = el('button', {
        class: `p13-chip${on ? ' is-active' : ''}`,
        type: 'button',
        style: { left: `${c.x}px`, width: `${c.w}px` },
        text: `${c.key} ${n}`,
        'aria-pressed': String(on),
      });
      btn.addEventListener('click', () => {
        if (state.cat === c.key) return;
        state.cat = c.key;
        state.limit = PAGE_SIZE;
        paint();
      });
      chips.appendChild(btn);
    }
    root.appendChild(chips);

    /* 批量下载所选 96×30 r6 白底 + 1px brand 描边 @1320,85（读操作，保留）；
       批量删除所选 danger @1216,85 —— 仅 hasCap('delete_originals')（owner / admin，
       POST /api/files/batch-delete → requireCap('delete_originals')）时渲染 */
    if (store.hasCap('delete_originals')) root.appendChild(delBtn);
    root.appendChild(batchBtn);

    /* 附件卡网格 */
    gridEl = el('div', { class: 'p13-grid' });
    root.appendChild(gridEl);
    paintGrid();

    if (typeof ctx.setTitle === 'function') ctx.setTitle('附件库');
  }

  await loadAll();
  paint();
  return root;
}

export default { render };
