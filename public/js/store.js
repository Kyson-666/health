/**
 * 全局状态（极简）：当前用户 / 角色 / 可见成员 id（GET /api/auth/me）、设置缓存、简易订阅。
 * 不做持久化：刷新页面重新拉取；登录 / 退出时显式 reset。
 */
import { auth as authApi, settings as settingsApi } from './api.js';

const state = {
  user: null,          // { id, username, display_name, role, status }
  role: '',
  memberIds: [],       // 可见成员 id（owner/admin 为全量）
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
      state.meLoaded = true;
      emit('me');
      return state.user;
    } catch (e) {
      state.user = null;
      state.role = '';
      state.memberIds = [];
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

/** 登录成功后直接写入（省一次请求） */
export function setUser(user) {
  state.user = user || null;
  state.role = (user && user.role) || '';
  state.meLoaded = !!user;
  emit('me');
}

/** 退出 / 401 时清空 */
export function reset() {
  state.user = null;
  state.role = '';
  state.memberIds = [];
  state.meLoaded = false;
  state.settings = null;
  state.settingsLoaded = false;
  emit('reset');
}

export default {
  subscribe, getState, getUser, isAuthed, isFullAccess, canSeeMember, getRole,
  loadMe, loadSettings, getSetting, setUser, reset,
};
