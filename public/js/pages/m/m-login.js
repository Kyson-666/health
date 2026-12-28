/**
 * P18i-2 移动端登录（#/login，bare 路由，免登录，无 tabbar）。
 *
 * 几何（bare 路由由 main.js 的 renderBare 挂到 .app-bare，无 .m-shell / 无状态栏占位）：
 *   根元素自带整屏背景块 [0,0,390,844] bg canvas（基线 BIG 门禁块）；本页 CSS 直接使用基线绝对坐标。
 *   logo 36×36 r10 brand @28,60；两输入框 334×46 r10 白底 @28,176 / @28,259；
 *   登录按钮 334×48 r12 brand @28,319。
 * 表单：input[name=username]（成员姓名）/ input[name=password]（管理密码）——与桌面 P01 一致。
 * 提交：api.auth.login → store.setUser(user) → ctx.navigate('#/overview')；失败就地显示错误文案 + toast，不 console.error。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import { auth as authApi } from '../../api.js';
import store from '../../store.js';
import { toastError } from '../../components/toast.js';

function logoSvg() {
  const s = el('span', { class: 'mlg-logo__ico', 'aria-hidden': 'true' });
  s.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none">'
    + '<path d="M10 17.2S3.2 13 3.2 7.9A3.9 3.9 0 0 1 10 5.4a3.9 3.9 0 0 1 6.8 2.5c0 5.1-6.8 9.3-6.8 9.3Z" fill="#fff"/>'
    + '<path d="M7.2 10.2h1.9l1 1.9 1.3-3.4 1 1.5h1.4" stroke="#0E7490" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return s;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-login.css');

  const root = el('div', { class: 'm-login' });
  root.style.width = '390px';
  root.style.height = '844px';

  function goto(hash) {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  /* logo [28,60,36,36] r10 brand */
  root.appendChild(el('div', { class: 'mlg-logo', 'data-name': 'logo' }, [logoSvg()]));
  root.appendChild(el('div', { class: 'mlg-title', text: '家庭健康档案' }));
  root.appendChild(el('div', { class: 'mlg-sub', text: '数据存放在你自己的服务器' }));

  /* 管理密码 */
  root.appendChild(el('label', { class: 'mlg-label mlg-label--pw', for: 'mlg-password', text: '管理密码' }));
  const pwIn = el('input', {
    class: 'mlg-input mlg-input--pw', id: 'mlg-password', name: 'password', type: 'password',
    autocomplete: 'current-password', placeholder: '请输入管理密码', 'aria-label': '管理密码',
  });
  root.appendChild(pwIn);

  /* 成员姓名 */
  root.appendChild(el('label', { class: 'mlg-label mlg-label--un', for: 'mlg-username', text: '成员姓名（任一成员完整姓名）' }));
  const unIn = el('input', {
    class: 'mlg-input mlg-input--un', id: 'mlg-username', name: 'username', type: 'text',
    autocomplete: 'username', placeholder: '如：郑建东', 'aria-label': '成员姓名',
  });
  root.appendChild(unIn);

  /* 登录按钮 [28,319,334,48] r12 brand */
  const btn = el('button', { class: 'mlg-btn', type: 'button' }, [
    el('span', { class: 'mlg-btn__t', text: '登 录' }),
  ]);
  root.appendChild(btn);

  const err = el('div', { class: 'mlg-err', role: 'alert', text: '' });
  root.appendChild(err);
  const foot = el('div', {
    class: 'mlg-foot',
    text: '双重验证保护健康数据；连续 5 次错误将锁定 15 分钟',
  });
  root.appendChild(foot);

  function setError(msg) {
    err.textContent = msg || '';
    root.classList.toggle('is-error', !!msg);
  }

  let busy = false;
  async function submit() {
    if (busy) return;
    const username = String(unIn.value || '').trim();
    const password = String(pwIn.value || '');
    if (!password) { setError('请输入管理密码'); try { pwIn.focus(); } catch { /* 忽略 */ } return; }
    if (!username) { setError('请输入任一成员的完整姓名'); try { unIn.focus(); } catch { /* 忽略 */ } return; }

    busy = true;
    btn.disabled = true;
    btn.classList.add('is-busy');
    const label = btn.querySelector('.mlg-btn__t');
    if (label) label.textContent = '登 录中…';
    setError('');

    try {
      const r = await authApi.login(username, password);
      const user = (r && r.user) || null;
      if (user) store.setUser(user);
      busy = false;
      goto('#/overview');
    } catch (e) {
      busy = false;
      btn.disabled = false;
      btn.classList.remove('is-busy');
      if (label) label.textContent = '登 录';
      const msg = (e && e.message) || '登录失败，请检查密码与姓名';
      setError(msg);
      toastError(`登录失败：${msg}`);
    }
  }

  btn.addEventListener('click', submit);
  [pwIn, unIn].forEach((inp) => {
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
  });

  return root;
}

export default { render };
