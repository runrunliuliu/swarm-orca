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
- 不在本阶段做跨多台执行主机的联邦协同（先收敛单执行主机 + 可选本地 Forgejo；后续 256–512 并发多机水平扩展架构见 [multi-host-scaling.md](multi-host-scaling.md)）。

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
| - 单槽位代际握手:                       |        | - 隔离 worktree rebase origin/main     |
|   done/retire -> awaiting_capture      |        |   (写入 Peer-Source-Sha trailer)       |
|   -> (Scheduler 捕获 usage/diff 并     |        | - 沙箱跑验证命令 (复用 runner.py)        |
|      reset 固定 worktree 后发 intent)  |        | - 通过: ff-push main + integrator.jsonl|
|   -> release -> respawn gen+1          |        | - 失败: 拒合并 + 只读状态文件/快照      |
+-------------------+--------------------+        +--------------------+-------------------+
                    |                                                  |
     +--------------+--------------+                                   |
     |              |              |                                   |
     v              v              v                                   v
[Builder S1]   [Builder S2]   [Tester S3]               +------------------------------+
固定 worktree   固定 worktree   role=tester              | Shared Integration Remote    |
(每代 reset)    (每代 reset)    (只读业务代码)            | (本地 Forgejo 或 bare repo)  |
     |              |              |                    | main 分支持续前进             |
     +--------------+--------------+                    +------------------------------+
                    |                                   (禁止控制面写 Board；运行中 Worker
                    | pull-only: board-post/list/read    主动 git fetch 感知 main 前进)
                    v
     +-------------------------------------------------------+
     | Orca Native Board (orchestration.board.*, SQLite)     |
     | + board_protocol.py (消费侧确定性校验 / CLAIM TTL /    |
     |   锚点去重 / 冷启动快照编译)                           |
     +-------------------------------------------------------+
