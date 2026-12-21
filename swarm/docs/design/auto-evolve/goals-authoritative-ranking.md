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

**处置**：本风险由 §5 的 agent 语义匹配根治——关键词子串匹配整体移除，
正文不再参与确定性匹配，误命中/劫持路径消失。

## 5. 相关性判断：agent 语义匹配

§4.3 记录的 body 子串误匹配风险，证明关键词匹配表达力有限。本节定义
issue↔goal 相关性的新方案：**label 精确匹配 + fast 档 agent 语义判断**，
关键词子串匹配整体移除、无过渡期。本方案与 §3 权威排序配套实施
（顺序见 §7）。

### 5.1 现状约束

`match_goal` 是纯函数、零成本、确定性的；`build_plan` 是纯函数
（不读网络），`--snapshot` 回放依赖同一输入重建同一 plan。这是
auto-evolve 可审计性的基础。引入模型判断后，相关性从确定性字符串匹配
变为非确定性模型输出，必须解决三个硬问题：

1. **确定性/回放**：判断结果必须作为数据进 snapshot（类似
   `detailUnavailable` 的处理方式），`build_plan` 只消费标注字段；
   模型调用发生在 collect 阶段且结果随快照落盘；
2. **成本与延迟**：按 `(issue 内容 hash, goals version)` 缓存判断结果，
   issue body 未变、goals 未发新版即复用；每个 issue 一次调用，让模型
   从 goals 列表中选命中的 goal id（结构化输出），而非 issue×goal
   两两配对；
3. **质量风险**：结构化输出 + 只允许从给定 goal id 中选择，可压住幻觉；
   输出附简短理由写入 `via` 字段供 UI 审计。

### 5.2 建议形态：label 规则 + agent 语义，两层

- **Layer 1（保留，零成本）**：label 精确匹配照旧——label 是 operator
  显式打的标签，可信度最高；
- **Layer 2（新增，agent，替代关键词规则）**：**去掉关键词子串匹配**，
  由 agent 做语义判断——对每个 issue 一次调用，问"这个 issue 实质推进
  goals 列表中哪个 goal"，返回 goal id + 理由。

即相关性 = `label 精确命中` ∪ `agent 语义命中`。**无过渡期**：
`match.keywords` 子串路径在本方案交付时整体移除，不再保留规则匹配
作为回退（见 §5.4 的失败语义）。

### 5.3 简化前提：单 goal 常态

按当前实际使用，一个 project 通常只有一个 active goal（外加若干
deferred）。在此前提下：

- prompt 只带当前版本全部 goals（通常 1 active + 几个 deferred）；
- 输出收敛为"该 issue 归属哪个 primary goal"（单选），多命中取最相关；
- deferred goal 命中同样返回，`rank_admitted` 照旧做分层；
- goals 数量设上限（如 >10 个 active 时退回纯关键词匹配或要求 operator
  收敛配置），避免 prompt 膨胀。

### 5.4 失败与预算护栏

- 模型调用失败/超时/输出非法 → 该 issue 按"未判"处理（等价
  UNMATCHED），不得让一轮 tick 因模型故障停摆；关键词规则已移除，
  不存在回退匹配可用——**未判就是未命中**，这是有意的 fail-safe
  方向（宁可 goals 排不上，不可被错误命中劫持）；
- 每轮 tick 设最大判定 issue 数上限；超出部分按未判处理并在 plan 中计数；
- 判断结果与 `goals.version` 绑定，版本升级后旧判定自然失效重判。

### 5.5 待确认

- keyword 匹配归属：**已定——规则关键词匹配整体移除**，相关性 =
  label 精确匹配 + agent 语义判断，无过渡期（§5.2）；
- 调用时机：collect 阶段同步判（快照自包含，tick 可能慢数秒）vs 异步
  预计算（tick 读缓存，miss 按未判处理）；
- 模型档位：fast 具体 profile，取能胜任的最低档；
- `match.keywords` 字段处置：normalize 时标记 deprecated（保留字段
  兼容旧 goals.json），判定路径不再读取；label 字段不受影响。

## 6. 交互清单（实现时逐项核对）

| 交互点 | 处置 |
| --- | --- |
| `explicitCandidate`（AE-15） | 选的是 agent/pool 轴，与 issue 排序正交，无需特判；经 taskTier 闭环由 4.1 覆盖 |
| `request['goal']` 落账 | 补 `authoritative`/`rankClass` 字段；注意 `version_at` 回退可能把"配置损坏回退基线"的 launch 误归因到权威版本，需标记 |
| `version_stats` | versions[] 摘要带 `authoritative`，区分观察期与生效期样本 |
| `recommended['reason']` | 硬编码 `highest_priority_fifo_with_admitted_agent` 需按 rankingSource 区分（goals/baseline），避免审计日志与实际逻辑矛盾 |
| `read_comparison` 回放 | 确认 baselineRank 仍以纯规则基线为基准，UI 能区分"只读观察 vs 权威生效" |
| Center UI 文案 | GoalsView/GoalsRailCards 的"只读对照"表述、GoalsRankingTable 的 promoted 文案需按 authoritative 状态更新 |
| `detailUnavailable` issue | `auto_evolve_plan.py` 粗筛阶段直接归入 `waiting`，不进 eligible、不参与 goals 排序 |
| 多 project | goals 按 `stored_repo` 绑定，scheduler 已按 `authorization.repo` 解析，无需额外设计 |

