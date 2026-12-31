# Auto Evolve · 后台 Goals 监控与自动演进提案设计

> **目标**：当多个项目持续运行 Auto Evolve 时，由后台轻量只读进程自动监控每个项目的当前 `goals.vN` 消化进度，结合**项目大方向（Direction / North Star）、当前 Goals 战绩、现有 Open 候选 Issues、高置信未来 Issues 线索**自动起草下一版 `goals.v(N+1)` 提案，推送到决策中心由用户一键确认（或微调后保存）生效。

---

## 1. 设计原则与边界

1. **人工确认门禁（人定方向、Agent 跑腿）**：后台 Agent 只负责监控、取证与起草提案，永不绕过人工直接改写 `goals.json`；采纳后继续沿用 append-only 版本账本（`goals.vN → goals.v(N+1)`），随时可回滚。
2. **两段式零浪费**：先由纯 Python 确定性逻辑读冻结快照判定是否需要演进（0 Token），仅在满足触发条件时唤醒只读 Agent 子进程；不引入新的 LLM SDK。
3. **不侵入主调度热路径**：独立为轻量周期任务/CLI（`auto_evolve_goals_planner.py`），绝不塞进 `auto_evolve_tick.py` 主循环同步运行，避免拖慢 `maxSnapshotAgeMs`（默认 5 分钟）新鲜度窗口。
4. **严格对齐 AE-G1~G4 既有契约**：不放宽或收紧 `excluded`/`waiting` 准入逻辑，遵循已落地的 `match.keywords` 废弃、`active_goals <= 10` 护栏与版本化 Judge 缓存机制。

---

## 2. UI 设计稿

### 2.1 决策中心「决策」流 · Goals 自动演进提案卡（`design-19`）

- 效果图：`./ui/design-19-goals-evolution-proposal-decision.png`
- HTML 原型：`./ui/src/19-goals-evolution-proposal-decision.html`

![Auto Evolve Center 决策流 · Goals 自动演进提案卡](./ui/design-19-goals-evolution-proposal-decision.png)

### 2.2 Goals 页 · 项目大方向与提案双入口（`design-20`）

- 效果图：`./ui/design-20-goals-view-direction-and-proposal.png`
- HTML 原型：`./ui/src/20-goals-view-direction-and-proposal.html`

![Auto Evolve Center Goals 页 · 项目大方向与提案双入口](./ui/design-20-goals-view-direction-and-proposal.png)

---

## 3. 架构与数据流设计

### 3.1 独立锚点：项目大方向（Direction / North Star）
- **独立存储**：存放在 `<state_dir>/goals-direction.json`（或 `goals.json` 顶层非版本化元数据），**严禁放进 `goals.vN` 版本流**。
  - 原因：`goal-judgements.json` 与 `goal-rankings.json` 均以 `goalsVersion` 作为缓存失效键；修改一句路线图描述不应触发 `version + 1` 清空全库语义判定缓存，也不应切碎 `version_stats` 样本。
- **结构**：
  - `docPaths`: 仓库相对路径列表（支持 `README.md#roadmap` 锚点片段语法）；读取时**先剥离 `#anchor` 再校验非 symlink、严格限制在 repo root 内并截断最大字节数**；若带 `#anchor` 则优先提取对应 Markdown 标题小节，未命中时降级截取文件头部并在状态中轻提示，不按路径报错失败。
  - `summary`: 用户在 Goals 页维护的覆盖/补充方向说明（受信配置，优先级高于自动提取的文档摘要）。
  - `updatedAt`: 修改方向时不升 `goals.version`，仅标记「方向已更新，允许立即触发一次 Goals Planner 评估」。

### 3.2 第一段：确定性监控触发器（纯 Python，0 Token）
独立脚本 `swarm/auto_evolve_goals_planner.py` 读取最新冻结 `snapshot-*.json`、`goals.json`、`scheduler.sqlite3`、`goals-direction.json` 与 `goals-proposals.json`，按项目判定：

