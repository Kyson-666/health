'use strict';
/**
 * 最小 zip 写入器（store 模式，不压缩），零依赖：仅用 Buffer / fs。
 *
 * - ZipWriter / zipBuffer：内存版（已知内容时使用，CRC 与长度前置写入 local header）
 * - ZipStreamWriter：流式版（备份导出用；local header 置 bit3，CRC/长度用尾随数据描述符，
 *   文件边读边写，不占内存，支持背压）
 *
 * 结构：local file header + 数据（+ 数据描述符）→ central directory → EOCD。
 */
const fs = require('fs');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? ((0xedb88320 ^ (c >>> 1)) >>> 0) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * 增量 CRC-32（crc 为上一次「已收敛」的值，首次传 0）。
 * @param {number} crc
 * @param {Buffer} buf
 */
function crc32Update(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = (CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

/** @param {Buffer} buf */
function crc32(buf) {
  return crc32Update(0, buf);
}

/** Date → DOS 时间/日期字段 */
function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
  const dateBits = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date: dateBits };
}

function centralRecord(nameBuf, crc, size, offset, when, flags) {
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); // central directory signature
  central.writeUInt16LE(20, 4);         // version made by
  central.writeUInt16LE(20, 6);         // version needed
  central.writeUInt16LE(flags, 8);
  central.writeUInt16LE(0, 10);         // method: store
  central.writeUInt16LE(when.time, 12);
  central.writeUInt16LE(when.date, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(size, 20);
  central.writeUInt32LE(size, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);         // extra
  central.writeUInt16LE(0, 32);         // comment
  central.writeUInt16LE(0, 34);         // disk number
  central.writeUInt16LE(0, 36);         // internal attrs
  central.writeUInt32LE(0, 38);         // external attrs
  central.writeUInt32LE(offset, 42);    // local header 偏移
  return Buffer.concat([central, nameBuf]);
}

function eocdRecord(count, cdSize, cdOffset) {
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);      // EOCD signature
  eocd.writeUInt16LE(0, 4);               // disk number
  eocd.writeUInt16LE(0, 6);               // central directory 起始磁盘
  eocd.writeUInt16LE(Math.min(count, 0xffff), 8);
  eocd.writeUInt16LE(Math.min(count, 0xffff), 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);              // comment 长度
  return eocd;
}

const UTF8_FLAG = 0x0800;

class ZipWriter {
  constructor() {
    this.chunks = [];
    this.entries = [];
    this.offset = 0;
  }

  /**
   * 追加一个条目（store 模式）。
   * @param {string} name zip 内路径，统一使用 '/' 分隔
   * @param {Buffer|string} data
   * @param {{mtime?: Date}} [opts]
   */
  add(name, data, opts = {}) {
    const nameBuf = Buffer.from(String(name).replace(/\\/g, '/'), 'utf8');
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const when = dosDateTime(opts.mtime);
    const crc = crc32(buf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);   // local file header signature
    local.writeUInt16LE(20, 4);           // version needed to extract
    local.writeUInt16LE(UTF8_FLAG, 6);    // 通用标志：UTF-8 文件名
    local.writeUInt16LE(0, 8);            // 压缩方法：0 = store
    local.writeUInt16LE(when.time, 10);
    local.writeUInt16LE(when.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(buf.length, 18);  // 压缩后大小
    local.writeUInt32LE(buf.length, 22);  // 原始大小
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);           // extra 长度

    this.chunks.push(local, nameBuf, buf);
    this.entries.push({ central: centralRecord(nameBuf, crc, buf.length, this.offset, when, UTF8_FLAG), nameBuf });
    this.offset += local.length + nameBuf.length + buf.length;
    return this;
  }

  /** 从磁盘文件追加一个条目 */
  addFile(name, filePath, opts = {}) {
    return this.add(name, fs.readFileSync(filePath), opts);
  }

  /** 生成完整 zip Buffer */
  end() {
    const centralChunks = this.entries.map((e) => e.central);
    const centralSize = centralChunks.reduce((n, b) => n + b.length, 0);
    return Buffer.concat([...this.chunks, ...centralChunks, eocdRecord(this.entries.length, centralSize, this.offset)]);
  }
}

