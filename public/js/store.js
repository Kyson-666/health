/**
 * 全局状态（极简）：当前用户 / 角色 / 可见成员 id（GET /api/auth/me）、perms 权限快照、设置缓存、简易订阅。
 * 不做持久化：刷新页面重新拉取；登录 / 退出时显式 reset。
 *
 * perms（GET /api/auth/me 的 r.perms，后端 src/acl.js permsFor）：
 *   { role, full, writable_member_ids:number[], writable_record_ids:number[], caps:{<CAP_NAME>:bool} }
 * 门控原则（安全关键）：未加载 perms 时 canWrite* 一律 false（仅 full 判断基于 role），
 * 即「宁可不渲染写入口，也不给只读用户一个可点开就 403 的按钮」。
 * 登录 / 切换账号必须 reset() 后重新 loadMe（p01-login 已实现），防止上一账号权限残留。
 */
import { auth as authApi, settings as settingsApi } from './api.js';

const state = {
  user: null,          // { id, username, display_name, role, status }
  role: '',
  memberIds: [],       // 可见成员 id（owner/admin 为全量）
  perms: null,         // { role, full, writable_member_ids, writable_record_ids, caps }
  meLoaded: false,
  settings: null,      // GET /api/settings 的 settings 对象
  settingsLoaded: false,
};

const subs = new Set();
let mePromise = null;
let settingsPromise = null;

/** 订阅状态变化，返回取消函数。fn(state, what)，what ∈ 'me' | 'settings' | 'reset' */
export function subscribe(fn) {
  subs.add(fn);
  return () => subs.delete(fn);
}

function emit(what) {
  for (const fn of [...subs]) {
    try { fn(state, what); } catch (e) { console.error('[store] 订阅者异常', e); }
  }
}

export function getState() { return state; }
export function getUser() { return state.user; }
export function isAuthed() { return !!state.user; }
export function isFullAccess() { return state.role === 'owner' || state.role === 'admin'; }
export function canSeeMember(id) {
  if (isFullAccess()) return true;
  return state.memberIds.includes(Number(id));
}
export function getRole() { return state.role; }

/* ------------------------------ perms 门控（消费后端 perms，不复制 acl 规则） ------------------------------ */

/** 角色 是否 owner/admin（full 判断基于 role，perms 未加载时也可用） */
export function isFullRole() { return isFullAccess(); }

/** 当前权限快照（未加载返回 null；调用方需自行判空） */
export function getPerms() { return state.perms || null; }

/** 成员是否实际可写：owner/admin → true；否则 perms.writable_member_ids；未加载 perms → false */
export function canWriteMember(memberId) {
  if (isFullAccess()) return true;
  const p = state.perms;
  if (!p) return false;
  if (p.full) return true;
  const ids = Array.isArray(p.writable_member_ids) ? p.writable_member_ids : [];
  return ids.includes(Number(memberId));
}

/**
 * 病历是否实际可写。
 * @param {number|string|{id?:number|string, member_id?:number|string}|null} rec 数字/字符串 id，
 *   或含 id（+member_id）的对象；对象无有效 id 时回落 canWriteMember(member_id)（新建记录场景）。
 */
export function canWriteRecord(rec) {
  if (isFullAccess()) return true;
  const p = state.perms;
  if (!p) return false;
  if (p.full) return true;
  if (rec === null || rec === undefined) return false;
  if (typeof rec === 'number' || typeof rec === 'string') {
    const id = Number(rec);
    if (!Number.isFinite(id)) return false;
    const ids = Array.isArray(p.writable_record_ids) ? p.writable_record_ids : [];
    return ids.includes(id);
  }
  const id = Number(rec.id);
  if (Number.isFinite(id) && id > 0) {
    const ids = Array.isArray(p.writable_record_ids) ? p.writable_record_ids : [];
    return ids.includes(id);
  }
  return canWriteMember(rec.member_id);
}

/** 是否至少对一个成员可写（决定「添加资料」等全局写入口） */
export function canWriteAnyMember() {
  if (isFullAccess()) return true;
  const p = state.perms;
  if (!p) return false;
  if (p.full) return true;
  return (Array.isArray(p.writable_member_ids) ? p.writable_member_ids.length : 0) > 0;
}

/** 角色能力位（acl.CAP_NAMES 之一，如 manage_members / backup_restore / delete_originals）；未加载 perms → false */
export function hasCap(name) {
  const p = state.perms;
  return !!(p && p.caps && p.caps[name] === true);
}

/** 拉取当前用户（带缓存；401 → null，不抛错） */
export async function loadMe({ force = false } = {}) {
  if (!force && state.meLoaded) return state.user;
  if (!force && mePromise) return mePromise;
  mePromise = (async () => {
    try {
      const r = await authApi.me();
      state.user = r.user || null;
      state.role = r.role || (r.user && r.user.role) || '';
      state.memberIds = Array.isArray(r.member_ids) ? r.member_ids.map(Number) : [];
      state.perms = r.perms && typeof r.perms === 'object' ? r.perms : null;
      state.meLoaded = true;
      emit('me');
      return state.user;
    } catch (e) {
      state.user = null;
      state.role = '';
      state.memberIds = [];
      state.perms = null;
      state.meLoaded = true;
      emit('me');
      if (e && e.status === 401) return null;
      throw e;
    } finally {
      mePromise = null;
    }
  })();
  return mePromise;
}

/** 设置缓存（GET /api/settings） */
export async function loadSettings({ force = false } = {}) {
  if (!force && state.settingsLoaded) return state.settings;
  if (!force && settingsPromise) return settingsPromise;
  settingsPromise = (async () => {
    try {
      const r = await settingsApi.get();
      state.settings = (r && r.settings) || {};
      state.settingsLoaded = true;
      emit('settings');
      return state.settings;
    } catch (e) {
      state.settings = {};
      state.settingsLoaded = true;
      if (e && e.status === 401) return state.settings;
      throw e;
    } finally {
      settingsPromise = null;
    }
  })();
  return settingsPromise;
}

export function getSetting(key, fallback = '') {
  if (!state.settings) return fallback;
  const v = state.settings[key];
  return v === undefined || v === null ? fallback : v;
}

/** 登录成功后直接写入（省一次请求）；perms 不在此写入：清空并把 meLoaded 置 false，
 *  让随后 loadMe() 真正请求 /api/auth/me 取到新账号的 perms（防上一账号权限残留） */
export function setUser(user) {
  state.user = user || null;
  state.role = (user && user.role) || '';
  state.perms = null;
  state.meLoaded = false;
  emit('me');
}

/** 退出 / 401 时清空（perms 一并清空，防止旧账号权限残留到下一会话） */
export function reset() {
  state.user = null;
  state.role = '';
  state.memberIds = [];
  state.perms = null;
  state.meLoaded = false;
  state.settings = null;
  state.settingsLoaded = false;
  emit('reset');
}

export default {
  subscribe, getState, getUser, isAuthed, isFullAccess, canSeeMember, getRole,
  isFullRole, getPerms, canWriteMember, canWriteRecord, canWriteAnyMember, hasCap,
  loadMe, loadSettings, getSetting, setUser, reset,
};
