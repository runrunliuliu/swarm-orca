# Auto Evolve · Goals 权威排序开发方案

**状态：提案，待评审后实施。** AE-14（PR #278，2026-12-18 合入）交付了 per-project
goals 配置与只读排序对照；本文定义把 goals 从"对照注解"提升为"粗筛后权威排序"
的开发方案，含评审发现的边界补齐项与待拍板决策。

## 1. 背景与现状

### 1.1 选题链路（现状）

```
authorization(repo + query)
  → github.listWorkItems 拉取 open issue 列表（skills/auto-evolve/scripts/plan.py collect_snapshot）
  → auto_evolve_plan.build_plan 纯函数：
      粗筛 _evaluate_issue → excluded / waiting / eligible
      排序 (issue priorityRank → fifo → issue number) → eligible[0] = recommended
      launchable 还要求宿主 agent.quota.recommend 已 admit 一个 agent
  → scheduler.tick / auto_evolve_tick 每轮 launch 前各自 load_for_plan 取当前 repo 的 goals
```

准入（excluded/waiting）是 fail-closed 的：只有 snapshot 能证明的事实才排除
（缺授权 label、excludeLabels、非 open、缺验收、已绑定 worktree、存在 open PR；
waiting：assignee、详情不可读、依赖未结）。

### 1.2 AE-14 goals 现状：只读对照

- `goals.json` 按版本 append 存于 `<state_dir>/`，`stored_repo` 绑定 project。
- `match_goal` 用 label（case-folded）或 title+body 关键词子串匹配 issue。
- `compare_items` 把 eligible 重排为 CLASS_ACTIVE > CLASS_UNMATCHED > CLASS_DEFERRED
  生成 `plan.goals.ranking`，**只注解，不改变** `recommended`/`launchable`。
- tick（`auto_evolve_tick.py:600`）与 scheduler（`auto_evolve_scheduler.py:1805`）
  已把 goals 传入 `build_plan`，管道已通。

### 1.3 问题

operator 在 goals 里表达的项目意图（优先做什么、什么暂缓）目前不影响真实选题：
deferred 命中只是 UI 标注，队首仍由 issue priorityLabels + FIFO 决定。
"先看对照、再决定是否信任"的观察期设计合理，但长期需要 goals 参与决策。

## 2. 目标与非目标

**目标**：goals 在粗筛之后对 eligible 集合行使权威排序，决定 `recommended`；
保留可回退、可审计、可对照的完整链路。

**非目标**：

- 不改变 excluded/waiting 准入逻辑，goals 永不放宽或收紧准入（deferred 只沉底
  不硬排除——硬排除是更强的语义变更，本期不做）；
- 不改变 agent/pool 选择（quota admit、explicitCandidate、taskTier 链路）；
- 不改变 goals 的 append-only 版本模型与 `version_stats` 统计口径。

## 3. 核心设计

### 3.1 排序语义

eligible 集合内分三层，每层内部沿用基线序（issue priorityRank → fifo → issue）：

| 层 | 条件 | 层内次级键 |
| --- | --- | --- |
| CLASS_ACTIVE | 命中至少一个非 deferred goal | 最优 active goal 优先级（P0–P3）→ 基线序 |
| CLASS_UNMATCHED | 未命中任何 goal | 基线序 |
| CLASS_DEFERRED | 只命中 deferred goal | 基线序 |

同时命中 active 与 deferred 时 active 优先（沿用 `compare_items` 现有规则）。
`recommended` 取分层后第一项；`launchable`、concurrency、agent admission 不变。

### 3.2 单一事实来源：`rank_admitted`

不在 `build_plan` 里另写一套排序。抽出纯函数（建议落在 `auto_evolve_goals.py`）：

```
rank_admitted(eligible_items, snapshot_issues, document)
    → 排序后的评估行列表
      （baselineRank, goalRank, rankClass, hits, primaryGoal,
        deferred, deferredReason, headChange）
```

- `build_plan`：取 `ranked[0]` 作 `recommended`，用各行 `rankClass` 生成
  `not_selected` reason，直接组装 `recommended['goal']`；
- `compare_items`：复用同一份 ranked 组装 `plan.goals.ranking` 与 counts。

**排序契约**：`items` 数组保持基线序不原地重排（它是 baselineRank 与 tie-break
的来源），只让 eligible 选取走 ranked。

### 3.3 `authoritative` 开关（per-version，默认 false）

在 goals 文档版本中新增布尔字段 `authoritative`：

- `false`（默认，旧文档缺字段视为 false）：维持现状只读对照，零行为变化；
- `true`：`rank_admitted` 的结果用于 `recommended` 选取。

理由：

1. **样本可比性**：goals.json 是 append-only 版本流。无条件生效会让同一版本号
   前半段"只读"、升级后静默变"权威"，`version_stats` 按版本统计的完成率失去
   可比性；per-version 开关让切换天然产生新版本，观察期与生效期分离；
2. **可回退闭环**：先在对照表验证无误匹配，再发一版 `authoritative: true`；
   出问题发一版 `false` 秒级回退，不丢已配 goals；
3. **向后兼容**：`normalize_version`/`normalize_document` 缺省 false，
   现有 AE-14 测试无需破坏性重写。

