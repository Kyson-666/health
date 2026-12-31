'use strict';
/**
 * 权限模型（v2 §4.1 角色能力表 / §4.2 有效权限解析）。
 *
 * - owner / admin：隐式全量
 * - 记录级授权优先于成员级：record_grants 存在即以记录级 scope 判定，不再回退成员级
 * - viewer：只读（即便被授予 write 也不可写）
 * - 详情接口对不可见资源返回 404（避免存在性探测）；写接口对只读范围返回 403
 */
const { prep } = require('./db');
const { HttpError } = require('./http');

const ROLES = ['owner', 'admin', 'member', 'viewer'];

/** v2 §4.1 角色能力表（true=允许；'all'/'granted'/'read_only'/'own_rw' 为该能力的粒度说明） */
const ROLE_CAPS = {
  /* 登录 / 查看「我的」 */
  login_self: { owner: true, admin: true, member: true, viewer: true },
  /* 读写被授权的成员数据 */
  access_granted_data: { owner: 'all', admin: 'all', member: 'granted', viewer: 'read_only' },
  /* 新建成员 / 删除成员 */
  manage_members: { owner: true, admin: false, member: false, viewer: false },
  /* 账号管理（建号 / 禁用 / 改角色 / 重置密码） */
  manage_users: { owner: true, admin: false, member: false, viewer: false },
  /* 授权变更（member_grants / record_grants） */
  manage_grants: { owner: true, admin: true, member: false, viewer: false },
  /* 创建 / 撤销分享 */
  manage_shares: { owner: true, admin: true, member: 'own_rw', viewer: false },
  /* 备份导出 / 恢复 */
  backup_restore: { owner: true, admin: true, member: false, viewer: false },
  /* 删除原件 */
  delete_originals: { owner: true, admin: true, member: false, viewer: false },
  /* AI 配置 / 指标字典维护 */
  manage_ai_indicators: { owner: true, admin: true, member: false, viewer: false },
};

const CAP_NAMES = Object.keys(ROLE_CAPS);

/** 取某角色在某能力上的原始取值（未定义返回 false） */
function cap(user, name) {
  if (!user || !user.role) return false;
  const row = ROLE_CAPS[name];
  if (!row) return false;
  const v = row[user.role];
  return v === undefined ? false : v;
}

/** 能力是否被授予（粒度说明值同样视为「授予」） */
function hasCap(user, name) {
  const v = cap(user, name);
  return v === true || v === 'all' || v === 'granted' || v === 'read_only' || v === 'own_rw';
}

function isFullAccess(user) {
  return !!user && (user.role === 'owner' || user.role === 'admin');
}

function recordGrant(db, userId, recordId) {
  return prep(db, 'SELECT scope FROM record_grants WHERE user_id = ? AND record_id = ?').get(userId, recordId) || null;
}

function memberGrant(db, userId, memberId) {
  return prep(db, 'SELECT scope FROM member_grants WHERE user_id = ? AND member_id = ?').get(userId, memberId) || null;
}

/**
 * 是否可读。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id:number, role:string}|null} user
 * @param {{member_id?: number|null, record_id?: number|null}} target
 */
function canRead(db, user, target = {}) {
  if (!user) return false;
  if (isFullAccess(user)) return true;
  const memberId = target.member_id ?? null;
  const recordId = target.record_id ?? null;
  if (recordId !== null) {
    if (recordGrant(db, user.id, recordId)) return true;   // 记录级存在即可读（read / write）
  }
  if (memberId !== null) {
    if (memberGrant(db, user.id, memberId)) return true;
  }
  return false;
}

/**
 * 是否可写。记录级授权存在即以记录级 scope 判定（不回退成员级）。
 */
function canWrite(db, user, target = {}) {
  if (!user) return false;
  if (isFullAccess(user)) return true;
  if (user.role === 'viewer') return false;                // viewer 只读
  const memberId = target.member_id ?? null;
  const recordId = target.record_id ?? null;
  if (recordId !== null) {
    const rg = recordGrant(db, user.id, recordId);
    if (rg) return rg.scope === 'write';
  }
  if (memberId !== null) {
    const mg = memberGrant(db, user.id, memberId);
    if (mg) return mg.scope === 'write';
  }
  return false;
}

/** 可见成员 id 列表（owner/admin 全量；其余按成员级授权） */
function accessibleMemberIds(db, user) {
  if (!user) return [];
  if (isFullAccess(user)) return prep(db, 'SELECT id FROM members ORDER BY id').all().map((r) => r.id);
  return prep(db, 'SELECT member_id AS id FROM member_grants WHERE user_id = ? ORDER BY member_id').all(user.id).map((r) => r.id);
}