- **触发条件 1（核心目标见底）**：
  - 前置防冷启动：`statsForCurrentVersion(stats, current.version).completed > 0`；
  - 且以下三项之和等于 `0`（避免把正在开发、等合入或被前置依赖阻塞的核心任务误判为“见底”）：
    1. `eligible` 中命中活跃 `P0/P1` Goal 的候选数；
    2. 在途未结任务（活跃 scheduler attempt、`ReadyForReview`、`deliveryQueue` 未终态）中 `request.goal.priority in ('P0', 'P1')` 的任务数；
    3. `waiting (dependency_open)` 中，其阻塞前置 Issue 属活跃 `P0/P1` Goal（查账本/缓存，零模型调用）或自身精确 label 命中 `P0/P1` 的候选数。
- **触发条件 2（新主题未覆盖）**：
  - 仅统计**已完成相关性判定且明确返回 `goalId === null`** 的 `eligible` Issues（严格排除因 `maxIssues = 20` 预算或 180s 超时而跳过的 `skippedItems / UNKNOWN`）。
  - 数量达到阈值（默认 `>= 3`）且当前 `unmatchedIssueNumbers` 集合指纹较上次拒绝/暂缓记录有新增 Issue 时触发。
- **手动触发**：用户在 Goals 页点击「立即重新评估 Goals」或更新 `direction` 后可主动触发。
- **防抖与唯一性**：
  - 同仓库同时最多保留 1 条 `status = 'pending'` 的提案。
  - 暂缓/拒绝后按 `(repo, goals.version, unmatchedFingerprint)` 抑制，直到版本变更、方向变更或未匹配集合出现新 Issue。

### 3.3 第二段：后台 Goals Planner Agent（只读分析 + 硬校验）
满足触发条件时，确定性代码组装精简上下文后调用只读 Agent 子进程，输出严格 Schema 校验的 `GoalsProposal`：

- **4 类输入源（严格隔离受信与不可信数据）**：
  1. **受信配置**：用户在 UI 填写的 `direction.summary` + 当前 `goals.vN` 全量配置与版本战绩；
  2. **仓库大方向文档（不可信数据区）**：受控路径白名单内读取的路线图/设计索引截断摘要；
  3. **当前 Open 候选 Issues（不可信数据区）**：`eligible` + `waiting` + 关键 `excluded` 与 Epic 描述；
  4. **高置信未来 Issues 线索（不可信数据区）**：仅只读查询现有两个 SQLite——
     - `issue-registry`（`auto_evolve_issue_registry.py`）：`INTENT_OPEN` 或近期已发布的自动单；
     - `problem_pool`（`auto_evolve_problem_pool.py`）：**仅取 `status = 'valid'` 且已满足 `>= 2` 独立任务起草门槛的聚类摘要**，严禁喂入零散 `observation-only` 线索，防止宏观目标退化成琐碎修补列表。
- **硬性 Schema 与确定性校验（不通过直接丢弃并记日志）**：
  1. **数量护栏**：`activeGoals.length <= 5`（推荐 1~3 条活跃核心目标 + 若干 `deferred`），远低于 `plan.py` 硬编码的 `active_goals > 10`（`too_many_active_goals`）回退红线。
  2. **废弃 `keywords` 与标签白名单**：严禁生成非空 `match.keywords`（`auto_evolve_goals.py` 已废弃且不读取）；`match.labels` 必须全部属于该仓库当前真实存在的 label 白名单，禁止臆造新 label。
  3. **`goal.id` 稳定不可篡改**：
     - `changes.keep / update / defer` 引用的 `id` 必须原样保留在 `draftGoals` 中，禁止 LLM 顺手重命名导致 Diff 变全删全加与历史统计断链；
     - `changes.add` 的新 `id` 禁止复用历史已归档的旧 `id`；
     - `changes.archive` 明确定义为「从下一版列表中移除（历史仍保留在旧 version 账本）」或「转为 `deferred: true`」，不引入第三种存储状态。
  4. **证据白名单**：每条新增或提权 Goal 引用的 `evidenceIssues` / `evidencePoolIds` 必须真实存在于本次输入快照中，防范 Prompt Injection 伪造证据。
  5. **预期重排预览（`expectedImpact`）**：
     - 因为旧 `snapshot` 里的 `goalJudgement` 绑定的是旧 `goalsVersion` 和旧 `goalId`，直接拿 `draftGoals` 干跑 `compare_items()` 会判 stale 导致新目标命中全为 0。
     - Planner 在提案中一并输出 `proposedMatches: [{ issue, goalId, reason }]`（白名单校验 `issue ∈ eligible` 且 `goalId ∈ draftGoals`），由确定性代码构造内存虚拟标注喂给 `compare_items()` 生成 Top 3 `expectedImpact`，并在 UI 显式标注「由提案虚拟标注预览 · 生效后由下轮 collect judge 正式复核」。

