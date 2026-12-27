'use strict';
/**
 * 家庭健康档案系统（Family Health Vault）入口。
 * 只做装配：加载 config/db → 执行迁移 → 创建 HTTP 服务 → 挂载路由 → 静态资源兜底 → 监听。
 * 业务逻辑全部在 src/ 下。
 */
const http = require('http');
const os = require('os');

const config = require('./src/config');
const { migrate } = require('./src/db');
const routes = require('./src/routes');
const { serveStatic } = require('./src/static');
const { HttpError, sendJSON, sendText } = require('./src/http');

config.ensureDirs();
const migration = migrate();
if (migration.applied.length) {
  console.log(`[迁移] 已应用 ${migration.applied.length} 个版本: ` + migration.applied.map((m) => `v${m.version}(${m.name})`).join(', '));
} else {
  console.log(`[迁移] 无待应用版本（共 ${migration.skipped.length} 个已应用）`);
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  res.on('finish', () => {
    if (u.pathname.startsWith('/api')) {
      console.log(`${new Date().toLocaleString()} ${req.method} ${u.pathname} -> ${res.statusCode}`);
    }
  });
  Promise.resolve()
    .then(async () => {
      if (u.pathname.startsWith('/api/')) {
        const handled = await routes.handle(req, res, u);
        if (!handled) sendJSON(res, 404, { error: '接口不存在' });
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, u);
      return sendText(res, 405, '方法不允许');
    })
    .catch((e) => {
      try {
        if (e instanceof HttpError) sendJSON(res, e.status, { error: e.message });
        else sendJSON(res, 500, { error: '服务器内部错误' });
      } catch { /* 已响应 */ }
      if (!(e instanceof HttpError)) console.error('未捕获错误:', e);
    });
});

server.listen(config.PORT, config.HOST, () => {
  const line = '='.repeat(58);
  console.log(line);
  console.log('  家庭健康档案系统已启动  v' + config.APP_VERSION);
  console.log('  本机访问:  http://localhost:' + config.PORT);
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((k) => nets[k].forEach((n) => {
    if (n.family === 'IPv4' && !n.internal) console.log('  局域网:    http://' + n.address + ':' + config.PORT);
  }));
  console.log('  数据目录:  ' + config.DATA_DIR);
  console.log('  停止服务:  Ctrl+C');
  console.log(line);
});
