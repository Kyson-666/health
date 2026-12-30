'use strict';
/**
 * 持久化文件日志单测（任务包 C-1）：
 * - JSON Lines 写入格式、级别过滤、日期 / 大小轮转、保留期清理
 * - maskPath 路径与 query 脱敏、子日志器固定字段、IO 异常不抛
 */
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const log = require('../src/log');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function todayFile(dir) {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return path.join(dir, `app-${y}-${m}-${day}.log`);
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '');
}

function parseLines(file) {
  return readLines(file).map((l) => JSON.parse(l));
}

afterEach(() => { log.close(); });

test('写入格式：JSON Lines，含 ts/level/event 与业务字段', () => {
  const dir = tmpDir('fhv-log-fmt-');
  log.init({ dir });
  log.info('test_event', { job_id: 7, ok: true, note: 'hello' });
  const rows = parseLines(todayFile(dir));
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.ok(typeof r.ts === 'string' && r.ts.length > 0);
  assert.equal(r.level, 'info');
  assert.equal(r.event, 'test_event');
  assert.equal(r.job_id, 7);
  assert.equal(r.ok, true);
  assert.equal(r.note, 'hello');
});

test('级别过滤：低于当前级别不写', () => {
  const dir = tmpDir('fhv-log-level-');
  log.init({ dir, level: 'warn' });
  log.debug('d1');
  log.info('i1');
  log.warn('w1', { v: 1 });
  log.error('e1', { v: 2 });
  const rows = parseLines(todayFile(dir));
  assert.deepEqual(rows.map((r) => r.level).sort(), ['error', 'warn']);
  assert.equal(rows.find((r) => r.level === 'warn').v, 1);
  assert.equal(rows.find((r) => r.level === 'error').v, 2);
});

test('大小轮转：单文件超上限后改名 .1 并新建', () => {
  const dir = tmpDir('fhv-log-rot-');
  log.init({ dir, maxBytes: 48 });
  for (let i = 0; i < 6; i++) log.info('rot', { i, pad: 'x'.repeat(20) });
  const main = todayFile(dir);
  const rotated = main.replace(/(\.log)$/, '.1$1');
  assert.ok(fs.existsSync(rotated), '应产生 .1 轮转文件');
  assert.ok(fs.existsSync(main), '应存在新的当日文件');
  const mainRows = parseLines(main);
  assert.ok(mainRows.length >= 1);
});

test('保留期清理：旧文件被删除，近期文件保留', () => {
  const dir = tmpDir('fhv-log-prune-');
  log.init({ dir, retentionDays: 7 });
  const oldFile = path.join(dir, 'app-2000-01-01.log');
  fs.writeFileSync(oldFile, '{"x":1}\n');
  const recent = todayFile(dir);
  fs.writeFileSync(recent, '{"x":2}\n');
  log.prune();
  assert.ok(!fs.existsSync(oldFile), '超保留期文件应被清理');
  assert.ok(fs.existsSync(recent), '近期文件应保留');
});

test('E5 轮转：注入时间源，跨天写入新文件且旧文件保留', () => {
  const dir = tmpDir('fhv-log-day-');
  const day1 = new Date('2026-12-29T10:00:00');
  const day2 = new Date('2026-12-30T10:00:00');
  const f1 = path.join(dir, 'app-2026-12-29.log');
  const f2 = path.join(dir, 'app-2026-12-30.log');
  log.init({ dir, now: day1 });
  log.info('day1', { n: 1 });
  assert.ok(fs.existsSync(f1), '应写入 day1 文件');
  log.init({ dir, now: day2 });
  log.info('day2', { n: 2 });
  assert.ok(fs.existsSync(f2), '跨天后应写入 day2 新文件');
  assert.ok(fs.existsSync(f1), '旧文件应保留，不被轮转删除');
});

test('E5 保留期：文件名日期为准；文件名旧但 mtime 新 → 删', () => {
  const dir = tmpDir('fhv-log-prune-date-');
  log.init({ dir, retentionDays: 30, now: new Date('2026-12-30T10:00:00') });
  const oldName = path.join(dir, 'app-2000-01-01.log');
  fs.writeFileSync(oldName, '{"x":1}\n');
  // mtime 改为当前（很新）：文件名日期超期仍应清理
  fs.utimesSync(oldName, new Date(), new Date());
  log.prune();
  assert.ok(!fs.existsSync(oldName), '文件名日期超期即应清理，不因 mtime 新而保留');
});

