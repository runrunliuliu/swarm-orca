# M0 决策记录：Peer Swarm 控制器身份、Board 授权与执行契约（D1 / issue #136）

> **状态：决策记录，已收敛接口，未实现、未部署、未 live 核验。** 设计基线是
> [`peer-swarm-board.md` @ 927cdfa3](peer-swarm-board.md)（= 本文的父文档）。本 D1 变更同时修正父文档
> §4.2 的 deadline 句（从"guardian 调 worker-stop/release"改为"strict Run 无免 owner 停止路径，N3 前
> BLOCKED"）；此后对父文档只增补状态行与指针，不再改正文契约。本文只回答该文档 §6
> 「M0 decisions that must close」的五问、冻结 D2–D6 的交接接口，并把需要新增的原生能力单列为
> N1/N2；它**不**授权创建 Run/终端、启动 Agent/评测、部署、重启、改权限、故障注入、合并或迁移。
>
> 冲突处理：父文档的正文契约仍然有效，本文只**补**它留给 M0 的空位（路由、字段、拒绝码、owner）。
> 若某条实现与本文不一致，先改本文并列出受影响的 D2–D6，不允许静默把草案当已实现能力。
>
> **原生 live 核验 = BLOCKED**（未获单独授权）。§1 的证据全部是只读源码/文档复核；任何"可工作"
> 的说法都只是代码级映射，不是实机结论，也不是 A1 验收。

## 0. 一页结论

| # | M0 问题 | 决策 | 状态 |
| --- | --- | --- | --- |
| 1 | 非 LLM 控制器能否取得并保持 caller proof？ | 现行受支持启动面**不能**；需要一个显式的 controller 启动角色与可恢复的授权记录 → **N1**。live 核验 BLOCKED。 | 冻结（N1 前置） |
| 2 | scheduler/controller 死掉后谁按 deadline 停？ | 原生侧只有「终端守护进程 + 它的 systemd scope」，**没有** deadline 计时器；且 granted（strict）Run 的 stop/release 需要 pinned coordinator 的 live proof，**不存在**独立主机 guardian 路由。截止兜底 = controller 活着时由它自己停；controller 死则 Run 永久 fenced，需 **N3**（原生 operator stop/release 权限）。 | 冻结（N3 前置；无人值守未宣称） |
| 3 | 哪个 observer authority 能看/导出而 Worker 不能借它绕过审计？ | 「已验证 Run owner」或「持有控制面 bearer 且不携带本 Run 成员证据的调用者」；desktop 主进程与 orcad 必须走同一个判定；同 UID 不是安全边界。 | 冻结 |
| 4 | composer → scheduler → 每 Run owner 的版本化 launch/status/stop 桥？ | 新增 `orchestration.peer.*`（`peerLaunch`/`peerStatus`/`peerStop`）+ `orchestration.peer.v1`；renderer 不携带任何凭据或终端句柄 → **N2**。 | 冻结（N2 前置） |
| 5 | 无 issue 的 trial 用哪个归档 adapter？usage/transcript 在 release 前哪个窗口还能读？ | 复用同一个 `index.jsonl`，新增 `trial` 键与 `trial-<id>-<slug>` 命名；usage 只在 `settled → released` 之间可读，且当前只有配置的 provider adapter 覆盖。 | 冻结 |

**开发前置（阻塞关系）**：D4 依赖 N1（控制器身份）+ N2（launch/status/stop 桥）；D6 依赖 N2；
D2/D3/D5 不被 N1/N2 阻塞，可按本文接口并行。本文不创建这些 issue，只给出可提交的范围。

## 1. 证据等级、已验证与未验证

已做（只读，本 worktree 内）：

- 逐条读取 `orca/src/main/runtime/**` 的 caller proof、Run create、grant、worker 生命周期、退休、
  mailbox、terminal create 代码路径，行号见各节；
- 读取 `orca/docs/reference/strict-coordinator.md`、`orca/docs/reference/orcad-operations.md`、
  `swarm/deploy/orca-server/run`、`swarm/delivery_archive.py`、`swarm/worker-usage-preserve.md`。

未做（因此**不能**作为本记录的正确性证据）：

- 任何 live 原生操作：创建终端/严格 Run、两个不同 Run owner、停止/退休、usage 捕获、归档读回。
  这些都需要单独授权（目标 runtime、模型/profile、max_workers、预算、期限、"允许的故障范围"）。
- 任何新的 vitest/unittest：本文不新增代码，也没有为 D1 新增可执行断言；下表 D/I/L 是**交给**
  D2–D6 的矩阵，不是 D1 的通过项。
- 未在隔离环境验证 TLS/SSH/WSL 执行宿主上的行为；§7 的 guardian 只在 Linux + user systemd 有证据。

因此本记录的措辞一律是「代码级事实 / 冻结契约 / 待 N 实现 / BLOCKED」，没有「已验证可用」。

## 2. D1-1 非 LLM 控制器的 caller proof（问题 1）

### 2.1 今天的 proof 是怎么构造和校验的（代码级事实）

1. **证据来自调用进程自己的环境**：`ORCA_TERMINAL_HANDLE`、`ORCA_PANE_KEY`、
   `ORCA_AGENT_LAUNCH_TOKEN`（+ 远端 host stamp），见
   `orca/src/shared/orchestration-compatibility-evidence.ts:48-80`；CLI 只从自己的 env 读取并随
   RPC 发出（`orca/src/cli/runtime/orchestration-compatibility-envelope.ts`）。
2. **服务端把它绑到活 PTY**：`verifyOrchestrationCompatibilityCaller` 要求
   `getOrchestrationDispatchAuthority(handle)` 返回的终端存在、`paneKey` 与声明一致、
   `sha256(pty.launchToken) === launchTokenHash`、`processIncarnation` 与 host scope 匹配
   （`orca/src/main/runtime/orca-runtime-verify-orchestration-compatibility-caller.ts:17-70`）。
3. **新启动可以跳过 hook 证明**：`currentRuntimeLaunchSufficient: true` 时，只要是
   `current_runtime` provenance 且 pane 精确匹配，就直接返回 authority
   （同上 `:61-73`）；`requireStrictTerminalCaller` 就是这样调用的，并明确「`--from` 不是证明」
   （`orca/src/main/runtime/rpc/strict-coordinator-authority.ts:16-29`）。
4. **launch token 只在 `launchConfig` 存在时铸造**：
   `const launchToken = launchOpts.launchConfig ? (launchOpts.launchToken ?? randomUUID()) : undefined`，
   随后注入 `ORCA_AGENT_LAUNCH_TOKEN` 并写进内存 PTY 记录
   （`orca/src/main/runtime/orca-runtime-create-terminal.ts:82-88`、`:238-239`）。
5. **持久/恢复侧只认 TUI agent**：`ptysById` 的 `launchToken` 是内存态；
   `registerPersistedPtySpawn` 只在 `isTuiAgent(agentLaunchAuthority.launchAgent)` 时恢复它
   （`orca/src/main/runtime/orca-runtime-register-pty.ts:102-117`），而 agent launch authority
   本身的准入也要求 `isTuiAgent` + spawn env 里的 token 相等
   （`orca/src/main/ipc/pty/pane/launch-authority.ts:8-31`）。运行时重启后，恢复路径要么来自
   这条持久记录，要么来自 `findAttestedRestoredLaunchTokenHash` 的 agent-hook 证据
   （`orca-runtime-verify-orchestration-compatibility-caller.ts:159-186`）——两者都需要 TUI agent。
6. **CLI 没有非 agent 的 token 铸造面**：`orca terminal create` 只发 `startupAgent`（TUI 白名单）
   或 `command`，且 `--agent` 与 `--command` 互斥
   （`orca/src/cli/handlers/terminal.ts:162-235`）；参数表里没有 `launchConfig`/`launchToken`。
7. **内部 RPC 面确实透传 `launchConfig`**：`terminal.create` 原样转发
   `launchConfig`/`launchToken`（`orca/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts:47-100`，
   参数定义 `orca/src/shared/rpc-contract/terminal-unary-params.ts:164-200`）。这是 renderer/内部 IPC
   的启动形状，不是文档化的启动契约。

### 2.2 启动路径矩阵

| 路径 | 有 proof？ | 非 LLM？ | 重启后仍有效？ | 受支持/文档化？ |
| --- | --- | --- | --- | --- |
| `orca terminal create --command ...`（纯 shell/命令） | 否（无 `launchConfig`，不铸 token） | 是 | — | 是，但拿不到 proof |
| `orca terminal create --agent <tui> ...` | 是 | **否**（是 LLM TUI） | 是（agent hook/持久记录） | 是，但违反"不用 dummy Coordinator LLM" |
| renderer/内部 `terminal.create` + `launchConfig{agentCommand}`（非 TUI） | 是（铸 token） | 是 | **否**（无 hook、无持久 launch authority） | 否：无 CLI 面、无版本化契约、`agentLaunchAuthority` 准入拒绝 |
| structured session | 只有 session 证据（`agentSessionId`）；`runCreateGranted` 仍要求 terminal proof | 否/不适用 | 是 | strict 明确拒绝 structured Worker |
| 复制/手填环境或 `--from` | 否 | — | — | 父文档 §2.1 明确禁止 |

结论（冻结）：

- **不存在**一个既能给非 LLM 程序提供 caller proof、又被文档化/版本化、且在运行时重启后仍能
  继续承担 owner 动作的受支持路径。
- 第三条路径"看起来能跑"，但它是内部 RPC 形状，且 **重启即永久失去 owner 身份**：`strict` 不
  支持 rebind，`runRetireStrict` 只接受原始身份（§3）。后果不是一个可接受的降级：owner 身份丢失后
  stop/release/retire 全部永久拒绝（三者都要求 pinned coordinator 的 live proof，见 §3），Run 只能
  按 §6.4 的人工 recovery 处理，与父文档 §4.3 的证据链冲突。
- 因此 **Peer Runner 的控制器身份 = BLOCKED，直到 N1 交付**。不允许用 dummy Coordinator LLM、
  legacy Run、手填 `--from` 或复制 env 绕过。

### 2.3 N1 契约（冻结；实现属独立 issue）

N1「native controller authority」必须提供、且只提供以下能力：

