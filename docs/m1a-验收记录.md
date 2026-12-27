# M1a 验收记录（仓库骨架 + 数据层 + FTS）

- 日期：2026-12-27
- 范围：仓库骨架、版本化迁移、v2 §3 全部新表与扩展列、FTS bigram 索引、工具函数、单测
- 执行：dev-b（开发）→ 主对话（独立验收）
- 结论：**通过**，可进入 M1b

---

## 1. 交付物

| 类别 | 文件 |
|---|---|
| 工程配置 | `package.json`（零运行时依赖）、`.gitignore`、`.dockerignore`、`Dockerfile`、`LICENSE`（保留上游 MIT）、`NOTICE` |
| 入口与基础 | `server.js`、`src/config.js`、`src/http.js`、`src/static.js`、`src/routes/index.js`（仅 `/api/health`） |
| 数据层 | `src/db.js`（WAL + foreign_keys + busy_timeout=5000 + 语句缓存 + 惰性单例）、`src/migrations.js`（7 个版本）、`src/indicators.js`（31 项字典 + UPSERT） |
| 检索 | `src/fts.js`（`indexText` / `queryExpr` / `indexDoc` / `removeDoc` / `search` / `highlight` / `rebuildAll`） |
| 工具 | `src/util/{sha256,zip,dates,ids,amount}.js` |
| 脚本 | `scripts/{migrate,rebuild-fts,seed-indicators}.js` |
| 测试 | `test/{migrations,fts,indicators,util,http}.test.js`（35 用例） |

迁移版本：v1 `upstream_base` → v2 `upstream_ext_columns` → v3 `accounts_acl_shares` → v4 `ai_jobs_audit_logs` → v5 `clinical_indicators_lab_costs_policies` → v6 `docs_fts` → v7 `seed_indicators`。

---

## 2. 主对话独立验收（不采信开发自述）

### 2.1 测试与仓库

| 项 | 命令 | 结果 |
|---|---|---|
| 单测 | `npm test` | **35 pass / 0 fail**（1.7s） |
| 提交历史 | `git log --oneline` | 3 条：`ad68b2e` 骨架、`80449c5` 数据层与 FTS、`2ca1ede` 单测 |
| 工作区 | `git status --porcelain` | 干净 |
| 密钥扫描 | `git ls-files` + `git log --all -p` 匹配 `github_pat_/dckr_pat_/sk-` | **0 命中** |
| 远端 | `git remote -v` | origin = `Kyson-666/health`（开发阶段未 push） |
| 依赖 | `package.json` | `dependencies: {}`，无 devDependencies |

### 2.2 Schema 与 v2 §3 逐列比对（独立脚本，用项目模块迁移临时库后 `PRAGMA table_info`）

- 13 张新表（users / sessions / login_fails / member_grants / record_grants / shares / ai_jobs / audit_logs / indicators / lab_results / costs / insurance_policies + docs_fts）列集合与 v2 §3.2 **完全一致（无缺列、无多列）**。
- 上游扩展列就位且默认值正确：

| 列 | 类型 | 默认值 |
|---|---|---|
| `records.department` | TEXT | `''` |
| `records.exam_item` | TEXT | `''` |
| `records.source` | TEXT | `'manual'` |
| `records.ai_confidence` | REAL | `NULL` |
| `records.verified` | INTEGER | `1` |
| `files.doc_kind` | TEXT | `'其他'` |
| `files.sha256` | TEXT | `''` |
| `files.page_count` | INTEGER | `0` |

- `docs_fts` 实际 DDL：`fts5(kind, ref_id UNINDEXED, member_id UNINDEXED, title, body, orig UNINDEXED, tokenize='unicode61')` —— 与 v2 一致。
- 指标字典：**31 项**（含中英文别名、单位、参考区间、分组），UPSERT 幂等。

### 2.3 FTS 独立功能矩阵（自建数据 + 项目 `src/fts.js`）

| 用例 | 结果 |
|---|---|
| 11 组关键词（尿酸 / 肺结节 / 脂蛋白 / 低密度脂蛋白 / 郑建东 / BI-RADS / 保额 / 自付 / 2026 / 体检报告 / 尿酸 458） | **11/11 命中**，且命中 kind 正确（如「保额」→ policy、「自付」→ cost、「尿酸」→ record+indicator） |
| 单字「肺」 | LIKE 兜底命中 1 条 |
| 不存在词 | 0 条 |
| `memberIds=[2]` 过滤（该成员无此数据） | 0 条（权限过滤生效） |
| `kinds=['indicator']` 过滤 | 仅返回 indicator |
| `highlight('郑建东 尿酸 458 umol/L', '尿酸')` | 正确切分为 命中/非命中 片段 |
| `rebuildAll` | 5 类来源各建索引，增量与全量结果一致 |

### 2.4 服务启动

| 检查 | 结果 |
|---|---|
| `node server.js`（临时 DATA_DIR，PORT=3199） | 启动无报错，自动应用 7 个迁移 |
| `GET /api/health` | 200，返回 `version` + 20 张表清单 |
| `GET /` | 200，占位页 |
| `GET /../package.json`（`--path-as-is`） | 404（目录穿越防护生效） |
| `GET /api/nope` | 404 `{"error":"接口不存在"}` |

---

## 3. 偏差与处理

| # | 偏差 | 处理 |
|---|---|---|
| 1 | 文档示例写 `低密度脂蛋白 → 低密 度脂 脂蛋 蛋白`（4 token），与「重叠 bigram」规则不符（应为 5 token） | 已在 `design-review-v1.md` §2.2 与 `m0-验证记录.md` §3.2 更正为 `低密 密度 度脂 脂蛋 蛋白`；实现按规则（5 token），11 组关键词全命中 |
| 2 | 任务书标题写「30 项」字典，实际清单为 31 项 | 按清单全量落地 31 项；`m0-验证记录.md` §5.3 已更正 |
| 3 | 新增 `src/indicators.js`、`src/util/amount.js`（任务书清单外） | 接受：避免字典双份维护、金额校验独立可测 |
| 4 | `db` 改为惰性单例（`require` 不打开连接） | 接受：避免测试污染 `data/` |
| 5 | `npm test` 用 `node --test "test/*.test.js"`（Node 24 下 `node --test test/` 报模块解析错误） | 接受 |
| 6 | Dockerfile `HEALTHCHECK` 指向 `/api/auth/status`（M1b 才实现） | 已知：M1b 必须实现该端点，否则容器健康检查失败 |
| 7 | AI 端点地址曾写入两份文档 | **已脱敏**（公开仓库不暴露个人 NAS 端点）；端点与 Key 运行时提供 |

---

## 4. 遗留项

1. `/api/auth/status` 未实现 → M1b 首要项（Dockerfile HEALTHCHECK 依赖）。
2. 金额校验函数已就绪但未接入 API → M1b。
3. 未 push → 本记录提交后由主对话统一推送。
4. 临时验证目录在项目外（`Temp/health-proto/`、`Temp/fhv-verify/`），未进仓库。
