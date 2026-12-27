# AE-13 失败聚类、独立审核与自动建单（实现契约）

**状态：离线实现已交付，未启用任何真实发布。** 目标与分工见
[开发计划](development-plan.md) M4 与 issue #277；本文定义模块边界与不变量。
与 #335（AE-16）共用 Trace 契约、检测器骨架、独立审核与发布机制；本实现只覆盖
故障侧，效率侧模块不在本次范围。

## 模块

| 模块 | 职责 |
| --- | --- |
| `auto_evolve_trace.py` | 版本化 Trace schema（`TRACE_SCHEMA_VERSION`）、归一化、`classify_attempt` 五态结局、`unlabeled` 检测视图、`evidence_gaps` |
| `auto_evolve_trace_collect.py` | 只读盘点：遍历 `<state-dir>/ledger/tasks` 生成 trace，`inventory` 记覆盖范围；fixture 走同一归一化 |
| `auto_evolve_detector.py` | 版本化检测器 `startup_delivery.v1`、`quota_admission.v1`；输出 hit/miss/insufficient_evidence + 机制签名 |
| `auto_evolve_replay.py` | 脱敏回放集与离线报告（命中、反例、证据缺口、draftWorthy） |
| `auto_evolve_hypothesis.py` | 未知模式发现：注入 analyzer、有界预算、超时/失败→pending_verification；假设只能成为 detector 候选，启用需安全审查+隔离验证 |
| `auto_evolve_cluster.py` | 根因指纹（mechanism+location+signature，不含 detector 名）、跨分析器去重、自动起草准入 |
| `auto_evolve_issue_draft.py` | 公开字段白名单草稿、敏感信息扫描、公开 payload |
| `auto_evolve_issue_review.py` | 两轮独立审核状态机；PASS 绑定 draftDigest+evidenceVersion+baselineSha |
| `auto_evolve_issue_registry.py` | 共享根因注册表 + SQLite 排他认领 + 跨分析器每日额度 |
| `auto_evolve_issue_publish.py` | 发布门禁、意图持久化、丢回执对账、标签与未分诊拦截 |
| `auto_evolve_incremental.py` | #583 M2 增量索引：SQLite 来源/工件/游标表、文件与目录修订标记、按调用类别的解析/检测/分析计数与 `sources.backfillBudget` 回填预算；检测与分析工件键含检测器版本与策略摘要，版本升级只失效对应记录 |
| `auto_evolve_problem_pool.py` | #584 M3 问题池：可撤销 occurrence 存储（内容寻址 ID、跨来源合并、冲突暂停）、按 problem_key 的跨天准入判定与首个阻塞原因、issue 关闭/复发状态、以及与实际发布准入的只读逐组对照；不写发布路径 |
| `auto_evolve_ae13_eval.py` | 留出集划分、命中精确率/召回率/根因通过率/未知率/复发率/Issue 有效率 |

## 不变量

- **结局与过程分离**：单条命令报错、退出原因不明、轨迹中断一律 `unknown`；
  `confirmed_failure` 只来自账本可证的终态（`Failed`/`Rejected`）。
- **标签隐藏**：检测器只见 `unlabeled` 视图；`recovered` 上的命中是真实异常
  检出而非误报，但不计入失败准入。
- **准入**：同一指纹至少两个独立 `taskKey` 的 `confirmed_failure` 候选，且
  `reproducibleOnBaseline is True`；`None`（未核实）不通过。重试、重复上报、
  效率类证据都不凑数；无法确认的退出事件记 `observationGap` 单列。
- **指纹共享**：指纹只含已核实机制（mechanism+location+signature），故障与
  效率两类分析器命中同一根因时落在同一指纹、同一注册表行、同一额度。
- **审核隔离**：round1 只含任务要求与可核验证据，出现 draft/author/score 等
  字段直接拒绝；round1 判定先落盘再进入 round2。REVISE 至多两轮，每轮重审；
  UNKNOWN/超时/非法输出/证据引用失效/篡改 → `manual_pending`。
- **发布**：预检（准入、PASS 版本绑定、授权有效期与仓库、暂停、根因已知）→
  白名单 payload + 敏感扫描 → 注册表同一事务内查重 + 原子预留共享额度 →
  持久化意图后才调 adapter。超时/丢回执记 `receipt_unknown`，下一轮按 marker
  对账，未确认前禁止重发。已存在 Issue（含已关闭）只关联证据。
- **未分诊拦截**：创建即带 `auto-discovered`+`needs-triage`；即使标签写失败，
  `auto_start_allowed`/`scheduler_exclusion` 仍要求显式 `triaged` 记录。
  派生自 auto-discovered Issue 的候选判 `recursive_candidate` 拒绝发布。

## 明确不做

不启用真实发布权限、不自动评论/重开/关闭议题、不授权开发/合并/部署、不引入
AutoFA 运行时、不实现 #335 的效率评估模块。所有 analyzer/reviewer/github
adapter 均为注入接口；`auto_evolve_replay.py` 是当前唯一可运行的端到端离线
路径。
