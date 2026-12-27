# M1c 验收记录（公开分享体系 + Dockerfile / GitHub Actions）

- 日期：2026-12-27
- 范围：v2 §5.5 分享 API、review §6.3 分享安全基线、v2 §8.1 Dockerfile、§8.2 GitHub Actions
- 执行：dev-b（开发）→ 主对话（独立验收）
- 结论：**功能验收通过**（`npm test` 98/98；主对话独立脚本 22 项全通过）
- 备注：镜像体积门禁与 GHCR / Docker Hub 双推**无法本机验证**（无 Docker），留到 M4 由 CI 实跑验证。

---

## 1. 交付物

| 类别 | 文件 |
|---|---|
| 分享（已登录侧） | `src/routes/shares.js` |
| 分享（公开侧） | `src/routes/public.js` |
| 路由挂载 | `src/routes/index.js`（按既有 public 路由登记表挂载 `/api/public/*`，路由总数 64 → 70） |
| 测试 | `test/shares.test.js`（14 例） |
| CI | `.github/workflows/release.yml`、`.github/workflows/ci.yml` |
| 构建上下文 | `.dockerignore`（补 `tools/`、`.github/`） |
| 未改动 | `Dockerfile`（与 v2 §8.1 逐行一致）、`package.json`、`src/migrations.js`（v1–v7 只读） |

---

## 2. 主对话独立验收

### 2.1 测试

| 项 | 命令 | 结果 |
|---|---|---|
| 全量单测 | `npm test` | **98 pass / 0 fail**（M1b 84 + 本轮 14） |
| 分享专项 | `node --test test/shares.test.js` | 14 pass / 0 fail |

### 2.2 独立验收脚本（自建临时 DATA_DIR + 真实 `node server.js`）

第一轮 20 项：18 通过；2 项失败（`max_views`、过期）经定位为**验收脚本自身被公开限速（10 次/分钟）拦截返回 429**，非产品缺陷。用**全新进程**（限速器为内存态）单独复验 4 项，全部通过。

| # | 验收点 | 结果 |
|---|---|---|
| 1 | 准备数据（成员/病历/附件） | PASS |
| 2 | 创建分享返回 token（32 字节） | PASS（201） |
| 3 | 列表不含 `token` / `password_hash` | PASS |
| 4 | 公开元信息 200 | PASS |
| 5 | 公开元信息**不含** `member_id` / `record_id` / `token_hash`（仅 `resource_type,title,date,organization,member_name,files,allow_download,expires_at`） | PASS |
| 6 | 公开下载原件**字节一致**（SHA-256） | PASS |
| 7 | 跨资源下载被拒（404） | PASS |
| 8 | `allow_download=0` → 下载 403 | PASS |
| 9 | 密码分享未提交密码 → `{"needPassword":true}` 且**无任何资源信息** | PASS |
| 10 | 错误密码 → 401 | PASS |
| 11 | 正确密码 → 下发分享 Cookie 后可访问 | PASS |
| 12 | **登录 Cookie 不能冒充**分享 Cookie | PASS |
| 13 | 撤销后公开访问 → 410 | PASS |
| 14 | `max_views=1`：首次 200、二次 410 | PASS（复验） |
| 15 | 过期分享 → 410（改库把 `expires_at` 设为过去） | PASS（复验） |
| 16 | 未知 token → 404 | PASS（复验） |
| 17 | 公开接口限速生效（出现 429） | PASS |
| 18 | viewer 创建分享 → 403 | PASS |
| 19 | member 分享不可见资源 → 404 | PASS |
| 20 | member 分享可读资源 → 201 | PASS |
| 21 | 非创建者撤销他人分享 → 403 | PASS |

### 2.3 Dockerfile / CI 审阅

- `Dockerfile`：与 v2 §8.1 **逐行一致**（单阶段 `node:24-alpine`、无 apk、`USER node`、`VOLUME /app/data`、`HEALTHCHECK` 打 `/api/auth/status`——该端点 M1b 已实现并实测 200）。
- `.dockerignore`：`docs/ prototypes/ test/ tools/ .git/ .github/ data/ node_modules/ *.md` → 镜像内仅 `package.json`、`server.js`、`src/`、`public/`、`scripts/`。
- `release.yml`：`permissions: {contents: read, packages: write}`；触发 `push.tags: v*` + `workflow_dispatch`；步骤 = checkout → Node 24 → `npm test` → buildx → GHCR（`GITHUB_TOKEN`）→ Docker Hub（`DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN`）→ 双推（`ghcr.io/kyson-666/health:<tag>`、`kyson666/health:<tag>`，均含 `latest`）→ 体积门禁（**registry manifest 各层 size 之和 = 压缩后体积**，> 80MB 则 `exit 1`）→ job summary。
- `ci.yml`：`push` / `pull_request` 到 `main` → Node 24 → `npm test`。
- 两个 workflow 均通过 PyYAML 语法校验。

---

## 3. 偏差与处理

| # | 偏差 | 处理 |
|---|---|---|
| 1 | member 创建分享按「可读即可分享」实现（任务书口径），v2 §4.1 角色表写「仅自己可读写的资源」 | 按任务书实现；若需收紧为 `canWrite`，仅需改 `src/routes/shares.js` 一处判定（**待用户拍板**） |
| 2 | 体积门禁用 registry manifest 层大小之和（压缩后），而非 `docker inspect .Size`（本地解压后体积） | 接受：`node:24-alpine` 解压约 150MB，用解压体积做 80MB 门禁必然误判；两个数字都输出到 job summary |
| 3 | 公开接口**所有**请求（含 401/410）都计入 10 次/分钟限速 | 接受：防密码暴力破解 |
| 4 | 分享 Cookie 为无状态 HMAC 签名（复用 `session_secret`，绑定 `token_hash` + 过期时间），不落库 | 接受：schema 冻结，不能新增分享会话表 |
| 5 | 公开元信息不含 `member_id` / `record_id` / `policy_id`，仅保留附件 `id`（下载路由必需） | 接受：符合「最小必要信息」 |
| 6 | 未知 token → 404（v2 只规定过期/撤销/超限 410） | 接受 |
| 7 | 无密码分享 `POST /api/public/shares/:token` 返回 `{ok:true, needPassword:false}`（幂等、不下发 Cookie） | 接受 |
| 8 | 重复撤销返回 200 但不重复写审计 | 接受 |
| 9 | `.dockerignore` 额外排除 `.github/` | 接受 |

---

## 4. 遗留项

1. **镜像体积与双推未验证**（本机无 Docker）→ M4 用 `workflow_dispatch` 实跑 CI 验证，并核对 job summary 中的压缩体积。
2. **仓库 Secrets 未配置**：`DOCKERHUB_USERNAME`、`DOCKERHUB_TOKEN` 需在仓库设置中添加（或由主对话用 API 写入），否则 release 的 Docker Hub 登录步骤会失败。
3. 分享前端页（`#/share/:token`）属 M3；AI 链路属 M2。
4. 分享列表固定 `LIMIT 500`，未做分页（任务书未要求）。
5. 待用户拍板：member 分享权限口径（可读 vs 可写）。
