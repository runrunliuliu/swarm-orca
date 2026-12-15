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

```mermaid
flowchart TB
    subgraph User["User Governance"]
        Goals["Goals & Direction"] --- Policy["Authorization & Budget"]
        Inbox["Decisions & Reviews Inbox"]
    end

    subgraph Intelligence["Continuous Intelligence"]
        Discovery["Issue Discovery\n(Issues, CI, Logs, Agent Telemetry)"] --> Planner["Shadow Planner\n(Hypothesis & Ranking)"]
        Retro["Retrospective\n(Failure clustering & Analysis)"] --> Discovery
        Retro --> Planner
    end

    subgraph Control["Deterministic Control Plane"]
        Queue["Candidate Queue"] --> Admission["Quota-Aware Admission\n(Multi-window, Human Cooldown)"]
        Ledger["Atomic Ledger & Claims\n(O_EXCL, Task / Attempt)"] --> Admission
        Admission --> Routing["Quota Routing & Ranking"]
        Routing --> Scheduler["Scheduler & Reservation"]
        Scheduler --> Ledger
    end

    subgraph Execution["Sandboxed Execution"]
        Launch["Launch Decider\n(Single vs. Swarm vs. Blocked)"]
        Single["Single Agent Worktree"]
        Team["Swarm Coordinator + Workers"]
        Verify["Deterministic Verification\n(Tests, Evidence, Proof-of-turn)"]
        
        Launch --> Single
        Launch -.Explicit Swarm Auth.-> Team
        Single --> Verify
        Team --> Verify
    end

    Goals --> Queue
    Policy --> Admission
    Queue --> Planner
    Planner -.Shadow Plan Comparison.-> Compare["Cost/Benefit Benchmark"]
    Discovery -.Verified & Approved.-> Queue
    Scheduler --> Launch
    Verify --> Inbox
    Inbox -->|"Re-checked Resume"| Admission
    Verify --> Retro
    Verify --> Compare
```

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

```mermaid
flowchart TB
    subgraph User["用户治理 User Governance"]
        Goals["演进目标与优先级"] --- Policy["授权边界与硬预算"]
        Inbox["决策中心 Decisions & 待审队列 Reviews"]
    end

    subgraph Intelligence["持续规划与洞察 Continuous Intelligence"]
        Discovery["线索发现 Discovery\n(GitHub Issues, CI回归, 日志, Agent报错)"] --> Planner["影子规划器 Shadow Planner\n(生成候选方案与价值评估)"]
        Retro["任务复盘 Retrospective\n(故障聚类与运行瓶颈诊断)"] --> Discovery
        Retro --> Planner
    end

    subgraph Control["确定性控制平面 Deterministic Control Plane"]
        Queue["候选池队列"] --> Admission["配额感知准入 Admission\n(多窗口检查, 人工避让与冷却)"]
        Ledger["原子账本与认领 Ledger\n(POSIX O_EXCL, 不可篡改事件链)"] --> Admission
        Admission --> Routing["配额路由与候选排名 Quota Routing"]
        Routing --> Scheduler["原子认领与资源预留 Scheduler"]
        Scheduler --> Ledger
    end

    subgraph Execution["沙箱开发与验证 Sandboxed Execution"]
        Launch["启动形态决策\n(Single 单Agent / Swarm 多Agent / Blocked)"]
        Single["单 Agent 独立 Worktree"]
        Team["Swarm Coordinator 协作编排"]
        Verify["确定性闭环验收\n(测试用例, Turn交付证明, 证据链)"]
        
        Launch --> Single
        Launch -.显式Swarm授权.-> Team
        Single --> Verify
        Team --> Verify
    end

    Goals --> Queue
    Policy --> Admission
    Queue --> Planner
    Planner -.影子计划对比.-> Compare["收益与规划成本对照基准"]
    Discovery -.核实复现并获准.-> Queue
    Scheduler --> Launch
    Verify --> Inbox
    Inbox -->|"复核事实后恢复"| Admission
    Verify --> Retro
    Verify --> Compare
```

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

* **M0 · 追溯与账本**：确立 Task/Attempt 数据模型与不可变事实证据链。
* **M1 · 只读模拟调度**：建立影子规划器（Shadow Planner），验证智能规划对比 FIFO 队列的净收益。
* **M2 · 单 Agent 自动开发到待审（首轮试点）**：单仓库、单并发、夜间限额执行，聚焦低风险可独立验证的问题。
* **M3–M4 · 主动挖掘与决策中心**：从运行日志与 CI 中主动发现线索，构建跨项目集中决策工作台。
* **M5 · 自我演进闭环**：通过自我开发中的反复痛点指导系统自身的缺陷修复与能力迭代。

---

## License

Repository code and documentation are MIT licensed (see [LICENSE](LICENSE)). The `orca/` snapshot preserves its upstream MIT license ([orca/LICENSE](orca/LICENSE)), with Apache-2.0 dependencies detailed in [NOTICE.md](NOTICE.md).
