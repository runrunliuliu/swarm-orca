# 任务 / 工作区 / 会话 / 运行 / charge 的对账设计（issue #211 P2）

状态：**设计提案，待评审。** 本文不实现任何存储或 UI 改动，也不承诺排期。存储结构与页面形态
由评审决定（issue #211 原文：「P2 的交付物是对账设计，存储和 UI 改动待评审决定」）。

范围：五个对象——**任务**、**工作区（worktree）**、**会话（provider session）**、**运行（run / task /
dispatch）**、**charge（预留与实际金额）**——之间的关联基数、唯一候选键、去重与幂等规则、金额来源分级、
失败时的界面表现。需求背景与 P0/P1 的交付范围见 [README](./README.md)。

写法约定：

- 每个事实性断言后面给出「来源：路径:行号」，行号以本文写作时的检出为准；只写结论不写来源的段落
  都是提案，不是现状。
- 示例中的 Run / Task / Dispatch / 会话 ID 一律是占位符（`run_A`、`ctx_a1`、`sess_a1`）。
- 「今天」= 当前检出实际行为；「应该」= 本文建议、尚需评审与实现。

---

## 0. 结论摘要

1. **五个对象之间今天没有一条持久化外键把它们串起来。** 任务/工作区/会话对账分散在四处互不 join
   的库：Orca 的 profile-state（`taskRecords` 域）、Orca 的 orchestration SQLite（runs / tasks /
   dispatch_contexts）、swarm 的 supervisor SQLite（charges）、swarm 的 usage ledger SQLite。
   四者的 reader 不同、进程不同、root 不同（两个 swarm 库也是各自独立的 root）。
   （来源：`orca/src/shared/task-records-types.ts:9-30`；`orca/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts:4-21`；
   `swarm/supervisor/store.py:52-76`；`swarm/swarm_ledger/ledger.py:143-145`）
2. **唯一能回答「这段用量属于哪一次派发」的候选键是 launch 级的 provider session 绑定**
   （`paneKey` + `processIncarnation` + `connectionId` + `launchToken(Hash)` → `providerSession.id`），
   它存在、被 `worker-show` 发布，但**只活在运行时**，不落库，也没有进入 `taskRecords`。
   （来源：`orca/src/main/runtime/orchestration/worker-provider-session.ts:55-105`；
   `orca/src/main/runtime/rpc/methods/orchestration/worker/worker-control.ts:69-88`）
3. **charge 今天没有任何写入方。** `store.py` 的 `reserve`/`cost` 在仓库内只有测试调用；
   唯一的执行器（`supervisor/engine.py`）已于 2026-11-19 退役，`cost-import` 命令随之删除。
   因此「一次运行预留了多少钱、实际记录了多少」目前是**库契约**，不是可显示的数据。
   （来源：`swarm/docs/supervisor.md:3-5`；`swarm/supervisor/store.py:134-182`；`swarm/tests/core/test_supervisor.py:131-162`）
4. **重试是新的 Dispatch 行，不是同一条记录的重放**（新 `ctx_` id + `retry_of_dispatch_id`），
   所以按 dispatch 粒度计费时它天然独立；但若 charge key 只到 task/run 粒度，`_reserve` 的幂等分支
   会把重试当成重放而**不再预留**——这是本文最需要评审拍板的一处成本。
   （来源：`orca/src/main/runtime/orchestration/db/worker-dispatch/worker-dispatch-start.ts:111-166`；
   `swarm/supervisor/store.py:145-150`）
5. `taskRecords` 领域**已经存在**（v1–v4，含 sessions / runs / gaps / usageSettlement），
   所以 P2 的开放项不是「是否新增 taskRecords 领域」，而是「是否在其中新增**对账**字段并升版本」。
   （来源：`orca/src/shared/task-records-types.ts:34-75,333-360`）

---

## 1. 五类对象与关联基数

### 1.1 关系图

```mermaid
erDiagram
  TASK ||--o{ DISPATCH : "1:N（重试=新行，retry_of_dispatch_id）"
  RUN ||--o{ TASK : "1:N（tasks.run_id）"
  RUN ||--o{ DISPATCH : "1:N（dispatch_contexts.run_id）"
  TASK_RECORD ||--o{ TASK_RECORD_BINDING : "1:N（binding = 任务用过的那个工作区）"
  WORKTREE ||--o{ TASK_RECORD_BINDING : "0..N（同一 worktree 可被多个任务/多次运行复用）"
  DISPATCH |o--o| PROVIDER_SESSION : "0..1，仅运行时可知"
  PROVIDER_SESSION }o--o{ WORKTREE : "N:M（会话可跨多个 location）"
  DISPATCH ||--o{ CHARGE : "0..N（粒度待决）"
  TASK_RECORD_BINDING ||--o{ TASK_RECORD_RUN : "0..16（provider claim 为合并键）"
```

读法：实线是**已经落库**的关系；`DISPATCH |o--o| PROVIDER_SESSION` 是目前唯一直接回答「会话属于哪次
派发」的边，但它只有 0..1 且只在运行时存在（§1.3）。