| 项 | 冻结内容 |
| --- | --- |
| 能力名 | `orchestration.controller-launch.v1`（与 `orchestration.strict-caller-check.v1` 并列；board/peer 能力不隐含它） |
| 启动面 | 版本化的 `terminal.create` 参数 + CLI，例如 `orca terminal create --controller --command <abs path> --worktree <selector>`；`--controller` 与 `--agent` 互斥，`--command` 必填 |
| 铸造 | controller 角色创建同样铸造 launch token 并注入 env（沿用 create 的现有位置），但**持久化** `{launchTokenHash, incarnationId, paneKey, worktreeId, hostScope}` 到终端授权记录，使同 PTY 的运行时重启可恢复，且不依赖 agent hook |
| 恢复边界 | 只允许"同一 PTY + 同一 incarnation + 同 host scope + 同 paneKey + 同 launchTokenHash"恢复；不新增 hook 旁路；不跨 runtime 接管 |
| 与 strict 的关系 | controller 角色**可以**调用 `runCreateGranted`（必须是 grant），**必须拒绝** `runCreateStrict`（否则可绕过 grant 纪律）；`strictCallerCheck` 返回角色（`coordinator` / `controller`） |
| agent 语义 | controller 不是 TUI agent：无模型调用、不产生 agent-status/model 事件；`ensureStructuredAgentSessionHost` 不适用；不会成为 dispatch 的 assignee |
| 计数器 | controller 终端不占 `grant.maxWorkers`（父文档 §2.2 的"controller 单独计"）；是否另设 controller 容量由 D4 的 trial 预留负责 |
| 拒绝码 | `controller_launch_unsupported`（旧 runtime 收到未知参数，必须失败而不是裸 shell）、`controller_requires_start_grant`、`controller_identity_unrecoverable`（恢复四元组不匹配） |
| 双端一致性 | desktop 与 headless(orcad) 都必须实现；缺一侧不广告能力 |

N1 不包含：新的 Run 状态、新的 dispatch 状态、跨 Run 统一 owner、自动 rebind/takeover。

## 3. D1-2 每 Run 控制器的完整生命周期调用表（问题 1 的后半）

下表的「permission」全部是**服务端检查**；`--from` 只是声明，不是权限。

| 动作 | 调用（CLI → RPC） | 权限/检查 | 效果 | 拒绝/未知 |
| --- | --- | --- | --- | --- |
| create | `orca orchestration run-create --strict-coordinator --grant <id> --objective <text>` → `orchestration.runCreateGranted` | `requireStrictTerminalCaller`（活的 native proof）；grant 必须在同一 `BEGIN IMMEDIATE` 内通过对象哈希、deadline、撤销、绑定检查（`orca/src/main/runtime/orchestration/db/runs/run-create.ts:47-105`）；已绑定时只允许"同 caller + 同 config"重放 | 写 `runs`（`consumer_generation=1`）、`strict_run_coordinators`（pin authority）、`start_grant_runs`（grant→run 1:1）；返回 `coordinatorPolicy: 'strict-v1'` 与 `effectsApplied` | `start_grant_unknown/revoked/expired/objective_mismatch/already_bound`；`strict_coordinator_required`（无 proof、rebind） |
| dispatch | `orca orchestration worker-start --task <id>` → `orchestration.workerStart` | caller 必须是该 Run 当前绑定的 coordinator（`getCurrentRunForCoordinator`）+ `assertStrictCoordinator`；grant active dispatch 计数 `< maxWorkers`（`orca/src/main/runtime/orchestration/start-grant-spawn.ts:87-92`）；strict 拒绝 structured/federated（`.../worker/workers.ts:26-80`） | 创建 Worker 终端/dispatch，逐边写 receipt；返回 mode/dispatch id | `consumer_fenced`（不是该 Run 的 coordinator）、`start_grant_worker_limit`（同一 grant）、`strict_coordinator_required`（结构化/远端 Worker） |
| consume/ACK | `orca orchestration check --run <id>` → `orchestration.check` | caller-bound；Run owner 才能消费该 Run 邮箱；`inbox --pending` 只读窥视（`.../messaging/message-methods.ts:141-170`、`check-methods.ts:20-60`） | 投递并 ACK 生命周期消息；重复不重投 | `consumer_fenced`、`strict_coordinator_required`；未知=未消费，不推断为 idle |
| stop | `orca orchestration worker-stop --dispatch <id>` → `orchestration.workerStop` | 该 dispatch 的 Run 若是 strict/granted（Peer Run 恒是），它是 `ORCHESTRATION_MUTATION_METHODS` 成员，经 `assertStrictCoordinatorRequest` → `assertStrictCoordinator` 要求 **pinned coordinator 的 live proof**（`orca/src/shared/orchestration-rpc-contract.ts:35-37`、`orca/src/main/runtime/rpc/strict-coordinator-request.ts:132-137`、`strict-coordinator-authority.ts:35-60`；`strict-coordinator.test.ts` 有"仅凭 dispatch id 被拒"的用例）；只有非 strict Run 才仅凭 bearer + dispatch id。settle 还需要 `ptyKilled` 正证据（`.../worker/worker-stop.ts:17-25`、`:200-240`） | `beginWorkerStop` → 关闭终端 → `settleWorkerStop`；否则 `markWorkerStopUnknown` | `strict_coordinator_required`（strict/granted Run 无 owner proof）；`dispatch_not_found`；close 未证明退出 → `lastError` + 状态 `unknown`（不得记 stopped） |
| usage | `python3 swarm/worker_usage_preserve.py --cli ... --run --dispatch --binding --output` | dispatch 已 settled、资源 `owned`、`releaseState=not_requested`、匹配 binding、effective launch agent 必须是配置的 provider（今天为 `trae`） | 写一份不可变 usage receipt（`final:false`、`usage_imported:false`、`release_performed:false`）+ 明确 gap | 任一前置不成立即拒绝并**不写**；不是账单结论 |
| release | `orca orchestration worker-release --dispatch <id>` → `orchestration.workerRelease` | 同样对 strict/granted Run 要求 pinned coordinator 的 live proof（同一 `assertStrictCoordinator`）；retirement 之后被 fence 拒绝 | `requested → released/retained/unknown`；不删除 worktree、不改归档 | `strict_coordinator_required`；`retained` 带 reason + recovery；退休后同样拒绝 |
| retire | `orca orchestration run-retire-strict --run --generation --decision [--accept-residuals]` → `orchestration.runRetireStrict` | **只**原始 pinned 身份；要求 Tasks/Dispatches/gates settled、无 pending mutation receipt、terminal release 不是 `requested/releasing/unknown`（`.../runs/strict-run-retire.ts:113-230`） | 单事务写不可变 retirement receipt、解绑 owner、递增 consumer generation、fence 邮箱；`externalJobsVerified:false` | `strict_coordinator_required`；residual 需 `--accept-residuals "<reason>"`；退休后一切 mutation（含 worker-release）拒绝 |

责任模块：strict authority/pin + Run create + grant 校验 + 生命周期（Orca，D2/D3 不新增 owner
语义）；peer_Runner 只调用上表，不实现第二套身份。

**必须记录的边界（冻结）**：`workerStop`/`workerRelease`/`workerAbandon` 只在**非 strict** Run 上
不检查 Run owner；Peer Run 由 `runCreateGranted` 写入 `strict_run_coordinators`
（`strict-run-create.ts:55-66`、`run-create.ts:147-151`），所以这三个动作与 create/dispatch/retire
一样要求 pinned coordinator 的 live proof，controller 身份丢失后永久拒绝。这不是可绕过的缺口，
而是 §6.3 直接否决"独立主机 guardian 能兜底 stop/release"的原因。

## 4. D1-3 grant 的 `boardConfig` / `boardConfigHash` 扩展（问题 1 的授权面）

### 4.1 字段形状（冻结）

在 `startGrantObjectSchema`（`orca/src/main/runtime/orchestration/start-grant-policy.ts:38-60`）
增加**两个可选、必须同时出现**的字段：

```jsonc
{
  "boardConfig": {
    "schemaVersion": 1,
    "boardEnabled": false,
    "membershipPolicy": "fixed_roster_v1",
    "quotas": {
      "titleMaxBytes": 200, "bodyMaxBytes": 32768, "maxTags": 8, "tagMaxBytes": 32,
      "maxPosts": 4096, "maxBodyBytesTotal": 134217728, "maxAccessRows": 100000,
      "maxAccessBytes": 67108864, "maxAccessRowBytes": 16384,
      "maxPostsPerWorkerPerWindow": 10, "maxAccessesPerWorkerPerWindow": 120,
      "rateWindowSeconds": 60, "listDefaultLimit": 50, "listMaxLimit": 200
    }
  },
  "boardConfigHash": "<sha256 of hashCanonical(boardConfig)>"
}
```

- 规范化：`hashCanonical` 先递归按键排序、丢弃 `undefined`，再 `sha256(JSON.stringify(...))`
  （`orca/src/main/runtime/rpc/orchestration-mutation-receipt.ts:53-56,300-312`）；对字符串即
  `sha256(JSON.stringify(value))`，`objectiveHashOf` 只覆盖字符串情形。**禁止**第二个规范化器；
  键顺序由 `hashCanonical` 规范化，客户端不能自带不同字段集合或值的配置。
- 字段集以本节 `boardConfig`（含 `schemaVersion`）为准；父文档 §3.1 写的
  `{boardEnabled, membershipPolicy, quotas}` 是口语概括，是本节字段的子集，不得据此漏掉
  `schemaVersion`。
- 默认值必须**显式物化**：grant 里不出现"缺省 = 某值"的分支，服务端不补默认；缺字段就是拒绝。
- `boardEnabled` 是配置的一部分（Board OFF 的 Peer 也要有 `boardConfig`），所以"没有字段"只能
  表示"非 Peer 的普通 grant"。

### 4.2 校验顺序（冻结）

`admitStartGrant` 现有顺序是：grant 存在 → 未撤销 → 未过期 → objective 哈希 → 已绑定则比对
caller（`run-create.ts:52-97`）。插入两步，都在同一个 `BEGIN IMMEDIATE` 内、且在任何写之前：

1. `boardConfig`/`boardConfigHash` 若存在：重算哈希必须相等，`boardConfig` 必须通过
   `boardConfigSchema`；失败 → `start_grant_board_config_invalid`（记录级，和
   `start_grant_invalid_record` 同义：不可当作"无配置"）。
2. Run create 请求（服务端从 grant 派生，不新增客户端参数）与该 Run 已持久化的
   board 配置逐字段相等；不等 → `start_grant_board_config_mismatch`。
