/**
 * AI 全链路客户端（v2 §5.4 / §6）：
 *   建 job → 逐页提交页图（并发 ≤2、每批 ≤6 页）→ 抽取 → 重试 → 核对入库
 *   + 问诊 SSE 流式 + 会话管理 + 配置。
 * 页图只在浏览器内存中由 pdf.js 渲染，不落盘。
 */
import { ai as aiApi, files as filesApi, ApiError } from './api.js';
import { openPdf, pageCount, pageImageBase64, closePdf, blobToDataUrl, imageFileDownscale } from './pdf.js';

export const MAX_BATCH = 6;      // 每批 ≤ 6 页
export const MAX_CONCURRENCY = 2; // 并发 ≤ 2

/** 建任务：POST /api/ai/jobs {member_id, file_ids} */
export async function createJob(memberId, fileIds) {
  return aiApi.createJob(Number(memberId), fileIds.map(Number));
}

/** 查任务：GET /api/ai/jobs/:id（status / stage / transcript / draft / files） */
export async function getJob(jobId) {
  return aiApi.job(jobId);
}

/** 抽取 + 归一：POST /api/ai/jobs/:id/extract */
export async function extractJob(jobId) {
  return aiApi.extract(jobId);
}

/** 重试：POST /api/ai/jobs/:id/retry {stage?} */
export async function retryJob(jobId, stage) {
  return aiApi.retry(jobId, stage);
}

/**
 * 核对入库：POST /api/ai/jobs/:id/commit
 * @param {number|string} jobId
 * @param {{record:object, items?:Array, cost?:object|null, attach_file_ids?:Array}} payload
 */
export async function commitJob(jobId, payload) {
  return aiApi.commit(jobId, payload);
}

/** 并发执行器：最多 concurrency 个同时在跑 */
async function runWithConcurrency(list, concurrency, worker) {
  const queue = list.slice();
  const runners = [];
  for (let i = 0; i < Math.min(concurrency, queue.length); i++) {
    runners.push((async () => {
      for (;;) {
        const item = queue.shift();
        if (item === undefined) return;
        await worker(item);
      }
    })());
  }
  await Promise.all(runners);
}

/**
 * 逐页提交页图（PDF）。
 * @param {number|string} jobId
 * @param {number} fileId
 * @param {{pages?: number[], batchSize?: number, concurrency?: number, maxSide?: number,
 *          onProgress?: (p:{done:number,total:number,page:number}) => void, signal?: AbortSignal}} [opts]
 */
export async function submitPdfPages(jobId, fileId, opts = {}) {
  const { pages, batchSize = MAX_BATCH, concurrency = MAX_CONCURRENCY, maxSide = 1600, onProgress, signal } = opts;
  const doc = await openPdf(filesApi.url(fileId), { signal });
  try {
    const total = pageCount(doc);
    if (!total) throw new Error('PDF 没有可识别的页');
    const list = Array.isArray(pages) && pages.length
      ? pages.map(Number).filter((p) => p >= 1 && p <= total)
      : Array.from({ length: total }, (_, i) => i + 1);
    let done = 0;
    for (let i = 0; i < list.length; i += batchSize) {
      const batch = list.slice(i, i + batchSize);
      await runWithConcurrency(batch, Math.min(concurrency, MAX_CONCURRENCY), async (pageNo) => {
        if (signal && signal.aborted) throw new DOMException('已取消', 'AbortError');
        const image_b64 = await pageImageBase64(doc, pageNo, { maxSide });
        await aiApi.submitPage(jobId, { file_id: Number(fileId), page: pageNo, image_b64 });
        done += 1;
        if (onProgress) onProgress({ done, total: list.length, page: pageNo });
      });
    }
    return { submitted: done, total: list.length, pages_total: total };
  } finally {
    await closePdf(doc);
  }
}

/**
 * 图片类附件：只有 1 页。提交前先等比压缩（maxSide 1600 → JPEG quality 0.85），
 * 避免手机原图 base64 化后撞服务端 12MB 上限（413）并拖慢视觉模型；
 * 压缩不可用 / 失败时回退原图 dataURL 直传（保持现行为）。
 */
export async function submitImageFile(jobId, fileId, opts = {}) {
  const blob = await filesApi.blob(fileId);
  let image_b64 = null;
  try {
    image_b64 = await imageFileDownscale(blob, { maxSide: Number(opts.maxSide) > 0 ? Number(opts.maxSide) : 1600 });
  } catch (e) {
    console.warn('[ai] 图片压缩异常，回退原图直传：', (e && e.message) || e);
    image_b64 = null;
  }
  if (!image_b64) image_b64 = await blobToDataUrl(blob);
  await aiApi.submitPage(jobId, { file_id: Number(fileId), page: 1, image_b64 });
  if (opts.onProgress) opts.onProgress({ done: 1, total: 1, page: 1 });
  return { submitted: 1, total: 1, pages_total: 1 };
}

