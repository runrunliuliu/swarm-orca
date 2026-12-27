# Peer Swarm 长程大工程协同方案与开发计划

> **状态**：设计方案与开发计划（2026-12-27）。
> 本文遵循公共仓库边界：不含私有主机名、账号、凭证、真实 Run/Task ID 或实机验收结论；所有路径均为本仓库源码/控制平面相对路径。本文档不构成部署、服务重启、Agent 启动或迁移既有 Run 的授权。

---

## 1. 背景与外部调研总结（Agensh 1.0 → 1.5）

### 1.1 Agensh 项目概览

**microsoft/Agensh**（Microsoft Research & Code|AI，MIT 开源，v1.5 发布于 2026-12-15）是一个**去中心化、自组织的多智能体 Harness**，最高在单一代码仓库上扩展至 **1,024 个并发 Agent**。

- **无中心编排器**：不设中心 Coordinator LLM 分配任务；所有 Worker 运行同一套异步协作循环：**Gather context → Claim sub-task → Take action → Verify → Merge**。
- **三大组织基础设施**：
  1. **Gitea**：共享代码工作区（分支、PR、Issues）；
  2. **Mattermost**：团队异步消息通道；
  3. **Shared Context Board（`core/board-service/`）**：受 DeLM 启发的 FastAPI + MySQL 共享上下文板，通过 stdio MCP（`board.cjs`）向 Worker 暴露 `read` / `write` / `grep` / `unfold` / `retire`。
- **底层后端解耦与运行栈**：通过统一 **ACP（Agent Client Protocol）** 适配层支持 **Copilot CLI、Codex、Claude Code、Pi**；依赖 Docker Compose、每 Worker 独立的事件路由器 `mini-router`（Gitea SSE + Mattermost WebSocket → ACP）、身份轮换服务 `secret-service` 以及带用量计量和白名单出网隔离的 `model_proxy`。

### 1.2 Agensh v1.0 → v1.5 的三大核心演进

1. **自组织生命周期（Self-Organized Lifecycle）**
   - **v1.0 痛点**：每个 Agent 从启动持久化运行到截止时间，长程任务中容易“锚定”在初始认领模块上做边际微调，忽略全局更关键的未完成部分。
   - **v1.5 方案**：Agent 自主判断子任务完成或移交后，提交代码、将持久结论写入 Board 并调用 `retire` 退休；Harness 立即拉起一个**全新上下文**的新一代 Agent 接替（保持并发槽位恒定）。工作记忆由此从“个体长上下文”外化为“仓库状态 + 组织 Board”。
2. **跨边界协作建议（Peer Co-Organization via `SUGGESTION`）**
   - **v1.0 痛点**：协作仅停留在“通过 `CLAIM` 避免重复劳动”；Agent 发现他人负责区域的问题时既不越权修改也不通知。
   - **v1.5 方案**：引入带 `change= | evidence=` 的 `SUGGESTION` 帖子指向模块 Owner；所有权不变，但 Owner 必须采纳或回复拒绝理由，使知识得以跨认领边界流动。
3. **事件驱动的组织级 Skills 插件体系（`skills/`）**
   - 通过 Python `SkillConfig`（`@config.on` / `@config.every` / `@config.at`）挂载 **Agent 侧事件**（session / turn / tool call 起止）与 **Server 侧事件**（Git `main` 合并、消息送达、Board 新条目）。
   - 内置可复用组织技能库：`idle_watchdog`、`silence_watchdog`、`publish_nudge`、`deadline`、`tester`（独立容器持续扩充测试集并在 `main` 回归）、`ci_gate`、`peer_review`、`backlog_sync`、`issue_guard`、`token_budget`、`adaptive_n_agent`（新 Worker 的 `CLAIM` 与他人高度重复时直接停机缩容）。

### 1.3 关键实验结论

- **大规模扩展性（v1.0，ProgramBench 5 个最难任务，6h 断网）**：
  - GPT-5.6-sol：1 → 128 Agents，平均通过率 **19.31% → 28.78%**（+49% 相对提升）；`Pandoc` 上 1 → 128 → 1,024 Agents 达到 **33.89% → 50.94% → 55.06%**。
  - GPT-6.1-sol：`Pandoc` 上 1 → 32 Agents 达到 **56.19% → 79.59%**（+41.64%）。
- **成本-性能与时间-性能 Pareto 前沿（v1.5，同等 96 agent-hours：1 Agent×96h vs 16 Agents×6h）**：
  - ProgramBench 5 个最难任务（`FFmpeg`、`gromacs`、`pandoc`、`PHP-src`、`ctags`）：Claude Opus 5.5 与 GPT-6.1-sol 的 16-agent 团队不仅大幅缩短墙钟时间，且在同等 Token 成本下全面推进了 Pareto 前沿；1.5 对比 1.0，Claude Opus 5.5 达到 **75.7%（$2,140/任务）** vs 1.0 的 **75.0%（$2,542/任务）**，GPT-6.1-sol 达到 **53.1%** vs **43.9%**。
  - DeepSWE 20 个最难任务（1.5h，Claude Opus 5.5，3 seeds）：8 Agents 下 1.5 达到 **43.3%** vs 1.0 的 **33.3%**，团队越大优势越显著。

### 1.4 工程利弊评判：该借鉴什么、不该照搬什么

- **高价值、值得吸收的机制**：
  1. 主动退休 + 干净上下文换代（对抗长程漂移与锚定）；
  2. 确定性低噪 Board 规则（硬字数限制、强制 `evidence=` 校验、锚点折叠、`CLAIM` 过期、`SUGGESTION` 跨边界协作）；
  3. 确定性合入闸门与独立测试员角色（无中心 LLM 也能保持 `main` 健康）；
  4. 事件驱动的轻量化治理钩子（重复认领缩容、预算闸门、静默回收）。
