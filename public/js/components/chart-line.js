/**
 * 折线图（内联 SVG；无第三方图表库）。用于指标趋势（P10）。
 * @param {{points: Array<{x: string|number, y: number, label?: string, flag?: string}>,
 *          width?: number, height?: number, refLow?: number|null, refHigh?: number|null,
 *          unit?: string, padding?: {top?:number,right?:number,bottom?:number,left?:number},
 *          onPointClick?: Function, className?: string}} o
 */
export function createLineChart(o = {}) {
  const {
    points = [], width = 720, height = 240, refLow = null, refHigh = null, unit = '',
    padding = {}, onPointClick = null, className = '',
  } = o;
  const pad = { top: 16, right: 16, bottom: 26, left: 40, ...padding };

  const root = document.createElement('div');
  root.className = `fh-chart ${className}`.trim();
  root.style.width = `${width}px`;
  root.style.height = `${height}px`;

  const valid = points.filter((p) => Number.isFinite(Number(p.y)));
  if (!valid.length) {
    const msg = document.createElement('div');
    msg.className = 'fh-chart__empty';
    msg.textContent = '暂无趋势数据';
    root.appendChild(msg);
    return root;
  }

  const ys = valid.map((p) => Number(p.y));
  const lo = Math.min(...ys, refLow ?? Infinity, refHigh ?? Infinity);
  const hi = Math.max(...ys, refLow ?? -Infinity, refHigh ?? -Infinity);
  const span = hi - lo || Math.abs(hi) || 1;
  const yMin = lo - span * 0.12;
  const yMax = hi + span * 0.12;

  const plotW = Math.max(10, width - pad.left - pad.right);
  const plotH = Math.max(10, height - pad.top - pad.bottom);
  const xOf = (i) => pad.left + (valid.length === 1 ? plotW / 2 : (i / (valid.length - 1)) * plotW);
  const yOf = (v) => pad.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '趋势折线图');

  // 参考区间带
  if (refLow !== null && refHigh !== null && Number.isFinite(refLow) && Number.isFinite(refHigh)) {
    const band = document.createElementNS(ns, 'rect');
    band.setAttribute('class', 'fh-chart__band');
    band.setAttribute('x', String(pad.left));
    band.setAttribute('y', String(yOf(refHigh)));
    band.setAttribute('width', String(plotW));
    band.setAttribute('height', String(Math.max(1, yOf(refLow) - yOf(refHigh))));
    svg.appendChild(band);
  }

  // 网格 + y 轴标签
  const TICKS = 4;
  for (let i = 0; i <= TICKS; i++) {
    const v = yMin + ((yMax - yMin) * i) / TICKS;
    const y = yOf(v);
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('class', 'fh-chart__grid');
    line.setAttribute('x1', String(pad.left));
    line.setAttribute('x2', String(pad.left + plotW));
    line.setAttribute('y1', String(y));
    line.setAttribute('y2', String(y));
    svg.appendChild(line);

    const text = document.createElementNS(ns, 'text');
    text.setAttribute('class', 'fh-chart__axis');
    text.setAttribute('x', String(pad.left - 6));
    text.setAttribute('y', String(y + 3));
    text.setAttribute('text-anchor', 'end');
    text.textContent = String(Math.round(v * 100) / 100);
    svg.appendChild(text);
  }

  // 折线
  const d = valid.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(2)} ${yOf(Number(p.y)).toFixed(2)}`).join(' ');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('class', 'fh-chart__line');
  path.setAttribute('d', d);
  svg.appendChild(path);

  // 点 + x 标签
  valid.forEach((p, i) => {
    const cx = xOf(i);
    const cy = yOf(Number(p.y));
    const dot = document.createElementNS(ns, 'circle');
    dot.setAttribute('class', 'fh-chart__dot');
    dot.setAttribute('cx', String(cx));
    dot.setAttribute('cy', String(cy));
    dot.setAttribute('r', '3.5');
    if (p.flag === 'high' || p.flag === 'low') dot.setAttribute('stroke', 'var(--danger)');
    const title = document.createElementNS(ns, 'title');
    title.textContent = `${p.label ?? p.x}：${p.y}${unit ? ' ' + unit : ''}`;
    dot.appendChild(title);
    if (onPointClick) {
      dot.style.cursor = 'pointer';
      dot.addEventListener('click', () => onPointClick(p, i));
    }
    svg.appendChild(dot);

    if (valid.length <= 8 || i === 0 || i === valid.length - 1) {
      const text = document.createElementNS(ns, 'text');
      text.setAttribute('class', 'fh-chart__axis');
      text.setAttribute('x', String(cx));
      text.setAttribute('y', String(height - 8));
      text.setAttribute('text-anchor', i === 0 ? 'start' : (i === valid.length - 1 ? 'end' : 'middle'));
      text.textContent = String(p.label ?? p.x ?? '');
      svg.appendChild(text);
    }
  });

  root.appendChild(svg);
  return root;
}

export default { createLineChart };
