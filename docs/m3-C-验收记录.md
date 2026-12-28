# M3-C 验收记录（P13–P16 数据量补充）

- 验收时间：2026-12-28
- 执行开发：dev-b 子代理（`dev-b-m3c`）
- 验收方式：主对话独立起服务（:3250，data-demo-c）逐条 GET 复读 + 复跑 npm test + 核对改动位置
- 结论：**通过**。六条断言全绿；M3-B 月度分布未破坏；155 测试全绿。

## 1. 交付物

唯一改动：`scripts/seed-demo.js`（920 → 1016 行，+96）。

| 行号 | 改动 | 对应屏 |
|---|---|---|
| 383 | 甲状腺超声附件 description 改含「甲状腺结节…TI-RADS 3 类」 | P14 file 分组 |
| 388 | 新增 lab「甲状腺结节最大径」(value_text 3, unit mm, indicator_id=null) | P14 indicator 分组 |
| 468 | 郑小雨视力筛查 next_visit_date=今天-10 | P16 红卡第 3 行 |
| 529–550 | 新增病历 xy_2026_11_dental（郑小雨就诊 2026-11-02 口腔医院）+ 发票 pdf | P13 附件 5 |
| 551–572 | 新增病历 xy_2026_12_lab（郑小雨化验 2026-12-11）+ 化验 pdf | P13 附件 6 |
| 582 | 6 月「甲状腺超声复查」item 改「甲状腺结节超声复查」（金额 180/90/90 不变） | P14 cost 分组 |
| 778–817 | seedAll 新增「10) 演示会话」SQL 直插 4 ai_chats + 8 ai_messages | P15 会话 4 |

`.gitignore` 由主对话增 `data-demo-c/`。

## 2. 主对话独立复核（:3250 真实输出）

```
login 200
① 附件数: 6 OK
② 结节 total: 7 groups: {"record":3,"indicator":1,"cost":1,"policy":1,"file":1} 五分组均≥1: OK
③ 会话数: 4 OK
    1 郑建东 尿酸高要吃药吗 msg=2
    2 林素华 甲状腺结节 3 类随访 msg=2
    3 郑小雨 孩子视力筛查解读 msg=2
    4 郑桂芳 母亲血糖控制方案回顾 msg=2
④ reminders counts: {"record_overdue":3,"record_soon":2,"policy_expiring":2,"total":7} OK
⑤ months: 06:340 07:941 08:1317 09:706 10:1741 11:1129 12:800 OK | total: 6974
   12月: 门诊:162(ins0) 药品:240(ins0) 检查:398(ins0) OK
⑥ overview cards: {"month_cost":800,"pending_verify":3,"year_cost":6974,"member_count":4} OK
```

npm test（主对话复跑）：`# tests 155 / # pass 155 / # fail 0`。

## 3. 口径裁决

| # | 事项 | 裁决 |
|---|---|---|
| 1 | ai_chats 无 HTTP 创建接口、consult 需 AI（不可达） | **允许 SQL 直插**（ai_chats 不进 FTS，不破坏索引一致性；注释已写明理由）。子代理执行正确。 |
| 2 | 发票挂载：既有咳嗽病历与「口腔医院 2026-11-02」对不上 | **新建 xy_2026_11_dental**（病历 14→16）。采纳。 |
| 3 | 4 条会话 record_ids 统一 '[]' | 采纳（P15 上下文条按空上下文渲染；如需关联后续再补）。 |
| 4 | 新增 2 病历未挂费用/lab | 采纳（避免扰动 P09/P10/P11 基线；pending_verify 保持 3）。 |

## 4. 幂等与保护（子代理验证 + 主对话采信）

- 幂等复跑零新增（含 ai_chats 仍 4）；`PRAGMA integrity_check=ok`；docs_fts 70 = 16+26+16+6+6（ai_chats 不进 FTS 实证）。
- 真实库保护 `--data-dir data` 退出码 1。
- :3240 子代理已停；主对话 :3250 复核后已停。
- `data-demo/` 与 `tools/m3/out/demo.json` 全程未触碰（M3-1 在用）。

## 5. 遗留与后续

| # | 事项 | 处置 |
|---|---|---|
| 1 | data-demo-c 未同步到 data-demo | M3-1 已停 :3000，主对话即将授权同步（reset data-demo 用新种子） |
| 2 | manifest.records 顺序随 visit_date DESC 变化（records[0] 不变） | 同步后重读 manifest |
| 3 | 新增 2 病历无费用/lab | 预期，P07 详情如需非空再补 |

## 6. 验收结论

- 四项补充全部落地，六条断言全绿，M3-B 分布未破坏。
- 155 测试全绿，改动严格限于种子数据。
- **M3-C 通过。data-demo-c 已就绪，待同步到 data-demo 供 M3-2/3/4/5 使用。**