### 1.2 逐键能力表：能回答什么、不能回答什么

**唯一关联候选是 `provider` + 执行主机 + `sessionKey`**（即运行时 `providerSession.id`）：只有它
同时限定「谁的会话」与「在哪个执行主机上」。其余三个键都只能回答自己那一层，不能跨层。

| 键 | 落点 | 能回答 | 不能回答 |
| --- | --- | --- | --- |
| `worktreeId`（`worktree:<worktreeId>`） | usage 扫描的 `projectBreakdown.key`；`taskRecords.bindings[].worktreeId` | 「这个工作区累计多少 token / 多少钱」；整个任务在其活跃工作区上的合计 | 哪一次运行、哪一个 worker、哪一次重试；工作区被复用时两次运行不可分 |
| `provider` + 执行主机 + `sessionKey`（`providerSession.id`） | 运行时 `ExactWorkerProviderSession`；`taskRecords.runs[].providerSession` | 「这一条 provider 会话」；同会话续跑的唯一身份 | 没有 Orca 侧绑定时，会话属于哪次派发/哪个任务全不可知 |
| `run_id` | `runs.id`、`tasks.run_id`、`dispatch_contexts.run_id` | 「这一次 Run 包含哪些 task / dispatch」 | 哪一条 provider 会话产生了多少 token（运行库不存 token） |
| `dispatch_id`（`ctx_…`） | `dispatch_contexts.id`（PRIMARY KEY）、`worker_dispatches.dispatch_id` | 「这一次派发」；重试链（`retry_of_dispatch_id`）；执行主机（`host_scope`） | 该派发实际花了多少钱（仓库内没有写入方） |
| charge key | `charges.key`（PRIMARY KEY） | 「这一笔预留/实际金额」，幂等重放 | 它对应哪个 dispatch/task——`charges` 表里没有这两个字段 |

（来源：`orca/src/renderer/src/lib/task-workbench/task-workbench-selector-types.ts:129-134`；
`orca/src/shared/task-records-types.ts:230-246,333-360`；
`orca/src/main/runtime/orchestration/worker-provider-session.ts:55-105`；
`orca/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts:4-21`；
`orca/src/main/runtime/orchestration/db/schema/create-graph-tables-sql.ts:115-181`；
`swarm/supervisor/store.py:70-76`）

**`charges` 表本身没有任务维度。** DDL 只有 `key, goal, role, created, reserved, actual, source,
details`——任务/运行只能编码进 `key` 字符串或 `details` JSON，两者都不是可 join 的列。这是 §5 决策 2 的根据。

### 1.3 一或多 / 可空 / 何时缺失

| 关系 | 基数 | 可空 | 何时缺失，缺了会怎样 |
| --- | --- | --- | --- |
| task → dispatch | 1:N，N≥1 才算跑过 | 无 dispatch 的 task 是「从未开始」 | 只调度未启动时不存在；工作台显示空态而不是 0 |
| dispatch → provider session | **0..1** | 可空 | 非结构化 / 手工会话、远端（`connection_id` 非本地且无文件系统 provider）、runtime 重启后状态行不再匹配——`worker-show` 的 `providerSession` 直接是 `null` |
| provider session → worktree | **N:M** | 可空（会话可能无 cwd） | 会话的 `locationBreakdown` 可含多个 worktree（`hasMixedLocations`）；此时 `primaryWorktreeId` 只是展示用回退，不能当归属证据 |
| worktree → task | 0..N（复用） | — | 同一 worktree 先后服务两个任务/两次运行：worktree 级合计把两者加在一起，无法反推 |
| run → charge | 0..N | 0 | 今天恒为 0（无写入方，见 §0.3） |
| taskRecord binding → run | 0..16 | 可空数组 | v1 binding 没有 `runs` 字段，「没记录过」与「记录过但为空」是两种状态，只有后者由 `gaps` 解释 |

（来源：`orca/src/main/usage/usage-rollup-records.ts:61-80`；
`orca/src/main/runtime/rpc/methods/orchestration/worker/worker-control.ts:69-88`；
`orca/src/shared/task-records-types.ts:132-149,333-360`）

### 1.4 四处互不 join 的库（这是对账设计的第一约束）

| 库 | 内容 | 谁能读 | 关键限制 |
| --- | --- | --- | --- |
| Orca profile-state `taskRecords` | 任务实体、工作区绑定、sessions、runs（provider claim）、gaps、结算用量、证据归档声明 | Orca 主进程 / renderer | 只在「归档 / 删除前」写；不含 run_id、dispatch_id、charge |
| Orca orchestration SQLite | runs / tasks / dispatch_contexts / worker_dispatches | Orca 主进程，经 RPC 发布 | 不含 token、不含金额；`providerSession` 只在运行时近似 |
| swarm supervisor SQLite | `charges`（reserved / actual / source）、`events` | 仅 swarm 侧进程 | 仓库内无写入方；`goal` 是预算域，不是 Orca 的 run_id |
| swarm usage ledger SQLite | 每 Run 每 Agent 的 usage 样本（provider+session 窗口）+ 时长 | 仅 swarm 侧离线工具 | 独立 root，明确「separate from any Supervisor budget database」 |

