# swarm-orca

<p align="center">
  <b>Autonomous Software Evolution & Swarm Orchestration Engine</b>
  <br>
  <a href="#english">English</a> • <a href="#中文">简体中文</a>
</p>

---

<a name="english"></a>
## English

`swarm-orca` is an industrial-grade autonomous software engineering and multi-agent coordination platform. It couples a permanently forked [Orca](orca/) runtime/TUI engine with reusable, deterministic [Swarm](swarm/) orchestration tools, task-centric workspace isolation, and the **Auto Evolve** self-improving software architecture.

---

### 1. Auto Evolve: Autonomous Software Evolution

The core vision of **Auto Evolve** is not merely "generating code with LLMs", but enabling software to **autonomously detect issues, plan improvements, implement and verify changes in isolated sandboxes, and submit them for review** under user-defined policies, budgets, and quota constraints without interfering with human development.

#### Core Metric
The main measure is **effective improvements per hour of human work** (`accepted and un-reverted improvements / human hours`).

#### System Architecture

![Auto Evolve Closed-Loop Architecture](docs/assets/auto-evolve-architecture-en.png)

#### Key Innovations: Auto Software Evolution & Agent Swarm

`swarm-orca` moves beyond one-shot "prompt-to-PR" coding bots by combining **unattended Auto Software Evolution** with **bounded Agent Swarm orchestration** under deterministic system guardrails:

1. **Closed-Loop Auto Software Evolution (Capped at L2 Autonomy)**
   * Continuously turns GitHub issues, CI regressions, runtime logs, and agent failure telemetry into prioritized backlog items, developing and verifying fixes overnight inside isolated Git worktrees for morning human review.
   * **Code-enforced safety, not prompt promises**: An atomic task ledger (`O_EXCL` claim locks + hash-chained events) prevents duplicate launches; `workspace_created`, `agent_started`, and `development_started` (turn observed) are verified independently; and `ReadyForReview` strictly requires passing tests on the exact commit `HEAD`. The system can fix its own recurring bugs under L2 boundaries, but cannot self-approve, raise its own permissions, or auto-merge.
2. **Quota-Aware Multi-Window Scheduling & Human Coexistence**
   * Evaluates `5h`, `24h`, and `7d` rolling provider windows together, protects a user reserve buffer, prioritizes expiring quota, and enforces a **10-minute human-activity cooldown** on shared pools so background evolution never starves interactive coding.
3. **Shadow Planner Benchmarked Against a Deterministic Baseline**
   * Priority/FIFO rules control real dispatch by default. An LLM **Shadow Planner** runs read-only alongside it and only earns scheduling authority after proving better accepted-fixes-per-human-hour than the rule baseline.
4. **Dual-Mode Agent Swarm: Cost-Justified Escalation**
   * **Single-by-default**: A deterministic launch decider (`single` / `swarm` / `blocked`) avoids spawning multi-agent swarms for simple fixes, escalating only when parallel roles, fork-join DAGs, or multi-repo boundaries justify coordination cost.
   * **Two complementary Swarm engines**:
     * *Supervised Coordinator Swarm*: Externally signed `start-grant` authorization, bounded `max_workers`, event-driven mailbox/pane waits (eliminating sleep-polling), and single-writer integration.
     * *Peer Swarm (Non-LLM Controller)*: A deterministic scheduler (`peer_runner.py`) dispatching parallel worker waves with an optional shared Board and reproducible `E1` controlled trials (team vs. best-of-N).
5. **Human Decisions → Reusable Policies**
   * Blocking product or architecture questions route to a structured **Decisions Inbox** without halting unrelated tasks; one human answer can be saved as an explicit, revocable policy for future runs.

