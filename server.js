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
const log = require('./src/log');

/** 截断到 n 字符（错误 / 堆栈进日志前） */
function truncateText(v, n) {
  const s = String(v == null ? '' : v);
  return s.length > n ? s.slice(0, n) : s;
}

function errMessage(e) {
  return truncateText((e && e.message) || e, 300);
}

config.ensureDirs();
log.prune();
const migration = migrate();
if (migration.applied.length) {
  console.log(`[迁移] 已应用 ${migration.applied.length} 个版本: ` + migration.applied.map((m) => `v${m.version}(${m.name})`).join(', '));
} else {
  console.log(`[迁移] 无待应用版本（共 ${migration.skipped.length} 个已应用）`);
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const t0 = Date.now();
  res.on('finish', () => {
    if (u.pathname.startsWith('/api')) {
      // 响应字节数取 Content-Length，缺失记 0；不包裹 write/end
      const bytes = Number(res.getHeader('Content-Length')) || 0;
      log.request({
        method: req.method,
        path: log.maskPath(u.pathname + (u.search || '')),
        status: res.statusCode,
        ms: Date.now() - t0,
        user_id: req.fhvUser ? req.fhvUser.id : null,
        ip: (req.socket && req.socket.remoteAddress) || 'unknown',
        bytes,
      });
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
      if (!(e instanceof HttpError)) {
        log.error('server_uncaught', { message: errMessage(e), stack: truncateText(e && e.stack, 2000) });
        console.error('未捕获错误:', e);
      }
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

/* 进程级未捕获异常：先落盘日志，再按类别处置 */
process.on('uncaughtException', (e) => {
  // 进程状态不可信：记录后退出
  log.error('uncaught_exception', { message: errMessage(e), stack: truncateText(e && e.stack, 2000) });
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  // E5-1：单次未捕获拒绝不拖垮服务：记录 error 级日志后仅告警，不再退出
  log.error('unhandled_rejection', { reason: truncateText(reason, 300), stack: truncateText(reason && reason.stack, 2000) });
  console.error('未处理的 Promise 拒绝:', reason);
});
