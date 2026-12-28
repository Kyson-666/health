/**
 * pdf.js 封装（public/vendor/pdf.min.mjs + pdf.worker.min.mjs，同源；零 npm 依赖）。
 * 页图只在浏览器内存中生成，不落盘、不入库。
 */

const LIB_URL = '/vendor/pdf.min.mjs';
const WORKER_URL = '/vendor/pdf.worker.min.mjs';

let libPromise = null;

async function getLib() {
  if (!libPromise) {
    libPromise = import(LIB_URL).then((mod) => {
      const lib = mod && mod.getDocument ? mod : (mod && mod.default) || mod;
      if (lib.GlobalWorkerOptions) lib.GlobalWorkerOptions.workerSrc = WORKER_URL;
      return lib;
    }).catch((e) => {
      libPromise = null;
      throw new Error('PDF 渲染组件加载失败：' + (e && e.message ? e.message : e));
    });
  }
  return libPromise;
}

/**
 * 打开 PDF（url 需同源，带 Cookie）。
 * @param {string} url
 * @param {{signal?: AbortSignal}} [opts]
 * @returns {Promise<import('pdfjs-dist').PDFDocumentProxy>}
 */
export async function openPdf(url, opts = {}) {
  const lib = await getLib();
  const task = lib.getDocument({
    url,
    withCredentials: true,
    isEvalSupported: false,
    disableAutoFetch: false,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return task.promise;
}

/** 总页数 */
export function pageCount(doc) {
  return Number(doc && doc.numPages) || 0;
}

/**
 * 渲染指定页到 canvas。
 * @param {HTMLCanvasElement} canvas
 * @param {object} doc
 * @param {number} pageNo 1..numPages
 * @param {{scale?: number}} [opts]
 * @returns {Promise<{width:number,height:number,scale:number}>}
 */
export async function renderPage(canvas, doc, pageNo, opts = {}) {
  const scale = Number(opts.scale) > 0 ? Number(opts.scale) : 1;
  const page = await doc.getPage(pageNo);
  const viewport = page.getViewport({ scale });
  const w = Math.max(1, Math.floor(viewport.width));
  const h = Math.max(1, Math.floor(viewport.height));
  canvas.width = w;
  canvas.height = h;
  canvas.style.width = `${Math.round(viewport.width)}px`;
  canvas.style.height = `${Math.round(viewport.height)}px`;
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport }).promise;
  return { width: viewport.width, height: viewport.height, scale };
}

/**
 * 渲染指定页并返回 data URL（默认 image/jpeg，quality 0.85，长边 ≤1600）。
 * 供 POST /api/ai/jobs/:id/pages 的 image_b64 使用（服务端接受带 data URL 前缀）。
 * @returns {Promise<string>} data URL
 */
export async function pageImageBase64(doc, pageNo, opts = {}) {
  const { maxSide = 1600, type = 'image/jpeg', quality = 0.85 } = opts;
  const page = await doc.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const longest = Math.max(base.width, base.height) || 1;
  const scale = Math.min(maxSide / longest, 4);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const ctx = canvas.getContext('2d');
  if (type === 'image/jpeg') {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  await page.render({ canvasContext: ctx, viewport }).promise;
  const dataUrl = canvas.toDataURL(type, quality);
  canvas.width = 0;
  canvas.height = 0;
  try { page.cleanup(); } catch { /* 忽略 */ }
  return dataUrl;
}

/** 释放文档（关闭 worker 通道） */
export async function closePdf(doc) {
  if (!doc) return;
  try { await doc.destroy(); } catch { /* 忽略 */ }
}

/** Blob → data URL（图片类附件直接转 base64 提交） */
export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(new Error('读取文件失败'));
    fr.readAsDataURL(blob);
  });
}

export default { openPdf, pageCount, renderPage, pageImageBase64, closePdf, blobToDataUrl };
