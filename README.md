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

### 1. Auto Evolve: Software That Finds and Fixes Its Own Issues

Traditional AI coding tools wait for a human prompt every time. **Auto Evolve** gives software the ability to **continuously improve itself**—surfacing issues, dynamically routing the right agent to solve them, verifying changes in isolation, and queuing ready-to-review work for humans.

* **Core Metric**: Effective improvements per human hour (`accepted and un-reverted improvements / human hours`)

![Auto Evolve Closed-Loop Architecture](docs/assets/auto-evolve-architecture-en.png)

#### How the Evolution Loop Works
1. **Autonomous Issue Discovery**: Continuously gathers and prioritizes candidates from GitHub issues, CI regressions, runtime logs, and past failure retrospectives—instead of waiting for manual prompts.
2. **Dynamic Agent & Quota Routing**: Chooses whether a task needs a single agent or a swarm, then selects the best model/account across providers by modeling `5h`, `1d`, and `7d` rolling quota windows and reset urgency. It prioritizes expiring idle quota while protecting a human reserve buffer (with a 10-minute cooldown whenever human activity is detected on a shared pool).
3. **Isolated Solving & Verified Delivery**: Develops and tests each fix inside a dedicated Git worktree. Changes only enter the human review queue with passing test evidence tied to the exact commit `HEAD`.
4. **Closed-Loop Improvement**: Deterministic priority/FIFO rules drive scheduling by default while an LLM **Shadow Planner** runs read-only alongside it, earning authority only after proving better accepted improvements per human hour. Ambiguous product or architecture questions pause in a **Decisions Inbox**, where a single human answer can be saved as a reusable policy.

> **Why it can run safely in the background:**
> Unattended autonomy is strictly capped at **L2** (develop, verify, and submit for review—never self-approve or auto-merge). Atomic task claims prevent duplicate launches, and timeouts trigger read-only reconciliation rather than blind retries—enforced by code, not prompt promises.

---

### 2. Agent Swarm: Collaboration Modes Matched to the Task

Not every task needs a crowd of agents chatting. `swarm-orca` provides four collaboration modes—from single-agent execution to structured swarms—so coordination overhead matches task complexity:

![Agent Swarm Collaboration Modes & Architecture](docs/assets/agent-swarm-modes-en.png)

| Mode | Best For | How It Works |
| :--- | :--- | :--- |
| **Single Agent** *(Default)* | Clear, scoped fixes and straightforward edits | Runs directly in an isolated worktree with zero multi-agent overhead. |
| **Multi-Perspective Review** *(Panel / Debate)* | Architecture trade-offs, tricky bugs, competing proposals | Convenes independent viewpoints to cross-review or debate (**read-only**, no code changes) and converge on a recommendation. |
| **Supervised Coordinator Swarm** | Complex multi-module delivery requiring decomposition and independent review | Separates **planning (Coordinator)**, **session continuation (Driver)**, and **privileged actions (Operator)** with event-driven handoffs, crash recovery, and single-writer integration. |
| **Peer Swarm** *(Non-LLM Controller)* | Parallel exploration and controlled evaluation | Removes the LLM manager: a deterministic scheduler dispatches waves of peer workers (with an optional shared Board), enabling parallel solution search and reproducible team vs. best-of-N comparisons. |

#### Engineering Foundation for Reliable Swarms
* **Server-Enforced Boundaries**: Externally issued **Start Grants** (`run-create --grant`, separating issuer from executor) enforce concurrency limits (`max_workers`) and repository scope in server-side transactions rather than prompt instructions.
* **Event-Driven & Recoverable**: Mailbox and terminal state events replace `sleep` polling, allowing runs to pause, reconcile, and resume cleanly.
* **Task-Centric Isolation**: Every independent modification task binds to its own Git worktree so parallel agents never clobber each other.

---

### 3. Comparison & Autonomy Boundaries

| Dimension | Typical Coding Agent | `swarm-orca` |
| :--- | :--- | :--- |
| **Workflow** | One-shot patch from a manual prompt | Continuously discovers issues, routes agents to fix them, and delivers verified review queues |
| **Multi-Agent Model** | Fixed fan-out regardless of task size | Single-agent by default; scales to **Panel/Debate**, **Supervised Coordinator**, or **Peer Swarm** |
| **Quota & Coexistence** | Background jobs exhaust daytime limits | Multi-window quota routing (`5h`/`1d`/`7d`) + user reserve + human-activity cooldown |
| **Reliability** | Process exit treated as done; blind retries | Atomic claims + read-only timeout reconciliation + `HEAD`-bound test gates |
| **Human Decisions** | Model guesses on ambiguous requirements | Ambiguities pause in **Decisions Inbox** and persist as revocable policies |