- **不适合照搬进 `swarm-orca` 的部分**：
  1. **Docker Compose + Gitea + Mattermost + MySQL 全家桶**：与 Orca 原生 worktree、SQLite 事务、本地 Forgejo 及部署 pin 模型严重重叠，运维成本高；
  2. **主动推送注入终端（`mini-router` → ACP）**：直接向运行中 Agent 注入外部事件会破坏 `swarm-orca` Native Board 的 pull-only 原则、审计语义与上下文隔离；
  3. **逐 tool-call 拦截**：依赖 ACP 重度耦合，而 `swarm-orca` 通过原生控制面边界（Dispatch 完成、Board 写入、Git 合入、定时 tick）即可获得绝大部分治理收益。

---

## 2. 现状对表：`swarm-orca` 已有底座与长程改造缺口

### 2.1 `swarm-orca` 已经具备的资产

| 能力域 | 现有实现位置 | 现有优势 |
|---|---|---|
| Native Board 后端与 CLI | `orca/src/main/runtime/orchestration/db/board/`、`.../rpc/methods/orchestration/board/`、`orca/src/cli/handlers/orchestration/board-handlers.ts` | SQLite 事务、严格配额、审计访问表、轻量 replay receipt、member/observer/owner 权限隔离 |
| Board 授权配置绑定 | `orca/src/main/runtime/orchestration/board-config.ts` | `boardConfig` + `boardConfigHashOf` 绑定到 `start_grant`，防止重试或中途篡改配置 |
| 确定性 Peer 调度与控制 | `swarm/peer_runner.py`、`swarm/peer_controller.py`、`swarm/peer_swarm/{plan,scheduler,controller,journal,provision,usage,archive}.py` | 非 LLM 控制器、`flock` + append-only `journal.v1.jsonl`、崩溃恢复、槽位预留、usage-before-release |
| 沙箱执行与评测 | `swarm/peer_swarm/runner.py`、`swarm/peer_swarm/evaluator.py` | 环境变量白名单、凭据名拒绝、`setrlimit` 与超时控制 |
| 共享代码托管 | 本地 Forgejo（`fj` CLI）与隔离 Orca worktree | 轻量本地 Git 托管、分支与 PR 能力齐备 |

相关基线设计文档见 [peer-swarm-board.md](../peer-swarm-board.md)、[peer-swarm-m0-decisions.md](../peer-swarm-m0-decisions.md)、[runner.md](../../peer-swarm/runner.md) 与 [worker-board-block.md](../../peer-swarm/worker-board-block.md)。

### 2.2 面向“长程大工程”的 4 个结构性缺口

| 缺口 | 当前代码事实 | 长程大工程中的后果 |
|---|---|---|
| **1. 无代际轮换** | `board-config.ts` 固定 `membershipPolicy: 'fixed_roster_v1'`；`controller.py` 等全部 member 上报 `worker_done` 后才结束 Run，不补位 | 单个 Worker 上下文无限拉长、锚定在首个子任务，且提前做完的槽位空置到全局 deadline |
| **2. 无共享集成主干** | `provision.py` 将所有 worktree 固定在同一个静态 `baseline` SHA，彼此互不合入 | 只能做“独立竞速选优”，无法做多 Agent 持续叠加产出的长程工程共建 |
| **3. Board 缺少低噪语义协议** | `orchestration.board.*` 接受自由文本 `title/body/tags`，`board-usage-v1` 未约定结构化类型、TTL 或 `SUGGESTION` | 多小时多代运行后 Board 充满过时认领与无证据流水账，后续代次难以快速定位未完成工作 |
| **4. 缺少动态治理钩子** | 无重复认领检测、无独立测试员角色、无基于代际累加用量的硬预算停止与静默槽位回收 | 长程末期容易出现多 Worker 撞车、主干回归无人兜底、Token 超支或个别槽位静默挂死 |

### 2.3 设计原则与非目标

**必须坚守的不变量**：
1. **向后兼容既有契约**：`schemaVersion: 1`、`fixed_roster_v1`、`board-usage-v1` 与 E1 预注册实验路径保持零回归。
2. **控制平面纯 Python 标准库**：`swarm/peer_swarm/` 新增模块全部只使用 Python 标准库，不引入第三方依赖。
3. **不打破 pull-only 与审计边界**：Board 事件绝不唤醒运行中的 Worker 或直接向 PTY 注入文本；新信息只在 Worker 主动拉取或下一代冷启动初始化时进入上下文。
4. **权限模型不降级**：Run 级 mutation 仍由持有 live proof 的 `peer_controller.py` 执行；`grant.maxWorkers` 仍是原生并发硬上限；所有新增策略显式写入冻结 `plan` 并参与哈希校验。

**明确非目标（本期不做）**：
- 不引入 Docker Compose / Gitea / Mattermost / MySQL 服务栈；
- 不引入中心 Coordinator LLM 做任务拆解或主观代码审查；
- 不在 `orca/` 中重写新的持久化数据库或绕过现有 `start-grant` 准入链；
- 不在本阶段做跨多台执行主机的联邦协同（先收敛单执行主机 + 可选本地 Forgejo）。

---

## 3. 目标架构：Peer Swarm 长程协同模式

### 3.1 运行时拓扑

```text
                       +-------------------------------------------+
                       |  Scheduler (peer_runner.py, 非 LLM)       |
                       |  - journal.v1.jsonl + scheduler.lock      |
                       |  - ReservationBook (全局槽位预留)          |
                       |  - Hooks Engine (hooks.py: 预算/缩容/静默) |
                       +---------------------+---------------------+
                                             |
              +------------------------------+------------------------------+
              |                                                             |
              v                                                             v
+----------------------------------------+        +----------------------------------------+
| Controller Terminal (每 Run 1 个)       |        | Deterministic Integrator (非 LLM)      |
| peer_controller.py (持有 owner proof)  |        | integrator.py                          |
| - run-create --grant (rolling_gen_v1)  |        | - 监听待合入分支/PATCH_SUMMARY          |
| - 单槽位代际闭环:                       |        | - 隔离 worktree rebase origin/main     |
|   done/retire -> usage -> release      |        | - 沙箱跑验证命令 (复用 runner.py)        |
|   -> respawn gen+1 (拉最新 main +      |        | - 通过: ff-push main + 记录 merge_ok   |
|      Board 冷启动快照)                  |        | - 失败: 拒合并 + 记录 merge_fail        |
+-------------------+--------------------+        +--------------------+-------------------+
                    |                                                  |
     +--------------+--------------+                                   |
     |              |              |                                   |
     v              v              v                                   v
[Builder S1]   [Builder S2]   [Tester S3]               +------------------------------+
gen=k worktree gen=m worktree role=tester               | Shared Integration Remote    |
     |              |              |                    | (本地 Forgejo 或 bare repo)  |
     +--------------+--------------+                    | main 分支持续前进             |
                    |                                   +------------------------------+
                    | pull-only: board-post / board-list / board-read
                    v
     +-------------------------------------------------------+
     | Orca Native Board (orchestration.board.*, SQLite)     |
     | + board_protocol.py (受控 tag / evidence 校验 /       |
     |   CLAIM TTL / 锚点去重 / 冷启动快照编译)               |
     +-------------------------------------------------------+
```

