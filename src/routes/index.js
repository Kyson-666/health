'use strict';
/**
 * 路由装配入口。
 * 本任务（M1a）只实现 GET /api/health；鉴权、ACL、业务 API 属 M1b / M1c 范围。
 */
const config = require('../config');
const { q } = require('../db');
const { sendJSON } = require('../http');

/** 库内业务表清单（排除 sqlite_ 内部表与 docs_fts 影子表） */
function listTables() {
  const rows = q(`SELECT name FROM sqlite_master
    WHERE type IN ('table','view')
      AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
      AND name NOT LIKE 'docs\\_fts\\_%' ESCAPE '\\'
    ORDER BY name`).all();
  return rows.map((r) => r.name);
}

const routes = [
  {
    method: 'GET',
    path: '/api/health',
    handler: (req, res) => sendJSON(res, 200, { ok: true, version: config.APP_VERSION, tables: listTables() }),
  },
];

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} u
 * @returns {Promise<boolean>} 是否已处理
 */
async function handle(req, res, u) {
  for (const r of routes) {
    if (r.method === req.method && r.path === u.pathname) {
      await r.handler(req, res, u);
      return true;
    }
  }
  return false;
}

module.exports = { handle, routes, listTables };
