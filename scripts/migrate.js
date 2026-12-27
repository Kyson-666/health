'use strict';
/**
 * 手动执行迁移并打印结果：npm run migrate
 */
const config = require('../src/config');
const { migrate, close } = require('../src/db');

try {
  const result = migrate();
  console.log(`数据库: ${config.DB_PATH}`);
  if (result.applied.length) {
    for (const m of result.applied) console.log(`  + v${m.version} ${m.name}`);
  } else {
    console.log('  无待应用迁移');
  }
  console.log(`已应用版本: ${result.skipped.concat(result.applied.map((m) => m.version)).sort((a, b) => a - b).join(', ')}`);
} finally {
  close();
}