### 3.2 职责边界表

| 组件 | 是否调用 LLM | 持有权限 | 允许动作 | 禁止动作 |
|---|---|---|---|---|
| `peer_runner.py` (Scheduler) | 否 | 控制面观察者 | 槽位预留、拉起 Controller/Integrator、执行治理 Hooks、汇总多代归档 | 直接创建 Run、启停 Worker、替 Worker 发研究内容 |
| `peer_controller.py` | 否 | 该 Run 唯一 pinned owner proof | `run-create`、`worker-start`、`check`/`ack`、`worker-stop`、`worker-usage-preserve`、`worker-release`、单槽位换代、Run 退休 | 任务拆解、代码修改、绕过 `maxWorkers` |
| `integrator.py` | 否 | 共享远端 `main` 写权限 | 按队列 rebase、沙箱测试、fast-forward 合入 `main`、输出合入结果记录 | 修改业务代码、忽略测试失败强推 |
| Builder Worker | 是 | 自身 worktree + 活跃 Dispatch 成员 | 拉取 `main`、查 Board、发 `claim`/`fact`/`suggestion`/`patch_summary`/`retire`、推送特性分支 | 直接强推 `main`、调用 observer 接口、操作其他槽位 |
| Tester Worker | 是 | 只读 `main` + 测试分支 + 活跃成员 | 拉取 `main`、编写/运行对抗与回归测试、发 `fail`/`fact`/`suggestion` | 修改业务实现代码、直接合入 `main` |

---

## 4. 四大核心模块详细设计

### 4.1 M1：代际轮换与自组织生命周期

#### 4.1.1 `orca/` 侧 `boardConfig` 扩展
位置：`orca/src/main/runtime/orchestration/board-config.ts`、`orca/src/shared/orchestration-board-quotas.ts`

- 保留 `schemaVersion: 1`（`membershipPolicy: 'fixed_roster_v1'` + 原 14 项字面量配额）完全不变。
- 新增 `boardConfigV2Schema`（`z.discriminatedUnion('schemaVersion', [boardConfigV1Schema, boardConfigV2Schema])`）：
  - `schemaVersion: z.literal(2)`
  - `boardEnabled: z.boolean()`
  - `membershipPolicy: z.enum(['fixed_roster_v1', 'rolling_generation_v1'])`
  - `quotas`: 支持显式命名的长程配额档位（仍采用严格字段集合与字面量校验，避免客户端随意填无界值），例如 `maxPosts: 16384`、`maxAccessRows: 400000`、`maxAccessBytes: 268435456`，并同步纳入 `boardConfigHashOf`。
- `run-create-board-config` 与 `board-admission.ts` 保持同一条校验与 hash 路径，旧客户端/旧 grant 行为零变化。

#### 4.1.2 `plan.py` 扩展（`lifecycle` 段）
位置：`swarm/peer_swarm/plan.py`

在 `peer-trial-v1` 的可选扩展（或 `schemaVersion: 2`）中增加 `lifecycle` 字段（缺省等价于 `mode: "fixed_roster"`）：

```jsonc
{
  "lifecycle": {
    "mode": "rolling_generation",
    "perGenerationDurationMs": 2700000,   // 单代建议上限（例如 45 min），到期触发平滑收尾换代
    "maxGenerationsPerSlot": 20,          // 单槽位最大代际数，防止异常无限重启风暴
    "retireGraceMs": 120000,              // 软截止通知后的收尾宽限期
    "respawnCooldownMs": 5000,            // 槽位释放到下一代启动的最小间隔
    "coldStartContextMaxBytes": 16384     // 注入新一代初始 prompt 的 Board 快照上限
  }
}
```

校验规则：
- `lifecycle.mode == "rolling_generation"` 时，必须满足 `board.enabled == true` 且 grant 的 `boardConfig.membershipPolicy == "rolling_generation_v1"`，否则启动前直接拒绝（`peer_plan_invalid` / `peer_grant_mismatch`）。
- 单槽位 `perGenerationDurationMs` 必须 `<=` 全局剩余时间；不允许绕过 `trialDeadlineAt`。

#### 4.1.3 `controller.py` 单槽位代际状态机
位置：`swarm/peer_swarm/controller.py`

每个槽位（`memberId` / `slotSeat`）独立维护当前代际 `gen`（从 `1` 开始），状态流转如下：

```text
starting(gen) -> running(gen)
  --[收到 worker_done 或 达到 perGenerationDurationMs 或 收到 hook 回收意图]-->
stopping(gen) -> usage_preserved(gen) -> released(gen)
  --[未到 trialDeadlineAt && 未触达 budget/stop.v1.json && gen < maxGenerationsPerSlot && 未被缩容暂停]-->
respawning(gen+1) -> starting(gen+1)
```