3. 已绑定时的重放判定 = 同 caller authority **且** 同 board 配置；任一不同仍按
   `start_grant_already_bound` 拒绝（不返回旧 Run）。caller 相同、仅配置不同时实际返回的码是
   `start_grant_board_config_mismatch`，见 §16.9(a)。

Run 的 board 配置在 `runCreateGranted` 首次提交时写入不可变 Run 配置（列或 1:1 表，D2 决定迁移
形状），并在 Run receipt 返回 `boardEnabled` + `boardConfigHash`；`runCreateStrict` 的普通 Run
永远 `boardEnabled:false`。

### 4.3 旧 grant 兼容边界（冻结）

`readStartGrant` 用完整 schema 严格解析，解析失败是 `start_grant_invalid_record`（**不是**"无
grant"，见 `start-grant-policy.ts` 的 `parseReceipt`）。所以新字段**必须可选**，否则所有历史
grant 立刻变成不可读记录。冻结的兼容表：

| 场景 | 行为 |
| --- | --- |
| 历史 v1 grant（无 boardConfig） | 仍可 `start-grant-show`（`boardConfig: null`）、仍可创建普通 Run；`boardEnabled:false`；不能进入 Peer 模式 |
| 历史 grant 上请求 Board-ON | 拒绝 `start_grant_board_config_required`；不写入、不建 Run |
| 新 mint 带 boardConfig | 必须同时给 `boardConfigHash` 且相等；`start-grant-mint` 的 `startGrantSubmittedSchema` 只要求"两字段同进同退" |
| 新客户端 + 旧服务端 | Board/Peer 方法名或字段未知 → 旧端必须失败（unknown method/参数丢弃检测），禁止 fallback 到 Board-OFF Peer 或普通 Run |
| 旧客户端 + 新服务端 | 旧客户端忽略 `boardEnabled`/`boardConfigHash` 字段，行为仍是 Board OFF；不得因为"没读字段"而把它当 Board-ON |
| 撤销 | 撤销与 board 配置正交；撤销后仍拒绝新 Run，已运行 Run 不回收 |

失败码责任模块：`start-grant-policy.ts`（记录级）+ `run-create.ts`（绑定/重放级）+ D2 的 Run 配置存储。

## 5. D1-4 Board 成员、撤销、轻量 receipt、观察者、快照与配额（问题 1 的 Board 面）

以下逐项冻结父文档 §3.2–§3.4 留给 M0 的选择；数字沿用 §3.3 已提议的 bounds（冻结值见 §4.1 的
`quotas`，两处必须由同一常量来源生成，不允许漂移）。

### 5.1 成员判定（server-side，冻结）

- 成员 = 该 Run 下 `dispatch_contexts.status ∈ {pending, dispatched}` 的 dispatch，且其 assignee
  的**活身份**与记录一致：`assignee_handle`、`assignee_pane_key`、`launch_token_hash`、
  `process_incarnation`、`host_scope` 全等（复用 `assertStrictDispatchWorker` 的同一批字段，
  `strict-coordinator-authority.ts:119-144`；该函数不比较 `assignee_orca_session_id`，D2 若需要它
  必须显式加断言）。
- 客户端给的终端 id/`--from` 不参与成员判定；`boardRunMismatch` 在数据返回前判定。
- 已 release/reuse 的终端不继承旧成员身份；dispatch settled 后成员资格即消失（revocation 只需
  处理"仍在 grace 内、dispatch 未 settle"的窗口）。
- D2 必须把这段提成一个共享函数（`resolveBoardMember(runtime, db, runId, evidence)`），Board 的
  post/list/read 与 D3 的 CLI 都用它，禁止各自再写一遍。

### 5.2 撤销（option A，冻结）

- 只写 `orchestration_board_member_revocations`；**不新增 dispatch 状态**，不改 worker 行。
- 每次 post/list/read 的准入事务里同时查撤销表；`boardRevokeMember` 提交后，即使 dispatch 仍在
  stop grace 内，后续准入一律 `board_member_revoked`。
- 已提交的响应不可撤回；记录"fence 提交时间"与"之后仍被服务的请求数=0"这类边界证据，不宣称
  瞬时擦除。
- 重放（同一 request identity）同样先查撤销 → 前成员不能靠 receipt 取回内容。

### 5.3 轻量 replay receipt（冻结）

- `boardList`/`boardRead` 的 receipt 只存 `access_id` + 版本 + native request/payload/authority
  绑定；**不**存返回值列表/正文，也不要"再包一层全量响应 receipt"。
- 重放从不可变 access descriptor + 被引用 posts 重建，游标与 high-water mark 必须逐字节不变；
  记录缺失 → `board_replay_unavailable`（明确失败，不重跑查询）。
- receipt 字节计入 access 存储预算；测试按"引用大小"断言增长，不按 `reads × body`。
- 重放不再消耗配额、不新增 access 行，但**每次都要重新授权**（成员 + 撤销 + Run + 关闭状态）。

### 5.4 观察者/导出权限（冻结，问题 3）

| 调用者 | 判定 | 允许 |
| --- | --- | --- |
| Run owner（已 pin 的 controller 身份） | `assertStrictCoordinator` 通过 | `boardInspect`/`boardExport`/`boardClose`/`boardRevokeMember`；它不是成员，所以没有 Worker 三命令（v1 明确禁止 controller 当成员） |
| 控制面 operator（desktop 主进程 IPC 或 orcad RPC，持有 runtime bearer，且**未**携带本 Run 的活跃成员证据） | 服务端解析 caller evidence：无成员证据 = observer | `boardInspect`/`boardExport` 只读；不产生 Worker access 行；分页有独立上限，不受 Worker 配额阻塞 |
| 活跃成员 Worker 携带本 Run 成员证据 | 成员判定命中且调用的是 observer 方法 | 拒绝 `board_observer_required`（不能"选 observer 角色"绕开审计） |
| 其它 Run 的成员/终端 | Run 不匹配 | `board_run_mismatch` / `board_disabled` |

- 同一判定必须被 desktop（renderer → 主进程 → runtime）与 headless（orcad RPC + CLI）共用；只实现
  一侧的 runtime **不广告** `orchestration.board.v1`。
- 诚实边界：控制面 bearer 是全 UID 可读的，所以上述"Worker 不能变成 observer"是**同 UID 纪律**，
  不是权限隔离；一个进程可以丢掉 env。父文档 §3.4/§5.1 的口径不变，UI 与报告不得把它写成安全
  边界。
- controller 与人类在 v1 不能 post（成员判定只认 dispatch assignee）。

### 5.5 快照与导出（冻结）

- 一次只读事务取：posts high-water、accesses high-water、计数、`closed_at`、revocations。
- 每页带同一个不透明 snapshot ref（绑定 runtime/db generation + Run + filters）；之后的 append/
  revoke/close 不属于该快照。
- 快照过期/不可用 → `board_snapshot_stale`；禁止静默混代。
- export 不制造 Worker access 行；cutoff + quiescence 之后的 export 才是 final，live export 只能
  标 `interim: true`。
- Runner/renderer 不得直接读 SQLite。

### 5.6 配额与拒绝码（冻结）

| 边界 | 冻结值/行为 |
| --- | --- |
| 单 post | title 去空白非空 ≤200 UTF-8 字节；body 非空 ≤32 KiB；≤8 个唯一 tag，每个 ≤32 字节 |
| 单 Run | ≤4096 posts、body 总量 ≤128 MiB、≤100000 access 行、access+receipt 合计 ≤64 MiB、每行 metadata ≤16 KiB；先到先拒绝 |
| 单 Worker | 60 秒服务器窗口内 ≤10 posts、≤120 list/read；重放不重复计数；重连不清零 |
| 原子性 | 序列分配 + 配额检查 + append + receipt 完成在同一事务；拒绝不产生任何行/事件 |
| 拒绝码 | `board_disabled`、`board_run_mismatch`、`board_closed`、`board_member_revoked`、`board_quota_exceeded`、`board_rate_limited`（带 retry 时间）、`board_snapshot_stale`、`board_observer_required`、`board_replay_unavailable`、`board_capability_missing` |
| 未审计内容 | 配额耗尽必须拒绝新 Worker 访问，不得"无审计地继续返回" |
| 磁盘/DB 故障 | 明确证据缺口，不得因此无限期推迟 stop |

### 5.7 状态投影（冻结）

`peerStatus`/UI 投影只读三类权威源：native Run/Worker/Terminal 读接口、Runner 的版本化 journal、
Board 的 native 计数。字段必须带 `source` 与 `observedAt`；缺失/过期是 `unknown`/`stale`，
**不是 0**。Board 计数不由事件推导（事件只是 `orchestration.board.updated`
`{runId, revision, latestPostSeq, latestAccessSeq}` 的提交后失效提示，可合并、可丢，丢了要重取）。

## 6. D1-5 跨 Run 预留、懒创建、deadline 故障模型与合法 guardian（问题 2）

### 6.1 预留与 journal（冻结）

- 一个执行宿主一个 `flock` + 一个 append-only journal（`peer-trial-journal/v1`，D4 实现）；
  第二个 scheduler 在 spawn 前拒绝：`peer_scheduler_exists`。
- 预留在 journal 里先写 intent 再产生副作用；状态机沿用父文档 §4.3 的
  `prepared → provisioning → running → stopping → quiescent → captured → released → archived`，
  每一步失败记录 reason + 未决资源，**不前进**。
- 预留覆盖：team 整组（不允许 4 人队用 2 个槽串行）、controller 槽（单独计）、
  starting/stopping/unknown 的启动。只有"正证据：进程退出或原生对象已 reconcile"才释放槽。
- 未知启动**保留槽**；不允许因为响应丢失就开第二组或减小 team size。
- 重启后先对账（native 对象 + 进程证据），保留原 deadline/分组/Board 历史/archive 目录。

### 6.2 懒创建（冻结）

- Board-OFF：plan 里写 N 个 grant/逻辑 Run 槽，但只有"该波已拿到预留 + grant 重新校验通过"才
  建 Run + controller；同时存在的**未回收** controller ≤ 预声明的 controller 容量。
- 进入下一波前必须完成上一波 owner 的 capture/release/retire 与终端回收；`unverifiable` 的
  controller 仍占容量。
