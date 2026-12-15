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
The North Star metric is: **Effective improvements gained per human hour invested** (`accepted and un-reverted improvements / human hours`).

#### System Architecture

![Auto Evolve Closed-Loop Architecture](docs/assets/auto-evolve-architecture-en.png)

#### Core Innovations

Most coding agents focus only on *"can the LLM write a patch?"*. Auto Evolve addresses the harder engineering reality: **how to run unattended overnight software evolution safely, verify results rigorously, and protect human developer quotas and attention.**

| Dimension | Conventional Coding Agents | **swarm-orca (Auto Evolve)** |
| :--- | :--- | :--- |
| **North Star Metric** | Line count, issue count, or token burn (easily gamed by trivial refactors). | **Effective improvements per human hour**: Measures whether unattended runs genuinely save human review and rework time. |
| **Quota & Human Coexistence** | Flat monthly budgets that burst and trigger 429 rate-limits during daytime work. | **Multi-window surplus admission + 10m human cooldown**: Monitors 5h/24h/7d windows and pauses immediately if human activity is detected on the same pool. |
| **Decoupled Facts & Anti-Spoofing** | Treats process exit as "done", causing false positives when agents stall or tests silently fail. | **Independent verifiable facts**: Separates *workspace created*, *agent started*, and *turn observed* (`development_started`), requiring HEAD-matched test proof for `ReadyForReview`. |
| **Shadow Planner Benchmarking** | Blindly trusts LLM task planners, introducing planning hallucinations and extra token waste. | **Deterministic FIFO baseline + Shadow Planner A/B eval**: Planner runs read-only in the background and only earns dispatch authority after proving net gain. |
| **Decision Sedimentation** | Repeatedly interrupts humans with identical edge cases or guesses risky product behaviors. | **Decisions Inbox → Explicit Policy**: Structured 30-second decision cards let users resolve blockers once and persist them as reusable, revocable policies. |
| **Rational Launch Decider** | Multi-agent hype—spawns agent swarms for simple tasks, burning tokens on coordination chatter. | **Single-by-default**: Only escalates to a `Swarm` Coordinator when fork-join DAGs, mutually exclusive roles, or cross-repo needs prove critical-path speedup. |

#### Key Architectural Pillars

1. **Decoupled Facts & Evidence-Based Lifecycle**:
   * *Workspace created*, *Agent started*, and *Turn observed* (`development_started`) are treated as three independent verifiable facts. A workspace existing does not imply the agent started; an agent process exiting does not imply the task succeeded.
   * Moving to `ReadyForReview` strictly requires an immutable verification test report matching the latest git commit head.
2. **Quota-Aware Admission & Human Work Preservation**:
   * Multi-window quota tracking (e.g., 5h, 24h, 7d rolling windows).
   * Background autonomous runs only consume surplus capacity and strictly honor user reserve buffers (`userReserve + taskBuffer + inFlight`).
   * **Human Cooldown**: If human input or active interactive agents are detected within the last 10 minutes on the same pool, autonomous refill immediately pauses and waits for at least 2 minutes of continuous quiet.
3. **Atomic Task Ledger & Safe Reconciling**:
   * Uses POSIX `O_EXCL` file locks and hash-chained immutable event logs (`task.json`, `claim.json`, `events/`).
   * In the event of timeouts, transport drops, or crashes, the system transitions to `Reconciling` for read-only state reconciliation rather than blindly retrying or deleting intent records.
4. **Graduated Autonomy (Capped at L2)**:
   * **L0 (Observe)**: Telemetry and candidate discovery.
   * **L1 (Recommend)**: Generate shadow plans and suggestions for human approval.
   * **L2 (Develop - Current Cap)**: Autonomously claim, write code, run verification, and submit for review.
   * **L3/L4 (Deliver/Operate)**: Automated merge, deployment, and operation require separate explicit policies. Auto Evolve cannot unilaterally elevate its own permissions or bypass independent review.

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

#### 核心北极星指标
**用户每投入一小时，软件获得了多少有效改进**（`被接受且未撤销的有效交付数 / 用户投入的人工小时数`）。

#### 架构总览

![Auto Evolve 自进化软件闭环架构图](docs/assets/auto-evolve-architecture-zh.png)

#### 核心创新点