关键工程约束：
1. **严格先释放再启动**：必须先完成 `worker-stop`（带正退出证据）→ `worker-usage-preserve` → `worker-release`，确认 `releaseState == "released"` 后才允许拉起 `gen+1`，避免同时占用 2 个 `grant.maxWorkers` 槽位。
2. **`unknown` 不盲目补位**：若旧代 `worker-start` 或 `worker-stop` 落入 `unknown`，**禁止**为该槽位拉起下一代，保留槽位并记 gap（延续现有安全不变量）。
3. **worktree 策略**：新一代使用新的独立 worktree 目录（`<worktreeRoot>/<memberId>-g<gen>`）从最新集成 `main` 检出，旧代 worktree 在完成 diff/证据捕获后按策略保留只读或归档，避免脏工作区污染新一代。
4. **日志与崩溃恢复**：`controller.jsonl` 新增结构化事件 `generation_started`、`generation_retire_requested`、`generation_retired`、`generation_respawn_skipped`；`fold()` 按 `(memberId, generation)` 折叠历史代际与当前活跃代际，Controller 重启后能精确恢复到断点，不重复拉起同一代。

#### 4.1.4 多代投影与汇总
位置：`swarm/peer_swarm/overview.py`、`swarm/peer_swarm/summary.py`、`swarm/peer_swarm/capture.py`

- `members.v1.json` 在原有每成员摘要上增加 `currentGeneration`、`completedGenerations` 与 `generations[]` 明细（每代独立记录 `dispatchId`、`startedAt`、`endedAt`、`exitReason`、`usage`、`branch`、`headSha`、`mergeStatus`）。
- `trial-summary.json` 汇总全 Run 的总代数、总 Token 消耗（仅累加实测非 null 的代际，缺失仍显式标 gap，绝不伪造为 0）、合入次数与回退次数。

---

### 4.2 M2：共享集成主干与确定性合入闸门（`integrator.py`）

#### 4.2.1 `plan.py` 新增 `integration` 段
```jsonc
{
  "integration": {
    "enabled": true,
    "remoteUrl": "http://127.0.0.1:3000/<owner>/<repo>.git",  // 或本地 bare repo 路径
    "mainBranch": "main",
    "branchPrefix": "peer/",
    "verifyCommand": ["tests/run_blast.sh", "--range", "origin/main"],
    "verifyTimeoutMs": 300000,
    "verifyLimits": { "cpuSeconds": 240, "memoryBytes": 4294967296 },
    "mergeStrategy": "rebase_ff_only",
    "maxQueueDepth": 64
  }
}
```

- `integration.enabled == false`（或缺省）时，完全走原有独立竞速路径。
- `verifyCommand` 必须以显式 argv 数组声明（禁止 `shell=True`）。

#### 4.2.2 确定性合入流水线（`swarm/peer_swarm/integrator.py`）
由 `Scheduler` 在独立线程/子进程中驱动（持有 `<stateDir>/integrator.lock` 与 append-only `<stateDir>/integrator.jsonl`）：

1. **发现待合入候选**：
   - 从 `board-inspect` 读取新的 `patch_summary` 帖子，解析其 `branch=` 与 `head_sha=`（或在 Forgejo 模式下轮询指定前缀的开放 PR）；
   - 按 `(branch, head_sha)` 去重，已在 `integrator.jsonl` 中结算的 SHA 永不重复处理。
2. **隔离 Rebase 与沙箱验证**：
   - 在 `<stateDir>/integrator-worktree/` 执行 `git fetch origin` 与 `git checkout --detach origin/<mainBranch>`；
   - 拉取候选 `head_sha` 并尝试 `git rebase origin/<mainBranch>`；
   - 若 rebase 冲突：立即 `git rebase --abort`，记录 `merge_conflict`（附冲突文件清单）；
   - 若 rebase 成功：复用 <ref_file file="/Users/liu/apps/swarm-orca/swarm/peer_swarm/runner.py" /> 的 `sanitize_environment` + `run()` 在隔离环境中执行 `verifyCommand`。
3. **原子推送与状态回写**：
   - 验证退出码为 0：执行 `git push origin HEAD:refs/heads/<mainBranch>`（非 force push，利用 Git 服务端原子 CAS 防止并发覆盖）；
   - 推送成功：写 `integrator.jsonl` 的 `merge_ok`（含 `newMainSha`、`sourceBranch`、`sourceSha`、`verifyDurationMs`）；
   - 验证失败：写 `merge_fail`（含退出码、截断后的 stderr/stdout 摘要路径）；
   - 合入结果由 Scheduler/Controller 投影进冷启动快照（以及可选的受控系统汇总），供后续换代或主动拉取的 Worker 获知 `main` 已前进或某分支合入失败。

---

### 4.3 M3：结构化低噪 Board 协议与 Peer Co-Organization

位置：新增 `swarm/peer_swarm/board_protocol.py` + 更新 `orca/src/shared/board-usage-prompt.ts`（新增 `board-usage-v2-collab`，保留 `board-usage-v1`）。

#### 4.3.1 受控语义词表与确定性校验规则（零 SQLite schema 变更）
直接复用现有 `orchestration.board.boardPost` 的 `title`（≤200B）、`body`（≤32KiB）、`tags`（≤8 个）：

| 主 Tag（必选其一） | 用途 | 必填结构字段（位于 `body` 首段 `key=value`） | 确定性校验规则 |
|---|---|---|---|
| `claim` | 认领子任务 | `scope=<paths/symbols>`, `ttl=<min>` (默认 60) | 拒绝空 `scope`；超 TTL 在视图层自动折叠为过期 |
| `fact` | 可复用事实/架构结论 | `anchor=<file[:symbol\|line]>` (可选) | 标题 ≤160 字符；同锚点自动折叠去重 |
| `observed` | 实验/排查现象 | `anchor=` | 同上 |
| `fail` | 失败路径或测试回归 | `repro=<cmd>`, `anchor=` | 拒绝无复现命令的空泛报错 |
| `patch_summary` | 分支交付摘要 | `branch=`, `head_sha=`, `evidence=` | **强制校验 `evidence=` 非空且不含 `tbd`/`pending`/`unverified`/`todo` 占位符** |
| `suggestion` | 跨边界改进建议（v1.5） | `target=<scope/member>`, `change=`, `evidence=` | **同上强制 `evidence=` 校验**；未回应建议在快照中置顶提醒 |
| `suggestion_reply` | 对建议的采纳或拒绝说明 | `ref=<post_id>`, `decision=<adopt\|decline>`, `reason=` | 关闭对应 `suggestion` 的未回应状态 |
| `retire` | 本代退休交接 | `generation=`, `status=<done\|handoff>`, `next=` | 标记本代所有活跃 `claim` 释放 |

