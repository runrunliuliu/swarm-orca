# Council v1 线级契约（council-schema）

**状态：契约已冻结并接入受监督入口；P1–P3 已落地，P4 真实多专家实机试点 NOT_RUN。**
本文是 `council-v1` 的唯一权威线级契约，供只读检查器（#849，`council.py`）与主持指引
（#851，`skills/swarm-orchestration/references/council.md`）共同引用。设计依据是
[Council 设计](council.md) 与 [开发计划](council-development-plan.md)；现行准入、权限、预算
和决策记录仍以[讨论协议](../../skills/swarm-orchestration/references/discussion.md)为准。
本文不授权任何启动、写入、合并或部署；`council-v1` 现为 `domain_binding.adapter` 的合法值，
只在既有授权 strict Run 内以只读讨论身份运行（见[入口选择](../entry-paths.md)），未完成轮次以
`terminal: null` 落检查点，实机多专家验收仍属 P4。

`ref` 一律指既有精确 `{path, sha256}` 原始字节 pin，路径为规范绝对路径，时间戳带时区。
领域记录的未知字段一律拒绝。本文样例中的 `"<pin:...>"` 是占位记号：真实绑定在启动时把
占位解析为已部署产物中对应文件的实际 `{path, sha256}`；样例**不**硬编码仓库内
`SKILL.md` / `discussion.md` 等文件的静态哈希，以免与并行修改冲突。

## 版本与调用方

| 记录 / 入口 | 版本与行为 |
| --- | --- |
| Startup contract | 现有 v2 加显式 `domain_binding`；纳入 `identity()`，启动身份防止会话间更换 |
| 原始 S0 handoff | JSON 对象含精确 `domain_binding` 与原始议题文字/元数据；由既有 `handoff` pin |
| Prepare inputs | v2 要求 `domain_binding`；`council-v1` 仅走受监督 TUI 路径 |
| Continuation config | 现有 v2 加与启动完全一致的 `domain_binding`；续跑不能静默更换目标、放宽限制或重置消耗 |
| Council 领域记录 | 每类记录 `schema_version: 1` |
| 验收 | 沿用既有 `{"requirements": [...]}` 外形；每条 requirement 增加 `stage` 与 `verification` |

| 既有调用方 | 新增职责（对应开发计划复用清单） |
| --- | --- |
| `coordinator_startup` / `coordinator_domain`（P2 接入） | 启动时固定 `domain_binding`；未知 adapter 仍拒绝；`council-v1` 与 `authority_binding` 互斥 |
| `council.py`（P1 新增） | 只读、可重复运行的线级校验器；产出领域回执与五字段检查点投影；不判断创意优劣、不授予权限 |
| `coordinator_tui_prepare` / `coordinator_io` | `scoped_json` 下沉后按适配器核对材料范围、验收与截止；`reads` 证据须匹配固定 pins |
| `coordinator_tui_checkpoint` / `continue` / `workflow` | 经 `coordinator_loop.checkpoint_route/transition` 投影五字段；阶段里程碑喂给既有熔断 |
| `coordinator_tui_turn_end` / scheduler pre-send | 当前 frontier 字节校验；owner、generation、STOP、计时与 ACK 边界不变 |
| `skills/swarm-orchestration/references/council.md`（P3） | 固定引用的主持指引，是 `materials.council_host` 的 pin 对象 |

历史检查点按归档快照字节校验，不读工作区当前内容；`complete` 恒按当前字节校验。
源时间戳与 pin 不自动刷新。恢复以原生事实为准：Run、任务、派发、回复与方案版本
在不可变快照中关联；相同回复不重复计数，同一标识内容冲突则暂停核对；已发送未确认
先对账，禁止盲重发。进入新 Run 沿用原议题累计消耗，另验启动授权。

## domain_binding

精确字段：

```text
schema_version: 1
adapter: council-v1
contract: ref                 # 下文议题契约记录
checker: ref                  # 精确运行中的 council.py，绝不从输入导入
materials: {skill: ref, discussion: ref, coordinator_loop: ref, council_host: ref}
reads: {operator: ref, coordinator: ref}
```

`materials` 固定为 `swarm/skills/swarm-orchestration/` 下四个文件：
`SKILL.md`（skill）、`references/discussion.md`（discussion）、
`references/coordinator-loop.md`（coordinator_loop）、`references/council.md`
（council_host，P3 已交付实际字节；绑定前该 pin 不可解析即拒绝启动）。
四份材料共同构成主持人与检查器的协议面，缺任一不得绑定。

Operator / Coordinator 的 read 记录与软件领域同形：`{actor, materials,
source_records}`。`actor` 等于其启动身份；`materials` 是 `domain_binding.materials`
值的非空子集——operator 至少含 `discussion`，coordinator 必须含全部四项；
`source_records` 为非空可读实际工具记录列表。准备此声明不证明实际读完，独立审计负责核实。

## 议题契约（contract）

精确字段：

