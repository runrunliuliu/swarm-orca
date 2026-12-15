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
| Reserved | Starting |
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
终止或从未启动。未列出的边一律拒绝；终态再转换拒绝。`Cancelled` 必须带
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
  `mismatch` 带 expected/observed pool，其余为未知；不伪造观测到的 agent/model。
- 人工干预 `count`/`durationSeconds` 未记录时为 `null`；显式 `--none` 才是 0。

## 6. 证据 schema（AE-09）

| 证据 | 必填 | 规则 |
| --- | --- | --- |
| change | `worktree`（绝对）、`baseSha`/`headSha`（40 hex）、`changedPaths`、`producedAt`、`producer.attemptId` | producer 必须等于当前 attempt；`worktreeCheck` 默认 `not_checked` |
| verification | `command`、`cwd`（绝对）、`startedAt`/`finishedAt`、`exitCode`、`passed`、`headSha` | `passed == (exitCode == 0)`；可选日志路径 + SHA256，记录时读回校验 |
| review | `verdict`、`reviewer`、`reviewedHeadSha`、`at` | head 必须等于当前 change head |
| merge | `merged`；为 true 时 `commit` | 只有显式记录才有 true/false，否则未知 |

门禁：

- `Validating → ReadyForReview`：存在 change，且**当前 head 的最新 verification 为 passed**。
  缺失 → `verification_missing`；失败 → `verification_failed`；旧 head → `verification_stale`。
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
SQLite 与第 1 节的文件账本没有跨库事务。当前未接入真实创建 RPC、定时触发器或无人值守试点。
