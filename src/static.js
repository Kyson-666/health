'use strict';
/**
 * public/ 静态资源服务：CSP、目录穿越防护、SPA fallback。
 * 做法沿用上游 server.js（wolfpan/medical-archive v0.19.1）serveStatic。
 */
const fs = require('fs');
const path = require('path');
const { PUBLIC_DIR, APP_VERSION } = require('./config');
const { sendText } = require('./http');

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

const CSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'; frame-ancestors 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} u
 */
function serveStatic(req, res, u) {
  let p;
  try { p = decodeURIComponent(u.pathname); } catch { p = '/'; }
  if (p === '/') p = '/index.html';
  const fp = path.normalize(path.join(PUBLIC_DIR, p));
  // 目录穿越防护：必须落在 PUBLIC_DIR 内
  if (fp !== PUBLIC_DIR && !fp.startsWith(PUBLIC_DIR + path.sep)) return sendText(res, 403, '禁止访问');

  // index.html 注入当前版本号（@@V → vX.Y.Z），每次发版自动绕过浏览器/CDN 缓存
  const sendIndex = (err, buf) => {
    if (err) return sendText(res, 404, '未找到');
    const b = Buffer.from(String(buf).replaceAll('@@V', APP_VERSION));
    const headers = {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': b.length,
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-cache',
    };
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : b);
  };

  fs.readFile(fp, (err, buf) => {
    if (err) {
      // 非文件路径回退到 SPA 首页
      if (!path.extname(p)) return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), sendIndex);
      return sendText(res, 404, '未找到');
    }
    if (p.endsWith('/index.html')) return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), sendIndex);
    const type = STATIC_TYPES[path.extname(fp).toLowerCase()] || 'application/octet-stream';
    const headers = {
      'Content-Type': type,
      'Content-Length': buf.length,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-cache',
    };
    if (type.startsWith('text/html')) headers['Content-Security-Policy'] = CSP;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

module.exports = { serveStatic, CSP, STATIC_TYPES };