#### Graduated Autonomy Levels

| Level | Scope | Policy |
| :--- | :--- | :--- |
| **L0 Observe** | Telemetry & issue discovery | Default for self-evolution rules |
| **L1 Recommend** | Shadow planning & risk review | Required for new features, schema/architecture, migrations |
| **L2 Develop *(Cap)*** | Claim issue, implement, verify, open review | Current ceiling for unattended execution |
| **L3 / L4 Deliver & Operate** | Merge, release, monitor, rollback | Requires separate explicit authorization; never self-granted |

---

### 4. Repository Layout & Two-Layer Contract

| Layer | Path | Origin & Description |
| :--- | :--- | :--- |
| **Orca** | `orca/` | Reviewed snapshot of upstream `v1.4.219`, permanently forked. Provides terminal emulator, workspace runtime, RPC server, and agent quota routing. |
| **Swarm** | `swarm/` | Standard-library Python orchestration engine, task-centric worktree isolation, dispatch monitors, skills, and Auto Evolve lifecycle tools. |

---

### 5. Quick Start & Verification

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

### 6. Milestones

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

### 1. Auto Evolve：让软件自己发现并解决问题

传统的 AI 编程工具需要人逐条派活；**Auto Evolve** 的目标是让软件具备**持续自我进化**的能力——自己发现问题、动态调配最合适的 Agent 解决它、验证无误后再交给人类审查。

* **核心指标**：每人工小时的有效改进数（`被接受且未撤销的有效交付数 / 用户投入的人工小时数`）

![Auto Evolve 自进化软件闭环架构图](docs/assets/auto-evolve-architecture-zh.png)

#### 进化闭环如何运转
1. **自主发现问题**：持续从 GitHub Issues、CI 回归、运行日志与历史复盘中发掘高价值待办，而不是被动等人提需求。
2. **动态调度 Agent 与配额**：根据任务复杂度决定派单 Agent 还是拉起 Swarm，并结合多供应商的 `5h / 1d / 7d` 配额窗口与临期重置情况，动态选择最合适的模型与账号——优先消化即将过期的闲置额度，同时保留人类开发份额（同池检测到人工活跃自动冷却 10 分钟）。
3. **隔离解决与验证交审**：在独立的 Git worktree 中自主编码与自测，只有附带当前提交（`HEAD`）测试通过证据的改动才会进入待审队列。
4. **越用越准的反馈闭环**：主调度默认由确定性规则托底，LLM 影子规划器（Shadow Planner）在旁路对照评估，证明确实提升有效产出后才逐步放权；遇到拿不准的产品或架构分歧时放入 **Decisions 收件箱**，人工拍板一次即可沉淀为长期策略。

> **为什么能放心在后台运行？**
> 自治权限严格锁定在 **L2**（只开发、验证并交审，绝不自动合并或自我提权）；底层通过原子认领防重复开工、超时只读对账替代盲目重试，用确定性程序护栏兜底，而不是靠提示词承诺。

---

### 2. Agent Swarm：按任务匹配的多种协作模式

并不是所有任务都需要“拉一群 Agent 群聊”。`swarm-orca` 提供从轻量到重型的四种协作模式，按任务结构按需选用：

![Agent Swarm 协作模式与编排架构](docs/assets/agent-swarm-modes-zh.png)

| 协作模式 | 适用场景 | 运作方式 |
| :--- | :--- | :--- |
| **单 Agent 直连** *(默认)* | 需求清晰、范围单一的修复与改动 | 直接在独立 worktree 中完成，避免无意义的协调开销。 |
| **多视角评审（Panel / Debate）** | 架构选型、疑难诊断、方案存在明显分歧 | 召集多个独立视角交叉评估或辩论，**只读不改代码**，快速收敛结论。 |
| **监督式编排（Supervised Coordinator）** | 复杂跨模块交付、需严格拆解与独立审查 | 分离**统筹决策（Coordinator）**、**会话续跑（Driver）**与**特权执行（Operator）**，事件驱动协作，支持中断恢复与单写者合入。 |
| **对等并行（Peer Swarm）** | 开放式多方案探索、效果对照实验 | 去掉大模型“包工头”，由确定性调度器按波次拉起多个同级 Worker 并行探索（可选共享信息板 Board），支持可复现的团队 vs. best-of-N 对照。 |

