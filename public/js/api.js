/**
 * API 客户端：覆盖 src/routes/index.js 暴露的全部 83 条路由。
 * - 统一错误：非 2xx → ApiError(status, message)（message 取响应体 error）；网络错误给中文提示。
 * - 上传：POST /api/upload?member_id=&record_id=&doc_kind=&page_count=&description=，
 *   请求体是文件原始字节（不是 multipart），文件名走 X-File-Name（URL 编码）。多文件 = 循环多次请求。
 * - 公开分享接口只认分享 Cookie（Path=/api/public），与登录 Cookie 不可互冒。
 */

export class ApiError extends Error {
  constructor(status, message, info = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.url = info.url || '';
    this.body = info.body;
  }
}

let unauthorizedHandler = null;
/** 注册 401 处理器（router 用它统一跳 #/login；公开页不注册） */
export function setUnauthorizedHandler(fn) { unauthorizedHandler = fn; }

function buildUrl(path, query) {
  if (!query) return path;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  if (!s) return path;
  return path + (path.includes('?') ? '&' : '?') + s;
}

async function request(method, path, opts = {}) {
  const { query, body, raw = false, headers = {}, signal, expect = 'auto', publicRoute = false } = opts;
  const url = buildUrl(path, query);
  const init = { method, credentials: 'same-origin', headers: { ...headers }, signal };
  if (body !== undefined && body !== null) {
    if (raw) init.body = body;
    else {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError(0, '网络连接失败，请确认服务器正在运行后重试', { url });
  }

  if (!res.ok) {
    let msg = '';
    let parsed = null;
    try {
      const text = await res.text();
      if (text) {
        try { parsed = JSON.parse(text); msg = parsed && parsed.error ? String(parsed.error) : ''; } catch { msg = ''; }
      }
    } catch { /* 忽略读取失败 */ }
    if (!msg) msg = `请求失败（HTTP ${res.status}）`;
    const err = new ApiError(res.status, msg, { url, body: parsed });
    if (res.status === 401 && !publicRoute && typeof unauthorizedHandler === 'function') {
      try { unauthorizedHandler(err); } catch { /* 处理器异常不影响抛错 */ }
    }
    throw err;
  }

  if (expect === 'none') return null;
  if (expect === 'blob') return res.blob();
  if (expect === 'text') return res.text();
  if (expect === 'response') return res;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) return res.json();
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

const get = (path, query, opts = {}) => request('GET', path, { query, ...opts });
const post = (path, body, opts = {}) => request('POST', path, { body, ...opts });
const put = (path, body, opts = {}) => request('PUT', path, { body, ...opts });
const del = (path, query, opts = {}) => request('DELETE', path, { query, ...opts });

/* ------------------------------ 健康 / 认证 ------------------------------ */

export const health = () => get('/api/health');

export const auth = {
  status: () => get('/api/auth/status', null, { publicRoute: true }),
  setup: (payload) => post('/api/auth/setup', payload, { publicRoute: true }),
  login: (username, password) => post('/api/auth/login', { username, password }, { publicRoute: true }),
  logout: () => post('/api/auth/logout', {}),
  me: () => get('/api/auth/me'),
  changePassword: (oldPassword, newPassword) => post('/api/auth/change-password', {
    old_password: oldPassword,
    new_password: newPassword,
  }),
};

/* ------------------------------ 账号与授权 ------------------------------ */

export const users = {
  list: () => get('/api/users'),
  create: (payload) => post('/api/users', payload),
  update: (id, payload) => put(`/api/users/${id}`, payload),
  remove: (id) => del(`/api/users/${id}`),
  resetPassword: (id, password) => post(`/api/users/${id}/reset-password`, { password }),
  grants: (id) => get(`/api/users/${id}/grants`),
  setGrants: (id, grants) => put(`/api/users/${id}/grants`, { grants }),
};

/* ------------------------------ 成员 ------------------------------ */

export const members = {
  list: () => get('/api/members'),
  create: (payload) => post('/api/members', payload),
  get: (id) => get(`/api/members/${id}`),
  update: (id, payload) => put(`/api/members/${id}`, payload),
  remove: (id) => del(`/api/members/${id}`),
};

/* ------------------------------ 病历 ------------------------------ */

export const records = {
  list: (query = {}) => get('/api/records', query),
  create: (payload) => post('/api/records', payload),
  get: (id) => get(`/api/records/${id}`),
  update: (id, payload) => put(`/api/records/${id}`, payload),
  remove: (id) => del(`/api/records/${id}`),
  verify: (id, labResultIds = []) => post(`/api/records/${id}/verify`, { lab_result_ids: labResultIds }),
  setGrants: (id, grants) => put(`/api/records/${id}/grants`, { grants }),
};

/* ------------------------------ 附件 ------------------------------ */

export const files = {
  list: (query = {}) => get('/api/files', query),
  get: (id) => get(`/api/files/${id}`),
  update: (id, payload) => put(`/api/files/${id}`, payload),
  remove: (id) => del(`/api/files/${id}`, { confirm: 'true' }),
  /** 批量删除（owner/admin）：后端逐条复用单删逻辑，返回 { results, deleted, failed } */
  batchDelete: (ids) => post('/api/files/batch-delete', { ids, confirm: true }),
  /** HEAD 探测（存在性 / 大小 / 类型），不取正文 */
  probe: (id) => request('HEAD', `/api/file/${id}`, { expect: 'none' }),
  /** 原件地址（浏览器直连，支持 Range；?download=1 强制附件） */
  url: (id, { download = false } = {}) => `/api/file/${id}${download ? '?download=1' : ''}`,
  blob: (id) => request('GET', `/api/file/${id}`, { expect: 'blob' }),
  /**
   * 上传单个文件：请求体为原始字节，文件名走 X-File-Name（URL 编码）。
   * @param {File|Blob} file
   * @param {{member_id:number, record_id?:number|null, doc_kind?:string, page_count?:number, description?:string}} meta
   */
  upload: (file, meta) => request('POST', '/api/upload', {
    query: {
      member_id: meta.member_id,
      record_id: meta.record_id ?? '',
      doc_kind: meta.doc_kind || '其他',
      page_count: meta.page_count ?? 0,
      description: meta.description || '',
    },
    raw: true,
    body: file,
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name || '未命名文件'),
    },
  }),
};

