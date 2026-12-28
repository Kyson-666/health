/**
 * 表格（纯展示）：createTable({columns, rows, empty, onRowClick})。
 * columns: [{ key, title, align, width, render(row, index) → HTMLElement|string, className }]
 */
import { el } from '../env.js';

export function createTable(opts = {}) {
  const { columns = [], rows = [], empty = '暂无数据', onRowClick = null, className = '' } = opts;

  const table = el('table', { class: `fh-table ${className}`.trim() });
  const thead = el('thead');
  const headRow = el('tr');
  for (const col of columns) {
    const th = el('th', { text: col.title ?? '', scope: 'col' });
    if (col.align === 'right') th.style.textAlign = 'right';
    if (col.width) th.style.width = typeof col.width === 'number' ? `${col.width}px` : col.width;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el('tbody');
  if (!rows.length) {
    const tr = el('tr');
    const td = el('td', { colSpan: columns.length || 1, text: empty });
    td.style.textAlign = 'center';
    td.style.color = 'var(--text-faint)';
    td.style.height = '96px';
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    rows.forEach((row, index) => {
      const tr = el('tr');
      if (onRowClick) {
        tr.style.cursor = 'pointer';
        tr.addEventListener('click', () => onRowClick(row, index));
      }
      for (const col of columns) {
        const td = el('td', { class: col.className || '' });
        if (col.align === 'right') td.style.textAlign = 'right';
        const rendered = col.render ? col.render(row, index) : row[col.key];
        if (rendered === null || rendered === undefined) td.textContent = '';
        else if (typeof rendered === 'string' || typeof rendered === 'number') td.textContent = String(rendered);
        else td.appendChild(rendered);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    });
  }
  table.appendChild(tbody);
  return table;
}

export default { createTable };
