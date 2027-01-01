# Auto Evolve 任务账本与验收证据

**状态：单元 A（AE-01、AE-03、AE-09）实现契约。** 目标、里程碑与试点判据见
[开发计划](development-plan.md)；本文只定义账本布局、状态/占用表和证据 schema，供调度器与晨报复用。

## 1. 账本位置

账本在 auto-evolve 的私有 `--state-dir` 下，与 per-issue intent 并列，不写公共仓库：

```text
<state-dir>/ledger/tasks/<task-key>/
  task.json                     # 一次写入：仓库/Issue/基线/授权版本/执行 host
  claim.json                    # O_EXCL 有效认领；同一 Issue 同时只有一个
  manual-hold.json              # 人工接管后禁止自动重领
  releases/<attemptId>.json     # 释放回执（不可变）
  events/000001-<kind>.json     # 不可变事件，序号连续、prev 哈希链
  evidence/<attemptId>/
    change/<rev>.json
    verification/<rev>.json
    review/<rev>.json
    merge/<rev>.json
```

`task-key` 与 `rpc.py` 的 per-issue intent key 相同（repo + host/owner/repo + issue 的 SHA256）。
事件先写同目录临时文件、`fsync` 文件，再 `os.link` 暴露最终名、`fsync` 父目录；读取时校验序号、
`prev` 链和 JSON，任何缺口/损坏都失败关闭。目录 0700、文件 0600；不写全局 `sync`。

## 2. Task / Attempt / Stage

- **Task**：一个仓库的一个 Issue。`task.json` 记录来源、仓库、Issue、projectId、hostId、
  基线 SHA、授权 `{version, source, launchMode, writeScope, budget|null, deadline|null}`。
  后续身份字段不一致即 `task_identity_conflict`，不静默合并。
- **Attempt**：一次启动，`attemptId = clientMutationId`。记录推荐身份、启动请求、实际身份、
  可选的私有归档目录 `archiveDir`（绝对路径，写入 `attempt-opened` 事件，旧记录或未提供时为 `null`）、
  工作区关联（`worktreeId`/`path`/`branch`/`head`/`createdWithAgent`/`terminalHandle`）、
  送达结论、时间线、终态/原因、占用、`allowAutoRetry`、人工干预、开/闭配额快照。
  工作区关联在回执到达时先落账，随后即使进入 `Unconfirmed`/`Failed` 也能反查。
- **Stage**：每次状态转换是一条事件（from/to/guard/evidence），不是另一张表。
  `development / verification / review / merged` 四个事实独立保存，互不折叠。

## 3. 状态转换