test('E5 保留期：文件名新但 mtime 旧 → 保留', () => {
  const dir = tmpDir('fhv-log-prune-mtime-');
  log.init({ dir, retentionDays: 30, now: new Date('2026-12-30T10:00:00') });
  const freshName = path.join(dir, 'app-2026-12-29.log');
  fs.writeFileSync(freshName, '{"x":1}\n');
  // mtime 改为 300 天前（很旧）：文件名日期新，不应误删
  fs.utimesSync(freshName, new Date('2026-01-01'), new Date('2026-01-01'));
  log.prune();
  assert.ok(fs.existsSync(freshName), '文件名日期新应保留，不因 mtime 旧而误删');
});

test('E5 保留期：文件名无法解析时 mtime 兜底——mtime 超期删、mtime 新保留', () => {
  const dir = tmpDir('fhv-log-prune-unpar-');
  log.init({ dir, retentionDays: 30, now: new Date('2026-12-30T10:00:00') });
  const oldByMtime = path.join(dir, 'app.log');
  fs.writeFileSync(oldByMtime, '{"x":1}\n');
  fs.utimesSync(oldByMtime, new Date('2026-01-01'), new Date('2026-01-01'));
  const freshByMtime = path.join(dir, 'debug.log');
  fs.writeFileSync(freshByMtime, '{"x":2}\n');
  fs.utimesSync(freshByMtime, new Date(), new Date());
  log.prune();
  assert.ok(!fs.existsSync(oldByMtime), '文件名无法解析且 mtime 超期应清理');
  assert.ok(fs.existsSync(freshByMtime), '文件名无法解析但 mtime 新应保留');
});

test('maskPath：长段 ID（分享 token）打码，短段保留', () => {
  const token = 'abcdefghijklmnopqrstuvwxyz0123456789';
  assert.equal(
    log.maskPath(`/api/public/shares/${token}`),
    '/api/public/shares/[redacted]',
  );
  assert.equal(log.maskPath('/api/records/123'), '/api/records/123');
  assert.equal(log.maskPath('/api/files/8cc1aa12542085d73cda56dff9adcb19.pdf'), '/api/files/8cc1aa12542085d73cda56dff9adcb19.pdf');
});

test('maskPath：query 敏感参数打码，普通参数保留', () => {
  assert.equal(
    log.maskPath('/api/x?token=abc123secret&page=2'),
    '/api/x?token=[redacted]&page=2',
  );
  assert.equal(
    log.maskPath('/api/y?password=hunter2&q=体检'),
    '/api/y?password=[redacted]&q=体检',
  );
  assert.equal(
    log.maskPath('/api/z?key=sk-xxxx&secret=s1'),
    '/api/z?key=[redacted]&secret=[redacted]',
  );
});

test('子日志器：固定字段合并进每条记录；request 入口事件为 http_request', () => {
  const dir = tmpDir('fhv-log-child-');
  log.init({ dir });
  const child = log.child({ job_id: 9, source: 'test' });
  child.info('child_event', { extra: 1 });
  child.request({ method: 'GET', path: '/api/records' });
  const rows = parseLines(todayFile(dir));
  assert.equal(rows.length, 2);
  const ev = rows.find((r) => r.event === 'child_event');
  assert.equal(ev.job_id, 9);
  assert.equal(ev.source, 'test');
  assert.equal(ev.extra, 1);
  const req = rows.find((r) => r.event === 'http_request');
  assert.equal(req.job_id, 9);
  assert.equal(req.method, 'GET');
});

test('IO 异常：目录不可写时不抛错，静默降级', () => {
  const blocker = tmpDir('fhv-log-block-');
  const blockerFile = path.join(blocker, 'not-a-dir');
  fs.writeFileSync(blockerFile, 'x');
  const badDir = path.join(blockerFile, 'logs');
  log.init({ dir: badDir });
  assert.doesNotThrow(() => {
    log.info('should-not-throw', { a: 1 });
    log.warn('w');
    log.error('e', { b: 2 });
    log.child({ x: 1 }).error('ce');
    log.request({ method: 'GET' });
    log.prune();
  });
});

test('敏感字段防御：敏感键名打码，正常字段不误伤', () => {
  const dir = tmpDir('fhv-log-pii-');
  log.init({ dir });
  log.info('pii_event', {
    key: 'sk-leak-plain',
    ai_key: 'ai-leak',
    api_key: 'sk-leak',
    access_token: 'tok-leak',
    token: 'tok-leak',
    secret: 'sec-leak',
    model: 'deepseek-flash',
    record_id: 21,
    job_id: 4,
    items: 0,
    normal: 'keep',
  });
  const rows = parseLines(todayFile(dir));
  const r = rows[0];
  for (const k of ['key', 'ai_key', 'api_key', 'access_token', 'token', 'secret']) {
    assert.equal(r[k], '[redacted]', `${k} 应被打码`);
  }
  assert.equal(r.model, 'deepseek-flash');
  assert.equal(r.record_id, 21);
  assert.equal(r.job_id, 4);
  assert.equal(r.items, 0);
  assert.equal(r.normal, 'keep');
});