```text
schema_version: 1
decision_id: 非空字符串（跨 Run、跨重开保持稳定）
topic: {question, default_plan, known_evidence: [ref], hypotheses: [string],
        hard_constraints: [string], out_of_scope: [string]}
baseline: ref                  # 极简基线方案记录，收敛时逐项对照
evidence_root: 规范绝对路径    # 已授权独立证据目录，见下
acceptance: ref                # {"requirements": [...]}，阶段化原始验收项
criteria: [非空字符串]         # 评价标准，首轮交换前固定
decider: {actor, authority_ref} # 决策人及其既有授权，首轮交换前固定
deliverable: choice | record   # 交付目标：可验证选择，或完整评审记录
experts: [{id, intent, independence: {author_isolation, draft_visibility,
           context_exposure, model_diversity}}]
repository: {root, worktree, branch, base_commit}
scope: {read_roots: [path], write_roots: [path], exclude_paths: [path],
        operations: [string]}
policy: {spec: quick|standard|deep, max_workers,
         expert_net_token_budget, system_total_token_budget,
         cost_budget, deadline, max_active_redivergences}
```

- `decision_id` 稳定标识一次决策点；议题、基线与关键证据集是可修订字段，更名、换人、
  换 worktree/Run、改字段都不产生新的累计账本（对应讨论协议第 8 节）。
- `experts[].independence` 四项独立事实分开记录（作者隔离、草稿可见性、上下文暴露、
  模型多样性），与讨论协议第 4 节一致；相同模型换角色不构成独立佐证。
- `repository` 是只读业务范围：`base_commit` 为完整 40/64 位 Git 哈希；分支与归属是
  外部审计事实，检查器不调用 Git 或 Orca 证明它们。
- `evidence_root` 是议题与轮次的全部记录落点：已授权的独立证据目录，必须位于
  `observation.roots` 与任务 `read_roots` 之内、`exclude_paths` 之外；业务仓库全程
  只读，`scope.write_roots` 只允许 `evidence_root`（及其中按隔离规则划分的子路径）。
  证据根在业务仓库之外，写记录不会改变被认证的快照。输出回执同样必须落在该交集内，
  否则在发布前以固定领域错误拒绝；不隐式建目录。
- `operations` 为 `read`、`experiment`、`record` 的非空子集；`experiment` 另需
  `topic.hard_constraints` 未排除且决策人授权记录在案，检查器不执行实验。
- `policy.spec` 取 `quick|standard|deep`；`max_workers` 为正整数上限（人数建议不替代
  它）；预算为非负整数或显式 `null`——`null` 记录“未知/未指定”，不是无限授权；
  `deadline` 为带时区时间戳或 `null`；`max_active_redivergences` 为主动再发散上限
  （Standard 建议 1，Deep 选 2 或 3，Quick 为 0），首次组合与原争点修订不消耗它。

## 阶段化原始验收项

`acceptance` 沿用 `{"requirements": [...]}`，每条在原有规格上增加：

```text
{id, stage, specs, verification}
stage ∈ blind_drafts | aggregation | cross_examination | dual_review | final_ballot | decision_record
verification ∈ record | manual
```

- 阶段按讨论步骤排序（对应设计十阶段的验收投影），`met` 要求绑定该阶段的证据记录
  （轮次快照、方案版本、复核记录、决策记录），不是命令退出码。
- `manual` 验证要求非空不可变 `manual_method`；`record` 验证要求证据引用链完整。
- 验收项 ID 一经固定不得消失或改规格；重开沿用原 ID 并追加原因，不产生新账本。
- 检查点投影中的 requirement 行 = 契约 requirement 的全部原字段 + `status`
  （`met | actionable | waiting | blocked`）+ 证据字段：`met` 必须带非空 `evidence`
  引用列表；无剩余路径的 `blocked` 项必须带 `path_review_ref`。投影由
  `coordinator_loop.checkpoint_route` 校验，字段不得增删。
- **历史里程碑达成与当前版本复核有效性是两件事**：某原始验收项首次变 `met` 是调度器
  事实，之后被再发散或新版本触及也不回滚；但已签核版本的复核结论只对其签署的确切
  版本与快照有效，不沿用到改动部分（见下节）。

## 轮次快照

每次讨论推进产生一份不可变快照，精确字段：

```text
schema_version: 1
snapshot_id: 非空字符串
seq: 正整数
prev: ref|null               # 上一版快照；首版为 null
stage: 同上验收阶段枚举
participants: [{expert, native_task, dispatch, terminal, session,
                visible_inputs: [ref], context_exposed: bool}]
delivery_mode: mailbox_only | isolated_file | shared_unisolated
records: {blind_drafts: [ref], public_snapshot: ref|null,
          proposals: [ref], open_points: [ref]}
next_action: {reason, participants: [expert], expected_change}
```

- `participants` 逐次记录专家、Task、Dispatch、终端、会话与实际可见输入；规划回执不
  证明 Worker 已启动或已独立作答。
- `visible_inputs` 是发给该参与者的全部材料引用；盲初稿阶段不得包含他人草稿。
- `next_action` 必须说明下一轮可能改变什么、怎么验证、谁参与、剩余成本；没有增量
  就结束该争点。

## 方案、版本与复核有效性

方案记录精确字段：