```

### 3.2 职责边界表

| 组件 | 是否调用 LLM | 持有权限 | 允许动作 | 禁止动作 |
|---|---|---|---|---|
| `peer_runner.py` (Scheduler) | 否 | 控制面观察者 | 槽位预留、拉起 Controller/Integrator、单代 usage/diff 捕获与固定 worktree 清理重置、预算与静默治理、多代归档 | 直接创建 Run、启停 Worker、调用 `boardPost` 写 Board |
| `peer_controller.py` | 否 | 该 Run 唯一 pinned owner proof | `run-create`、`worker-start`、`check`/`ack`、`worker-stop`、`worker-release`、按 Scheduler 意图执行单槽位换代、Run 退休 | 任务拆解、代码修改、绕过 `maxWorkers`、调用 `boardPost` |
| `integrator.py` | 否 | 共享远端 `main` 写权限 | 按队列 rebase（带 `Peer-Source-Sha` trailer）、沙箱测试、fast-forward 合入 `main`、写 `integrator.jsonl` 与只读状态文件 | 修改业务代码、忽略测试失败强推、调用 `boardPost` |
| Builder Worker | 是 | 自身固定 worktree + 活跃 Dispatch 成员 | 拉取 `main`、查 Board、发 `claim`/`fact`/`suggestion`/`patch_summary`/`retire`、推送特性分支 | 强推 `main`、调用 observer 接口、操作其他槽位 |
| Tester Worker | 是 | 自身固定 worktree（只读业务代码）+ 活跃成员 | 拉取 `main`、编写/运行对抗与回归测试、发 `fail`/`fact`/`suggestion` | 修改业务实现代码、直接合入 `main` |

---

## 4. 四大核心模块详细设计

### 4.1 M1：代际轮换与自组织生命周期

#### 4.1.1 `orca/` 侧 `boardConfig` 扩展与 Wire Compatibility
位置：`orca/src/main/runtime/orchestration/board-config.ts`、`orca/src/shared/orchestration-board-quotas.ts`、`orca/src/shared/rpc-contract/protocol-version.ts`、`orca/src/shared/rpc-contract/orchestration-peer-params.ts`、`orca/src/shared/peer-trial.ts`、`orca/src/main/runtime/rpc/methods/orchestration/peer/peer-handlers.ts`、`orca/src/main/runtime/rpc/methods/orchestration/peer/peer-supervisor.ts`

- 保留 `schemaVersion: 1`（`membershipPolicy: 'fixed_roster_v1'` + 原 14 项字面量配额）完全不变。
- 新增 `boardConfigV2Schema`（`z.discriminatedUnion('schemaVersion', [boardConfigV1Schema, boardConfigV2Schema])`）：
  - `schemaVersion: z.literal(2)`
  - `boardEnabled: z.boolean()`
  - `membershipPolicy: z.enum(['fixed_roster_v1', 'rolling_generation_v1'])`
  - `quotas`: **只调高 Run 累计总量**（如 `maxPosts: 16384`、`maxAccessRows: 400000`、`maxAccessBytes: 268435456`），**保持单帖上限（如 `bodyMaxBytes`、`titleMaxBytes`）与 V1 完全一致**，防止旧 CLI（`board-handlers.ts` 静态引用 `BOARD_CONFIG_QUOTAS.bodyMaxBytes`）的本地 `--body-file` 预检与服务端配额失配。底层 `orchestration_boards` 表已将 14 项配额实体化为列，V2 **无需改 SQLite DDL 或触发器**。
- **远端兼容与能力协商（遵守 `remote-wire-compatibility.md` Rule 2 / Rule 3 / Rule 4）**：
  - 在 `protocol-version.ts` 注册独立 runtime capability（如 `orchestration.peer.long-horizon.v1`），并在 `peer-handlers.ts` / `peer-supervisor.ts` 对新字段走显式 `schemaVersion: 2` 透传与校验，确保旧宿主返回明确拒绝而非静默忽略；
  - 任何通过 RPC 读取 `grant.boardConfig.membershipPolicy` 的读侧 schema 改为 `openEnum`（或按 capability 隔离），防止旧客户端因未知枚举值拒绝整个响应；
  - 显式记录数据库单向升级语义：一旦 SQLite 库写入 `schemaVersion: 2` grant/board 配置，不支持原地回滚给旧版 Orca 读取。
- **M0 同步冻结 `usage` 契约结构**：在 M0 阶段即统一 `usage` 摘要返回字段（`tokens: int | None`、`coverage: "exact" | "partial" | "unknown"`），确保后续多代聚合与多后端真实 token 解析并行开发时字段零漂移。

#### 4.1.2 双端 Plan 扩展（`lifecycle` 段与 `role`）
位置：同步更新 TS 桥（`orca/src/shared/rpc-contract/orchestration-peer-params.ts`、`orca/src/shared/peer-trial.ts`、`orca/src/main/runtime/rpc/methods/orchestration/peer/peer-plan.ts`）与 Python 侧（`swarm/peer_swarm/plan.py`），两者均为 `.strict()` schema，必须用**同一份共享 JSON fixture** 钉住双端一致性。

在 `schemaVersion: 2` Plan 中增加 `lifecycle` 字段与 `members[].role`（`"builder" | "tester"`，缺省 `"builder"`）：

```jsonc
{
  "lifecycle": {
    "mode": "rolling_generation",
    "perGenerationDurationMs": 2700000,   // 单代建议上限（例如 45 min），到期触发平滑收尾换代
    "maxGenerationsPerSlot": 20,          // 单槽位最大代际数，防止异常无限重启风暴
    "retireGraceMs": 120000,              // 软截止通知后的收尾宽限期
    "respawnCooldownMs": 5000,            // 槽位释放到下一代启动的最小间隔
    "silenceTimeoutMs": 1200000,          // 单代静默超时（如 20 min 无新 commit 且无新发帖）
    "coldStartContextMaxBytes": 16384     // 注入新一代初始 prompt 的组织现状快照上限
  }
}
```

校验规则：
- `lifecycle.mode == "rolling_generation"` 时，必须满足 `board.enabled == true` 且 grant 的 `boardConfig.membershipPolicy == "rolling_generation_v1"`，否则启动前拒绝（`peer_plan_invalid` / `peer_grant_mismatch`）。
- Controller 的 `_revalidate_grant()` 启动前必须显式校验 **`grant.deadline >= trialDeadlineAt`**，防止前几代正常、后几代突发 `start_grant_expired`。
- 预算字段与现有 `budget.maxCostUnits` 统一语义（或在 v2 中明确区分 `budget.maxCostUnits` 与 `budget.maxTokens`，避免命名分裂）。

#### 4.1.3 跨进程单槽位代际握手与固定 worktree 复用
位置：`swarm/peer_swarm/controller.py`、`swarm/peer_swarm/scheduler.py`

不把 `usage` / `git` 捕获搬进 `controller.py`（保持 Controller 仅做薄生命周期 RPC，避免破坏 `usage-before-release` 窗口），也不每代新建 worktree（避免撞 `start_grant.repos[].worktreeIds` 白名单与每代 40–200s 的 Orca 异步 Git 扫描）：

```text
starting(gen) -> running(gen)
  --[匹配当前 dispatchId 的 worker_done / 达 perGenerationDurationMs / 静默超时]-->
stopping(gen) [确认 worker-stop settled，dispatch_contexts 离开 pending/dispatched]
  -> Controller 记 generation_awaiting_capture
  -> Scheduler 捕获该代 usage + diff/commit 证据
  -> Scheduler 在同一固定 worktree 执行:
       git fetch origin && git checkout --detach origin/<mainBranch> && git clean -ffdx
     并复核 git status --porcelain 为空（无残余锁/只读文件/孤儿进程写文件）
  -> Scheduler 写 generation_release_and_respawn intent
  -> Controller 执行 worker-release [确认 releaseState == "released"]
  --[未到 trialDeadlineAt && 未触达 stop.v1.json/budget && gen < maxGenerationsPerSlot]-->
