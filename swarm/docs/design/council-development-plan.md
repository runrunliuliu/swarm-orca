# Council 开发计划

**状态为待实施。** 依据 [Council 设计](council.md)，源码核对基线为 `925b4594`。本计划只描述拟议改动。现行行为以[入口判定](../entry-paths.md)和[讨论协议](../../skills/swarm-orchestration/references/discussion.md)为准。

## 交付目标与边界

先用一个 4 人 Standard 案例跑通“独立初稿 → 多源组合 → 反例 → 修订 → 两人独立复核 → 决策记录”。沿用严格 TUI 的 Coordinator 主持、Worker 参与、原生 Task 和 Mailbox 传递工作。十个阶段是讨论步骤，无需十种任务类型。一个议题可跨多轮，默认在同一 Run 内推进。

优先增加**一份领域契约（`docs/design/council-schema.md`）、一个只读检查器（`council.py`）和一套固定引用的主持指引（`skills/swarm-orchestration/references/council.md`）**。首版不新增调度器、数据库、常驻进程、原生消息类型或桌面入口。先验证讨论价值，再决定是否做演化图 UI、Deep 分组和自动实验。

**对齐只读讨论与受监督 Run 边界。** 现行[入口判定](../entry-paths.md)将普通 panel / debate 定为“只读讨论、不建 Run、不进 strict”。Council 作为显式受监督例外：借用 Strict TUI 控制链创建 `strict-v1` Run 承载多轮议事（仍须独立启动凭据与授权），但业务仓库全程只读，`observation.roots` 与运行证据仅写入已授权的独立证据目录；讨论结论与领域回执均不自动授予业务仓写入、合并或部署权限。

## 复用清单

| 现有实现 | 直接复用 | Council 需要补的部分 |
| --- | --- | --- |
| [编排入口](../../skills/swarm-orchestration/SKILL.md)、[讨论协议](../../skills/swarm-orchestration/references/discussion.md)、[主持循环](../../skills/swarm-orchestration/references/coordinator-loop.md) | 准入、四维独立性记录、决策权、八项记录、四种终局、重开记账 | 在同一协议内区分 Council 动态往返和主动再发散。新增 `references/council.md`，与上述三份既有文件共同组成 `domain_binding.materials` 的固定 SHA256 pins，不新增全局顶层技能。 |
| [启动契约](../../coordinator_startup.py)、[领域选择](../../coordinator_domain.py) | 复用启动时绑定、handoff 一致性、固定适配器选择 | 当前 `coordinator_domain.py` 仅接受 `software-development-v1`，`coordinator_startup.py` 也绕过分派直接调用 `software_development.validate_binding` 并硬编码 `software_*` 错误码。两处同步接入 `council-v1` 静态分派，保留旧 RSI 和软件路径，未知值仍拒绝。 |
| [软件开发检查器](../../software_development.py)、[通用 I/O](../../coordinator_io.py) | 借用 `validate_binding` / `check` 的接口形状，复用 `scoped_refs`、`pinned`、`parse`、`canonical`、`publish_new` | 新增 `docs/design/council-schema.md` 与 `council.py`，校验 `checker / materials / reads` pins、讨论事实与证据引用。软件领域的代码基线、集成及归档要求不套给只读讨论。 |
| [准备](../../coordinator_tui_prepare.py)、[检查点](../../coordinator_tui_checkpoint.py)、[续跑](../../coordinator_tui_continue.py)、[工作流](../../coordinator_tui_workflow.py)、[路由](../../coordinator_loop.py) | 复用 `source / receipt` 校验、原始验收项、`checkpoint_route`、`tui_scheduler_no_acceptance_progress` 熔断与 `apply-review-clear` | `coordinator_tui_prepare.py` 的 `scoped_json` 当前直接引自软件模块；把共用的受限读取下沉到 `coordinator_io.py` 并经 `coordinator_domain.py` 按适配器核对范围、验收和截止时间。保持 3 步无进展熔断上限不变，用阶段里程碑验收与独立 `scheduler-review-clear` 兼容多轮。 |
| [启动入口](../../coordinator_launch.py)、[Worker 计划](../../coordinator_worker_plan.py)、[事件等待](../../wait_for_events.py) | `worker-pick`、`worker-plan`、已支持的终端复用、阻塞等待、按消息类型处理整批投递 | 只给参与者发送当前角色、快照和争点。物理隔离盲初稿暂存路径；复用终端会残留上下文，必须标为 `context_exposed` 并限制其独立初稿与复核资格。规划回执不能证明 Worker 已启动或已独立作答。 |
| [用量账本](../../swarm_ledger/ledger.py)、[用量留存](../../worker_usage_preserve.py) | 会话绑定、Token 统计及释放前留存 | 账本只记账。按 Coordinator（主持与检查点控制面）和 Worker（专家净思考）分账统计；主持人在每次派发前检查余量、期限和并发，不能把缺失用量当作零或声称已实现实时硬限额。 |

