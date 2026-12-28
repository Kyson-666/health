'use strict';
/**
 * 页面几何/样式采集脚本（注入到原型页与实现页共用）。
 * 返回值：[{rect,depth,bg,radius,border,font,family,weight,color,text,name,tag,textBox}]
 * rect 为相对屏幕左上角的 [x,y,w,h]，保留 2 位小数。
 */
const DUMP_SRC = `
window.__dump = function (root, ox, oy) {
  const out = [];
  const sides = ['Top', 'Right', 'Bottom', 'Left'];
  const walk = (el, depth) => {
    for (const child of el.children) {
      const cs = getComputedStyle(child);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (parseFloat(cs.opacity) === 0) continue;
      const r = child.getBoundingClientRect();
      const ownText = [...child.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
      const protoText = child.getAttribute ? (child.getAttribute('data-pagx-text') || '') : '';
      const isCharSpan = child.hasAttribute && child.hasAttribute('data-pagx-text-part');
      if (protoText) {
        // 原型文本容器自身尺寸为 0（子元素逐字绝对定位），取子元素并集矩形与首个 span 的字体样式
        let l = Infinity, t = Infinity, rr = -Infinity, b = -Infinity, first = null;
        for (const sp of child.querySelectorAll('*')) {
          const q = sp.getBoundingClientRect();
          if (!q.width && !q.height) continue;
          l = Math.min(l, q.left); t = Math.min(t, q.top); rr = Math.max(rr, q.right); b = Math.max(b, q.bottom);
          if (!first) first = getComputedStyle(sp);
        }
        if (first) {
          out.push({
            rect: [l - ox, t - oy, rr - l, b - t].map((v) => Math.round(v * 100) / 100),
            depth,
            bg: '',
            radius: '',
            border: '',
            font: first.fontSize,
            family: first.fontFamily,
            weight: first.fontWeight,
            color: first.color,
            text: protoText.slice(0, 120),
            name: (child.getAttribute('data-name') || child.id || ''),
            tag: child.tagName.toLowerCase(),
            textBox: true,
          });
        }
        continue;
      }
      if (r.width < 0.5 || r.height < 0.5) { walk(child, depth + 1); continue; }
      const bg = cs.backgroundColor;
      const hasBg = !!bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
      const hasBorder = sides.some((s) => parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none');
      if (!isCharSpan) {
      }
      if (!isCharSpan) {
        out.push({
          rect: [r.left - ox, r.top - oy, r.width, r.height].map((v) => Math.round(v * 100) / 100),
          depth,
          bg: hasBg ? bg : '',
          radius: cs.borderRadius,
          border: hasBorder ? sides.map((s) => cs['border' + s + 'Width'] + ' ' + cs['border' + s + 'Style'] + ' ' + cs['border' + s + 'Color']).join(' | ') : '',
          font: cs.fontSize,
          family: cs.fontFamily,
          weight: cs.fontWeight,
          color: cs.color,
          text: (protoText || ownText).slice(0, 120),
          name: (child.getAttribute && (child.getAttribute('data-name') || child.getAttribute('data-layer-name'))) || child.id || '',
          tag: child.tagName.toLowerCase(),
          textBox: !!(protoText || ownText),
        });
      }
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return out;
};
window.__screens = function (frameW, frameH) {
  // 桌面：整帧即单屏；移动：帧内 390x844 的最外层元素即各屏
  const frame = document.querySelector('#fit > *');
  const all = [...document.querySelectorAll('#fit *')];
  const sized = all.filter((el) => {
    const r = el.getBoundingClientRect();
    return Math.abs(r.width - 390) < 1.5 && Math.abs(r.height - 844) < 1.5;
  });
  const hits = sized.filter((el) => !sized.some((o) => o !== el && o.contains(el)));
  if (!hits.length) return [{ x: 0, y: 0, width: frameW, height: frameH, el: frame }];
  const fr = frame.getBoundingClientRect();
  return hits.map((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left - fr.left, y: r.top - fr.top, width: r.width, height: r.height, el };
  });
};
true
`;

module.exports = { DUMP_SRC };
