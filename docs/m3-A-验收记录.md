# M3-A 验收记录（后端缺口补齐 + 演示数据种子）

- 验收时间：2026-12-28
- 执行开发：dev-b 子代理（`dev-b-m3a`）
- 验收方式：主对话独立复跑测试 + 起真实服务逐场景 curl 复读（不采信子代理自述）
- 结论：**通过**。155 用例全绿；zip 接口 7 场景 + 分类 4 场景全部独立复现；种子数据可复现且幂等；真实库保护生效。

## 1. 交付物清单（已核对 git status 与文件内容）

| 文件 | 性质 | 关键位置 |
|---|---|---|
| `src/config.js` | 改 | `:54-55` 注释 + `CATEGORIES` 在「检查报告」后插入 `'化验'` |
| `src/ai/prompts.js` | 改 | `:45-46` `EXTRACT_CATEGORIES` 同位置插入 `'化验'` |
| `src/routes/files.js` | 改 | `:9` 文档注释；`:21-22` import `ZipStreamWriter`/`today`；`:56` `MAX_ZIP_FILES=200`；`:58-71` `zipEntryName()`；`:96-145` `GET /api/files/zip` |
| `package.json` | 改 | `:13` 仅新增 `"seed:demo"`；version/dependencies/engines 未动 |
| `test/files-zip.test.js` | 新建 222 行 | `zipEntries()`@32（EOCD→central directory）、`localHeader()`@52；用例 ①@59 ②@105 ③@126 ④@135 ⑤@168 ⑥@190 ⑦@212 |
| `test/categories.test.js` | 新建 93 行 | 用例 ①@24 ②@38 ③@53 ④@76 |
| `scripts/seed-demo.js` | 新建 915 行 | `assertSafeDataDir()`@60、`startServer()`@76、`minimalPdf()`@199、`seedAll()`@593、`buildManifest()`@726、`selfCheck()`@778、`main()`@819 |
| `.gitignore` | 改（**主对话改**） | 新增 `data-demo/`、`.verify-tmp/`（子代理禁改该文件，由主对话补） |

未触碰禁改范围：`src/routes/_util.js`、`src/routes/records.js`、`src/db.js` 与迁移 v1–v7、`tools/m3/` 源文件、`prototypes/`、`public/`、`Dockerfile`、`.github/`。

## 2. 独立复跑的验证命令与真实输出

### 2.1 全量测试（主对话复跑）

```
$ npm test
1..155
# tests 155
# suites 0
# pass 155
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 17610.4616
```

基线 144 → 155（+11：zip 7 + categories 4）。两个新测试文件被 `node --test "test/*.test.js"` 正确拾取。

### 2.2 zip 接口（真实服务 `DATA_DIR=data-demo PORT=3210 node server.js`）

| 场景 | 请求 | 实测 |
|---|---|---|
| 正常打包 | `GET /api/files/zip?ids=1,2` | **200**，1125 字节；前 4 字节 `50 4b 03 04`；local header 偏移 26 名长 47，名 = `2026-12-20 体检 美年大健康 郑建东.pdf` |
| 响应头 | 同上 | `Content-Type: application/zip`；`Content-Disposition: attachment; filename*=UTF-8''%E9%99%84%E4%BB%B6%E6%89%93%E5%8C%85-2026-12-28.zip`；`Cache-Control: no-store`；`X-Content-Type-Options: nosniff` |
| ids 缺失 | `GET /api/files/zip` | **400** `{"error":"ids 不能为空"}` |
| ids 空 | `?ids=` | **400** `{"error":"ids 不能为空"}` |
| ids 非数字 | `?ids=abc` | **400** `{"error":"ids 含非法 id"}` |
| ids 空段 | `?ids=1,,2` | **400** `{"error":"ids 含非法 id"}` |
| 不存在 | `?ids=99999` | **404** `{"error":"资源不存在"}` |
| 超上限 | 201 个 id | **400** `{"error":"一次最多打包 200 个文件"}` |
| viewer 越权 | viewer1 打包 `ids=1,2`（郑建东，未授权） | **404** `{"error":"资源不存在"}`（**不是 403**，未泄露存在性） |
| viewer 授权 | viewer1 打包 `ids=5,6`（郑小雨，已授 read） | **200**，662 字节 |
| 重名 | 上传两个 `重名报告.pdf` 后打包 | **200**；central directory 解析出 2 条目：`重名报告.pdf` / `重名报告 (2).pdf`（扩展名保留） |
| 磁盘缺失 | 移走 id=6 的 stored_name 后打包 `ids=5,6` | **404** `{"error":"文件已丢失：重名报告.pdf"}`（**整体 404，未发出半截 zip**）；还原后复跑 **200** |

写操作复读：打包后 `GET /api/files` 仍列出原文件（打包不改库）；验证用的 2 个上传文件已 `DELETE ?confirm=true` 清理，复读 `GET /api/files` 剩 4 个（ids 4,3,2,1），`disk_deleted=true`。

### 2.3 分类「化验」（真实服务复读）

```
$ GET /api/records?category=化验
化验病历数: 4
  id=13 化验 糖化血红蛋白 + 空腹血糖（2026-10）
  id=2  化验 生化全套（2026-07 复查）
  id=7  化验 甲功五项（2026-06）
  id=3  化验 生化全套（2026-03 初查）
```

单测另覆盖：POST 201 后复读 `GET /api/records/:id` 仍为「化验」；PUT 改分类后复读确认且其他字段未动；空分类回落「就诊记录」；`config.CATEGORIES` 与 `prompts.EXTRACT_CATEGORIES` 集合相等、「化验」下标一致（前「检查报告」后「诊断分析」）。

