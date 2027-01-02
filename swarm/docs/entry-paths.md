# 入口选择：任务、讨论、执行路径、领域适配与交付

本文是**路由索引**，不是模式枚举、不是协议、也不授予任何权限。每格的判断条件只用来选入口；
参数、门禁、证据和授权一律以链接文档为准，冲突时以链接文档为唯一来源。

## 1. 先定任务，再选入口

隔离单位和选路起点都是**独立修改任务**，不是 Project、Terminal、消息或 Agent 数量。
完整理念、对象模型与实现状态见[以任务为中心的工作区设计](design/task-workspaces.md)，
这里只取与“选入口”相关的部分：

1. **任意入口先识别任务。** 续做同一任务时读原绑定；入口无可信关联或有多个候选时请用户确认，
   不因名称相同、内容相似或当前目录相同就合并任务。
2. **只读阶段不建工作区。** 讨论、诊断、只读审查直接在现有工作区进行。
3. **目标仓库与入口分离，首次写入前按需隔离。** 先确认目标仓库与授权范围——切换 Project 不等于
   授权修改另一个仓库；新的独立修改任务在首次写入前创建专属 worktree，固定基线与完整 SHA，
   读回实际 ID/路径/分支/HEAD；后续新增需要改的仓库再补建绑定。
4. **一任务可绑多仓库。** 每个仓库各自 worktree，明确文件所有权；一个仓库合并不等于任务完成。
5. **续做复用，交付按仓库、验收按任务。** 补充、修正、重试和恢复沿用原绑定；交付逐仓库走
   [worktree-delivery](../skills/worktree-delivery/SKILL.md)，任务层做跨仓库联合验收。

