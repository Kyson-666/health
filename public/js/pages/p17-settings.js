/**
 * P17 设置（#/settings）。
 * 几何：内容区左上角 (264,85)；根元素 1152×791（本地 = 屏幕 −(264,85)）。
 *
 * 口径（m3-3-4 设计决议 §9 + v2 §7.7 决议 2）：
 *   - 左 AI 卡 [264,85,796,356] r10（BIG）：head y99（标题 13px/700 + 「测试连接」110×26 r6 bg-chip @934）；
 *     6 个 fld y135/177/219/261/303/345（步进 42，h32）：label 12px muted @280 + input 622×32 r6 bg-subtle @422
 *     （服务商 / 接口地址 / 识别模型（视觉）/ 抽取模型（文本）/ 问诊模型（文本）/ API Key 密码框，可输入替换与清除）；
 *     抽取模型必须单独可填：后端 provider 无内置默认模型，ai_extract_model 为空时
 *     POST /api/ai/jobs/:id/extract 直接 400「未配置抽取模型 ID」（src/ai/provider.js:111 ensureModel）。
 *     脱敏开关行 [280,387,764,40] r8 bg-head（BIG）：toggle 36×20 @292,397 + 文案 11px @338,401。
 *   - 左字典卡 [264,455,796,421] r10（BIG）：head y469 + 「+ 添加指标」73×28 r6 brand @971
 *     （写入口含行内编辑/删除按角色隐藏：后端 manage_ai_indicators = owner/admin，同 p09）；
 *     thead [280,507,764,30] bg-head（BIG）；行 h34（tr 无 bg 不入门禁）+ 列表内部纵向滚动（h326，底 417）。
 *   - 右三卡：备份 340×181 @1076,85、安全 340×155 @1076,280、关于 340×427 @1076,449（bg-head），全 BIG。
 *     备份卡：一键完整备份（ZIP）308×38 r8 brand @1092,128 + 说明 + 导出 JSON / CSV。
 *     安全卡 4 行：登录密码 / **账号与权限（原「二次验证」行，v2 §7.7 决议 2）→ 「N 个账号 · 管理 ›」→ #/settings/accounts**
 *       / 登录失败锁定 / HTTPS。
 *     关于卡：版本 / 许可 / 免责声明。
 *   - 数据：GET /api/ai/config、/api/settings、/api/indicators、/api/users、/api/files、/api/costs。
 *   - 「测试连接」→ POST /api/ai/test（AI 不可达 → 可见失败提示，不报错）。
 *     响应带 missing_models（库内未填写的模型用途中文名）时改为 toastWarn「连接正常，但尚未填写：…」，
 *     不再只显示「已连通」（历史问题：测试通过但抽取 400「未配置抽取模型」）。
 *     测试连接 / 脱敏开关均按角色控制：POST /api/ai/test 与 PUT /api/ai/config = manage_ai_indicators
 *     （src/routes/ai.js:513/467，仅 owner/admin），非授权角色两控件 disabled（CSS 有可见禁用态）并带说明 title，
 *     不再出现「可点击 → 403」。
 *   - 无 action 热区（侧栏 10 个 nav 由外壳提供）。
 */
import { el, APP_VERSION } from '../env.js';
import { loadPageCss, pageCssFor } from '../css.js';
import {
  ai as aiApi, settings as settingsApi, indicators as indicatorsApi,
  users as usersApi, files as filesApi, costs as costsApi,
  backup as backupApi, exportData, downloadBlob, auth as authApi,
} from '../api.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toastOk, toastError, toastWarn } from '../components/toast.js';
import { bytes, date, numTrim } from '../format.js';
import store from '../store.js';