#### 支撑多 Agent 稳定落地的工程底座
* **权限与并发硬约束**：通过外部签发的启动凭据（Start Grant，`run-create --grant`，签发者 ≠ 执行者），在服务端事务中校验并发上限（`max_workers`）与仓库边界，而不是靠 Prompt 软约束。
* **事件驱动与可恢复**：基于消息信箱与终端状态事件推进交接（告别 `sleep` 轮询），任务中断后可对账续跑。
* **任务级工作区隔离**：以独立修改任务为单位绑定专属 Git worktree，多 Agent 并行互不污染。

---

### 3. 核心对比与自治边界

| 能力维度 | 常见 Coding Agent | `swarm-orca` |
| :--- | :--- | :--- |
| **工作方式** | 单次 Prompt 驱动的一锤子补丁 | 持续发现 Issue、动态派单解决、验证后统一交审 |
| **多 Agent 协作** | 固定模式强行扇出群聊 | 默认单 Agent，按需切换**多视角评审 / 监督式编排 / 对等并行** |
| **配额与共存** | 后台容易打满白天限流 | 多窗口配额路由（`5h`/`1d`/`7d`）+ 用户预留 + 人工活跃自动冷却 |
| **可靠性保障** | 进程退出即完成、超时盲目重试 | 原子认领 + 超时只读对账 + 绑定 `HEAD` 的测试门禁 |
| **人工介入方式** | 模糊需求由模型擅自拍板 | 分歧暂停在 **Decisions 收件箱**，人工决策一次沉淀为策略 |

#### 分级自治边界

| 等级 | 权限范围 | 约束策略 |
| :--- | :--- | :--- |
| **L0 Observe** | 运行观测与问题发现 | 自进化规则本身的默认边界 |
| **L1 Recommend** | 影子规划与方案建议 | 适用于新功能、核心架构与数据迁移 |
| **L2 Develop（当前上限）** | 领题、隔离开发、测试验证并交审 | 无人值守自动执行的最高边界 |
| **L3 / L4 Deliver & Operate** | 自动合并、发布、监控与回滚 | 必须单独显式授权；系统绝不能自我提权 |

---

### 4. 仓库布局与双层契约

| 层次 | 路径 | 来源与定位 |
| :--- | :--- | :--- |
| **Orca** | `orca/` | 永久分叉的上游 `v1.4.219` 快照。提供终端模拟器、工作区运行时、RPC 守护进程以及供应商配额路由模块。 |
| **Swarm** | `swarm/` | 纯 Python 标准库实现的 Swarm 编排层、工作区隔离调度、部署监控、技能库（Skills）以及 Auto Evolve 生命周期工具。 |

---

### 5. 快速上手与验证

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

### 6. 实施里程碑

> **当前进度：** **M0–M2 的实现单元已落地并具备离线回归覆盖** —— 任务账本、配额感知规划、单写者调度（认领与熔断恢复）、验收证据门禁、操作 CLI 与晨报（AE-01–AE-11 及 AE-15）。**无人值守夜间试点与真实在线验收尚未执行**，因此这些能力属于「已实现、未做实机验收」。**M3–M5 仍为设计提案。**

* **M0 · 追溯与账本**：确立 Task/Attempt 数据模型与不可变事实证据链。
* **M1 · 只读模拟调度**：建立影子规划器（Shadow Planner），验证智能规划对比 FIFO 队列的净收益。
* **M2 · 单 Agent 自动开发到待审（首轮试点）**：单仓库、单并发、夜间限额执行，聚焦低风险可独立验证的问题。
* **M3–M4 · 主动挖掘与决策中心**：从运行日志与 CI 中主动发现线索，构建跨项目集中决策工作台。
* **M5 · 自我演进闭环**：通过自我开发中的反复痛点指导系统自身的缺陷修复与能力迭代。

---

## License

Repository code and documentation are MIT licensed (see [LICENSE](LICENSE)). The `orca/` snapshot preserves its upstream MIT license ([orca/LICENSE](orca/LICENSE)), with Apache-2.0 dependencies detailed in [NOTICE.md](NOTICE.md).
