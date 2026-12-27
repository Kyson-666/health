# M1b 验收记录（账号 / 会话 / ACL / 审计 + 业务 CRUD API）

- 日期：2026-12-27
- 范围：v2 §4 权限模型、§5.1–§5.3、§5.6 全部 API；FTS 写路径同步；原件保留五条硬约束
- 执行：dev-b（开发）→ 主对话（独立验收）
- 结论：**功能验收通过**（`npm test` 84/84；主对话独立脚本 26/26）
- 备注：本轮 dev-b 实际运行模型为 `minimax-m4`（客户端日志 `ContributionService` 149 条，`aiScene=custom_agent`，`chat_model=minimax-m4`），未使用自定义 `deepseek-flash`；功能与模型无关，验收结论仅针对功能。

---

## 1. 交付物

| 类别 | 文件 |
|---|---|
| 鉴权/授权/审计 | `src/auth.js`、`src/acl.js`、`src/audit.js` |
| 路由（13 个模块，64 条路由） | `src/routes/{index,auth,users,members,records,files,lab,costs,policies,search,dashboard,backup,settings,_util}.js` |
| 既有模块改动 | `src/db.js`、`src/fts.js`、`src/util/zip.js` |
| 测试（新增 49 例） | `test/{_helper,auth,acl,files,clinical,dashboard,ops,upgrade,concurrency}.test.js` |

迁移版本未改动（v1–v7 只读）。

---

## 2. 主对话独立验收

### 2.1 测试

| 项 | 命令 | 结果 |
|---|---|---|
| 全量单测 | `npm test` | **84 pass / 0 fail**（基线 35 + 新增 49） |
| 权限矩阵 | `node --test test/acl.test.js` | 14/14 PASS |
| 并发 | `test/concurrency.test.js` | 20 并发混合读写 + 第二连接并发写，无 `SQLITE_BUSY` |
| 旧库升级 | `test/upgrade.test.js` | 上游 v0.19.1 库 → 迁移 → setup → 旧数据对 owner 可见 |

### 2.2 独立验收脚本（自建临时 DATA_DIR + 真实 `node server.js`，26 项全通过）

| # | 验收点 | 结果 |
|---|---|---|
| 1 | 未初始化 `/api/auth/status` 返回 `needSetup:true` | PASS |
| 2 | `POST /api/auth/setup` 创建唯一 owner | PASS（201） |
| 3 | 创建成员 A/B、病历 A/B | PASS |
| 4 | 同一病历上传 2 个附件（报告 / 发票） | PASS |
| 5 | **原件字节不可变**：下载内容 SHA-256 与上传完全一致 | PASS |
| 6 | Range 下载返回 206、长度正确 | PASS |
| 7 | 病历详情返回 2 个附件 | PASS |
| 8 | 删除原件未带 `confirm=true` → 400 | PASS |
| 9 | owner 建号（member 角色） | PASS |
| 10 | 覆盖式成员级授权（仅 A 只读） | PASS |
| 11 | member 登录 | PASS |
| 12 | member 列表只含授权成员 A | PASS |
| 13 | member 访问未授权成员 B → **404** | PASS |
| 14 | member 对只读成员写入 → **403** | PASS |
| 15 | 「不存在的 record」与「存在但无权」响应一致（均 404） | PASS |
| 16 | member 读授权病历 → 200 | PASS |
| 17 | 搜索「肺结节」owner 命中 | PASS |
| 18 | 搜索「乳腺超声」owner 命中、member 不可见（**搜索按可见范围隔离**） | PASS |
| 19 | 记录级授权写入 | PASS |
| 20 | **记录级 write 生效**（成员级仍为 read 时可写该记录） | PASS |
| 21 | 备份 zip 含 `archive.db` + `uploads/` | PASS |
| 22 | 禁用账号 | PASS |
| 23 | 禁用后该账号现有会话 → 401 | PASS |
| 24 | 重置密码 | PASS |
| 25 | 重置后旧会话 → 401 | PASS |
| 26 | 登出后受保护接口 → 401 | PASS |

### 2.3 权限矩阵（dev-b 测试输出，14/14）

01 未登录 401 / 02 owner 读写 200 / 03 admin 读写 200 + 建号 403 / 04 member 读 A 200、读 B 404、列表不含 B / 05 只读成员写 403 / 06 记录级 write 可写 / 07 viewer 读 200 写 403 / 08 记录级优先（read+write 可写、write+read 只读）/ 09 覆盖式授权立即生效 / 10 禁用即失效 / 11 重置踢会话 / 12 删自己 400、删最后一个 owner 409 / 13 越权枚举响应一致 / 14 搜索隔离。

---

## 3. 偏差与处理

| # | 偏差 | 处理 |
|---|---|---|
| 1 | `/api/health` 保持免登录（v2 §5 字面要求登录） | 接受：仅返回版本与表名，无健康数据；沿用 M1a 已有端点与断言 |
| 2 | setup 不清空上游遗留 `settings.password_hash` | 接受：仅不再读取，保留键（避免破坏旧库）；有单测断言 |
| 3 | 登录限速：第 5 次失败返回 401 并提示已锁定，第 6 次起 429 | 接受：语义等价（锁定期间即使密码正确也 429） |
| 4 | `/api/export` 与 `/api/backup` 均要求 owner/admin | 接受：v2 §4.1「备份导出/恢复」仅 owner/admin，取严 |
| 5 | `PUT /api/settings` 仅 owner/admin | 接受：全局设置从严 |
| 6 | 搜索对「仅记录级授权」的行做第二遍检索 + 逐条 `canRead` 复核 | 接受：主查询已传 `memberIds`；复核用 `acl.canRead` 权威判定，不越权 |
| 7 | 指标趋势返回 `confirmed=1` 的全部行（含 `value_num` 为 NULL） | 接受：口径由前端处理，未擅自过滤 |
| 8 | 用户名规则 `^[A-Za-z0-9_.-]{3,32}$`、密码 8–128 位 | **v2 未规定**，实现补充；已在本文档固化，M3 前端校验需一致 |

---

## 4. 遗留项

1. **旧库升级后历史数据不自动建 FTS 索引**：需手动执行一次 `npm run rebuild-fts`（设计如此：索引由应用层写入）。
2. 分享体系与 `/api/public/*`（M1c）、AI 链路（M2）、前端（M3）未实现。
3. 本轮未提交；验收通过后由主对话统一提交推送。