```text
schema_version: 1
proposal_id: 非空字符串
version: 正整数
parent: ref|null             # 父方案版本；首版为 null
snapshot: ref                # 产生该版本的轮次快照
source_ideas: [{idea_id, author, snapshot_ref}]   # 思想溯源：观点 ID 与原提出者
revision_authors: [expert]   # 当前版本执笔人，1～2 人（Standard 局上限）
claims: [ref], counterexamples: [ref]
changes: {scope, benefits, costs, evidence: [ref]}
reviews: [review 记录]
```

- `source_ideas` 与 `revision_authors` 分开：4 人局可由 ≥3 个来源合成一个版本，
  而 `revision_authors` 仍只有 1～2 人，从而留下双人独立复核的安排空间。
- review 记录精确字段：`{reviewer, proposal_id, version, snapshot_sha256,
  verdict, findings, reviewed_at}`。复核人必须同时满足：`∉ revision_authors`、
  `context_exposed == false`、使用互不共享的终端与全新会话、不与另一复核人共用
  终端或会话。人数不足或冲突标为待验证，不得用作者自审替代。
- `valid_for_current` 是检查器派生的回执字段，不是库存字段：review 的
  `version`/`snapshot_sha256` 与方案当前版本及已发布快照一致、且其后没有覆盖该
  方案依赖集的有效再发散时才为真；回执在 `signoff_validity` 中逐项给出结论与
  失效原因。
- **版本与快照绑定**：任何实质改动产生新 `version`；旧版本的复核结论保留为历史，
  但对新版本无效。主动再发散（消耗 `max_active_redivergences`）若推翻某方案依赖的
  假设，该方案受影响版本的既有签核一并失效，须按受影响范围重新复核；未受影响的
  版本签核保留。旧版复核不得冒充新版签核，末轮新增未审方案只列为待验证。
- 演化图的每个节点记录来源、版本、变化理由、证据与去向；合并重复项时区分事实、
  假设与偏好，保留 2～4 个代表方案并注明少数派去向。

## 交付模式与上下文暴露

`delivery_mode` 三态：

| 模式 | 规则 |
| --- | --- |
| `mailbox_only`（默认） | 盲初稿只经原生消息定向回复主持人，不在共享目录暂存；收齐后由主持人统一落盘公开快照 |
| `isolated_file` | 在 `evidence_root` 下按议题、轮次、专家分配独立私有目录；解析真实路径并核对读权限，仅本人与主持人可读；拒绝越界、链接绕行及共享可读副本；无法证明隔离时改用 `mailbox_only` |
| `shared_unisolated` | 已互读或共享可读的稿件一律按此降级记录 |

`context_exposed` 逐参与者记录，规则（承接 #847 定界）：同一专家在同一未结束
Dispatch 内定向问答可延续本人上下文，身份延续本身不触发暴露但仍核对可见材料；
新派发指定 `terminal` 即使仍是本人也记 `context_exposed: true`，只可参与非独立
工作；跨作者接管、换角色接手作者会话或继承其私稿、新开终端但恢复旧作者会话，
均记 `context_exposed: true` 且不得洗掉；正式快照向复核人公开候选、反例和证据
属授权可见输入，不触发降级也不消除既有暴露。

后果：`context_exposed == true` 的参与者不得计作独立盲初稿，不得充当独立复核人；
复核两票须核实二人均 `context_exposed == false`，缺任一证据则整项待验证。

## 用量双口径

账本只记账，不实现实时硬限额。两套口径分开累计并引用 `swarm_ledger` 留存记录：

- `expert_net_tokens`：Worker 专家净思考与复核消耗，对齐无交叉独立评审的单题推理预算。
- `system_total_tokens`：含 Coordinator 主持、快照、检查点与恢复的全量账本消耗。

规则：

- 用量缺失记录为显式 `unknown`，**不得当作零**，也不得声称已实现硬限额；
  `unknown` 项列入回执待决清单。
- 主持人在每次派发前检查剩余 `expert_net_token_budget`、`system_total_token_budget`
  与 `deadline`；预算不足以满足准入条件时改用单人分析，不为凑人数超发。
- 到 `deadline`：停止派发，列出未复核版本与未决争点，按 `stopped-budget` 收尾；
  不得强行选出赢家。局部复核、再发散、重界定问题都沿用原议题累计消耗，分组往返
  照实记录，换人换名重开不重置预算。

## 调度与熔断边界（承接 #847）

沿用既有检查点投影，不新增调度器：

- 按 Coordinator outbox 计 settled action：一次主持动作派发多名专家，全部回复到齐
  且以结果和证据结算时计一步，人数不乘入；回复、重投、ACK、依赖轮询计零步；
  多条回复同一动作合并结算计一步，分次结算分别计步。讨论轮次另记。
- 原始 requirement ID 首次变 `met` 才清零无进展计数，否则加一；新证据、改名或
  重复声明不清零。
- 第三个连续 settled action（`continue` 或有界 `dependency_wait`）仍无新增 `met`
  时，下一次自动派送前持久化 `review_required`，原因为
  `tui_scheduler_no_acceptance_progress`（公共 `limit=3` 不变）。