Peer 的 [controller](../../peer_controller.py) 自持 Run 所有权，与主持人路径互斥。只参考其[试验预注册](../peer-swarm/experiment-e1-prereg.md)方法。固定 DAG Supervisor 已退役。首版不跨用两条路径，也不改动 Orca 原生生命周期。

## 最小数据与执行规则

以下字段为提案，完整线级契约写入 `docs/design/council-schema.md`，放在领域输入与证据中，不扩充原生 RPC。主持人维护版本，检查器只读、可重复运行，不能替决策人判断创意优劣或授予权限。

| 对象 | 最少记录 | 校验重点 |
| --- | --- | --- |
| 议题契约 | `decision_id`、目标、极简基线、阶段化原始验收、评价标准、决策人、专家身份、只读业务范围与证据根、`materials / reads` pins、预算、期限、再发散上限 | 启动时固定引用并纳入 startup identity；Operator 与 Coordinator 的 `reads` 证据须匹配固定材料 pins，续跑不能静默更换目标、放宽限制或重置消耗。 |
| 轮次快照 | 序号、上一版引用、参与者、发给各人的可见输入、`delivery_mode`、`context_exposed`、原生任务与回复引用、下一步理由 | 盲初稿收齐前严禁落入专家可互读的共享目录：仅允许 `mailbox_only`（经原生消息回复，收齐后由主持人统一落盘公开快照）或每专家独立不可互读路径（`isolated_file`）；共享可读落盘记为 `shared_unisolated`。凡复用终端（`terminal`）或 `shared_unisolated`，强制标记 `context_exposed: true`，不得计作独立盲初稿，也不得充当独立复核人。 |
| 方案与争点 | 版本、父方案、`source_ideas`（溯源观点 ID 与原提出者）、`revision_authors`（当前版本执笔人）、反例、改动范围、收益与复杂度、证据、复核人及其结论 | 拆分思想溯源与当前执笔人（Standard 局单版执笔人限 1～2 人），避免 4 人局 `≥3` 源合成案无从安排双人复核。复核绑定确切版本：原质疑者和另一名不同视角的复核人均须 `∉ revision_authors`、`context_exposed == false` 且不共用终端或会话；人数不足或冲突则标为待验证。 |
| 领域回执 | 输入引用、检查结果、未决项、Coordinator / Worker 分项累计用量引用、终局及决策记录引用 | 重算回执与检查点投影，拒绝篡改、旧版复核冒用、`context_exposed` 冒充独立签核、末轮新增未审方案和重复采纳。 |

**兼容 Strict TUI 连续 3 步无验收推进熔断。** `coordinator_tui_continue.py` 与 `coordinator_tui_workflow.py` 在连续 3 个 settled actions 未新增 `status == "met"` 的原始验收项时，会触发 `tui_scheduler_no_acceptance_progress` 持久化停机。首版不放宽公共 `limit=3` 门禁：一是将议题 `acceptance.requirements` 拆为可客观核验的阶段里程碑（如盲初稿收齐、候选聚合、关键反例闭环或定界、独立终审完成、八项决策记录成文），常规推进在 3 步内自然跨过里程碑；二是当单一争点多轮修订或主动再发散连续满 3 个 settled actions 仍未满足下一里程碑时，停在 `review_required`，由独立 Operator 核验有效轮次增量与剩余预算后，通过既有 `apply-review-clear` 绑定不可变 `scheduler-review-clear` 回执放行，严禁伪造 `met` 或重置 outbox。