- 绝不把旧 controller 重绑到下一个 Run（`insertRun` 的 rebind fence 会拒绝，见
  `run-create.ts:120-129`）；排队期间过期的 grant 不自动续期。

### 6.3 guardian 的选择（冻结，代码级证据）

事实：

- 部署形态是 **orcad（受 runit 监督）+ 终端守护进程**；守护进程由 orcad 分离启动，拥有所有 PTY；
  在 Linux + 可用的 user systemd 上通过 `systemd-run --user --scope` 进入独立 scope，因此
  **orcad/服务重启不会杀掉 PTY**；scope 的清理只在"守护进程本体的管道关闭且 /proc 确认 PID 消失"
  时武装，systemd 发 SIGTERM 并在 5s 后升级（`orca/docs/reference/orcad-operations.md`
  「Two long-lived processes」/「Service-restart survival」；服务侧 `swarm/deploy/orca-server/run`）。
- 源码里没有 deadline 计时器、没有按 trial 的看门狗；`orchestration.runStop` 只停旧 coordinator
  loop（`.../gates/gates.ts:67`），与 strict Run 无关。
- `worker-stop --dispatch` / `worker-release --dispatch` 是**已文档化的 CLI**，但**不是免 owner**：
  对 strict/granted Run（Peer Run 恒是），二者经 `assertStrictCoordinatorRequest` →
  `assertStrictCoordinator` 要求 pinned coordinator 的 live proof（§3 的 stop/release 行、
  `strict-coordinator.test.ts` 的"仅凭 dispatch id 被拒"用例）。

决策（**不存在合法的独立主机 guardian 路由**）：

- 一个独立的主机计时器进程不持有 controller 的 PTY 身份，因此**不能**在 controller 死后对 strict
  Run 执行 stop/release。把它写成 guardian 会直接违反 §2.2/§3 的冻结事实。
- **受支持**：controller 活着时由它自己按 deadline 做 `worker-stop`/`worker-release` 与 owner 动作
  （Board 撤销/关闭、retire）；计时器最多向 controller 的 `run:<id>` 邮箱投递 intent（§8.2），
  由 controller 执行，计时器本身不停任何东西。
- **不受支持**：scheduler + controller 都死 → 没有 owner proof，Run 永久 fenced（与 §2.2 一致）；
  daemon 死时的 scope 清理是进程组级 SIGTERM/SIGKILL，不是 trial 语义，也没有 usage/capture。
- 要让 deadline 在 controller 死后仍无人值守生效，必须新增**原生 operator stop/release 权限
  （N3）**：一个受审计、范围受限、可在没有 pinned coordinator 时 stop/release 指定 Run 的 dispatch
  的路径，并显式拒绝 retire 与 Board owner 动作。N3 交付前，默认口径是"受监督运行"，不得宣称
  无人值守 deadline。
- 计时器（若部署方仍要）的形态是 `systemd-run --user --unit=peer-trial-<id>-cutoff
  --on-active=<deadline>`，前置条件与 orcad daemon scope 相同（PID1 是 systemd、user bus 可达、
  `systemd-run` 在 PATH）；任一不满足 → 该通知路由不受支持，只能人工受监督处理。

### 6.4 故障模型（冻结；未支持项不得宣称）

| 故障 | 今天能做什么 | 明确不宣称 |
| --- | --- | --- |
| scheduler 进程死，orcad/daemon/controller 都活 | 计时器可向 controller 投递 cutoff intent，由 controller 完成 stop/release 与 owner 动作 | 不宣称"Board 一定已 fence"：撤销/关闭是 owner 动作，controller 不执行就要记为 gap |
| scheduler + controller 都死，orcad 活 | **没有** stop/release 路由：无 owner proof，独立计时器停不了 strict Run 的 Worker | **不能** stop/release、**不能** revoke/close Board、**不能** retire Run（原始身份已失）→ Run 永久 fenced，必须人工按 recovery 流程处理；不得声称 guardian 能兜底 |
| orcad 重启（daemon 存活） | PTY 存活；重启后 controller 的身份可恢复（N1 之后）；未恢复前 `unverifiable` | 不宣称"重启即恢复"：N1 的恢复断言未 live 验证前，只能报告未决资源 |
| daemon 死 | scope 清理会给守护进程组 SIGTERM（5s 后 SIGKILL） | 不宣称"所有 Worker 都按 deadline 停"：这是进程组级清理，不是 trial 语义，也没有 usage/capture |
| 主机掉电/内核 panic/user manager 死 | 无 | 完全未支持；重启后只能按 journal + native 读接口对账 |
| 执行宿主网络/SSH 失联 | `unverifiable`（不是 `exited`） | 不宣称 exit，不释放槽、不重开 |
| grant 过期/撤销 | 阻止新准入，不停已运行 Worker | 不把 grant 当 kill switch |

**结论**：strict Run 的无人值守 deadline 停靠在 N3（原生 operator stop/release 权限）交付并在 A1
里被隔离故障验证之前**不支持**。今天只有"controller 活着时由 controller 自己停"这一条受支持；
其余一律记 `unverifiable`/`BLOCKED`，默认口径是"受监督运行"。

## 7. D1-6 无 issue 归档 adapter 与 usage/transcript 存活窗口（问题 5）

### 7.1 审计归档（冻结）

今天的 `swarm/delivery_archive.py` 是 **issue-keyed**：`NAME_PATTERN` 只接受
`issue-<n>-<slug>[-stamp]`（:70），`create()` 要求 `issue > 0`（:277-300），lookup 只按
issue/worktree（:381）。它为 issue 型 trial 继续有效，但不能给无 issue 的 trial 命名。

冻结方案（**不新建第二份 index**，避免重演"一个根目录 15 种 index 文件名"的问题）：

- 继续用 `<archive root>/index.jsonl`（append-only）；新增条目键 `trial: "<trial-id>"`。
- 新命名：`trial-<trial-id>-<slug>[-<UTC stamp>]`；`NAME_PATTERN` 增加对应分支。
- `create(root, trial=..., title=..., report=..., files=[...])`：无 issue 时 `issue` 字段为 `null`，
  `worktree` 可为 `null`（trial 可能跨多个 worktree，改用 `members: [{worktree, run, dispatch}]`
  记录）；`manifest.json` 仍是逐文件 sha256。
- `lookup(root, trial=...)`；`declare_none(root, trial=..., reason=...)` 返回
  `archived: none (<reason>)`，与 issue 型完全同形。
- 反查**只读 index**，不解析目录名；沿用 `unverified`（登记过但 manifest/目录对不上）与 `none`
  （显式声明）的区别。
- 拒绝码：`archive_trial_invalid`、`archive_name_invalid`（沿用）、`archive_manifest_mismatch`。
- trial summary 固定为 `trial-summary.json`（plan/version/hash、member 映射、deadline、stop/exit 证据、
  evaluator 队列/候选、selection、Board 快照/计数、usage 来源与覆盖、isolation tier、未决资源）；
  unknown usage 记 `null`，不记 0。

D4 负责实现与单测；M0 只冻结键/命名/拒绝。

### 7.2 usage/transcript 的存活窗口（冻结）

唯一有文档的 pre-release 读取是 `swarm/worker_usage_preserve.py`（见
`swarm/worker-usage-preserve.md`）。它的前置条件即冻结契约：

- dispatch 已 settled；terminal resource `owned`、`releaseState=not_requested`、无 release 时间戳；
  binding 的 terminal/worktree/run/dispatch 全一致；effective launch agent 必须是配置的 provider
  （当前实现只支持 `trae`）；
- 捕获后**再核对一次**关系；任一项变化即拒绝，不发布混合快照；
- receipt 明确 `final:false` / `usage_imported:false` / `release_performed:false` 与 gap 串；不写
  第二次、不覆盖。

因此 Runner 的顺序必须是 `stop → quiesce → usage capture → capture 其他证据 → release → archive`；
"release 之后再补 usage"不是支持路径。provider 没有被文档覆盖时，记录 coverage gap（`unknown`），
不得从字节数/日志推断 token，也不得宣称全量。

## 8. D1-7 版本化 launch/status/stop 桥（问题 4）

### 8.1 能力与命名（冻结）

| 项 | 冻结值 |
| --- | --- |
| capability | `orchestration.peer.v1`（与 `orchestration.board.v1`、`orchestration.controller-launch.v1` 分开广告） |
| RPC | `orchestration.peerLaunch` / `orchestration.peerList` / `orchestration.peerStatus` / `orchestration.peerStop` |
| CLI | `orca orchestration peer-launch` / `peer-list` / `peer-status` / `peer-stop` |
| 传输 | desktop（renderer → 主进程 → runtime）与 headless（orcad RPC）都实现；缺一侧不广告能力 |
| 版本 | 请求/响应都带 `schemaVersion: 1`；未知版本或未知字段 → `peer_capability_missing` / `peer_schema_unsupported` |

`peerLaunch` 请求（**不含**任何凭据、token、终端句柄、模型 key、provider 路径）：

```jsonc
{ "schemaVersion": 1, "plan": { ... }, "planSha256": "...", "workingDir": "/abs", "archiveDir": "/abs",
  "authorization": { "refs": [ { "path": "/abs/policy", "sha256": "..." } ] },
  "idempotencyKey": "..." }
```

响应：`{ launchId, state: "accepted", resolved: { peers, runs, worktrees, workerLimit,
controllerLimit, controllerCapacity }, planSha256, launchReceipt, effectsApplied }`。
同 `idempotencyKey` + 同 planHash 重放 → 同 launchId、`effectsApplied:false`；不同 plan → `peer_plan_hash_mismatch`。

`peerStatus`：只读，返回 `{schemaVersion, launchId, state, planSha256, projection, counts, gaps}`；
`state` 是 Runner 的 trial 状态机，不是 Run 状态；缺失字段是 `unknown` 而非 0。

`peerStop`：`{launchId, reason, idempotencyKey}` → `{state:"stop_requested", acceptedAt}`；真正的
quiescence 只能从 `peerStatus` 得到，不得把"已接受"当"已停"。