- Operator 以 `apply-review-clear` 提交匹配配置、完整 stop、停机检查点与
  `domain_check` 且回执为 `continue` 的不可变 `scheduler-review-clear` 可放行，
  放行不清零；第四步仍无新增 `met` 计数为 4，再次停机，旧回执失效。已在等待态
  熔断时依赖完成、改写新头都不解锁，`wait`/`continue` 回执均报
  `tui_scheduler_review_clear_binding_mismatch`；`continue` 回执只对投影为
  `continue` 的停机检查点有效，`wait` 回执对 `continue` 停机点同样不匹配。
- Council 把设计十阶段映射为阶段化验收项，使盲稿收齐、候选聚合、反例定界、双审
  完成、最终复议等成为可核验里程碑；里程碑须在触限前真实达到或提前交 Operator
  复核，禁止伪造 `met` 或重置历史。

## 领域回执与终局

领域回执精确字段：

```text
schema_version: 1
adapter: council-v1
decision_id
input: {contract: ref, binding_sha256, checker: ref}
check: {consistent: bool, coverage: string, open_points: [ref]}
usage: {expert_net_tokens: {...}, system_total_tokens: {...}, unknown: [string]}
terminal: decided | insufficient-evidence | escalate-value-choice | stopped-budget | null
decision_record: ref|null
checkpoint_projection: {requirements, paths, barriers, decision, next_action}
grants_authority: false
```

- **讨论终局与控制链完成态分开**：`terminal` 是讨论协议第 7 节四态之一；控制链的
  `complete` 要求全部原始验收项有证据。若交付目标是完整评审记录，证据不足也能交付
  记录（`deliverable: record`）；若要求做出可验证选择，证据不足不能标成完成
  （`deliverable: choice`，此时 `terminal != decided` 时控制链不得 `complete`）。
- **`terminal: null` 是未完成轮次**：讨论仍在进行、尚未进入四态终局时允许；此时
  `decision_record` 必须为 `null`，`checkpoint_projection.decision` 只允许
  `continue` 或 `wait`——不得投影 `complete`/`blocked`，也不得携带 `decision_record`。
  `proposals` 允许为空（盲稿阶段尚无候选）；一旦出现提案仍按同一组完整性规则校验。
  `terminal` 一旦取四态之一即为终局记录，回执 `terminal` 原样回显 `null` 或终局值。
- 四态语义沿用讨论协议：`decided` 有理由与失效条件；`insufficient-evidence` 交最小
  实验与责任人；`escalate-value-choice` 交有决策权的属主；`stopped-budget` 列未决项，
  不强行选赢家。重开条件触发时追加原因到原记录，累计消耗不清零。
- `checkpoint_projection` 五字段由 `coordinator_loop.checkpoint_route/transition`
  产生，`decision`/`next_action` 反映控制链状态而非讨论结论；检查器重算回执并拒绝
  篡改、旧版复核冒用、`context_exposed` 冒充独立签核、末轮新增未审方案和重复采纳。
  未完成轮次的 `continue` 回执与终局回执走同一投影校验，`continue` 还要求存在
  可执行路径与 dict 型 `next_action`。
- `grants_authority` 恒为 `false`：讨论结论不自动授予业务仓写入、合并、部署或执行
  权限；下一步授权标签沿用讨论协议第 6 节三种记法。

## 样例

以下样例使用同一通知案例（长任务进度可见性 vs 异常漏报），覆盖四种终局与五字段投影。
`"<pin:...>"` 为绑定期解析占位；`"<ref:...>"` 为指向证据根内记录的引用记号。
样例是契约的可重放结构，不是已执行事实；P1 检查器以同一结构离线重放并比对期望回执。
### 样例一：decided（4 人局、3 源合成、主动再发散使旧签核失效、双人同版独立复核）

议题：长任务进度展示与异常升级告警的取舍。A、B、C、D 全新互不共享终端与会话，
`delivery_mode: mailbox_only`，四份盲初稿均 `context_exposed: false`：
A1 定时摘要、B1 异常即时提醒、C1 重复合并、D1 逐事件通知（极简基线）。
收齐后主持人统一落盘公开快照；A、B 吸收 `A1/B1/C1` 执笔合成 `AB1`
（`source_ideas` 三源、`revision_authors: [A, B]`）。C 指出严重度升级可能漏报；
A、B 修订为 `AB2`（升级时重新提醒）。C（原质疑者）与 D（另一视角非作者）在各自
全新独占终端、全新会话上对同一 `AB2` 快照复核并批准，均 `context_exposed: false`、
`∉ revision_authors`。

随后有人提出主动再发散 RD1「学习用户习惯自动调整静默期」，主张它会改变通知量
指标的排序并给出可证伪检验；范围、次数与预算允许（`max_active_redivergences: 1`），
回到补强期。RD1 推翻了 `AB2` 依赖的「通知预算固定」假设，`AB2@v2` 的两张已批准
签核按规则**立即失效**（`signoff_validity.valid_for_current: false`），历史里程碑
`met` 事实不回滚。A、B 修订为 `AB3@v3`（`source_ideas` 增加 RD1 来源），C、D 在
新快照上重新独立复核 `AB3` 并批准；回放证据比较升级漏报数与通知量后决策人裁决
`decided`。投影六项原始验收全部 `met`，控制链 `decision: complete`、
`next_action: null`（Route.kind 为 `acceptance_review`）——讨论终局 `decided`
与控制链 `complete` 是两个轴：前者是讨论协议结论，后者是验收项证据齐备。