respawning(gen+1) [重新执行 _write_evaluator_binding] -> starting(gen+1)
```

关键工程约束：
1. **双重释放门禁**：拉起 `gen+1` 前必须同时确认旧代 **`worker-stop` 已 settled**（使 `start-grant-spawn.ts` 的 `activeDispatches` 计数下降）**且 `worker-release` 已 released**，绝不触发 `start_grant_worker_limit`。
2. **单槽位故障隔离**：`gen >= 2` 发生 `worker_start_failed`、`launch_unproven` 或 `worker-stop` 落入 `unknown` 时，**仅冻结该故障槽位并记 gap**，不再调用 `_abort_remaining` 连坐中止同 Run 的其他健康槽位。
3. **Watchdog 语义修正**：在 `rolling_generation` 下，Scheduler 的 `_watchdog_at` 改为绑定 **`trialDeadlineAt`**（另辅以单代心跳/静默超时），不再按单代 `perWorkerDurationMs` 误杀整组。
4. **防迟到 `worker_done` 竞态**：`fold()` 建立 `dispatchId -> (memberId, generation)` 索引，仅接受匹配当前活跃代次 `dispatchId` 的 `worker_done`，防止 FIFO at-least-once 重放的旧代完成消息误杀 `gen+1`。
5. **固定 worktree 复用防呆红线**：
   - 使用 **`git clean -ffdx`**（双 `-f` 清除 Worker 误建的嵌套 `.git` 目录），清理后紧接 `git status --porcelain` 复核必须为空；
   - **`code_capture_failed` 时严禁 clean 与换代**：必须以 `capture_persisted(gen)`（含 `fsync`）为硬前置，捕获失败则直接冻结该槽位并记 gap，防止毁灭唯一现场；
   - **重跑 `_write_evaluator_binding`**：`git clean -ffdx` 会清掉工作树内的 evaluator binding 文件，每次 `gen+1` 启动前必须重新写入。

#### 4.1.4 多代投影与汇总（兼容 `remote-wire-compatibility.md` Rule 3）
位置：`swarm/peer_swarm/overview.py`、`swarm/peer_swarm/summary.py`、`swarm/peer_swarm/capture.py`

- **不破坏 `members.v1.json` 既有语义**：`peer-overview-projection.ts` 对 `members.v1.json` 默认 `.strip()`，若直接塞入新字段会导致旧客户端误把“当前代”当“全槽位累计”。因此保持 `members.v1.json` 语义稳定，另增独立投影文件 **`generations.v1.json`** 按 `(slotId, generation)` 记录历代 `dispatchId`、`startedAt`、`endedAt`、`exitReason`、`usage`、`branch`、`headSha`、`mergeStatus`。
- `trial-summary.json` 汇总全 Run 的总代数、总 Token 消耗（仅累加实测非 null 的代际，缺失仍显式标 gap，绝不伪造为 0）、合入次数与冲突/失败次数。

---

### 4.2 M2：共享集成主干与确定性合入闸门（`integrator.py`）

#### 4.2.1 Plan 新增 `integration` 段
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
由 `Scheduler` 托管（持有 `<stateDir>/integrator.lock` 与 append-only `<stateDir>/integrator.jsonl`）：

1. **发现待合入候选（单一权威通道）**：
   - 核心闭环**仅采用 `board-inspect` 单一发现通道**（合法 observer 权限）读取新的 `patch_summary` 帖子，做消费侧确定性校验（解析 `branch=`、`head_sha=`、`evidence=`；无有效 `evidence=` 直接拒收并记 `rejected_missing_evidence`）；Forgejo PR 轮询与 `peer-policy.ts` `bearerFile` 凭据路径拆作可选后续增量，避免双轨复杂度并优先满足本地免 Docker Bench。
   - **崩溃幂等对账**：为避免“`git push main` 成功但在写 `integrator.jsonl` 前崩溃”导致重启重复合入或误判冲突，rebase 产出的提交必须写入确定性 trailer **`Peer-Source-Sha: <head_sha>`**；重启恢复时先扫描 `origin/<mainBranch>` 近期提交的 trailer（或 `git merge-base --is-ancestor`）补齐已合入状态，再处理队列。
2. **隔离 Rebase 与沙箱验证**：
   - 在 `<stateDir>/integrator-worktree/` 执行 `git fetch origin` 与 `git checkout --detach origin/<mainBranch>`；
   - 拉取候选 `head_sha` 并尝试 `git rebase origin/<mainBranch>`；冲突则立即 `git rebase --abort` 并记录 `merge_conflict`（附冲突文件清单）；
   - rebase 成功后复用 `swarm/peer_swarm/runner.py` 的 `sanitize_environment` + `run()` 在隔离环境中执行 `verifyCommand`。
3. **原子推送、凭据安全与状态回写**：
   - 验证退出码为 0：执行 `git push origin HEAD:refs/heads/<mainBranch>`（非 force push，利用 Git 原子 CAS 防并发覆盖）。
   - **主干保护与凭据路径**：
     - **本地 bare repo 模式**：在 bare repo 安装 `pre-receive` hook，拒绝非 fast-forward 推送及非受控前缀推送 `main`（同时显式声明：同 UID 无内核沙箱下仅防误操作，不构成恶意对抗隔离）；
     - **本地 Forgejo 模式**：Integrator 写 token 通过 policy 中的 `bearerFile` 路径引用传递（不进 env，符合 `peer-policy.ts` 禁止 credential 环境变量的约束），并在 Forgejo 开启 `main` 分支保护仅允许 Integrator 账号推送。
   - **严禁控制面写 Board**：合入结果写入 `integrator.jsonl`（每条 `merge_ok` 同时记录 `observedAt`、`newMainSha`、`sourceBranch`、`sourceSha`、`verifyDurationMs`、`cumulativeUsageSnapshot` 供 §6 离线重放）以及只读状态文件 `<stateDir>/integration-status.json`；新一代 Worker 通过冷启动快照读取，运行中 Worker 通过主动 `git fetch origin` 感知 `main` 前进。

---

### 4.3 M3：结构化低噪 Board 协议与 Peer Co-Organization

位置：新增 `swarm/peer_swarm/board_protocol.py` + 更新 `orca/src/shared/board-usage-prompt.ts`（新增 `board-usage-v2-collab`，保留 `board-usage-v1`）。

#### 4.3.1 受控语义词表与消费侧确定性校验（零 SQLite schema 变更、无额外发帖包装脚本）
**不引入 `peer_board_post.py` 包装脚本**——Worker 已通过 preamble 拿到版本匹配的 `CLI orchestration board-post`；直接采用 **“Prompt 约定 + 消费侧（`board_protocol.py` / `integrator.py`）确定性校验与降级容错”**，不向 Worker 暴露控制平面内部路径。

复用现有 `boardPost` 的 `title`（≤200B）、`body`（≤32KiB）、`tags`（≤8 个）：

| 主 Tag（必选其一） | 用途 | 必填结构字段（位于 `body` 首段 `key=value`） | 消费侧确定性校验规则 |
|---|---|---|---|
| `claim` | 认领子任务 | `scope=<paths/symbols>`, `ttl=<min>` (默认 60) | 缺 `scope` 标为 `malformed`；超 TTL 在视图层自动折叠为过期 |
| `fact` | 可复用事实/架构结论 | `anchor=<file[:symbol\|line]>` (可选) | 同锚点自动折叠去重 |
| `observed` | 实验/排查现象 | `anchor=` | 同上 |
| `fail` | 失败路径或测试回归 | `repro=<cmd>`, `anchor=` | 缺 `repro` 降权展示 |
| `patch_summary` | 分支交付摘要 | `branch=`, `head_sha=`, `evidence=` | **`integrator.py` 强制校验 `evidence=` 非空且不含 `tbd`/`pending`/`unverified`/`todo`，不合规不入队** |
| `suggestion` | 跨边界改进建议（v1.5） | `target=<scope/member>`, `change=`, `evidence=` | **同上强制 `evidence=` 校验**；未回应建议在快照中置顶提醒 |
| `suggestion_reply` | 对建议的采纳或拒绝说明 | `ref=<post_id>`, `decision=<adopt\|decline>`, `reason=` | 关闭对应 `suggestion` 的未回应状态 |
| `retire` | 本代退休交接 | `generation=`, `status=<done\|handoff>`, `next=` | 标记本代所有活跃 `claim` 释放 |

#### 4.3.2 视图降噪与冷启动快照（`compile_onboarding_snapshot`）
- **去重折叠**：对 `fact` / `observed` / `fail`，若规范化文本一致或共享同一代码锚点（文件 + 符号/行号/测试名），在快照中折叠为单条并标 `(xN)`。
- **CLAIM 软过期与释放**：超 TTL，或其作者随后发布了 `retire`，或对应分支已在 `integrator.jsonl` 中 `merge_ok`，则自动移出活跃认领区。
- **冷启动注入边界**：
  - 仅在 `gen >= 2` 启动时，由 Scheduler/Controller 调 `board-inspect` + 读 `integrator.jsonl` 编译一份 `<= coldStartContextMaxBytes` 的紧凑 Markdown 快照附入初始 prompt；
  - 固定分区顺序：① 当前 `main` HEAD 与最近 5 条 `merge_ok`/`merge_conflict`/`merge_fail`；② 活跃 `claim`；③ 待回应 `suggestion`；④ 活跃 `fail`（含 Tester 回归报告）；⑤ 折叠后的关键 `fact`；
  - Worker 启动后运行期间**严禁任何推送或终端注入**，完全保持 pull-only。

#### 4.3.3 新版 Prompt Block（`board-usage-v2-collab`）
在继承 `board-usage-v1` 安全与拒绝码规范的基础上，增加三条长程协作纪律：
1. **先查后认领**：开始修改前先 `board-list` 检查活跃 `claim` 并 `git fetch origin` 对齐最新 `main`，不重复认领同一 `scope`；
2. **跨边界提建议**：发现非自己认领区域的问题时，不越权修改，发带 `evidence=` 的 `suggestion`；看到指向自己区域的 `suggestion` 时必须以 `suggestion_reply` 回应（采纳或说明原因）；
3. **完成即退休**：完成一个独立可验证的子任务、推分支并发 `patch_summary` 后，发 `retire` 并正常结束本代会话，把长程全局探索交给新一代干净上下文。

---

### 4.4 M4：轻量化内置治理与多后端用量补齐（裁剪过度设计）

评审后明确**砍掉通用插件框架 `hooks.py` 与易误杀的 `adaptive_concurrency`**（在 3–8 并发下按目录 Jaccard 重叠自动缩容极易误伤合理协作改同一模块的 Worker）。M4 收敛为 **3 项确定性、高杠杆的内置能力**：

1. **`role: "tester"` 专用槽位**（属于 `plan.members[].role` + 专用 prompt，不另造插件层）：
   - 占 1 个常规并发槽位，只读业务代码、持续拉取最新 `origin/main` 补写边界/回归测试，把复现失败的用例以 `fail`（带 `repro=`）发到 Board；独立于 builder 合并队列，不阻塞业务分支验证。
2. **内置 `silence_guard` 与确定性上限**（直接内建于 `controller._watch` / `scheduler`）：
   - 某活跃槽位超过 `lifecycle.silenceTimeoutMs`（默认 20 min）既无本地新 commit 也无新 Board 发帖时，提前触发该单槽位平滑停止与换代，不影响同 Run 其他健康 Worker；
   - 配合 `maxGenerationsPerSlot` 与 `trialDeadlineAt` 控制总成本边界，初期保持静态并发。
3. **补齐多后端真实 Token 计量 + `budget_guard`**：
   - **前置阻塞修复**：当前 `swarm/peer_swarm/usage.py` 仅支持 `trae` 且 `summary()` 将 `tokens` 硬编码为 `None`；必须先扩展 `usage.py` 解析目标 Agent（Claude Code / Codex / Devin 等）的真实会话 token 用量（并显式标注 `exact` / `partial` / `unknown`），或提供 Bench 专用的纯标准库本地透明 HTTP 转发计量器；
   - 拿到真实累计用量后，`budget_guard` 在 70% / 90% 写入冷启动快照预警，100% 写 `stop.v1.json` 触发平滑 `cutoff → drain → archive`；遇到 `unknown` 代际显式记 gap，绝不当 `0` 处理。

---

## 5. 安全、审计、兼容性与故障恢复矩阵

| 场景 | 处理机制 | 不变量保障 |
|---|---|---|
| **Scheduler 进程崩溃重启** | 读取 `journal.v1.jsonl` + 各槽位 `controller.jsonl` + `integrator.jsonl`，重新折叠 `ReservationBook` 与代际状态 | 不重置 `trialDeadlineAt`、不创建第二个 Run |
| **Integrator push 后写日志前崩溃** | 重启先扫描 `origin/<mainBranch>` 近期提交的 `Peer-Source-Sha` trailer 做幂等对账 | 不重复合入、不因空 rebase 误报失败 |
| **Controller 丢失 owner proof** | 捕获 `OWNER_LOSS_CODES` 记 `owner_unavailable` 并退出；不借用或伪造凭证 | 沿用 M0 冻结的 N3 人工/operator 兜底路径 |
| **旧代 `worker-stop` 返回 `unknown` 或 `gen>=2` 启动失败** | 仅冻结该故障槽位、禁止拉起下一代并记 gap；不触发 `_abort_remaining` 牵连同 Run 其他健康槽位 | 绝不突破 `grant.maxWorkers`、不误杀健康 Worker |
| **迟到重放的旧代 `worker_done`** | `fold()` 按 `dispatchId -> (memberId, generation)` 校验，忽略非当前活跃 `dispatchId` 的完成消息 | 不误杀 `gen+1` |
| **本地 bare repo 同 UID 防护边界** | 安装 `pre-receive` hook 拦截非 fast-forward 推 `main`；Forgejo 模式用 `bearerFile` + 分支保护 | 明确声明本地 bare repo 同 UID 仅防误操作而非内核隔离 |
| **混合版本 / Wire Compatibility** | 新增 `orchestration.peer.long-horizon.v1` capability、`schemaVersion: 2`、读侧 `openEnum`、多代明细独立写 `generations.v1.json` | 满足 `remote-wire-compatibility.md` Rule 2/3/4，E1 基线零回归 |

---

## 6. 效果验证与本地 Bench 方案（含免 Docker 路径）

借鉴 Agensh 的评测方法论（同栈控制变量 + 成本/时间双 Pareto 曲线 + 冻结主干独立判分 + 全口径计费），并针对**本地主机无 Docker** 的现实条件补齐防泄漏、防联网污染与零干扰检查点重放机制。

### 6.1 核心评测纪律（吸收自 Agensh `REPRODUCE.md` 与源码实现）

1. **同栈控制变量**：`1-agent` 基线必须跑在同一套 `peer-swarm` 栈（相同 prompt 骨架、固定 worktree、Board、integrator、runtime pin）下，只改变并发槽位数 `N`，不拿裸单终端结果作对比。
2. **三组对照拆解收益 + 双维度 Pareto**：
   - 固定三组对照：**Arm A1（`N=1, fixed_roster`）**、**Arm A2（`N=1, rolling_generation`）**、**Arm B（`N=4, rolling + integrator + tester`）**，把“换代清上下文的收益”和“多 Agent 并发协作的收益”彻底拆开；
   - 同时评估**固定墙钟**（如 2h/4h）与**固定总人时/Token 预算**（如 `8 agent-hours`：`1×8h` vs `4×2h`）下的成本-性能与时间-性能 Pareto 曲线。
3. **全口径成本计量**：汇总全部代际的真实 token 用量（含 Builder 历代换代、`tester` 槽位以及失败/超时重试）；在跑 Bench 前必须先补齐 `usage.py` 多后端解析或启用 Bench 专用本地透明 HTTP 转发计量器，缺失仍显式标 gap，绝不当 `0` 处理。
4. **只认冻结 `main` 的事后离线重放判分（零在线干扰）**：
   - 运行中**不插桩在线测分**；由 `integrator.jsonl` 在每次 `merge_ok` 时记录 `(observedAt, newMainSha, cumulativeUsageSnapshot)`；
   - Run 结束后，由独立离线脚本按历史 `newMainSha` 序列批量 `git archive` 到临时目录跑隐藏测试集，既对运行态零干扰，又能画出任意粒度的时间/成本阶梯曲线。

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
| **微缩 ProgramBench（最推荐）** | **CommonMark + GFM 解析器**（650–800+ 官方 Spec JSON 用例）或 **`jq` 子集解释器**（`jq.test` 数百条黑盒用例）或 **SQLite 子集引擎**（`sqllogictest`） | 零 Docker、纯本地 Python/TS/Go/Rust 工具链，单轮评测秒级完成 | **最契合 M1–M4**：预置清晰多模块骨架与接口契约后，可充分暴露并行认领、换代收益与合入冲突 | **必须禁用联网/Web 工具**防止 Agent 搜索网上现成实现与官方 spec |
| **开源纯语言历史特性重建** | 选纯 Python / TS / Go / Rust 开源库，checkout 到某大型 Feature 合入前，把该 Feature 的测试集抽到外部 | 零 Docker，本地 `pytest` / `vitest` / `go test` 直接跑 | 类 DeepSWE-Hard 的既有代码库长程演进与跨文件重构 | 单题准备需人工剥离测试与整理需求文档 |
| **本地多 Issue 打包（Dogfooding）** | 本地 Forgejo 隔离仓库中的 5–10 个关联功能/重构任务 + 预写外部集成测试 | 直接复用本地 Forgejo 与 `swarm-orca` 工具链 | 贴近真实日常工程流（PR / 冲突 / 回归） | 客观横向对比度弱于公开规范测试集 |

### 6.3 推荐的首个本地免 Docker Bench 落地流程（CommonMark+GFM 或 `jq` 子集）

1. **OS 级防作弊与防联网污染（免 Docker 下的硬要求）**：
   - **隐藏测试集物理隔离**：运行期绝不把 `hidden_eval/` 放在 worktree 相邻或父级目录（同 UID 下自主 Agent 可通过 `ls ..` / `find` 偷看）；须放在独立账号（`chmod 700`）或离线目录，在 macOS 上配合 `sandbox-exec` 限制 Worker 进程树的文件读范围，仅在 Run 结束后由外部评测脚本将历史 `newMainSha` 导出送测；
   - **断网防污染**：评测配置显式禁用 Agent 的 Web Search / Web Fetch 工具，并通过本地代理白名单或 `sandbox-exec` **仅放行模型 API 域名**，阻断其他出网。
2. **任务骨架设计**：
   - `<bench_root>/repo.git` 初始 `main` 除需求规范与 10–20 条公开 smoke tests 外，**预置清晰的多模块目录骨架与接口契约**（如 `lexer/`、`parser/`、`eval/`、`builtins/`、`cli/`），避免 greenfield 单文件写法掩盖协作与合并冲突问题。
3. **执行三组对照实验**：
   - **Arm A1**：`N = 1`（`fixed_roster_v1`）；
   - **Arm A2**：`N = 1`（`rolling_generation_v1`）；
   - **Arm B**：`N = 4`（`3 Builder + 1 Tester`，`rolling_generation_v1` + `integrator` + `board-usage-v2-collab`）。
   - 核心对比至少跑 **2–3 个独立重复（repeats）**。
4. **验收指标产出（单次 Bench 报告必须包含）**：
   - 离线重放阶梯曲线：`wall_time`、`cumulative_tokens`（标注 `exact/partial/unknown`）、`generations_completed`、`merges_ok / merges_fail / merge_conflicts`、`hidden_pass_rate`；
   - 归档证据：`plan.v2.json` 哈希、各代 `usage` 回执、冻结 `main` commit SHA、Board 完整导出、外部判分 JSON 与 SHA256 读回校验清单。

---

## 7. 分阶段开发计划（M0 → M4）

> **前置重构**：在开始 M1/M3 编码前，先按 [Issue #597](https://github.com/runrunliuliu/swarm-orca/issues/597) 完成行为等价的局部结构整理（拆解 `controller.py` 日志折叠与单成员生命周期、瘦身 `scheduler.py` 终态收尾流水线并留回调口、对齐 TS/Python 双端 Plan 校验夹具），确保后续改造不形成巨石文件。

每一步均按小切片独立交付、独立验证，先跑通 **D 级（确定性离线测试）**，再按需经单独授权进入 **I 级（隔离原生集成）** 与 **L 级（实机 Agent 试跑 + §6 本地 Bench）**。

### 波次总览（零冲突并行 + 提前拿到垂直切片）

| 波次 | 并行切片 | 涉及代码层 | 核心交付物 | 阶段里程碑 |
|---|---|---|---|---|
| **Wave 0** | **#597** 前置重构 | `swarm/` | 拆解 `controller.py` / `scheduler.py` 巨石模块与回调口 | 行为等价瘦身，留好扩展点 |
| **Wave 1** | **M0** 契约冻结<br>**Bench** 免 Docker 脚手架（提前） | `orca/` + `swarm/` | `boardConfig v2`、`protocol-version.ts`/`peer-handlers.ts`/`peer-supervisor.ts`、TS/Python Plan v2 + 共享 fixture、`usage` 契约；免 Docker Bench 骨架与离线重放工具 | 契约冻结；提前跑出 `Arm A1 (N=1, fixed)` 基线分并就绪 I 级靶场 |
| **Wave 2** *(三路零冲突并行)* | **M1a** 核心换代闭环<br>**M2** 纯 Board 协议（不碰 `controller.py`）<br>**M3** `integrator.py` 独立核心（提前） | `swarm/` (+ `orca/src/shared/board-usage-prompt.ts`) | 跨进程握手 + `git clean -ffdx` 复用 worktree + 防呆红线；`board_protocol.py` + `board-usage-v2-collab`；`integrator.py`（`board-inspect` 单通道 + `Peer-Source-Sha` 幂等 + bare repo `pre-receive`） | 三路完全零文件冲突，各自 D 级单测全绿 |
| **Wave 3** | **M1b** 合龙接线<br>**M4a** `usage.py` 多后端真实 token | `swarm/` | `generations.v1.json` + 多代聚合 + 接入 M2 冷启动快照 + 接入 M3 `integrator` 托管/drain；`usage.py` 多后端真实 token 计数与 `exact`/`partial`/`unknown` 标注 | 拿到 M1+M2+M3 完整端到端垂直切片，可直接在 Bench 靶场试跑 |
| **Wave 4** | **M4b** 内置治理与示例配置 | `swarm/` | `role: tester`、`silence_guard`、`budget_guard` + 脱敏示例配置 | 治理与全口径计量齐全，具备跑三组对照（A1/A2/B）条件 |
| **可选后续** | **M3-ext** Forgejo 适配 | `orca/` + `swarm/` | Forgejo PR 轮询与 `peer-policy.ts` `bearerFile` 凭据路径 | 不阻塞本地 bare repo 闭环与免 Docker Bench |

---

### M0：契约冻结、双端 Plan v2 与原生 `boardConfig` v2 扩展

**涉及文件**：
- `orca/src/shared/orchestration-board-quotas.ts`（新增 V2 长程累计配额常量，保持单帖上限与 V1 常量不变）
- `orca/src/main/runtime/orchestration/board-config.ts`（新增 `boardConfigV2Schema` 与 discriminated union；RPC 读侧兼容 `openEnum`）
- `orca/src/shared/rpc-contract/orchestration-peer-params.ts`、`orca/src/shared/peer-trial.ts`、`orca/src/main/runtime/rpc/methods/orchestration/peer/peer-plan.ts`（新增 `orchestration.peer.long-horizon.v1` capability、`schemaVersion: 2`、`lifecycle`、`integration`、`members[].role`）
- `swarm/peer_swarm/plan.py`（与 TS 侧完全对齐解析与校验，统一 `budget` 字段语义）
- 共享测试夹具 + `board-config.test.ts` + `peer-plan.test.ts` + `test_peer_runner_plan.py`

**验收标准与命令**：
- Orca 定向单测：`cd orca && node node_modules/vitest/vitest.mjs run --config config/vitest.config.ts --maxWorkers=2 src/main/runtime/orchestration/board-config.test.ts src/main/runtime/orchestration/db/board/board-grant-integration.test.ts src/main/runtime/rpc/methods/orchestration/peer/peer-plan.test.ts`
- Python 离线测试：`cd swarm && tests/run_offline.sh --modules core.test_peer_runner_plan core.test_peer_trial_plan_example`

---

### M1：单槽位复用 worktree 与代际轮换闭环

**涉及文件**：
- `swarm/peer_swarm/controller.py`（`generation_awaiting_capture` → 等待 Scheduler `generation_release_and_respawn` intent → 双重释放门禁 `stop settled + release released` → `respawn gen+1`；`_revalidate_grant` 校验 `grant.deadline >= trialDeadlineAt`；`gen>=2` 故障单槽位隔离；`fold()` 按 `dispatchId` 建索引）
- `swarm/peer_swarm/scheduler.py`（响应 `generation_awaiting_capture` 执行单代 `usage/diff` 捕获与原 worktree `git fetch + detach + clean -fdx` 重置；`rolling_generation` 下 `_watchdog_at` 绑定 `trialDeadlineAt`）
- `swarm/peer_swarm/overview.py`、`swarm/peer_swarm/summary.py`（新增 `generations.v1.json`，保持 `members.v1.json` 兼容语义）
- 新增测试：`swarm/tests/core/test_peer_rolling_generation.py`

**验收标准（D 级必须全覆盖）**：
1. 单个槽位在同一固定 worktree 上完成 3 代轮换，全程活跃并发严格 `<= grant.maxWorkers` 且不触发新 worktree 创建；
2. 第 2 代停止时模拟 `unknown` 或启动失败，确认**仅冻结该槽位**、不连坐其他健康槽位且准确记 gap；
3. 注入迟到重放的第 1 代 `worker_done`，确认不会误杀活跃的第 2 代；
4. 在 `generation_awaiting_capture` 与 `released` 之间模拟重启，`fold()` 精确恢复且不重复拉起同一代；
5. 既有 `fixed_roster_v1` 全部用例零回归。
- 命令：`cd swarm && tests/run_blast.sh --range HEAD~1` 及 `tests/run_offline.sh --modules core.test_peer_controller core.test_peer_runner core.test_peer_runner_scheduler core.test_peer_rolling_generation`

---

### M2：结构化低噪 Board 协议与冷启动快照

**涉及文件**：
- 新增 `swarm/peer_swarm/board_protocol.py`（消费侧词表校验、占位符 `evidence=` 拦截、`claim` TTL 软过期、代码锚点去重、`compile_onboarding_snapshot`）
- `orca/src/shared/board-usage-prompt.ts` & `swarm/docs/peer-swarm/worker-board-block.md`（新增 `board-usage-v2-collab`，保留 `board-usage-v1` 原样与字数守卫）
- `swarm/peer_swarm/controller.py`（在 `gen >= 2` 启动 prompt 中注入受 `coldStartContextMaxBytes` 约束的冷启动快照）
- 新增测试：`swarm/tests/core/test_peer_board_protocol.py`、`swarm/tests/core/test_peer_worker_board_block.py`

**验收标准**：
1. 无 `evidence=` 或含 `tbd`/`pending`/`unverified` 的 `patch_summary`/`suggestion` 在消费侧被确定性拦截且不导致视图崩溃；
2. 超 TTL、已 `retire` 或已 `merge_ok` 的 `claim` 自动移出冷启动快照的活跃认领区；
3. 同锚点 `fact`/`fail` 正确折叠为 `(xN)`，快照严格截断在 `coldStartContextMaxBytes` 内；
4. `board-usage-v1` 与 `board-usage-v2-collab` 均通过双端一致性测试。
- 命令：`cd swarm && tests/run_offline.sh --modules core.test_peer_board_protocol core.test_peer_worker_board_block`

---

### M3：共享集成主干与确定性合入闸门

**涉及文件**：
- 新增 `swarm/peer_swarm/integrator.py`（消费 `board-inspect`、隔离 rebase 并写 `Peer-Source-Sha` trailer、复用 `runner.py` 沙箱测试、CAS 推回 `main`、写 `integrator.jsonl` 与只读 `integration-status.json`、重启扫 `main` trailer 幂等对账；严禁写 Board）
- `swarm/peer_swarm/scheduler.py`（在 `integration.enabled == true` 时托管 Integrator 并在 `stopping` 阶段执行 drain）
- 新增测试：`swarm/tests/core/test_peer_integrator.py`（真实本地临时 bare git repo 夹具 + `pre-receive` hook 校验）

**验收标准**：
1. 2 个无冲突分支并发提交：自动串行 rebase → 沙箱测试通过 → 均合入 `main`，产生 2 条 `merge_ok`（含 `Peer-Source-Sha` 与 `cumulativeUsageSnapshot`）；
2. 1 个冲突分支 + 1 个测试失败分支：均被干净拒绝且不污染 `main` 与后续队列，记录 `merge_conflict` / `merge_fail`；
3. 模拟“`git push main` 成功但写 `integrator.jsonl` 前崩溃”，重启后通过 `Peer-Source-Sha` 幂等对账不重复合入、不误报冲突；
4. 验证命令超时触发进程组强杀，无僵尸子进程残留；bare repo `pre-receive` hook 拦截非 fast-forward 强推。
- 命令：`cd swarm && tests/run_offline.sh --modules core.test_peer_integrator core.test_peer_runner_scheduler`

---

### M4：多后端真实用量、内置治理与本地 Bench 验收

**涉及文件**：
- `swarm/peer_swarm/usage.py`（扩展支持多 Agent 后端真实 token 解析，标注 `exact` / `partial` / `unknown`，解除 `tokens=None` 阻塞）
- `swarm/peer_swarm/controller.py` & `swarm/peer_swarm/scheduler.py`（内置 `role: "tester"` 槽位 prompt 分发、`silence_guard` 单槽位回收换代、`budget_guard` 70%/90%/100% 闸门）
- `swarm/examples/peer-long-horizon-project.example.json`（脱敏示例配置，不含任何私有路径/主机信息）
- 新增测试：`swarm/tests/core/test_peer_long_horizon_governance.py`

**验收标准**：
- **D 级（必须通过）**：多后端 `usage.py` 解析、`tester` 槽位、`silence_guard`、`budget_guard` 单测全绿，且 `tests/run_blast.sh` 无回归；
- **I 级（需单独授权后执行）**：在隔离本地 bare repo / Forgejo 上用确定性 stub Worker 跑通 3 槽位 × 2 代复用 worktree 换代 + 分支合入 + 事后离线重放判分 + 归档读回全链路；
- **L 级（需单独授权后执行）**：按 §6.3 在免 Docker 隔离环境下跑通 Arm A1 / Arm A2 / Arm B 三组对照（如 CommonMark+GFM 或 `jq` 子集），产出双轴 Pareto 曲线与归档证据。