- 落地方式：提供一个极薄的纯标准库辅助 CLI（`swarm/peer_board_post.py`）封装 `orca orchestration board-post` 做发帖前确定性校验，同时在 `board_protocol.py` 读取/编译视图时对不合规帖子做降级标记（`malformed`），保证即使 Worker 绕过封装直调原生命令也不会崩掉视图层。

#### 4.3.2 视图降噪与冷启动快照（`compile_onboarding_snapshot`）
- **去重折叠**：对 `fact` / `observed` / `fail`，若规范化文本一致或共享同一代码锚点（文件 + 符号/行号/测试名），在快照中折叠为单条并标 `(xN)`。
- **CLAIM 软过期与释放**：若某 `claim` 距今超过 TTL，或其作者随后发布了 `retire` / `merge_ok`，则从“活跃认领”区移出，避免长期锁死模块。
- **冷启动注入边界**：
  - 仅在 `gen >= 2` 启动时，由 Controller 调 `board-inspect`（合法 owner 权限，不污染 Worker 审计表）编译一份 `<= coldStartContextMaxBytes` 的紧凑 Markdown 快照，附在初始 prompt 中；
  - 固定分区顺序：① 当前 `main` HEAD 与最近 5 条 `merge_ok`/`merge_fail`；② 活跃 `claim` 列表；③ 待回应 `suggestion` 列表；④ 活跃 `fail`（含 Tester 回归报告）；⑤ 折叠后的关键 `fact`；
  - Worker 启动后运行期间**严禁任何推送或终端注入**，完全保持 pull-only。

#### 4.3.3 新版 Prompt Block（`board-usage-v2-collab`）
在继承 `board-usage-v1` 安全与拒绝码规范的基础上，增加三条长程协作纪律：
1. **先查后认领**：开始修改前先 `board-list` 检查活跃 `claim`，不重复认领同一 `scope`；
2. **跨边界提建议**：发现非自己认领区域的问题时，不越权修改，发带 `evidence=` 的 `suggestion`；看到指向自己区域的 `suggestion` 时必须以 `suggestion_reply` 回应（采纳或说明原因）；
3. **完成即退休**：完成一个独立可验证的子任务、推分支并发 `patch_summary` 后，发 `retire` 并正常结束本代会话，把长程全局探索交给新一代干净上下文。

---

### 4.4 M4：纯标准库组织级治理 Hooks（`swarm/peer_swarm/hooks.py`）

#### 4.4.1 事件接口设计
不引入第三方插件框架，在 `swarm/peer_swarm/hooks.py` 定义纯标准库协议：

```python
class HookContext:
    # 只读视图：plan, now, journal_facts, slot_facts, board_view, merge_history, usage_totals
    # 返回动作列表（确定性 intent，由 Scheduler 审核落盘，Hook 不直接调原生 RPC）

class PeerHook:
    name: str
    def on_tick(self, ctx) -> list[dict]: ...
    def on_generation_retired(self, ctx, event) -> list[dict]: ...
    def on_merge_result(self, ctx, event) -> list[dict]: ...
```

所有 Hook 只能返回受控的确定性意图（如 `pause_respawn`、`request_slot_retire`、`request_trial_cutoff`、`record_advisory`），由 `Scheduler` 写入 `journal.v1.jsonl` / `intents.jsonl` 后按标准状态机执行，保证**可复现、可审计、可单测**。

#### 4.4.2 四个内置高杠杆 Hook

| Hook 名称 | 触发条件 | 动作 | 防误伤兜底 |
|---|---|---|---|
| `tester_slot` | 计划声明 `role: "tester"` 的槽位 | 使用专用 tester prompt（只读业务代码、持续基于 `main` 补写边界/回归测试、发 `fail` 到 Board） | 独立于 builder 合并队列，不阻塞业务分支验证 |
| `adaptive_concurrency` | 连续 `K` 次（默认 3）新 `claim` 与当前活跃 `claim` 的路径前缀 Jaccard 重叠度 `>= 0.7` 且过去 1 窗口无新 `merge_ok` | 对空闲/刚退休槽位下发 `pause_respawn`，动态降低有效并发（最低保留 1 个 builder + tester） | 一旦出现新 `fail` 或新 `suggestion` 或 `main` 前进，自动恢复补位 |
| `budget_guard` | 历代 `worker-usage-preserve` 累加 Token 达到 `budget.maxTokens` 的 70% / 90% / 100% | 70%/90% 记入冷启动快照预警；100% 写 `stop.v1.json` 触发平滑 `cutoff → drain → archive` | 若某代 usage 为 `unknown`，按策略记 gap 而非当 0 处理 |
| `silence_guard` | 某活跃槽位超过 `silenceTimeoutMs`（默认 20 min）既无本地新 commit 也无新 Board 发帖 | 向该槽位下发 `request_slot_retire`，由 Controller 提前回收并触发换代 | 仅作用于单槽位，不影响同 Run 其他健康 Worker |

---

## 5. 安全、审计、兼容性与故障恢复矩阵

