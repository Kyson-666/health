'use strict';
/**
 * 工具函数单测：sha256 / zip / dates / ids / 金额校验。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { sha256Buffer, sha256File, sha256Stream } = require('../src/util/sha256');
const { ZipWriter, zipBuffer, crc32 } = require('../src/util/zip');
const { isValidDate, today, addDays, diffDays } = require('../src/util/dates');
const { randomToken, newSid, randomHex } = require('../src/util/ids');
const { validateAmounts, AMOUNT_TOLERANCE } = require('../src/util/amount');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/* ------------------------- sha256 ------------------------- */

test('sha256：Buffer / 文件 / 流结果一致', async (t) => {
  assert.equal(sha256Buffer(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Buffer('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Buffer(Buffer.from('abc')), sha256Buffer('abc'));

  const dir = tmpDir(t, 'fhv-sha-');
  const fp = path.join(dir, 'report.pdf');
  const content = Buffer.concat([Buffer.from('原件字节'), Buffer.alloc(1024, 7)]);
  fs.writeFileSync(fp, content);

  const expected = sha256Buffer(content);
  assert.equal(await sha256File(fp), expected);
  assert.equal(await sha256Stream(fs.createReadStream(fp)), expected);
  assert.match(expected, /^[0-9a-f]{64}$/);
});

test('sha256：文件不存在时 reject', async (t) => {
  const dir = tmpDir(t, 'fhv-sha-missing-');
  await assert.rejects(() => sha256File(path.join(dir, 'nope.bin')));
});

/* ------------------------- zip ------------------------- */

function parseZip(buf) {
  const eocdOff = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocdOff), 0x06054b50, 'EOCD 签名');
  const count = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOff = buf.readUInt32LE(eocdOff + 16);
  const entries = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central directory 签名');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    entries.push({ name, flags, method, crc, csize, usize, localOff });
    p += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(p - cdOff, cdSize, 'central directory 大小应一致');
  for (const e of entries) {
    assert.equal(buf.readUInt32LE(e.localOff), 0x04034b50, 'local header 签名');
    const ln = buf.readUInt16LE(e.localOff + 26);
    const le = buf.readUInt16LE(e.localOff + 28);
    const dataOff = e.localOff + 30 + ln + le;
    e.data = buf.slice(dataOff, dataOff + e.csize);
  }
  return entries;
}

test('zip：store 模式结构正确、CRC32 与数据可还原', () => {
  const buf = zipBuffer([
    { name: 'archive.db', data: Buffer.from('SQLite format 3\0'), mtime: new Date(2026, 0, 2, 3, 4, 6) },
    { name: 'uploads/报告.pdf', data: Buffer.from('原件字节内容') },
    { name: 'README.txt', data: '纯文本' },
  ]);
  const entries = parseZip(buf);
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((e) => e.name), ['archive.db', 'uploads/报告.pdf', 'README.txt']);
  for (const e of entries) {
    assert.equal(e.method, 0, 'store 模式');
    assert.equal(e.csize, e.usize);
    assert.equal(crc32(e.data), e.crc, `${e.name} CRC32 应一致`);
    assert.ok((e.flags & 0x0800) !== 0, 'UTF-8 文件名标志');
  }
  assert.equal(entries[0].data.toString('latin1'), 'SQLite format 3\0');
  assert.equal(entries[1].data.toString('utf8'), '原件字节内容');
  assert.equal(entries[2].data.toString('utf8'), '纯文本');
});

test('zip：空包合法；addFile 从磁盘读入；文件名反斜杠归一', (t) => {
  const empty = zipBuffer([]);
  assert.equal(empty.length, 22);
  assert.equal(parseZip(empty).length, 0);

  const dir = tmpDir(t, 'fhv-zip-');
  const fp = path.join(dir, 'a.bin');
  fs.writeFileSync(fp, Buffer.from([1, 2, 3, 4, 5]));

  const w = new ZipWriter();
  w.addFile('data\\a.bin', fp);
  w.add('note.txt', 'hello');
  const entries = parseZip(w.end());
  assert.deepEqual(entries.map((e) => e.name), ['data/a.bin', 'note.txt']);
  assert.deepEqual(Array.from(entries[0].data), [1, 2, 3, 4, 5]);
  assert.equal(crc32(entries[0].data), entries[0].crc);
});

