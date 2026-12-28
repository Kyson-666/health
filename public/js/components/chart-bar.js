/**
 * 柱状图（DOM 绝对定位，便于按基线精确落位；无第三方图表库）。
 *
 * 基线用法（P02 近 6 个月费用）：图表盒 388×200，柱宽 30、步进 66、左起 18、柱底距盒底 26，
 * 最高柱 129px（= maxHeight），月份标签 top 178，本月柱上方显示数值标签。
 *
 * @param {{bars: Array<{label:string, value:number, current?:boolean, valueText?:string}>,
 *          width?: number, height?: number, barWidth?: number, step?: number, left?: number,
 *          bottom?: number, maxHeight?: number, labelTop?: number, labelHeight?: number,
 *          showValue?: boolean, onBarClick?: Function, className?: string}} o
 */
export function createBarChart(o = {}) {
  const {
    bars = [], width = 388, height = 200, barWidth = 30, step = 66, left = 18, bottom = 26,
    maxHeight = 129, labelTop = 178, labelHeight = 16, showValue = true,
    onBarClick = null, className = '',
  } = o;

  const root = document.createElement('div');
  root.className = `fh-chart ${className}`.trim();
  root.style.width = `${width}px`;
  root.style.height = `${height}px`;

  const max = Math.max(1, ...bars.map((b) => Number(b.value) || 0));

  bars.forEach((b, i) => {
    const value = Number(b.value) || 0;
    const h = Math.max(2, Math.round((value / max) * maxHeight));
    const x = left + step * i;

    const bar = document.createElement('div');
    bar.className = `fh-chart__bar-el ${b.current ? 'is-current' : ''}`.trim();
    Object.assign(bar.style, {
      position: 'absolute',
      left: `${x}px`,
      bottom: `${bottom}px`,
      width: `${barWidth}px`,
      height: `${h}px`,
      borderRadius: 'var(--r-4)',
      background: b.current ? 'var(--brand)' : 'var(--brand-soft)',
    });
    bar.title = `${b.label}：${b.valueText ?? value}`;
    if (onBarClick) {
      bar.style.cursor = 'pointer';
      bar.addEventListener('click', () => onBarClick(b, i));
    }
    root.appendChild(bar);

    if (showValue && b.current && b.valueText) {
      const v = document.createElement('div');
      v.className = 'fh-chart__value';
      Object.assign(v.style, {
        position: 'absolute',
        left: `${x - 18}px`,
        width: `${barWidth + 36}px`,
        bottom: `${bottom + h + 5}px`,
        height: '14px',
        lineHeight: '14px',
        textAlign: 'center',
        fontSize: 'var(--fs-11)',
        fontWeight: '700',
        color: 'var(--brand)',
        fontFamily: 'var(--font-num)',
      });
      v.textContent = String(b.valueText);
      root.appendChild(v);
    }

    const label = document.createElement('div');
    label.className = 'fh-chart__label';
    Object.assign(label.style, {
      position: 'absolute',
      left: `${x - 18}px`,
      width: `${barWidth + 36}px`,
      top: `${labelTop}px`,
      height: `${labelHeight}px`,
      lineHeight: `${labelHeight}px`,
      textAlign: 'center',
      fontSize: 'var(--fs-11)',
      color: 'var(--text-faint)',
      fontFamily: 'var(--font-num)',
    });
    label.textContent = String(b.label ?? '');
    root.appendChild(label);
  });

  return root;
}

export default { createBarChart };
