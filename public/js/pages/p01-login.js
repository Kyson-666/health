/**
 * P01 登录（bare 页，无外壳）。
 *
 * 口径（v2 §7.7 决议 1）：原型是「管理密码 + 任一家庭成员姓名」双重验证，实现改为账号制：
 *   用户名 + 密码 → POST /api/auth/login（成功写 store + 跳 #/overview）。
 *   首次启动（GET /api/auth/status 的 needSetup = true）→ 同一表单切换为「初始化 owner」模式（POST /api/auth/setup）。
 *
 * 门禁要点：
 *   - 唯一热区是标题容器 [912,269,40,29]（不是登录按钮）→ 标题容器绑定 click 触发同一提交 handler。
 *   - 两个 input 必须带 name="username" / name="password"（impl.js prefill 依赖）。
 *   - 错误条 [912,509,336,32] 常驻渲染但无错误时 hidden（不显示空红条）；有错误时显示图标与文案。
 *   - subtitle / hint 说明小字仅 needSetup（初始化）模式渲染，登录模式不渲染。
 *   - 阴影副本是真实绝对定位 div + filter:blur（box-shadow 不会被采集为块）。
 */
import { el } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import { auth as authApi } from '../api.js';
import store from '../store.js';

const PLUS_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none">'
  + '<path d="M7.25 2.75h1.5v4.5h4.5v1.5h-4.5v4.5h-1.5v-4.5h-4.5v-1.5h4.5v-4.5Z" fill="#fff"/></svg>';

const ERR_SVG = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none">'
  + '<circle cx="7" cy="7" r="7" fill="currentColor"/>'
  + '<path d="M7 3.4v4.4" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>'
  + '<circle cx="7" cy="10.2" r="0.9" fill="#fff"/></svg>';

const FEATS = [
  ['数据不出家门', 'SQLite + 本地文件，备份一个目录就是全部'],
  ['AI 读懂报告', '逐字转录 + 指标抽取，人工核对后入库'],
  ['搜得到也溯源', '每个数值可定位到原件第几页'],
];

const HINT_SETUP = '密码至少 8 位；初始化完成后用该账号登录';

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p01-login'));
  if (ctx.setTitle) ctx.setTitle('登录');

  let needSetup = false;
  try {
    const st = await authApi.status();
    needSetup = !!(st && st.needSetup);
  } catch (e) {
    console.warn('[p01] auth/status 失败：', e && e.message);
  }

  /* ---------------- 左半（品牌区） ---------------- */
  const logo = el('div', { class: 'p01__logo' }, [
    el('span', { class: 'p01__logo-icon', 'aria-hidden': 'true', html: PLUS_SVG }),
    el('span', { class: 'p01__logo-text', text: '家庭健康档案' }),
  ]);

  const h1 = el('h1', { class: 'p01__h1' }, [
    el('span', { text: '一家人的报告、指标与费用，' }),
    el('br'),
    el('span', { text: '存放在自己的服务器上。' }),
  ]);

  const sub = el('p', { class: 'p01__sub', text: '上传 PDF 自动识别归档 · 全文检索 · 指标趋势 · 原件永久留存' });

  const feats = el('ul', { class: 'p01__feats' }, FEATS.map(([n, d]) => el('li', { class: 'p01__ft' }, [
    el('span', { class: 'p01__dot', 'aria-hidden': 'true' }),
    el('div', { class: 'p01__fc' }, [
      el('div', { class: 'p01__fn', text: n }),
      el('div', { class: 'p01__fd', text: d }),
    ]),
  ])));

  const brand = el('div', { class: 'p01__brand' }, [
    el('div', { class: 'p01__inner' }, [logo, h1, sub, feats]),
  ]);

  /* ---------------- 右半（表单卡） ---------------- */
  const title = el('div', {
    class: 'p01__title', role: 'button', tabindex: '0',
    text: needSetup ? '初始化' : '登录',
  });
  /* subtitle 仅初始化模式渲染（登录模式下删除对用户无用的说明小字） */
  const subtitle = needSetup
    ? el('div', { class: 'p01__subtitle', text: '首次启动：创建管理员（owner）账号' })
    : null;

  const userInput = el('input', {
    class: 'p01__input', name: 'username', type: 'text',
    autocomplete: 'username', placeholder: '如：kyson', spellcheck: 'false',
  });
  const passInput = el('input', {
    class: 'p01__input', name: 'password', type: 'password',
    autocomplete: 'current-password', placeholder: '请输入密码',
  });

  const f1 = el('label', { class: 'p01__field' }, [
    el('span', { class: 'p01__label', text: '用户名' }),
    userInput,
  ]);
  const f2 = el('label', { class: 'p01__field p01__field--2' }, [
    el('span', { class: 'p01__label', text: '密码' }),
    passInput,
  ]);

  const errIcon = el('span', { class: 'p01__err-icon', 'aria-hidden': 'true', html: ERR_SVG });
  errIcon.hidden = true;
  const errText = el('span', { class: 'p01__err-text', text: '' });
  const errBar = el('div', { class: 'p01__err', role: 'alert', hidden: true }, [errIcon, errText]);

  const submitBtn = el('button', { class: 'p01__submit', type: 'button' }, [
    el('span', { class: 'p01__submit-label', text: needSetup ? '创建账号' : '登 录' }),
  ]);

  /* hint 仅初始化模式渲染（登录模式删除「忘记密码 / seed-demo」说明小字） */
  const hint = needSetup ? el('div', { class: 'p01__hint', text: HINT_SETUP }) : null;

  const card = el('div', { class: 'p01__card' }, [title, subtitle, f1, f2, errBar, submitBtn, hint]);
  const shadow = el('div', { class: 'p01__shadow', 'aria-hidden': 'true' });
  const formWrap = el('div', { class: 'p01__form-wrap' }, [shadow, card]);
  const side = el('div', { class: 'p01__side' }, [formWrap]);

  const root = el('div', { class: 'p01' }, [brand, side]);

  /* ---------------- 交互 ---------------- */
  let busy = false;

  function showError(msg) {
    errText.textContent = String(msg || '');
    errIcon.hidden = !msg;
    errBar.hidden = !msg;
  }

  async function submit() {
    if (busy) return;
    const username = String(userInput.value || '').trim();
    const password = String(passInput.value || '');
    if (!username || !password) {
      showError('请输入用户名与密码');
      return;
    }
    busy = true;
    showError('');
    submitBtn.disabled = true;
    try {
      const r = needSetup
        ? await authApi.setup({ username, password, display_name: username })
        : await authApi.login(username, password);
      /* 安全关键：先 reset 清掉「上一账号」（可能是 owner）残留的 user / memberIds / perms，
         再写入新账号并强制重新拉取 /api/auth/me，确保 store 里的 perms 属于当前会话 */
      store.reset();
      const user = (r && r.user) || null;
      if (user) store.setUser(user);
      try { await store.loadMe({ force: true }); } catch (e) {
        console.warn('[p01] 登录后拉取权限快照失败：', e && e.message);
      }
      busy = false;
      submitBtn.disabled = false;
      ctx.navigate('#/overview');
    } catch (e) {
      busy = false;
      submitBtn.disabled = false;
      showError((e && e.message) || '登录失败，请稍后重试');
    }
  }

  // 唯一热区：标题容器 → 触发表单提交（与按钮同一 handler）
  title.addEventListener('click', submit);
  title.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); submit(); }
  });
  submitBtn.addEventListener('click', submit);
  for (const input of [userInput, passInput]) {
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  }

  return root;
}

export default { render };
