'use strict';
/**
 * 迁移测试：空库幂等、上游旧库升级不丢数据、up 自身幂等、PRAGMA 生效。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { openDb } = require('../src/db');
const { runMigrations, MIGRATIONS, tableExists, columnExists } = require('../src/migrations');

const NEW_TABLES = [
  'users', 'sessions', 'login_fails', 'member_grants', 'record_grants', 'shares',
  'ai_jobs', 'audit_logs', 'indicators', 'lab_results', 'costs', 'insurance_policies', 'docs_fts',
];
const UPSTREAM_TABLES = ['settings', 'members', 'records', 'files', 'ai_chats', 'ai_messages'];
const UPSTREAM_RECORD_COLUMNS = [
  'id', 'member_id', 'category', 'title', 'visit_date', 'hospital', 'doctor', 'chief_complaint',
  'findings', 'diagnosis', 'treatment', 'notes', 'next_visit_date', 'created_at', 'updated_at',
];
const UPSTREAM_FILE_COLUMNS = [
  'id', 'member_id', 'record_id', 'stored_name', 'original_name', 'mime_type', 'size',
  'description', 'uploaded_at',
];
const NEW_RECORD_COLUMNS = ['department', 'exam_item', 'source', 'ai_confidence', 'verified'];
const NEW_FILE_COLUMNS = ['doc_kind', 'sha256', 'page_count'];

/** 上游 v0.19.1 建表语句（抄自上游 server.js，字段名与语义不变） */
const UPSTREAM_DDL = `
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
`;

function tmpDb(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return path.join(dir, 'archive.db');
}

/** settings 是 KV 表（无 id 列），其余上游表按 id 排序 */
const orderBy = (name) => (name === 'settings' ? 'key' : 'id');

function schemaDump(db) {
  return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
}

function seedUpstreamData(db) {
  db.exec(UPSTREAM_DDL);
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('password_hash', '{"salt":"aa","hash":"bb"}');
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('session_secret', 'secret-xyz');
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('ai_base', 'https://example.invalid/v1');
  db.prepare("INSERT INTO members(id,name,gender,birth_date,relationship,notes) VALUES(1,'张三','男','1974-05-01','本人','上游备注')").run();
  db.prepare("INSERT INTO members(id,name,gender,birth_date,relationship,notes) VALUES(2,'李四','女','1978-09-09','配偶','')").run();
  db.prepare(`INSERT INTO records(id,member_id,category,title,visit_date,hospital,doctor,chief_complaint,findings,diagnosis,treatment,notes,next_visit_date)
    VALUES(1,1,'检查报告','胸部CT','2026-03-15','协和医院','王医生','咳嗽','右肺上叶肺结节，边界清','肺结节','随访','备注A','2026-06-15')`).run();
  db.prepare(`INSERT INTO records(id,member_id,category,title,visit_date,hospital,doctor,chief_complaint,findings,diagnosis,treatment,notes,next_visit_date)
    VALUES(2,1,'就诊记录','门诊','2026-01-02','社区医院','李医生','','血压 128/80','高血压','氨氯地平','备注B','')`).run();
  db.prepare(`INSERT INTO records(id,member_id,category,title,visit_date,hospital,doctor,chief_complaint,findings,diagnosis,treatment,notes,next_visit_date)
    VALUES(3,2,'体检报告','年度体检','2025-11-11','体检中心','','','各项正常','健康','','','')`).run();
  db.prepare("INSERT INTO files(id,member_id,record_id,stored_name,original_name,mime_type,size,description) VALUES(1,1,1,'a.pdf','报告.pdf','application/pdf',2048,'CT 原件')").run();
  db.prepare("INSERT INTO files(id,member_id,record_id,stored_name,original_name,mime_type,size,description) VALUES(2,2,NULL,'b.jpg','发票.jpg','image/jpeg',512,'发票')").run();
  db.prepare("INSERT INTO ai_chats(id,member_id,title,record_ids,kind) VALUES(1,1,'问诊记录','[1]','chat')").run();
  db.prepare("INSERT INTO ai_messages(id,chat_id,role,content) VALUES(1,1,'user','我最近咳嗽')").run();
  db.prepare("INSERT INTO ai_messages(id,chat_id,role,content) VALUES(2,1,'assistant','建议复查胸部 CT')").run();
}

test('openDb 设置 WAL / foreign_keys / busy_timeout', (t) => {
  const db = openDb(tmpDb(t, 'fhv-pragma-'));
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
});