## 7. 实施步骤（建议拆分）

顺序考虑：AE-G5 改变匹配来源，`rank_admitted`/权威选取依赖其输出，
故排在 AE-G1 之后、AE-G2 之前；AE-G3 的 collect/snapshot 改动与
AE-G5 同区域，连续实施可减少冲突。

1. **AE-G1 抽取**：`rank_admitted` 纯函数 + `compare_items` 重构复用；
   `items` 保持基线序；补单测锁定现有对照输出不变。
2. **AE-G5 相关性 agent 判断**：§5 方案落地——collect 阶段语义判定、
   结果标注进 snapshot、`(issue 内容 hash, goals version)` 缓存、
   失败按未判处理、每轮判定上限；`match.keywords` 判定路径整体移除
   （字段 normalize 标记 deprecated）；`match_goal`/`match_goals`
   改为消费 snapshot 标注 + label 精确匹配；单测覆盖标注消费、缓存
   命中、失败回退、keywords 不再生效。
3. **AE-G2 开关与权威选取**：`normalize_*` 加 `authoritative`；`save()` 接受
   并透出该字段，`public_goals()`/`compare_items()` 返回结构带
   `authoritative`，`auto_evolve_center.py` goals-save 动作透传，Orca 侧
   `auto-evolve-center-types.ts` 共享类型与 GoalsView 保存 UI 开关补齐；
   `build_plan` 在 authoritative 时用 `ranked[0]` 选 recommended；
   `not_selected` reason 与 `recommended['reason']`/`recommended['goal']`
   适配；单测覆盖分层顺序、deferred 沉底、未命中居于 active 与 deferred
   之间、缺配置回退。
4. **AE-G3 链路贯通**：`collect_snapshot(..., goals=None, goals_error=None)`
   接收同一份 goals 文档并透传给 `_with_dispatch_tier`；tick/scheduler 侧
   `load_for_plan` 改为单次读取，`(goals_doc, goals_error)` 同时供
   preview、落盘快照与 scheduler 实际 launch 使用，tier 选型与推荐
   issue 严格绑定同一版本；`request['goal']` 补 `authoritative`/
   `rankClass`，`goals_error is not None` 时显式写
   `{'version': None, 'fallback': goals_error, 'authoritative': False}`
   阻断 `version_at` 回退误归因；`version_stats` versions[] 摘要带
   `authoritative`。
5. **AE-G4 UI 与文案**：Goals 视图区分观察/生效态，promoted 文案泛化；
   agent 判定的 `via` 理由在 matchedGoals 中透出供审计。

## 8. 测试计划

- `tests/core/test_auto_evolve_goals.py`：`rank_admitted` 排序契约、
  authoritative 开关、active+deferred 同命中、配置损坏回退；
- `tests/core/test_auto_evolve_plan.py`：authoritative 下 recommended 选取、
  `not_selected` reason、`launchable` 不受影响；
- `tests/core/test_auto_evolve_tick.py` / scheduler 相关：goals 透传与
  单次读取；
- Orca 侧定向 vitest（`GoalsView.test.tsx`、GoalsRankingTable 相关用例，
  `--maxWorkers=2`），覆盖 AE-G4 的观察/生效态区分；
- 验证命令：`tests/run_blast.sh --range <rev>` 圈定受影响模块，
  不跑全量。

## 9. 待拍板决策

交叉评审对四项的建议与本文默认一致，理由记录如下：

1. `authoritative` 开关：**加**（per-version，默认 false）——保证
   `version_stats` 观察期/生效期样本不混杂，支持零风险灰度与秒级回退；
2. 权威模式下配置损坏：**维持 fail-open 回退基线 + `plan.goals.error`
   显著透出**——与 `load_for_plan` 既有设计一致；只要 `request['goal']`
   显式标记 fallback 避免污染统计，驾驶舱把 `status === 'invalid'`
   高亮即可。若未来确需"deferred 必须硬拦截"，再与第 4 项一起升级；
3. body 关键词匹配：**已被 §5 取代——关键词规则整体移除**，相关性 =
   label + agent 语义判断，无过渡期；`matchScope: 'title'` 方案作废；
4. deferred 升级为硬排除：**本期不做**——"沉底但空闲时仍可做"与
   "绝不可做"是两种不同语义；后者属于准入层变更，应待 `version_stats`
   数据验证后再决定是否单独引入 exclude 语义。

以下四项来自 §5 agent 语义匹配，已并入本期实施范围：

5. keyword 匹配归属：**已定——规则关键词匹配整体移除**，相关性 =
   label 精确匹配 + agent 语义判断，无过渡期（§5.2）；
6. 调用时机：collect 阶段同步判 vs 异步预计算 + 缓存——**建议 collect
   同步判**（快照自包含、实现简单），待确认；
7. 模型档位：fast 具体 profile，取能胜任的最低档——倾向 codex fast
   档或更低，待确认；
8. AE-G5 立项：**已定——本期实施**，顺序见 §7。
