'use strict';
/**
 * 幂等写入内置指标字典：npm run seed
 */
const config = require('../src/config');
const { getDb, migrate, close } = require('../src/db');
const { seedIndicators, INDICATORS } = require('../src/indicators');

try {
  migrate();
  const db = getDb();
  const n = seedIndicators(db);
  const total = db.prepare('SELECT COUNT(*) AS c FROM indicators').get().c;
  console.log(`数据库: ${config.DB_PATH}`);
  console.log(`内置指标字典: 写入 ${n} 项（字典定义 ${INDICATORS.length} 项），库内共 ${total} 项`);
} finally {
  close();
}
