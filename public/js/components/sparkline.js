/**
 * 迷你趋势线（内联 SVG）：createSparkline({values, width, height, color})。
 */
export function createSparkline(o = {}) {
  const { values = [], width = 60, height = 20, color = 'var(--brand)', className = '' } = o;
  const root = document.createElement('span');
  root.className = `fh-spark ${className}`.trim();
  root.style.width = `${width}px`;
  root.style.height = `${height}px`;

  const nums = values.map(Number).filter((v) => Number.isFinite(v));
  if (nums.length < 2) {
    root.textContent = '';
    return root;
  }
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const pad = 2;
  const w = width - pad * 2;
  const h = height - pad * 2;
  const pts = nums.map((v, i) => {
    const x = pad + (i / (nums.length - 1)) * w;
    const y = pad + (1 - (v - min) / span) * h;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('class', 'fh-spark__line');
  poly.setAttribute('points', pts);
  if (color) poly.setAttribute('stroke', color);
  svg.appendChild(poly);
  root.appendChild(svg);
  return root;
}

export default { createSparkline };