| Capability | Typical Coding Agent | swarm-orca (Auto Evolve + Agent Swarm) |
| :--- | :--- | :--- |
| **Evolution Loop** | One-shot patch from a single user prompt. | Continuous overnight issue digestion, verification, and morning review queue measured by **accepted fixes per human hour**. |
| **Multi-Agent Swarm** | Fixed multi-agent fan-out even for trivial edits. | **Single-by-default**; escalates on DAG/role proof to either a **Supervised Coordinator** or a **non-LLM Peer Swarm**. |
| **Quota & Coexistence** | Flat monthly cap; background jobs exhaust daytime rate limits. | **Multi-window admission (`5h`/`24h`/`7d`)** + user reserve + **10m human-activity cooldown** on shared pools. |
| **Reliability & Verification** | Process exit treated as completion; duplicate retries on timeout. | **Atomic `O_EXCL` ledger** + read-only `Reconciling` + decoupled launch facts + `HEAD`-matched test proof before `ReadyForReview`. |
| **Planning & Control** | LLM freely picks tasks and guesses design ambiguities. | **Deterministic FIFO + Shadow Planner A/B eval**; design ambiguities pause in **Decisions Inbox** and persist as policies. |

#### Graduated Autonomy Levels

| Level | Scope | Policy |
| :--- | :--- | :--- |
| **L0 Observe** | Telemetry & issue discovery | Default for self-evolution rules |
| **L1 Recommend** | Shadow planning & risk review | Required for new features, schema/architecture, migrations |
| **L2 Develop *(Cap)*** | Claim issue, implement, verify, open review | Current ceiling for unattended execution |
| **L3 / L4 Deliver & Operate** | Merge, release, monitor, rollback | Requires separate explicit authorization; never self-granted |

---

### 2. Repository Layout & Two-Layer Contract

| Layer | Path | Origin & Description |
| :--- | :--- | :--- |
| **Orca** | `orca/` | Reviewed snapshot of upstream `v1.4.219`, permanently forked. Provides terminal emulator, workspace runtime, RPC server, and agent quota routing. |
| **Swarm** | `swarm/` | Standard-library Python orchestration engine, task-centric worktree isolation, dispatch monitors, skills, and Auto Evolve lifecycle tools. |

---

### 3. Quick Start & Verification

#### Host Precondition Check
Installing or cloning this repository does not mutate any host state. Verify whether the host satisfies swarm control plane prerequisites:

```bash
# Read-only plan / pre-check (exits 0 if converged, 3 if pending changes)
swarm/deploy/install.sh --source-root /path/to/workspace

# Apply deployment (publishes artifact, updates symlinks, links skills)
swarm/deploy/install.sh --source-root /path/to/workspace --apply
```

#### Offline Regression Testing (Blast Radius)
Run targeted regression tests mapped directly to changed files without requiring live LLM calls:

```bash
cd swarm
tests/run_blast.sh --range HEAD~1   # Targeted: only tests impacted by diff
tests/run_offline.sh --fast         # Fast suite skipping long wall-time tests
tests/run_offline.sh                # Full deterministic regression suite
```

---

### 4. Milestones

> **Current status:** The **M0–M2 building blocks are implemented with offline regression coverage** — task ledger, quota-aware planning, single-writer scheduler with claims/breakers, evaluation gates, and the operator CLI (AE-01–AE-11, plus AE-15). The unattended overnight pilot and **live acceptance have not yet been run**, so treat these as implemented-but-not-live-validated. **M3–M5 remain design proposals.**

* **M0**: Immutable Task Ledger & Verifiable Lifecycle Evidence.
* **M1**: Read-only Simulation & Shadow Planning.
* **M2**: Single-Agent Autonomous Development to Review Queue (Initial Pilot).
* **M3–M4**: Automated Issue Discovery & Unified Cross-Project Decision Center.
* **M5**: Continuous Self-Improvement Closed Loop (Addressing recurring operational friction).

---

<a name="中文"></a>
## 中文

`swarm-orca` 是一个面向自治软件工程与多智能体协作的基础设施平台。它将深度定制且永久分叉的 [Orca](orca/) 运行时与终端内核，与可复用、确定性的 [Swarm](swarm/) 编排引擎、以任务为中心的工作区隔离模型以及 **Auto Evolve（自进化软件）** 体系有机结合。

---

### 1. Auto Evolve：自进化软件核心概念