| 场景 | 处理机制 | 不变量保障 |
|---|---|---|
| **Scheduler 进程崩溃重启** | 读取 `journal.v1.jsonl` + 各槽位 `controller.jsonl` + `integrator.jsonl`，重新折叠 `ReservationBook` 与代际状态 | 不重置 `trialDeadlineAt`、不重放已合入 SHA、不创建第二个 Run |
| **Controller 丢失 owner proof** | `controller.py` 捕获 `OWNER_LOSS_CODES` 记 `owner_unavailable` 并退出；不尝试伪造身份或跨进程借用凭证 | 沿用 M0 冻结的 N3 人工/operator 兜底路径 |
| **旧代 `worker-stop` 返回 `unknown`** | 锁定该槽位，禁止拉起 `gen+1` 并记录 `quiescence_unproven` / `respawn_blocked_unknown` gap | 绝不突破 `grant.maxWorkers` 或制造孤儿进程风暴 |
| **Integrator 验证超时或进程挂死** | `runner.py` 独立进程组（`start_new_session=True`）超时 `SIGKILL` 回收，记 `merge_fail(reason=timeout)` | 不阻塞后续分支队列，不泄露宿主凭证环境变量 |
| **Board 配额打满（`board_quota_exceeded`）** | `schemaVersion: 2` 提高配额；若仍打满，Worker 按协议停止发帖并汇报，`budget_guard`/Scheduler 记录显式 gap，不绕过审计走本地文件旁路 | 审计完整性不被破坏 |
| **混合版本 / 旧 grant 运行** | 旧 grant 无 `schemaVersion: 2` 或保持 `fixed_roster_v1`，`plan.py` 与 `controller.py` 自动拒绝启用 `rolling_generation` | E1 实验与历史离线测试零回归 |

---

## 6. 效果验证与本地 Bench 方案（含免 Docker 路径）

借鉴 Agensh 的评测方法论（同栈控制变量 + 成本/时间双 Pareto 曲线 + 冻结主干独立判分 + 全口径计费），并结合**本地主机无 Docker** 的现实条件，设计分级 Bench 验证体系。

### 6.1 核心评测纪律（吸收自 Agensh `REPRODUCE.md` 与源码实现）

1. **同栈控制变量**：`1-agent` 基线必须跑在同一套 `peer-swarm` 栈（相同 prompt 骨架、worktree、Board、integrator、runtime pin）下，只改变并发槽位数 `N`，不拿裸单终端结果作对比。
2. **双维度预算对照**：
   - **固定墙钟对比**：例如统一 2h 或 4h，比较 `N=1` vs `N=4` 的最终隐藏测试通过率与达成时间；
   - **固定总人时 / Token 预算对比（Pareto 前沿）**：例如统一 `8 agent-hours`（`1×8h` vs `4×2h`），按检查点（如每 1/4 总人时）冻结导出 `main` 测分，绘制 **累计 Token 成本 vs 通过率** 与 **墙钟时间 vs 通过率** 两条曲线。
3. **全口径成本计量**：必须汇总全部代际的 `worker-usage-preserve` 记录，包含 Builder 历代换代、独立 `tester` 槽位以及失败/超时重试的消耗；任何缺失 usage 必须显式标为 gap，绝不当 `0` 处理。
4. **只认冻结 `main` 的独立外部判分**：截止后仅导出 `integrator.py` 冻结的 `main` 快照（绝不替 Worker 自动提交未合入的脏改动），送入外部隐藏测试集判分；绝不采信 Worker 在终端或 Board 中自报的通过率。

上述 4 条纪律在 `microsoft/Agensh` 中均有直接的源码级强制实现（不仅是论文/文档约定）：

| 评测纪律 | `microsoft/Agensh` 源码落点 | 源码级保障机制 |
|---|---|---|
| 同栈控制变量 | `tasks/deepswe/scripts/{attempt,runner}.py`、`tasks/programbench/scripts/launch_single_node.sh`、`core/proxy/model_proxy.py` | `n=1` 与多 Agent 走同一 `TeamAttempt` 与服务栈（只改 `WORKERS` 参数）；`model_proxy.py` 统一剥离问人类工具（`UPSTREAM_DISABLED_TOOLS`）、强制 1 MiB 工具输出上限（`UPSTREAM_TOOL_OUTPUT_BYTES`）与凭证隔离 |
| 多规模 / 多次重复与错峰调度 | `tasks/deepswe/scripts/{campaign,report}.py`、`core/common/{wake_schedule,run_control}.py` | 实现 `--rotate-repeats`、`--stagger-seconds`、多 team size × 多 repeats 编排、共享任务时钟与单 Agent `pass@k` 统计（ProgramBench 96 worker-hours 检查点 Pareto 曲线则由 `HOURS=$((96 / n))` 编排脚本与离线汇总脚本配合产出） |
| 全口径成本计量 | `core/proxy/{usage_meter,model_proxy}.py`、`tasks/deepswe/scripts/{usage,report}.py` | Proxy 层直接解析 Responses / Chat Completions / Anthropic Messages（JSON 与 SSE）写 per-agent JSONL；汇总时按 usage ID 去重，并将 Skill Agent 消耗与失败流式输出一并计入总成本 |
| 冻结 `main` 独立判分与失败不计分 | `tasks/programbench/scripts/{pbench_score_report,pbench_submission}.py`、`tasks/deepswe/scripts/{evaluate,grading,harbor}.py` | `pbench_score_report.py` 调用官方 `score_instance` 计算 canonical-kept 去重分（防 raw CLI 重复行虚高），遇 `error_code` 或 `test_branch_errors` 直接返回无分（exit 1）；DeepSWE 仅对 `exported` 的 attempt 导出冻结 `main` 的 `model.patch` 送 Harbor 独立验证，失败运行不计分 |

### 6.2 免 Docker 本地 Bench 选型矩阵

