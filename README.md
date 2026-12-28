# 家庭健康档案系统（Family Health Vault）

零依赖的家庭健康档案管理系统：检查报告归档、化验指标趋势、费用与保单管理、全文检索，
内置 AI 识别（转录 / 抽取 / 问诊，脱敏后出本机）。后端 Node.js（`node:sqlite`）+ 原生 ESM 前端，
`dependencies: {}`，无框架、无内联脚本（CSP `script-src 'self'`）。

## 功能清单

- **病历档案**：就诊 / 检查 / 化验 / 诊断等 10 类归档，病历详情含诊断结论、异常指标表、
  报告原文、关联费用与附件清单；P07 支持「打印带给医生」（`window.print()` + `@media print` 版式）。
- **附件原件**：PDF / 图片上传，原件随机重命名（`stored_name`）+ SHA-256 校验，不可变；
  pdf.js 浏览器内存渲染预览，页图不落盘。
- **化验指标**：指标库 + 趋势图，异常指标自动标注，检验报告逐项核对入库。
- **费用与保单**：诊疗费用记账（医保 / 自付拆分校验）、保险保单管理。
- **AI 识别**：上传报告 → 转录 → 结构化抽取（病历 / 指标 / 费用草稿）→ 人工核对 → 入库；
  问诊会话。发送模型前脱敏（`[NAME]/[ID]/[PHONE]/[ADDR]/[NO]` 占位符），回答后还原。
- **检索**：全文检索（FTS5）覆盖病历 / 费用 / 保单。
- **多用户与权限**：owner / admin / member / viewer 四角色，ACL 隔离；分享链接
  （过期 / 撤销 / 超限 / 密码 / 禁下载）明文 token 仅创建时返回一次，库内只存 SHA-256。
- **审计**：备份 / 导出 / 删除 / 分享等关键操作写 `audit_logs`。
- **备份与恢复**：`GET /api/backup` 流式 zip（`VACUUM INTO` 一致性快照 + 全部原件），
  `GET /api/export` JSON 导出，含全部业务表。
- **移动端**：390×844 基线响应式界面（18 屏：概览 / 拍照上传 / 病历 / 核对 / 检索 / 趋势 /
  问诊 / 提醒 / 成员 / 费用 / 保单 / 设置 / 成员列表 / 指标库 / 附件 / 登录）。

## 部署

### Docker

```bash
docker build -t family-health-vault .
docker run -d -p 3000:3000 -v "$PWD/data:/app/data" family-health-vault
```

镜像基于 `node:24-alpine`，`USER node`，带 HEALTHCHECK；数据持久化在挂载卷 `/app/data`。

### 本地（Node.js ≥ 24）

```bash
npm install      # 无运行时依赖，仅确保环境
npm start        # 默认 0.0.0.0:3000，数据目录 ./data
```

环境变量：`PORT`（默认 3000）、`HOST`（默认 0.0.0.0）、`DATA_DIR`（默认 `./data`）、
`AI_API_KEY` / `AI_BASE_URL` / `AI_MODEL` 等（AI 功能按需配置，未配置时 AI 接口返回 400）。

## 演示库初始化

```bash
npm run seed:demo            # 在 ./data-demo 生成演示库（不触碰真实库 ./data）
node scripts/seed-demo.js --reset   # 重置演示库
```

演示账号（仅演示库夹具，非真实凭据）：

- owner：`kyson` / `password123`
- viewer：`viewer1` / `password123`

演示数据：病历 16、费用 16、保单 6、附件 6、AI 会话 4、分享 1、成员 4 等，
并生成 `tools/m3/out/demo.json` 路由占位清单供验收工具使用。

## 测试

```bash
npm test        # node:test 全量用例（155）
```

## 版本

- **0.2.0**（M3 + M4）：移动端 18 屏、打印版式（`@media print`）、备份含新表回归、
  PII 审计、发布门禁收尾。
- 0.1.0：M0–M2 基础能力（病历 / 指标 / 费用 / 保单 / AI 脱敏链路 / 权限 / 分享）。