**Auto Evolve** 的核心愿景不仅是“让大模型生成代码”，而是探索**如何让软件系统在用户预设的治理目标、授权边界与预算限制下，自主发现自身缺陷、规划改进路线、在物理隔离的沙箱中完成编码和验证，并交付审查**，同时确保后台自动化工作绝不挤占人类开发者的资源与注意力。

#### 核心指标
**每人工小时的有效改进数**（`被接受且未撤销的有效交付数 / 用户投入的人工小时数`）。

#### 架构总览

![Auto Evolve 自进化软件闭环架构图](docs/assets/auto-evolve-architecture-zh.png)

#### 核心创新：自进化软件（Auto Evolve）与 Agent Swarm

`swarm-orca` 不止步于“单次 Prompt 生成 PR”，而是将**无人值守的软件自进化闭环**与**受控的 Agent Swarm 编排**结合起来，用确定性工程护栏约束不可靠的 LLM 执行者：

1. **闭环自进化软件（自治上限锁定在 L2）**
   * 持续从 GitHub Issues、CI 回归、运行日志与 Agent 报错信号中整理高价值候选，夜间在物理隔离的 Git worktree 中自主开发、自测，并提交早晨审查队列。
   * **用代码而非提示词约束安全边界**：通过 `O_EXCL` 排他锁与哈希链事件账本防止并发重复开工；独立核验 `workspace_created`、`agent_started` 与 `development_started`（捕获到 turn）三个事实；进入 `ReadyForReview` 必须绑定当前 commit `HEAD` 的测试通过证据。系统可以在 L2 权限内修复自身复现故障，但无法自我审批、提权或自动合并。
2. **多窗口配额准入与人类开发共存**
   * 同时检查 `5h` / `24h` / `7d` 多个滚动额度窗口，严格保留用户预留份额并优先消耗临近重置的余量；一旦检测到同资源池近 10 分钟内有人工交互，立即暂停后台补单，确保绝不抢占白天正常开发额度。
3. **确定性基线 + Shadow Planner 对照评估**
   * 默认由可复现的优先级/FIFO 规则负责实际调度；LLM **Shadow Planner** 在旁路只读运行并与规则队列做同窗对比，只有在实际证明能提升“每人工小时有效修复数”后，才逐步获得队列排序权。
4. **双模式 Agent Swarm 编排（按收益按需升级）**
   * **默认单 Agent**：由确定性启动决策器（`single` / `swarm` / `blocked`）把关，简单任务绝不盲目拉起多 Agent 闲聊；仅当存在权限互斥角色（如独立审查）、分叉-汇合 DAG 或多仓边界时才升级为 Swarm。
   * **两套互补的 Swarm 执行引擎**：
     * *Strict Coordinator Swarm*：由外部签发 `start-grant` 授权、严格限制 `max_workers`、基于 mailbox 与终端事件驱动交接（替代 `sleep` 轮询），保持单写者合入。
     * *Peer Swarm（无 LLM 控制器）*：确定性调度器（`peer_runner.py`）按波次并发派发 Worker，支持可选共享 Board 及可复现的 `E1` 对照试验（多 Agent 团队 vs. best-of-N）。
5. **人工决策转显式策略**
   * 阻塞单个任务的产品或架构分歧汇总至 **Decisions 收件箱**（不影响其他独立任务继续推进）；人工只需回答一次，即可保存为作用域明确且随时可撤销的显式策略。

| 能力维度 | 常见 Coding Agent | swarm-orca（Auto Evolve + Agent Swarm） |
| :--- | :--- | :--- |
| **演进模式** | 单次 Prompt 驱动的一锤子补丁。 | 夜间持续消化待办、验证并汇入待审队列，以**每人工小时被接受修复数**衡量有效产出。 |
| **多 Agent 协作** | 无论任务大小直接扇出多 Agent 群聊。 | **默认单 Agent**；仅在 DAG/角色互斥成立时按需升级为 **Supervised Coordinator** 或**无 LLM Peer Swarm**。 |
| **配额与共存** | 单一月度总预算，后台容易打满白天限流。 | **多窗口联合准入（`5h`/`24h`/`7d`）** + 用户预留 + 同池 **10 分钟人类活动暂停冷却**。 |
| **可靠性与核验** | 进程退出即视为完成；超时盲目重试。 | **原子 `O_EXCL` 账本** + 超时只读 `Reconciling` 对账 + 三事实独立核验 + 绑定 `HEAD` 的测试门禁。 |
| **规划与治理** | LLM 自主挑题并对模糊需求擅自拍板。 | **确定性 FIFO + Shadow Planner 对照评估**；设计分歧暂停在 **Decisions 收件箱**并可保存为策略。 |