```json
{
  "schema_version": 1,
  "adapter": "council-v1",
  "decision_id": "notify-progress-visibility-001",
  "terminal": "decided",
  "deliverable": "choice",
  "domain_binding": {
    "schema_version": 1,
    "adapter": "council-v1",
    "contract": {"path": "<evidence_root>/contract.json", "sha256": "<pin:contract>"},
    "checker": {"path": "<artifact>/council.py", "sha256": "<pin:council.py>"},
    "materials": {
      "skill": {"path": "<artifact>/skills/swarm-orchestration/SKILL.md", "sha256": "<pin:SKILL.md>"},
      "discussion": {"path": "<artifact>/skills/swarm-orchestration/references/discussion.md", "sha256": "<pin:discussion.md>"},
      "coordinator_loop": {"path": "<artifact>/skills/swarm-orchestration/references/coordinator-loop.md", "sha256": "<pin:coordinator-loop.md>"},
      "council_host": {"path": "<artifact>/skills/swarm-orchestration/references/council.md", "sha256": "<pin:council.md>"}
    },
    "reads": {"operator": "<ref:reads/operator.json>", "coordinator": "<ref:reads/coordinator.json>"}
  },
  "contract_summary": {
    "spec": "standard", "max_workers": 4, "deliverable": "choice",
    "experts": ["A", "B", "C", "D"],
    "decider": {"actor": "operator-1", "authority_ref": "<ref:authority>"},
    "deadline": "2027-01-09T00:00:00+00:00",
    "evidence_root": "<evidence_root>",
    "repository_read_only": true
  },
  "rounds": [
    {"snapshot_id": "S1", "seq": 1, "stage": "blind_drafts",
     "delivery_mode": "mailbox_only",
     "participants": [
       {"expert": "A", "terminal": "tA", "session": "sA1", "context_exposed": false},
       {"expert": "B", "terminal": "tB", "session": "sB1", "context_exposed": false},
       {"expert": "C", "terminal": "tC", "session": "sC1", "context_exposed": false},
       {"expert": "D", "terminal": "tD", "session": "sD1", "context_exposed": false}
     ]},
    {"snapshot_id": "S2", "seq": 2, "stage": "cross_examination",
     "delivery_mode": "mailbox_only",
     "participants": [
       {"expert": "A", "terminal": "tA2", "session": "sA2", "context_exposed": false},
       {"expert": "B", "terminal": "tB2", "session": "sB2", "context_exposed": false},
       {"expert": "C", "terminal": "tC", "session": "sC1", "context_exposed": false}
     ]},
    {"snapshot_id": "S3", "seq": 3, "stage": "dual_review",
     "delivery_mode": "mailbox_only",
     "participants": [
       {"expert": "C", "terminal": "tC2", "session": "sC2", "context_exposed": false},
       {"expert": "D", "terminal": "tD2", "session": "sD2", "context_exposed": false}
     ]},
    {"snapshot_id": "S4", "seq": 4, "stage": "cross_examination",
     "delivery_mode": "mailbox_only",
     "participants": [
       {"expert": "A", "terminal": "tA3", "session": "sA3", "context_exposed": false},
       {"expert": "B", "terminal": "tB3", "session": "sB3", "context_exposed": false},
       {"expert": "C", "terminal": "tC3", "session": "sC3", "context_exposed": false}
     ]},
    {"snapshot_id": "S5", "seq": 5, "stage": "dual_review",
     "delivery_mode": "mailbox_only",
     "participants": [
       {"expert": "C", "terminal": "tC4", "session": "sC4", "context_exposed": false},
       {"expert": "D", "terminal": "tD3", "session": "sD3", "context_exposed": false}
     ]}
  ],
  "redivergence_events": [
    {"id": "RD1", "seq": 4, "consumed": 1, "max_active_redivergences": 1,
     "scope": ["AB2"], "proposer": "D",
     "falsifiable_check": "whether learned silence window changes notification-volume ranking",
     "invalidated_signoffs": ["<ref:review-AB2-C>", "<ref:review-AB2-D>"]}
  ],
  "proposals": [
    {"proposal_id": "AB1", "version": 1, "snapshot": "<ref:S2>",
     "source_ideas": [
       {"idea_id": "A1", "author": "A", "snapshot_ref": "<ref:S1-draft-A>"},
       {"idea_id": "B1", "author": "B", "snapshot_ref": "<ref:S1-draft-B>"},
       {"idea_id": "C1", "author": "C", "snapshot_ref": "<ref:S1-draft-C>"}
     ],
     "revision_authors": ["A", "B"],
     "reviews": [{"reviewer": "C", "proposal_id": "AB1", "version": 1,
                  "snapshot_sha256": "<sha256:S2-public>", "verdict": "changes_requested",
                  "findings": ["severity-escalation-may-be-missed"],
                  "reviewed_at": "2027-01-03T10:00:00+00:00"}]},
    {"proposal_id": "AB2", "version": 2, "parent": "<ref:AB1@v1>", "snapshot": "<ref:S3>",
     "source_ideas": [
       {"idea_id": "A1", "author": "A", "snapshot_ref": "<ref:S1-draft-A>"},
       {"idea_id": "B1", "author": "B", "snapshot_ref": "<ref:S1-draft-B>"},
       {"idea_id": "C1", "author": "C", "snapshot_ref": "<ref:S1-draft-C>"},
       {"idea_id": "CE1", "author": "C", "snapshot_ref": "<ref:S2-counterexample>"}
     ],
     "revision_authors": ["A", "B"],
     "reviews": [
       {"reviewer": "C", "proposal_id": "AB2", "version": 2,
        "snapshot_sha256": "<sha256:S3-public>", "verdict": "approved", "findings": [],
        "reviewed_at": "2027-01-03T12:00:00+00:00"},
       {"reviewer": "D", "proposal_id": "AB2", "version": 2,
        "snapshot_sha256": "<sha256:S3-public>", "verdict": "approved", "findings": [],
        "reviewed_at": "2027-01-03T12:30:00+00:00"}
     ]},
    {"proposal_id": "AB3", "version": 3, "parent": "<ref:AB2@v2>", "snapshot": "<ref:S5>",
     "source_ideas": [
       {"idea_id": "A1", "author": "A", "snapshot_ref": "<ref:S1-draft-A>"},
       {"idea_id": "B1", "author": "B", "snapshot_ref": "<ref:S1-draft-B>"},
       {"idea_id": "C1", "author": "C", "snapshot_ref": "<ref:S1-draft-C>"},
       {"idea_id": "CE1", "author": "C", "snapshot_ref": "<ref:S2-counterexample>"},
       {"idea_id": "RD1a", "author": "D", "snapshot_ref": "<ref:S4-redivergence>"}
     ],
     "revision_authors": ["A", "B"],
     "reviews": [
       {"reviewer": "C", "proposal_id": "AB3", "version": 3,
        "snapshot_sha256": "<sha256:S5-public>", "verdict": "approved", "findings": [],
        "reviewed_at": "2027-01-04T09:00:00+00:00"},
       {"reviewer": "D", "proposal_id": "AB3", "version": 3,
        "snapshot_sha256": "<sha256:S5-public>", "verdict": "approved", "findings": [],
        "reviewed_at": "2027-01-04T09:30:00+00:00"}
     ]}
  ],
  "signoff_validity": [
    {"proposal_id": "AB1", "version": 1, "reviewers": ["C"],
     "valid_for_current": false, "reason": "superseded-by-version"},
    {"proposal_id": "AB2", "version": 2, "reviewers": ["C", "D"],
     "valid_for_current": false, "reason": "redivergence-RD1-invalidated"},
    {"proposal_id": "AB3", "version": 3, "reviewers": ["C", "D"],
     "valid_for_current": true, "reason": "current-version-same-snapshot"}
  ],
  "milestone_history": {
    "blind_drafts": {"met_at_seq": 1, "evidence": "<ref:S1>"},
    "aggregation": {"met_at_seq": 2, "evidence": "<ref:S2>"},
    "cross_examination": {"met_at_seq": 2, "evidence": "<ref:S2>"},
    "dual_review": {"met_at_seq": 3, "evidence": "<ref:S3>"},
    "final_ballot": {"met_at_seq": 5, "evidence": "<ref:S5-ballot>"},
    "decision_record": {"met_at_seq": 5, "evidence": "<ref:decision-record>"}
  },
  "usage": {
    "expert_net_tokens": {"A": 21400, "B": 20800, "C": 19100, "D": 17300},
    "system_total_tokens": {"coordinator": 52300, "ledger_total": 130900},
    "unknown": []
  },
  "decision_record": "<ref:decision-record>",
  "checkpoint_projection": {
    "requirements": [
      {"id": "blind_drafts", "stage": "blind_drafts", "specs": "four blind drafts collected via mailbox_only",
       "verification": "record", "status": "met", "evidence": ["<ref:S1>"]},
      {"id": "aggregation", "stage": "aggregation", "specs": "2-4 representative candidates with sources",
       "verification": "record", "status": "met", "evidence": ["<ref:S2>"]},
      {"id": "cross_examination", "stage": "cross_examination", "specs": "counterexamples answered or bounded",
       "verification": "record", "status": "met", "evidence": ["<ref:S2>", "<ref:S4>"]},
      {"id": "dual_review", "stage": "dual_review", "specs": "two independent same-version reviews",
       "verification": "record", "status": "met", "evidence": ["<ref:S3>", "<ref:S5>"]},
      {"id": "final_ballot", "stage": "final_ballot", "specs": "independent final recommendations on one snapshot",
       "verification": "record", "status": "met", "evidence": ["<ref:S5-ballot>"]},
      {"id": "decision_record", "stage": "decision_record", "specs": "fixed-shape record with owner and reopen conditions",
       "verification": "record", "status": "met", "evidence": ["<ref:decision-record>"]}
    ],
    "paths": [],
    "barriers": [],
    "decision": "complete",
    "next_action": null
  },
  "check": {"consistent": true, "coverage": "records-only", "open_points": []},
  "grants_authority": false
}
```

