/**
 * 移动端登录（#/login，bare 路由，免登录，无 tabbar）。
 *
 * 与桌面 P01 逐项对齐（内容 / 字段顺序 / 文案 / 错误行为 / needSetup 初始化流程）：
 *   - 标题「登录」/ needSetup 时「初始化」；subtitle / hint 仅初始化模式渲染；
 *   - 字段顺序 **用户名 → 密码**（input[name=username] / input[name=password]），
 *     placeholder「如：kyson」「请输入密码」；
 *   - 错误条 role=alert 常驻 DOM 但初始 hidden（不出现空红条）；
 *   - 提交：needSetup → authApi.setup({username, password, display_name: username})，
 *     否则 authApi.login(username, password)；成功后 store.reset() → setUser(user)
 *     → loadMe({force:true})（失败仅 warn）→ #/overview；
 *   - 错误只显示在错误条内（后端文案），不 console.error，保持可重试。
 * 视觉：移动 390×844 纵向布局（品牌区 + 表单卡），色板/控件风格与桌面 P01 一致。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { auth as authApi } from '../../api.js';
import store from '../../store.js';
import { mIcon } from '../../components/m-icons.js';

const FEATS = [
  ['lock', '数据不出家门', 'SQLite + 本地文件，备份一个目录就是全部'],
  ['ai', 'AI 读懂报告', '逐字转录 + 指标抽取，人工核对后入库'],
  ['search', '搜得到也溯源', '每个数值可定位到原件第几页'],
];

const HINT_SETUP = '密码至少 8 位；初始化完成后用该账号登录';

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-login.css');
  if (ctx && typeof ctx.setTitle === 'function') ctx.setTitle('登录');

  let needSetup = false;
  try {
    const st = await authApi.status();
    needSetup = !!(st && st.needSetup);
  } catch (e) {
    console.warn('[m-login] auth/status 失败：', e && e.message);
  }

  function goto(hash) {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  const root = el('div', { class: 'm-login' });

  /* ---------------- 品牌区（同桌面 P01 左半内容） ---------------- */
  const brand = el('div', { class: 'mlg-brand' }, [
    el('div', { class: 'mlg-logo' }, [
      mIcon('plus', 'mlg-logo__ico'),
      el('span', { class: 'mlg-logo__t', text: '家庭健康档案' }),
    ]),
    el('h1', { class: 'mlg-h1', text: '一家人的报告、指标与费用，存放在自己的服务器上。' }),
    el('p', { class: 'mlg-sub', text: '上传 PDF 自动识别归档 · 全文检索 · 指标趋势 · 原件永久留存' }),
    el('ul', { class: 'mlg-feats' }, FEATS.map(([ico, n, d]) => el('li', { class: 'mlg-ft' }, [
      el('span', { class: 'mlg-ft__dot' }, [mIcon(ico, 'mlg-ft__ico')]),
      el('span', { class: 'mlg-ft__c' }, [
        el('span', { class: 'mlg-ft__n', text: n }),
        el('span', { class: 'mlg-ft__d', text: d }),
      ]),
    ]))),
  ]);
  root.appendChild(brand);

  /* ---------------- 表单卡（字段顺序：用户名 → 密码） ---------------- */
  const title = el('div', {
    class: 'mlg-title', role: 'button', tabindex: '0',
    text: needSetup ? '初始化' : '登录',
  });
  /* subtitle / hint 仅初始化模式渲染（登录模式不出现说明小字） */
  const subtitle = needSetup
    ? el('div', { class: 'mlg-subtitle', text: '首次启动：创建管理员（owner）账号' })
    : null;

  const userInput = el('input', {
    class: 'mlg-input', id: 'mlg-username', name: 'username', type: 'text',
    autocomplete: 'username', placeholder: '如：kyson', spellcheck: 'false',
  });
  const passInput = el('input', {
    class: 'mlg-input', id: 'mlg-password', name: 'password', type: 'password',
    autocomplete: 'current-password', placeholder: '请输入密码',
  });

  const f1 = el('label', { class: 'mlg-field', for: 'mlg-username' }, [
    el('span', { class: 'mlg-label', text: '用户名' }),
    userInput,
  ]);
  const f2 = el('label', { class: 'mlg-field', for: 'mlg-password' }, [
    el('span', { class: 'mlg-label', text: '密码' }),
    passInput,
  ]);

  const errIcon = mIcon('info', 'mlg-err__ico');
  errIcon.hidden = true;
  const errText = el('span', { class: 'mlg-err__t', text: '' });
  const errBar = el('div', { class: 'mlg-err', role: 'alert', hidden: true }, [errIcon, errText]);

  const submitBtn = el('button', { class: 'mlg-btn', type: 'button' }, [
    el('span', { class: 'mlg-btn__t', text: needSetup ? '创建账号' : '登 录' }),
  ]);

  const hint = needSetup ? el('div', { class: 'mlg-hint', text: HINT_SETUP }) : null;

  const card = el('div', { class: 'mlg-card' }, [title, subtitle, f1, f2, errBar, submitBtn, hint]);
  root.appendChild(el('div', { class: 'mlg-wrap' }, [card]));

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
      /* 安全关键：先 reset 清掉「上一账号」残留的 user / memberIds / perms，
         再写入新账号并强制重新拉取 /api/auth/me，确保 store 里的 perms 属于当前会话 */
      store.reset();
      const user = (r && r.user) || null;
      if (user) store.setUser(user);
      try {
        await store.loadMe({ force: true });
      } catch (e) {
        console.warn('[m-login] 登录后拉取权限快照失败：', e && e.message);
      }
      busy = false;
      submitBtn.disabled = false;
      goto('#/overview');
    } catch (e) {
      busy = false;
      submitBtn.disabled = false;
      showError((e && e.message) || '登录失败，请稍后重试');
    }
  }

  // 与桌面 P01 一致：标题容器绑定同一提交 handler
  title.addEventListener('click', submit);
  title.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); submit(); }
  });
  submitBtn.addEventListener('click', submit);
  for (const input of [userInput, passInput]) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
  }

  return root;
}

export default { render };