/** 可见病历 id 列表（记录级授权 ∪ 成员级授权成员的病历） */
function accessibleRecordIds(db, user) {
  if (!user) return [];
  if (isFullAccess(user)) return prep(db, 'SELECT id FROM records ORDER BY id').all().map((r) => r.id);
  return prep(db, `SELECT r.id FROM records r
    WHERE r.id IN (SELECT record_id FROM record_grants WHERE user_id = ?)
       OR r.member_id IN (SELECT member_id FROM member_grants WHERE user_id = ?)
    ORDER BY r.id`).all(user.id, user.id).map((r) => r.id);
}

/**
 * 列表过滤用的 SQL 片段（按 member_id / record_id 列做可见范围过滤）。
 * @param {{id:number, role:string}} user
 * @param {string} memberCol 例如 'l.member_id'
 * @param {string|null} recordCol 例如 'l.record_id'（无则传 null）
 * @returns {{sql: string, args: any[]}}
 */
function grantScope(user, memberCol, recordCol) {
  if (isFullAccess(user)) return { sql: '1=1', args: [] };
  if (recordCol) {
    return {
      sql: `(${memberCol} IN (SELECT member_id FROM member_grants WHERE user_id = ?)`
        + ` OR ${recordCol} IN (SELECT record_id FROM record_grants WHERE user_id = ?))`,
      args: [user.id, user.id],
    };
  }
  return { sql: `${memberCol} IN (SELECT member_id FROM member_grants WHERE user_id = ?)`, args: [user.id] };
}

/** 读校验：不可见一律 404（不泄露存在性） */
function requireRead(db, user, target) {
  if (!canRead(db, user, target)) throw new HttpError(404, '资源不存在');
}

/** 写校验：不可见 404；可见但只读 403 */
function requireWrite(db, user, target) {
  if (!canRead(db, user, target)) throw new HttpError(404, '资源不存在');
  if (!canWrite(db, user, target)) throw new HttpError(403, '当前账号对该范围只有只读权限');
}

/** 角色能力校验 */
function requireCap(user, name, msg) {
  if (!hasCap(user, name)) throw new HttpError(403, msg || '当前角色无权执行该操作');
}

/**
 * 只读权限快照（GET /api/auth/me|status|login 响应的 perms 字段）。
 * 供前端门控写入口使用：判定全部复用 canWrite / hasCap，前端不得复制 acl 规则。
 * @returns {{role:string, full:boolean, writable_member_ids:number[], writable_record_ids:number[], caps:Object<string,boolean>}}
 *   - owner / admin：full=true，writable 列表 = 全部 members / records
 *   - viewer：writable 列表恒 []（acl.canWrite 对 viewer 恒 false，即便被授 write）
 *   - member：逐条走 canWrite（成员级 scope='write' 与记录级 record_grants scope='write'）
 */
function permsFor(db, user) {
  const caps = {};
  for (const name of CAP_NAMES) caps[name] = hasCap(user, name);
  const perms = {
    role: user ? String(user.role || '') : '',
    full: isFullAccess(user),
    writable_member_ids: [],
    writable_record_ids: [],
    caps,
  };
  if (!user) return perms;
  if (perms.full) {
    perms.writable_member_ids = prep(db, 'SELECT id FROM members ORDER BY id').all().map((r) => r.id);
    perms.writable_record_ids = prep(db, 'SELECT id FROM records ORDER BY id').all().map((r) => r.id);
    return perms;
  }
  if (user.role === 'viewer') return perms;   // canWrite 对 viewer 恒 false，无需逐条枚举
  // member：与写路径同口径逐条判定（避免与 canWrite 出现第二份判定规则）
  for (const m of prep(db, 'SELECT id FROM members ORDER BY id').all()) {
    if (canWrite(db, user, { member_id: m.id })) perms.writable_member_ids.push(m.id);
  }
  for (const r of prep(db, 'SELECT id, member_id FROM records ORDER BY id').all()) {
    if (canWrite(db, user, { member_id: r.member_id, record_id: r.id })) perms.writable_record_ids.push(r.id);
  }
  return perms;
}

module.exports = {
  ROLES,
  ROLE_CAPS,
  CAP_NAMES,
  cap,
  hasCap,
  isFullAccess,
  recordGrant,
  memberGrant,
  canRead,
  canWrite,
  accessibleMemberIds,
  accessibleRecordIds,
  grantScope,
  requireRead,
  requireWrite,
  requireCap,
  permsFor,
};
