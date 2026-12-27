'use strict';
/**
 * 旧库升级单测：上游 v0.19.1 schema + 数据 → 迁移（v1–v7）→ setup → 旧数据对 owner 可见。
 * 注意：本文件不使用 createEnv（需要先造旧库再加载 src 模块），故自行设置 DATA_DIR 后调用 startServer()。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer, makeClient, setupOwner, DEFAULT_PW } = require('./_helper');

/** 上游 v0.19.1 的原始 DDL（与 src/migrations.js v1 一致，不含任何 v2 新表/新列） */
const UPSTREAM_DDL = `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  gender TEXT NOT NULL DEFAULT '',
  birth_date TEXT NOT NULL DEFAULT '',
  relationship TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT '就诊记录',
  title TEXT NOT NULL,
  visit_date TEXT NOT NULL DEFAULT '',
  hospital TEXT NOT NULL DEFAULT '',
  doctor TEXT NOT NULL DEFAULT '',
  chief_complaint TEXT NOT NULL DEFAULT '',
  findings TEXT NOT NULL DEFAULT '',
  diagnosis TEXT NOT NULL DEFAULT '',
  treatment TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  next_visit_date TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
  record_id INTEGER REFERENCES records(id) ON DELETE SET NULL,
  stored_name TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '',
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX idx_records_member ON records(member_id);
CREATE INDEX idx_files_member ON files(member_id);
CREATE INDEX idx_files_record ON files(record_id);
CREATE TABLE ai_chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  record_ids TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL DEFAULT 'chat',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE ai_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES ai_chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX idx_ai_chats_member ON ai_chats(member_id);
CREATE INDEX idx_ai_messages_chat ON ai_messages(chat_id);
`;

test('旧库升级：上游 schema + 数据 → 迁移 → setup → 旧数据对 owner 可见', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fhv-upgrade-'));
  process.env.DATA_DIR = dir;
  const dbPath = path.join(dir, 'archive.db');
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'uploads', 'old-report.pdf'), Buffer.from('旧原件字节'));

  // 1) 造旧库（无 schema_migrations、无任何 v2 新表/新列）
  const { DatabaseSync } = require('node:sqlite');
  const old = new DatabaseSync(dbPath);
  old.exec(UPSTREAM_DDL);
  old.prepare("INSERT INTO settings(key, value) VALUES('password_hash', 'legacy-hash')").run();
  old.prepare("INSERT INTO settings(key, value) VALUES('session_secret', 'legacy-secret')").run();
  old.prepare("INSERT INTO members(id, name, gender, birth_date, relationship) VALUES(1, '旧成员甲', '男', '1974-05-01', '本人')").run();
  old.prepare("INSERT INTO members(id, name, gender, birth_date, relationship) VALUES(2, '旧成员乙', '女', '1978-09-09', '配偶')").run();
  old.prepare(`INSERT INTO records(id, member_id, category, title, visit_date, hospital, findings, diagnosis)
    VALUES(1, 1, '体检报告', '旧病历', '2026-03-15', '协和医院', '右肺上叶肺结节', '肺结节')`).run();
  old.prepare(`INSERT INTO records(id, member_id, category, title, visit_date)
    VALUES(2, 2, '就诊记录', '旧病历二', '2026-02-02')`).run();
  old.prepare(`INSERT INTO files(id, member_id, record_id, stored_name, original_name, mime_type, size, description)
    VALUES(1, 1, 1, 'old-report.pdf', '旧报告.pdf', 'application/pdf', 15, '旧原件')`).run();
  old.close();

  // 2) 加载 src 模块并执行迁移
  const env = await startServer();
  try {
    const anon = makeClient(env.baseUrl);
    const st = await anon.json('GET', '/api/auth/status');
    assert.equal(st.status, 200);
    assert.equal(st.data.needSetup, true, '旧库无 users → 仍需 setup');

    const owner = makeClient(env.baseUrl);
    const setup = await setupOwner(owner, 'owner', DEFAULT_PW);
    assert.equal(setup.status, 201);
    assert.equal(setup.data.user.role, 'owner');

    // 3) 旧数据对 owner 可见（owner 天然全量，无需写授权行）
    const members = await owner.json('GET', '/api/members');
    assert.equal(members.status, 200);
    assert.equal(members.data.length, 2);
    assert.ok(members.data.some((m) => m.name === '旧成员甲'));
    assert.ok(members.data.some((m) => m.name === '旧成员乙'));

    const records = await owner.json('GET', '/api/records');
    assert.equal(records.status, 200);
    assert.equal(records.data.length, 2);
    const rec = records.data.find((r) => r.title === '旧病历');
    assert.equal(rec.member_id, 1);
    assert.equal(rec.findings, '右肺上叶肺结节');
    // 扩展列默认值
    assert.equal(rec.department, '');
    assert.equal(rec.exam_item, '');
    assert.equal(rec.source, 'manual');
    assert.equal(rec.ai_confidence, null);
    assert.equal(rec.verified, 1);

    const files = await owner.json('GET', '/api/files');
    assert.equal(files.status, 200);
    assert.equal(files.data.length, 1);
    assert.equal(files.data[0].missing, false, '旧原件仍在磁盘上');
    assert.equal(files.data[0].doc_kind, '其他');
    assert.equal(files.data[0].sha256, '');
    assert.equal(files.data[0].page_count, 0);

    const dl = await owner.raw('GET', `/api/file/${files.data[0].id}`);
    assert.equal(dl.status, 200);
    assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), '旧原件字节');

    const detail = await owner.json('GET', '/api/records/1');
    assert.equal(detail.status, 200);
    assert.equal(detail.data.files.length, 1);
    assert.deepEqual(detail.data.lab_results, []);
    assert.deepEqual(detail.data.costs, []);

    // 4) 上游遗留密码体系不再用于登录，但键保留
    const legacy = env.db.prepare("SELECT value FROM settings WHERE key = 'password_hash'").get();
    assert.equal(legacy.value, 'legacy-hash');
    const badLogin = await makeClient(env.baseUrl).json('POST', '/api/auth/login', { body: { username: 'owner', password: 'legacy-hash' } });
    assert.equal(badLogin.status, 401);

    // 5) 新表就位
    for (const t of ['users', 'sessions', 'login_fails', 'member_grants', 'record_grants', 'shares', 'ai_jobs', 'audit_logs', 'indicators', 'lab_results', 'costs', 'insurance_policies', 'docs_fts']) {
      assert.ok(env.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t), `新表 ${t} 应就位`);
    }
  } finally {
    await env.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});
