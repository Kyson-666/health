/**
 * 零依赖 Markdown → DOM 渲染器（桌面 P15 / 移动 m-consult 的 AI 气泡共用）。
 *
 * 安全红线（CSP script-src 'self'，禁止插入模型返回内容到 HTML）：
 *   - 全部节点用 createElement / createTextNode / textContent 构建，**绝不把 HTML 字符串插入 DOM**；
 *   - 模型输出的原始 HTML（<script>、<img onerror> 等）一律按纯文本显示，不解析、不透传；
 *   - 链接只允许 http/https，其余协议（javascript: 等）按纯文本输出；
 *   - 任何解析异常兜底为纯文本段落，绝不抛异常（流式半成品优雅降级）。
 *
 * 支持：# 标题（h1–h6）、段落/换行、无序列表(-*+)、有序列表(1./1))、引用 >、
 *   围栏代码块 ```lang、分隔线（三个以上的 - * _）、Markdown 表格（表头+|---|+数据行，
 *   单元格内联格式生效、:---: 对齐）、**加粗**、*斜体*、_斜体_、`行内代码`、~~删除线~~、
 *   [文本](https://…) 链接。反斜杠转义 \\* \\_ \\` 等按字面输出。
 *
 * 输出结构统一挂 md-* 类名（md-p / md-h1..md-h6 / md-list / md-li / md-quote /
 *   md-pre / md-code / md-tablewrap / md-table / md-hr / md-strong / md-em / md-del / md-link），
 *   具体样式由各页面 CSS 提供。
 */

const INLINE_MAX_DEPTH = 6;   // 行内嵌套上限（防 **_*_**… 病态输入）
const BLOCK_MAX_DEPTH = 6;    // 块级嵌套上限（引用套引用）
const MARK_MAX_CONTENT = 4000; // 单个行内标记跨度上限，超出按字面量

/** 词字符（含 CJK）：用于 `_` 的边界判定，避免 snake_case 被当斜体 */
function isWordChar(ch) {
  return ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
}

/* ---------------- 行内 ---------------- */

/**
 * 在 text 中从 i 起匹配成对的强调标记（** __ ~~ 或单 * _）。
 * 未闭合 / 开口后紧跟空白 / 内容首尾空白等一律返回 null（调用方按字面量输出）。
 */
function matchMark(text, i) {
  const ch = text[i];
  if (ch !== '*' && ch !== '_' && ch !== '~') return null;

  let mark;
  if (ch === '~') {
    if (text[i + 1] !== '~') return null; // 单个 ~ 按字面量
    mark = '~~';
  } else if (text[i + 1] === ch) {
    mark = ch + ch;                       // ** 或 __ → strong
  } else {
    mark = ch;                            // * 或 _ → em
    if (mark === '_' && isWordChar(i > 0 ? text[i - 1] : '')) return null; // 词中间的 _ 不作斜体
  }

  const next = text[i + mark.length];
  if (next === undefined || /\s/.test(next)) return null; // 开口后必须是内容

  let j = i + mark.length;
  for (;;) {
    const k = text.indexOf(mark, j);
    if (k === -1) return null;                 // 未闭合 → 字面量（流式半成品安全）
    const content = text.slice(i + mark.length, k);
    if (!content) return null;
    if (/\s$/.test(content)) { j = k + 1; continue; } // 闭合符前是空白 → 换下一个候选
    if (mark.length === 1 && (text[k + 1] === ch || text[k - 1] === ch)) { j = k + 1; continue; }
    if (mark === '_' && isWordChar(text[k + 1])) { j = k + 1; continue; } // a_bc_ 之类不拆
    if (content.length > MARK_MAX_CONTENT) return null;
    const strong = mark.length === 2 && mark !== '~~';
    const del = mark === '~~';
    return {
      tag: del ? 'del' : (strong ? 'strong' : 'em'),
      cls: del ? 'md-del' : (strong ? 'md-strong' : 'md-em'),
      content,
      end: k + mark.length,
    };
  }
}

/**
 * [label](url)：url 必须以 http:// 或 https:// 开头且不含空白，否则返回 null 按纯文本输出。
 */
