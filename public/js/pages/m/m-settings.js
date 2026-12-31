/**
 * P18g-2 移动端「我的」（#/settings，tabbar settings 变体由 m-shell 提供；内容区 ≤ y772 不遮挡）。
 *
 * 几何（CSS 内 top = 基线 y − 44）：
 *   头像 52×52 圆 brand @18,54；4 统计卡 84.5×53 r10 白底 @14/107/199/292,120；
 *   菜单卡 [14,185,362,312] r12 白底（6 行，行步进 52）。
 * 数据：GET /api/auth/me + members + records?limit=1000 + files + policies + indicators + ai/config + settings。
 *   （auth/me 已由 store.loadMe 缓存，这里用 ctx.user / store.getUser()，不重复请求。）
 * 角色：AI 配置读 / 写、测试连接均 manage_ai_indicators（仅 owner/admin）。非授权角色不发 ai/config 请求
 *   （同桌面 p17 口径），且弹窗内「测试连接 / 保存配置 / 保存密钥 / 清除」+ 四个配置输入框全部 disabled
 *   （可见禁用态），不出现点了吃 403。
 * AI 弹窗可编辑：接口地址 + 识别（视觉）/ 抽取（文本）/ 问诊（文本）三个模型 + 密钥。
 *   后端 PUT /api/ai/config 的 SETTING_FIELDS（src/routes/ai.js:45）支持这四个字段，空串 = 删除该键；
 *   provider 无内置默认模型（src/ai/provider.js:31），哪个用途没填就会在真正调用时 400。
 *   历史 bug：此处曾用 `c.extract_model || c.transcribe_model` 只读展示，掩盖「抽取模型未配置」→ 识别必失败。
 */
import { el } from '../../env.js';
import { loadPageCss } from '../../css.js';
import {
  members as membersApi, records as recordsApi, files as filesApi, policies as policiesApi,
  indicators as indicatorsApi, ai as aiApi, settings as settingsApi, costs as costsApi,
  backup as backupApi, exportData, downloadBlob, auth as authApi,
} from '../../api.js';
import store from '../../store.js';
import { openModal } from '../../components/modal.js';
import { toastOk, toastWarn, toastError } from '../../components/toast.js';
import { bytes, date } from '../../format.js';
// 统一移动端图标系统
import { mIcon } from '../../components/m-icons.js';

const DASH = '—';
const ROLE_LABEL = { owner: '管理员', admin: '管理员', member: '成员', viewer: '只读' };

function userIcon() {
  const s = el('span', { class: 'ms-avatar__ico', 'aria-hidden': 'true' });
  s.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none">'
    + '<circle cx="12" cy="8.4" r="4.2" fill="#fff"/>'
    + '<path d="M3.6 21c0-4.7 3.7-8 8.4-8s8.4 3.3 8.4 8H3.6Z" fill="#fff"/></svg>';
  return s;
}

function costCsv(rows) {
  const head = ['日期', '成员', '项目', '类别', '机构', '总额', '医保', '自付'];
  const q = (v) => `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`;
  const lines = [head.join(',')];
  for (const c of rows) {
    lines.push([c.pay_date, c.member_name, c.item, c.category, c.hospital,
      c.amount_total, c.amount_insurance, c.amount_self].map(q).join(','));
  }
  return `\ufeff${lines.join('\r\n')}\r\n`;
}

/**
 * @param {{hash:string, params:object, query:object, navigate:Function, user?:object}} ctx
 * @returns {Promise<HTMLElement>}
 */