/**
 * 整条链路（不含入库）：建 job → 逐页提交 → 抽取。
 * @param {{memberId:number, fileIds:number[], onStage?: (stage:string, info?:object)=>void, signal?: AbortSignal}} o
 */
export async function runRecognition(o) {
  const { memberId, fileIds, onStage, signal } = o;
  if (onStage) onStage('create');
  const created = await createJob(memberId, fileIds);
  const jobId = created.id;
  let job = await getJob(jobId);

  // 文本型 PDF 快路径：服务端已直接写入 transcript（files[].needs_pages=false），无需提交页图
  const needPages = (job.files || []).filter((f) => f.needs_pages);
  for (const f of needPages) {
    if (onStage) onStage('transcribe', { file_id: f.id, page_count: f.page_count });
    const isPdf = /\.pdf$/i.test(f.original_name || '');
    const submit = isPdf ? submitPdfPages : submitImageFile;
    await submit(jobId, f.id, {
      signal,
      onProgress: (p) => { if (onStage) onStage('transcribe:progress', { file_id: f.id, ...p }); },
    });
  }

  if (onStage) onStage('extract');
  job = await extractJob(jobId);
  if (onStage) onStage('ready', { job });
  return job;
}

/* ------------------------------ 问诊（SSE） ------------------------------ */

/**
 * AI 问诊流式：POST /api/ai/consult {message, member_id|chat_id, record_ids, stream:true}
 * 服务端按 `data: {json}\n\n` 推送：{chat_id, context_truncated, context_chars} / {delta} / {error} / {done:true}
 * @param {{message:string, member_id?:number, chat_id?:number, record_ids?:number[]}} payload
 * @param {{onMeta?:Function, onDelta?:(t:string)=>void, onDone?:Function, onError?:(e:Error)=>void, signal?:AbortSignal}} [cb]
 * @returns {Promise<{chat_id:number|null, text:string}>}
 */
export async function consultStream(payload, cb = {}) {
  const { onMeta, onDelta, onDone, onError, signal } = cb;
  let res;
  try {
    res = await fetch('/api/ai/consult', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, stream: true }),
      signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError(0, '网络连接失败，请确认服务器正在运行后重试', { url: '/api/ai/consult' });
  }

  if (!res.ok) {
    let msg = `请求失败（HTTP ${res.status}）`;
    try { const j = await res.json(); if (j && j.error) msg = String(j.error); } catch { /* 忽略 */ }
    throw new ApiError(res.status, msg, { url: '/api/ai/consult' });
  }
  if (!res.body) throw new ApiError(0, '浏览器不支持流式响应', { url: '/api/ai/consult' });

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let chatId = null;

  const handle = (raw) => {
    const line = raw.split('\n').find((l) => l.startsWith('data:'));
    if (!line) return;
    let obj;
    try { obj = JSON.parse(line.slice(5).trim()); } catch { return; }
    if (obj.chat_id !== undefined && obj.chat_id !== null) {
      chatId = Number(obj.chat_id);
      if (onMeta) onMeta(obj);
    }
    if (typeof obj.delta === 'string' && obj.delta) {
      text += obj.delta;
      if (onDelta) onDelta(obj.delta);
    }
    if (obj.error) {
      const err = new Error(String(obj.error));
      if (onError) onError(err);
      throw err;
    }
    if (obj.done) { if (onDone) onDone({ chat_id: chatId, text }); }
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      handle(chunk);
    }
  }
  if (buf.trim()) handle(buf);
  return { chat_id: chatId, text };
}

/** 非流式问诊 */
export async function consultOnce(payload) {
  return aiApi.consult({ ...payload, stream: false });
}

/* ------------------------------ 会话管理 ------------------------------ */

export const chats = {
  list: (memberId) => aiApi.chats(memberId),
  get: (id) => aiApi.chat(id),
  remove: (id) => aiApi.removeChat(id),
};

/* ------------------------------ 配置（仅 owner/admin） ------------------------------ */

export const config = {
  get: () => aiApi.config(),
  update: (patch) => aiApi.updateConfig(patch),
  test: (payload) => aiApi.test(payload),
};

export default {
  MAX_BATCH, MAX_CONCURRENCY, createJob, getJob, extractJob, retryJob, commitJob,
  submitPdfPages, submitImageFile, runRecognition, consultStream, consultOnce, chats, config,
};