（来源：`orca/src/shared/task-records-types.ts:9-30`；`orca/src/main/task-records/task-records-worktree-usage.ts:12-24`；
`swarm/supervisor/store.py:52-76`；`swarm/swarm_ledger/ledger.py:143-145,168-199,288-360`）

`swarm_ledger` 是唯一同时具备 `run_id`、`dispatch_id`、`provider`、`session_id`、`retry_of` 的地方
（`ledger.py:189` 记录 `retry_of`，`:302` 用 `digest([provider, session, begin])` 做样本键）。
它是 P2 想要的形状的**现成参考实现**，但它不写进 Orca，也不是 UI 的数据源。

---

## 2. 主线示例：同一工作区两次运行，第二次两个 worker 且一个重试

### 2.1 场景（占位 ID）

| 对象 | 值 |
| --- | --- |
| 任务 | `task_demo`（`task_…`，issue #0） |
| 工作区 | `wt_demo`（`repo_0::/checkout/demo`），两次运行复用同一个 |
| 运行 1 | `run_A`，1 个 worker：`ctx_a1`（会话 `sess_a1`） |
| 运行 2 | `run_B`，2 个 worker：`ctx_b1`（`sess_b1`）、`ctx_b2`（`sess_b2`）；`ctx_b2` 失败后重试成 `ctx_b3`（`retry_of_dispatch_id = ctx_b2`） |

这两次运行在库里留下的东西（全部按现有 schema）：

- `runs`：`run_A`、`run_B` 两行（`create-core-tables-sql.ts:4-21`）。
- `tasks`：`task_demo` 属 `run_B`（`tasks.run_id`）；`run_A` 里的同一逻辑任务在库中是**另一个 task 行**
  ——任务行是运行内实体，不是跨运行的逻辑任务（`create-graph-tables-sql.ts:115-140`）。
- `dispatch_contexts`：`ctx_a1`、`ctx_b1`、`ctx_b2`、`ctx_b3` 四行，都带 `run_id`/`task_id`；
  `ctx_b3.retry_of_dispatch_id = ctx_b2`（`create-graph-tables-sql.ts:143-181`、`:155`）。
- usage 扫描：`worktree:<wt_demo>` 一条合计（四次派发的 token 全在里面）。
- `taskRecords`：`task_demo` 的 binding 里 `worktreeId = wt_demo`，`runs[]` 以
  `provider|sessionKey:sessionId` 合并（最多 16 条），`usageSettlement` 在归档/删除时写一次。

### 2.2 每个会话归属哪次运行

| 会话 | 今天能确定的归属 | 依据 | 缺什么才能做到「归属到派发」 |
| --- | --- | --- | --- |
| `sess_a1` | 工作区 `wt_demo`（若 cwd 在 `wt_demo` 内） | cwd → 包含它的 worktree（`usage-worktree-resolver.ts:12-14,50-83`），事件 → `worktree:` 键（`usage-event-attribution.ts:26-47`） | 与 `ctx_a1` 的绑定：运行时 `providerSession` 可用时才有，且不落库 |
| `sess_b1` | 同上，**与 `sess_a1` 无法区分** | 同一个 `worktree:` 键 | 同上；另外两次运行同键 ⇒ 只能合计 |
| `sess_b2` / `sess_b3` | 同上 | 同上 | 同上；重试若复用同一 provider 会话，两者本就同一条会话行 |
| 未归属（无 cwd / 多个候选） | 无 | `cwd:` 或 `unscoped` 键（`usage-event-attribution.ts:36-42`）；antigravity 文本+2s 时间窗唯一命中才给 cwd，多个命中保持未知（`session-scanner-antigravity-history.ts:96-107`） | 需要更强的会话↔派发绑定，不能靠启发式 |

**会话归属的三种可用凭据，强度不同：**

1. **精确（launch 级）**：`paneKey + processIncarnation + connectionId + launchToken(Hash)` 选中
   `receivedAt >= observedAfter` 的状态行，取 `providerSession.id`（`worker-provider-session.ts:55-105`）。
   `worker-show` 已发布该字段，取不到就是 `null`（`worker-control.ts:69-88`）。
2. **窗口级（自动化）**：`sessionId` 精确匹配优先，否则 worktree + `[startedAt-5min, completedAt+5min]`；
   0 个候选 → `no_matching_session`，>1 → `ambiguous_session`（`claude-usage-automation-attribution.ts:6,66-92`）。
3. **启发式（文本+时间窗）**：antigravity history 的 unique prompt/time 匹配（`:96-107`）。

**结论：今天能回答「这个工作区用了多少」，不能回答「这次运行 / 这个 worker 用了多少」。** 后者只有凭据 1
能做到，而它只在运行时可达。

### 2.3 重试是否产生独立费用

两种情形分开回答，因为代码里它们是两条不同路径：

