/**
 * 堆叠柱状图（DOM 绝对定位；无第三方图表库）。
 * @param {{bars: Array<{label:string, segments: Array<{name?:string, value:number, color?:string}>}>,
 *          width?: number, height?: number, barWidth?: number, step?: number, left?: number,
 *          bottom?: number, maxHeight?: number, labelTop?: number, onBarClick?: Function,
 *          className?: string}} o
 */
export function createStackBarChart(o = {}) {
  const {
    bars = [], width = 388, height = 200, barWidth = 30, step = 66, left = 18,
    bottom = 26, maxHeight = 129, labelTop = 178, onBarClick = null, className = '',
  } = o;

  const root = document.createElement('div');
  root.className = `fh-chart ${className}`.trim();
  root.style.width = `${width}px`;
  root.style.height = `${height}px`;

  const totals = bars.map((b) => (b.segments || []).reduce((s, x) => s + (Number(x.value) || 0), 0));
  const max = Math.max(1, ...totals);

  bars.forEach((b, i) => {
    const x = left + step * i;
    const total = totals[i] || 0;
    const totalH = Math.max(2, Math.round((total / max) * maxHeight));
    let acc = 0;
    (b.segments || []).forEach((seg, si) => {
      const v = Number(seg.value) || 0;
      const h = total > 0 ? Math.round((v / total) * totalH) : 0;
      if (h <= 0) return;
      const div = document.createElement('div');
      div.className = 'fh-chart__bar-seg';
      Object.assign(div.style, {
        position: 'absolute',
        left: `${x}px`,
        bottom: `${bottom + acc}px`,
        width: `${barWidth}px`,
        height: `${h}px`,
        background: seg.color || (si === 0 ? 'var(--brand)' : 'var(--brand-soft)'),
        borderRadius: si === (b.segments.length - 1) ? 'var(--r-4) var(--r-4) 0 0' : '0',
      });
      div.title = `${b.label} ${seg.name || ''}：${v}`.trim();
      root.appendChild(div);
      acc += h;
    });

    const label = document.createElement('div');
    label.className = 'fh-chart__label';
    Object.assign(label.style, {
      position: 'absolute',
      left: `${x - 18}px`,
      width: `${barWidth + 36}px`,
      top: `${labelTop}px`,
      height: '16px',
      lineHeight: '16px',
      textAlign: 'center',
      fontSize: 'var(--fs-11)',
      color: 'var(--text-faint)',
      fontFamily: 'var(--font-num)',
    });
    label.textContent = String(b.label ?? '');
    root.appendChild(label);

    if (onBarClick) {
      root.style.cursor = 'pointer';
      root.addEventListener('click', () => onBarClick(b, i));
    }
  });

  return root;
}

export default { createStackBarChart };