| 类别 | 推荐标的 | 仓库支持度 / 依赖 | 适合验证的能力 | 局限 |
|---|---|---|---|---|
| **已内置免 Docker 基准** | **MLS-Bench**（`container_runtime: local` / Miniforge Conda，如 `mlsys-moe-load-balance`） | 已有现成适配器（`peer_swarm/adapters/mls_bench.py`）与 [本地 Conda 部署指南](../../deploy/mls-bench-local-conda.md) | 现版 Peer Swarm 的并行探索、Board 共享发现、连续指标优化与隐藏压测 | 可编辑面小（单文件算法），测不出多模块大仓库合并与冲突 |
| **微缩 ProgramBench（最推荐）** | **CommonMark + GFM 解析器**（650–800+ 官方 Spec JSON 用例）或 **`jq` 子集解释器**（`jq.test` 数百条黑盒用例）或 **SQLite 子集引擎**（`sqllogictest`） | 零 Docker、纯本地 Python/TS/Go/Rust 工具链，单轮评测秒级完成 | **最契合 M1–M4**：天然可按子模块并行认领、充分暴露换代收益、合入冲突与重复认领缩容 | 需一次性整理题面文档、公开 smoke tests 与外置隐藏测试脚本 |
| **开源纯语言历史特性重建** | 选纯 Python / TS / Go / Rust 开源库，checkout 到某大型 Feature 合入前，把该 Feature 的测试集抽到外部 | 零 Docker，本地 `pytest` / `vitest` / `go test` 直接跑 | 类 DeepSWE-Hard 的既有代码库长程演进与跨文件重构 | 单题准备需人工剥离测试与整理需求文档 |
| **本地多 Issue 打包（Dogfooding）** | 本地 Forgejo 隔离仓库中的 5–10 个关联功能/重构任务 + 预写外部集成测试 | 直接复用本地 Forgejo 与 `swarm-orca` 工具链 | 贴近真实日常工程流（PR / 冲突 / 回归） | 客观横向对比度弱于公开规范测试集 |

### 6.3 推荐的首个本地免 Docker Bench 落地流程（CommonMark+GFM 或 `jq` 子集）

1. **目录物理隔离**：
   - `<bench_root>/repo.git`：本地 bare repo（或本地 Forgejo 仓库），初始 `main` 仅包含脚手架、CLI 入口契约、需求规范文档与 10–20 条公开 smoke tests；
   - `<bench_root>/hidden_eval/`：放在 worktree 外部的只读目录，存放完整官方测试集（如 CommonMark Spec JSON 650+ 条）与确定性判分脚本（输出 `passed / total / pass_rate / failed_ids` JSON）。
2. **执行对照实验**：
   - **基线组（Arm A）**：`N = 1`（`fixed_roster_v1` 与 `rolling_generation_v1` 可分别测，量化单兵换代本身的收益）；
   - **协同组（Arm B）**：`N = 4`（例如 `3 Builder + 1 Tester`，开启 M1 换代 + M2 确定性合入 + M3 `board-usage-v2-collab` + M4 Hooks）。
   - 为降低随机方差，核心对比至少跑 **2–3 个独立重复（repeats）**。
3. **无 Docker 条件下的最小隔离防线**：
   - 评测脚本通过 `swarm/peer_swarm/runner.py` 的 `sanitize_environment` + 独立进程组（`start_new_session=True`）+ `setrlimit` / 超时强杀运行，屏蔽宿主凭证环境变量并防止死循环拖垮主机；
   - Worker 的 prompt 与 worktree 授权严格限定在自身 worktree 目录内，评测阶段才将冻结 `main` 导出至临时目录执行 `hidden_eval`。
4. **验收指标产出（单次 Bench 报告必须包含）**：
   - 各检查点时间序列：`wall_time`、`cumulative_tokens`、`generations_completed`、`merges_ok / merges_fail / conflicts`、`hidden_pass_rate`；
   - 归档证据：`plan.v1.json` 哈希、各代 `usage` 回执、冻结 `main` commit SHA、Board 完整导出、外部判分 JSON 与 SHA256 读回校验清单。

---

## 7. 分阶段开发计划（M0 → M4）