| 情形 | 是否独立计费 | 为什么 | 来源 |
| --- | --- | --- | --- |
| 重试是**新会话**（新 CLI 进程，新 `session_id`） | **是**，token 与（若有）charge 都独立 | 重试写入新的 `ctx_…` 行，`retry_of_dispatch_id` 指向前一次；usage 侧是新的 `sessionId`，扫描合计按会话行相加 | `worker-dispatch-start.ts:111-166`；`usage-rollup-records.ts:61-80` |
| 重试**续跑同一会话**（resume / fork） | **token 不重复计一次，但派发级不可分** | Claude/Codex 的 fork 会把父会话的历史复制进新文件；扫描用「跨文件归属」让每条 turn/record 只归一个文件，复制的历史只算一次。于是「工作区合计」正确，「两次派发各多少」无法从日志反推 | `orca/src/main/claude-usage/scanner.ts:99-110`；`orca/src/main/codex-usage/scanner.ts:94-120` |
| charge 侧 | 取决于 charge key 粒度（§5 决策 2） | `_reserve` 对**同 key + 同 goal + 同 role + 同金额**幂等返回，不新增预留；金额不同则报 `charge identity reused for different work` | `swarm/supervisor/store.py:141-161` |

推论：**若 charge key 只到 run/task 粒度，重试会被 `_reserve` 当成重放而不预留第二笔**——账面上重试免费。
这是本文要求「charge key 必须能编码 attempt（dispatch_id）」的实证理由，而不是风格偏好。
需要说清楚：满足这个要求的写入方**今天不存在**（§0.3），所以这是给未来实现定的约束，不是既有缺陷的修复。

### 2.4 去重与幂等键

| 层 | 键 | 语义 | 来源 |
| --- | --- | --- | --- |
| 日志扫描（文件级） | `parsedBytes` + `boundaryDigest` + `headDigest` + `physicalFileId` | 只从最后一条完整行之后续读；前缀被改写/轮转则冷重读；未闭合尾行不写入 resume 状态，避免下次重复计数 | `orca/src/main/codex-usage/types.ts:13-33`；`orca/src/main/codex-usage/codex-rollout-file-parse.ts:145-175` |
| 日志扫描（记录级） | `eventKey` / `ownedDedupeKeys` 的跨文件归属 | 每条记录只归一个文件；fork/复制历史不会被算两次（#8006） | `orca/src/main/codex-usage/scanner.ts:94-120`；`orca/src/main/claude-usage/scanner.ts:99-110` |
| 文件复用 | `mtime + size` 相等即复用上次投影 | 未见变化的文件只付 stat 成本 | `orca/src/main/claude-usage/scanner.ts:74-95` |
| ledger 样本 | `digest([provider, session, begin])` | **绝对窗口小计**，重复导入覆盖而非相加；窗口回退或小计回退报错 | `swarm/swarm_ledger/ledger.py:288-330` |
| ledger 跨 actor | 同一 `(provider, session)` 在**其他** Run/Agent 上出现时，要求时间窗不重叠、turn/request id 不重叠 | 「一条会话窗口不能被两个 actor 记两次」 | `swarm/swarm_ledger/ledger.py:342-357` |
| charge 预留 | `charges.key` PRIMARY KEY + `(goal, role, reserved)` 相等 | 重放幂等；身份复用但内容不同 → 报错 | `swarm/supervisor/store.py:145-150` |
| charge 实际 | `key` + `(actual, source, details)` 完全相等 | 重放幂等；不等 → `conflicting duplicate cost`；未知 key → `unknown charge key` | `swarm/supervisor/store.py:170-182` |
| taskRecords run | `provider \| key:id`（`taskRecordRunClaimKey`） | 重放快照=更新行，不是追加 | `orca/src/shared/task-records-types.ts:284-286` |
| Peer swarm 预释放快照 | `run_id + dispatch_id + agent_id` | 每 Dispatch 一份，`final: false`，禁止二次覆盖 | `swarm/worker_usage_preserve.py:20-60`；`swarm/peer_swarm/usage.py:31-53` |

同一份日志被扫两遍、同一段日志被追加、同一条 charge 被重放：三种「重复」各自有键，但它们**不共享**
一条键。跨库去重今天不存在（例如「这条扫描会话」与「这条 ledger 样本」之间）。

### 2.5 reserved / actual / estimated 分别来自哪里

| 字段 | 来源 | 空值含义 | 今天界面 |
| --- | --- | --- | --- |
| `reserved`（微 USD 整数，NOT NULL） | `_reserve` 从配置 `coordinator_reservation_micro_usd` / `worker_reservation_micro_usd` 取，按 `role` 选一支 | 不会有空值 | 无界面 |
| `actual`（微 USD 整数，可空） | `cost(key, actual, source, details)`；要求非负整数 + 非空 `source` 字符串（证据） | `NULL` = **尚未回填**，不是 0 | 无界面 |
| `source` / `details` | 与 `actual` 同一事务写入 | `NULL` = 没有证据，等同于未回填 | 无界面 |
| `estimatedCostUsd`（扫描侧美元浮点） | provider 自带 cost 或本地价目表推算（§3） | `null` = 未定价，**不是 $0** | 统计概览「已定价部分」、工作台 Spend |
| `known_actual_micro_usd` / `unknown_actual_count` | `totals()` 分别求「已回填之和」与「未回填笔数」 | `unknown_actual_count > 0` 表示「有笔数没金额」 | 无界面 |