function matchLink(text, i) {
  if (text[i] !== '[') return null;
  const closeLabel = text.indexOf(']', i + 1);
  if (closeLabel === -1) return null;
  if (text[closeLabel + 1] !== '(') return null;
  const closeUrl = text.indexOf(')', closeLabel + 2);
  if (closeUrl === -1) return null;
  const url = text.slice(closeLabel + 2, closeUrl).trim();
  if (url.length > 2048 || /\s/.test(url)) return null;
  if (!/^https?:\/\//i.test(url)) return null; // 其它协议（javascript: 等）→ 纯文本
  return { url, label: text.slice(i + 1, closeLabel), end: closeUrl + 1 };
}

/** 行内解析：把 text 渲染进 parent（textContent 落文本节点，绝不 HTML 解析） */
function renderInline(parent, text, depth) {
  if (depth > INLINE_MAX_DEPTH) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  const n = text.length;
  let i = 0;
  let buf = '';
  const flush = () => {
    if (buf) { parent.appendChild(document.createTextNode(buf)); buf = ''; }
  };

  while (i < n) {
    const ch = text[i];

    if (ch === '\\' && i + 1 < n && '\\`*_~[]()#'.includes(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '\n') {
      flush();
      parent.appendChild(document.createElement('br'));
      i += 1;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (text[i + run] === '`') run += 1;
      const close = text.indexOf('`'.repeat(run), i + run);
      if (close !== -1) {
        flush();
        const code = document.createElement('code');
        code.className = 'md-code';
        code.textContent = text.slice(i + run, close);
        parent.appendChild(code);
        i = close + run;
        continue;
      }
      buf += '`'.repeat(run); // 未闭合 → 字面量
      i += run;
      continue;
    }
    if (ch === '[') {
      const link = matchLink(text, i);
      if (link) {
        flush();
        const a = document.createElement('a');
        a.className = 'md-link';
        a.setAttribute('href', link.url);
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        renderInline(a, link.label, depth + 1);
        parent.appendChild(a);
        i = link.end;
        continue;
      }
    }
    if (ch === '*' || ch === '_' || ch === '~') {
      const mark = matchMark(text, i);
      if (mark) {
        flush();
        const node = document.createElement(mark.tag);
        node.className = mark.cls;
        renderInline(node, mark.content, depth + 1);
        parent.appendChild(node);
        i = mark.end;
        continue;
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
}

/* ---------------- 块级 ---------------- */

/** 拆分表格行为单元格数组（支持首尾 | 与转义 \|） */
function splitRow(line) {
  let s = String(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const out = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i += 1; continue; }
    if (s[i] === '|') { out.push(cur); cur = ''; continue; }
    cur += s[i];
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

/** |---| :---: | 分隔行？（全部单元格仅由 : 与 - 组成） */
function isTableDivider(line) {
  if (!line.includes('|')) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

function dividerAligns(line) {
  return splitRow(line).map((c) => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  });
}

const RE_HEADING = /^\s{0,3}(#{1,6})\s+(\S.*?)\s*#*\s*$/;
const RE_HR = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const RE_FENCE = /^\s{0,3}```+\s*([^\s`]*)\s*$/;
const RE_QUOTE = /^\s{0,3}>\s?(.*)$/;
const RE_UL = /^\s{0,3}([-*+])\s+(.*)$/;
const RE_OL = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;

/** 该（非空）行是否应终止段落（开启新块） */
function startsBlock(lines, i) {
  const line = lines[i];
  if (RE_HEADING.test(line) || RE_HR.test(line) || RE_FENCE.test(line) || RE_QUOTE.test(line)) return true;
  if (RE_UL.test(line) || RE_OL.test(line)) return true;
  if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) return true;
  return false;
}

function makeTable(headLine, divLine, rowLines, depth) {
  const wrap = document.createElement('div');
  wrap.className = 'md-tablewrap';
  const table = document.createElement('table');
  table.className = 'md-table';

  const aligns = dividerAligns(divLine);
  const thead = document.createElement('thead');
  const htr = document.createElement('tr');
  const heads = splitRow(headLine);
  heads.forEach((cell, ci) => {
    const th = document.createElement('th');
    if (aligns[ci]) th.style.textAlign = aligns[ci];
    renderInline(th, cell, depth + 1);
    htr.appendChild(th);
  });
  thead.appendChild(htr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const line of rowLines) {
    const tr = document.createElement('tr');
    splitRow(line).forEach((cell, ci) => {
      const td = document.createElement('td');
      if (aligns[ci]) td.style.textAlign = aligns[ci];
      renderInline(td, cell, depth + 1);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}

/** 把若干行渲染进 parent（块级循环） */
function renderBlocks(parent, lines, depth) {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) { i += 1; continue; }

    /* 围栏代码块（未闭合则吃到末尾，优雅降级） */
    const fence = RE_FENCE.exec(line);
    if (fence) {
      const lang = fence[1] || '';
      const body = [];
      i += 1;
      while (i < lines.length && !/^\s{0,3}```+\s*$/.test(lines[i])) { body.push(lines[i]); i += 1; }
      if (i < lines.length) i += 1; // 跳过闭合围栏（若有）
      const pre = document.createElement('pre');
      pre.className = 'md-pre';
      if (lang) pre.setAttribute('data-lang', lang);
      const code = document.createElement('code');
      code.className = 'md-code';
      code.textContent = body.join('\n');
      pre.appendChild(code);
      parent.appendChild(pre);
      continue;
    }

    /* 标题 */
    const h = RE_HEADING.exec(line);
    if (h) {
      const level = h[1].length;
      const node = document.createElement('h' + level);
      node.className = 'md-h md-h' + level;
      renderInline(node, h[2], depth + 1);
      parent.appendChild(node);
      i += 1;
      continue;
    }

    /* 分隔线 */
    if (RE_HR.test(line)) {
      const hr = document.createElement('hr');
      hr.className = 'md-hr';
      parent.appendChild(hr);
      i += 1;
      continue;
    }

    /* 引用（连续 > 行；内部递归，可含列表/标题等） */
    if (RE_QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && RE_QUOTE.test(lines[i])) {
        inner.push(RE_QUOTE.exec(lines[i])[1]);
        i += 1;
      }
      const quote = document.createElement('blockquote');
      quote.className = 'md-quote';
      if (depth >= BLOCK_MAX_DEPTH) {
        const p = document.createElement('p');
        p.className = 'md-p';
        renderInline(p, inner.join('\n'), INLINE_MAX_DEPTH);
        quote.appendChild(p);
      } else {
        renderBlocks(quote, inner, depth + 1);
      }
      parent.appendChild(quote);
      continue;
    }

    /* 表格：表头行 + 分隔行 + 连续数据行（流式无数据行也可只出表头） */
    if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const head = line;
      const div = lines[i + 1];
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')
        && !RE_FENCE.test(lines[i]) && !RE_HEADING.test(lines[i])) {
        rows.push(lines[i]);
        i += 1;
      }
      parent.appendChild(makeTable(head, div, rows, depth));
      continue;
    }

    /* 列表（无序 / 有序；缩进续行并入当前条目；空行后仍接列表项则视为松散列表继续） */
    const ol0 = RE_OL.exec(line);
    const ul0 = ol0 ? null : RE_UL.exec(line);
    if (ol0 || ul0) {
      const ordered = !!ol0;
      const ul = document.createElement(ordered ? 'ol' : 'ul');
      ul.className = 'md-list ' + (ordered ? 'md-list--ol' : 'md-list--ul');
      if (ordered && ol0[1] !== '1') ul.setAttribute('start', String(Number(ol0[1])));
      let item = document.createElement('li');
      item.className = 'md-li';
      renderInline(item, (ordered ? ol0[2] : ul0[2]), depth + 1);
      ul.appendChild(item);
      i += 1;
      for (;;) {
        if (i >= lines.length) break;
        if (!lines[i].trim()) {
          // 空行：下一个非空行若是同级列表项则继续（松散列表），否则结束
          let k = i;
          while (k < lines.length && !lines[k].trim()) k += 1;
          const nxt = k < lines.length ? lines[k] : '';
          if ((ordered && RE_OL.test(nxt)) || (!ordered && RE_UL.test(nxt))) { i = k; continue; }
          break;
        }
        const mOl = RE_OL.exec(lines[i]);
        const mUl = mOl ? null : RE_UL.exec(lines[i]);
        if ((ordered && mOl) || (!ordered && mUl)) {
          item = document.createElement('li');
          item.className = 'md-li';
          renderInline(item, (ordered ? mOl[2] : mUl[2]), depth + 1);
          ul.appendChild(item);
          i += 1;
          continue;
        }
        if (mOl || mUl) break; // 另一种编号体系的行（如 ul 中遇 1.）→ 结束本列表
        // 缩进续行 → 并入当前条目（首字符 '\n' 由 renderInline 转 <br> 保留换行）
        if (/^\s+\S/.test(lines[i])) {
          renderInline(item, '\n' + lines[i].trim(), depth + 1);
          i += 1;
          continue;
        }
        break;
      }
      parent.appendChild(ul);
      continue;
    }

    /* 段落：吃到空行或下一个块级起点 */
    const para = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) {
      para.push(lines[i]);
      i += 1;
    }
    const p = document.createElement('p');
    p.className = 'md-p';
    renderInline(p, para.join('\n'), depth + 1);
    parent.appendChild(p);
  }
}

/**
 * 渲染 Markdown 为 DOM。
 * @param {string} text 模型/用户文本（任意内容，全部按纯文本节点落 DOM）
 * @returns {DocumentFragment} 块级节点序列；空文本返回空 fragment
 */
export function renderMarkdown(text) {
  const frag = document.createDocumentFragment();
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return frag;
  try {
    renderBlocks(frag, src.split('\n'), 0);
  } catch (e) {
    // 兜底：解析异常整体降级为纯文本（保证流式过程永不抛错）
    frag.textContent = '';
    const p = document.createElement('p');
    p.className = 'md-p';
    p.textContent = src;
    frag.appendChild(p);
  }
  return frag;
}

export default { renderMarkdown };