/* ------------------------------ 检查指标 ------------------------------ */

export const lab = {
  list: (query = {}) => get('/api/lab-results', query),
  unmatched: () => get('/api/lab-results/unmatched'),
  create: (payload) => post('/api/lab-results', payload),
  get: (id) => get(`/api/lab-results/${id}`),
  update: (id, payload) => put(`/api/lab-results/${id}`, payload),
  remove: (id) => del(`/api/lab-results/${id}`),
  confirm: (id) => post(`/api/lab-results/${id}/confirm`, {}),
};

export const indicators = {
  list: (query = {}) => get('/api/indicators', query),
  create: (payload) => post('/api/indicators', payload),
  get: (id) => get(`/api/indicators/${id}`),
  update: (id, payload) => put(`/api/indicators/${id}`, payload),
  remove: (id) => del(`/api/indicators/${id}`),
  trend: (id, query = {}) => get(`/api/indicators/${id}/trend`, query),
};

/* ------------------------------ 费用 ------------------------------ */

export const costs = {
  list: (query = {}) => get('/api/costs', query),
  summary: (query = {}) => get('/api/costs/summary', query),
  create: (payload) => post('/api/costs', payload),
  get: (id) => get(`/api/costs/${id}`),
  update: (id, payload) => put(`/api/costs/${id}`, payload),
  remove: (id) => del(`/api/costs/${id}`),
};

/* ------------------------------ 保单 ------------------------------ */

export const policies = {
  list: (query = {}) => get('/api/policies', query),
  create: (payload) => post('/api/policies', payload),
  get: (id) => get(`/api/policies/${id}`),
  update: (id, payload) => put(`/api/policies/${id}`, payload),
  remove: (id) => del(`/api/policies/${id}`),
};

/* ------------------------------ 检索 / 概览 / 提醒 ------------------------------ */

export const search = (query) => get('/api/search', query);
export const overview = () => get('/api/overview');
export const reminders = () => get('/api/reminders');

/* ------------------------------ 备份 / 导出 / 设置 ------------------------------ */

export const backup = {
  /** 流式 zip（owner/admin） */
  blob: () => request('GET', '/api/backup', { expect: 'blob' }),
  url: () => '/api/backup',
};

export const exportData = {
  json: (memberId) => get('/api/export', memberId ? { member_id: memberId } : null),
  url: (memberId) => (memberId ? `/api/export?member_id=${memberId}` : '/api/export'),
};

export const settings = {
  get: () => get('/api/settings'),
  update: (patch) => put('/api/settings', { settings: patch }),
};

/* ------------------------------ 分享（登录侧） ------------------------------ */

export const shares = {
  list: () => get('/api/shares'),
  create: (payload) => post('/api/shares', payload),
  revoke: (id) => del(`/api/shares/${id}`),
};

/* ------------------------------ AI ------------------------------ */

export const ai = {
  config: () => get('/api/ai/config'),
  updateConfig: (payload) => put('/api/ai/config', payload),
  test: (payload = {}) => post('/api/ai/test', payload),
  createJob: (memberId, fileIds) => post('/api/ai/jobs', { member_id: memberId, file_ids: fileIds }),
  job: (id) => get(`/api/ai/jobs/${id}`),
  submitPage: (jobId, { file_id, page, image_b64 }) => post(`/api/ai/jobs/${jobId}/pages`, { file_id, page, image_b64 }),
  extract: (jobId) => post(`/api/ai/jobs/${jobId}/extract`, {}),
  commit: (jobId, payload) => post(`/api/ai/jobs/${jobId}/commit`, payload),
  retry: (jobId, stage) => post(`/api/ai/jobs/${jobId}/retry`, stage ? { stage } : {}),
  consult: (payload) => post('/api/ai/consult', payload),
  chats: (memberId) => get('/api/ai/chats', memberId ? { member_id: memberId } : null),
  chat: (id) => get(`/api/ai/chats/${id}`),
  removeChat: (id) => del(`/api/ai/chats/${id}`),
};

/* ------------------------------ 公开分享（免登录） ------------------------------ */

export const publicShares = {
  meta: (token) => get(`/api/public/shares/${encodeURIComponent(token)}`, null, { publicRoute: true }),
  unlock: (token, password) => post(`/api/public/shares/${encodeURIComponent(token)}`, { password }, { publicRoute: true }),
  fileUrl: (token, fileId, { download = false } = {}) =>
    `/api/public/shares/${encodeURIComponent(token)}/files/${fileId}${download ? '?download=1' : ''}`,
};

/** 触发浏览器下载（Blob 或同源 URL） */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || '';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export default {
  ApiError, health, auth, users, members, records, files, lab, indicators, costs, policies,
  search, overview, reminders, backup, exportData, settings, shares, ai, publicShares,
  setUnauthorizedHandler, downloadBlob,
};
