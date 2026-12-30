# 家庭健康档案 · 二次开发交接文档

- 日期：2026-12-30（v0.3.0 已提交 main，**未打 tag / 未推镜像**）
- 接收对象：下一个接手二次开发与功能复核的模型 / 开发者
- 项目根：`D:/文档/github/health`（唯一项目根，禁止触碰 `D:/文档/github/` 下其他目录）
- 远端：`https://github.com/Kyson-666/health.git`（公开），GitHub Wiki 与 Release 已同步
- 本文件目标：让接手方**不读旧会话**就能开工。工程红线、API 契约、已知缺陷、验证手段全部在此。

---

## 0. 一分钟了解项目

私有化部署的家庭健康档案系统：上传体检报告 PDF/图片 → AI 转录 + 结构化抽取 → 人工核对入库。
支持家庭成员档案、指标趋势、费用（医保/自付）、保单、FTS5 全文检索、分享链接、原件永久保留（SHA-256）。

- 技术栈：**零依赖** Node.js ≥24（`node:sqlite`）+ 原生 ESM 前端（无框架、无内联脚本，CSP `script-src 'self'`）
- 部署：Docker（`docker-compose.yml`，镜像 `ghcr.io/kyson-666/health` / `kyson666/health` 双源）
- 测试：`npm test`（node:test，**201 用例**，Node v22 下 node:sqlite 可直接 require）
- 上游：fork 自 `wolfpan/medical-archive`（MIT，保留 NOTICE 署名）

## 1. 当前状态快照（截至本文件）

| 项 | 值 |
|---|---|
| main HEAD | `92b3ed6`（v0.3.0，**未打 tag、未推镜像**，等用户授权发布） |
| 最新已发布 tag / 镜像 | v0.2.2 = `878773f`，双源 digest `sha256:2b56ef99…`（amd64） |
| 测试基线 | 201 pass / 0 fail（`npm test` ≈14s） |
| Release | v0.2.1、v0.2.2 均附离线 `health-<版本>.tar`（群晖「从文件添加」用） |
| Wiki | `health.wiki` 仓库已推 6 页（用户向）；本地源 `wiki/`，改动后需手工同步 |
| 用户向文档 | README 已重写为小白向（特性/部署/FAQ），含商务邮箱 `117314728@qq.com` |
| **用户明确指示** | **发布（打 tag / 推镜像）必须等用户点头**。本地提交 main 可以 |

## 2. 目录与代码地图（读码顺序）

```
server.js                 入口：http.createServer + 路由挂载 + 静态服务（~60 行）
src/
  config.js               环境变量与常量（PORT/HOST/DATA_DIR/MAX_UPLOAD/AI_TIMEOUTS*）
  db.js                   SQLite 打开 + PRAGMA + 迁移入口
  migrations.js           全部建表（16 张，含 schema_migrations 版本表）
  http.js                 HttpError / readJson / readJsonBig / 工具
  auth.js + sessions      scrypt 密码、会话 cookie（fhv_session，TTL 7d）、5 次锁定 15 分钟
  acl.js                  四角色 owner/admin/member/viewer + capability（requireCap）
  fts.js                  FTS5 同步（syncDoc/removeDoc；docs_fts 覆盖病历/费用/保单/附件）
  audit.js                writeAudit（audit_logs）
  static.js               静态文件 + CSP 头
  routes/                 17 个路由文件共 4106 行（见 §3 API 地图）
    index.js              路由聚合；HttpError 按 e.status 透传给前端
  ai/                     AI 链路 8 个模块（见 §4）
  util/                   amount（医保自付校验）、dates
public/                   前端（原生 ESM）
  js/main.js              hash 路由分发（桌面 P01-P17 / 移动 m-*）
  js/api.js               全部 REST 封装（ApiError）
  js/ai.js                AI 全链路客户端（submitPdfPages 并发≤2/批≤6、runRecognition）
  js/pdf.js               pdf.js 封装（openPdf/pageImageBase64/imageFileDownscale）
  js/pages/p*.js          桌面 17 页；js/pages/m/m-*.js 移动 18 屏
  css/pages/*.css         每页独立样式（几何按 1440/390 基线绝对定位）
test/                     20 个测试文件 185 用例（node:test + 临时目录 env）
scripts/                  migrate / seed-indicators / seed-demo / rebuild-fts
tools/m3/                 视觉基线/CDP 验收工具（基线未随 v0.2.2 更新，见 §8）
prototypes/               原型（已入库，见 §6）
wiki/ + wiki-assets/      用户文档源 + 8 张截图（README 引用，勿删）
docs/                     每个里程碑的设计决议/实现说明/验收记录（跨会话记忆库）
```

