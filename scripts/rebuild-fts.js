'use strict';
/**
 * 全量重建 docs_fts：npm run rebuild-fts
 * 先确保迁移已应用（rebuildAll 依赖 records.department 等扩展列）。
 */
const config = require('../src/config');
const { getDb, migrate, close } = require('../src/db');
const { rebuildAll } = require('../src/fts');

try {
  const migration = migrate();
  if (migration.applied.length) {
    console.log(`[迁移] 已应用: ${migration.applied.map((m) => `v${m.version}(${m.name})`).join(', ')}`);
  }
  const counts = rebuildAll(getDb());
  const total = Object.values(counts).reduce((n, v) => n + v, 0);
  console.log(`数据库: ${config.DB_PATH}`);
  console.log('重建 docs_fts 完成: ' + Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ') + ` 合计=${total}`);
} finally {
  close();
}
