/**
 * 剪贴板写入统一工具（零依赖；M3-4 修复「复制链接点了没反应」）。
 *
 * 为什么必须分级兜底：
 *   - `navigator.clipboard` 只在**安全上下文**存在（https 或 localhost/127.0.0.1）。
 *     NAS 上最常见的访问方式 `http://192.168.x.x:3000` 属非安全上下文，此时
 *     `navigator.clipboard` 为 `undefined`，直接调用即抛 TypeError；若调用方没 catch，
 *     按钮表现就是「点了无任何反应」。即使在安全上下文，writeText 也可能因页面失焦 /
 *     权限被拒而 reject，同样需要回退。
 *   - 三级策略：
 *       1) Clipboard API（`window.isSecureContext` 且 writeText 可用，reject 视为失败）
 *       2) `document.execCommand('copy')`（临时 textarea：position:fixed + opacity:0，
 *          `select()` 后再 `setSelectionRange(0, len)`，iOS Safari 需要后者）
 *       3) 两者都失败 → 弹 `openModal` 显示只读 input（自动全选）+「请手动复制链接」提示，
 *          并 toastError —— **绝不静默**。
 *
 * 约定：不写任何 HTML 字符串（用户数据一律走 textContent / value），符合 CSP `script-src 'self'`；
 *       组件内部的小样式沿用 components/modal.js 既有写法（el() 的 style 对象）。
 */
import { el } from './env.js';
import { openModal } from './components/modal.js';
import { toastOk, toastError } from './components/toast.js';

const OK_TEXT = '链接已复制';
const FAIL_TEXT = '浏览器未允许自动复制，请手动复制';

/** 第 1 级：Clipboard API（非安全上下文直接判失败，不抛错） */
async function byClipboardApi(text) {
  try {
    if (typeof window === 'undefined' || !window.isSecureContext) return false;
    const c = navigator.clipboard;
    if (!c || typeof c.writeText !== 'function') return false;
    await c.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** 第 2 级：execCommand 回退（临时不可见 textarea，复制完立即移除，并把焦点还给原元素） */
function byExecCommand(text) {
  let ta = null;
  let prev = null;
  try {
    prev = document.activeElement;
    ta = el('textarea', {
      'aria-hidden': 'true',
      tabindex: '-1',
      style: {
        position: 'fixed',
        top: '0',
        left: '0',
        width: '1px',
        height: '1px',
        padding: '0',
        border: '0',
        opacity: '0',
        background: 'transparent',
        color: 'transparent',
      },
    });
    ta.value = text;
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try { ta.setSelectionRange(0, text.length); } catch { /* 个别引擎不支持，select() 已足够 */ }
    if (typeof document.execCommand !== 'function') return false;
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    if (ta) { try { ta.remove(); } catch { /* 已移除 */ } }
    if (prev && typeof prev.focus === 'function') { try { prev.focus(); } catch { /* 忽略 */ } }
  }
}

/**
 * 纯写入（无任何 UI 反馈）：Clipboard API → execCommand。
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function writeClipboard(text) {
  const s = String(text ?? '');
  if (!s) return false;
  if (await byClipboardApi(s)) return true;
  return byExecCommand(s);
}

/**
 * 手动复制兜底弹窗：只读 input 含完整文本并自动全选（Cmd/Ctrl+C 即走）。
 * @param {string} text
 * @param {{title?: string, tip?: string, width?: number, extra?: string, inputClass?: string, rowClass?: string, tipClass?: string}} [opts]
 */
export function openManualCopyModal(text, opts = {}) {
  const {
    title = '请手动复制链接',
    tip = '浏览器未允许自动复制。链接已为你选好，直接按 Ctrl/Cmd + C 即可复制：',
    width = 560,
    extra = '',
    inputClass = '',
    rowClass = '',
    tipClass = '',
  } = opts;

  const input = el('input', {
    class: `fh-input ${inputClass}`.trim(),
    type: 'text',
    value: String(text ?? ''),
    readonly: true,
    'aria-label': title,
  });
  input.addEventListener('focus', () => { try { input.select(); } catch { /* 忽略 */ } });

  const done = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '我已复制，关闭' });
  const body = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } }, [
    el('div', { class: tipClass, style: { fontSize: '13px', color: 'var(--text-secondary)', lineHeight: '1.6' }, text: tip }),
    extra ? el('div', { style: { fontSize: '12px', color: 'var(--text-muted)', lineHeight: '1.6' }, text: extra }) : null,
    el('div', { class: rowClass, style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [input]),
  ]);

  const modal = openModal({ title, body, width, foot: el('div', { style: { display: 'contents' } }, [done]) });
  done.addEventListener('click', () => modal.close('ok'));
  try { input.focus(); input.select(); } catch { /* 忽略 */ }
  return modal;
}

/**
 * 统一复制入口（含反馈）：成功 → toastOk；两级都失败 → toastError + 手动复制弹窗。
 * @param {string} text
 * @param {{okText?: string, failText?: string, modalTitle?: string, modalTip?: string, extra?: string, inputClass?: string, rowClass?: string, tipClass?: string}} [opts]
 * @returns {Promise<'clipboard'|'exec'|'manual'>} 实际生效的层级（'manual' 表示已给用户手动兜底）
 */
export async function copyText(text, opts = {}) {
  const s = String(text ?? '');
  const okText = opts.okText || OK_TEXT;
  const failText = opts.failText || FAIL_TEXT;
  if (!s) {
    toastError('没有可复制的内容');
    return 'manual';
  }
  if (await byClipboardApi(s)) {
    toastOk(okText);
    return 'clipboard';
  }
  if (byExecCommand(s)) {
    toastOk(okText);
    return 'exec';
  }
  toastError(failText);
  openManualCopyModal(s, opts);
  return 'manual';
}

export default { writeClipboard, copyText, openManualCopyModal };
