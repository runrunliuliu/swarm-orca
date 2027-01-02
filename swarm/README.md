# Orca Swarm：使用入口与能力边界

本目录包含原生 Swarm 的启动、续跑、监控和证据辅助工具。它们不是同一套执行器；先按 Run 类型选择入口，
再读取对应操作文档。固定 DAG Supervisor MVP 已于 2026-11-19 退役（见 [退役记录](docs/supervisor.md)），
仓库里不再有该控制器、守护进程或其服务模板。

独立巡检工具：[Release radar](release_radar/README.md) 抓取同类产品更新，准备证据化分析包和
GitHub issue 草稿；默认 dry-run，不启动 Swarm、启用定时器或自动发布。
源码、示例配置和离线测试不等于已部署或已通过实机验收。

## 先找对入口

先定任务与工作区隔离，再按任务特征判断该不该召集、该用哪条入口（含只读讨论与领域适配）：见
[入口选择：任务、讨论、执行路径、领域适配与交付](docs/entry-paths.md)。下表是“入口 → 权威文档”，两表不重复。

主机上还没有控制平面时，先看 [deploy/README.md](deploy/README.md)：`deploy/install.sh` 是新主机唯一该记的命令
（默认只读，`--apply` 才发布并切换指针）。安装代码不需要它，运行 swarm 任务需要。