### 3.4 存储独立、UI 双入口合流
- **为何不复用旧 `AutoEvolveItem` 的 `decision` 协议**：
  - 现网 `auto_evolve_center.py` 与 `auto-evolve-center-model.ts` 中的 `Decisions` 强绑定 `(taskKey, attemptId)`，且提交门禁要求 `baselineOk && authorizationOk && budgetOk`（worktree SHA 未变、slot 仍 held、授权未过期、无 stops），动作语义是恢复进程 + `Once/Project/All/Deny` 策略。
  - 而 `GoalsProposal` 是 **Repo 级配置提案**：无 `attemptId`、无 `Once/All/Deny` 作用域，且**即使项目当前暂停或授权过期，用户也必须能审批新 Goals**。
- **后端存储与快照契约**：
  - 独立落盘 `<state_dir>/goals-proposals.json`（每仓库保留最新 pending 提案与历史审批/抑制指纹）。
  - `AutoEvolveCenterSnapshot` 新增顶层只读字段 `goalProposals?: AutoEvolveGoalsProposal[]`。
  - 新增专用后端 action：
    - `goals-proposal-decide`：`{ repo, proposalId, baseVersion, mode: 'authoritative' | 'observe' | 'dismiss', editedGoals?: AutoEvolveGoal[] }`；校验 `baseVersion === current.version` 乐观锁，采纳时复用既有 `save_goals` append 写入 `goals.v(N+1)` 并记录 `updatedBy`。
    - `goals-rollback`（或复用 `save_goals`）：由于 `auto_evolve_goals.py` 为严格 append-only 账本，回滚至 `goals.v3` 需复制 `v3` 配置追加写入新版本（如 `goals.v5`，`updatedBy: 'operator:rollback:v3'`），同时把该新版本自动记入 Planner 的冷却/抑制指纹，防止回滚后下一轮巡检立刻重新弹出同一份提案。
    - `goals-direction-save`：`{ repo, docPaths, summary }`，写入 `goals-direction.json`（不升 `goals.version`）。
- **前端体验（单状态源、双入口合流）**：
  1. **决策中心 `Decisions` 页顶部（`design-19`）**：归入 `product` 筛选，渲染专属 `GoalsProposalCard`，展示 `goals.vN → goals.v(N+1)` Diff、归档/保留/新增理由、未来线索 chip、预期重排 Top 3 与 4 个动作（采纳生效 / 观察模式试跑 / 载入 Goals 编辑器微调 / 暂缓本版本）。
  2. **`Goals` 页顶部（`design-20`）**：
     - 展示同一条待决提案 Banner（点「载入编辑器微调」直接把 `draftGoals` 灌入 `GoalsEditor`）；
     - 展示独立的「项目大方向（Direction / North Star）」卡片；
     - **采纳后过渡态与运行时互斥**：`design-20` 为在一张静态稿里完整展示组件而同屏画了「新提案待确认 Banner」与「已采纳 `Pending next collect judge` 过渡条」；**真实状态机中二者前后互斥**——待确认时生效版本为 `vN`（显示蓝色待决 Banner，无下方琥珀色过渡条）；采纳升至 `v(N+1)` 后蓝色 Banner 与导航栏待办角标立即消退，当 `current.version !== comparison.snapshotGoalsVersion` 时下方出现琥珀色 `Pending next collect judge` 过渡条并暂显刚采纳提案的 `expectedImpact` 预览，消除下一轮快照到来前「0 命中 / 回退基线」的错觉。