const DASH = '—';
const FAILED_HTTPS_TEXT = '未配置（建议仅内网使用）';

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseAliases(raw) {
  try {
    const v = JSON.parse(String(raw || '[]'));
    return Array.isArray(v) ? v.map((x) => String(x)) : [];
  } catch {
    return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  }
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, setTitle?:Function, role?:string}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss(pageCssFor('p17-settings'));

  const root = el('div', { class: 'p17' });

  /**
   * 指标字典写入口可见性：后端 POST/PUT/DELETE /api/indicators 均为
   * acl.requireCap('manage_ai_indicators')（src/routes/lab.js:270/304/323，仅 owner / admin），
   * 非授权角色隐藏「+ 添加指标」与行内「编辑 / 删除」，口径同 p09-indicators.js canManageIndicators。
   */
  const role = (ctx && (ctx.role || (ctx.user && ctx.user.role))) || '';
  const canManageIndicators = role === 'owner' || role === 'admin';

  const state = {
    cfg: null,
    cfgError: '',
    settings: {},
    indicators: [],
    users: null,
    files: [],
    costs: [],
    testLabel: '测试连接',
  };

  function goto(hash) {
    if (typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  /* ---------------- 数据 ---------------- */

  async function loadAll() {
    // 必然 403 的请求不发（消除浏览器资源错误日志；行为与 catch 降级完全一致）：
    //   GET /api/ai/config = manage_ai_indicators（src/routes/ai.js:459，仅 owner/admin，同 canManageIndicators）
    //   GET /api.users     = manage_users（src/routes/users.js:28，仅 owner）
    const [cfgR, stR, indR, usrR, fileR, costR] = await Promise.all([
      canManageIndicators
        ? aiApi.config().then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e }))
        : Promise.resolve({ ok: false, quiet: true, e: { message: '仅 owner / admin 可查看 AI 配置' } }),
      settingsApi.get().catch(() => ({ settings: {} })),
      indicatorsApi.list().catch(() => []),
      role === 'owner' ? usersApi.list().catch(() => null) : Promise.resolve(null),
      filesApi.list({ limit: 1000 }).catch(() => []),
      costsApi.list({ limit: 1000 }).catch(() => []),
    ]);
    if (cfgR.ok) { state.cfg = cfgR.r || null; state.cfgError = ''; }
    else {
      state.cfg = null;
      state.cfgError = (cfgR.e && cfgR.e.message) || '无法读取 AI 配置';
      if (!cfgR.quiet) console.warn('[p17] ai/config 失败：', state.cfgError);
    }
    state.settings = (stR && stR.settings) || {};
    state.indicators = Array.isArray(indR) ? indR : [];
    state.users = Array.isArray(usrR) ? usrR : null;
    state.files = Array.isArray(fileR) ? fileR : [];
    state.costs = Array.isArray(costR) ? costR : [];
  }

  /* ---------------- AI 卡交互 ---------------- */

  let testBtnEl = null;
  let testLabelEl = null;
  let toggleEl = null;
  let toggleTextEl = null;

  function paintAiState() {
    if (testLabelEl) testLabelEl.textContent = state.testLabel;
    const on = !!(state.cfg && state.cfg.desensitize);
    if (toggleEl) {
      toggleEl.classList.toggle('is-on', on);
      toggleEl.setAttribute('aria-checked', String(on));
    }
    if (toggleTextEl) {
      // 非 owner/admin 不发 GET /api/ai/config（必 403），脱敏状态未知：不显示「已开启/已关闭」误导，只说明权限
      toggleTextEl.textContent = canManageIndicators
        ? `发送前脱敏（姓名/证件/电话/地址自动替换）—— ${on ? '已开启' : '已关闭'}`
        : '发送前脱敏（姓名/证件/电话/地址自动替换）—— 仅 owner / admin 可查看与修改';
    }
  }

  async function testConnection() {
    if (!canManageIndicators) return; // 双保险：按钮已禁用，防程序化触发吃 403
    if (testBtnEl && testBtnEl.disabled) return;
    if (testBtnEl) { testBtnEl.disabled = true; testBtnEl.title = ''; }
    state.testLabel = '测试中…';
    paintAiState();
    try {
      const r = await aiApi.test({});
      state.testLabel = '测试连接 ✓ 已连通';
      paintAiState();
      // 连通 ≠ 三个用途都能用：provider 无内置默认模型，缺失项显式提示，避免「测试成功但识别 400」
      const missing = (r && Array.isArray(r.missing_models)) ? r.missing_models : [];
      if (missing.length) toastWarn(`连接正常，但尚未填写：${missing.join('、')}`);
      else toastOk('AI 服务已连通');
    } catch (e) {
      const msg = (e && e.message) || '无法连接 AI 服务';
      console.warn('[p17] AI 连通性测试失败：', msg);
      state.testLabel = '测试连接 ✗ 未连通';
      if (testBtnEl) testBtnEl.title = msg;
      paintAiState();
      toastError(`测试连接失败：${msg}`);
    } finally {
      if (testBtnEl) testBtnEl.disabled = false;
    }
  }

  async function patchConfig(patch) {
    try {
      const r = await aiApi.updateConfig(patch);
      state.cfg = r || state.cfg;
      return true;
    } catch (e) {
      console.warn('[p17] AI 配置保存失败：', e && e.message);
      toastError((e && e.message) || '保存失败');
      return false;
    }
  }

  async function toggleDesensitize() {
    if (!canManageIndicators) return; // 双保险：开关已禁用，防程序化触发吃 403
    if (!state.cfg) { toastWarn('AI 配置不可用'); return; }
    const next = !state.cfg.desensitize;
    const ok = await patchConfig({ desensitize: next });
    if (ok) {
      paintAiState();
      toastOk(next ? '发送前脱敏已开启' : '发送前脱敏已关闭');
    }
  }

  /* ---------------- 指标字典 CRUD ---------------- */

  function openIndicatorModal(ind) {
    const isNew = !ind;
    const nameIn = el('input', { class: 'fh-input', type: 'text', name: 'name_std', value: ind ? ind.name_std : '', placeholder: '标准名（必填）' });
    const aliasIn = el('input', { class: 'fh-input', type: 'text', name: 'aliases', value: ind ? parseAliases(ind.aliases).join(', ') : '', placeholder: '别名，逗号分隔' });
    const unitIn = el('input', { class: 'fh-input', type: 'text', name: 'unit_default', value: ind ? (ind.unit_default || '') : '', placeholder: '如 μmol/L' });
    const grpIn = el('input', { class: 'fh-input', type: 'text', name: 'grp', value: ind ? (ind.grp || '') : '', placeholder: '如 生化 / 血常规' });
    const refIn = el('input', { class: 'fh-input', type: 'text', name: 'ref_template', value: ind ? (ind.ref_template || '') : '', placeholder: '如 208-428' });
    const err = el('div', { class: 'fh-error', text: '' });

    const body = el('div', { class: 'p17-form' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '标准名' }), nameIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '别名（逗号分隔）' }), aliasIn]),
      el('div', { class: 'p17-form__row' }, [
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '默认单位' }), unitIn]),
        el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '分组' }), grpIn]),
      ]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '参考范围模板' }), refIn]),
      err,
    ]);
    const okBtn = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: isNew ? '添加指标' : `编辑指标 · ${ind.name_std}`,
      body,
      width: 460,
      foot: el('div', { style: { display: 'contents' } }, [cancel, okBtn]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      const nameStd = String(nameIn.value || '').trim();
      if (!nameStd) { err.textContent = '请填写标准名'; nameIn.focus(); return; }
      const aliases = String(aliasIn.value || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      const payload = {
        name_std: nameStd,
        aliases: JSON.stringify(aliases),
        unit_default: String(unitIn.value || '').trim(),
        grp: String(grpIn.value || '').trim(),
        ref_template: String(refIn.value || '').trim(),
      };
      busy = true;
      okBtn.disabled = true;
      err.textContent = '';
      try {
        if (isNew) await indicatorsApi.create(payload);
        else await indicatorsApi.update(ind.id, payload);
        modal.close('ok');
        toastOk(isNew ? '指标已添加' : '指标已更新');
        state.indicators = await indicatorsApi.list().catch(() => state.indicators);
        paint();
      } catch (e) {
        err.textContent = (e && e.message) || '保存失败';
        okBtn.disabled = false;
        busy = false;
      }
    };
    okBtn.addEventListener('click', submit);
  }

  async function removeIndicator(ind) {
    const yes = await confirmModal({
      title: '删除指标',
      message: `确认删除指标「${ind.name_std}」？已录入的读数不会被删除，但会失去字典归属。`,
      okText: '删除',
      danger: true,
    });
    if (!yes) return;
    try {
      await indicatorsApi.remove(ind.id);
      toastOk('指标已删除');
      state.indicators = await indicatorsApi.list().catch(() => state.indicators);
      paint();
    } catch (e) {
      console.warn('[p17] 删除指标失败：', e && e.message);
      toastError((e && e.message) || '删除失败');
    }
  }

  /* ---------------- 修改密码 ---------------- */

  function openPasswordModal() {
    const oldIn = el('input', { class: 'fh-input', type: 'password', autocomplete: 'current-password', placeholder: '当前密码' });
    const newIn = el('input', { class: 'fh-input', type: 'password', autocomplete: 'new-password', placeholder: '新密码（8-128 位）' });
    const confIn = el('input', { class: 'fh-input', type: 'password', autocomplete: 'new-password', placeholder: '确认新密码' });
    const err = el('div', { class: 'fh-error', text: '' });

    const body = el('div', { class: 'p17-form' }, [
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '当前密码' }), oldIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '新密码' }), newIn]),
      el('label', { class: 'fh-field' }, [el('span', { class: 'fh-label', text: '确认新密码' }), confIn]),
      err,
    ]);

    const ok = el('button', { class: 'fh-btn fh-btn--primary', type: 'button', text: '保存' });
    const cancel = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '取消' });
    const modal = openModal({
      title: '修改密码',
      body,
      width: 420,
      foot: el('div', { style: { display: 'contents' } }, [cancel, ok]),
    });
    cancel.addEventListener('click', () => modal.close('cancel'));

    let busy = false;
    const submit = async () => {
      if (busy) return;
      const old = String(oldIn.value || '');
      const next = String(newIn.value || '');
      const conf = String(confIn.value || '');
      if (!old) { err.textContent = '请输入当前密码'; oldIn.focus(); return; }
      if (next.length < 8) { err.textContent = '新密码至少 8 位'; newIn.focus(); return; }
      if (next.length > 128) { err.textContent = '新密码不能超过 128 位'; newIn.focus(); return; }
      if (next !== conf) { err.textContent = '两次输入的密码不一致'; confIn.focus(); return; }
      busy = true;
      ok.disabled = true;
      err.textContent = '';
      try {
        await authApi.changePassword(old, next);
        modal.close('ok');
        toastOk('密码已修改');
        oldIn.value = '';
        newIn.value = '';
        confIn.value = '';
      } catch (e) {
        err.textContent = (e && e.message) || '修改失败';
        ok.disabled = false;
        busy = false;
      }
    };
    ok.addEventListener('click', submit);
    body.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  }

  /* ---------------- 备份 / 导出 ---------------- */

  async function doBackup(btn, labelEl) {
    if (btn.disabled) return;
    btn.disabled = true;
    const old = labelEl.textContent;
    labelEl.textContent = '正在打包备份…';
    try {
      const blob = await backupApi.blob();
      downloadBlob(blob, `家庭健康档案完整备份-${todayStr()}.zip`);
      toastOk('完整备份已生成并开始下载');
    } catch (e) {
      console.warn('[p17] 备份失败：', e && e.message);
      toastError((e && e.message) || '备份失败');
    } finally {
      labelEl.textContent = old;
      btn.disabled = false;
    }
  }

  async function doExportJson() {
    try {
      const json = await exportData.json();
      const blob = new Blob([JSON.stringify(json, null, 2)], { type: 'application/json' });
      downloadBlob(blob, `家庭健康档案导出-${todayStr()}.json`);
      toastOk('JSON 导出已开始下载');
    } catch (e) {
      console.warn('[p17] 导出 JSON 失败：', e && e.message);
      toastError((e && e.message) || '导出 JSON 失败');
    }
  }

  function doExportCsv() {
    const head = ['日期', '项目', '成员', '分类', '总额', '医保', '自付', '机构'];
    const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const lines = [head.map(esc).join(',')];
    for (const c of state.costs) {
      lines.push([
        date(c.pay_date), c.item, c.member_name, c.category,
        numTrim(c.amount_total), numTrim(c.amount_insurance), numTrim(c.amount_self), c.hospital,
      ].map(esc).join(','));
    }
    const blob = new Blob([`\ufeff${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    downloadBlob(blob, `费用记录-${todayStr()}.csv`);
    toastOk(`已导出 ${state.costs.length} 笔费用`);
  }

  /* ---------------- 绘制 ---------------- */

  function aiCard() {
    const card = el('div', { class: 'p17-ai' });
    const cfg = state.cfg || {};

    /* head：标题 + 测试连接 */
    testLabelEl = el('span', { text: state.testLabel });
    testBtnEl = el('button', { class: 'p17-test', type: 'button' }, [testLabelEl]);
    testBtnEl.addEventListener('click', testConnection);
    // POST /api/ai/test = manage_ai_indicators（src/routes/ai.js:513，仅 owner / admin）：
    // 非授权角色禁用（CSS :disabled 有可见样式），入口不伪装成可点、不让人点了才吃 403
    if (!canManageIndicators) {
      testBtnEl.disabled = true;
      testBtnEl.title = '仅 owner / admin 可测试 AI 连通性';
    }
    card.appendChild(el('div', { class: 'p17-head' }, [
      el('div', { class: 'p17-head__t', text: 'AI 服务配置' }),
      testBtnEl,
    ]));

    const fields = [
      { label: '服务商', value: 'OpenAI 兼容接口', ro: true },
      { label: '接口地址', value: cfg.base || (state.cfgError ? state.cfgError : DASH), key: 'base', ro: !state.cfg },
      { label: '识别模型（视觉）', value: cfg.transcribe_model || DASH, key: 'transcribe_model', ro: !state.cfg },
      { label: '抽取模型（文本）', value: cfg.extract_model || DASH, key: 'extract_model', ro: !state.cfg },
      { label: '问诊模型（文本）', value: cfg.consult_model || DASH, key: 'consult_model', ro: !state.cfg },
    ];

    fields.forEach((f, i) => {
      const input = el('input', {
        class: 'p17-input', type: 'text', name: `ai_${i}`,
        value: String(f.value ?? ''), autocomplete: 'off',
      });
      input.readOnly = !!f.ro;
      if (f.key) {
        const orig = String(f.value ?? '');
        input.addEventListener('change', async () => {
          const v = String(input.value || '').trim();
          if (v === orig) return;
          const ok = await patchConfig({ [f.key]: v });
          if (ok) toastOk('AI 配置已更新');
          else input.value = orig;
        });
      }
      card.appendChild(el('div', { class: 'p17-fld', style: { top: `${49 + i * 42}px` } }, [
        el('span', { class: 'p17-fld__l', text: f.label }),
        input,
      ]));
    });

    /* API Key 行（fields 第 6 行几何：top = 49 + 5*42）：独立处理，字段名为 key，不走 fields 通用 patchConfig 路径 */
    const keyInput = el('input', {
      class: 'p17-input', type: 'password', name: 'ai_key', value: '', autocomplete: 'new-password',
      placeholder: cfg.key_masked ? `已配置 ${cfg.key_masked}，输入新值以替换` : '输入 API Key',
    });
    keyInput.readOnly = !state.cfg;
    keyInput.addEventListener('change', async () => {
      const v = String(keyInput.value || '').trim();
      if (!v) { keyInput.value = ''; return; }
      const ok = await patchConfig({ key: v });
      if (ok) { toastOk('API Key 已更新'); paint(); }
    });
    const keyRow = el('div', { class: 'p17-fld', style: { top: `${49 + 5 * 42}px` } }, [
      el('span', { class: 'p17-fld__l', text: 'API Key' }),
      keyInput,
    ]);
    if (cfg.key_masked) {
      const clearKeyBtn = el('button', { class: 'p17-act p17-act--key', type: 'button', text: '清除' });
      clearKeyBtn.addEventListener('click', async () => {
        const ok = await patchConfig({ clear_key: true });
        if (ok) { toastOk('API Key 已清除'); paint(); }
      });
      keyRow.appendChild(clearKeyBtn);
    }
    card.appendChild(keyRow);

    /* 脱敏开关行 */
    toggleEl = el('button', { class: 'p17-toggle', type: 'button', role: 'switch', 'aria-checked': 'false' }, [
      el('span', { class: 'p17-knob', 'aria-hidden': 'true' }),
    ]);
    toggleEl.addEventListener('click', toggleDesensitize);
    // PUT /api/ai/config = manage_ai_indicators（src/routes/ai.js:467，仅 owner / admin）：同测试连接，禁用而非点了报错
    if (!canManageIndicators) {
      toggleEl.disabled = true;
      toggleEl.title = '脱敏开关仅 owner / admin 可修改';
    }
    toggleTextEl = el('span', { class: 'p17-priv__t', text: '' });
    card.appendChild(el('div', { class: 'p17-priv' }, [toggleEl, toggleTextEl]));
    paintAiState();
    return card;
  }

  function dictCard() {
    const inds = state.indicators;
    const card = el('div', { class: 'p17-dict' });

    const addBtn = el('button', { class: 'p17-add', type: 'button', text: '+ 添加指标' });
    addBtn.addEventListener('click', () => openIndicatorModal(null));
    card.appendChild(el('div', { class: 'p17-head p17-head--dict' }, [
      el('div', { class: 'p17-head__t', text: `指标字典（内置 ${inds.length} 项 · 自定义 0 项）` }),
      // 仅 owner / admin 可见（后端 manage_ai_indicators）；其它角色隐藏入口，点了必 403
      canManageIndicators ? addBtn : null,
    ]));

    /* thead [280,465,764,30] bg-head（BIG） */
    const cols = [
      { label: '标准名', left: 10 },
      { label: '别名', left: 162 },
      { label: '默认单位', left: 434 },
      { label: '分组', left: 526 },
      { label: '操作', left: 628 },
    ];
    const thead = el('div', { class: 'p17-thead' });
    for (const c of cols) {
      // 非 owner/admin 隐藏「操作」列头（行内按钮同口径隐藏，见下）
      if (c.label === '操作' && !canManageIndicators) continue;
      thead.appendChild(el('span', { class: 'p17-th', style: { left: `${c.left}px` }, text: c.label }));
    }
    card.appendChild(thead);

    /* 行列表（内部纵向滚动，行 h34） */
    const rows = el('div', { class: 'p17-rows' });
    for (const it of inds) {
      const aliases = parseAliases(it.aliases);
      const aliasText = aliases.length ? `${aliases.slice(0, 3).join(', ')}${aliases.length > 3 ? ' …' : ''}` : DASH;
      const actCells = [];
      if (canManageIndicators) {
        // 仅 owner / admin 渲染「编辑 / 删除」（后端 manage_ai_indicators）；其它角色隐藏入口，点了必 403
        const editBtn = el('button', { class: 'p17-act', type: 'button', text: '编辑' });
        editBtn.addEventListener('click', () => openIndicatorModal(it));
        const delBtn = el('button', { class: 'p17-act p17-act--del', type: 'button', text: '删除' });
        delBtn.addEventListener('click', () => { removeIndicator(it); });
        actCells.push(editBtn, delBtn);
      }
      rows.appendChild(el('div', { class: 'p17-tr' }, [
        el('span', { class: 'p17-td p17-td--name', text: it.name_std || DASH, title: it.name_std || '' }),
        el('span', { class: 'p17-td p17-td--alias', text: aliasText, title: aliases.join(', ') }),
        el('span', { class: 'p17-td p17-td--unit', text: it.unit_default || '' }),
        el('span', { class: 'p17-td p17-td--grp', text: it.grp || DASH, title: it.grp || '' }),
        el('span', { class: 'p17-td p17-td--act' }, actCells),
      ]));
    }
    if (!inds.length) rows.appendChild(el('div', { class: 'p17-empty', text: '指标字典为空' }));
    card.appendChild(rows);
    return card;
  }

  function backupCard() {
    const totalSize = state.files.reduce((s, f) => s + (Number(f.size) || 0), 0);
    /**
     * 备份 / 导出权限（权限 P0 第二步）：GET /api/backup 与 GET /api/export 均为
     * acl.requireCap('backup_restore')（src/routes/backup.js:38/73，仅 owner / admin）→
     * 无该能力位时隐藏「一键完整备份（ZIP）」与「导出 JSON」（不渲染必 403 的入口）。
     * 「导出 CSV（费用）」是纯前端读操作（数据来自 GET /api/costs，本页已按可见范围取回），保留。
     */
    const canBackup = store.hasCap('backup_restore');
    const labelEl = el('span', { text: '一键完整备份（ZIP）' });
    const btn = el('button', { class: 'p17-backup__btn', type: 'button' }, [labelEl]);
    btn.addEventListener('click', () => doBackup(btn, labelEl));

    const lastBackup = state.settings && state.settings.backup_last_at
      ? `上次备份：${String(state.settings.backup_last_at)}`
      : '';

    const exp = el('div', { class: 'p17-exp', style: { top: '136px' } });
    const sep = () => el('span', { class: 'p17-sep', text: '·' });
    if (canBackup) {
      const bJson = el('button', { class: 'p17-link', type: 'button', text: '导出 JSON' });
      bJson.addEventListener('click', doExportJson);
      exp.appendChild(bJson);
      exp.appendChild(sep());
    }
    const bCsv = el('button', { class: 'p17-link', type: 'button', text: '导出 CSV（费用）' });
    bCsv.addEventListener('click', doExportCsv);
    exp.appendChild(bCsv);
    if (canBackup) {
      exp.appendChild(sep());
      exp.appendChild(el('span', { class: 'p17-sep', text: '原件目录直接拷贝 data/uploads/' }));
    }

    return el('div', { class: 'p17-backup' }, [
      el('div', { class: 'p17-cardt', text: '备份与导出' }),
      canBackup ? btn : null,
      el('div', { class: 'p17-note', style: { top: '92px' }, text: `含数据库快照 + 全部原件（${state.files.length} 个文件 / ${bytes(totalSize)}）` }),
      ...(lastBackup ? [el('div', { class: 'p17-note', style: { top: '109px' }, text: lastBackup })] : []),
      exp,
    ]);
  }

  function secCard() {
    const n = state.users ? state.users.length : null;
    const acctVal = n === null ? '管理 ›' : `${n} 个账号 · 管理 ›`;
    // 「账号与权限」入口与顶栏同口径（manage_users / manage_grants）；无能力位时只显示占位文本，不给可点链接
    const canAccounts = store.hasCap('manage_users') || store.hasCap('manage_grants');

    const rows = [
      { k: '登录密码', action: true },
      canAccounts
        ? { k: '账号与权限', v: acctVal, link: '#/settings/accounts' }
        : { k: '账号与权限', v: '仅 owner / admin 可管理' },
      { k: '登录失败锁定', v: '5 次失败锁定 15 分钟' },
      { k: 'HTTPS', v: FAILED_HTTPS_TEXT },
    ];

    const card = el('div', { class: 'p17-sec' }, [el('div', { class: 'p17-cardt', text: '安全' })]);
    rows.forEach((r, i) => {
      const row = el('div', { class: 'p17-secrow', style: { top: `${42 + i * 27}px` } }, [
        el('span', { class: 'p17-secrow__k', text: r.k }),
      ]);
      if (r.action) {
        const b = el('button', { class: 'p17-secrow__v p17-secrow__v--link', type: 'button', text: '修改 ›' });
        b.addEventListener('click', openPasswordModal);
        row.appendChild(b);
      } else if (r.link) {
        const a = el('a', { class: 'p17-secrow__v p17-secrow__v--link', href: r.link, text: r.v });
        row.appendChild(a);
      } else {
        row.appendChild(el('span', { class: 'p17-secrow__v', text: r.v }));
      }
      card.appendChild(row);
    });
    return card;
  }

  function aboutCard() {
    const warn = '重要：本系统不构成医疗建议。AI 生成内容仅供参考，一切诊疗决策以执业医师意见为准。'
      + '原件 PDF 为唯一医疗证据，请定期备份 data/ 目录。';
    return el('div', { class: 'p17-about' }, [
      el('div', { class: 'p17-cardt', text: '关于' }),
      el('div', { class: 'p17-note', style: { top: '40px' }, text: `家庭健康档案 v${APP_VERSION || '1.0'}（fork medical-archive）` }),
      el('div', { class: 'p17-note', style: { top: '57px' }, text: 'MIT License · 数据 100% 本地 · 无任何外部上报' }),
      el('div', { class: 'p17-warn', style: { top: '80px' }, text: warn }),
    ]);
  }

  function paint() {
    root.textContent = '';
    root.appendChild(aiCard());
    root.appendChild(dictCard());
    root.appendChild(backupCard());
    root.appendChild(secCard());
    root.appendChild(aboutCard());
    if (typeof ctx.setTitle === 'function') ctx.setTitle('设置');
  }

  try {
    await loadAll();
  } catch (e) {
    console.warn('[p17] 初始化失败：', e && e.message);
  }
  paint();
  return root;
}

export default { render };