> **前置重构**：在开始 M1/M3 编码前，先按 [Issue #597](https://github.com/runrunliuliu/swarm-orca/issues/597) 完成行为等价的局部结构整理（拆解 `controller.py` 日志折叠与单成员生命周期、瘦身 `scheduler.py` 终态收尾流水线并留回调口、对齐 TS/Python 双端 Plan 校验夹具），确保后续改造不形成巨石文件。

每一步均按小切片独立交付、独立验证，先跑通 **D 级（确定性离线测试）**，再按需经单独授权进入 **I 级（隔离原生集成）** 与 **L 级（实机 Agent 试跑 + §6 本地 Bench）**。

### 阶段总览

| 阶段 | 主题 | 涉及代码层 | 核心交付物 | 前置依赖 |
|---|---|---|---|---|
| **M0** | 契约冻结与 Schema 设计 | `orca/` + `swarm/docs/` | `boardConfig v2`（`rolling_generation_v1`）、`plan` 扩展 schema、`board_protocol` 规范冻结 | 无 |
| **M1** | 单槽位代际轮换闭环 | `orca/` + `swarm/peer_swarm/` | `controller.py` 换代状态机、多代 `fold()`、`members.v1.json`/`summary.json` 聚合 | M0 |
| **M2** | 结构化低噪 Board 协议 | `swarm/peer_swarm/` + `orca/src/shared/` | `board_protocol.py`、`peer_board_post.py`、冷启动快照、`board-usage-v2-collab` | M0 |
| **M3** | 共享主干确定性合入器 | `swarm/peer_swarm/` | `integrator.py`、隔离 rebase + 沙箱测试 + CAS 推回 `main` + 冲突/失败回写 | M1, M2 |
| **M4** | 组织级治理 Hooks 与长程演练 | `swarm/peer_swarm/` | `hooks.py`（`tester_slot` / `adaptive_concurrency` / `budget_guard` / `silence_guard`）+ 端到端离线回归 | M1, M2, M3 |

---

### M0：契约冻结与原生 `boardConfig` v2 扩展

**涉及文件**：
- `orca/src/shared/orchestration-board-quotas.ts`（新增 V2 长程配额常量，不动 V1 常量）
- `orca/src/main/runtime/orchestration/board-config.ts`（新增 `boardConfigV2Schema` 与 discriminated union）
- `orca/src/main/runtime/orchestration/board-config.test.ts`（补充 V1/V2 共存、hash 规范化与非法值拒绝用例）
- `swarm/peer_swarm/plan.py`（增加 `lifecycle`、`integration`、`hooks` 可选段解析与严格校验，缺省兼容 V1）

**验收标准与命令**：
- Orca 定向单测：`cd orca && node node_modules/vitest/vitest.mjs run --config config/vitest.config.ts --maxWorkers=2 src/main/runtime/orchestration/board-config.test.ts src/main/runtime/orchestration/db/board/board-grant-integration.test.ts`
- Python 离线测试：`cd swarm && tests/run_offline.sh --modules core.test_peer_runner_plan core.test_peer_trial_plan_example`

---

### M1：代际轮换与自组织生命周期

**涉及文件**：
- `swarm/peer_swarm/controller.py`（单槽位 `rolling_generation` 闭环：`worker_done` / `perGenerationDurationMs` → `stop` → `usage` → `release` → `respawn gen+1`；`fold()` 支持多代）
- `swarm/peer_swarm/scheduler.py`（感知多代状态、支持按槽位下发 `retire`/`pause_respawn` 意图、更新完成判定）
- `swarm/peer_swarm/provision.py`（支持 `<memberId>-g<gen>` 代际 worktree 创建与基于最新 `main` 检出）
- `swarm/peer_swarm/overview.py`、`swarm/peer_swarm/summary.py`（多代用量与指标聚合）
- 新增/扩展测试：`swarm/tests/core/test_peer_rolling_generation.py`

**验收标准（D 级必须全覆盖）**：
1. 单个槽位完成 3 代轮换，全程活跃并发严格 `<= grant.maxWorkers`；
2. 第 2 代停止时模拟 `unknown`，确认**不会**拉起第 3 代且准确记 gap；
3. 在 `usage_preserved` 与 `released` 之间模拟 Controller 重启，`fold()` 精确恢复且不重复拉起同一代；
4. 既有 `fixed_roster_v1` 全部用例零修改通过。
- 命令：`cd swarm && tests/run_blast.sh --range HEAD~1` 及 `tests/run_offline.sh --modules core.test_peer_controller core.test_peer_runner core.test_peer_runner_scheduler core.test_peer_rolling_generation`

---

### M2：结构化低噪 Board 协议与冷启动快照

**涉及文件**：
- 新增 `swarm/peer_swarm/board_protocol.py`（词表校验、占位符 `evidence=` 拦截、`claim` TTL 软过期、代码锚点去重、`compile_onboarding_snapshot`）
- 新增 `swarm/peer_board_post.py`（Worker 可选调用的结构化发帖校验包装）
- `orca/src/shared/board-usage-prompt.ts` & `swarm/docs/peer-swarm/worker-board-block.md`（新增 `board-usage-v2-collab`，保留 `board-usage-v1` 原样与字数守卫）
- `swarm/peer_swarm/controller.py`（在 `gen >= 2` 启动 prompt 中注入受字节上限约束的冷启动快照）
- 新增测试：`swarm/tests/core/test_peer_board_protocol.py`、`swarm/tests/core/test_peer_worker_board_block.py`

**验收标准**：
1. 无 `evidence=` 或含 `tbd`/`pending`/`unverified` 的 `patch_summary`/`suggestion` 被确定性拒绝；
2. 超 TTL 或已 `retire` 的 `claim` 不再出现在冷启动快照的活跃认领区；
3. 同锚点 `fact`/`fail` 正确折叠为 `(xN)`，且快照严格截断在 `coldStartContextMaxBytes` 内；
4. `board-usage-v1` 与 `board-usage-v2-collab` 均通过双端一致性测试。
- 命令：`cd swarm && tests/run_offline.sh --modules core.test_peer_board_protocol core.test_peer_worker_board_block`

---

### M3：共享集成主干与确定性合入闸门

**涉及文件**：
- 新增 `swarm/peer_swarm/integrator.py`（队列消费、临时 worktree rebase、复用 `runner.py` 沙箱验证、fast-forward 原子推回 `main`、`integrator.jsonl` 幂等记录）
- `swarm/peer_swarm/scheduler.py`（在 `integration.enabled == true` 时托管 Integrator 并在 `stopping` 阶段执行 drain）
- 新增测试：`swarm/tests/core/test_peer_integrator.py`（使用真实本地临时 bare git repo 夹具，不依赖外部网络）

**验收标准**：
1. 2 个无冲突分支并发提交：自动串行 rebase → 沙箱测试通过 → 均合入 `main`，产生 2 条 `merge_ok`；
2. 1 个冲突分支 + 1 个测试失败分支：均被干净拒绝且不污染 `main` 与后续队列，记录 `merge_conflict` / `merge_fail`；
3. Integrator 重启后读取 `integrator.jsonl`，不重复合入已处理 SHA；
4. 验证命令超时触发进程组强杀，无僵尸子进程残留。
- 命令：`cd swarm && tests/run_offline.sh --modules core.test_peer_integrator core.test_peer_runner_scheduler`

---

### M4：组织级治理 Hooks 与端到端验收

**涉及文件**：
- 新增 `swarm/peer_swarm/hooks.py`（`HookContext`、`PeerHook` 及 4 个内置 Hook：`tester_slot`、`adaptive_concurrency`、`budget_guard`、`silence_guard`）
- `swarm/peer_swarm/scheduler.py`（在 tick / 代际退休 / 合入结果节点调用 Hook 并落地意图）
- `swarm/examples/peer-long-horizon-project.example.json`（脱敏示例配置，不含任何私有路径/主机信息）
- 新增测试：`swarm/tests/core/test_peer_hooks.py`

**验收标准**：
- **D 级（必须通过）**：4 个内置 Hook 的触发、边界与恢复单测全绿，且 `tests/run_blast.sh` 无回归；
- **I 级（需单独授权后执行）**：在隔离测试仓库 + 本地 Forgejo 上用确定性 stub Worker 跑通 3 槽位 × 2 代换代 + 分支合入 + 归档读回全链路；
- **L 级（需单独授权后执行）**：小规模真实 Agent 试跑（例如 3 Builder + 1 Tester，2 小时预算，有明确测试集目标仓库），对照单 Agent 同等时间/Token 预算评估实际通过率与成本曲线，并按 `issue-retrospective` 归档证据。