| 路径 | 入口与用途 | 不能混用的边界 |
| --- | --- | --- |
| 启动凭据（start grant） | [`start-grant-mint / -hand / -state`](docs/design/start-grant.md) 让"启动一个 Run 的授权"由**不执行它的一方**签发：一次 mint 写一条不可改的批准记录，create 与每次 spawn 在服务端事务内校验。 | 实现状态、剩余收口与开关口径只见 [start grant §4](docs/design/start-grant.md#4-开发计划)：`START_GRANT_REQUIRED` 仍为 `false`，所以既有 strict Run 不受它约束；它不改变执行路径的选择（下表两行照旧），也不是"授权内容对不对"的证明。 |
| Strict Coordinator TUI + Operator monitor / scheduler | [启动准备](operator-prepare.md) → [TUI 续跑](coordinator-tui.md) / [monitor](operator-monitor.md)。**S0–S5 握手工具（bootstrap_* / strict-start-* / strict-config-*）已随 [start grant](docs/design/start-grant.md) 删除**；这条路径现在指 Run 建好之后的 TUI 续跑与监控，[strict 握手文档](coordinator-strict-start.md) 只保留作历史。 | monitor 只有显式配置 continuation 才调用 scheduler；观察、消息入队或 Operator 结算都不等于业务完成。 |
| Peer Swarm Runner（D4） | [`peer_runner.py`](peer_runner.py) / [`peer_controller.py`](peer_controller.py)：`orca orchestration peer-launch` 起的受监督 scheduler 用固定 plan 做整队预留与懒创建，每个 Run 一个非 LLM controller；trial 有 evaluator 时 scheduler 在启动阶段注册并逐个 Run 绑定，Worker 侧用 [`peer_evaluator.py`](peer_evaluator.py) 提交候选（协议见 [evaluator](docs/peer-swarm/evaluator.md)）；契约、故障模型与恢复见 [runner](docs/peer-swarm/runner.md)。 | **D 级已实现**（离线断言）；I（隔离原生生命周期）与 L（真实 Agent）NOT_RUN，部署/重启与无人值守 deadline 未验证。不得据此宣称已部署、真实协作或实验结论；归档用 `trial` 键，unknown usage 记 null 而不是 0。 |
| Peer Swarm UI（D6） | Orca 桌面端：新建工作区 **Peer Swarm** 模式（人数 / Board ON-OFF / trial `max_workers` / 时限 / 配置好的 evaluator / 授权摘要）→ 审阅 → 启动（`orchestration.peerLaunch`）；侧边栏 **Runs** 读 `peerStatus` 投影、`runList` 目录、`workerList` 与只读 `boardInspect`，并通过 `peerStop` 停止 trial。 | **D 级已实现 + 一次 I 级接线验证**（真实 headless 渲染与 runtime、真实 `peerLaunch`/`peerStop`，scheduler 是 stub）；没有 Worker/Run/controller/模型调用，L **NOT_RUN**。已知缺口：无 launch 列表 RPC（只看本机收据）、catalogue 不按 trial 过滤、usage 未展示、逐 Run 停止刻意不提供。配置以 Settings 中的 JSON 文档保存，不从任意路径读文件。 |
| 独立 goal-loop driver | [回合续跑器](coordinator-driver.md)，由 `coordinator_launch.py goal-loop` 校验，显式执行后在原 Trae exec PTY/会话串行续跑；可配[指定 Operator 执行器](coordinator-operator.md)。 | 代码拒绝 strict 计划及 `strict-v1` Run；不能作为 strict TUI 的恢复或平台提交回退。 |
| 固定 DAG Supervisor（**已退役**） | 2026-11-19 删除控制器（`engine`）、守护进程（`watchdog`）、服务收尾（`service_finish`）、CLI（`__main__`）、`runit/` 模板以及 `policies.md`/`coordinator-prompt.md`。依据：零生产调用方、模板从未安装、[验收清单](acceptance.md) 的实机项全未勾选。原手册改为[退役记录](docs/supervisor.md)，其中写明 `supervisor/` 只剩被 `swarm_ledger/*` 等 import 的库半边，以及 `startup-safety.md` 那四条离线命令的实现。 | 不可再用 `python3 -m supervisor …`、`supervise`、`coordinator-step/checkpoint`、`cost-import` 或任何 runit 模板；需要固定 DAG 时必须重新实现并重新验收，不能把 `supervisor/config.py` 仍可用当成控制器仍在。 |

部署方须交付角色和阶段控制循环契约，以及自己的自适应并发和模型选择政策，见[部署接入](configuration.md)。
不套用固定 DAG 的“最多两个实施 Worker”等限制；具体 Run 仍受已确认的 `max_workers`、授权和预算约束。
业务角色使用目标仓库已审核的角色 skill，辅助脚本不替代业务 Coordinator。

## Strict TUI 的标准顺序

> **2026-11-13：第 3 步（S0–S5 握手）已删除。** 启动授权改由
> [start grant](docs/design/start-grant.md) 承担：`start-grant-mint` 一次签发，`run-create --grant` 建 Run，
> 每次 `worker-start` 在服务端事务内校验。下面第 3 步与后面提到的 `strict-*` 命令只作历史记录，
> 不再可执行。第 4/5 步（Run 建好后的首派、TUI 续跑、monitor）**仍然是现行路径**。

以下是入口导航，不是可直接执行的启动命令；完整参数、固定引用及失败处理以链接协议为准。

1. **前置材料。** 按[启动准备](operator-prepare.md)固定任务、授权来源、目标 worktree/基线、角色材料和启动计划；
   strict 路径直接消费 `assemble-materials` 的 `final-checklist.json`，不要求再重复运行另一套 `prepare`。
   同时明确 continuation、monitor 与首个 checkpoint 的准备责任，Run 创建后完成真实绑定；不能将这段遗漏到需要续跑时才补。
2. **先有真实 Operator，再启动 Coordinator。** 核验 Operator 会话并固定身份输入。
   `operator_prepare.py native-plan` 与 `coordinator_launch.py strict-native-plan` 复用同一个 `native_plan`：
   检查材料及 plan/workspace 绑定、Operator 身份、runtime 能力、工作区和可执行文件，全部通过才返回原生启动 argv；不自行启动。
   材料可以提前准备，真实 Operator 身份不能由静态材料替代。Coordinator 模型和权限按[显式部署配置](configuration.md)核验，不套给 Operator 会话。
3. ~~**由真实角色完成 strict 握手。**~~ **已删除**：启动授权现在由 [start grant](docs/design/start-grant.md) 的
   `start-grant-mint` → `run-create --grant` 承担，本步骤没有可执行内容。
4. **启动门后创建 Run、首派。** Coordinator 在自身上下文验证 session gate 后创建 Run；首批 Worker 前仍须通过
   [Operator 与 Coordinator 两侧检查](coordinator-startup.md)，核对 Run owner / consumer generation，并用[Worker planner](coordinator-worker-plan.md)生成参数。
   预检不是授权，也不是直接调用原生 `terminal create` 时的全局拦截器。
5. **接入续跑并验证业务转换。** 按 [TUI 协议](coordinator-tui.md)固定 continuation、领域 checkpoint/head 与身份绑定，
   按 [monitor 指引](operator-monitor.md)准备、部署并核验。schema2 monitor 的 sender 是独立原生非 Agent shell，
   不等于前面负责 gate 的 Operator Agent；必须从 sender 自身上下文运行，不能复制身份变量。
   `continuation=null` 时只观察/回传事实，不运行 scheduler。当前 `operator_handoff` 动作有有效结算后，scheduler 可投递幂等审查请求，
   仍须真实 Coordinator 审查并发布新 head，不能把结算回执当作下一动作已经完成。
   monitor 不代替 Coordinator claim、ACK 或判定业务成功。
6. **持续采集与独立收尾。** 按[部署侧用量及归档政策](configuration.md#部署政策与历史材料)在 Run 开始、派发、结算和收尾采集并保存证据；
   完成业务验收、原生结算/ACK/资源释放和归档回读后，才能作对应完成声明。

历史有效不等于现在可发送：scheduler 对精确已结算动作防重；历史合法但不够新鲜的未发送 head 可以等待新 checkpoint，
新发送仍须通过当前身份、turn、mailbox、pin 和发送前校验。失败恢复仅限现有 helper 明确支持、证据与审查齐全的路径，
不能清空 stop/outbox、重放旧 action 或换 Run 绕过阻断。
实现入口：[native plan](coordinator_strict.py)、[start grant](docs/design/start-grant.md)、
[monitor](operator_monitor.py)、[scheduler](coordinator_tui_scheduler.py)、[结果审查与 head 发布](coordinator_tui_workflow.py)。
（`coordinator_strict_request.py` 与 `coordinator_strict_start.py` 已随旧握手删除。）

## 验证状态与标准

- [公开迁移状态](../MIGRATION_STATUS.md)：源码快照与发布验证范围，不是部署或实时 Run 状态。
- [Swarm 测试与验收指南](docs/testing/reliability.md)：当前统一标准，按确定性回归、原生集成和真实 Agent 闭环分层，区分自主运行与原生唤醒组；服务 ready 和局部 PASS 不代替完整核心 suite。
- [专项验收清单](acceptance.md)覆盖固定 DAG、离线自治和经济性；当前 Run 状态及历史证据由部署方私有维护，不随公开代码发布，不能合并成当前版本 PASS。

## 配套参考

| 要查什么 | 文档 |
| --- | --- |
| Council | [Council 专家议事会](docs/design/council.md)与[开发计划](docs/design/council-development-plan.md)介绍动态轮次、创意保护期、局部复核与再发散条件；线级契约见 [council-schema](docs/design/council-schema.md)，宿主规则见 [council host](skills/swarm-orchestration/references/council.md)。`council-v1` 已作为 strict Run 的 `domain_binding.adapter` 接入受监督入口——只读讨论在 Run 内的唯一例外（见[入口选择](docs/entry-paths.md)）；逐阶段验收状态以开发计划为准。覆盖边界：离线契约与受控 TUI/邮筒替身集成回放已覆盖，原生跨专家隔离与真实多专家实机试点（P4）NOT_RUN。 |
| 跨 Project 的任务与工作区模型 | [以任务为中心的工作区设计](docs/design/task-workspaces.md)：一个任务按需绑定多个仓库 worktree，跨入口续做复用，逐仓库交付并联合验收；逻辑任务身份、跨入口路由与多仓库绑定仍为设计理念，任务 sparse 契约 M0–M5 最小版已合入（仅本地宿主），写入硬隔离未实现。契约、阶段状态与对账手册见 [sparse 任务工作区目录](docs/design/sparse-task-workspace/README.md) |
| Auto Evolve 自进化软件 | [产品调研与设计](docs/design/auto-evolve/README.md)与[开发计划](docs/design/auto-evolve/development-plan.md)（提案）涵盖配额准入、影子规划、决策中心、M0–M5 及试点验收。当前单次选题与启动契约见 [auto-evolve 技能](skills/auto-evolve/SKILL.md) |
| Tasks 工作台（任务 → 工作区 → Agent → 用量） | [调研与设计](docs/design/task-workbench/README.md) + [开发计划](docs/design/task-workbench/development-plan.md) + [评审记录](docs/design/task-workbench/discussion-record.md)：把 Tasks 从 provider 列表镜像改成任务视图；含数据链就绪度、三版线框图、用量三态与 `taskRecords` 关系存储草案。**P1（M1，任务详情 `Orca` tab）已实现，范围是 GitHub issue/PR**；P3/P4 未开始。阶段状态只在开发计划 §9 |
| 新建工作区的起步方式（单 Agent / Swarm Coordinator） | [设计方案](docs/design/new-workspace-swarm-launch/README.md)：在新建工作区表单里加一个起始选择，选 Swarm 时把固定模板 + issue 链接 + `max_workers` 作为初始 prompt 并在就绪后提交；**设计稿，未实现**，不改单 agent 路径、不派生 Worker 终端、不读私有 swarm 配置 |
| 启动等待的唤醒（发布 → 检出） | [发布等待设计](docs/design/publication-wait.md)：两个严格启动等待从 250 ms 轮询改为 inotify 提前唤醒 + 常挂轮询兜底；事件只缩短不定义等待，无 inotify 时等于改动前。**已实现并过离线门禁**；同主机实测 252 ms → 3.6 ms、探测 9 → 2 次，跨客户端丢事件率未实测，靠日志观测 |
| 角色间等待（不再 sleep 看屏幕） | [对端等待设计](docs/design/pane-handoff-wait.md)：把“sleep N → 读对对方屏幕”换成三条阻塞等待（mailbox `check --wait` / 文件 inotify / pane 回合边界 `tui-idle`）。**P1–P5 已实现并过离线回归**：`wait_for_events.py` 能区分本机 runtime 的超时空回包与空批，`terminal_idle_wait.py` 的等待时长参数化（调度器仍用 1 s），`wait_pane.py`（须绑定同一次提交的 `turn_started`，否则 `unverifiable`）与 `wait_for_file.py`（inotify 提前唤醒 + deadline 兜底）已可调用，三处入口文档已补两节。**P6 仓库侧已落地**：`sleep_guard.py` 判定表（`sleep>=30s` 与循环内 `sleep` 拒绝，fail-open，改写指向三层等待）+ 离线测试 + [sleep-guard](docs/design/sleep-guard.md)；**运行侧 hook 与 live 对照未执行**，收益口径仍是推算。现场证据为单会话 19 次 sleep / 1554 s；已过两位独立评审（approve-with-changes） |
| 搜索上下文（不许向上递归） | [搜索纪律](docs/design/search-discipline.md)：一条规则“递归搜索只许在自己 worktree 内”，判定表落地为 `search_guard.py`（+ 离线测试）与 `fast_search.py`（带边界、排除与耗时），运行侧 hook 拦 `bash` 并回三条改写；跨 checkout 实测 25 s 未返回，单 checkout 0.07–0.26 s。**已实现、未做 live 验收**（hook 属 agent 运行侧，不进本仓） |
| 已结束 Issue 的事后 Session 复盘 | [复盘 Agent 设计](docs/design/issue-retrospective.md)：面向单个已结束任务，将 `pi` / `codex-ark` / `trae` / `agy` 四类 Session Transcript 归一化为确定性指标与异常切片指针（`issue-facts.json`），再由只读复盘 Skill（`skills/issue-retrospective/`）按证据链诊断系统缺陷与运行效率瓶颈，报告由 `issue_retrospective_report.py` 校验（数字照抄、证据可解析、`not_applied`）；**M1 S1/S2、M2、M3（入口登记 + 首次真实试跑）已实现**；设计稿表的 17 条切片规则中 16 条会发射指针（`abandoned_file_edits` 已实现，三态口径见设计稿 §5.2）；`workspace_trust_stall` 经查证 transcript 中不存在可核验的证据形状，降级为 `completeness.unidentifiable_rules` 声明的「无法识别」，只读不自动应用；**每小时接入的甲段已实现**（`retrospective_automation.py`：候选选择、静默门槛、`--skip-recorded` 幂等、五个结果与 `--precheck` 出口，见设计稿 §9.3），调度侧 automation 的创建与启用仍未实现、需单独授权 |
| strict handoff 的通道、阶段等待与投递者身份（**已删除**） | [handoff 通道设计](docs/design/strict-handoff-channel.md)：mailbox 为默认通道、steering 只在启动 prompt 与人工交互时合法。接收工具 `strict-bootstrap-handoff-accept` 与阶段等待 `strict-bootstrap-wait-stage` **已随握手一起删除**；本文只作历史。身份断言当时就是自洽检查（防误填/防事故，不防冒充） |
| Coordinator 模型、权限与启动适配 | [部署配置](configuration.md)、[公开 JSON 示例](coordinator-model.json)、[Trae exec](trae-coordinator.md) |
| Strict bootstrap 事件协议（**已归档、工具与读取器均已删除**） | [旧协议入口](strict-bootstrap-protocol.md) 只是归档说明：正文已移到部署方的私有归档，仓库内不再保留；`strict-bootstrap-state` 与 `bootstrap_events` 已删除，旧 attempt 不支持读取 |
| 原生派发准备 | [预检](native-preflight.md)、[准备模板](coordinator-preparation.md)、[Worker 白名单](worker-model-candidates.md) / [固定参数](worker-model-profiles.json) |
| 用量与会话证据 | [私有台账接入](configuration.md#部署政策与历史材料)、[宿主签名绑定](session-binding.md)、[runtime 文件绑定](runtime-session-binding.md)、[Worker 预释放用量快照](worker-usage-preserve.md)；不同证明口径不自动互相回退 |
| 变更一览（发布说明） | [docs/release-notes/](docs/release-notes/README.md)：合并进 main 的 PR 按 git 区间由 `generate_release_notes.py` 生成，一条一个 PR，列出层与是否动了 `orca/` 非 renderer 路径；`--check` 在离线回归里防止漂移。**状态只有 `merged`**：`deployed <buildId>` 与验收结论留在部署方私有记录，不由本文件推断 |
| 观察、安全与归档 | [只读 progress watch](progress-watch.md)、[启动与收尾保护](startup-safety.md)、[私有归档接入](configuration.md#部署政策与历史材料) |
| 证据归档目录（命名 / 登记 / 反查） | [交付技能 §5](skills/worktree-delivery/SKILL.md)：`worktree archive` 只写 `isArchived` 布尔，不等于证据归档；目录名由 [`delivery_archive.py`](delivery_archive.py) 机械派生（`issue-<编号>-<slug>`；Peer trial 用 `trial-<id>-<slug>`），一次调用追加 `<archive root>/index.jsonl`（append-only）并返回工作区 comment 值 `archived: <目录> at <时间>`（由调用方写入并读回）；反查只读索引，键为 `--issue` / `--worktree` / `--trial` 三者选一，返回 `archived` / `none` / `unverified` / `unknown` 四态；本次没有证据归档必须显式声明 `none (<理由>)`。**已实现并过离线回归**（issue #109），历史归档目录未迁移 |
| Worker brief 交接字段（工作目录 / 归档 / 私有政策入口 / 可写白名单） | [orchestration 技能 §4](skills/swarm-orchestration/SKILL.md)：模板只承载字段与取值来源，派发时实例化；brief 必须显式写出 working 绝对路径（不可为 none）与 archive 目录（或显式 `none: <理由>`）、版本固定的 private-policy 入口、可写白名单与每个 fix item 的落点，`none: <理由>` 才算声明，空值或裸 `none` 不是。派发前 `brief_check.py` 只校验声明出来的值（exit 2 并指名原因），不推导 fix item 要碰哪些文件，也不构成派发授权。**已实现并过离线回归**（issue #107）；issue #103 语料的 ask 往返归零需要真实 Run 复跑，未做 live 验收 |
| E2E 证据与录制 | [E2E 证据契约](docs/testing/e2e-evidence.md)：交什么证据、PTY lane 的“帧 → 片段”工具 [`e2e_recording.py`](e2e_recording.py)（`preflight` 三级发现 + `encode` 回读事实）、`notCaptured` 的拒绝条件与 GIF 判据 |
| 项目知识入口（模板） | [知识入口](field-guide/index.md)：部署后替换为远端可读路径，并在每个 Task 的 references 中明确提供。原“固定 DAG 角色与操作”一行随该 MVP 退役，`policies.md` 与 `coordinator-prompt.md` 已删除 |
| 强带弱双角色协作（Mentor Mode） | [mentor-mode](skills/mentor-mode/SKILL.md)：单写者 Worker + 只读 Mentor 在同一 worktree、同一轻量 `orchestration` Run 上经 4 个固定检查点（Plan Gate / Milestone / Stuck-Scope Drift / Pre-Delivery）与 2 轮止损协作；角色细则在 [mentor](skills/mentor-mode/references/mentor.md) / [worker](skills/mentor-mode/references/worker.md)。**协议与 skill 层**，复用现有邮箱通道，不新建执行路径；双 TUI 实机闭环未验收，任何 `go` 不授予 commit/合并/部署/重启 |

固定 DAG 的 Trae 逐工作区信任登记随该 MVP 于 2026-11-19 退役（见 [退役记录](docs/supervisor.md)），
不再有对应的 Worker 启动钩子。strict Operator 的精确工作区信任使用
[自己的准备入口](operator-prepare.md#6-已授权的精确-trae-工作区自动信任)，与它无关。

## 离线开发与目录约定

Python helper 使用标准库；台账与离线 guard 工具基线为 Python 3.10+，Trae TOML 信任处理需要 Python 3.11+，
宿主签名绑定另需 OpenSSL 3。目标平台及 provider/runtime 支持范围按各入口适配器核验，不从首页推断兼容性。
从公开仓库的 `swarm/` 目录运行离线回归（不连接 Orca 或启动模型）：

```bash
tests/run_blast.sh --range HEAD~1   # 默认：把 diff 映射成受影响的模块并只跑它们
tests/run_offline.sh                # 全量：跨模块改动、发布前，或 blast 选择为空时
tests/run_offline.sh --fast         # 迭代反馈：跳过文件头 SLOW 列表里的耗时主因
```

`run_blast.sh` 的选择规则写在 `tests/blast_radius.py`：同基名测试、直接 import 该模块的测试、
一跳源码反向依赖，加上显式的 `SHARED_MAP` 策略。定向跑的状态词是 `TARGETED OK`，
**不是** 离线 PASS —— 只有真的跑完全部模块才能那样报。空选择会 `exit 2`，不会静默通过。
其余模式见 `tests/run_offline.sh` 文件头。
支持范围读取的调用方可为定向测试启用[输出预算与原始日志回读](docs/measurement/harness-output.md)。
该脚本固定清除 `SWARM_WORKER_PROFILES` 与 `RSI_CHECKER_TEST_ROOT` 后执行
`PYTHONPATH=.:tests python3 -B -m unittest discover -s tests`；执行测试时退出码即 unittest
退出码，`--list` 与参数错误由脚本自己返回（0 与 2）；不要继承调用方环境里的私有策略路径
（原因见[字段指南](field-guide/index.md)）。

这不替代目标环境测试。`launch_contract` 的离线自检（`supervisor.safety preflight`）见[启动与收尾保护](startup-safety.md)；原先的“固定 DAG 配置检查”命令随该 MVP 退役，见[退役记录](docs/supervisor.md)。

本目录保留脚本、相邻协议及公开示例；`docs/` 存放通用手册和测试标准。
真实配置显式选择；历史、状态、产物与凭据不进入公开版本控制，详见[部署边界](configuration.md)。

## Software development domain

Explicit strict TUI tasks can use the [software-development skill](skills/software-development/SKILL.md)
and [versioned domain schema](docs/design/software-development-schema.md). The domain checker
reuses the existing continuation chain; it does not launch Agents or authenticate execution.
See the [implementation plan](docs/design/software-development-domain-adapter.md) for live
acceptance boundaries. Existing RSI Runs keep their original configuration and pins.

## Council domain

An already-authorized strict TUI Run can host a read-only multi-expert discussion under
`domain_binding.adapter: council-v1` — the single exception to "read-only discussion does not
build a Run" ([entry-paths](docs/entry-paths.md)). The Coordinator hosts; experts are ordinary
Workers on native Task/Dispatch/Mailbox; every settled round lands an immutable checkpoint whose
`terminal` stays `null` until one of the four discussion terminals. The checker
([`council.py`](council.py)) recomputes a consistent receipt over pinned records and grants no
authority; binding requires the full contract and four pinned materials. Contract and host rules:
[council-schema](docs/design/council-schema.md) and
[council host](skills/swarm-orchestration/references/council.md). Coverage boundary: offline
contract tests plus controlled TUI/mailbox-stub replay are covered; native cross-expert
isolation and the real multi-expert pilot (P4) are NOT_RUN.