test('空库迁移两次：第二次不报错、结构一致、schema_migrations 不重复', (t) => {
  const db = openDb(tmpDb(t, 'fhv-idem-'));
  t.after(() => db.close());

  const first = runMigrations(db);
  assert.equal(first.applied.length, MIGRATIONS.length);
  assert.deepEqual(first.applied.map((m) => m.version), MIGRATIONS.map((m) => m.version));

  const dump1 = schemaDump(db);
  const versions1 = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();

  const second = runMigrations(db);
  assert.equal(second.applied.length, 0, '第二次不应应用任何迁移');
  assert.equal(second.skipped.length, MIGRATIONS.length);

  const dump2 = schemaDump(db);
  assert.deepEqual(dump2, dump1, '第二次迁移后表结构应完全一致');

  const versions2 = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
  assert.deepEqual(versions2, versions1);
  assert.equal(versions2.length, MIGRATIONS.length);
  const distinct = new Set(versions2.map((r) => r.version));
  assert.equal(distinct.size, MIGRATIONS.length, 'schema_migrations 不应重复');

  for (const name of [...UPSTREAM_TABLES, ...NEW_TABLES]) {
    assert.ok(tableExists(db, name), `表 ${name} 应存在`);
  }
});

test('up 自身幂等：已迁移库上重放全部 up 不报错且不新增数据', (t) => {
  const db = openDb(tmpDb(t, 'fhv-upidem-'));
  t.after(() => db.close());
  runMigrations(db);
  seedUpstreamData(db);

  const before = {};
  for (const name of [...UPSTREAM_TABLES, 'indicators']) {
    before[name] = db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get().c;
  }
  for (const m of MIGRATIONS) m.up(db); // 直接重放，不经过版本表
  for (const name of [...UPSTREAM_TABLES, 'indicators']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get().c, before[name], `${name} 行数不应变化`);
  }
});

test('上游 v0.19.1 旧库升级：上游表行数与内容不变，新表新列全部就位', (t) => {
  const db = openDb(tmpDb(t, 'fhv-upgrade-'));
  t.after(() => db.close());
  seedUpstreamData(db);

  const before = {};
  for (const name of UPSTREAM_TABLES) {
    before[name] = db.prepare(`SELECT * FROM ${name} ORDER BY ${orderBy(name)}`).all();
  }
  // 旧库不应有新表/新列
  assert.equal(tableExists(db, 'users'), false);
  assert.equal(columnExists(db, 'records', 'department'), false);

  const result = runMigrations(db);
  assert.equal(result.applied.length, MIGRATIONS.length);

  // 1) 上游表行数与逐行内容完全不变
  for (const name of UPSTREAM_TABLES) {
    const after = db.prepare(`SELECT * FROM ${name} ORDER BY ${orderBy(name)}`).all();
    assert.equal(after.length, before[name].length, `${name} 行数应不变`);
    for (let i = 0; i < after.length; i++) {
      for (const key of Object.keys(before[name][i])) {
        assert.deepEqual(after[i][key], before[name][i][key], `${name} 第 ${i + 1} 行的 ${key} 不应变化`);
      }
    }
  }

  // 2) 上游既有列一个都不能少（禁止 DROP）
  for (const col of UPSTREAM_RECORD_COLUMNS) assert.ok(columnExists(db, 'records', col), `records.${col} 应保留`);
  for (const col of UPSTREAM_FILE_COLUMNS) assert.ok(columnExists(db, 'files', col), `files.${col} 应保留`);

  // 3) 关键语义列值未被改写
  const r1 = db.prepare('SELECT * FROM records WHERE id=1').get();
  assert.equal(r1.findings, '右肺上叶肺结节，边界清', '转录原文仍在 records.findings');
  assert.equal(r1.next_visit_date, '2026-06-15', '复诊日期仍在 records.next_visit_date');
  assert.equal(r1.doctor, '王医生');
  assert.equal(r1.treatment, '随访');
  const f1 = db.prepare('SELECT * FROM files WHERE id=1').get();
  assert.equal(f1.stored_name, 'a.pdf');
  assert.equal(f1.original_name, '报告.pdf');
  assert.equal(f1.size, 2048);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='password_hash'").get().value, '{"salt":"aa","hash":"bb"}');
  assert.equal(db.prepare('SELECT kind FROM ai_chats WHERE id=1').get().kind, 'chat');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_messages').get().c, 2);

  // 4) 新列就位且旧行拿到默认值
  for (const col of NEW_RECORD_COLUMNS) assert.ok(columnExists(db, 'records', col), `records.${col} 应存在`);
  for (const col of NEW_FILE_COLUMNS) assert.ok(columnExists(db, 'files', col), `files.${col} 应存在`);
  assert.equal(r1.department, '');
  assert.equal(r1.exam_item, '');
  assert.equal(r1.source, 'manual');
  assert.equal(r1.ai_confidence, null);
  assert.equal(r1.verified, 1);
  assert.equal(f1.doc_kind, '其他');
  assert.equal(f1.sha256, '');
  assert.equal(f1.page_count, 0);

  // 5) 新表就位 + 指标字典已冷启动
  for (const name of NEW_TABLES) assert.ok(tableExists(db, name), `新表 ${name} 应存在`);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM indicators').get().c, 31);

  // 6) 新索引就位
  for (const idx of ['idx_sessions_user', 'idx_shares_res', 'idx_audit_created', 'idx_lab_member_date', 'idx_lab_indicator', 'idx_lab_record', 'idx_costs_member_date', 'idx_policies_member']) {
    const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(idx);
    assert.ok(row, `索引 ${idx} 应存在`);
  }
});

