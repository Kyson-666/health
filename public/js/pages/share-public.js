/**
 * 公开分享页（#/share/:token，bare 无外壳，免登录）—— M3-4 新增路由，无像素基线 → 自由版式（居中卡片，风格与 P01 右半一致）。
 *
 * 口径（m3-3-4 设计决议 §10）：
 *   - 免登录；GET /api/public/shares/:token → meta 或 {needPassword:true}。
 *   - 需密码 → 密码输入框 + POST /api/public/shares/:token {password} 解锁（30 分钟 Cookie）→ 重新取 meta。
 *   - 410（过期 / 撤销 / 超限）→ 可见错误态；404 → 分享不存在；429 → 限速提示。
 *   - 显示：标题 / 日期 / 机构 / 成员名 / 附件列表（名称 / 大小 / 页数 / sha256 前 8 位）/ 有效期。
 *   - allow_download=true → 下载按钮（publicShares.fileUrl）；false → 仅展示清单（不允许下载）。
 *   - **不注册 401 处理器**（公开接口用 publicRoute，且 main.js 的全局处理器对 #/share/ 不做跳转）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { publicShares } from '../api.js';
import { bytes, date } from '../format.js';

const DASH = '—';
const RES_LABEL = { record: '病历与报告', file: '原件附件', policy: '电子保单' };

function logoEl() {
  const span = el('span', { class: 'sp-logo__icon', 'aria-hidden': 'true' });
  span.innerHTML = '<svg width="12" height="12" viewBox="0 0 11 11" fill="none">'
    + '<path d="M4.4 1.2h2.2v3.2h3.2v2.2H6.6v3.2H4.4V6.6H1.2V4.4h3.2V1.2Z" fill="#fff"/></svg>';
  return el('div', { class: 'sp-logo' }, [span, el('span', { class: 'sp-logo__t', text: '家庭健康档案' })]);
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('share-public'));
  if (typeof ctx.setTitle === 'function') ctx.setTitle('分享查看');

  const token = String((ctx.params && ctx.params.token) || '');
  const root = el('div', { class: 'sp' });
  const state = { meta: null, error: '', status: 0 };

  async function fetchMeta() {
    try {
      const r = await publicShares.meta(token);
      state.meta = r || null;
      state.error = '';
      state.status = 0;
    } catch (e) {
      state.meta = null;
      state.status = Number(e && e.status) || 0;
      state.error = (e && e.message) || '分享加载失败';
      console.warn('[share] 元信息加载失败：', state.status, state.error);
    }
  }

  function errorText() {
    const s = state.status;
    if (s === 410) return { t: '分享已失效', d: state.error || '该分享已过期、被撤销或访问次数已达上限。' };
    if (s === 404) return { t: '分享不存在', d: '链接可能不完整或分享已被删除。' };
    if (s === 429) return { t: '访问过于频繁', d: state.error || '请稍后一分钟再试。' };
    if (s === 0) return { t: '无法连接服务器', d: state.error || '请检查网络或稍后重试。' };
    return { t: '无法打开分享', d: state.error || `请求失败（HTTP ${s}）` };
  }

  /* ---------------- 密码解锁 ---------------- */

  function paintPassword() {
    const pwIn = el('input', {
      class: 'sp-input', type: 'password', name: 'share_password',
      placeholder: '请输入分享密码', autocomplete: 'off',
    });
    const err = el('div', { class: 'sp-err', text: '' });
    const btn = el('button', { class: 'sp-btn', type: 'button', text: '解锁查看' });
    let busy = false;

    const submit = async () => {
      if (busy) return;
      const pw = String(pwIn.value || '');
      if (!pw) { err.textContent = '请输入访问密码'; pwIn.focus(); return; }
      busy = true;
      btn.disabled = true;
      err.textContent = '';
      try {
        await publicShares.unlock(token, pw);
        await fetchMeta();
        paint();
      } catch (e) {
        err.textContent = (e && e.message) || '密码校验失败';
        btn.disabled = false;
        busy = false;
        pwIn.focus();
      }
    };
    btn.addEventListener('click', submit);
    pwIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });

    const card = el('div', { class: 'sp-card' }, [
      el('div', { class: 'sp-h1', text: '该分享需要访问密码' }),
      el('div', { class: 'sp-d', text: '请输入创建者提供的分享密码；验证通过后 30 分钟内无需重复输入。' }),
      el('label', { class: 'sp-field' }, [el('span', { class: 'sp-label', text: '分享密码' }), pwIn]),
      err,
      btn,
    ]);
    root.textContent = '';
    root.appendChild(el('div', { class: 'sp-wrap' }, [logoEl(), card]));
    try { pwIn.focus(); } catch { /* 忽略 */ }
  }

  /* ---------------- 内容 ---------------- */

  function paintMeta() {
    const m = state.meta || {};
    const files = Array.isArray(m.files) ? m.files : [];
    const allow = !!m.allow_download;

    const rows = [
      ['标题', m.title || DASH],
      ['日期', date(m.date) || DASH],
      ['机构', m.organization || DASH],
      ['成员', m.member_name || DASH],
    ];

    const metaBox = el('div', { class: 'sp-meta' });
    for (const [k, v] of rows) {
      metaBox.appendChild(el('div', { class: 'sp-mrow' }, [
        el('span', { class: 'sp-mk', text: k }),
        el('span', { class: 'sp-mv', text: String(v) }),
      ]));
    }

    const fileBox = el('div', { class: 'sp-files' });
    if (!files.length) {
      fileBox.appendChild(el('div', { class: 'sp-d', text: '该分享未附带原件。' }));
    }
    for (const f of files) {
      const left = el('div', { class: 'sp-fleft' }, [
        el('div', { class: 'sp-fname', text: f.name || '未命名附件', title: f.name || '' }),
        el('div', {
          class: 'sp-fsub',
          text: [
            bytes(f.size),
            f.page_count ? `${f.page_count} 页` : '',
            `SHA-256 ${String(f.sha256_prefix || '').slice(0, 8) || DASH}`,
          ].filter(Boolean).join(' · '),
        }),
      ]);
      const row = el('div', { class: 'sp-frow' }, [left]);
      if (allow) {
        const a = el('a', {
          class: 'sp-dl',
          href: publicShares.fileUrl(token, f.id, { download: true }),
          download: f.name || '',
          text: '下载原件',
        });
        row.appendChild(a);
      }
      fileBox.appendChild(row);
    }

    const card = el('div', { class: 'sp-card' }, [
      el('div', { class: 'sp-tag', text: RES_LABEL[m.resource_type] || '分享内容' }),
      el('div', { class: 'sp-h1', text: m.title || DASH, title: m.title || '' }),
      metaBox,
      el('div', { class: 'sp-sec', text: `附件（${files.length}）` }),
      fileBox,
      el('div', { class: 'sp-foot' }, [
        el('span', { text: `有效期至 ${m.expires_at || DASH}` }),
        el('span', { text: allow ? '允许下载原件' : '仅在线查看（不允许下载原件）' }),
      ]),
      el('div', { class: 'sp-tip', text: '本页仅展示被分享的最小必要信息，不包含其它档案内容。' }),
    ]);

    root.textContent = '';
    root.appendChild(el('div', { class: 'sp-wrap' }, [logoEl(), card]));
  }

  function paintError() {
    const { t, d } = errorText();
    root.textContent = '';
    root.appendChild(el('div', { class: 'sp-wrap' }, [
      logoEl(),
      el('div', { class: 'sp-card sp-card--err' }, [
        el('div', { class: 'sp-h1', text: t }),
        el('div', { class: 'sp-d', text: d }),
      ]),
    ]));
  }

  function paint() {
    if (state.error) { paintError(); return; }
    if (!state.meta) { paintError(); return; }
    if (state.meta.needPassword) { paintPassword(); return; }
    paintMeta();
  }

  await fetchMeta();
  paint();
  return root;
}

export default { render };