**两类计数分开。** 按实际完整往返记录交流，局部复核和分组也计入。只有主动探索新方向消耗再发散次数，首次组合和原争点修订不消耗。Standard 建议允许一次主动再发散。每次继续都须注明会改变哪项判断、怎么验证、谁参与以及剩余成本。没有增量就停止该争点。目标未变时可重查假设，范围变化交还决策人。所有路径共享原预算，必须为最终复议和收尾留出余量。

**保留两套已有状态的含义。** 领域 source 投影到 `requirements / paths / barriers / decision / next_action`。可推进用 `continue`，有真实依赖及有界唤醒用 `wait`，存在无法满足的边界用 `blocked`，全部原始验收项有证据才可 `complete`。讨论终局沿用 `decided`、`insufficient-evidence`、`escalate-value-choice`、`stopped-budget`。若交付目标是完整评审记录，证据不足也能交付记录。若要求做出可验证选择，证据不足不能标成完成。

**恢复以原生事实为准。** 在已有检查点引用不可变快照，关联 Run、任务、派发、回复和方案版本。重启先核对 owner、generation、未决派发和账本。相同回复不重复计数，同一标识内容冲突则暂停核对。已发送但未确认时先对账，禁止盲重发。进入新 Run 时沿用原议题累计消耗，另验启动授权。

## 分阶段开发与验收

| 阶段 | 改动和依赖 | 退出标准 |
| --- | --- | --- |
| P0 固定案例与边界 | 编写 `docs/design/council-schema.md`、离线样例与预期结果，明确协议 §5 的 Council 例外、受监督只读 Run 边界、阶段里程碑验收、`source_ideas` / `revision_authors` 拆分、`delivery_mode` / `context_exposed` 与双口径预算。暂不开放入口。 | 用同一通知案例覆盖成功、证据不足、价值分歧、预算耗尽四种终局，并包含 4 人局 3 源合成案合法双人复核样例。旧 panel / debate 仍按原上限和不建 Run 边界运行。 |
| P1 只读领域检查器 | 基于 P0，在 `council.py` 实现 `domain_binding`（含 `checker / materials / reads` pins）、版本与作者拆分、复核独立性、`delivery_mode` / `context_exposed`、两类计数和五字段投影校验。先写失败测试，再实现规则。 | 离线重放超过两次往返的案例。允许一次有效再发散，拒绝第二次、旧版签核、`revision_authors` 自审、`context_exposed` 充当独立初稿或复核、盲初稿共享落盘冒充隔离、缺失证据、无依据继续、路径越界和预算重置。相同输入得到相同回执。 |
| P2 接入严格 TUI | 基于 P1，同步改造 `coordinator_domain.py`、`coordinator_startup.py`（收拢 `validate_binding` 分派与领域错误码）、`coordinator_tui_prepare.py` 和 `coordinator_io.py`（下沉 `scoped_json`），打通 `startup / prepare / checkpoint / continue / workflow` 读取和校验。 | 用真实检查点与工作流代码完成准备、等待、多轮续跑、触发 3 步熔断后经 `apply-review-clear` 放行及结束。错误绑定、错配回执、缺失材料读取证据、已过期的引用均被拒绝。旧软件和 RSI 回归通过。 |
| P3 主持与消息流 | 基于 P0 起草 `skills/swarm-orchestration/references/council.md` 并固定 pins，P2 后联调。按阶段发布快照，盲初稿走隔离投递，按争点定向派发，复用既有等待与收尾。通过后再更新 `docs/entry-paths.md` 和讨论协议。 | 集成测试覆盖盲初稿暂存物理隔离、复用终端 `context_exposed` 降级与复核拦截、无关专家不重派、乱序与重复投递、复核中断恢复、未知用量及到期停派。全程不新增 Run 所有者，业务仓零写入。 |
| P4 原生验证与试点 | P3 通过后按独立授权运行一次真实 4 人 Standard，再做三题对照。 | 留存实际派发、隔离与复核、Coordinator / Worker 分项账本、熔断或里程碑推进、恢复与收尾证据，报告未验证项。对照结果决定是否投入 Quick、Deep 和 UI。 |

