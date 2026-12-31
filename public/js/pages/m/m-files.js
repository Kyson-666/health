/**
 * P18i-1 移动端附件库（#/files，无 tabbar）。
 *
 * 几何（CSS 内 top = 基线 y − 44）：
 *   5 分类 chip 46×28 r14 @16/70/124/178/232,88；4 附件行 362×51 r12 白底 @14,124/183/242/301。
 * 数据：GET /api/files?limit=1000（6 个，首屏渲染前 4 行）；chip 前端按 doc_kind 过滤。
 * 行点击 → 预览弹窗（图片 / PDF 首页）；「下载」→ /api/file/<id>?download=1；
 * 「多选」→ 勾选后批量下载 / 批量删除（POST /api/files/batch-delete，confirmModal 确认；
 * 工具栏出现在列表下方，不改变基线行位置）。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { files as filesApi } from '../../api.js';
import { openModal, confirmModal } from '../../components/modal.js';
import { toastOk, toastWarn, toastError } from '../../components/toast.js';
import { bytes, date } from '../../format.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';
// 写入口门控复用 store（消费后端 perms，不复制 acl 规则）
import { hasCap } from '../../store.js';

const DASH = '—';
const MAX_ROWS = 4;
const CHIPS = ['全部', '报告', '保单', '发票', '影像'];

function fileIcon() {
  const s = el('span', { class: 'mfl-ico', 'aria-hidden': 'true' });
  s.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22" fill="none">'
    + '<rect x="3.4" y="1.8" width="15.2" height="18.4" rx="3" fill="#E6F2F4"/>'
    + '<path d="M6.8 7.4h8.4M6.8 11h8.4M6.8 14.6h5.6" stroke="#5C7480" stroke-width="1.3" stroke-linecap="round"/></svg>';
  return s;
}

function metaOf(f) {
  const parts = [bytes(f.size)];
  if (f.doc_kind) parts.push(f.doc_kind);
  if (f.member_name) parts.push(f.member_name);
  return parts.join(' · ');
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-files.css');

  const root = el('div', { class: 'm-files' });
  const state = { files: [], filter: '全部', multi: false, selected: new Set() };

  async function loadFiles() {
    let list = [];
    try {
      list = await filesApi.list({ limit: 1000 });
    } catch (e) {
      console.warn('[m-files] 附件列表加载失败：', e && e.message);
      list = [];
    }
    state.files = Array.isArray(list) ? list : [];
  }
  await loadFiles();

  /* ---------------- 预览 ---------------- */

  function openPreview(f) {
    const stage = el('div', { class: 'mfl-pv' });
    const foot = el('a', {
      class: 'fh-btn fh-btn--primary',
      href: filesApi.url(f.id, { download: true }),
      download: f.original_name || '',
      text: '下载原件',
    });
    const modal = openModal({ title: f.original_name || '附件预览', body: el('div', { class: 'mfl-pvwrap' }, [stage]), foot, width: 320 });
    (async () => {
      try {
        const meta = await filesApi.get(f.id);
        const d = (meta && meta.file) ? meta.file : meta;
        const mime = String((d && d.mime_type) || f.mime_type || '');
        if (mime.startsWith('image/')) {
          stage.appendChild(el('img', { class: 'mfl-pv__img', src: filesApi.url(f.id), alt: f.original_name || '附件预览' }));
        } else {
          const msg = el('div', { class: 'mfl-pv__msg', text: '正在渲染原件…' });
          const canvas = el('canvas', { class: 'mfl-pv__canvas' });
          stage.appendChild(msg);
          stage.appendChild(canvas);
          try {
            const pdf = await import('../../pdf.js');
            const doc = await pdf.openPdf(filesApi.url(f.id));
            await pdf.renderPage(canvas, doc, 1, { scale: 1 });
            canvas.style.width = '100%';
            canvas.style.height = 'auto';
            msg.remove();
            await pdf.closePdf(doc);
          } catch (e) {
            msg.textContent = `原件预览失败：${(e && e.message) || '未知错误'}`;
            console.warn('[m-files] 原件预览失败：', e && e.message);
          }
        }
        const info = el('div', {
          class: 'mfl-pv__meta',
          text: `${bytes(f.size)} · ${f.doc_kind || DASH} · ${f.member_name || DASH} · ${date(f.uploaded_at) || DASH}`,
        });
        stage.appendChild(info);
      } catch (e) {
        console.warn('[m-files] 附件元数据加载失败：', e && e.message);
        stage.appendChild(el('div', { class: 'mfl-pv__msg', text: `附件加载失败：${(e && e.message) || '未知错误'}` }));
      }
      if (modal && typeof modal.isOpen === 'function' && !modal.isOpen()) return;
    })();
  }

  function downloadOne(f) {
    const a = el('a', { href: filesApi.url(f.id, { download: true }), download: f.original_name || '', style: { display: 'none' } });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 0);
  }

  function downloadSelected() {
    const picked = state.files.filter((f) => state.selected.has(Number(f.id)));
    if (!picked.length) { toastWarn('请先勾选要下载的附件'); return; }
    picked.forEach((f, i) => setTimeout(() => downloadOne(f), i * 120));
  }

  async function deleteSelected() {
    if (!hasCap('delete_originals')) return;
    const ids = [...state.selected];
    if (!ids.length) { toastWarn('请先勾选要删除的附件'); return; }
    const yes = await confirmModal({
      title: '批量删除原件',
      message: `确定删除已选的 ${ids.length} 个附件？原件将从磁盘物理删除，不可恢复；关联指标会失去溯源。`,
      okText: `删除 ${ids.length} 个`,
      danger: true,
    });
    if (!yes) return;
    try {
      const out = await filesApi.batchDelete(ids);
      const okCount = Number(out && out.deleted) || 0;
      const failCount = Number(out && out.failed) || 0;
      if (failCount > 0) toastWarn(`已删除 ${okCount} 个，${failCount} 个失败`);
      else toastOk(`已删除 ${okCount} 个`);
    } catch (e) {
      console.warn('[m-files] 批量删除失败：', e && e.message);
      toastError((e && e.message) || '批量删除失败');
    }
    state.selected.clear();
    await loadFiles();
    paint();
  }

  /* ---------------- 绘制 ---------------- */

  function filtered() {
    if (state.filter === '全部') return state.files;
    return state.files.filter((f) => String(f.doc_kind || '') === state.filter);
  }

  function paint() {
    root.textContent = '';

    /* 页头 */
    const multiBtn = el('button', {
      class: `mfl-multi${state.multi ? ' is-active' : ''}`,
      type: 'button',
      text: state.multi ? '完成' : '多选',
    });
    multiBtn.addEventListener('click', () => {
      state.multi = !state.multi;
      if (!state.multi) state.selected.clear();
      paint();
    });
    root.appendChild(el('div', { class: 'mfl-head' }, [
      el('a', { class: 'mfl-back', href: '#/overview', 'aria-label': '返回首页' }, [
        mIcon('chevron-left', 'mfl-back__ico'),
      ]),
      el('span', { class: 'mfl-head__t', text: `附件库（${state.files.length}）` }),
      multiBtn,
    ]));

    /* 5 分类 chip */
    CHIPS.forEach((c, i) => {
      const chip = el('button', {
        class: `mfl-chip${state.filter === c ? ' is-active' : ''}`,
        type: 'button',
        style: { left: `${16 + i * 54}px` },
        text: c,
      });
      chip.addEventListener('click', () => {
        state.filter = c;
        state.selected.clear();
        paint();
      });
      root.appendChild(chip);
    });

    /* 附件行（首屏前 4 行） */
    const rows = filtered().slice(0, MAX_ROWS);
    rows.forEach((f, i) => {
      const selected = state.selected.has(Number(f.id));
      const row = el('div', {
        class: `mfl-row${selected ? ' is-selected' : ''}`,
        'data-name': '附件行',
        style: { top: `${80 + i * 59}px` },
        role: 'button',
        tabindex: '0',
      }, [
        fileIcon(),
        el('span', { class: 'mfl-row__n', text: f.original_name || '未命名附件', title: f.original_name || '' }),
        el('span', { class: 'mfl-row__m', text: metaOf(f) }),
      ]);

      if (state.multi) {
        row.appendChild(el('span', {
          class: `mfl-row__ck${selected ? ' is-on' : ''}`, 'aria-hidden': 'true',
        }, [mIcon('check', 'mfl-row__ck-ico')]));
      } else {
        const dl = el('a', {
          class: 'mfl-row__dl',
          href: filesApi.url(f.id, { download: true }),
          download: f.original_name || '',
        }, [
          mIcon('download', 'mfl-row__dl-ico'),
          el('span', { text: '下载' }),
        ]);
        dl.addEventListener('click', (e) => e.stopPropagation());
        row.appendChild(dl);
      }

      row.addEventListener('click', () => {
        if (state.multi) {
          const id = Number(f.id);
          if (state.selected.has(id)) state.selected.delete(id);
          else state.selected.add(id);
          paint();
        } else {
          openPreview(f);
        }
      });
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); }
      });
      root.appendChild(row);
    });

    if (!rows.length) root.appendChild(el('div', { class: 'mfl-none', text: '该分类下暂无附件' }));

    /* 多选工具条（局部 y 320，不改变基线行位置）：已选数 + 下载所选 + 删除所选 */
    if (state.multi) {
      const bar = el('div', { class: 'mfl-bar' }, [
        el('span', { class: 'mfl-bar__t', text: `已选 ${state.selected.size} 项` }),
      ]);
      const btn = el('button', { class: 'mfl-bar__btn', type: 'button' }, [
        mIcon('download', 'mfl-bar__ico'),
        el('span', { text: '下载所选' }),
      ]);
      btn.addEventListener('click', downloadSelected);
      bar.appendChild(btn);
      // 写入口门控：POST /api/files/batch-delete = acl.requireCap('delete_originals')（仅 owner / admin）→
      // 非授权角色不渲染「删除所选」，批量下载保留（只读操作）
      if (hasCap('delete_originals')) {
        const delBtn = el('button', { class: 'mfl-bar__btn mfl-bar__btn--danger', type: 'button' }, [
          mIcon('trash', 'mfl-bar__ico'),
          el('span', { text: '删除所选' }),
        ]);
        delBtn.addEventListener('click', deleteSelected);
        bar.appendChild(delBtn);
      }
      root.appendChild(bar);
    }
  }

  paint();
  return root;
}

export default { render };