（来源：`swarm/supervisor/store.py:70-76,141-168`；本 Run 的 `swarm/config.example.json:38-43`
把四个预算值都示例为 `null`，即「不限额」，与任务源「预算不限额」一致）

**actual 尚未回填时这一行长什么样**（应用层形状，来自 `charge_rows` 的列）：

```json
{ "key": "charge_demo_ctx_b2", "goal": "goal_demo", "role": "worker",
  "created": 0.0, "reserved": 250000, "actual": null, "source": null, "details": null }
```

三个正确读法，缺一不可：

- 计费用 `charged_micro_usd`：`actual if actual is not None else reserved`——**未回填按预留额计入**（保守）；
- 报账用 `known_actual_micro_usd`：只加已回填的，`NULL` 记 0 但**必须**同时给出 `unknown_actual_count`，
  否则「未知」被读成「免费」；
- 界面必须写「预留 250000 微 USD，实际未回填（1 笔）」，不能只印一个金额。

（来源：`swarm/supervisor/store.py:163-168`）

### 2.6 estimated 与 actual 冲突时谁赢

现状里两者**互不相见**，所以「谁赢」不是既有规则，而是缺一条规则：

- 预算门禁用**自己的口径**（`charged_micro_usd` = actual 优先、否则 reserved），从不读扫描估算
  （`swarm/supervisor/store.py:155-159,163-168`）。README 的「预算门禁继续使用自身口径」与此一致。
- 扫描侧只产 `estimatedCostUsd`，且允许多 provider 非空值**相加**并标为「已定价部分」
  （`orca/src/renderer/src/components/stats/usage-overview-model.ts:35-53,79`、
  `usage-provider-normalization.ts:103-127`）。
- `cost()` 只在 `actual > reserved` 时触发 `pause("actual_cost_exceeded_reservation")`
  （`swarm/supervisor/store.py:180-182`）——系统把「实际超预留」当安全事件，不当静默覆盖。

**建议（待评审）**：一旦某个 charge key 回填了 `actual`，它就是该粒度的**结算值**；`estimated` 降级为
「估算」并保留来源标签，两者同屏但不相加。没有回填时只显示估算并注明「实际未回填」。不这么做的话，
同一块界面会出现两个都叫「费用」的数。

---

## 3. 金额来源分级

### 3.1 四级（含「混合」）

| 级别 | 判据 | 代码证据 | 语义 |
| --- | --- | --- | --- |
| **provider 自带 cost** | 日志里带价格，且 `totalFromProvider === true` | `orca/src/shared/pi-usage-types.ts:15-34`（`PiUsageCostSource: 'provider'`）；`orca/src/main/pi-usage/store.ts:100-111` | 提供方自己报告的金额，最接近账单 |
| **本地价目估算** | 有本地价目表命中，由 token × 价目算出 | `orca/src/main/codex-usage/codex-model-pricing.ts:11-14` + `codex-usage-cost-estimate.ts:32-44`；`orca/src/main/claude-usage/claude-model-pricing.ts:213-235`；pi 的 `'estimated'` 分支（`pi-usage/store.ts:107-110`） | 「按公开价目折算」，**不是实付** |
| **混合** | 部分轮次 provider 价、部分估算；或部分轮次无价 | `PiUsageCostSource: 'mixed'` + `hasUnpricedModels`（`pi-usage-types.ts:15-34`）；codex 的 `hasUnpricedModels`（`codex-usage-rollup-projections.ts:32-74`） | 有金额但**不完整**，必须与「已定价部分」同屏 |
| **未知（未定价）** | 模型不在价目表 / 该轮无价 | `estimateCostUsd` 返回 `null`（`codex-usage-cost-estimate.ts:34-38`、`claude-model-pricing.ts:222-226`）；扫描汇总 `estimatedCostUsd: null`（`codex-usage-rollup-projections.ts:73`） | `null`，**永不写 0**；token 仍然保留 |

charge 的实际金额是**第四种**、与上面三级都不同的东西：它不是估算，是带 `source` 证据的整数微 USD
（`swarm/supervisor/store.py:170-171`）。

### 3.2 可以相加 / 不得相加