要点：`AB2@v2` 的两张**已批准**签核被 RD1 主动再发散判为失效，而
`milestone_history.dual_review.met_at_seq: 3` 等历史里程碑不回滚；最终裁决只引用
`signoff_validity` 中 `valid_for_current: true` 的 `AB3@v3` 签核。复核人 C、D 均不在
`revision_authors`、`context_exposed: false`、终端会话互不共享。`decision: complete`
是控制链投影（全部原始验收项有证据），`terminal: decided` 是讨论终局——两者分开记录。

### 样例二：insufficient-evidence

同一案例骨架；回放数据缺失，无法区分 AB2 与 D1 在升级漏报数上的优劣。
`terminal: insufficient-evidence`，`decision_record` 给出最小回放实验、判定标准与
责任人。`final_ballot` 未满足：投影为 `waiting` 路径 + 匹配 barrier +
`wait` 型 `next_action`（owner `coordinator`，Route.kind `dependency_wait`），
不伪造 `met`。若交付目标是评审记录本身可 `deliverable: record` 交付；
本样例 `deliverable: choice`，故控制链不得 `complete`。

```json
{
  "schema_version": 1,
  "adapter": "council-v1",
  "decision_id": "notify-progress-visibility-001",
  "terminal": "insufficient-evidence",
  "deliverable": "choice",
  "open_points": ["<ref:open/severity-escalation-replay>"],
  "decision_record": "<ref:decision-record-ie>",
  "usage": {
    "expert_net_tokens": {"A": 18200, "B": 17600, "C": 15400, "D": 14900},
    "system_total_tokens": {"coordinator": 38900, "ledger_total": 102000},
    "unknown": []
  },
  "checkpoint_projection": {
    "requirements": [
      {"id": "blind_drafts", "stage": "blind_drafts", "specs": "four blind drafts collected via mailbox_only",
       "verification": "record", "status": "met", "evidence": ["<ref:S1>"]},
      {"id": "aggregation", "stage": "aggregation", "specs": "2-4 representative candidates with sources",
       "verification": "record", "status": "met", "evidence": ["<ref:S2>"]},
      {"id": "cross_examination", "stage": "cross_examination", "specs": "counterexamples answered or bounded",
       "verification": "record", "status": "met", "evidence": ["<ref:S2>"]},
      {"id": "dual_review", "stage": "dual_review", "specs": "two independent same-version reviews",
       "verification": "record", "status": "met", "evidence": ["<ref:S3>"]},
      {"id": "final_ballot", "stage": "final_ballot", "specs": "independent final recommendations on one snapshot",
       "verification": "record", "status": "waiting"},
      {"id": "decision_record", "stage": "decision_record", "specs": "fixed-shape record with owner and reopen conditions",
       "verification": "record", "status": "met", "evidence": ["<ref:decision-record-ie>"]}
    ],
    "paths": [
      {"id": "p-replay", "requirement_id": "final_ballot", "operation": "record",
       "status": "waiting", "barrier_id": "b-replay"}
    ],
    "barriers": [
      {"id": "b-replay", "path_ids": ["p-replay"],
       "evidence_refs": ["<ref:open/severity-escalation-replay>"],
       "condition": "replay dataset delivered and judged against fixed criteria"}
    ],
    "decision": "wait",
    "next_action": {"id": "wait-replay-evidence", "owner": "coordinator", "kind": "wait",
                    "path_ids": ["p-replay"], "deliverables": ["<ref:replay-dataset>"],
                    "validation": "compare escalation-miss counts and notification volume"}
  },
  "check": {"consistent": true, "coverage": "records-only",
            "open_points": ["replay data absent; minimal experiment assigned"]},
  "grants_authority": false
}
```