test('zip：crc32 已知值', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

/* ------------------------- dates ------------------------- */

test('dates：isValidDate 格式与真实日期双重校验', () => {
  assert.equal(isValidDate('2026-12-27'), true);
  assert.equal(isValidDate('2028-02-29'), true);
  assert.equal(isValidDate('2026-02-30'), false);
  assert.equal(isValidDate('2026-13-01'), false);
  assert.equal(isValidDate('2026-1-1'), false);
  assert.equal(isValidDate('2026-12-27T00:00:00'), false);
  assert.equal(isValidDate('abc'), false);
  assert.equal(isValidDate(''), false);
  assert.equal(isValidDate(null), false);
  assert.equal(isValidDate(20261227), false);
});

test('dates：today / addDays / diffDays', () => {
  const t = today();
  assert.match(t, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(isValidDate(t), true);

  assert.equal(addDays('2026-12-27', 1), '2026-12-28');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-01-01', -1), '2025-12-31');
  assert.equal(addDays('2026-03-15', 0), '2026-03-15');
  assert.equal(addDays('2026-03-15', 30), '2026-04-14');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29', '闰年');
  assert.equal(addDays('2026-02-28', 1), '2026-03-01', '平年');

  assert.equal(diffDays('2026-01-01', '2026-12-31'), 364);
  assert.equal(diffDays('2026-12-31', '2026-01-01'), -364);
  assert.equal(diffDays('2026-03-15', '2026-03-15'), 0);
  assert.equal(diffDays('2026-03-15', '2026-04-14'), 30);

  assert.throws(() => addDays('2026-02-30', 1), RangeError);
  assert.throws(() => addDays('2026-03-15', 1.5), RangeError);
  assert.throws(() => diffDays('bad', '2026-03-15'), RangeError);
});

/* ------------------------- ids ------------------------- */

test('ids：token / sid 随机性与长度', () => {
  const a = randomToken();
  const b = randomToken();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(a, 'base64url').length, 32, '默认 32 字节');
  assert.equal(Buffer.from(randomToken(48), 'base64url').length, 48);
  assert.equal(Buffer.from(newSid(), 'base64url').length, 32, 'sid ≥ 32 字节');

  assert.match(randomHex(), /^[0-9a-f]{32}$/);
  assert.equal(randomHex(8).length, 16);

  assert.throws(() => randomToken(0), RangeError);
  assert.throws(() => randomToken(-1), RangeError);
  assert.throws(() => randomHex('x'), RangeError);
});

/* ------------------------- 金额校验 ------------------------- */

test('金额校验：total = insurance + self（容差 0.01）', () => {
  assert.equal(AMOUNT_TOLERANCE, 0.01);

  assert.equal(validateAmounts({ amount_total: 300, amount_insurance: 180, amount_self: 120 }).ok, true);
  assert.equal(validateAmounts({ amount_total: '300', amount_insurance: '180', amount_self: '120' }).ok, true);
  assert.equal(validateAmounts({ amount_total: 0, amount_insurance: 0, amount_self: 0 }).ok, true);
  assert.equal(validateAmounts({}).ok, true, '缺省按 0 处理');
  assert.equal(validateAmounts({ amount_total: 100, amount_insurance: 60, amount_self: 40.005 }).ok, true, '容差内');
  assert.equal(validateAmounts({ amount_total: 100, amount_insurance: 60, amount_self: 39.99 }).ok, true, '边界 0.01');
  assert.equal(validateAmounts({ amount_total: 0.3, amount_insurance: 0.1, amount_self: 0.2 }).ok, true, '浮点误差不应误判');

  const bad = validateAmounts({ amount_total: 100, amount_insurance: 60, amount_self: 39.98 });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /金额不一致/);
  assert.ok(Math.abs(bad.diff - 0.02) < 1e-9);

  const neg = validateAmounts({ amount_total: 100, amount_insurance: -10, amount_self: 110 });
  assert.equal(neg.ok, false);
  assert.match(neg.error, /不能为负数/);

  const nan = validateAmounts({ amount_total: 100, amount_insurance: 'abc', amount_self: 0 });
  assert.equal(nan.ok, false);
  assert.match(nan.error, /不是有效数字/);

  assert.equal(validateAmounts(null).ok, true);
});
