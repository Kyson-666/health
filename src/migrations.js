'use strict';
/**
 * 版本化增量迁移（v2 §3.4）。
 *
 * - schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT)
 * - MIGRATIONS 为有序数组，每项 {version, name, up(db)}；up 必须幂等（先查表/列/索引是否存在再改）
 * - 启动时自动执行；已应用版本跳过；npm run migrate 可手动执行
 * - 禁止 DROP 上游列、禁止改写上游既有列语义
 */
const { seedIndicators } = require('./indicators');

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name);
}

function indexExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
}

function columnExists(db, table, column) {
  if (!IDENT_RE.test(table)) throw new Error(`非法表名: ${table}`);
  if (!tableExists(db, table)) return false;
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

/** 幂等 ADD COLUMN：列已存在则跳过 */
function addColumn(db, table, column, ddl) {
  if (columnExists(db, table, column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

/** 幂等 CREATE TABLE：表已存在则跳过 */
function createTable(db, name, ddl) {
  if (tableExists(db, name)) return false;
  db.exec(ddl);
  return true;
}

/** 幂等 CREATE INDEX：索引已存在则跳过 */
function createIndex(db, name, ddl) {
  if (indexExists(db, name)) return false;
  db.exec(ddl);
  return true;
}

/* ------------------------------------------------------------------ */
/* v1：上游基线表（DDL 抄自上游 server.js v0.19.1，字段名与语义不变）        */
/* ------------------------------------------------------------------ */
function upUpstreamBase(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  gender      TEXT NOT NULL DEFAULT '',
  birth_date  TEXT NOT NULL DEFAULT '',
  relationship TEXT NOT NULL DEFAULT '',
  notes       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS records (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id       INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  category        TEXT NOT NULL DEFAULT '就诊记录',
  title           TEXT NOT NULL,
  visit_date      TEXT NOT NULL DEFAULT '',
  hospital        TEXT NOT NULL DEFAULT '',
  doctor          TEXT NOT NULL DEFAULT '',
  chief_complaint TEXT NOT NULL DEFAULT '',
  findings        TEXT NOT NULL DEFAULT '',
  diagnosis       TEXT NOT NULL DEFAULT '',
  treatment       TEXT NOT NULL DEFAULT '',
  notes           TEXT NOT NULL DEFAULT '',
  next_visit_date TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS files (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id     INTEGER REFERENCES members(id) ON DELETE CASCADE,
  record_id     INTEGER REFERENCES records(id) ON DELETE SET NULL,
  stored_name   TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type     TEXT NOT NULL DEFAULT 'application/octet-stream',
  size          INTEGER NOT NULL DEFAULT 0,
  description   TEXT NOT NULL DEFAULT '',
  uploaded_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_records_member ON records(member_id);
CREATE INDEX IF NOT EXISTS idx_files_member ON files(member_id);
CREATE INDEX IF NOT EXISTS idx_files_record ON files(record_id);
CREATE TABLE IF NOT EXISTS ai_chats (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id  INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  title      TEXT NOT NULL DEFAULT '',
  record_ids TEXT NOT NULL DEFAULT '[]',
  kind       TEXT NOT NULL DEFAULT 'chat',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS ai_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    INTEGER NOT NULL REFERENCES ai_chats(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,
  content    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_ai_chats_member ON ai_chats(member_id);
CREATE INDEX IF NOT EXISTS idx_ai_messages_chat ON ai_messages(chat_id);
`);
  // 上游历史升级列（幂等）：更早版本的库可能缺 findings / kind
  addColumn(db, 'records', 'findings', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'ai_chats', 'kind', "TEXT NOT NULL DEFAULT 'chat'");
}

/* ------------------------------------------------------------------ */
/* v2：上游表扩展列（v2 §3.3，只增不改）                                    */
/* ------------------------------------------------------------------ */
function upUpstreamExt(db) {
  addColumn(db, 'records', 'department', "TEXT DEFAULT ''");
  addColumn(db, 'records', 'exam_item', "TEXT DEFAULT ''");
  addColumn(db, 'records', 'source', "TEXT DEFAULT 'manual'");
  addColumn(db, 'records', 'ai_confidence', 'REAL');
  addColumn(db, 'records', 'verified', 'INTEGER DEFAULT 1');
  addColumn(db, 'files', 'doc_kind', "TEXT DEFAULT '其他'");
  addColumn(db, 'files', 'sha256', "TEXT DEFAULT ''");
  addColumn(db, 'files', 'page_count', 'INTEGER DEFAULT 0');
}

/* ------------------------------------------------------------------ */
/* v3：账号、会话、限速、授权、分享（v2 §3.2）                               */
/* ------------------------------------------------------------------ */
function upAccountsAcl(db) {
  createTable(db, 'users', `CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,                    -- JSON {salt,hash}，scrypt N=16384 r=8 p=1
  role          TEXT NOT NULL DEFAULT 'member',   -- owner | admin | member | viewer
  status        TEXT NOT NULL DEFAULT 'active',   -- active | disabled
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  last_login_at TEXT NOT NULL DEFAULT ''
);`);

  createTable(db, 'sessions', `CREATE TABLE sessions (
  sid_hash     TEXT PRIMARY KEY,                  -- sha256(sid)
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  ip           TEXT NOT NULL DEFAULT '',
  ua           TEXT NOT NULL DEFAULT ''
);`);
  createIndex(db, 'idx_sessions_user', 'CREATE INDEX idx_sessions_user ON sessions(user_id);');

  createTable(db, 'login_fails', `CREATE TABLE login_fails (
  ip       TEXT NOT NULL,
  username TEXT NOT NULL,
  count    INTEGER NOT NULL DEFAULT 0,
  until    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (ip, username)
);`);

  createTable(db, 'member_grants', `CREATE TABLE member_grants (
  user_id    INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  member_id  INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL DEFAULT 'read',           -- read | write
  granted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (user_id, member_id)
);`);

  createTable(db, 'record_grants', `CREATE TABLE record_grants (
  user_id    INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  record_id  INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL DEFAULT 'read',
  granted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (user_id, record_id)
);`);

  createTable(db, 'shares', `CREATE TABLE shares (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash     TEXT NOT NULL UNIQUE,              -- sha256(token)，token 本身只在创建时返回一次
  resource_type  TEXT NOT NULL,                     -- record | file | policy
  resource_id    INTEGER NOT NULL,
  created_by     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  expires_at     TEXT NOT NULL DEFAULT '',          -- 空=不过期（默认必须给 7 天）
  password_hash  TEXT NOT NULL DEFAULT '',          -- 空=免密
  allow_download INTEGER NOT NULL DEFAULT 1,
  max_views      INTEGER NOT NULL DEFAULT 0,        -- 0=不限
  view_count     INTEGER NOT NULL DEFAULT 0,
  revoked_at     TEXT NOT NULL DEFAULT '',
  note           TEXT NOT NULL DEFAULT ''
);`);
  createIndex(db, 'idx_shares_res', 'CREATE INDEX idx_shares_res ON shares(resource_type, resource_id);');
}

/* ------------------------------------------------------------------ */
/* v4：AI 识别任务与审计（v2 §3.2）                                        */
/* ------------------------------------------------------------------ */
function upAiAudit(db) {
  createTable(db, 'ai_jobs', `CREATE TABLE ai_jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_id   INTEGER REFERENCES members(id) ON DELETE SET NULL,
  status      TEXT NOT NULL DEFAULT 'queued',       -- queued | running | done | failed
  stage       TEXT NOT NULL DEFAULT 'upload',       -- upload | transcribe | extract | normalize | ready
  pages_total INTEGER NOT NULL DEFAULT 0,
  pages_done  INTEGER NOT NULL DEFAULT 0,
  payload     TEXT NOT NULL DEFAULT '{}',           -- JSON：file_ids、模型、模式
  transcript  TEXT NOT NULL DEFAULT '[]',           -- JSON：[{page, text, file_id}]
  draft       TEXT NOT NULL DEFAULT '{}',           -- JSON：病历草稿 + items + cost
  error       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);`);

  createTable(db, 'audit_logs', `CREATE TABLE audit_logs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action        TEXT NOT NULL,   -- login | login_fail | user_change | grant_change | share_create | share_revoke | share_view | file_delete | record_delete | backup | verify
  resource_type TEXT NOT NULL DEFAULT '',
  resource_id   INTEGER,
  ip            TEXT NOT NULL DEFAULT '',
  detail        TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);`);
  createIndex(db, 'idx_audit_created', 'CREATE INDEX idx_audit_created ON audit_logs(created_at DESC);');
}

/* ------------------------------------------------------------------ */
/* v5：指标字典、检查指标、费用、保单（v2 §3.2）                             */
/* ------------------------------------------------------------------ */
function upClinical(db) {
  createTable(db, 'indicators', `CREATE TABLE indicators (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name_std     TEXT NOT NULL UNIQUE,
  aliases      TEXT NOT NULL DEFAULT '[]',          -- JSON 数组
  unit_default TEXT NOT NULL DEFAULT '',
  ref_template TEXT NOT NULL DEFAULT '',
  grp          TEXT NOT NULL DEFAULT '',            -- 生化/血常规/甲功/肿瘤标志物…（group 是 SQL 关键字）
  chart_sort   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);`);

  createTable(db, 'lab_results', `CREATE TABLE lab_results (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id     INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  member_id     INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  indicator_raw TEXT NOT NULL DEFAULT '',
  indicator_id  INTEGER REFERENCES indicators(id) ON DELETE SET NULL,
  value_num     REAL,
  value_text    TEXT NOT NULL DEFAULT '',
  unit          TEXT NOT NULL DEFAULT '',
  ref_low       REAL,
  ref_high      REAL,
  ref_text      TEXT NOT NULL DEFAULT '',
  flag          TEXT NOT NULL DEFAULT 'normal',     -- normal | high | low | abnormal_text
  abnormal_note TEXT NOT NULL DEFAULT '',
  report_date   TEXT NOT NULL DEFAULT '',
  source_page   INTEGER,
  source_span   TEXT NOT NULL DEFAULT '',           -- JSON {page,start,end}
  confidence    REAL,
  confirmed     INTEGER NOT NULL DEFAULT 0,         -- 0 不进趋势图
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);`);
  createIndex(db, 'idx_lab_member_date', 'CREATE INDEX idx_lab_member_date ON lab_results(member_id, report_date);');
  createIndex(db, 'idx_lab_indicator', 'CREATE INDEX idx_lab_indicator   ON lab_results(indicator_id, member_id, report_date);');
  createIndex(db, 'idx_lab_record', 'CREATE INDEX idx_lab_record      ON lab_results(record_id);');

  createTable(db, 'costs', `CREATE TABLE costs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id        INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  record_id        INTEGER REFERENCES records(id) ON DELETE SET NULL,
  pay_date         TEXT NOT NULL DEFAULT '',
  hospital         TEXT NOT NULL DEFAULT '',
  item             TEXT NOT NULL DEFAULT '',
  category         TEXT NOT NULL DEFAULT '门诊',     -- 门诊/住院/检查/药品/疫苗/体检/器械/其他
  amount_total     REAL NOT NULL DEFAULT 0,
  amount_insurance REAL NOT NULL DEFAULT 0,
  amount_self      REAL NOT NULL DEFAULT 0,
  pay_method       TEXT NOT NULL DEFAULT '',
  invoice_no       TEXT NOT NULL DEFAULT '',
  note             TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);`);
  createIndex(db, 'idx_costs_member_date', 'CREATE INDEX idx_costs_member_date ON costs(member_id, pay_date);');

  createTable(db, 'insurance_policies', `CREATE TABLE insurance_policies (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id        INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  policy_no        TEXT NOT NULL DEFAULT '',
  insurer          TEXT NOT NULL DEFAULT '',
  product_name     TEXT NOT NULL DEFAULT '',
  type             TEXT NOT NULL DEFAULT '医疗险',   -- 医疗险/重疾险/意外险/寿险/惠民保/其他
  effective_date   TEXT NOT NULL DEFAULT '',
  expiry_date      TEXT NOT NULL DEFAULT '',
  premium          REAL NOT NULL DEFAULT 0,
  coverage_summary TEXT NOT NULL DEFAULT '',
  notes            TEXT NOT NULL DEFAULT '',
  attachment_id    INTEGER REFERENCES files(id) ON DELETE SET NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);`);
  createIndex(db, 'idx_policies_member', 'CREATE INDEX idx_policies_member ON insurance_policies(member_id, expiry_date);');
}

/* ------------------------------------------------------------------ */
/* v6：全文索引虚拟表（v2 §3.2；title/body 存 bigram 化文本，orig 存原文）   */
/* ------------------------------------------------------------------ */
function upDocsFts(db) {
  if (tableExists(db, 'docs_fts')) return false;
  db.exec(`CREATE VIRTUAL TABLE docs_fts USING fts5(
  kind, ref_id UNINDEXED, member_id UNINDEXED,
  title, body, orig UNINDEXED,
  tokenize='unicode61'
);`);
  return true;
}

/* ------------------------------------------------------------------ */
/* v7：内置指标字典冷启动（幂等 UPSERT）                                    */
/* ------------------------------------------------------------------ */
function upSeedIndicators(db) {
  seedIndicators(db);
}

/* ------------------------------------------------------------------ */
/* v8：问诊会话与病历的强绑定（ai_chats.record_id）                          */
/*                                                                     */
/* - record_id = 「该会话从哪份病历发起」的来源绑定，可空；与 record_ids       */
/*   （上下文预选数组）语义独立，后者不变                                     */
/* - ON DELETE SET NULL：病历删除时会话保留、来源置空（依赖 PRAGMA foreign_keys） */
/* - ADD COLUMN 在 SQLite 里不是幂等的（重复执行报 duplicate column），        */
/*   故必须走 addColumn 的 columnExists 前置判断；旧库升级不丢既有行（新列取 NULL） */
/* ------------------------------------------------------------------ */
function upConsultRecordBinding(db) {
  addColumn(db, 'ai_chats', 'record_id', 'INTEGER REFERENCES records(id) ON DELETE SET NULL');
  createIndex(db, 'idx_ai_chats_record', 'CREATE INDEX idx_ai_chats_record ON ai_chats(record_id);');
}

const MIGRATIONS = [
  { version: 1, name: 'upstream_base', up: upUpstreamBase },
  { version: 2, name: 'upstream_ext_columns', up: upUpstreamExt },
  { version: 3, name: 'accounts_acl_shares', up: upAccountsAcl },
  { version: 4, name: 'ai_jobs_audit_logs', up: upAiAudit },
  { version: 5, name: 'clinical_indicators_lab_costs_policies', up: upClinical },
  { version: 6, name: 'docs_fts', up: upDocsFts },
  { version: 7, name: 'seed_indicators', up: upSeedIndicators },
  { version: 8, name: 'ai_chats_record_binding', up: upConsultRecordBinding },
];

function ensureMigrationsTable(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT)');
}

/**
 * 执行全部未应用的迁移（每个迁移一个事务）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{applied: Array<{version:number,name:string}>, skipped: number[]}}
 */
function runMigrations(db) {
  ensureMigrationsTable(db);
  const done = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  const applied = [];
  const skipped = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.version)) { skipped.push(m.version); continue; }
    db.exec('BEGIN');
    try {
      m.up(db);
      db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(?, datetime('now','localtime'))").run(m.version);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw new Error(`迁移 v${m.version}(${m.name}) 失败: ${e.message}`);
    }
    applied.push({ version: m.version, name: m.name });
  }
  return { applied, skipped };
}

module.exports = {
  MIGRATIONS,
  runMigrations,
  ensureMigrationsTable,
  tableExists,
  indexExists,
  columnExists,
  addColumn,
};
