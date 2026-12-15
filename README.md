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

### 1. Core Capabilities & Technical Innovations

Most AI coding tools stop at one-shot "prompt-to-PR" interaction. Once pushed into **long-running unattended execution** or **multi-agent parallelism**, they quickly hit real systems problems: exhausted daytime rate limits, duplicate dispatches, silent loops, false completions, and coordination overhead that outweighs the work itself.

`swarm-orca` addresses these failure modes by pairing **Auto Evolve** and **Agent Swarm** under a deterministic control plane that constrains unreliable LLM executors with verifiable engineering guardrails.

#### Pillar 1: Auto Evolve — Controlled Unattended Software Evolution

**Auto Evolve** moves beyond code generation to let software **continuously surface issues, prioritize improvements, implement and verify fixes in isolated sandboxes, and queue them for human review**—under explicit governance policies, budgets, and quota limits, without interfering with daytime human development.

* **Core Metric**: **Effective improvements per human hour** (`accepted and un-reverted improvements / human hours`).

![Auto Evolve Closed-Loop Architecture](docs/assets/auto-evolve-architecture-en.png)

* **Multi-Window Quota Routing & Human Coexistence**: Models `5h`, `1d`, and `7d` rolling provider windows jointly—accounting for bottleneck windows and reset urgency—to absorb expiring idle subscription quota overnight. A hard user reserve buffer plus a **10-minute human-activity cooldown** on shared pools ensures background evolution never starves interactive coding.
* **Deterministic Ledger & Verifiable Evidence Chain**: Prevents duplicate launches with `O_EXCL` atomic claims and a hash-chained event ledger. Separates `workspace_created`, `agent_started`, and `development_started` (turn observed) into independently verified facts, reconciles timeouts read-only (`Reconciling`) instead of blindly retrying, and requires passing tests bound to the exact commit `HEAD` before entering `ReadyForReview`.
* **Deterministic Baseline + Shadow Planner A/B Evaluation**: Scheduling authority is never handed to an LLM on faith. Reproducible priority/FIFO rules drive real dispatch by default while an LLM **Shadow Planner** runs read-only alongside it, earning queue-ordering authority only after proving higher accepted improvements per human hour.
* **L2 Autonomy Cap & Decisions → Reusable Policies**: Unattended execution is capped at **L2** (develop, verify, and submit for review—never self-approve, escalate privileges, or auto-merge). Product or architecture ambiguities pause only the affected task in a structured **Decisions Inbox**; a single human decision can be saved as an explicit, revocable policy for future runs.

#### Pillar 2: Agent Swarm — Governable, Recoverable Multi-Agent Orchestration

* **Single-by-Default Escalation**: Rejects gratuitous multi-agent fan-out. A deterministic launch decider (`single` / `swarm` / `blocked`) keeps straightforward tasks on a single agent, escalating to a swarm only when separated roles (e.g., independent review), fork-join DAGs, or multi-repo boundaries justify the coordination cost.
* **Privilege Separation via Start Grants**: Moves authorization checks from pre-launch paperwork to the server-side transactions where privilege is actually exercised (`run-create --grant` and `worker-start`). With issuer separated from executor, immutable start grants turn concurrency limits (`max_workers`) and repository scope into server-enforced invariants rather than prompt promises.
* **Dual-Mode Swarm Engines**:
  * **Supervised Coordinator Swarm**: Built for high-reliability engineering delivery. Separates business decisions (*Coordinator*), same-session continuation (*Driver*), and privileged actions (*Operator*), using event-driven mailbox and terminal state waits (eliminating `sleep` polling) for crash-recoverable orchestration and single-writer integration.
  * **Peer Swarm (Non-LLM Controller)**: Built for parallel exploration and empirical evaluation. A deterministic scheduler (`peer_runner.py`) dispatches worker waves with an optional shared Board and native support for reproducible controlled trials (e.g., multi-agent team vs. best-of-N).
* **Task-Centric Isolation & Lightweight Verification Base**: Treats each independent modification task—not a terminal or chat session—as the isolation unit bound to dedicated Git worktrees. The control plane is implemented in zero-dependency standard-library Python and backed by a static dependency-mapped offline **Blast Radius** test runner for fast, auditable verification.

#### How `swarm-orca` Differs

| Dimension | Typical Coding Agent | `swarm-orca` (Auto Evolve + Agent Swarm) |
| :--- | :--- | :--- |
| **Execution Loop** | One-shot patch from a single prompt. | Continuous overnight digestion, verification, and review queue measured by **accepted fixes per human hour**. |
| **Quota & Coexistence** | Flat budget cap; background runs burn daytime rate limits. | **Multi-window routing (`5h`/`1d`/`7d`)** + reset urgency + user reserve + **10m human-activity cooldown**. |
| **Reliability & Proof** | Process exit treated as done; blind retry on timeout. | **`O_EXCL` atomic ledger** + read-only `Reconciling` + decoupled launch facts + **`HEAD`-bound test proof**. |
| **Multi-Agent Strategy** | Fixed multi-agent fan-out even for trivial edits. | **Single-by-default**; escalates only on structural proof to **Supervised Coordinator** or **non-LLM Peer Swarm**. |
| **Governance & Control** | Prompt-only limits; LLM guesses design ambiguities. | **Start Grant** server-side checks + **Shadow Planner** benchmark + **Decisions Inbox** persisted as revocable policies. |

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

### 1. 核心能力与技术特色

绝大多数 AI Coding 工具停留在“人发一次 Prompt、Agent 出一份 Patch”的交互范式；一旦走向**长时间无人值守**或**多 Agent 并行协作**，就会迅速暴露出额度失控、重复派单、死循环、虚假完成以及协调成本倒挂等工程难题。