| 场景 | 能否相加 | 理由与现状 |
| --- | --- | --- |
| 同一 provider、同一级别、同一时间窗内的行 | **可以** | 同一价目表同一口径；`sumRows` 就是求和，但**任一行 `null` 则整块 `null`**（`task-workbench-usage.ts:27-36`） |
| 不同 provider 的估算金额 | 可以相加，但**必须标「已定价部分」** | 现状即如此：`sumKnown` 相加非空值，`hasPartialCost` 在「某个有数据的 provider 估算为 null」时为真（`usage-overview-model.ts:35-53`），界面文案 `… · other usage unpriced`（`:117-129`） |
| provider 自带 cost 与本地估算混在一列 | **不得**相加成一个无标签的数 | 两者语义不同（实付 vs 折算）。pi 的 `costSource` 已经在数据层区分（`pi-usage-types.ts:15-34`），但概览目前只接收 claude/codex/opencode/muse 四家（`usage-overview-model.ts:15-20`），**混算尚未发生，风险在 P1 接入 pi 之后** |
| 扫描估算 与 charge actual | **不得**相加 | 一个是折算，一个是带证据的结算；同屏展示也要分开标注（§2.6） |
| reserved 与 actual | 不能相加；是「二选一取保守值」 | `charged_micro_usd` 用 `actual if not None else reserved`（`swarm/supervisor/store.py:166`）——相加会重复计同一笔 |
| 跨 Run 的 charge | 可以相加（预算就是这么用的），但**不能**与 usage 估算相加 | `totals(goal=…)` 按 goal 聚合（`store.py:163-168`）；usage 没有 goal 维度 |

**一条硬规则（现状已实现，应保留）**：一个未知永远不参与加法，也不被 0 顶替——
`tokens: number | null`、`costUsd: number | null`，注释明确「Null when unknown … Never 0」
（`task-workbench-selector-types.ts:175-184`）；`UsageStatus` 里除 `available` 外一律无金额
（`task-workbench-usage-status.ts:98-100`）。

---

## 4. 失败案例表

「当前会显示什么」是照现有代码推的；「正确应该显示什么」是本文建议；「缺什么信号」是实现前提。

| # | 场景 | 当前会显示什么 | 正确应该显示什么 | 缺什么信号才能做到 |
| --- | --- | --- | --- | --- |
| 1 | **会话无法归属**（无 cwd / 多候选） | 工作区行 `no_matching_session`（`task-workbench-usage.ts:100-108`）；或落到 `cwd:`/`unscoped` 键，不进任何 `worktree:` 行（`usage-event-attribution.ts:36-42`） | 保留 token，标「未归属」并给出条数，不摊到任何任务 | 已有：`unattributedSessions` 是**入参**（`task-workbench-selector-types.ts:167-168`），但今天没有调用方计算它；需要一次「按 scope 扫全量、按工作区反查」的会话归属任务 |
| 2 | **一次运行两个 worker，且其中一个重试** | 一个 `worktree:<id>` 合计，无工人级拆分；重试的 token 若新会话则已含在合计里，若续跑则连会话行都不新增 | 分派发列出 3 行（`ctx_b1`/`ctx_b2`/`ctx_b3`），并标 `ctx_b3` 是 `ctx_b2` 的重试；合计可核对 | 缺：把运行时 `providerSession` 落库（或落成 `taskRecords` run 的 `dispatchId`）；缺 charge key 的 attempt 粒度（§5 决策 2） |
| 3 | **charge 实际金额未回填** | 无界面（仓库内没有读 charges 的 UI/RPC） | 「预留 X，实际未回填（n 笔）」；合计用 `charged_micro_usd` 并单列 `unknown_actual_count` | 缺：写入方（`reserve`/`cost` 无生产调用）、以及一个把 charges 读到 Orca 的只读通道 |
| 4 | **同一工作区被复用** | 两次运行、两个任务（若跨任务）在同一条 `worktree:` 键上相加；工作台无法拆分 | 保留工作区合计，同时按运行/任务给出可加总到它的分项；跨任务复用时明确「本任务只占合计的一部分」或直接判未知 | 缺：工作区 ↔ 运行的持久化关联（今天只有 cwd 包含关系） |
| 5 | **日志截断 / 轮转** | Codex：前缀摘要不符即冷重读，不合并不一致前缀；未闭合尾行不计入 resume 点（`codex-rollout-file-parse.ts:145-175`）。Claude：`mtime+size` 相等才复用（`claude-usage/scanner.ts:74-95`） | 与现状一致：宁可重读也不重复计数；截断导致历史丢失时应标「数据可能不完整」而不是静默变小 | 缺：扫描侧没有「本文件历史曾被截断」的上报位。`TaskRecordTranscriptCheck`（dev/ino/mtime/size，`task-records-types.ts:163-179`）是现成的形状，但只用于 transcript 检查，未用于 usage 源 |
| 6 | **模型无价格** | 概览金额 `— · Unpriced`（`usage-overview-model.ts:117-122`）；有部分定价时 `Priced portion: …`；工作区行 `unpriced` 但仍带 token（`task-workbench-usage.ts:116`） | 与现状一致；额外要求「未知模型」聚合可见（哪几个模型没有价格） | 已有：`hasUnpricedModels`（`codex-usage-rollup-projections.ts:56,74`）；缺：按模型列出未定价清单的投影 |
| 7 | **会话跨多个工作区**（补充） | 会话行 `hasMixedLocations = true`（`usage-rollup-records.ts:61-80`）；工作在两个 worktree 的合计里各算一次是**可能**的 | 按 location 拆分（`locationBreakdown` 已经是拆分后的形状），并标「会话跨工作区」 | 已有拆分数据；缺：选择 `primaryWorktreeId` 之外的展示规则 |
| 8 | **provider 无法识别**（手工/未知 agent） | `TaskRecordSession.provider` 可空；无 provider ⇒ 无 token 桶 ⇒ 行 `unattributed`（`task-records-types.ts:187-198`；`task-workbench-history-settlement.ts:22-28`） | 与现状一致：agent 可归属、token 未知；不得因为缺 provider 就把 token 记 0 | 无（这条已是正确行为，列入表中作为回归基准） |