### 2.4 种子数据（`node scripts/seed-demo.js --reset`，退出码 0）

```
成员 4（郑建东/林素华/郑小雨/郑桂芳）· 病历 14 · 指标结果 25（待归一 2）
费用 15 · 保单 6 · 附件 4 · 分享 1（token 43 位）· AI 任务 0
尿酸趋势点数 3 · 提醒：复诊逾期 2 · 复诊将至 2 · 保单即将到期 2
```

主对话独立复读：

```
$ GET /api/overview
cards: {"month_cost":800,"pending_verify":3,"year_cost":2204.5,"member_count":4}
reminders: {"total":6,"overdue":2,"soon":2,"policy_expiring":2}
recent_uploads: 4 · cost_trend_30d: 30

$ GET /api/indicators/1/trend
indicator: 尿酸  count: 3
  2026-03-15  412 umol/L  normal
  2026-07-10  436 umol/L  high
  2026-12-20  458 umol/L  high

$ GET /api/public/shares/<manifest token>   （免登录）
HTTP 200  title: 2026 年度体检（生化全套 + 血常规）  files: 2  allow_download: true
```

manifest（`tools/m3/out/demo.json`）实际字段：

```
members[0]   = {"id":1,"name":"郑建东"}                （共 4）
records[0]   = {"id":1,"title":"2026 年度体检（生化全套 + 血常规）","member_id":1,"category":"检查报告"}  （共 14）
indicators[0]= {"id":1,"name_std":"尿酸"}              （共 31）
jobs         = []
shares[0]    = {"id":1,"token":"50EoSCvm…"(43 位),"resource_type":"record","resource_id":1}
data_dir     = D:\文档\github\health\data-demo
login        = {"username":"kyson","password":"password123"}
```

### 2.5 幂等与真实库保护（主对话实测退出码）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `node scripts/seed-demo.js`（不带 --reset 复跑） | 0 | 跳过造数，仅重建 manifest；业务表零新增 |
| `--data-dir <ROOT>/data` | **1** | 拒绝执行，`data/` 未被创建也未删除 |
| `--data-dir <ROOT>/data --reset` | **1** | 同上 |
| `--data-dir D:/文档/github/other-proj --reset` | **1** | 拒绝（越出项目根） |
| `--data-dir "." --reset` | **1** | 拒绝（指向源码目录） |

`ls -d data` → 不存在，确认保护分支未产生任何副作用。

## 3. 口径裁决（子代理提出的冲突，主对话裁定）

**争议**：派单验收标准 3③ 写「非空非法分类 → 回落默认『就诊记录』」，但 `src/routes/_util.js:33-41` 的 `pickEnum` 只在**空值**时返回 `def`，非空非法值抛 `400 {error:'category取值非法'}`。

**裁定：维持既有 `pickEnum` 行为，不改代码。** 理由：
1. `pickEnum` 被 records / costs / policies / lab / files 五处共用，改其语义会同时改变费用分类、保单类型、指标 flag、附件 doc_kind 的校验口径，属跨模块口径变更，超出本单范围。
2. 「非空非法值静默回落」会把用户填错的分类悄悄改成「就诊记录」，与用户长期约定「缺失与脏值分开处理、禁止编造」相悖；显式 400 更正确。
3. 子代理按实际行为断言（空值回落 + 非法值 400 且不入库）是正确处置，**予以采纳**。派单标准 3③ 的措辞由本记录更正为：「空分类回落默认『就诊记录』；非空非法分类 400 且不入库」。

## 4. 遗留问题

| # | 事项 | 影响 | 处置 |
|---|---|---|---|
| 1 | `manifest.jobs = []` | `tools/m3/impl.js:38` 对 `{job:1}` 回落成字面量 `1` → 路由 `#/verify/1`；P06 验收需真实 job | M3-2 派单前由主对话配置 AI 跑一次识别，或用真实 job id 覆盖 `manifest.jobs`；P06 页面必须对「job 不存在」渲染可见错误态并置 `ready='1'` |
| 2 | 分享 token 30 天后过期 | 过期后 SHARE 屏验收 410 | 复跑 `--reset` 重建；manifest 丢失时脚本会新建 1 条分享补齐（已实测该分支） |
| 3 | 幂等复跑 `audit_logs` +1 | 脚本需登录 owner 读设置，产生 1 条 login 审计 | 属预期，业务表零新增，不处理 |
| 4 | 种子 PDF 为程序生成的最小合法 PDF（无报告内容） | P06 原件预览若直接 pdf.js 渲染会是空白页 | M3-2 决议：原件预览默认渲染「转录文本视图」+ span 高亮，PDF 渲染作为可选切换（见 `docs/m3-1-设计决议.md` 同类处置） |
| 5 | `data-demo/` 曾被 git 视为未跟踪 | 281KB 演示数据可能误入版本库 | **已修**：主对话在 `.gitignore` 增 `data-demo/` 与 `.verify-tmp/`，`git check-ignore -v` 确认生效 |

## 5. 验收结论

- 功能完整性：zip 批量下载、化验分类、演示种子三项缺口全部补齐，接口契约与 v2 §5.3 一致。
- 多用户与权限：viewer 越权统一 404、授权 read 可打包，ACL 口径未被破坏。
- 可复现性：种子脚本幂等、真实库保护四道校验全部生效、manifest 字段满足 `impl.js` 解析要求。
- 回归：155 用例全绿，无既有用例被改坏。
- **M3-A 通过，可进入 M3-1（路由外壳 + P01–P05）。**