`swarm-orca` 围绕 **Auto Evolve** 与 **Agent Swarm** 两大核心方向，以**确定性系统控制平面**约束不可靠的 LLM 执行者，构建了一套可观测、可恢复、可治理的工程体系。

#### 方向一：Auto Evolve —— 可控的无人值守软件自进化

**Auto Evolve** 的目标不止于“让大模型写代码”，而是让软件系统在用户预设的治理目标、授权边界与预算约束下，**持续发现问题、规划改进、在隔离沙箱中完成编码与验证并交付审查**，同时确保后台演进绝不挤占人类开发者的配额与注意力。

* **核心指标**：**每人工小时的有效改进数**（`被接受且未撤销的有效交付数 / 用户投入的人工小时数`）。

![Auto Evolve 自进化软件闭环架构图](docs/assets/auto-evolve-architecture-zh.png)

* **多周期配额路由与“人机共存”调度**：联合建模多供应商的 `5h / 1d / 7d` 滚动窗口瓶颈与临期重置紧迫度，优先消化即将过期作废的闲置订阅额度；同时硬性保留人类开发预留份额，并引入同池 **10 分钟人工活跃冷却**机制，做到夜间自动推进、白天零干扰。
* **确定性账本与防误判证据链**：以 `O_EXCL` 原子认领与哈希链事件账本杜绝并发重复开工；将「工作区就绪」「Agent 启动」「真实开发回合开始」拆分为独立可核验事实，超时或失联先走只读 `Reconciling` 对账而非盲目重试；进入待审队列（`ReadyForReview`）必须附带与当前 `HEAD` 严格绑定的测试通过证据。
* **确定性基线 + Shadow Planner 对照评估**：拒绝让大模型盲目接管调度权。主链路默认由可复现的优先级/FIFO 规则驱动，LLM **Shadow Planner** 在旁路只读运行并做同窗对照，只有证明能提升“每人工小时有效改进数”，才逐步授予队列排序权。
* **L2 自治边界与“决策沉淀为策略”**：无人值守严格锁定在 **L2**（开发、验证并交审，绝不自我提权或自动合并）。遇到架构或产品分歧时仅挂起当前任务并推送至 **Decisions 收件箱**，人工一次拍板即可固化为作用域明确、随时可撤销的长期策略。

#### 方向二：Agent Swarm —— 可治理、可恢复的异构多智能体编排

* **默认单 Agent，按需升级（Single-by-Default）**：反“为多 Agent 而多 Agent”的堆砌思路。由确定性入口决策器按任务结构判定执行形态（`single / swarm / blocked`），仅当存在独立审查等权限互斥角色、分叉-汇合 DAG 或多仓边界时才拉起 Swarm，避免简单任务被协调开销反噬。
* **权限分离与特权点硬校验（Start Grant）**：打破传统编排中“Agent 既当运动员又当裁判”或仅靠 Prompt 约束并发的局限。通过外部签发的不可变启动凭据（签发者 ≠ 执行者），在 `run-create --grant` 与 `worker-start` 等特权实际发生的服务端事务中，对并发上限（`max_workers`）与仓库范围执行硬校验。
* **双引擎协作架构（监督式交付 × 无 LLM 对等探索）**：
  * **Supervised Coordinator Swarm**：面向高可靠性工程交付，分离业务决策（Coordinator）、会话续跑（Driver）与特权执行（Operator），基于 mailbox 与终端事件驱动替代 `sleep` 轮询，支持中断恢复与单写者安全合入。
  * **Peer Swarm（确定性非 LLM 控制器）**：面向并行方案探索与效果评估，由纯确定性调度器（`peer_runner.py`）按波次管理多 Worker 与可选共享 Board，原生支持可复现的受控对照实验（如多 Agent 团队 vs. best-of-N）。
* **任务级工作区隔离与轻量验证底座**：将隔离边界从“终端/会话”升级为“独立修改任务”，按需绑定专属 Git worktree；控制平面采用零第三方依赖的纯 Python 标准库实现，配合基于静态依赖分析的离线 **Blast Radius** 回归框架，确保编排基础设施本身轻量、可审计、易验证。

#### 与常见 Coding Agent 的核心差异

| 能力维度 | 常见 Coding Agent | `swarm-orca`（Auto Evolve + Agent Swarm） |
| :--- | :--- | :--- |
| **演进模式** | 单次 Prompt 驱动的一锤子补丁。 | 夜间持续消化待办、验证并汇入待审队列，以**每人工小时有效修复数**衡量产出。 |
| **配额与共存** | 单一总预算，后台任务容易打满白天限流。 | **多窗口联合路由（`5h`/`1d`/`7d`）** + 临期紧迫度 + 用户预留 + **10 分钟人工活跃冷却**。 |
| **可靠性与核验** | 进程退出即视为完成；超时盲目重试。 | **`O_EXCL` 原子账本** + 超时只读 `Reconciling` 对账 + 三事实独立核验 + **绑定 `HEAD` 的测试门禁**。 |
| **多 Agent 策略** | 无论任务大小直接扇出多 Agent 群聊。 | **默认单 Agent**；仅在结构性收益成立时升级为 **Supervised Coordinator** 或**无 LLM Peer Swarm**。 |
| **治理与控制** | 依赖 Prompt 软约束；模糊需求由模型擅自拍板。 | **Start Grant** 服务端校验 + **Shadow Planner** 对照评估 + **Decisions 收件箱**沉淀为可撤销策略。 |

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