---

## 5. 待评审决策清单

每项只给代价，不替评审拍板。

### 决策 1：`taskRecords` 里加不加对账字段？

**前提修正**：领域已存在（`task-records-types.ts:34-75`），P2 原文的「是否新增 `taskRecords` 领域」
在代码层面已经关闭。真正待决的是：是否在其中新增 `dispatchId` / `runId` / `chargeKey` 之类的对账字段。

| 选项 | 代价 |
| --- | --- |
| **A. 加字段，升 `TASK_RECORD_SCHEMA_VERSION` 到 5** | 旧 build 读到 v5 会**整域拒绝**而不是丢字段（既有设计如此，`:44-75`）；一次写入就把整条记录抬到 v5。收益是「归档/删除后仍能说明哪次派发花了多少」 |
| **B. 不加，对账只活在运行时 / swarm 侧** | 无需迁移、无 round-trip 风险；但工作区一旦归档或删除，派发级归属就永久丢失，只剩 worktree 级结算（`task-records-worktree-usage.ts:12-24` 的写入点也拿不到 dispatch 粒度） |

### 决策 2：charge key 的粒度

| 选项 | 代价 |
| --- | --- |
| **A. 每 dispatch 一个 key（能编码 `ctx_…`）** | 重试天然独立计费；但 4 次派发 = 4 笔预留，预留总额随派发次数上涨，预算门禁更早触发（`store.py:155-159`）。且 `charges` 表没有 dispatch 列，只能把 id 编进 `key` 或 `details`——不可 join |
| **B. 每 run（或 task）一个 key** | 预留稳定、笔数少；但 `_reserve` 的同 key 幂等会把重试当重放（`store.py:145-150`），重试在账面上免费。金额若不同则直接报错，即重试根本跑不起来（取决于实现是否复算金额） |

### 决策 3：要不要落库「会话 ↔ 派发」绑定

| 选项 | 代价 |
| --- | --- |
| **A. 落库**（把 `providerSession.id` + `dispatchId` 写进持久层） | 得到 §2.2 的「精确」级归属，可支撑派发级与重试级拆分；成本是新增写入路径与一条隐私边界（会话 id 是外部标识，需与 `taskRecords` 现有「只存路径与 check values」的克制一致，`task-records-types.ts:151-179`） |
| **B. 不落库，只在运行时用** | 零新存储；但 `worker-show` 的 `providerSession` 已经证明会因重启/终端释放而变 `null`（`worker-control.ts:69-88`），重试级对账在事后不可重建 |

### 决策 4：UI 是否显示「未归属」行

| 选项 | 代价 |
| --- | --- |
| **A. 显示**（工作区/任务之外一行「n 个会话未归属」） | 用户能看到缺口，符合「未知不写 0」；代价是 `unattributedSessions` 需要一个真正的计算者（今天只是入参默认 0，`task-workbench-usage.ts:84-85`），且跨 scope 扫描有成本 |
| **B. 不显示，只在不完整时降级为不可用** | 无新扫描；但读者无法区分「没有未归属会话」与「没算过」 |

### 决策 5：estimated 与 actual 同屏时的优先级

| 选项 | 代价 |
| --- | --- |
| **A. actual 存在即以 actual 为准，estimated 降级标注** | 与预算门禁口径一致（`store.py:163-168`），不会出现两个「费用」；代价是需定义「部分回填」的显示（有些笔有 actual，有些没有） |
| **B. 两者并列，不相加** | 信息最全；代价是界面需要解释两套口径，窄窗下放不下（工作台已有降级顺序，见 `task-workbench/README.md:443-445`） |

### 决策 6：`charges` 是否补一列 `dispatch_id` / `run_id`

| 选项 | 代价 |
| --- | --- |
| **A. 加列** | 可 join、可查询、可被 RPC 投影；代价是私有库 schema 迁移，且该库今天**没有生产写入方**（`supervisor.md:3-5`），先加列等于给不存在的写入方定契约 |
| **B. 继续编码进 `key`/`details`** | 无迁移；代价是唯一性/校验只能靠约定，`unknown charge key` 这类错误要到运行时才暴露（`store.py:174`） |

### 决策 7：README 里「Supervisor charges」那一行怎么处理

现状：README §页面与数据来源 已把「一次运行预留了多少钱，实际记录了多少钱 / Supervisor charges」
列为**入口**（`README.md:14`）。而今天该入口没有数据源（§0.3）。

| 选项 | 代价 |
| --- | --- |
| **A. 保留为设计意图，标注「待实现」** | 读者不会被误导，但需要在 README 里多一行状态标注（本轮按 issue #211 P2 的约束只改了 §P2 的一句链接） |
| **B. 先移出表格，等有写入方再放回** | 表格只说已实现的事；代价是 P2 的目标读者看不到这条需求 |