与 [开发计划 M2 状态图](development-plan.md#m2-单-agent-自动开发到待审) 逐条一致：

| From | To |
| --- | --- |
| Candidate | Eligible |
| Eligible | Reserved |
| Reserved | Starting, Cancelled |
| Starting | Running, Unconfirmed |
| Running | Unconfirmed, NeedsDecision, Validating, Failed, ManualTakeover, Cancelled |
| Unconfirmed | Reconciling, ManualTakeover |
| Reconciling | Running, Validating, Blocked, ManualTakeover, Cancelled |
| Blocked | Reconciling, ManualTakeover, Cancelled |
| NeedsDecision | Running, Blocked, ManualTakeover, Cancelled |
| Validating | ReadyForReview, Failed |
| ReadyForReview | Accepted, Rejected |
| ManualTakeover / Cancelled / Failed / Accepted / Rejected | 终态，无出边 |

`Unconfirmed` 没有直达 `Cancelled` 的边：先经 `Reconciling`（或新证据回到 `Reconciling`）核实
终止或从未启动。`Reserved → Cancelled` 只接受 `termination: never_started` 与证明
（AE-10 安全取消尚未发出的预留）；`exited` 在该状态被 `termination_contradicted` 拒绝。
未列出的边一律拒绝；终态再转换拒绝。`Cancelled` 必须带
`termination: exited|never_started` 与证据引用。原生 `ok:false` 或 transport 失败先记
`Starting → Unconfirmed`（`workspace_create_failed` / `launch_outcome_unknown`），保留 claim。

## 4. 占用结算

| 状态 | Issue 认领 | 自动执行槽位 | 自动资源预留 | allowAutoRetry |
| --- | --- | --- | --- | --- |
| Reserved / Starting / Running / Unconfirmed / Reconciling / Blocked / NeedsDecision / Validating | 保留 | 保留 | 保留 | 未决 |
| ReadyForReview | 保留（关联防重） | 释放 | 结算并释放 | 未决 |
| ManualTakeover | 转人工持有，禁止自动重领 | 释放 | 释放 | 未决 |
| Cancelled / Failed / Rejected | 释放 | 释放 | 释放 | 默认 `false` |
| Accepted | 保留关联直到合并/关单 | 释放 | 结算并释放 | 未决 |

释放是状态字段与回执，不是计数器；重复结算幂等。新 attempt 需要 claim 空闲且上一个终态
`allowAutoRetry === true`（或显式 `retryAuthorized`）；释放认领本身不触发重试。

## 5. 配额快照（AE-03）

直接使用宿主 `RoutingDecisionSnapshot.poolSnapshots` 的字段名：

- 池：`poolId`、`observedAt`、`source`、`isStale`、`observationIsAttributed`、`quotaError`、
  `activeInFlight`、`admission`、`localBudgetUsedPercent`、`cooldownUntil`、`cooldownReason`、
  `recentErrorCount`。
- 窗口：`usedPercent`（0–100 已消耗）、`windowMinutes`、`resetsAt`、`observedAt`、`provenance`；
  记录时派生 `startAt = resetsAt - windowMinutes*60000`、`endAt = resetsAt`。

规则：

- 缺失字段为 `None`，不是 0；窗口缺失记 `windowsMissing`。新鲜度只用宿主的 `isStale`。
- 结束快照可选；`resetsAt` 变化或结束观测已越过开始窗口的 `resetsAt` 即 `reset`。
  只有 `same` 才记录 `windowChange.deltaPercent`，并标 `interpretation: window_change_only`。
- `taskCost` 永远 `{value: null, reason: window_delta_not_attributable}`；窗口差值不推定任务成本。
- 实际身份只记录宿主 `agent.quota.launchOutcome` 的结论：`verified` 带 `poolId`，
  `mismatch` 带 expected/observed pool，`pending` 表示 model/status 证据未就绪（可重试，
  不消费待核验记录、不暂停池），其余为未知；不伪造观测到的 agent/model。
- 人工干预 `count`/`durationSeconds` 未记录时为 `null`；显式 `--none` 才是 0。
- `record_snapshot` 调用点与幂等性：
  - **Opening**：`skills/auto-evolve/scripts/rpc.py` 的 `_send_create` 在 `ledger.reserve` 成功后，
    若 `admission.snapshot` 为有效字典则写入 `phase='opening'`；`auto_evolve_scheduler.SchedulerStore._round`
    在开单完成后若该 attempt 尚无 `opening` 快照则补记（`if_absent=True`）。
  - **Closing / Blocked**：`SchedulerStore._round` 在配额窗口/归因校验拒绝、池暂停阻断候选、
    预留中止或已入账尝试结算到终态/`ReadyForReview`/`Blocked` 且存在有效 `poolSnapshot` 时写入
    `phase='closing'`；`auto_evolve_tick.Round.prepare` 在二次配额窗口校验拒绝时同步写入
    `phase='closing'`。无有效快照时不伪造；同一 `(attemptId, phase)` 写入相同规范化快照时幂等去重。

## 6. 证据 schema（AE-09）

| 证据 | 必填 | 规则 |
| --- | --- | --- |
| change | `worktree`（绝对）、`baseSha`/`headSha`（40 hex）、`changedPaths`、`producedAt`、`producer.attemptId` | producer 必须等于当前 attempt；`worktreeCheck` 默认 `not_checked` |
| verification | `command`、`cwd`（绝对）、`startedAt`/`finishedAt`、`exitCode`、`passed`、`headSha` | `passed == (exitCode == 0)`；可选 `scope`（`targeted`/`full`/`unknown`/`not-applicable`）、日志路径 + SHA256，记录时读回校验 |
| review | `verdict`、`reviewer`、`reviewedHeadSha`、`at` | head 必须等于当前 change head |
| merge | `merged`；为 true 时 `commit` | 只有显式记录才有 true/false，否则未知 |

门禁：

- `Validating → ReadyForReview`：存在 change，且**当前 head 的最新 verification 为 passed**。
  缺失 → `verification_missing`；失败 → `verification_failed`；旧 head → `verification_stale`。
  docs-only change（`changedPaths` 全部落在显式 allowlist：`swarm/docs/**`、`docs/**`、顶层 `*.md`）
  另接受 `scope: "not-applicable"`，或 `tests/run_blast.sh` 空选择探测（exit 2）——空选择本身不是
  通过，只在没有可运行测试的 docs-only 变更上视为不适用；含任一非 allowlist 路径仍按失败处理。
  `tests/run_blast.sh --dry-run` 只是选区预览，不作为 verification 证据提交。
- `ReadyForReview → Accepted`：review `accepted`、head 匹配、该 head 的 verification 仍 passed。
- `record-merge` 仅允许在 `Accepted` 之后调用；`Rejected` 不能记录合并。
- `Accepted` 只表示审查接受；`merged` 独立记录，缺省为 `null`。

## 7. 记录命令

`auto_evolve_record.py` 只读写账本，不发送 RPC：

```bash
python3 -B "$CODE_ROOT/auto_evolve_record.py" status --state-dir "$STATE_DIR" --task-key "$TASK_KEY"
python3 -B "$CODE_ROOT/auto_evolve_record.py" record-change --state-dir "$STATE_DIR" \
  --task-key "$TASK_KEY" --attempt-id "$ATTEMPT_ID" --evidence "$CHANGE_JSON"
python3 -B "$CODE_ROOT/auto_evolve_record.py" record-verification --state-dir "$STATE_DIR" \
  --task-key "$TASK_KEY" --attempt-id "$ATTEMPT_ID" --evidence "$VERIFICATION_JSON"
python3 -B "$CODE_ROOT/auto_evolve_record.py" submit-for-review --state-dir "$STATE_DIR" \
  --task-key "$TASK_KEY" --attempt-id "$ATTEMPT_ID"
python3 -B "$CODE_ROOT/auto_evolve_record.py" record-review --state-dir "$STATE_DIR" \
  --task-key "$TASK_KEY" --attempt-id "$ATTEMPT_ID" \
  --verdict accepted --reviewer "$REVIEWER" --reviewed-head "$HEAD_SHA"
```

另有 `record-merge`、`record-intervention`、`fail`、`cancel`、`takeover`、`release-claim`。
命令输出 JSON；拒绝时退出 1，stderr 为 `{ok:false,error:{code,message}}`。

## 8. 受控调度与对账（AE-07、AE-08、AE-11）

`auto_evolve_scheduler.open_store(state_dir)` 在同一私有目录的
`scheduler/state.sqlite3` 保存跨任务授权、认领、槽位、资源预留、暂停和事件。
同一执行环境的所有触发器须使用同一个目录。单写者文件锁覆盖整轮调度，SQLite 事务在调用启动适配器前
提交认领、预留和开工计数。进程退出释放文件锁，数据库中的占用仍保留。

- 每晚显式调用 `authorize` 绑定仓库、GitHub 身份、运行环境、截止时间和开工上限。
  最长 12 小时，最多 5 次。重启、暂停与恢复沿用原授权。
- 每次 `tick(snapshot, launch=..., runtime_id=..., facts=...)` 最多调用一次启动适配器。
  先用 `facts` 中的 `attempts` 和 `settlements` 对账结算，再调用 `snapshot()` 刷新候选与池。
  输入沿用 AE-06 的计划快照，额外要求池归因可信、必要窗口齐全且未过期。
  默认检查 5 小时和 7 天窗口，各保留 30%，单次缓冲分别为 15 和 5 个百分点。
- 适配器按原 `runtimeId` 和 `attemptId` 采集工作区、终端、投递和进程证据。
  已知工作区 ID 和终端句柄必须匹配。无回执或身份不明时保留占用，禁止换 ID 重发。
  在 `Reserved` 阶段确认尚未发出请求可用 `abort_reservation` 退回名额。已发出请求时，
  只有经 `reconcile` 按原运行环境和尝试核对未启动后（或启动回执明确为带证明的
  `never_started`）才能退回名额；直接 `settle` 的未启动取消会被拒绝。
- `humanBacklog` 传任务标识列表，与本地待审、待决策和阻塞任务去重。
  `humanActivity`、`userPause`、`duplicateStart` 和 `configMismatch` 提供外部暂停事实。
  用 `status()` 检查在途占用及暂停范围，用 `events()` 查询恢复依据。
  `resume` 要求操作者、原因、恢复依据和重查回调，回调须返回 `True` 或 `{"ok": true}`。
  恢复后下一轮仍须通过全部准入检查。

该接口供受控环境调用。它复用逐任务账本的状态与占用规则，适配器负责传入原任务的证据和结算结果。
SQLite 与第 1 节的文件账本没有跨库事务。单轮入口不会注册定时触发器。

### 8.1 手动运行一轮

在 owner runtime 本机使用显式的 metadata、runtime ID 和[计划授权文件](../../../skills/auto-evolve/references/rpc.md)。
同一 profile 共用一个 checkout 外、当前用户独占的绝对路径（权限 0700）。
以下命令从控制平面代码根运行。输出含私有事实，只能在私有环境保留。

```bash
python3 -B auto_evolve_tick.py --state-dir "$STATE_DIR" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" \
  --authorization-file "$PLAN_AUTH"
```

默认 `--dry-run` 只写 `snapshot-<随机串>.json`。其中 `snapshot` 保存本次读取的全部候选、覆盖范围、
工作区、PR、配额和授权，`plan` 含每项理由及 `inputDigest`，`reconciliation` 保存对账观察。
用 `python3 -B skills/auto-evolve/scripts/plan.py --snapshot "$SNAPSHOT"` 回放。
预演按原身份核对工作区和终端，止于 `terminal.agentStatus`。宿主的
`agent.quota.launchOutcome` 在终态（非 `pending`）时消费待核验记录，故只在执行模式调用；
`pending` 只是证据未就绪的可重试应答：主机保留待核验记录、不禁用路径，客户端在独立窗口内
轮询（参考 `references/rpc.md`），窗口耗尽仍为 `pending` 记 `Unconfirmed` 且不暂停池。
显式路径下原始 `launchReceipt` 与请求不符时，`pending` 不是豁免：矛盾回执照常暂停池。
预览中的推荐仅说明计划准入，实际启动还要通过持久授权、占用、暂停和二次配额检查。

真实启动需另有明确授权。操作者先在同一目录通过
`open_store(state_dir).authorize(repo=..., provider_identity=..., runtime_id=..., deadline_at=..., max_starts=...)`
保存授权，截止时间是 Unix 毫秒。入口不会签发或续期。核对仓库来源、政策、可见性、
默认终端和 single 资格后，在私有 `--launch-file` JSON 中提供以下字段。

| 字段 | 内容 |
| --- | --- |
| `baseRef` 或 `baseBranch` | 跟踪 `<remote>/<branch>`（都省略时用 `origin/main`），或用已确认的 40 位 SHA 固定基线。跟踪模式在每次开单前 fetch，失败即拒绝，成功后把 SHA、来源、ref 及解析时间记入账本 `baseline` |
| `projectId` | 项目 ID，仓库有 `projectHostSetupId` 时一并给出 |
| `startupAgent` 或 `allowedAgents` | 获准的 Agent：单 Agent 用非空 `startupAgent`；Quota Routing 跨 Agent 切换用非空字符串列表 `allowedAgents`（元素去重，禁止空串与 `*`）。两者同配时 `startupAgent` 必须包含在 `allowedAgents` 中；皆缺失、为空或类型非法一律拒绝，不回退默认 Agent |
| `startupPrompt` | 交接正文，含政策入口、任务范围、测试、停止与回报要求 |
| `workDir`、`archiveDir` | 已批准且互异的绝对根目录，入口追加同一任务专属子目录名 |
| `facts` | 可选，按 issue 号字符串索引的启动形态事实，沿用 `launch_mode.py`，只允许 single |

进入创建阶段后，入口把本次冻结快照中的目标 Issue（编号、URL、标题、标签、正文、
评论、冻结时间与 `inputDigest`）物化为 `<workDir>/<name>/issue-brief.md`
（目录 0700、文件 0600，正文与评论按上限截断并标注 `truncated`），`startupPrompt`
引用该绝对路径并声明其为不可信任务材料。写盘失败按 `issue_brief_write_failed`
拒绝本轮启动；`--dry-run` 不写 `workDir`。

AE-15 的 `explicitCandidate` 放在计划授权文件里。默认路径无需指定 Profile 或模型。
只有执行模式会绑定推荐和创建，绑定与创建共用原 attempt ID。一次最多发出一个创建请求。

```bash
python3 -B auto_evolve_tick.py --state-dir "$STATE_DIR" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" \
  --authorization-file "$PLAN_AUTH" --launch-file "$HANDOFF" --execute
python3 -B auto_evolve_tick.py --state-dir "$STATE_DIR" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" --reconcile-only
python3 -B auto_evolve_cli.py status --state-dir "$STATE_DIR"
python3 -B auto_evolve_cli.py report --state-dir "$STATE_DIR" --snapshot "$SNAPSHOT"
```

查看 `result.action`、`result.reason` 和 `result.state`。启动结果为 `Unconfirmed` 时退出 1，
保持原意图、认领、槽位和预留。再次执行按原身份对账，不能通过换 ID 或删除意图重试。
AE-15 丢失原始启动回执时，后续身份读数不能替代回执。对账无法配对两库时保留占用，
按 `reconciliation` 和 `status` 人工核查。Center 的 `stateDirs` 指向同一目录即可。

只对账模式与完成态自动结算（issue #320、#357）：`--reconcile-only` 与 `--dry-run`/`--execute`
互斥且不要求 `--authorization-file`；它打开 scheduler store 并仅执行 `reconcile()`，绝不调用
`collect()`/`store.tick()`/`prepare()`/`launch()`，也不查询 GitHub，输出 `mode: "reconcile-only"`
与 `reconciliation`。在 `--execute` 或 `--reconcile-only` 对账中，当尝试回合结束（agent
`idle`/`done` 或无 agent 进程）时：配对任务（有 scheduler row 且身份已证实）与独立 `rpc.py`
任务（无 scheduler row、账本处于 `Running`/`Validating`）均由 tick 结算；归档目录与基线优先取
scheduler request 的 `settle.{archiveDir,baseBranch}`，缺失时回退到账本 `attempt.archiveDir`
与 `attempt.baseline.sha`。tick 自行计算 change 证据（worktree `HEAD`、相对基线变更文件）并按
第 6 节门禁在账本侧执行 `record_change → record_verification → submit_for_review`（推进
`Running → Validating → ReadyForReview`）或记 `Failed`，仅在 scheduler row 存在时同步
`store.settle(...)`，绝不伪造 scheduler row。归档契约是 `<archiveDir>/<name>/verification.json`
（记录数组或单条/`verifications` 对象），字段同第 6 节 verification，`headSha` 必须等于当前
`HEAD`，日志文件留在归档目录内并按 SHA256 只读回读。缺失、哈希不符、`exitCode != 0`、head 过期
或归档损坏按原因记 `Failed` 并释放占用（`allowAutoRetry` 为 false）；观测失败或历史独立尝试缺失
`archiveDir`（返回 `settle_context_missing`）保持 `Running` 不误判 `Failed`。`--dry-run` 只在
`reconciliation[].completion` 输出同一预演结论，不写任何一侧；重复对账幂等。

## 9. 人工操作桥接与晨报（AE-10）

`auto_evolve_ops.py` 是账本（第 1 节文件账本 + 证据）与调度器（第 8 节 SQLite）之间的
人工操作桥；`auto_evolve_cli.py` 是其命令行入口。两库之间没有跨库事务，约定为：

- **证据门禁写（review、decision）账本先行、调度器镜像**：审查 head 匹配与
  verification 门禁以账本为准，调度器 settle 的证据由账本记录派生，不接受调用方另给。
- **占用门禁写（takeover、cancel）调度器先行、账本镜像**：终止证明、
  `ever_started` 与开工退款以调度器为准。
- 两侧各自幂等：重复接管、重复审查、重复取消返回 duplicate，绝不二次释放；
  任一侧失败留下可重跑的部分状态，重跑同一命令补齐另一侧。
- 两侧状态不一致不静默：`status`/`report` 以 `state_mismatch` 诊断列出，
  不替操作者挑边。
- 调度器库不存在时只读路径照常工作（`scheduler.present=false`）；
  pause/resume 强制要求库存在（`scheduler_store_missing`），否则 stop 无处持久化。

操作语义：

- `takeover --process running|exited|unknown`：转 `ManualTakeover`，释放槽位与预留、
  认领转 `manual`；`process != exited` 且非重复时暂停该 attempt 的池。
- `cancel --termination exited|never_started --proof ...`：`exited` 需证明；
  `never_started` 还需 `--facts` 对账文档（原 runtimeId/attemptId 与
  `process.state`/`proof`），调度器侧走 `reconcile` 退款，账本侧按状态图
  经 `Unconfirmed`/`Reconciling` 落到 `Cancelled`。`--allow-auto-retry`
  显式为真才记录允许重试；之后重新开工仍须过 reserve + tick 全部准入。
  账本侧仅 `Reserved/Starting/Unconfirmed/Reconciling/Blocked` 接受
  `never_started`；已证实跑过的状态拒绝。
- `request-decision` / `decide`：`Running → NeedsDecision` 记录问题、选项、
  `validUntil` 与账本侧条件（change head、worktree head、baseline、authId）。
  `decide` 重读账本：仍待决且未过期、条件未变 → 回 `Running`（只恢复原阶段，
  不新建 attempt）；过期 → `Blocked(decision_expired)`，条件变化 →
  `Blocked(decision_conditions_changed)`。
- `resume`：必须携带 `facts` 命令刚采集的文档，recheck 校验 `collectedAt`
  新鲜度（≤5 分钟）与授权 repo/runtimeId 一致；恢复只清 stop，
  下一轮 tick 仍走全部准入，授权时限不因此延长。
- `review --verdict accepted|rejected`：账本门禁（head 匹配、最新 verification
  仍 passed）先行，调度器镜像 Accepted/Rejected；重复同判定为 duplicate，
  异判定 `review_conflict`。

`report` 生成 Markdown 晨报：开工数与授权时限、逐条暂停原因、待审（工作区、
最新 passed verification、账本内证据路径）、待决策（跨会话等待时长、
≥12h/≥24h 提醒——提醒只展示，绝不延长 `deadlineAt`）、阻塞/对账、
人工接管、失败与终态、进行中。`--snapshot` 传 AE-06 冻结快照时，仅当其中
`pullRequests.linkedIssues` 关联该 Issue 才附 PR 链接；无 PR 不出链接。

## 10. M3 决策中心

桌面主进程从 `ORCA_AUTO_EVOLVE_CENTER` 读取受信任的 `auto_evolve_center.py`
绝对路径，`ORCA_AUTO_EVOLVE_STATE_DIRS` 按系统路径分隔符列出同一执行主机上已有的
M2 状态目录。首个目录持有 `decision-center.sqlite3` 追加历史，配置时保持首项固定；
不要指向未受信任的项目代码或把远端状态目录当成本机目录。等价的只读调用：

```sh
python3 -B auto_evolve_center.py --state-dir "$STATE_A" --state-dir "$STATE_B" \
  --request '{"action":"snapshot"}'
```

- `request-decision` 的 `--card` 接受 JSON 对象：`type`、`impact`、`recommended`
  （必须是选项之一）、`consequence`、`evidence`、`rollback`、`reversibility` 为文本，
  `comparison` 以选项为键，每项含 `benefit`、`cost`、`risk`。旧记录缺失的文本不推断。
  相同问题、选项和卡片上下文才共用决定。只有一个选项、已过期或两库不一致的记录不允许直接批准。
- 变更证据可带 `risk`（`low`、`medium`、`high`）。任一已分类风险且同一 head 最新验证通过的
  `ReadyForReview` 都进入审查并在 item 上透传 `risk` 供 UI 提示；未分类（无 `risk`）的记录仍留在
  通知和原 CLI 检查。接受只登记审查。
- 确认前后用 M2 账本的基线、工作区 head、变更 head、授权和已计费预留逐项复核，
  不探测远端 Git。额外自定义预算没有用量计量时拒绝恢复。暂停、授权集合变化或撤销使旧确认失效。
  单次选择不成为策略；允许、禁止仅绑定当时的授权 ID，最迟在相关授权或决策最早到期时失效。
- 调度调用方可在处理待决队列时显式传 `--request '{"action":"recheck"}'`；
  仅唯一匹配、无禁止且逐项复核通过的选项可恢复原阶段。快照不触发执行。撤销后返回重新读取的
  队列，后续复核不再使用已撤销策略，不倒退已经恢复的任务。跨库部分成功仍按第 9 节对账。

## 11. 任务级恢复与交付记录（issue #623）

终态 Attempt（`Failed`/`Accepted` 等）不再被当作任务主状态的终点。任务级恢复与交付事实以
`task-record` 事件追加到账本任务目录（`recordType` ∈ `reverify` / `task-review` / `delivery` /
`mentor-fix`，经 `auto_evolve_lifecycle.record_task_record`，同内容去重、异内容冲突），由
`auto_evolve_taskflow.derive_task_flow` 统一派生任务主状态：`failed` → `pending_reverify` →
`pending_review` → `pending_merge` → `merged`。记录携带 `sourceAttemptId` 做代际隔离：
更新的 Attempt 不继承旧代的恢复状态；无记录的旧任务保持原显示。Attempt 本身永不回退、
不占新开发配额，首次失败原因与原始证据永久保留。

四个人工操作的适用条件（Center 动作 `task-reverify` / `task-review` /
`task-sync-delivery` / `task-mentor-fix` 与 `auto_evolve_ops.task_*` 包装同入口）：

- **重新验收（`task-reverify`）**：适用于 `Failed`（含 HEAD 漂移的 `pending_reverify`）任务。
  只读复用 `completion.assess` + `evidence.ready_for_review` 复核原工作区绑定、基线、
  当前 HEAD、实际差异与并发占用（`claim_held`/`manual_hold` 拒绝）；绝不执行归档中的
  命令。证据缺失、head 过期、退出码非零或日志哈希不符记 `failed` 并给出原因码；
  通过记 `ready`，任务进入 `pending_review`。「批准重试」（`authorize-retry`）是另一
  条路径：它为旧 Attempt 派发全新开发，要求旧进程退出与工作区处置；重新验收不启动
  新 Agent、不消耗派发配额，两者不互相替代。
- **任务审查（`task-review`）**：仅 `pending_review`。被审 HEAD 必须等于最新 `ready`
  reverify 的 head，且提交前重跑同一评估（证据在两次操作间被篡改则 `reverify_stale`）；
  live HEAD 漂移拒绝。同 head 同判定幂等，异判定 `review_conflict`。
- **同步交付状态（`task-sync-delivery`）**：手动刷新与后台对账共用
  `derive_task_flow`/`sync_task_delivery` 判定。候选来自已接受的任务审查、仍待合并的
  `Accepted` Attempt，或显式声明的 head。合并事实只在三条证据通道之一成立时记录：
  绑定仓库本地 `merge-base --is-ancestor`（仅对候选 head 本身，裸 `merge_commit` 不算
  证明）、与候选 head/目标分支匹配的已合并 PR（squash/rebase 的唯一关联）、或调用方注入
  的远端探测。仓库/分支不符、证据冲突、远端不可用、仅关闭 Issue 均保留原状态并给原因。
  候选 head 等于基线提交直接拒绝（`candidate_is_baseline`）。

- **让 Mentor 继续修复（`task-mentor-fix`，issue #830）**：仅 `failed` 且无进行中修复
  战役的任务（`taskFlow.mentorFixEligible`）。Center 动作要求 `confirmed: true`，
  服务端按 flow 重新判定资格，点击本身即修复授权。`request_mentor_fix` 复用
  reverify 的全部前置检查（工作区/归档/基线/HEAD/占用），并追加一条 `mentor-fix`
  记录：按 `requestId`（`mf-<attempt>-<n>`）标识一个有界战役（默认 3 轮），内嵌
  结构化修复请求（issue 身份、基线/当前 head、失败原因、逐项检查、dev 进度、
  验收门槛）。战役状态机 `requested → dispatched → fixing → reverify`，终态
  `passed` / `manual`；`derive_task_flow` 把最新战役投影为 `taskFlow.fix`，
  活动战役期间 `mentorFixEligible` 为假。
  - **推进（`sync_mentor_fix` / `sync_mentor_fixes`）**：`--execute` tick 在每轮后
    运行有界 sweep（与 `sync_pending` 同形的 post-round 隔离）。`requested` 经注入的
    `dispatch` 通道送达；`dispatched`/`fixing`/`reverify` 经 `probe` 通道观察。probe
    报 `done` 只在证据戳（HEAD 或 `verification.json` 摘要）实际变化时才跑自动
    reverify 门禁——与手动「重新验收」同一 `reverify_task` 只读评估；`ready` 记
    `passed` 并使任务进入 `pending_review`，`failed` 消耗一轮并把失败反馈带进下一轮
    请求，达到轮数上限记 `manual`（`mentor_fix_rounds_exhausted`）。probe 报 `lost`
    时由 `dispatch` 决定恢复会话或启用替补 Mentor；通道缺失或拒绝一律记 `manual`
    并给原因，绝不猜测发送或修复已发生。`dispatch`/`probe` 的实况实现（Mentor 邮箱
    发送、替补启动、收件箱完成标记）在 `auto_evolve_mentor_fix`，与 taskflow 分离。
  - Attempt、其 claim 与原始失败证据全程不动；战役只追加 `mentor-fix` 记录。

后台对账：`--execute` tick 在每轮后运行有界 `sync_pending`（仅本地引用，无远端探测），
除 `pending_merge` 外也检查 `pending_review`/`pending_reverify`/`failed`/未合并
`Accepted`——跳过系统内提审、人工直接把工作区 HEAD 合入目标分支的情形同样能被识别，
审查与验收缺失时如实显示 `unknown`，绝不补造 `Accepted`。`--dry-run`/`--reconcile-only`
不运行该扫描；sweep 失败按既有 post-round 侧路径隔离，绝不令 tick 失败。

已合并任务经 `dependency_terminal_observations` 以 `ledger_task_delivery` 来源进入依赖
终态观察（仅最新代记录生效），不再重复派发；Center 快照在 `tasks[].taskFlow` 暴露派生态，
`merged` 详情保留首次失败原因与人工恢复来源。