### 3.4 配置缺失 / 损坏的回退

- `unconfigured` / `empty` / `invalid`：一律回退规则基线，`plan.goals.status`
  与 `error` 字段照常透出（沿用现有行为）；
- **待确认**：权威模式下配置损坏是维持 fail-open 回退基线（deferred 压着的单
  可能被发出），还是升级为 blocking/告警暂停发单。倾向先维持回退 + error 显著
  透出，观察后再定。

## 4. 评审发现的边界补齐项（必须随本方案一起做）

以下三项来自对本提案的交叉评审，均为真实代码路径：

### 4.1 高危：`_with_dispatch_tier` 未透传 goals

`skills/auto-evolve/scripts/plan.py:279-306` 内部调 `build_plan` 时不传 goals，
按基线第一名解析 taskTier 并拉 quota。若 goals 把 heavy issue 提到队首：
collect 按 standard 拉轻量候选 → tick 按 heavy 重查 → `prepare()` 报
`recommendation_changed` 卡死。

**修法**：`collect_snapshot`/`_with_dispatch_tier` 透传同一份 goals 文档，
保证 preview 与 launch 两端看到同一排序。

### 4.2 双读点漂移：`load_for_plan` 被读两次

`auto_evolve_tick.py:600` 与 `auto_evolve_scheduler.py:1805` 各自读取
`goals.json`。两次读之间文件被更新时，落盘快照与实际发射用不同版本。

**修法**：单次读取、同一份 `goals_doc` 贯穿 preview 与 tick 决策。

### 4.3 不可信正文抢占排序

`match_goal` 对 title+body 做纯子串匹配。权威后，正文随口提到 P0 goal 关键词
（甚至"非目标：不做 XXX"）即可被提权或误沉底。不越过准入边界，但存在
误匹配风险。

**处置（建议）**：本期保留 title+body 匹配，在 Goals UI 与文档中提示 operator
优先用 label 精确匹配；是否收紧为仅 title 留待 `version_stats` 数据再定。

## 5. 交互清单（实现时逐项核对）

| 交互点 | 处置 |
| --- | --- |
| `explicitCandidate`（AE-15） | 选的是 agent/pool 轴，与 issue 排序正交，无需特判；经 taskTier 闭环由 4.1 覆盖 |
| `request['goal']` 落账 | 补 `authoritative`/`rankClass` 字段；注意 `version_at` 回退可能把"配置损坏回退基线"的 launch 误归因到权威版本，需标记 |
| `version_stats` | versions[] 摘要带 `authoritative`，区分观察期与生效期样本 |
| `recommended['reason']` | 硬编码 `highest_priority_fifo_with_admitted_agent` 需按 rankingSource 区分（goals/baseline），避免审计日志与实际逻辑矛盾 |
| `read_comparison` 回放 | 确认 baselineRank 仍以纯规则基线为基准，UI 能区分"只读观察 vs 权威生效" |
| Center UI 文案 | GoalsView/GoalsRailCards 的"只读对照"表述、GoalsRankingTable 的 promoted 文案需按 authoritative 状态更新 |
| `detailUnavailable` issue | body 拿不到 → 关键词落空、label 仍可命中，落 UNMATCHED 层，保守可接受 |
| 多 project | goals 按 `stored_repo` 绑定，scheduler 已按 `authorization.repo` 解析，无需额外设计 |

## 6. 实施步骤（建议拆分）

1. **AE-G1 抽取**：`rank_admitted` 纯函数 + `compare_items` 重构复用；
   `items` 保持基线序；补单测锁定现有对照输出不变。
2. **AE-G2 开关与权威选取**：`normalize_*` 加 `authoritative`；`build_plan`
   在 authoritative 时用 `ranked[0]` 选 recommended；`not_selected` reason
   与 `recommended['reason']`/`recommended['goal']` 适配；单测覆盖分层顺序、
   deferred 沉底、未命中垫底、缺配置回退。
3. **AE-G3 链路贯通**：`_with_dispatch_tier`/`collect_snapshot` 透传 goals；
   `load_for_plan` 单次读取；`request['goal']` 与 `version_stats` 字段补齐。
4. **AE-G4 UI 与文案**：Goals 视图区分观察/生效态，promoted 文案泛化。

## 7. 测试计划

- `tests/core/test_auto_evolve_goals.py`：`rank_admitted` 排序契约、
  authoritative 开关、active+deferred 同命中、配置损坏回退；
- `tests/core/test_auto_evolve_plan.py`：authoritative 下 recommended 选取、
  `not_selected` reason、`launchable` 不受影响；
- `tests/core/test_auto_evolve_tick.py` / scheduler 相关：goals 透传与
  单次读取；
- 验证命令：`tests/run_blast.sh --range <rev>` 圈定受影响模块，
  不跑全量。

## 8. 待拍板决策

1. `authoritative` 开关：**建议加**（per-version，默认 false）；
2. 权威模式下配置损坏：维持 fail-open 回退 + error 透出（本方案默认），
   还是升级为 blocking；
3. body 关键词匹配：本期保留（本方案默认），还是收紧为仅 title；
4. deferred 是否未来升级为硬排除：本期不做，待 version_stats 数据。
