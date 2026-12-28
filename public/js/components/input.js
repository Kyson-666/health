/**
 * input / select / textarea（纯展示 + 事件）：createInput / createSelect / createTextarea / createField。
 */
import { el } from '../env.js';

export function createInput(opts = {}) {
  const {
    type = 'text', name = '', value = '', placeholder = '', onInput = null, onChange = null,
    onKeydown = null, className = '', size = '', autocomplete = 'off', disabled = false, required = false,
  } = opts;
  const node = el('input', {
    class: `fh-input ${size === 'sm' ? 'fh-input--sm' : ''} ${className}`.trim(),
    type,
    name,
    value: String(value ?? ''),
    placeholder,
    autocomplete,
  });
  if (disabled) node.disabled = true;
  if (required) node.required = true;
  if (onInput) node.addEventListener('input', (e) => onInput(e.target.value, e));
  if (onChange) node.addEventListener('change', (e) => onChange(e.target.value, e));
  if (onKeydown) node.addEventListener('keydown', onKeydown);
  return node;
}

/**
 * @param {{options: Array<{value:string,label:string}|string>, value?: string, name?: string,
 *          onChange?: Function, className?: string, disabled?: boolean}} o
 */
export function createSelect(o = {}) {
  const { options = [], value = '', name = '', onChange = null, className = '', disabled = false } = o;
  const node = el('select', { class: `fh-select ${className}`.trim(), name });
  if (disabled) node.disabled = true;
  for (const opt of options) {
    const it = typeof opt === 'string' ? { value: opt, label: opt } : opt;
    const option = el('option', { value: String(it.value), text: String(it.label) });
    if (String(it.value) === String(value)) option.selected = true;
    node.appendChild(option);
  }
  if (onChange) node.addEventListener('change', (e) => onChange(e.target.value, e));
  return node;
}

export function createTextarea(opts = {}) {
  const { name = '', value = '', placeholder = '', rows = 4, onInput = null, className = '', disabled = false } = opts;
  const node = el('textarea', {
    class: `fh-textarea ${className}`.trim(),
    name,
    rows,
    placeholder,
  });
  node.value = String(value ?? '');
  if (disabled) node.disabled = true;
  if (onInput) node.addEventListener('input', (e) => onInput(e.target.value, e));
  return node;
}

/**
 * 表单行：标签 + 控件 + 提示 / 错误
 * @param {{label: string, control: HTMLElement, hint?: string, error?: string, className?: string}} o
 */
export function createField(o = {}) {
  const { label = '', control = null, hint = '', error = '', className = '' } = o;
  const wrap = el('label', { class: `fh-field ${className}`.trim() });
  if (label) wrap.appendChild(el('span', { class: 'fh-label', text: label }));
  if (control) wrap.appendChild(control);
  if (hint) wrap.appendChild(el('span', { class: 'fh-hint', text: hint }));
  if (error) wrap.appendChild(el('span', { class: 'fh-error', text: error }));
  return wrap;
}

export default { createInput, createSelect, createTextarea, createField };