test('更早版本上游库（缺 findings / ai_chats.kind）升级后补列且数据不丢', (t) => {
  const db = openDb(tmpDb(t, 'fhv-legacy-'));
  t.after(() => db.close());
  db.exec(UPSTREAM_DDL);
  db.exec('ALTER TABLE records DROP COLUMN findings');   // 模拟更早版本：列不存在
  db.exec('ALTER TABLE ai_chats DROP COLUMN kind');
  db.prepare("INSERT INTO members(id,name) VALUES(1,'张三')").run();
  db.prepare("INSERT INTO records(id,member_id,title) VALUES(1,1,'旧记录')").run();
  db.prepare("INSERT INTO ai_chats(id,member_id,title) VALUES(1,1,'旧会话')").run();

  runMigrations(db);

  assert.ok(columnExists(db, 'records', 'findings'));
  assert.ok(columnExists(db, 'ai_chats', 'kind'));
  assert.equal(db.prepare('SELECT findings FROM records WHERE id=1').get().findings, '');
  assert.equal(db.prepare('SELECT kind FROM ai_chats WHERE id=1').get().kind, 'chat');
  assert.equal(db.prepare('SELECT title FROM records WHERE id=1').get().title, '旧记录');
});

/* ---------------- v8：ai_chats.record_id（问诊会话 ← 来源病历强绑定） ---------------- */

test('v8 ai_chats.record_id：旧库补列不丢数据、重放幂等、外键 SET NULL 生效', (t) => {
  const db = openDb(tmpDb(t, 'fhv-v8-'));
  t.after(() => db.close());

  // 未升级的上游库（UPSTREAM_DDL 里没有 record_id）+ 既有会话数据
  db.exec(UPSTREAM_DDL);
  db.prepare("INSERT INTO members(id,name) VALUES(1,'张三')").run();
  db.prepare("INSERT INTO records(id,member_id,title) VALUES(1,1,'胸部CT'),(2,1,'门诊')").run();
  db.prepare("INSERT INTO ai_chats(id,member_id,title,record_ids,kind) VALUES(1,1,'旧会话','[1]','chat')").run();
  assert.equal(columnExists(db, 'ai_chats', 'record_id'), false, '升级前不应存在 record_id');

  runMigrations(db);

  // 1) 列与索引就位，既有行拿到 NULL、原数据不变
  assert.ok(MIGRATIONS.some((m) => m.version === 8), 'MIGRATIONS 应包含 v8');
  assert.ok(columnExists(db, 'ai_chats', 'record_id'), 'v8 应补上 ai_chats.record_id');
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_ai_chats_record'").get(), '索引 idx_ai_chats_record 应就位');
  const upgraded = db.prepare('SELECT * FROM ai_chats WHERE id=1').get();
  assert.equal(upgraded.record_id, null, '既有会话默认未绑定来源病历');
  assert.equal(upgraded.title, '旧会话', '既有会话数据不得丢失');
  assert.equal(upgraded.record_ids, '[1]', 'record_ids 预选数组语义不变');
  assert.ok(db.prepare('SELECT 1 FROM schema_migrations WHERE version = 8').get(), 'schema_migrations 应记录已应用 v8');

  // 2) 外键：合法值可写，不存在的病历被拒绝（口径与路由层 404 互为兜底）
  db.prepare('UPDATE ai_chats SET record_id = 1 WHERE id = 1').run();
  assert.equal(db.prepare('SELECT record_id FROM ai_chats WHERE id=1').get().record_id, 1);
  assert.throws(() => db.prepare('UPDATE ai_chats SET record_id = 999 WHERE id = 1').run(), /FOREIGN KEY/);

  // 3) 幂等：直接重放 v8（绕过版本表）不得报 duplicate column，也不得重复建索引
  const v8 = MIGRATIONS.find((m) => m.version === 8);
  assert.doesNotThrow(() => v8.up(db), 'v8 第二次执行应跳过 ADD COLUMN');
  assert.doesNotThrow(() => v8.up(db), 'v8 第三次执行仍应无副作用');
  assert.equal(db.prepare('PRAGMA table_info(ai_chats)').all().filter((c) => c.name === 'record_id').length, 1);

  // 4) 病历删除 → record_id 置 NULL，会话与消息保留（ON DELETE SET NULL）
  db.prepare("INSERT INTO ai_messages(id,chat_id,role,content) VALUES(1,1,'user','我最近咳嗽')").run();
  db.exec('DELETE FROM records WHERE id = 1');
  const after = db.prepare('SELECT * FROM ai_chats WHERE id = 1').get();
  assert.equal(after.record_id, null, '病历删除后 record_id 应自动置 NULL');
  assert.equal(after.title, '旧会话', '病历删除不得连带删除会话');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ai_messages WHERE chat_id=1').get().c, 1, '消息不得被连带删除');
});