/**
 * 一次性打包。
 * @param {Array<{name: string, data: Buffer|string, mtime?: Date}>} entries
 */
function zipBuffer(entries) {
  const w = new ZipWriter();
  for (const e of entries) w.add(e.name, e.data, { mtime: e.mtime });
  return w.end();
}

/**
 * 流式 zip 写入器：直接写向 Writable（通常是 HTTP 响应）。
 * local header 置 bit3（0x0008）→ CRC 与长度改由尾随数据描述符给出，因此可以边读文件边写。
 */
class ZipStreamWriter {
  /** @param {NodeJS.WritableStream} writable */
  constructor(writable) {
    this.writable = writable;
    this.entries = [];
    this.offset = 0;
  }

  _write(buf) {
    return new Promise((resolve, reject) => {
      let ok;
      try { ok = this.writable.write(buf); } catch (e) { reject(e); return; }
      if (ok) resolve();
      else this.writable.once('drain', resolve);
    });
  }

  _localHeader(nameBuf, when) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0808, 6);        // bit3 数据描述符 + bit11 UTF-8 文件名
    local.writeUInt16LE(0, 8);             // store
    local.writeUInt16LE(when.time, 10);
    local.writeUInt16LE(when.date, 12);
    local.writeUInt32LE(0, 14);            // CRC 占位（bit3）
    local.writeUInt32LE(0, 18);            // 压缩后大小占位
    local.writeUInt32LE(0, 22);            // 原始大小占位
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    return Buffer.concat([local, nameBuf]);
  }

  _descriptor(crc, size) {
    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0);
    desc.writeUInt32LE(crc, 4);
    desc.writeUInt32LE(size, 8);
    desc.writeUInt32LE(size, 12);
    return desc;
  }

  _record(nameBuf, crc, size, headLen, dataLen, descLen, when) {
    this.entries.push({
      central: centralRecord(nameBuf, crc, size, this.offset, when, UTF8_FLAG),
      nameBuf,
    });
    this.offset += headLen + dataLen + descLen;
  }

  /** 追加内存条目 */
  async add(name, data, opts = {}) {
    const nameBuf = Buffer.from(String(name).replace(/\\/g, '/'), 'utf8');
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const when = dosDateTime(opts.mtime);
    const head = this._localHeader(nameBuf, when);
    await this._write(head);
    await this._write(buf);
    const desc = this._descriptor(crc32(buf), buf.length);
    await this._write(desc);
    this._record(nameBuf, crc32(buf), buf.length, head.length, buf.length, desc.length, when);
    return this;
  }

  /** 流式追加磁盘文件（带背压，不整体读入内存） */
  async addFile(name, filePath, opts = {}) {
    const nameBuf = Buffer.from(String(name).replace(/\\/g, '/'), 'utf8');
    const when = dosDateTime(opts.mtime);
    const head = this._localHeader(nameBuf, when);
    await this._write(head);
    let crc = 0;
    let size = 0;
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(filePath);
      rs.on('data', (chunk) => {
        crc = crc32Update(crc, chunk);
        size += chunk.length;
        let ok;
        try { ok = this.writable.write(chunk); } catch (e) { rs.destroy(); reject(e); return; }
        if (!ok) { rs.pause(); this.writable.once('drain', () => rs.resume()); }
      });
      rs.on('end', resolve);
      rs.on('error', reject);
    });
    const desc = this._descriptor(crc, size);
    await this._write(desc);
    this._record(nameBuf, crc, size, head.length, size, desc.length, when);
    return this;
  }

  /** 写 central directory + EOCD 并结束响应 */
  async end() {
    const centralChunks = this.entries.map((e) => e.central);
    const centralSize = centralChunks.reduce((n, b) => n + b.length, 0);
    await this._write(Buffer.concat([...centralChunks, eocdRecord(this.entries.length, centralSize, this.offset)]));
    this.writable.end();
  }
}

module.exports = { ZipWriter, zipBuffer, ZipStreamWriter, crc32, crc32Update };