---

## 4. 建议分期实施

- **Phase 1（后端监控、Planner 与存储契约）**：
  - `swarm/auto_evolve_goals_planner.py`（两段式触发、4 类只读输入、Agent 调用、Schema/白名单/ID 稳定性校验、`expectedImpact` 虚拟标注生成）
  - `goals-direction.json` 与 `goals-proposals.json` 持久化、`auto_evolve_center.py` 快照投影与 `goals-proposal-decide` / `goals-direction-save` action
- **Phase 2（前端双入口 UI 与实测验收）**：
  - `orca/src/shared/auto-evolve-center-types.ts` 扩展类型
  - `GoalsProposalCard.tsx` 接入 `DecisionStream.tsx` 与 `CenterOverview.tsx`（Attention 提醒计数合流）
  - `GoalsView.tsx` 接入 Direction 卡片、待决提案 Banner、`GoalsEditor` 预填与 `Pending next collect judge` 过渡态
  - 真实 Electron 截图验收，严格核对与 `design-19`、`design-20` 一致。
- **Phase 3（后台周期调度、手动触发链路与 `--live` 闭环，issue #784）**：
  - `swarm/auto_evolve_goals_runner.py`：独立 runner/CLI，绝不进 `auto_evolve_tick.py` 热路径。
    每项目一把 `goals-planner.lock` 非阻塞 flock（与手动触发共用，防重入）；
    `goals-evaluate.json` 运行态（`running`/`lastRunAt`/`lastResult`/`lastError`，
    投影进快照 `goalProposals[].evaluate`，不含宿主机路径）；每轮独立日志
    `goals-planner-logs/<utc>-<trigger>-<id>.log`，单项目异常互不影响。
  - `auto_evolve_center.py` 新增非阻塞 action `goals-proposal-evaluate {repo}`：
    spawn `auto_evolve_goals_runner.py evaluate --manual --live` 后立即返回，
    项目暂停/授权过期仍可触发；运行中重复触发返回 `goals_evaluate_running`。
    Goals 页「Re-evaluate goals」按钮与方向保存后的自动触发共用该链路。
  - **启用/巡检/关闭（运维最小集）**：
    - 启用：宿主机定时任务（launchd/cron/systemd timer 任一）周期执行
      `python3 auto_evolve_goals_runner.py watch --config <cfg.json>`；
      配置文件形如
      `{"intervalSeconds": 900, "timeoutSeconds": 120, "live": true,
        "agent": "codex", "projects": [{"stateDir": "<abs>", "repo": "id:…",
        "repoRoot": "<abs>"}]}`；`repoRoot` 仅在需要读取 direction `docPaths`
      时填写。也可用 `--state-dir`（可重复）+ `--interval-seconds` 直接传参，
      `--once` 跑单轮，缺省 `live=false` 只做 0 Token 判定与 dry-run。
    - 巡检间隔即 `intervalSeconds`（默认 900s）；单项目 Agent 超时由
      `timeoutSeconds`/`--timeout-seconds` 约束（planner 默认 120s）。
    - 关闭：移除定时任务即停；手动单测可用
      `python3 auto_evolve_goals_runner.py evaluate --state-dir <abs> --repo <id> [--manual] [--live]`，
      `state --state-dir <abs>` 只读查看运行态。
    - 注意：watch 与手动触发共用同一把锁；锁文件残留不影响下次运行
      （flock 随进程退出释放，`running` 状态由锁探测自动和解为 interrupted）。