#### 分级自治边界

| 等级 | 权限范围 | 约束策略 |
| :--- | :--- | :--- |
| **L0 Observe** | 运行观测与问题发现 | 自进化规则本身的默认边界 |
| **L1 Recommend** | 影子规划与方案建议 | 适用于新功能、核心架构与数据迁移 |
| **L2 Develop（当前上限）** | 领题、隔离开发、测试验证并交审 | 无人值守自动执行的最高边界 |
| **L3 / L4 Deliver & Operate** | 自动合并、发布、监控与回滚 | 必须单独显式授权；系统绝不能自我提权 |

---

### 2. 仓库布局与双层契约

| 层次 | 路径 | 来源与定位 |
| :--- | :--- | :--- |
| **Orca** | `orca/` | 永久分叉的上游 `v1.4.219` 快照。提供终端模拟器、工作区运行时、RPC 守护进程以及供应商配额路由模块。 |
| **Swarm** | `swarm/` | 纯 Python 标准库实现的 Swarm 编排层、工作区隔离调度、部署监控、技能库（Skills）以及 Auto Evolve 生命周期工具。 |

---

### 3. 快速上手与验证

#### 主机环境预检
克隆本仓库不会对系统全局环境做任何隐式修改。在新主机上执行只读检查确认就绪状态：

```bash
# 只读预检规划（0 表示环境收敛就绪，3 表示有待部署项）
swarm/deploy/install.sh --source-root /path/to/workspace

# 确认部署（发布控制平面产物，链接技能与环境指针）
swarm/deploy/install.sh --source-root /path/to/workspace --apply
```

#### 离线回归测试（Blast Radius 影响面判定）
针对代码改动进行确定性回归，无需依赖外部大模型或真实网络调用：

```bash
cd swarm
tests/run_blast.sh --range HEAD~1   # 影响面分析：仅运行 diff 涉及的关联测试模块
tests/run_offline.sh --fast         # 快速测试套件（跳过高耗时模块）
tests/run_offline.sh                # 全量确定性测试套件
```

---

### 4. 实施里程碑

> **当前进度：** **M0–M2 的实现单元已落地并具备离线回归覆盖** —— 任务账本、配额感知规划、单写者调度（认领与熔断恢复）、验收证据门禁、操作 CLI 与晨报（AE-01–AE-11 及 AE-15）。**无人值守夜间试点与真实在线验收尚未执行**，因此这些能力属于「已实现、未做实机验收」。**M3–M5 仍为设计提案。**

* **M0 · 追溯与账本**：确立 Task/Attempt 数据模型与不可变事实证据链。
* **M1 · 只读模拟调度**：建立影子规划器（Shadow Planner），验证智能规划对比 FIFO 队列的净收益。
* **M2 · 单 Agent 自动开发到待审（首轮试点）**：单仓库、单并发、夜间限额执行，聚焦低风险可独立验证的问题。
* **M3–M4 · 主动挖掘与决策中心**：从运行日志与 CI 中主动发现线索，构建跨项目集中决策工作台。
* **M5 · 自我演进闭环**：通过自我开发中的反复痛点指导系统自身的缺陷修复与能力迭代。

---

## License

Repository code and documentation are MIT licensed (see [LICENSE](LICENSE)). The `orca/` snapshot preserves its upstream MIT license ([orca/LICENSE](orca/LICENSE)), with Apache-2.0 dependencies detailed in [NOTICE.md](NOTICE.md).