export async function render(ctx) {
  await loadPageCss('/css/pages/m/m-settings.css');

  const root = el('div', { class: 'm-settings' });

  function goto(hash) {
    if (ctx && typeof ctx.navigate === 'function') ctx.navigate(hash);
    else location.hash = hash;
  }

  const user = (ctx && ctx.user) || store.getUser() || {};
  const role = (ctx && ctx.role) || store.getRole() || user.role || '';
  const displayName = user.display_name || user.username || '访客';

  // GET /api/ai/config = manage_ai_indicators（src/routes/ai.js:459，仅 owner/admin）：
  // 非授权角色不发必然 403 的请求（消除浏览器资源错误日志；aiCfg=null 与 403 catch 行为一致，同桌面 p17 口径）
  const canViewAiConfig = store.hasCap('manage_ai_indicators');
  // 管理入口能力位（store.hasCap 消费后端 perms，不复制 acl 规则）：
  // 备份 ZIP = GET /api/backup、导出 JSON = GET /api/export（均 backup_restore）；分享管理 = manage_shares
  const canBackup = store.hasCap('backup_restore');
  const canManageShares = store.hasCap('manage_shares');
  const [membersR, recordsR, filesR, policiesR, indsR, aiR] = await Promise.all([
    membersApi.list().catch((e) => { console.warn('[m-settings] members 失败：', e && e.message); return []; }),
    recordsApi.list({ limit: 1000 }).catch((e) => { console.warn('[m-settings] records 失败：', e && e.message); return []; }),
    filesApi.list({ limit: 1000 }).catch(() => []),
    policiesApi.list().catch(() => []),
    indicatorsApi.list().catch(() => []),
    canViewAiConfig ? aiApi.config().catch(() => null) : Promise.resolve(null),
  ]);
  await settingsApi.get().catch((e) => { console.warn('[m-settings] settings 失败：', e && e.message); return null; });

  const members = Array.isArray(membersR) ? membersR : [];
  const records = Array.isArray(recordsR) ? recordsR : [];
  const files = Array.isArray(filesR) ? filesR : [];
  const policies = Array.isArray(policiesR) ? policiesR : [];
  const inds = Array.isArray(indsR) ? indsR : [];
  const aiCfg = aiR || null;

  const totalFileBytes = files.reduce((s, f) => s + (Number(f.size) || 0), 0);
  const indGroups = new Set(inds.map((i) => String(i.grp || '其他'))).size;

  /* ---------------- 动作 ---------------- */

  function openAiModal() {
    const c = aiCfg || {};
    const row = (k, v) => el('div', { class: 'ms-kv' }, [
      el('span', { class: 'ms-kv__k', text: k }),
      el('span', { class: 'ms-kv__v', text: v || DASH }),
    ]);
    const statusVal = el('span', { class: 'ms-kv__v', text: c.configured ? '已配置' : '未配置' });
    const keyVal = el('span', { class: 'ms-kv__v', text: c.key_masked || '未配置' });
    const keyIn = el('input', {
      class: 'fh-input fh-input--sm', type: 'password', name: 'ai_key', value: '',
      autocomplete: 'new-password',
      placeholder: c.key_masked ? `已配置 ${c.key_masked}，输入新值以替换` : '输入 API Key',
    });
    const saveKeyBtn = el('button', { class: 'fh-btn fh-btn--primary fh-btn--sm', type: 'button', text: '保存密钥' });
    const clearKeyBtn = c.key_masked
      ? el('button', { class: 'fh-btn fh-btn--ghost fh-btn--sm', type: 'button', text: '清除' })
      : null;
    const keyBox = el('div', { class: 'ms-key' }, [
      el('div', { class: 'ms-kv' }, [el('span', { class: 'ms-kv__k', text: '密钥' }), keyVal]),
      keyIn,
      el('div', { class: 'ms-key__btns' }, clearKeyBtn ? [saveKeyBtn, clearKeyBtn] : [saveKeyBtn]),
    ]);
    const msg = el('div', { class: 'ms-kv__v', text: '' });
    const testBtn = el('button', { class: 'fh-btn fh-btn--ghost', type: 'button', text: '测试连接' });

    /**
     * 端点 + 三个用途模型：可编辑输入区（同桌面 p17 fields，空串提交 = 删除该配置）。
     * 模型一律逐用途填写，不做跨用途兜底（provider 无内置默认模型）。
     */
    const cfgFields = [
      { k: 'base', label: '接口地址', ph: 'http://host:port/v1' },
      { k: 'transcribe_model', label: '识别模型（视觉）', ph: '如 flash' },
      { k: 'extract_model', label: '抽取模型（文本）', ph: '如 flash' },
      { k: 'consult_model', label: '问诊模型（文本）', ph: '如 flash' },
    ].map((f) => {
      const input = el('input', {
        class: 'fh-input fh-input--sm', type: 'text', name: `ai_${f.k}`,
        value: String(c[f.k] || ''), placeholder: f.ph, autocomplete: 'off',
      });
      return { ...f, input };
    });
    /** 打开弹窗时的原值（四个都未变更则不发 PUT） */
    const cfgOrig = {};
    cfgFields.forEach((f) => { cfgOrig[f.k] = String(c[f.k] || '').trim(); });
    const saveCfgBtn = el('button', { class: 'fh-btn fh-btn--primary fh-btn--sm', type: 'button', text: '保存配置' });
    const cfgBox = el('div', { class: 'ms-key ms-key--cfg' }, [
      ...cfgFields.map((f) => el('label', { class: 'fh-field' }, [
        el('span', { class: 'fh-label', text: f.label }),
        f.input,
      ])),
      el('div', { class: 'ms-key__btns' }, [saveCfgBtn]),
    ]);

    /**
     * 非 owner/admin（canViewAiConfig=false，同桌面 p17 canManageIndicators）：
     * POST /api/ai/test、PUT /api/ai/config 均为 manage_ai_indicators（src/routes/ai.js:513/467）→ 必 403。
     * 写控件一律禁用（.fh-btn:disabled 有可见样式）并写明原因，不让用户点了才报错；移动端无脱敏开关控件（只读行）。
     */
    if (!canViewAiConfig) {
      keyIn.disabled = true;
      keyIn.placeholder = '仅 owner / admin 可修改密钥';
      saveKeyBtn.disabled = true;
      saveKeyBtn.title = '仅 owner / admin 可修改 AI 配置';
      if (clearKeyBtn) {
        clearKeyBtn.disabled = true;
        clearKeyBtn.title = '仅 owner / admin 可修改 AI 配置';
      }
      cfgFields.forEach((f) => { f.input.disabled = true; });
      saveCfgBtn.disabled = true;
      saveCfgBtn.title = '仅 owner / admin 可修改 AI 配置';
      testBtn.disabled = true;
      testBtn.title = '仅 owner / admin 可测试 AI 连通性';
      msg.textContent = '当前角色只读：仅 owner / admin 可测试连接 / 修改 AI 配置与密钥';
    }
    const body = el('div', { class: 'ms-about' }, [
      el('div', { class: 'ms-kv' }, [el('span', { class: 'ms-kv__k', text: '状态' }), statusVal]),
      cfgBox,
      keyBox,
      row('脱敏发送', c.desensitize ? '开启' : '关闭'),
      row('发送页图', c.send_images || c.ai_send_images ? '开启' : '关闭'),
      msg,
      el('div', { class: 'ms-about__foot' }, [testBtn]),
    ]);
    const modal = openModal({ title: 'AI 服务配置', body, width: 340 });

    /* 端点 + 模型：PUT /api/ai/config {base, transcribe_model, extract_model, consult_model}
       （四个都传，空串 = 清除该项；后端 base 非 http(s) → 400「base 需为 http(s) 地址」直接展示） */
    let cfgBusy = false;
    saveCfgBtn.addEventListener('click', async () => {
      if (cfgBusy || !canViewAiConfig) return; // 双保险：非授权输入区已禁用
      const payload = {};
      cfgFields.forEach((f) => { payload[f.k] = String(f.input.value || '').trim(); });
      if (cfgFields.every((f) => payload[f.k] === cfgOrig[f.k])) return; // 无变更不发请求
      cfgBusy = true;
      saveCfgBtn.disabled = true;
      cfgFields.forEach((f) => { f.input.disabled = true; });
      try {
        const r = await aiApi.updateConfig(payload);
        if (r && typeof r === 'object') {
          cfgFields.forEach((f) => {
            const v = String(r[f.k] || '');
            f.input.value = v;
            cfgOrig[f.k] = v;
          });
          if (aiCfg) Object.assign(aiCfg, r);
          if (typeof r.configured === 'boolean') statusVal.textContent = r.configured ? '已配置' : '未配置';
        }
        toastOk('AI 配置已保存');
      } catch (e) {
        console.warn('[m-settings] AI 配置保存失败：', e && e.message);
        toastError((e && e.message) || '保存失败'); // 不静默、不关弹窗
      } finally {
        cfgBusy = false;
        saveCfgBtn.disabled = false;
        cfgFields.forEach((f) => { f.input.disabled = false; });
      }
    });

    /* 密钥：PUT /api/ai/config {key} 替换 / {clear_key} 清除；空值不发请求；非 owner/admin 双保险直接 return（按钮已禁用） */
    let keyBusy = false;
    async function submitKey(patch) {
      if (keyBusy || !canViewAiConfig) return false;
      keyBusy = true;
      saveKeyBtn.disabled = true;
      if (clearKeyBtn) clearKeyBtn.disabled = true;
      try {
        const r = await aiApi.updateConfig(patch);
        const masked = (r && r.key_masked) || '';
        const configured = !!(r && r.configured);
        keyVal.textContent = masked || '未配置';
        keyIn.placeholder = masked ? `已配置 ${masked}，输入新值以替换` : '输入 API Key';
        keyIn.value = '';
        if (clearKeyBtn) clearKeyBtn.hidden = !masked;
        if (r && typeof r.configured === 'boolean') statusVal.textContent = configured ? '已配置' : '未配置';
        if (aiCfg) { aiCfg.key_masked = masked; aiCfg.configured = configured; }
        return true;
      } catch (e) {
        console.warn('[m-settings] 密钥保存失败：', e && e.message);
        toastError((e && e.message) || '保存失败');
        return false;
      } finally {
        keyBusy = false;
        saveKeyBtn.disabled = false;
        if (clearKeyBtn) clearKeyBtn.disabled = false;
      }
    }

    saveKeyBtn.addEventListener('click', async () => {
      const v = String(keyIn.value || '').trim();
      if (!v) return;
      if (await submitKey({ key: v })) toastOk('API Key 已更新');
    });
    if (clearKeyBtn) {
      clearKeyBtn.addEventListener('click', async () => {
        if (await submitKey({ clear_key: true })) toastOk('API Key 已清除');
      });
    }

    let busy = false;
    testBtn.addEventListener('click', async () => {
      if (busy || !canViewAiConfig) return; // 非 owner/admin 按钮已禁用，双保险
      busy = true;
      testBtn.disabled = true;
      msg.textContent = '正在测试…';
      msg.style.color = 'var(--text-muted)';
      try {
        const r = await aiApi.test({});
        msg.textContent = '连接成功';
        msg.style.color = 'var(--ok)';
        // 连通 ≠ 三个用途都能用：缺失模型显式提示（防「测试成功但识别报未配置模型」）
        const missing = (r && Array.isArray(r.missing_models)) ? r.missing_models : [];
        if (missing.length) toastWarn(`连接正常，但尚未填写：${missing.join('、')}`);
        else toastOk('AI 服务连接成功');
      } catch (e) {
        const m = (e && e.message) || '无法连接 AI 服务';
        msg.textContent = `连接失败：${m}`;
        msg.style.color = 'var(--danger)';
        toastError(`AI 服务连接失败：${m}`);
      }
      testBtn.disabled = false;
      busy = false;
      if (modal && typeof modal.isOpen === 'function' && !modal.isOpen()) return;
    });
  }

  async function doBackup() {
    try {
      const blob = await backupApi.blob();
      downloadBlob(blob, `health-backup-${date(new Date().toISOString()) || 'today'}.zip`);
      toastOk('完整备份已开始下载');
    } catch (e) {
      console.warn('[m-settings] 备份失败：', e && e.message);
      toastError(`备份失败：${(e && e.message) || '未知错误'}`);
    }
  }

  async function doExportCsv() {
    try {
      const rows = await costsApi.list({ limit: 1000 });
      const list = Array.isArray(rows) ? rows : [];
      const blob = new Blob([costCsv(list)], { type: 'text/csv;charset=utf-8' });
      downloadBlob(blob, `costs-${date(new Date().toISOString()) || 'today'}.csv`);
      toastOk(`已导出 ${list.length} 条费用`);
    } catch (e) {
      console.warn('[m-settings] 导出 CSV 失败：', e && e.message);
      toastError(`导出失败：${(e && e.message) || '未知错误'}`);
    }
  }

  function openExportModal() {
    // 导出入口门控：GET /api/export（JSON）= acl.requireCap('backup_restore') → 无能力位不渲染 JSON 导出；
    // CSV 是前端用 GET /api/costs（只读接口）拼出来的，属只读功能，保留。
    const jsonBtn = canBackup ? el('a', {
      class: 'fh-btn fh-btn--primary', href: exportData.url(), download: `health-export-${date(new Date().toISOString()) || 'today'}.json`,
      text: '导出 JSON（档案 + 费用）',
    }) : null;
    const csvBtn = el('button', {
      class: canBackup ? 'fh-btn fh-btn--ghost' : 'fh-btn fh-btn--primary',
      type: 'button',
      text: '导出 CSV（费用明细）',
    });
    const body = el('div', { class: 'ms-about' }, [
      el('div', {
        class: 'ms-kv__v',
        text: canBackup
          ? 'JSON 含全部成员 / 病历 / 指标 / 费用 / 保单；CSV 仅费用明细。'
          : 'CSV 仅费用明细（当前账号可读范围内的费用记录）。',
      }),
      el('div', { class: 'ms-about__foot' }, [jsonBtn, csvBtn]),
    ]);
    const modal = openModal({ title: '导出数据', body, width: 340 });
    csvBtn.addEventListener('click', async () => {
      await doExportCsv();
      modal.close('csv');
    });
    if (jsonBtn) jsonBtn.addEventListener('click', () => modal.close('json'));
  }

  function openAboutModal() {
    const body = el('div', { class: 'ms-about' }, [
      el('div', { class: 'ms-kv__v', text: '家庭健康档案系统 v1.0' }),
      el('div', { class: 'ms-kv__v', text: '本系统用于家庭成员的病历、检查指标、费用与保单归档。所有数据存放在你自己的服务器，不上传第三方。' }),
      el('div', { class: 'ms-kv__v', text: 'AI 问诊与报告抽取结果仅供参考，不构成诊断或用药建议；用药与治疗请遵循执业医师意见。' }),
    ]);
    openModal({ title: '关于与免责声明', body, width: 340 });
  }

  /* ---------------- 修改密码 ---------------- */

  function openPasswordModal() {
    const oldIn = el('input', { class: 'fh-input', type: 'password', autocomplete: 'current-password', placeholder: '当前密码' });
    const newIn = el('input', { class: 'fh-input', type: 'password', autocomplete: 'new-password', placeholder: '新密码（8-128 位）' });
    const confIn = el('input', { class: 'fh-input', type: 'password', autocomplete: 'new-password', placeholder: '确认新密码' });
    const err = el('div', { class: 'fh-error', text: '' });

    const body = el('div', { class: 'ms-about' }, [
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
      width: 340,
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

  /* ---------------- 绘制 ---------------- */

  /* 头像 52×52 圆 brand @18,54 */
  root.appendChild(el('div', { class: 'ms-avatar', 'data-name': '头像' }, [userIcon()]));

  /* 姓名 / 副标题 */
  root.appendChild(el('div', { class: 'ms-name', text: `${displayName} · ${ROLE_LABEL[role] || role || DASH}` }));
  root.appendChild(el('div', { class: 'ms-sub', text: '本机部署 · 数据 100% 本地' }));

  /* 4 统计卡 */
  const stats = [
    { v: String(files.length), l: '附件文件' },
    { v: bytes(totalFileBytes), l: '本地存储' },
    { v: String(records.length), l: '档案条目' },
    { v: String(policies.length), l: '保单' },
  ];
  stats.forEach((s, i) => {
    root.appendChild(el('div', { class: 'ms-stat', style: { left: `${[14, 107, 199, 292][i]}px` } }, [
      el('span', { class: 'ms-stat__v', text: s.v }),
      el('span', { class: 'ms-stat__l', text: s.l }),
    ]));
  });

  /* 菜单卡 [14,185,362,312] */
  const aiSub = aiCfg
    ? `${aiCfg.consult_model || aiCfg.extract_model || '未配置'} · ${aiCfg.configured ? '已配置' : '未配置'} · 脱敏${aiCfg.desensitize ? '开启' : '关闭'}`
    : '未配置';

  const menu = [
    { t: 'AI 服务配置', s: aiSub, ico: 'ai', act: openAiModal },
    { t: '指标字典', s: `${inds.length} 项 · ${indGroups} 分组`, ico: 'book', act: () => goto('#/indicators') },
    // 备份入口门控：GET /api/backup（ZIP）= acl.requireCap('backup_restore') → 非授权角色不渲染
    ...(canBackup ? [{ t: '一键完整备份（ZIP）', s: '含全部原件 · 点击下载', ico: 'archive', act: doBackup, accent: true }] : []),
    // 导出入口：JSON 需 backup_restore（弹窗内按能力位渲染）；CSV 走只读费用列表，保留
    {
      t: canBackup ? '导出 JSON / CSV' : '导出 CSV（费用明细）',
      s: canBackup ? '费用与档案数据' : '费用明细（只读）',
      ico: 'download',
      act: openExportModal,
    },
    { t: '修改密码 / 二次验证', s: 'scrypt + 成员姓名', ico: 'lock', act: openPasswordModal },
    { t: '关于与免责声明', s: 'v1.0 · 不构成医疗建议', ico: 'info', act: openAboutModal },
  ];

  const card = el('div', { class: 'ms-menu', 'data-name': '菜单卡' });
  menu.forEach((m, i) => {
    const row = el('button', {
      class: 'ms-row',
      type: 'button',
      style: { top: `${11 + i * 52}px` },
    }, [
      mIcon(m.ico, 'ms-row__ico'),
      el('span', { class: 'ms-row__t', text: m.t }),
      el('span', { class: 'ms-row__s', text: m.s }),
      el('span', { class: `ms-row__chev${m.accent ? ' is-accent' : ''}`, text: '›' }),
    ]);
    row.addEventListener('click', () => { try { m.act(); } catch (e) { console.warn('[m-settings] 菜单动作失败：', e && e.message); } });
    card.appendChild(row);
  });
  root.appendChild(card);

  /* 分享管理（菜单卡下方，不进基线块）：创建 / 撤销 = manage_shares → 无能力位不渲染入口 */
  if (canManageShares) {
    root.appendChild(el('a', { class: 'ms-shares', href: '#/settings/shares' }, [
      mIcon('link', 'ms-shares__ico'),
      el('span', { class: 'ms-shares__t', text: '分享管理（链接 / 有效期 / 撤销）' }),
      mIcon('chevron-right', 'ms-shares__chev'),
    ]));
  }

  return root;
}

export default { render };