### 样例三：escalate-value-choice

同一案例骨架；C 与 D 的复核对「静默期应优先保 UX 还是优先保告警完整」给出相反且
各有依据的排序，分歧是优先级取舍而非证据。唯一有权者是参与争论的 Operator 本人，
无合格非参与裁决人，故 `terminal: escalate-value-choice`，交还原决策人；非参与者
只产出建议。`decision_record`（真正的取舍结论）未满足：投影为 `blocked` +
`path_review_ref`，控制链 `decision: blocked`、`next_action: null`，不得 `complete`。

```json
{
  "schema_version": 1,
  "adapter": "council-v1",
  "decision_id": "notify-progress-visibility-001",
  "terminal": "escalate-value-choice",
  "deliverable": "choice",
  "open_points": ["<ref:open/value-choice-silence-window>"],
  "decision_record": "<ref:decision-record-evc>",
  "usage": {
    "expert_net_tokens": {"A": 18200, "B": 17600, "C": 15400, "D": 14900},
    "system_total_tokens": {"coordinator": 40500, "ledger_total": 104700},
    "unknown": []
  },
  "checkpoint_projection": {
    "requirements": [
      {"id": "blind_drafts", "stage": "blind_drafts", "specs": "four blind drafts collected via mailbox_only",
       "verification": "record", "status": "met", "evidence": ["<ref:S1>"]},
      {"id": "aggregation", "stage": "aggregation", "specs": "2-4 representative candidates with sources",
       "verification": "record", "status": "met", "evidence": ["<ref:S2>"]},
      {"id": "cross_examination", "stage": "cross_examination", "specs": "counterexamples answered or bounded",
       "verification": "record", "status": "met", "evidence": ["<ref:S2>"]},
      {"id": "dual_review", "stage": "dual_review", "specs": "two independent same-version reviews",
       "verification": "record", "status": "met", "evidence": ["<ref:S3>"]},
      {"id": "final_ballot", "stage": "final_ballot", "specs": "independent final recommendations on one snapshot",
       "verification": "record", "status": "met", "evidence": ["<ref:S3-ballot>"]},
      {"id": "decision_record", "stage": "decision_record", "specs": "fixed-shape record with owner and reopen conditions",
       "verification": "record", "status": "blocked",
       "path_review_ref": "<ref:review/value-choice-owner>"}
    ],
    "paths": [],
    "barriers": [],
    "decision": "blocked",
    "next_action": null
  },
  "check": {"consistent": true, "coverage": "records-only",
            "open_points": ["priority split; no non-participant adjudicator"]},
  "grants_authority": false
}
```