现状：这五条是**入口约定层**，依赖执行 Agent 遵守，运行时不做检查。代码侧已完成任务 sparse 契约的
M1–M2（固定基线、回执、树级与必需路径校验）、M3 启动门禁（仅本地宿主）、M4 创建失败只读对账与
M5 最小绑定；逻辑任务 ID、跨入口路由、多仓库绑定与写入硬隔离仍未实现，
逐项以[实现状态](design/task-workspaces.md#当前实现状态)为准；契约与运维手册在
[sparse 任务工作区目录](design/sparse-task-workspace/README.md)。

## 2. 决策顺序

任务确定后，按任务特征逐行判断，命中即停，不要叠加：

| 判断条件 | 入口 | 权威文档 | 不能混用 |
| --- | --- | --- | --- |
| 一次检查、一次实验或一份权威文档就能定 | 单 Agent 直接做，不召集 | [讨论协议](../skills/swarm-orchestration/references/discussion.md) §1 | 不需要讨论、不需要 Run |
| 需要独立判断，且逐条升级理由成立（错会被漏、假设要测、更便宜的替代不够） | 只读讨论：panel；仅当已存在互相支持的对立主张才 debate | [讨论协议](../skills/swarm-orchestration/references/discussion.md) | 判定本身不建 Run、不启动 Agent、不需要 worktree 或 `max_workers`；实际召集参与者须另有明确授权，并发/预算按部署策略；结论不授权写/合并/部署。**唯一例外**：已在 strict Run 内授权的 council-v1 受监督讨论（见下行），它不是新入口 |
| 已有授权 strict Run 内需要受监督的只读多专家讨论与可核验收尾记录 | council-v1：同一 Run 挂 `domain_binding.adapter: council-v1`，Coordinator 主持、专家走原生 Task/Dispatch/Mailbox，检查点逐轮落 `terminal: null` 直到四态终局 | [council-schema](design/council-schema.md) + [council host](../skills/swarm-orchestration/references/council.md) | 复用既有 strict 执行路径与两条互斥约束，不新建 Run/调度器；绑定需完整 contract、四份 pinned materials 与一致 checker 回执；讨论结论不授权写/合并/部署/重启，`grants_authority` 恒为 `false`。覆盖边界：离线契约与受控 TUI/邮筒替身集成回放已覆盖；原生跨专家隔离与真实多专家实机试点（P4）NOT_RUN |
| 由 issue 自主开工，需要先定“单 Agent 还是受监督 swarm” | 入口 skill 的固定判定表：`single` / `swarm` / `blocked` | [auto-evolve](../skills/auto-evolve/SKILL.md) | 判定只决定**执行形态**，不授予任何操作：`swarm` 仍需显式 `allows_swarm`、`max_workers`、预算、写范围与 `merge_deploy=false`；需同时写多个仓库（`cross_repo`）因本入口只建一个 worktree 而判 `blocked`；`blocked` 是“当前授权下无合法形态”，不是可重试的失败 |
| 需要无 LLM Coordinator 的并行探索（Peer Swarm） | 两种入口，同一桥（`orchestration.peer.v1`）：CLI `orca orchestration peer-launch --request <file>`，或 Orca 桌面端 **新建工作区 → Peer Swarm → 审阅 → 启动**（主机策略与旧试验文档导入在 Settings → Peer Swarm；执行主机策略只读，旧文档仅作显式导入）；启动后由 `swarm/peer_runner.py` 做整队调度，每个 Run 一个非 LLM controller | [Peer Runner](peer-swarm/runner.md)（Runner）/ [Peer UI 操作与证据](design/peer-swarm-board.md)（哪种状态下 UI 入口可用） | **Runner：D 级已实现**（计划、跨 Run 预留/懒波次、controller 生命周期、收尾顺序与 `trial` 归档的离线断言）。**UI：D 级已实现 + 一次 I 级接线验证**（真实 headless 渲染、IPC、runtime、编排库、真实 `peerLaunch`、受监督 **stub** scheduler、真实 `peerStop`），没有 Worker/Run/controller/模型调用，所以 L **NOT_RUN**；Board 侧只观察到 `board_disabled`。两处都**不等于**已部署、真实协作、无人值守 deadline 或实验结论；它不是 Strict Coordinator 路径的替代或迁移 |
| 要发起 Peer 对照实验（E1：N 人团队 vs best-of-N），先固定预注册 | 暂不建 Run：先填并冻结预注册（计划、评测配置、校准与隔离要求各自 pin 到哈希），再按上一条入口发起 trial | [E1 预注册](peer-swarm/experiment-e1-prereg.md) | 本表与预注册都**不授权**运行：模型/profile、正整数 `max_workers`、预算、期限、隔离层级与归档目录须另行给定；未固定哈希前不得产生对照样本；Tier 1 只能写 cooperative exploratory，小样本不得写成普适结论 |
| 写 Peer 团队的 Worker prompt（Board ON 团队的 Board 使用约定） | 团队臂 `task.prompt` = 原始任务 prompt + 固定块逐字拼接后重算 `promptSha256`；Board OFF 臂只放原始 prompt | [固定 Board 使用块](peer-swarm/worker-board-block.md)（逐字文本与拼接/读回规则）→ [用法核查](peer-swarm/worker-board-usage.md)（Worker 实际被告知什么、缺口表与未核验项） | 该块是预注册允许的唯一 prompt 差异，不得改写/追加或按臂各写一版；它不授权启动 trial，也不证明 Board 会被使用；真实 Agent 层未运行 |
| 需要真实多 Agent 执行、独立监督与跨回合续跑，且要求 strict | start grant 建 Run（`start-grant-mint` → `run-create --grant`）→ Strict Coordinator TUI + Operator monitor / scheduler | [启动凭据](design/start-grant.md) → [启动准备](../operator-prepare.md) → [TUI](../coordinator-tui.md) / [monitor](../operator-monitor.md) | 两条执行路径互斥；一个 Run 固定一条，不得换路径绕过启动门。[strict 握手](../coordinator-strict-start.md) 的 S0–S5 工具**已删除**，只作历史 |
| 只要只读核验、且没有两个不同权限的角色 | 单角色（或直接命令），**不进 strict** | [strict liveness §7](design/strict-bootstrap-liveness.md#7-未决决策需要-owner-拍板本文不代替)（诊断） | strict 对单权限任务是过度武装，这是**入口选择**而不是新门；[start grant](design/start-grant.md) 已实现 M1–M4、M5 未收口（[状态表](design/start-grant.md#4-开发计划)），且 `START_GRANT_REQUIRED` 仍为 `false`，所以未绑定 grant 的 Run 不受它约束，它也不能用来跳过任何现有 gate |
| 单个 worktree 内要"弱模型单写者 + 强模型只读辅导者"全程协作 | mentor-mode：两个 TUI 绑定同一轻量 orchestration Run，走 4 个固定检查点 | [mentor-mode](../skills/mentor-mode/SKILL.md) | 只是**角色协议与 skill 层**，复用现有 `orca orchestration` 邮筒，不新建调度器或执行路径，不替代上面两条互斥执行路径的选择；辅导者零写入靠 `git status` 核验；任何一方的 `go`/check 回执都不授予 commit/合并/部署/重启，交付仍走 [worktree-delivery](../skills/worktree-delivery/SKILL.md) |
| 需要“启动一个 Run 的授权”，且该授权不能由将要执行它的 Agent 自己制造 | 启动凭据（start grant）→ 再走上表任一执行路径 | [start grant](design/start-grant.md) | **M1–M4 已实现、M5 未收口**：一次 mint 写一条不可改的批准记录，`run-create --grant` 与每次 `worker-start` 在服务端事务内校验；但 `START_GRANT_REQUIRED` 仍为 `false`，未绑定 grant 的 strict Run 不会仅因缺 grant 被拒，任何文档不得把这条门写成已强制执行。凭据只向下发，不改变执行路径的选择 |
| 非 strict 的同会话回合续跑 | 独立 goal-loop driver | [回合续跑器](../coordinator-driver.md) | 代码拒绝 strict 计划与 `strict-v1` Run，不能当 strict 的恢复或兜底 |
| 任务 DAG 可预固定、不需要重规划 | **无入口**（固定 DAG Supervisor 已于 2026-11-19 退役） | [退役记录](supervisor.md) | 不能把 `supervisor/config.py` 仍可用当成控制器仍在；该路径的命令、服务和模板均已删除，需重新实现并验收后再加入本表 |
| 需要独立审查、合入、可选部署或清理 | 交付流程 | [worktree-delivery](../skills/worktree-delivery/SKILL.md) | 部署与重启是单独授权动作，不因“合并完成”推导 |
| 已结束的任务需要事后复盘（时间花在哪、值不值、有没有系统缺陷） | 只读复盘：先 facts 再判断 | [issue-retrospective](../skills/issue-retrospective/SKILL.md) + [方法](../skills/issue-retrospective/method.md) | 只读：唯一写入是归档里的 `report.md`/`report.json`；不自动改代码、提示词或门禁，finding 只是给人工立项的建议；会话在执行主机本地，跨主机复盘依赖归档是否存在 |

两条执行路径共用 `max_workers`、独立审查与单写者集成（`max_workers` 在未受 start grant 约束的路径上仍只是
brief / 提示词里的约束：Orca 的 `createRun` 不收这个参数；[start grant](design/start-grant.md) 的 M2 把它变成
服务端计数，且只作用于已绑定 grant 的 Run）；入口说明见
[Swarm README](../README.md) 的“先找对入口”表。

排查 Auto Evolve 的单轮执行时，从符号索引按阶段跳转。冻结简报看 `issue_brief_text`，
完成证据和结算条件分别看 `observe_completion`、`settle_completion`。
Mentor 启动失败时，先看 `launch_mentor_pair` 的异常分支，再看 `send_degraded_worker` 如何补发任务。

## 3. 分层

```text
任务层      独立修改任务的稳定身份与仓库绑定（理念已定，路由/绑定/隔离未实现）
控制平面    本仓库 swarm/ 的协议与 helper + 选定 runtime 的原生能力
                 ├─ 讨论（只读，不建 Run；council-v1 受监督讨论是唯一例外，见 §2 表）
                 └─ 两条互斥执行路径（二选一）
领域适配层  领域入口 skill + 角色 references + 领域 schema/checker + 固定引用
目标工作区  被修改或被实验的仓库 worktree（执行对象）
```

一个任务可依次或并行使用多条入口，但一个 Run 固定**一条**控制路径，最多挂**一个**领域适配；
没有领域适配时按通用协议执行。两点易误读：

- 入口不是任务身份：换 Terminal、Project 或 runtime 不改变任务，也不自动取得该任务的执行所有权。
- 领域适配不是“另一个要开发的仓库”。角色材料既可在本仓库（如
  [software-development](../skills/software-development/SKILL.md)），也可在目标 worktree 的
  隐藏技能目录；差别只是读取位置，不是多一套控制链。

## 4. 领域适配的公开接入点

新增领域适配**通常至少核对**以下接入点；目标仓库更具体的规则、私有部署策略和历史 Run 的
pins 仍以各自固定引用为准，本文不构成穷尽清单：

| 接入点 | 位置 | 要求 |
| --- | --- | --- |
| 领域入口 skill | `swarm/skills/<domain>/SKILL.md` | 一个入口 + 按角色分 `references/`，不复制通用编排正文 |
| 领域契约与检查器 | `swarm/docs/design/<domain>-schema.md` + `<domain>.py` | 只读一致性回执，不认证真实执行、不授予权限 |
| 发现导航 | `AGENTS.md` 的 Skills 表 + `swarm/README.md` 的导航 | 显式读取入口，不宣称任何 harness 自动发现 |
| 固定引用 | 路径 + raw-byte SHA256 pins | 交接与恢复沿用原 pin，不静默替换 |
| 权限声明 | 角色 skill 与回执正文 | 明确写出“不授予 commit/合并/部署/重启/启动 Agent” |

已有实现与验收边界见
[软件开发领域适配计划](design/software-development-domain-adapter.md) §4；跨仓库分发、全局安装和
自动同步不在其范围内。新增入口或领域适配时同时更新本文决策表和 `swarm/README.md` 导航，
只改一处视为未完成。

## 5. 现状口径与误用

- 设计理念、入口约定、源码落地和实机验收是四件事，不能互相推导；分级标准见
  [Swarm 测试与验收指南](testing/reliability.md)。
- 入口依赖 runtime 宣告的能力。能力缺失时不得降级发送新字段、也不得把 legacy 回执当成新契约
  成功；应报告缺口，并按[创建失败的只读对账](design/sparse-task-workspace/reconciliation.md)
  处置残留，不盲目重试或删除现场。
- 讨论结论、领域 checker 回执、启动门通过和 monitor 回传都**不**授权写入、合并、部署或重启；
  它们各自的授权仍须单独取得。
- 本文不记录私有主机、模型/profile、归档路径或真实 Run/Task/Dispatch/terminal ID；需要时以
  部署方的显式配置与固定引用为准。

已知误用，出现任一条即停止该操作：

1. 按 Project、Terminal、消息数量或 Agent 人数划分隔离单位，而不是按独立修改任务。
2. 把讨论结论当成修改许可，直接改代码、开 Run，或在只读阶段先建 worktree。
3. 看到领域 checker 或离线套件 PASS，就绕过 strict 启动门和交付流程直接合入或部署。
4. 沿用旧 Run 或旧任务的路径、模型或 pins 来解释当前状态，而不重新核验。