建议按 P0+P1、P2、P3 分三次代码评审，P4 单独记录试验结果。若 P2 发现原生能力不足，先用最小复现说明缺口，再评估跨层开发。未通过验收时保持 Council 入口关闭，现有默认流程不变。

### 首个端到端案例

1. 4 名独立终端专家通过 `mailbox_only` 提交盲初稿（`context_exposed: false`）：A 提定时摘要，B 提异常即时通知，C 提重复合并，D 保留逐事件通知作为极简基线。收齐后主持人统一落盘公开快照；A、B 吸收 `A1/B1/C1`（记入 `source_ideas`）执笔合成 `AB1`（`revision_authors: [A, B]`）。
2. C 指出严重度升级可能漏报。A、B 提交 `AB2`，升级时重新提醒并说明新增状态与代价。因 C、D 均不在 `revision_authors` 内且未复用上下文，定向只派 C 验证漏报、D 检查通知风暴。
3. 在 C 回复后模拟主持人重启，重复投递 C 的回复，再到达一条针对 `AB1` 的旧意见；另在单争点连续第 3 个 settled action 无新里程碑满足时验证 `tui_scheduler_no_acceptance_progress` 停机与 Operator `apply-review-clear` 放行。恢复后 `AB2` 仍缺 D 的复核，不能重复派发或判定通过。
4. D 提交同版复核后，根据回放证据比较升级漏报数和通知量。复议后由有权者裁决。另跑两个对照负例分支：无回放数据时应交付最小实验和责任人；若 D 复用了 A/B 终端（`context_exposed: true`），检查器须拒绝其独立复核并停在待验证。

### 验证分层与投入判断

- **离线**：新增 `tests/core/test_council.py` 与 `tests/coordinator/test_coordinator_domain.py`，邻接回归覆盖 `test_software_development`、`test_coordinator_startup`、`test_coordinator_loop`、`test_coordinator_tui_prepare`、`test_coordinator_tui_continue`、`test_coordinator_tui_workflow`、`test_coordinator_tui_scheduler`、`test_coordinator_tui_turn_end`、`test_coordinator_worker_plan`、`test_wait_for_events`、`test_ledger` 和发布包文档链接。检查器通过只能证明记录一致。
- **集成**：用既有 TUI workflow 测试夹具和受控回复重放上述中断、熔断放行与终端复用降级场景，记录哪些环节使用替身。不得把替身回放计作真实专家讨论。
- **实机**：先核对部署版本、启动凭据与授权、明确的 `max_workers`、预算和期限。以四个互补视角为试点建议，角色数量不代表并发授权。核验真实参与者、`delivery_mode`、草稿与上下文暴露情况（`context_exposed`）、业务仓零脏改和终态资源。
- **价值对照**：预先选定三个开放设计题，冻结共同输入、模型配置、评价标准与预算。**拆分双口径 Token 记录**：以 `expert_net_tokens`（Worker 专家净思考与复核消耗）对齐无交叉独立评审的单题推理预算，验证交叉启发机制本身的增量；同时记录 `system_total_tokens`（含 Coordinator 主持、快照、检查点与恢复的全量账本消耗）与端到端耗时，核算控制面真实成本。逐题记录最佳初稿、最终结论、跨作者改善与关键反例去向；未审或 `context_exposed` 冒充独立复核的修订直接获选即判流程失败。若三题在同等 `expert_net_tokens` 下均未优于最佳初稿，或增量不足以覆盖 `system_total_tokens` 的额外开销，停止扩面并优先采用独立评审。小样本只用于决定下一步投入。