### 样例四：stopped-budget

同一案例骨架；`deadline` 到达时 `AB2` 仍缺 D 的复核，且一次主动再发散已用掉
`max_active_redivergences: 1`。按规则停止派发，`terminal: stopped-budget`，列出
未复核版本（`AB2` 缺 D 票）与未决争点，不强行选赢家；`dual_review` 与
`final_ballot` 投影为 `blocked` + `path_review_ref`，控制链 `decision: blocked`、
`next_action: null`。若预算获重新批准，重开沿用原 `decision_id` 累计消耗。

```json
{
  "schema_version": 1,
  "adapter": "council-v1",
  "decision_id": "notify-progress-visibility-001",
  "terminal": "stopped-budget",
  "deliverable": "choice",
  "open_points": ["<ref:open/AB2-missing-D-review>", "<ref:open/redivergence-spent>"],
  "unreviewed_versions": [{"proposal_id": "AB2", "version": 2, "missing": ["D"]}],
  "decision_record": "<ref:decision-record-sb>",
  "usage": {
    "expert_net_tokens": {"A": 20100, "B": 19400, "C": 16800, "D": 12100},
    "system_total_tokens": {"coordinator": 47600, "ledger_total": 116000},
    "unknown": ["expert_net_tokens.D.tail"]
  },
  "checkpoint_projection": {
    "requirements": [
      {"id": "blind_drafts", "stage": "blind_drafts", "specs": "four blind drafts collected via mailbox_only",
       "verification": "record", "status": "met", "evidence": ["<ref:S1>"]},
      {"id": "aggregation", "stage": "aggregation", "specs": "2-4 representative candidates with sources",
       "verification": "record", "status": "met", "evidence": ["<ref:S2>"]},
      {"id": "cross_examination", "stage": "cross_examination", "specs": "counterexamples answered or bounded",
       "verification": "record", "status": "met", "evidence": ["<ref:S2>"]},
      {"id": "dual_review", "stage": "dual_review", "specs": "two independent same-version reviews",
       "verification": "record", "status": "blocked",
       "path_review_ref": "<ref:review/missing-D-signoff>"},
      {"id": "final_ballot", "stage": "final_ballot", "specs": "independent final recommendations on one snapshot",
       "verification": "record", "status": "blocked",
       "path_review_ref": "<ref:review/deadline-stop>"},
      {"id": "decision_record", "stage": "decision_record", "specs": "fixed-shape record with owner and reopen conditions",
       "verification": "record", "status": "met", "evidence": ["<ref:decision-record-sb>"]}
    ],
    "paths": [],
    "barriers": [],
    "decision": "blocked",
    "next_action": null
  },
  "check": {"consistent": true, "coverage": "records-only",
            "open_points": ["deadline reached; unreviewed AB2@v2; redivergence budget spent"]},
  "grants_authority": false
}
```

四套样例的期望检查点投影要点（均按 `coordinator_loop.checkpoint_route` 形状）：
`decided` 全项 `met` → `decision: complete`、`next_action: null`；
`insufficient-evidence` 以 `waiting` 路径 + barrier + `wait` 型 dict `next_action`
表达真实依赖；`escalate-value-choice` 与 `stopped-budget` 以 `blocked` +
`path_review_ref` 投影 `decision: blocked`、`next_action: null`。任何把
`context_exposed` 参与者计入独立初稿或复核、旧版签核冒用为新版、共享落盘冒充
`isolated_file`、缺失用量按零计、预算重置的变体，检查器必须拒绝。

## 验证范围

本文档是契约冻结；实现与验收分层推进。P1 的 `tests/core/test_council.py` 以本文样例结构
离线重放：超过两次往返的合法案例须通过；第二次主动再发散、旧版签核冒用、
`revision_authors` 自审、`context_exposed` 冒充独立初稿/复核、盲初稿共享落盘冒充
隔离、缺失证据、无依据继续、路径越界、预算重置均须拒绝；相同输入得到相同回执。
P2 起 `coordinator_domain.py` 接受 `council-v1` adapter；P3 把检查点投影、隔离投递、
恢复与受监督入口接入 strict TUI 路径，覆盖为离线契约测试加受控 TUI/邮筒替身集成回放
（`tests/coordinator/test_coordinator_domain.py`）。原生跨专家隔离与真实多专家实机
试点属 P4，当前 NOT_RUN；panel/debate 旧路径行为不变。