## 3. API 地图（85 端点）

| 文件 | 覆盖 |
|---|---|
| routes/auth.js | setup/login/logout/me/status/change-password |
| routes/members.js | 成员 CRUD + grants |
| routes/records.js | 病历 CRUD（10 类枚举，见 config.CATEGORIES） |
| routes/files.js | 上传/列表/元数据/更新/zip 批量下载/**单删/批删**（§4.3） |
| routes/ai.js | 976 行，AI 全链路（§4.1） |
| routes/lab.js | 指标字典 CRUD + lab_results（趋势数据） |
| routes/costs.js / policies.js | 费用 / 保单 |
| routes/search.js | FTS5 全文检索单字 LIKE 兜底 |
| routes/shares.js | 分享链接（token 仅创建时返回一次，库存 SHA-256） |
| routes/users.js | 账号管理（owner/admin） |
| routes/backup.js | GET /api/backup（zip：VACUUM INTO 快照+全部原件）/ export JSON |
| routes/dashboard.js | 首页聚合 |
| routes/public.js | 分享链接公开访问（免登录） |
| routes/settings.js | settings 表 KV |

写操作约定：写后必须复读验证；接口返回 ok ≠ 落库。

## 4. AI 链路（最容易出事故的区域）

### 4.1 数据流（无回调、无轮询、前端同步串行）

```
前端 runRecognition（public/js/ai.js）
  POST /api/ai/jobs {member_id, file_ids}
    → 服务端对 PDF 跑快路径：extractPdfText → hasEnoughText？
      true  → transcript 写入（source=pdftext），needs_pages=false
      false → needs_pages=true（等待页图）
  对 needs_pages 文件逐页：前端 pdf.js 渲染页图 → POST /api/ai/jobs/:id/pages
    → 服务端 transcribe.transcribePage（并发闸门 2）→ 覆盖写 transcript
  POST /api/ai/jobs/:id/extract → extract.extractAndNormalize → draft
  人工核对（P06）→ POST /api/ai/jobs/:id/commit → 事务写业务表
```

ai_jobs 表字段：status(queued/running/done/failed) / stage(upload/transcribe/extract/normalize/ready) / transcript(JSON) / draft(JSON) / error。`GET /api/ai/jobs/:id` 返回全部状态，**支持断点续传（transcript 逐页持久化）**——这是修 504 的基础。

### 4.2 已修的事故（v0.2.2，勿回退）

**字体流乱码事故**：`src/ai/pdftext.js` 曾把 PDF 字体程序流二进制当文本（实测 88 万字符、60% 可读假象，通过 200 字阈值 → 跳过视觉路径 → 抽取模型拒收）。修复 = 双层防线：
1. `isContentStream`：只解析含 `BT…ET` + `Tj|TJ|Td|TD|T*` 的内容流；
2. `looksLikeText`：CJK+ASCII 可读占比 ≥0.90（`MIN_READABLE_RATIO`）+ 辅音串≥8 噪声规则。
校准数据：事故乱码占比 0.27-0.35，正常中文 0.987，正常英文 1.0——0.90 有巨大间隔，勿随意调低。
回归样本：`C:/Users/19625/Desktop/体检报告.pdf`、`南山医院超声报告.pdf`（均为图片包装型，hasEnoughText 必须 false）。

**抽取段门禁**（`src/ai/extract.js`）：transcript 前 5000 有效字符 `looksLikeText` 不过 → 422「转录文本疑似乱码…请确认识别模型具备图像识别能力」。用户报错的另一独立原因：**视觉模型配成了纯文本模型**（transcribe 走 image_url，纯文本模型必然乱码）——排障指引已写入 wiki FAQ。

### 4.3 附件删除契约

`deleteFileInternal(db, user, id, ip)`（routes/files.js）是唯一删除实现：DB 行删除（insurance_policies.attachment_id 外键置 NULL）+ FTS 移除 + `fs.unlinkSync` 物理删盘 + `file_delete` 审计。单删 `DELETE /api/files/:id?confirm=true` 与批删 `POST /api/files/batch-delete {ids≤200, confirm:true}` 都走它。**新增删除入口必须复用，禁止再抄一份逻辑。** 前置校验顺序：cap → confirm → 404（防存在性泄露）。

### 4.4 图片提交压缩

`public/js/pdf.js` `imageFileDownscale(blob,{maxSide:1600,quality:0.85})`：JPEG 导出 >2.8M 字符则降 q0.7 重试一次；任何失败返回 null → `submitImageFile` 回退原图直传。服务端上限 `MAX_IMAGE_B64=12MB`（413）。

## 5. 工程红线（违反即返工，全部来自真实返工教训）

1. **dev-b/dev-flush 子代理干活**：主对话只调研/设计/验收；派单必给目标文件、验收标准（可验证）、禁改范围、返回变更清单(文件:行号)。
2. **零依赖铁律**：后端只用 Node 内置模块；前端无框架无内联脚本无第三方运行时包。新增任何依赖 = 违规。
3. **CSP `script-src 'self'`**：前端禁止 innerHTML 插用户可控内容（icon SVG 白名单式硬编码可），禁止 `<script>` 注入，样式走 CSS 文件/CSSOM。
4. **原件不可变**：上传文件随机重命名 stored_name + SHA-256；任何功能不得改动已存原件。
5. **写操作复读验证**；「缺失」与「脏值」分开，禁止编造。
6. **规则/口径改动跑 ≥3 互斥场景矩阵**；单样本通过不算通过。
7. **PII**：密钥/私域域名/内网 IP 严禁入仓库；PAT 只行内使用（`D:/文档/github/secret.txt` 第1行 GitHub PAT、第3行 Docker Hub PAT、第4行 AI 网关 key）。提交前必须跑一遍凭证扫描，覆盖 GitHub fine-grained / classic PAT、Docker Hub PAT、AWS Access Key、以及 `sk-` 开头的 AI 密钥（**扫描模式本身不要写进文档或代码注释**，否则会持续误触扫描器——本项目 commit `b99e104` 就是为此清理过一次）。历史遗留：v0.2.0 历史提交仍含私域域名与局域网 IP（用户未决定是否重写历史）。
8. **发布流程**：主对话验证 → 用户明确授权 → 才 commit/tag/push 镜像（见 §1 用户指示）。推 tag 显式 `refs/tags/vX.Y.Z`，绝不 `git push --tags`。CI release.yml：tests → buildx → GHCR 必推 + Hub 按 secrets 可选 → 80MB 体积门禁。
9. **移动端适配要实测**：按钮/输入框实际宽度、横向溢出，用无头浏览器量数值，不能只看 CSS。
10. **Git 身份**：本机无全局 git config，commit/tag 必须 `-c user.name="Kyson-666" -c user.email="kyson-666@users.noreply.github.com"`。push 需代理：`git -c http.proxy=http://127.0.0.1:7897 -c http.version=HTTP/1.1 -c http.sslVerify=false push https://x-access-token:<PAT>@github.com/Kyson-666/health.git <ref>`，**push 退出码不可信**，必须 ls-remote/API 复核。

## 6. 原型（已入库，接手方验收页面用）

- `prototypes/家庭健康档案系统-原型全量.pdf`：桌面 18 页 + 移动 18 屏全量导出
- `prototypes/export/pages/index.html`：**本地双击即可用**的交互原型（26 页，190 热区，按 I 键调交互说明）
- `prototypes/export/json/`：每页完整节点树（几何/文案/颜色对照源）
- `prototypes/export/hotspots.json`：交互热区映射（含设计意图注释）
- `prototypes/screenshots/`：5 张代表页截图
- 在线可编辑源：https://ardot.tencent.com/file/761834953455553
- 注意：原型是设计基线，v0.2.1/v0.2.2 已按用户要求偏离（登录页去红条/小字、P17 API Key 可输入、附件批量删除按钮等），**以代码现状为准**，原型用于对照布局与设计意图。

## 7. 环境事实（Windows + git-bash，实测）

- Node v22.23.4（node:sqlite 可直接用，无需 --experimental-sqlite）；本机**无 docker CLI**——镜像验证用 `C:/Users/19625/bin/crane.exe`（v0.22.1，digest/tar 导出）或 registry API。
- 无头浏览器：playwright-core@1.66.1（`.verify-tmp/` 有 node_modules）+ `C:/Users/19625/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe`（launch 时显式 executablePath）。
- 演示库：`npm run seed:demo`（data-demo，虚构夹具数据，账号 kyson/password123）；起服务 `DATA_DIR=D:/文档/github/health/data-demo PORT=3000 node server.js`。
- 联网：Bash curl 自动代理；api.github.com 可 `--noproxy '*'` 直连；hub.docker.com 必须 `-x http://127.0.0.1:7897`。
- GitHub secrets 已配 DOCKERHUB_USERNAME/TOKEN（API + nacl SealedBox，body 字段名必须 `encrypted_value`）。

## 8. 未闭环问题（按优先级，接手方从这里开始）

| # | 问题 | 状态 | 建议 |
|---|---|---|---|
| 1 | **AI 识别长任务 504**（用户 17:30 报告：双文件同时识别，网关 60s 断开） | 已定位未修 | 应用层无 504（grep 零命中，超时统一 502），504 来自 AI 网关/nginx `proxy_read_timeout` 60s。根治：前端改轮询 `GET /api/ai/jobs/:id`（status/stage/pages_done 已就绪，transcript 断点续传），把 runRecognition 的"整链 await"拆成"提交+轮询+进度条"；同时建议用户把网关 read_timeout 调 ≥300s |
| 2 | 图片附件识别失败另一嫌疑：视觉模型配成纯文本模型 | 已写 FAQ | 待用户确认其「识别模型（视觉）」是否带视觉能力 |
| 3 | tools/m3 视觉基线过期（v0.2.1/22 大量 UI 变更） | 未重建 | 下次跑视觉验收前需重建基线 |
| 4 | v0.2.0 历史提交含私域域名/内网 IP | 用户未决 | 重写历史 + 强推会破坏 clone，等用户拍板 |
| 5 | 移动端保存 AI 密钥后菜单副标题不实时刷新 | 小 | 重进页面生效，可顺手修 |
| 6 | 抽取段 30000 字截断（超长报告丢内容） | 设计取舍 | 若轮询方案落地，可考虑分页分批抽取 |

## 9. 快速上手清单（新会话第一小时）

1. 读本文件 + `docs/m4-发布记录.md`（发布基线）+ `docs/家庭健康档案系统-设计文档-v2.md`（架构规格，§5/§6 是 AI 链路设计原意）。
2. `npm test` 确认 185 全绿 → `npm run seed:demo` → 起演示实例 → 浏览器过一遍 17 页。
3. 用 `prototypes/export/pages/index.html` 对照页面设计意图。
4. 任何改动：先派 dev-b（带验收标准）→ 主对话验收（`npm test` + 抽查 diff）→ 更新本文件 §8。

## 10. 版本史速查

| 版本 | 要点 |
|---|---|
| v0.1.0 | M0-M2：基础能力（病历/指标/费用/保单/AI 脱敏/权限/分享） |
| v0.2.0 | M3-M4：26 帧前端、移动 18 屏、打印版式、发布门禁（tag `9811a14`） |
| v0.2.1 | UI 修复包：API Key 可输入/清除、登录页去红条小字、搜索框截断（`28257fd`）+ README/Wiki 用户向重写 |
| v0.2.2 | 扫描 PDF 字体流乱码修复（双层防线）、图片附件压缩、附件批量删除（`878773f`） |
| v0.3.0 | 待核对闭环、趋势口径受 verified 约束、病历/成员删除入口、D4 新建字典项、移除内置默认模型、问诊 record_id 绑定、PC/移动统一、零依赖红线修复（`92b3ed6`，未发版） |

---

*本文件由主对话于 2026-12-29 编写、2026-12-30 更新；下一个里程碑完成后请同步更新 §1/§8/§10。*