`peerList`（#174 只读扩展）：`{schemaVersion, limit?, cursor?}` → `{schemaVersion, launches,
nextCursor}`，按 `createdAt` 倒序分页。每行只含 launchId、planSha256、trialId、launch 记录状态、
计划计数、Board/evaluator 配置与两个时间，**不含** working/archive/state 目录、scheduler argv 或
authorization ref。行的 `state` 只是 launch 记录，不是 trial 活状态；后者仍由 `peerStatus` 投影。
它不改变 `peerLaunch`/`peerStatus`/`peerStop` 的任何 envelope。

### 8.2 credential 边界（冻结）

- renderer 只提交表单 + 路径/ref；**不**持有 controller/worker 的 launch token，也不自己拼
  `--from`。
- `peerLaunch` 由 runtime 主进程/orcad 在宿主侧解析私有策略、创建受监督的 scheduler 进程；
  controller/worker 的 token 只存在于它们自己的 PTY env 与运行时授权记录里。
- scheduler 只用控制面 bearer 做"读 + 向 controller 的 `run:<id>` 邮箱发 intent"；它**不**做
  stop/release（那需要 pinned coordinator 的 live proof，见 §3/§6.3），也**不**调用 owner-only 的
  create/dispatch/retire。
- intents 走既有 mailbox（`orchestration.send --to run:<id>`，operator→run 邮箱已由 `strict-coordinator.test.ts` 覆盖，见 §3 的 consume/ACK 行），
  schema 固定为 `peer-intent-v1`；Board 事件永不唤醒 Worker。
- renderer 不获得 provider key、binding 路径或归档内容；只拿投影。

### 8.3 拒绝与降级（冻结）

`peer_capability_missing`、`peer_schema_unsupported`、`peer_plan_invalid`、`peer_plan_hash_mismatch`、
`peer_launch_exists`、`peer_launch_not_found`、`peer_stop_unavailable`、`peer_controller_unsupported`
（N1 缺失时的明确拒绝，不是裸 shell fallback）。缺任一输入 → 在建 worktree/终端之前失败。

## 9. 原生依赖工作包（N1 / N2）

| 编号 | 标题（可直接建 issue） | 冻结范围 | 依赖 | 阻塞谁 | 不夹带 |
| --- | --- | --- | --- | --- | --- |
| **N1** | 原生 controller 终端身份：非 LLM 控制器的铸造、持久与恢复 | §2.3 全部；capability `orchestration.controller-launch.v1`；desktop+headless 双端；`runCreateStrict` 对本角色拒绝 | 无开发前置（本记录即契约） | D4、A1 | 不允许出现在 D4/D6 的 PR 里；Board/peer 方法不在本包 |
| **N2** | 原生 Peer 桥：`orchestration.peer.*` 的 launch/status/stop 与受监督 scheduler 启动 | §8 全部；需求/响应 schema、capability、双端一致性、idempotency、拒绝码；`peerLaunch` 启动 scheduler 的受监督入口 | N1（controller 启动角色） | D6、A1 | 不实现 Board 存储/CLI（D2/D3）；不实现 Runner 逻辑（D4） |
| **N3** | strict Run 的 operator stop/release 权限（截止兜底） | 一个受审计、范围受限、可在没有 pinned coordinator 时 stop/release 指定 Run 的 dispatch 的路径；显式拒绝 retire 与 Board owner 动作；desktop+headless 双端 | 无（可与 N1/N2 并行） | A1 的无人值守 deadline 声明、D4 的 guardian 验收 | 不实现 Board/Runner；不替代 controller 的正常 owner 动作 |

不是原生依赖的项（不要建 N 包）：

- **guardian 计时器与 journal**：`systemd-run --user` 计时器 + `swarm/peer_swarm/guardian.py` 的
  通知/journal 逻辑属 D4（Python）与部署侧；但它**只能驱动活着的 controller**，真正停 strict Run
  的权限是 N3，不是纯 Python 能补的。
- **observer 路径**：desktop 主进程与 orcad 都已有控制面调用面，D2 只需实现共享判定（§5.4）。
- **issue-less 归档**：纯 Python（§7.1），属 D4。

## 10. D2–D6 交接（接口 / 写范围 / 验收）

| 议题 | 从本文拿到的冻结物 | 写范围 | 验收（对应父文档 §6 的最小失败矩阵） |
| --- | --- | --- | --- |
| D2 #137 | §4（grant/boardConfig/Run 配置/拒绝码）、§5.1（成员函数）、§5.2（撤销）、§5.3（轻量 receipt）、§5.5（快照）、§5.6（配额） | `orca/src/main/runtime/orchestration/**`、RPC/contract、迁移、vitest | 旧 grant 仍可读；config 哈希不一致拒绝；撤销并发准入；重放不重复写；快照分代；配额原子 |
| D3 #138 | §5.4（observer 判定）、§5.7（事件/投影）、§3 的 `boardRevokeMember`/`boardClose` 权限 | CLI specs/handlers、capability、远端事件、双端 parity | inspect/export 不产生 access 行；成员调用 observer 被拒；无 Worker 唤醒；mixed-version 失败闭合 |
| D4 #139 | §3 全表、§6.1/§6.2、§6.3/§6.4、§7.1/§7.2、§8.2（intent 走 mailbox） | `swarm/peer_swarm/**`、Python 测试、entry-paths/README 的实际 readiness | fake native/evaluator 的 D 级分支；隔离原生 I 级 owner/stop/ACK/release；usage 窗口；归档读回；guardian 只测"通知活着的 controller"，无人值守 stop 依赖 N3 |
| D5 #140 | §7.2（usage 不被 evaluator 顶替）、父文档 §4.4 | `swarm/peer_swarm/evaluator*`、公共 adapter 接口、fixtures | 边界编辑、重复提交、跨组读取、隔离层声明、cutoff 后不合格 |
| D6 #141 | §8（桥）、§5.5/§5.7（投影/未知语义）、§5.4（observer 不污染） | renderer composer、Runs/Board 视图、UI 文档与截图 | 重复点击对账、缺能力、stale/reconnect、Board-OFF 运行数、观察者不计 Worker read |

**D/I/L 矩阵**（D=确定性离线；I=隔离原生集成；L=真实 Agent/评测，需单独授权）：

| 断言族 | D | I | L |
| --- | --- | --- | --- |
| grant boardConfig 规范化/哈希/旧 grant 兼容/重放 | D2 vitest | 迁移 + 真实 DB 重开 | — |
| 成员/撤销/observer 判定 | D2/D3 单测 | 两个 Run + observer 的隔离 runtime | A1 |
| 轻量 receipt/快照/配额/分页 | D2 单测 + 体积用例 | 原生并发 append/export | — |
| 控制器身份（N1） | 单测（token 未铸造/role 拒绝/恢复四元组） | **两个不同 Run owner 的完整生命周期**（= 本议题验收，BLOCKED） | A1 |
| 预留/懒创建/对账 | D4 单测（重复 scheduler、未知启动、波次容量） | 隔离 runtime 的终端/进程清单 | A1 |
| deadline guardian | D4 单测（lease 过期、只通知活着的 controller 停本 trial、拒绝 owner 动作） | 隔离故障注入（scheduler 死）；controller 死后的 stop/release 属 N3 | A1 |
| usage/归档 | D4 单测 | release 前后窗口 | A1 |
| peer 桥 | D6 组件/契约测试 | headless 真实创建/观察/停止 | 需模型授权 |

每一行都要求"新增测试"与"实际执行"分开报告；I/L 未执行只能写 BLOCKED，不写 PASS。

## 11. 未闭合项（必须在 A1 之前关闭）

1. N1 的 live 证明：同一隔离 runtime 内 controller 创建 Run、dispatch、consume/ACK、stop、usage、
   release、retire；以及 **运行时重启后**同 PTY 的恢复。当前 BLOCKED。
2. 两个不同 Run owner 的隔离核验（本议题验收第 2 条）。当前 BLOCKED。
3. guardian 在"仅 scheduler 死"与"scheduler+controller 都死"两种故障下的实测；后者没有
   stop/release 路由（无 owner proof），只能人工受监督 recovery，或等 N3 交付。
4. `boardConfig` 的具体存储形状（Run 列 vs 1:1 表）与迁移版本号：D2 定，但必须在本文 §4.2 的
   校验顺序内。
5. 旧客户端 + 新服务端在 `terminal.create` 上的字段剥离检测（N1 的 `--controller` 必须 fail closed）。
6. provider 覆盖：当前 usage 读取只对 `trae` 有文档；其它 profile 只能记 gap。
7. strict Run 在 controller 死后的 stop/release 兜底：需要 N3；在此之前无人值守 deadline 不支持。

## 12. 参考（只读复核来源）

- `orca/src/main/runtime/rpc/strict-coordinator-authority.ts:16-150`
- `orca/src/main/runtime/orca-runtime-verify-orchestration-compatibility-caller.ts:17-92,159-186,188-227`
- `orca/src/shared/orchestration-compatibility-evidence.ts:48-80`
- `orca/src/main/runtime/orca-runtime-create-terminal.ts:82-88,238-239`
- `orca/src/main/runtime/orca-runtime-register-pty.ts:102-117`
- `orca/src/main/ipc/pty/pane/launch-authority.ts:8-31`
- `orca/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts:47-100`
- `orca/src/shared/rpc-contract/terminal-unary-params.ts:164-200`
- `orca/src/cli/handlers/terminal.ts:162-235`
- `orca/src/main/runtime/rpc/methods/orchestration/runs/strict-run-create.ts:14-95`
- `orca/src/main/runtime/orchestration/db/runs/run-create.ts:47-198`
- `orca/src/main/runtime/orchestration/start-grant-policy.ts:38-107`
- `orca/src/main/runtime/orchestration/start-grant-spawn.ts:87-92,179-205`
- `orca/src/main/runtime/rpc/methods/orchestration/worker/workers.ts:26-80`
- `orca/src/main/runtime/rpc/methods/orchestration/worker/worker-stop.ts:17-25,200-240`
- `orca/src/main/runtime/rpc/methods/orchestration/worker/worker-release.ts:20-30`
- `orca/src/main/runtime/rpc/methods/orchestration/runs/strict-run-retire.ts:113-230`
- `orca/src/main/runtime/rpc/methods/orchestration/messaging/message-methods.ts:141-170`、`check-methods.ts:20-60`、`.../orchestration/routing.ts:31-90`
- `orca/src/cli/specs/orchestration-worker-specs.ts:82-110`、`orchestration-run-specs.ts:24-71`
- `orca/docs/reference/strict-coordinator.md`
- `orca/docs/reference/orcad-operations.md`（two processes / service-restart survival / scope cleanup）
- `swarm/deploy/orca-server/run`
- `swarm/delivery_archive.py:70,277-300,366-400`
- `swarm/worker-usage-preserve.md`、`swarm/worker_usage_preserve.py`

## 13. 本议题验收对照

| issue #136 验收项 | 本文位置 | 状态 |
| --- | --- | --- |
| 决策记录逐项给出输入、权限、状态转换、拒绝行为、责任模块，无冲突契约 | §2–§8 | 完成（代码级） |
| 有单独授权时隔离核验两个 Run owner 与完整生命周期；无授权明确 BLOCKED | §2.2、§3、§11.1–2 | **BLOCKED**（无授权，无模拟 proof） |
| 说明 guardian 能处理/不能处理的故障，不支持时不宣称无人值守 | §6.3–§6.4 | 完成（结论：strict Run 无独立 guardian；无人值守依赖 N3，未宣称） |
| 列出需新增的原生依赖 issue，或用证据说明现有能力足够 | §9 | 完成（N1/N2；guardian/归档明确不需要原生包） |
| D2–D6 接口、实施范围与 D/I/L 矩阵可据此执行 | §10 | 完成 |

## 14. N3 实现状态（issue #148，只增补，不改本文契约）

§9 的 N3 工作包已实现，冻结契约不变：

| 项 | 落地值 |
| --- | --- |
| capability | `orchestration.operator-recovery.v1`（desktop IPC 与 headless `orcad` 同进程能力表，缺一侧不广告） |
| RPC / CLI | `orchestration.operatorStop` / `orchestration.operatorRelease`；`orca orchestration operator-stop` / `operator-release --run --dispatch --actor --reason` |
| 授权边界 | 必须命名一个 strict/granted Run 与该 Run 的一个 Dispatch；pinned Coordinator 仍活着时拒绝 `operator_owner_live`；claim Run 角色（Coordinator/成员）拒绝 `operator_scope_violation` |
| 显式拒绝 | `runRetireStrict`、Board owner 动作（`boardClose`/`boardRevokeMember`）与 create/dispatch/start 一律不接受该 scope（`operator_scope_violation`）；federated dispatch 与已退休 Run 另有专门拒绝码 |
| 证据规则 | 复用 owner 的 stop/release 实现：无 `ptyKilled` 正证据即 `unknown` 且不 settle；release 的 `retained`/`pending`/`unknown` 语义不变 |
| 审计 | 新表 `strict_run_operator_actions`，append-only（UPDATE/DELETE 触发器拒绝）：effect 前写 `intent`（actor、reason、观察到的 owner 状态、transport class、mutation request id），effect 后写 `outcome`（完整 receipt）；只有 `intent` 无 `outcome` = 效果未知，不得删除 |
| 测试 | D：`orca/src/main/runtime/rpc/strict-coordinator-operator-recovery.test.ts`；I：`orca/src/main/runtime/strict-run-operator-recovery.integration.test.ts`（真实 runtime + 真实 DB，controller 死亡后完成 stop 与 release，并验证第二个 Run 不受影响） |

仍然**不**宣称、不由本议题交付的部分：

1. 没有任何 deadline 计时器/guardian 进程；计时与 journal 仍属 D4，权限只到本路径为止。
2. A1 #143 的 controller 失活隔离故障验收未执行（§11.2、§11.7 仍为 BLOCKED），因此"strict Run 支持无人值守 deadline 停止"的对外口径不变。
3. Owner rebind、跨 runtime 接管、Board revoke/close 与 retire 的兜底仍未实现，也不允许用本路径代做。
4. 本实现只有离线 D/I 证据；没有部署、重启、真实 Agent 或 live 故障注入。

## 15. N1 实施状态（离线，issue #146）

§2.3 的冻结契约已在 `orca/` 中实现（离线验证；原生集成与 live 核验仍 **BLOCKED**）。本条只记录
"N1 现在落在哪些文件、哪一层证据已经成立"，不改动 §2.3 的任何契约内容。

- 能力与启动面：`orchestration.controller-launch.v1` 作为独立 capability 广告（desktop 与 headless
  共用同一 runtime 实现，缺一侧就无法单独广告）；CLI 面为
  `orca terminal create --controller --command <abs> [--worktree <selector>]`，`--controller` 与
  `--agent`（以及 agent 启动系参数、`--shell`）互斥，`--command` 必填。
- 铸造与持久化：host 侧铸造 launch token 并注入 `ORCA_AGENT_LAUNCH_TOKEN`，只把
  `{launchTokenHash, incarnationId, paneKey, worktreeId, hostScope}` 落到
  `orca/src/main/runtime/orchestration/db/controller-launch-registration.ts`（表
  `controller_terminal_authorizations`，与 Run 状态无关）；token 本身只在 PTY env 里。
- 恢复边界：`orca/src/main/runtime/orca-runtime-controller-launch-authority.ts` 只接受五元组全等；
  重启后从该记录重算 hash，不需要 agent hook，也不能跨 incarnation/pane/worktree/hostScope 接管。
  记录存在但元组不再匹配 → `controller_identity_unrecoverable`。
- 与 strict 的关系：`strictCallerCheck` 返回 `role`（`coordinator` / `controller`）；controller 可
  `runCreateGranted`，`runCreateStrict` 以 `controller_requires_start_grant` 拒绝。controller 终端
  不写 `launchToken`/`launchAgent`（因此没有 agent-status/model 事件），不是 dispatch assignee 来源，
  也不占 `grant.maxWorkers`。
- 旧端 fail closed：CLI 在发送前检查 capability，缺失即以 `controller_launch_unsupported` 拒绝，
  不降级为裸 shell；RPC 参数中 `controllerLaunch` 为 `.strict()` 对象，未知成员/未知版本直接拒绝。
- 证据等级：D 级（离线单测）已成立，覆盖 hash-only 持久化、重启恢复、密钥仍必需、incarnation/
  worktree 不匹配拒绝、按 incarnation 退休、角色门禁、参数与 CLI 拒绝。I 级（隔离原生 runtime 的
  完整生命周期、运行时重启后同 PTY 恢复、两个不同 Run owner）与 L 级均 **BLOCKED**，未执行，不得
  用模拟 proof 代替；§11.1–2 因此仍未闭合。

## 16. D2 实施期澄清（issue #137）

> **状态：澄清/修正清单（不是新契约，也不是新授权）。** 本节把 D2（issue #137）实施与独立审查中遇到的
> 未闭合角落逐项写成「冻结原文 → 澄清 → 落点」。**措辞是澄清，含义是修正**：§16.8、§16.9 与 §16.11
> 重新表述了 §3.2 与 §4.2 第 3 项的读法（其余各条只补空位，不改变冻结句子的含义），因此 §3.2 与 §4.2
> 第 3 项各加了一行指针指向它——读者不应从冻结正文自行推导出与实现不同的结论。§1–§13 的字句没有被改写，
> 正文改动只有这两行指针（review T8 §3.9）。证据等级仍是 D 级（定向 vitest）：§10 的 I/L 行未运行，
> 保持 BLOCKED；§11 的原生项不变。本节不授权部署、启动、live 核验、迁移或任何角色权限的扩大。

### 16.1 `board_owner_required`：§5.6 拒绝码集合的附加码

- **冻结原文**：§5.6 的拒绝码为 `board_disabled`、`board_run_mismatch`、`board_closed`、
  `board_member_revoked`、`board_quota_exceeded`、`board_rate_limited`、`board_snapshot_stale`、
  `board_observer_required`、`board_replay_unavailable`、`board_capability_missing`，共十个。
- **澄清**：该集合没有描述「调用者既不是 pinned strict owner，也不是本 Run 绑定的 coordinator，却调用了
  owner-only 方法（`boardClose`/`boardRevokeMember`）」的码。按 §4.2 之前写明的冲突处理规则（发现字段、
  拒绝码或权限定义冲突时先显式澄清，不由实现静默选一套），D2 新增附加码 `board_owner_required`：它不替换
  任何既有码，也不给任何调用者新权限。strict Run 上 pinned 检查先执行，所以被拒的仍是既有的
  `strict_coordinator_required`；`board_owner_required` 是普通 Run 上「外部调用者」得到的明确答案。
- **落点**：`orca/src/main/runtime/rpc/methods/orchestration/board/board-authorization.ts`
  （`requireBoardOwner`：先 `assertStrictCoordinator`，再比对 `runsBoundToCoordinator`）、
  `orca/src/main/runtime/rpc/errors.ts`（结构化透传列表）；测试
  `board/board-methods.test.ts`（普通 Run）与 `board/board-strict-admission.test.ts`（strict Run 仍是 pin 拒绝）。

### 16.2 `start_grant_board_config_required`：已实现并测试，但尚不可达

- **冻结原文**：§4.3 的兼容表冻结「历史 grant 上请求 Board-ON → 拒绝
  `start_grant_board_config_required`；不写入、不建 Run」。
- **澄清**：该拒绝在 `board-config.ts` 的 `requireGrantBoardConfig` 中实现并有单测，但当前**没有可达路径**：
  `runCreateGranted` 按 §4.2 不接收任何客户端 Board 参数（配置由 grant 派生），所以历史 grant 只会创建
  普通的 Board-off Run，没有任何请求能以这个方式失败。它成为可达项的条件是出现一条接受「本 Run 需要
  Board」显式意图的 peer 启动路径，而那条路径必须调用该 helper，而不是自行补一个默认配置。D2 没有为了让
  它可达而新增客户端参数。
- **落点**：`orca/src/main/runtime/orchestration/board-config.ts`（`requireGrantBoardConfig`）、
  `board-config.test.ts`；调用面空缺记录在 `db/runs/run-create.ts` 的同名注释里。

### 16.3 receipt 原子性：§5.6「同一事务」的具体形状

- **冻结原文**：§5.6「原子性」行——「序列分配 + 配额检查 + append + receipt 完成在同一事务；拒绝不产生
  任何行/事件」。
- **澄清**：store 的每个写导出都接受一个 `recordReceipt` 回调，并在**自己的事务内**、写完 Board 行之后、
  `COMMIT` 之前调用它，因此 `boardPost`、`boardList`、`boardRead` 的 receipt 与序列分配同生共死（回调节流
  会连同已分配的 `seq` 一起回滚）。`boardClose`/`boardRevokeMember` 不分配序列、且由自己的行保证幂等，
  所以只**在调用方带 durable request id 时**才记录 receipt：没有 request id 时它们仍正确工作，只是不留
  native receipt（关闭权威本身只存在于 receipt 里，冻结 schema 没有对应列）。receipt 不存正文与返回列表，
  只存 id/seq/revision 引用，其字节计入 access 存储预算（§5.3）。提交与 receipt 之间崩溃留下 `pending`
  → `operation_unknown`，Board 方法不在可恢复集合内，**不重试**。
- **落点**：`orca/src/main/runtime/orchestration/db/board/board-store.ts`（seam 的公开说明）、
  `board-post-store.ts`、`board-access-store.ts`、`board-close-revoke.ts`；
  `orca/src/main/runtime/rpc/methods/orchestration/board/board-authorization.ts`
  （`requireBoardReceiptChannel` / `optionalBoardReceiptChannel`）、
  `orca/src/main/runtime/rpc/orchestration-mutation-executor.ts`、
  `orca/src/main/runtime/rpc/orchestration-pending-receipt.ts`；
  测试 `db/board/board-store.test.ts`（recorder 抛错回滚）、`board/board-receipts.test.ts`。

### 16.4 「成员调用 observer 方法」复用同一码，双向

- **冻结原文**：§5.4 第 3 行——活跃成员携带本 Run 成员证据调用 observer 方法 → 拒绝
  `board_observer_required`（不能「选 observer 角色」绕开审计）。
- **澄清**：§5.6 冻结的码集合里没有单独的「需要成员」码，因此反方向（observer/owner 调用
  `boardPost`/`boardList`/`boardRead`）复用同一个 `board_observer_required`，由 message 说明是哪一方向。
  这不改变两种拒绝的语义，也不新增码：缺少成员证据的调用者在 v1 本来就不能 post。
- **落点**：`orca/src/main/runtime/orchestration/db/board/board-member.ts`（`assertBoardMember` /
  `assertObserver`）；测试 `db/board/board-member.test.ts`、`board/board-methods.test.ts`。

### 16.5 §11 第 4 项闭合：Run 配置的存储形状 = 1:1 receipt 行 + 可变计数行

- **冻结原文**：§11 第 4 项——「`boardConfig` 的具体存储形状（Run 列 vs 1:1 表）与迁移版本号：D2 定，
  但必须在本文 §4.2 的校验顺序内」。
- **澄清**：形状定为 v45 的两张表——不可变的 `orchestration_board_configs`（`run_id` PK/FK、
  `config_hash`、`receipt`）加可变的 `orchestration_boards`（计数器、`closed_at` 与十四个配额列），
  不是 `runs` 上的列。理由与代价都在 schema 注释里：把多字段冻结记录放在自己的 1:1 行，才能让「没有行」
  与「Board-off 的普通 Run」可区分，历史 grant 也永远不会因为新列默认值而变得不可读。**原句「代价是可变的
  Board 行没有 immutability trigger、其删除不被 schema 阻止」已被 §16.7 取代**：`1ad6ced7` 起计数行的冻结
  半区由 `BEFORE UPDATE` trigger 保护，其后的 review B1 又加了 `BEFORE INSERT`/`BEFORE DELETE` 两条守卫
  （§16.11）。配额列仍靠「读取时与不可变 receipt 逐列比对」保护。迁移版本号为 45。
- **落点**：`orca/src/main/runtime/orchestration/db/schema/board-schema.ts`（DDL）、
  `db/orchestration-db.ts` 与 `db/schema/migrate.ts`（新库/旧库同一段 `IF NOT EXISTS` SQL）、
  `db/contract-constants.ts`（`SCHEMA_VERSION = 45`）、`db/board/run-board-config.ts`（唯一的写者与列比对
  读回）；测试 `db/board/run-board-config.test.ts`（直接改配额列后拒绝）。

### 16.6 证据等级：只有 D 级，I/L 仍是 BLOCKED

- **冻结原文**：§10 的 D/I/L 矩阵与「I/L 未执行只能写 BLOCKED，不写 PASS」。
- **澄清**：D2 的交付证据是定向 vitest（`db/board/**`、`orchestration/board-config.test.ts`、
  `db/runs/run-create-board-config.test.ts`、`rpc/methods/orchestration/board/**`、
  `start-grant-policy.test.ts`、`runs/start-grant-create.test.ts`、`runs/start-grant-mint.test.ts`），
  全部是确定性离线断言。§10 中 Board 的 **I** 行（迁移 + 真实 DB 重开、两个 Run + observer 的隔离
  runtime、原生并发 append/export）与 **L** 行（A1）**未运行，保持 BLOCKED**。§11 的原生项（N1 的 live
  证明、两个 Run owner 的隔离核验等）不变，本议题不关闭它们。D3 的 CLI/observer 传输/D6 的 UI 仍未实现，
  所以 `orchestration.board.v1` 目前只声明后端方法已接线，可被 CLI 与 UI 引用不等于它们存在。
- **落点**：`orca/docs/reference/native-board.md`（对外参考文档的「Evidence status」一节列明同一结论与
  已知缺口）；本 Run 的 `reports/t1-config.md`、`t2-store.md`、`t4-rpc.md`、`t7-docs.md`。

### 16.7 计数行的强制边界：冻结半区由 trigger 保护，计数器只增不减（语句边界见 §16.11）

- **冻结原文**：§3.2 表——`orchestration_boards` 的 immutable quotas / counters 行、"Counter updates and
  inserts share a transaction"、"Board counters/closed state are the only mutable rows"；§3.1「启用后的
  Board 在创建时固定 membership policy 与 quotas，trial 期间不可切换」。
- **澄清**（review P1-1，fix `1ad6ced7`）：v45 的 `orchestration_boards` 现在有
  `trg_orchestration_boards_immutable`（`BEFORE UPDATE`）：`run_id`、`created_at`、十四个配额列、以及
  「已经设置的 `closed_at`」不可改；计数器、`revision` 与两条序列列必须保持可写（每次 append 都移动它们），
  关闭仍是单向。**删除与重建由 §16.11 的两条守卫补上**（review B1 关闭了 `INSERT OR REPLACE` 重开）。
  准入侧不再信任未校验的行：
  `assertBoardEnabled` 先走 `readRunBoardConfig`（receipt 重解析、`config_hash` 重算、十四列逐列比对），
  所以「计数行缺失 / 配额列漂移 / receipt 被截断」是**记录级拒绝** `start_grant_board_config_invalid`，
  既不是 `board_disabled`，也绝不被当作 Board-OFF 放行。这条替换了旧口径「配额列只靠读回、没有 trigger」。
- **落点**：`orca/src/main/runtime/orchestration/db/schema/board-schema.ts`（trigger 与其注释）、
  `db/board/board-admin-state.ts`（`assertBoardEnabled` 三种互不重叠的结果）、
  `db/board/run-board-config.ts`（校验读回）。测试：`db/board/board-store.test.ts`（配额列 UPDATE、重新
  打开、损坏配置三类拒绝，且计数器 UPDATE 仍可行）、`db/board/run-board-config.test.ts`（漂移用例改为
  以 re-INSERT 制造状态，因为 UPDATE 已被 trigger 拒绝，断言不变）。

### 16.8 §3.2「`orchestration_boards` 只在启用时创建」的读取口径

- **冻结原文**：§3.2 表第一行——「Created only for enabled Runs; close is one-way.」
- **澄清**（review P2-1，按「改记录、不改代码」的决定）：实现是**每个「已配置」的 Run 一行**——grant 带
  `boardConfig` 时（含 `boardEnabled:false` 的 Peer Run）`writeRunBoardConfig` 同时写 receipt 行与计数行，
  因此「是否启用」是 **receipt 的属性**，不是计数行存在与否。理由：只有一个写者
  （`writeRunBoardConfig`）与一个读者（`readRunBoardConfig`），若按 `boardEnabled` 决定是否写计数行，就会
  出现「有 receipt、无计数行」的第三种状态，读者必须同时接受它，等于把一条不变量拆成两条；保持一行则
  「配置存在」与「配额存在」始终是同一事实。**后果（给 D3/D6 的计数口径）**：任何「Board-OFF 运行数」
  必须读 receipt 的 `boardEnabled`，不能把 `SELECT COUNT(*) FROM orchestration_boards` 当成「启用的
  Board 数」；D2 不因此改代码，本记录据此把 §3.2 的这句话读作「一行 / 每个已配置 Run」。
- **落点**：`db/board/run-board-config.ts`（唯一写者，两行同写）、`db/board/board-admin-state.ts`（用
  receipt 的 `boardEnabled` 判定启用）。测试：`db/board/board-grant-integration.test.ts`（Board-ON 准入
  `seq 1`、Board-OFF 拒绝 `board_disabled`）、`db/runs/run-create-board-config.test.ts`。

### 16.9 两处精度说明（§4.2 的码名与校验次序）

- **冻结原文**：§4.2 第 3 项——「已绑定时的重放判定 = 同 caller authority **且** 同 board 配置；任一
  不同仍按 `start_grant_already_bound` 拒绝」；§4.2 第 1 项把 pair 的形状/哈希校验列为插入的两步之一。
- **澄清 (a)（review P3-4）**：实现里 caller 相同、配置不同时返回 `start_grant_board_config_mismatch`
  （`run-create.ts` 的 `admitStartGrant`）。两者属同一拒绝类（都不写、都不返回旧 Run），但客户端是按
  **code** 分支的，所以以 code 为准：caller 不同 = `start_grant_already_bound`；caller 相同而配置不同 =
  `start_grant_board_config_mismatch`。本项据此修正第 3 项的口径，不回改代码。
- **澄清 (b)（review P3-5）**：pair 的校验实际上可能排在「存在/撤销/过期/objective」之前，因为
  `readStartGrant` 对整条记录严格解析：一个「已过期且配置损坏」的 grant 报
  `start_grant_board_config_invalid`，而不是 `expired`。三种结果都是拒绝、都不写、都不产生 Run，只是 code
  的先后不同；`run-create.ts` 仍保留 §4.2 顺序中的第二次独立读取。
- **落点**：`orca/src/main/runtime/orchestration/db/runs/run-create.ts`、
  `orca/src/main/runtime/orchestration/start-grant-policy.ts`、
  `orca/src/main/runtime/orchestration/board-config.ts`；测试 `db/runs/run-create-board-config.test.ts`、
  `orchestration/start-grant-policy.test.ts`。

### 16.10 列级 v45 损坏：检测得到，不就地修复

- **冻结原文**：`f1ec1e6c` 的 schema 注释/交接——「版本倾斜探测学会 v45 的列，使部分写入的数据库重放迁移
  链，而不是自称 v45」。
- **澄清**（review P3-11）：该说法成立但**不充分**。按表探测（`VERSIONED_POST_V6_COLUMNS` 每表一列）确实
  让迁移链重放，但 v45 的每条语句都是 `CREATE … IF NOT EXISTS`，对已存在的表是空操作，所以**缺一列**的
  状态在重放后依然缺列（实测：删掉 `orchestration_board_configs.receipt` 后重开，戳仍是 45，
  `SELECT receipt` 仍报 `no such column`）。崩溃不会产生这种状态（尾段在一个事务里），构建/DDL 不一致
  会——正是探测列表当初为 v34 存在的那类情形。因此口径冻结为「**检测得到、不就地修复**」：恢复手段是重建
  快照（re-snapshot），不是指望重放补齐；也**不**授权给冻结 schema 加 `ALTER TABLE` 路径。
- **落点**：`orca/src/main/runtime/orchestration/db/schema/board-schema.ts` 头部注释、
  `db/schema/migrate.ts` 的 P3-10 注记（resume 路径在 `db/orchestration-db.ts` 直接返回、不读
  `user_version`，因此可能报裸 `no such table` 而不是结构化拒绝）；测试
  `db/board/board-migration.test.ts`、`orchestration/orchestration-version-skew-migration.test.ts`。

### 16.11 计数行的语句边界：INSERT 一次、DELETE 不删、计数器只增不减

- **冻结原文**：§3.2 表——`orchestration_boards` 的「Created only for enabled Runs; close is one-way.」与
  「Counter updates and inserts share a transaction」；§16.7 的 trigger 口径。
- **澄清**（review T8 B1，实测）：`BEFORE UPDATE` trigger 看不见 `INSERT OR REPLACE`（它是 delete+insert，
  而 `recursive_triggers` 默认关闭时 `BEFORE DELETE` 也拦不住 REPLACE），所以一条保留全部十四个配额列、
  只清 `closed_at` 的 `INSERT OR REPLACE` 能重开已关闭的 Board，下一次 `appendBoardPost` 会被放行；另外
  计数器的「已用」侧此前没有任何保护（`UPDATE … SET post_count = 0` 被允许）。因此 v45 的计数行现在由三条
  trigger 覆盖，语句边界成为冻结事实：
  1. `trg_orchestration_boards_insert_once`（`BEFORE INSERT`，`WHEN EXISTS(SELECT 1 FROM
     orchestration_boards WHERE run_id = NEW.run_id)`）：同一 Run 的第二行（含 `INSERT OR REPLACE`）一律
     abort；第一条 INSERT 仍允许，所以「首次写入即为目标状态」仍是构造漂移/种子状态的唯一合法方式。
  2. `trg_orchestration_boards_delete`（`BEFORE DELETE`）：计数行不可删，也不会被重建为合法记录。
  3. `trg_orchestration_boards_immutable`（`BEFORE UPDATE`）：冻结半区（`run_id`、`created_at`、十四个配额
     列、已设置的 `closed_at`）不可改，且计数器与序列列只能**不减**（`revision`、`next_post_seq`、
     `next_access_seq`、`post_count`、`body_bytes_total`、`access_count`、`access_bytes_total`），归零也
     算减少——每个配额的「已用」侧因此不可被重置。
- **边界**：这三条是**同一 UID 内防误操作**的守卫，不是对抗对手的隔离——能打开数据库的进程可以删掉 trigger。
  这与 §5.4 的同 UID 纪律一致，任何文档不得把它写成安全边界。repair（恢复）语义由此改为「重建快照」，
  与 §16.10 相同。
- **落点**：`orca/src/main/runtime/orchestration/db/schema/board-schema.ts`（三条 trigger 与注释）；测试
  `db/board/board-store.test.ts`（`INSERT OR REPLACE` 被拒且关闭状态存活、`DELETE` 被拒、七类计数器下降
  被拒、正常 close/append 仍可行）、`db/board/run-board-config.test.ts`（漂移状态改为「首次 INSERT」构造）。
  第二次独立审查的准入探针不再复现「重开后被放行」：`INSERT OR REPLACE` 现在被上述第 1 条拒绝。

## 17. N2 实施状态（离线，issue #147）

§8 的冻结契约已在 `orca/` 中实现（离线验证；原生 live 核验与 D4 的 Runner 语义仍 **BLOCKED**）。
本条只记录 N2 落在哪些文件、哪一层的证据成立；#174 另加只读 `peerList`，不改动
`peerLaunch`/`peerStatus`/`peerStop` 的契约内容。

- 能力与接口：`orchestration.peer.v1` 作为独立 capability 广告（desktop 与 headless `orcad` 共用同一
  runtime 实现，因此不存在只广告一侧的路径）；RPC 为 `orchestration.peerLaunch` /
  `orchestration.peerStatus` / `orchestration.peerStop`（#174 再加只读 `peerList`），CLI 为 `orca
  orchestration peer-launch --request <file>` / `peer-list` / `peer-status --launch` / `peer-stop
  --launch --reason --idempotency-key`。
  三个方法都用 `z.unknown()` 接原始参数并自行校验 envelope，因此未知 `schemaVersion` 与未知成员都返回
  `peer_schema_unsupported`（契约点名的码），而不是 dispatcher 的通用解析错误。
- 计划与哈希：`peer-trial-v1` 计划 schema 闭合（未知字段拒绝），`planSha256` 覆盖规范化后的计划，
  因此键序不是计划身份的一部分；`task.promptSha256` 与截止时间必须在未来，成员 id/座位唯一，
  `limits.maxWorkers` 不得超过计划成员数。工作目录必须存在、归档目录不得与它相同或互相包含。
- 幂等与拒绝码：`idempotency_key` 在 `peer_trial_launches` 上唯一；同键同 hash 重放返回同 `launchId`
  与 `effectsApplied:false`，同键不同 plan 返回 `peer_plan_hash_mismatch`，同 plan 已有未停止的
  launch 返回 `peer_launch_exists`。N1 缺失时 `peer_controller_unsupported`，不降级裸 shell。
- 宿主侧凭据边界：请求只带 `authorization.refs`（绝对路径 + sha256）。受监督 scheduler 的命令行、
  control-plane URL 与 bearer **文件路径**来自执行宿主解析出的私有策略（`peerTrialScheduler` /
  `controlPlane`），scheduler 自己读 bearer 文件；凭据形状的 env 名直接拒绝。响应只有监督类别
  （`process-group`）、计划哈希与投影，没有 pid、argv、bearer 路径或 token。
- 受监督启动与停止：scheduler 以独立进程组（`detached`）启动，桥只记录 pid + `/proc/<pid>/stat`
  的启动时间与进程组；`peerStop` 只在能重新识别该身份时才向进程组发 `SIGTERM`，否则
  `peer_stop_unavailable` 且不写任何"已停止"记录。僵尸进程按"已退出"处理（信号不能证明任何事）。
- 状态投影：`peerStatus` 只读三类源（native bridge 记录、`/proc` 观察、Runner journal
  `.peer-trial/journal.v1.jsonl`），每项带 `source`/`observedAt`；journal 缺失是 `unknown` + gap
  （`runner_journal_unavailable`），scheduler 退出不等于试验结束（`scheduler_not_running`），
  已投递 stop 但没有 journal 证据时是 `quiescence_unproven`。
- 子进程输出与运行期定位（issue #171）：scheduler 的 **stdout 与 stderr 都追加**到
  `<stateDir>/scheduler.log`，`peer_runner.py` 的致命拒绝把同一行 JSON 同时写 stdout 与 stderr，
  因此拒绝不再留下 0 字节日志。参数拒绝也是拒绝：策略 `args` 里多出的旗标或缺少的冻结旗标被
  报为 `peer_argv_invalid`，退出码 `2`（argparse 本来的码），`--help` 仍是普通退出 `0` 且不算失败；
  计划文档不是 JSON / 不是 UTF-8 也转成 `peer_plan_invalid`（`field=planFile`，`reason=not_json` /
  `not_utf8`），只转这两种预期解析失败，Runner 自身的编程错误仍然崩掉而不是归咎于输入。
  `peerStatus` 读取该日志的有界尾部，最后一行是 code 形状的 `{"ok": false, "error": …}` 时
  追加 `scheduler_refused` gap（日志只是诊断，试验状态仍只由 journal 决定）。**日志与响应是两个受众**：
  本地 `0600` 日志保留 Runner 原文（含它引用的参数值/宿主路径，放在 `diagnostic`），而跨 RPC 的部分只
  有枚举 code 加白名单字段（`code`/`field`/`reason`/`state`/`stage`/`computed`/`memberId`/`slotId`），
  且值必须是标识符形状（≤64 字符、无空格、无路径）；字符串 `details`、自由文本 `reason` 与其余字段一律
  不投影，因此 `--api-key <value>` 这类参数值只可本地诊断，不会回传到 `peerStatus`。
  宿主启动 scheduler 时注入非凭据定位变量：`XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`ORCA_USER_DATA` 沿用
  宿主值，`ORCA_USER_DATA_PATH` 固定为宿主 `app.getPath('userData')`，所以自定义数据根的部署不再需要
  在私有策略里手工透传这两个变量；凭据形状的 env 名仍被拒绝。
- 证据等级：D 级（`peer-plan.test.ts`、`peer-supervisor.test.ts`、`peer-log.test.ts`、
  `peer-methods.test.ts`、`peer-cli.test.ts`）与 I 级（`peer-launch.integration.test.ts`：真实 DB +
  真实 dispatcher + 真实子进程的启动/状态/停止/重放对账、stdout 拒绝回读，以及**真实
  `peer_runner.py`** 的参数拒绝；`peer-runtime-locator.integration.test.ts`：用 esbuild 打包 CLI 自身的
  `metadata.ts`/`transport.ts`，在真实子进程里解析非默认数据根、读 fixture 元数据、连 fixture unix
  socket 并回传运行时 token；定位缺失时落回空默认根并以 `runtime_unavailable` 失败、零连接）。
  仍未做：打包后的 `orca` 二进制本身（本 checkout 无 build 输出，测试不得自己产出）与部署/重启均未执行；
  因此"受监督 scheduler 真的能跑完
  一次 trial"仍不能作为结论。
  一次 trial"仍不能作为结论。
