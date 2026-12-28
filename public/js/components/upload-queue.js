/**
 * 上传队列（命令式）：createUploadQueue({memberId, recordId, docKind, onDone, onError})。
 * 逐个上传（多文件 = 多次 POST /api/upload），用 XHR 取真实上传进度。
 * 请求体是文件原始字节（不是 multipart），文件名走 X-File-Name（URL 编码）。
 */
import { el } from '../env.js';
import { files as filesApi } from '../api.js';
import { bytes as fmtBytes } from '../format.js';

function uploadWithProgress(file, meta, onProgress) {
  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams();
    qs.set('member_id', String(meta.member_id));
    if (meta.record_id) qs.set('record_id', String(meta.record_id));
    qs.set('doc_kind', meta.doc_kind || '其他');
    qs.set('page_count', String(meta.page_count ?? 0));
    if (meta.description) qs.set('description', meta.description);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/upload?${qs.toString()}`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || '未命名文件'));
    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    });
    xhr.addEventListener('load', () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText || 'null'); } catch { body = null; }
      if (xhr.status >= 200 && xhr.status < 300) { resolve(body); return; }
      reject(new Error((body && body.error) || `上传失败（HTTP ${xhr.status}）`));
    });
    xhr.addEventListener('error', () => reject(new Error('网络连接失败，上传中断')));
    xhr.addEventListener('abort', () => reject(new Error('上传已取消')));
    xhr.send(file);
  });
}

export function createUploadQueue(opts = {}) {
  const { onDone = null, onError = null, onProgress = null, concurrency = 1 } = opts;
  const root = el('div', { class: 'fh-upload' });
  const items = [];

  function add(file, meta = {}) {
    const bar = el('i');
    const progress = el('div', { class: 'fh-upload__bar' }, [bar]);
    const status = el('span', { class: 'fh-upload__meta', text: fmtBytes(file.size) });
    const row = el('div', { class: 'fh-upload__item' }, [
      el('span', { class: 'fh-upload__name', text: file.name || '未命名文件' }),
      progress,
      status,
    ]);
    root.appendChild(row);
    const item = { file, meta, row, bar, status, state: 'pending', result: null, error: null };
    items.push(item);
    return item;
  }

  async function runOne(item) {
    item.state = 'uploading';
    item.row.classList.remove('is-error', 'is-done');
    try {
      const res = await uploadWithProgress(item.file, item.meta, (ratio) => {
        item.bar.style.width = `${Math.round(ratio * 100)}%`;
        if (onProgress) onProgress({ item, ratio });
      });
      item.state = 'done';
      item.result = res;
      item.bar.style.width = '100%';
      item.row.classList.add('is-done');
      item.status.textContent = '已上传';
      if (onDone) onDone(res, item);
      return res;
    } catch (e) {
      item.state = 'error';
      item.error = e;
      item.row.classList.add('is-error');
      item.status.textContent = (e && e.message) || '上传失败';
      if (onError) onError(e, item);
      throw e;
    }
  }

  /** 串行（concurrency=1）或小并发上传全部 pending 项 */
  async function start() {
    const queue = items.filter((i) => i.state === 'pending');
    const results = [];
    const errors = [];
    let idx = 0;
    const worker = async () => {
      for (;;) {
        const item = queue[idx++];
        if (!item) return;
        try { results.push(await runOne(item)); } catch (e) { errors.push(e); }
      }
    };
    const workers = [];
    for (let i = 0; i < Math.max(1, Math.min(concurrency, queue.length)); i++) workers.push(worker());
    await Promise.all(workers);
    return { results, errors };
  }

  function clear() {
    root.textContent = '';
    items.length = 0;
  }

  return { el: root, add, start, clear, items, uploadWithProgress, api: filesApi };
}

export default { createUploadQueue };
