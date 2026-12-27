'use strict';
/**
 * 最小 zip 写入器（store 模式，不压缩）。
 * 用于后续备份导出（本任务仅实现与单测），零依赖：仅用 Buffer / fs。
 *
 * 结构：local file header + 数据 → central directory → EOCD。
 */
const fs = require('fs');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

/** @param {Buffer} buf */
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** Date → DOS 时间/日期字段 */
function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
  const dateBits = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date: dateBits };
}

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
    const { time, date } = dosDateTime(opts.mtime);
    const crc = crc32(buf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);   // local file header signature
    local.writeUInt16LE(20, 4);           // version needed to extract
    local.writeUInt16LE(0x0800, 6);       // 通用标志：UTF-8 文件名
    local.writeUInt16LE(0, 8);            // 压缩方法：0 = store
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(buf.length, 18);  // 压缩后大小
    local.writeUInt32LE(buf.length, 22);  // 原始大小
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);           // extra 长度

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4);         // version made by
    central.writeUInt16LE(20, 6);         // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(buf.length, 20);
    central.writeUInt32LE(buf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);         // extra
    central.writeUInt16LE(0, 32);         // comment
    central.writeUInt16LE(0, 34);         // disk number
    central.writeUInt16LE(0, 36);         // internal attrs
    central.writeUInt32LE(0, 38);         // external attrs
    central.writeUInt32LE(this.offset, 42); // local header 偏移

    this.chunks.push(local, nameBuf, buf);
    this.entries.push({ central, nameBuf, size: buf.length, crc });
    this.offset += local.length + nameBuf.length + buf.length;
    return this;
  }

  /** 从磁盘文件追加一个条目 */
  addFile(name, filePath, opts = {}) {
    return this.add(name, fs.readFileSync(filePath), opts);
  }

  /** 生成完整 zip Buffer */
  end() {
    const centralChunks = this.entries.map((e) => Buffer.concat([e.central, e.nameBuf]));
    const centralSize = centralChunks.reduce((n, b) => n + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);      // EOCD signature
    eocd.writeUInt16LE(0, 4);               // disk number
    eocd.writeUInt16LE(0, 6);               // central directory 起始磁盘
    eocd.writeUInt16LE(this.entries.length, 8);
    eocd.writeUInt16LE(this.entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(this.offset, 16);    // central directory 偏移
    eocd.writeUInt16LE(0, 20);              // comment 长度
    return Buffer.concat([...this.chunks, ...centralChunks, eocd]);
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

module.exports = { ZipWriter, zipBuffer, crc32 };
