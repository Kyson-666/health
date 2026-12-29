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

/**
 * 图片附件提交前压缩：等比缩到 maxSide（默认 1600，与 PDF 页图口径一致），
 * 导出 JPEG（quality 0.85，白底铺平透明通道；动图取首帧）的 data URL。
 * 手机原图 5-12MB，base64 膨胀 4/3 后可能撞服务端 MAX_IMAGE_B64=12MB（413），
 * 且大图拖慢视觉模型——这里把提交体积压到 ~2MB 以内（超标时降质量再试一次）。
 * 任何一步失败（createImageBitmap 不支持该格式 / canvas 导出异常）返回 null，
 * 调用方回退原图直传（保持现行为）。
 * @param {Blob} blob
 * @param {{maxSide?: number, quality?: number, maxChars?: number}} [opts]
 * @returns {Promise<string|null>} data URL 或 null
 */
export async function imageFileDownscale(blob, opts = {}) {
  const { maxSide = 1600, quality = 0.85, maxChars = 2.8 * 1024 * 1024 } = opts;
  if (!blob || typeof createImageBitmap !== 'function') return null;
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(blob); // GIF/webp 动图取首帧；EXIF 方向由浏览器应用
  } catch (e) {
    console.warn('[pdf] createImageBitmap 失败，回退原图直传：', (e && e.message) || e);
    return null;
  }
  try {
    const w = Number(bitmap.width) || 0;
    const h = Number(bitmap.height) || 0;
    if (!w || !h) return null;
    const scale = Math.min(maxSide / Math.max(w, h), 1);
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    let canvas;
    let ctx;
    if (typeof OffscreenCanvas === 'function') {
      canvas = new OffscreenCanvas(tw, th);
      ctx = canvas.getContext('2d');
    } else {
      canvas = document.createElement('canvas');
      canvas.width = tw;
      canvas.height = th;
      ctx = canvas.getContext('2d');
    }
    if (!ctx) return null;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, tw, th);
    ctx.drawImage(bitmap, 0, 0, tw, th);

    const encode = async (q) => {
      if (typeof canvas.convertToBlob === 'function') {
        const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: q });
        return await blobToDataUrl(out);
      }
      return canvas.toDataURL('image/jpeg', q);
    };
    let dataUrl = await encode(quality);
    if (dataUrl.length > maxChars) dataUrl = await encode(0.7); // 仍超标时降质量再试一次
    if (!dataUrl || !/^data:image\/jpeg/.test(dataUrl)) return null;
    return dataUrl;
  } catch (e) {
    console.warn('[pdf] 图片压缩失败，回退原图直传：', (e && e.message) || e);
    return null;
  } finally {
    try { if (bitmap && typeof bitmap.close === 'function') bitmap.close(); } catch { /* 忽略 */ }
  }
}

export default { openPdf, pageCount, renderPage, pageImageBase64, closePdf, blobToDataUrl, imageFileDownscale };