（本轮只改了 §P2 的一句链接，A/B 留给评审。）

---

## 6. 证据索引

复核命令（只读，均在仓库 checkout 根目录执行）：

```bash
git grep -n "providerSession" -- 'orca/src/main/runtime/rpc/methods/orchestration/worker/'
git grep -n "def reserve\|def cost\|def totals\|CREATE TABLE IF NOT EXISTS charges" -- swarm/supervisor/store.py
git grep -n "retry_of_dispatch_id\|host_scope" -- 'orca/src/main/runtime/orchestration/db/schema/'
git grep -n "skey = \|overlapping session attribution" -- swarm/swarm_ledger/ledger.py
git grep -n "taskRecordRunClaimKey\|TASK_RECORD_GAP_KINDS" -- orca/src/shared/task-records-types.ts
```

| 断言 | 位置 |
| --- | --- |
| worktree 级精确键、永不子串、未知不写 0 | `orca/src/renderer/src/lib/task-workbench/task-workbench-usage.ts:10-18,27-36,89-121` |
| `worktree:` 键的唯一拼写处 | `orca/src/renderer/src/lib/task-workbench/task-workbench-selector-types.ts:129-134` |
| 用量状态词与原因句 | `orca/src/renderer/src/components/task-workbench/task-workbench-usage-status.ts:15-25,86-100` |
| `SpendView` 的 available / unavailable 两臂 | `orca/src/renderer/src/components/task-workbench/task-workbench-view.ts:51-73` |
| cwd → worktree，落在所有工作区之外即 null | `orca/src/main/usage/usage-worktree-resolver.ts:12-14,50-83` |
| 事件的 `worktree:`/`cwd:`/`unscoped` 键 | `orca/src/main/usage/usage-event-attribution.ts:26-47` |
| 会话可跨多个 location | `orca/src/main/usage/usage-rollup-records.ts:61-80` |
| antigravity 2s 时间窗唯一匹配，多个即未知 | `orca/src/main/ai-vault/session-scanner-antigravity-history.ts:6,96-107` |
| 自动化归因：精确 sessionId 优先，其次时间窗，0/多个各一态 | `orca/src/main/claude-usage/claude-usage-automation-attribution.ts:66-92,127-139` |
| 运行时会话绑定的选择条件（launch token、incarnation、receivedAt） | `orca/src/main/runtime/orchestration/worker-provider-session.ts:55-105` |
| `worker-show` 发布 `providerSession`，取不到为 null | `orca/src/main/runtime/rpc/methods/orchestration/worker/worker-control.ts:69-88` |
| provider 会话元数据（key/id/transcriptPath） | `orca/src/shared/agent-session-resume.ts:32-44` |
| runs / tasks / dispatch_contexts 的列与主键 | `orca/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts:4-21`、`create-graph-tables-sql.ts:115-181` |
| 重试 = 新 dispatch 行 + `retry_of_dispatch_id` | `orca/src/main/runtime/orchestration/db/worker-dispatch/worker-dispatch-start.ts:111-166` |
| `dispatch` 投影不发布 `assignee_orca_session_id` | `orca/src/main/runtime/rpc/methods/orchestration/worker/worker-observation.ts:197-223` |
| `taskRecords` 版本、上限、sessions/runs/gaps/settlement | `orca/src/shared/task-records-types.ts:34-75,132-149,187-246,247-286,297-360` |
| 结算在「工作区不再可读之前」写一次 | `orca/src/main/task-records/task-records-worktree-usage.ts:12-24` |
| charges DDL（无 run/task 列）与幂等/冲突规则 | `swarm/supervisor/store.py:70-76,141-182,213-214` |
| 预算门禁口径（actual 优先，否则 reserved） | `swarm/supervisor/store.py:155-168` |
| 控制器退役、`cost-import` 已删、仓库内无重试执行器 | `swarm/docs/supervisor.md:3-5,41-45` |
| ledger 的样本键、跨 actor 重叠拒绝、final/partial/unknown | `swarm/swarm_ledger/ledger.py:288-360,363-404` |
| Peer swarm 每 Dispatch 预释放快照，未知不写 0 | `swarm/worker_usage_preserve.py:20-60`；`swarm/peer_swarm/usage.py:31-53,78-94` |
| Codex/Claude 的跨文件去重与 resume 前缀校验 | `orca/src/main/codex-usage/scanner.ts:94-120`、`codex-rollout-file-parse.ts:145-175`、`orca/src/main/claude-usage/scanner.ts:74-110` |
| 价目表与未定价返回 null | `orca/src/main/codex-usage/codex-model-pricing.ts:11-14`、`codex-usage-cost-estimate.ts:32-44`、`orca/src/main/claude-usage/claude-model-pricing.ts:213-235` |
| 概览金额相加并标「已定价部分」 | `orca/src/renderer/src/components/stats/usage-overview-model.ts:35-53,79,117-129` |
| pi 的 costSource 四级（P1 同批交付，合入前不在 main） | `orca/src/shared/pi-usage-types.ts:15-34`；`orca/src/main/pi-usage/store.ts:100-111` |