市面上绝大多数 Coding Agent 仍停留在“单次 Prompt 写代码”阶段，而 Auto Evolve 重点解决的是**无人值守条件下如何安全演进、如何不挤占人类配额、如何防止系统“自欺欺人”**的深层工程难题：

| 创新维度 | 传统 Coding Agent / 自动化工作流 | **swarm-orca (Auto Evolve) 的创新解法** |
| :--- | :--- | :--- |
| **北极星度量标准** | 追求代码行数、开单数或 Token 消耗量（极易被无意义的格式重构刷量）。 | **单位人工投入小时的有效改进数**：衡量后台跑完一夜后，人类早晨审查与返工的综合成本是否真正降低。 |
| **多窗口配额与人类避让** | 仅配置月度总预算，容易短时打满限流，导致人类白天开发频繁遭遇 429 阻塞。 | **多窗口盈余准入 + 10 分钟人类避让冷却**：实时校验 5h/24h/7d 滚动窗口；一旦监测到同资源池有人类活动，立即暂停补单并静默冷却。 |
| **四事实解耦与防伪证据链** | 将“进程退出”等同于“任务完成”，频繁出现空工作区或自测失败的假阳性交付。 | **严格事实隔离与强校验**：独立验证*建区*、*起 Agent* 与*捕获交互 Turn*；进入待审（`ReadyForReview`）必须附带当前 commit HEAD 的测试通过证明。 |
| **影子规划与 AB 对照** | 盲目迷信 LLM 全局规划，带来严重的规划幻觉和额外 Token 损耗。 | **确定性队列垫底 + 影子规划（Shadow Planner）**：主路径采用可复现的优先级/FIFO 规则，Planner 在后台只读对比，证明跑赢规则后才放权。 |
| **决策沉淀为显式策略** | 遇到设计分歧反复打断人工，或擅自改动默认行为引入破坏性变更。 | **决策中心（Decisions Inbox）→ 策略沉淀**：结构化卡片聚合同类分歧，用户 30 秒做出一次判断即可沉淀为可复用、可随时撤销的显式策略。 |
| **理性启动形态决策** | 滥用多智能体（Multi-Agent Hype），简单任务也拉起一堆 Agent 互相聊天消耗算力。 | **默认单 Agent，按收益按需升级**：仅当存在分叉-汇合 DAG、权限互斥角色或跨仓需求且论证了关键路径收益时，才升级为 `Swarm` 编排。 |

#### 关键工程设计原则

1. **事实独立性与证据链（Decoupled Facts & Evidence-Based）**：
   * 严格切分事实边界：**工作区创建**、**Agent 创建**、**开发真正开始（上报交互 Turn）** 是三个完全独立的事实。创建成功不等于开始开发，进程退出更不等于任务完成。
   * 进入待审状态（`ReadyForReview`）必须持有**针对当前代码 Head 的完整测试通过凭据**，严防未经自测的变更流入审查环节。
2. **多窗口配额准入与人工优先避让（Quota-Aware Admission）**：
   * 实时感知供应商的多窗口额度限制（如 5 小时、24 小时、7 天滚动窗口），保障人工预留垫片（`userReserve + taskBuffer + inFlight`）。
   * **人工避让冷却**：若检测到同资源池在最近 10 分钟内有人工输入或活跃交互终端，自动暂停后台补单，并在连续静默至少 2 分钟后方可重新核验准入，确保绝不影响白天的正常开发。
3. **原子账本与崩溃安全对账（Atomic Ledger & Reconciling）**：
   * 状态记录在私有目录，基于 `O_EXCL` 文件排他锁和哈希链事件机制，避免多进程重复认领和并发竞态。
   * 发生网络抖动、超时或进程异常时，系统不盲目重试，而是进入 `Reconciling` 只读对账状态，核对实际工作区与终端事实。
4. **分级自治护栏（最高限定 L2）**：
   * **L0（观察）**：仅收集线索与度量指标。
   * **L1（建议）**：提供推荐方案与影子计划供人工决策。
   * **L2（自主开发 - 当前上限）**：在授权范围内领题、编码、测试并提交待审。
   * **L3/L4（自动合并与运维）**：涉及自动合入主分支、发版部署等操作必须单独严格授权。系统绝无自我提权、自我扩权或规避审查的能力。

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
