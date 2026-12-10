# M0 契约记录：任务级启动与自动目录分配（issue #168）

> **状态：已冻结并实现主机侧契约；未部署、未 live 核验。** 设计依据是
> [`README.md`](README.md) 与 `ui/`（静态稿）。本记录把设计里“M0 待定”的部分定成具体文件、
> 表、方法与错误码；实现落点见各节。这里不授权部署、重启、真实 Peer 启动、合并或迁移历史 Run。

普通技术选择由实现者决定并记录在此，不再逐项等待批准（用户 2026-12-04 指示）。凡是仍然
“无真实配置就不能宣称可用”的地方，都写成缺项拒绝，而不是默认值。

## 0. 一页结论

| 问题 | 决定 | 落点 |
| --- | --- | --- |
| 草稿/快照/操作存哪 | 执行主机 orchestration SQLite，新增 4 张表；草稿 CAS，快照 append-only，操作按 `(draft, revision)` 唯一 | `orca/src/main/runtime/orchestration/db/schema/peer-compose-schema.ts`、`db/peer-compose-store.ts` |
| RPC/capability | 新 capability `orchestration.peer-compose.v1` + 5 个方法；不动 `orchestration.peer.v1` 与 `peer-trial-v1` | `shared/peer-compose.ts`、`rpc/methods/orchestration/peer-compose/`、`shared/protocol-version.ts` |
| 主机可信配置 | 一个部署文件（`peer-compose-host-v1`），默认在执行账号的 `~/.config/swarm/peer-compose-host-v1.json`，可用 `PEER_COMPOSE_HOST_POLICY` 覆盖。含 repos（`repoId` + `scaffolds[]`（或旧的单值 `scaffoldSha`），两个路径可省略）/archiveRoot/scheduler 引脚/预设/已批准 grant | `peer-compose-policy.ts` |
| 授权 | 只解析不 mint：按任务文本 objectiveHash 匹配主机已批准 grant 记录，再核对撤销/已用/期限/Worker 上限/repo 范围 | `peer-compose-resolve.ts` |
| review token | 服务器端不透明 token，绑定 (draft revision, 解析摘要)；TTL 5 分钟且不超过任务/grant 期限；不可续期；失败不换 token；重新审阅产生新 token | `peer-compose-methods.ts` |
| 归档交接 | scheduler policy `inputSchema: 2` → 冻结 argv 追加 `--archive-root` + `launch-manifest.v2.json`；Runner 读回比对，环境变量不得替换批准值；`inputSchema: 1` 保持旧行为，新入口要求 2 | `peer-supervisor.ts`、`swarm/peer_runner.py` |
| 目录 | `<workspaceRoot>/.orca/peer/<draftKey>/<trialKey>/`，`workspaceRoot` 由主机在工作区注册表上按 `computeWorkspaceRoot` 推导（policy 可显式给出，见 §3）；`trialKey` 由 (draft, revision, prompt) 决定，重试复用 | `peer-compose-resolve.ts` |
| 最低能力矩阵 | `orchestration.peer-compose.v1` + `orchestration.controller-launch.v1` + scheduler `inputSchema 2`；缺一即拒绝，不降级 | `peerComposeOptions.capabilities` |

## 1. 存储与并发

```text
peer_task_drafts        draft_id PK, repo_id, revision, body_json, task_sha256, 时间戳
peer_launch_snapshots   snapshot_id PK, draft_id, revision, snapshot_json/sha256；trigger 禁改删
peer_compose_operations operation_id PK, UNIQUE(draft_id, revision), state, launch_id, snapshot_sha256…
peer_review_tokens      token PK, draft_id, revision, snapshot_sha256, expires_at, consumed_at
```

- **CAS**：`UPDATE … WHERE draft_id=? AND revision=?`；0 行 → `peer_compose_draft_revision_conflict`
  （草稿不存在才是 `not_found`）。两个窗口不会静默互相覆盖，重启后草稿仍在（主机 DB）。
- **为什么在主机 DB**：草稿引用的 repo、workspaceRoot、grant、archiveRoot 都只在执行主机成立；
  桌面 settings 可能是另一台机器。旧 `settings.peerLaunchProfile` 保留为显式导入来源，不再承载
  任务数据。repo 的两个路径属于主机事实：policy 可以省略它们，由主机仓库注册表在 review 时推导（§3）。
- **目录在确认时创建**：review 不建目录；confirm 在落操作记录与快照之后 `mkdir -p` 工作目录，并再次用
  realpath 校验仍在批准的 workspaceRoot 内（审阅到确认之间被插入符号链接 → `workspace_root_outside_policy`，
  不创建、不启动）。冻结 bridge 要求 workingDir 已存在，这是确认阶段唯一的目录副作用。
- **启动回执**：completed 结果在 operation 的 `result_json` 里带 Runs 视图所需回执字段
  （trialId、人数/Runs/worktrees、workerLimit、Board、evaluator、acceptedAt、preset）；`peerComposeResult`
  重放时同样可读。composer 成功后用既有 `upsertPeerLaunchReceipt` 写入 settings，Runs 才能重新打开该 trial。
- **操作幂等与恢复**：`claimPeerComposeOperation` 在一个 `BEGIN IMMEDIATE` 里决定并写行：
  - 同一 `operationId` 的 draft/revision/payload 不同 → `peer_compose_operation_conflict`（不当作回执）；
  - 该 revision 已有 `completed` → 采纳并重放，不再启动；
  - 该 revision 有 `pending` → 返回“未解决”，**不按时间接管**：耗时长短不是进程已死的证据，旧 handler
    可能正 await bridge，按租期接管会让两个 handler 同时写 snapshot/发起启动。恢复只接受
    **bridge 自己的可验证回执**：`peer_trial_launches` 里以本次 plan 的 idempotencyKey 找到记录 → 采纳并
    标记完成（`verification: launch_recorded`）；找不到 → 保持 `pending` 并提示重新审阅，不启动；
  - `failed` 行里若写着 `launchId`，该 id 只是指针：能在 `peer_trial_launches` 读到 → 采纳；读不到 →
    `launch_state_unknown`，拒绝启动（“未知/需核对”，不宣称未启动）；
  - 新 operation 启动前的证据检查顺序：bridge launch（按 idempotencyKey）→ 失败行的 launch 指针 →
    该 revision 已有 snapshot 而无 launch → `launch_state_unknown`；都没有才允许调用旧桥。
    旧桥自身以 idempotencyKey 去重，因此“慢 handler 跨过 lease 之后才调用”最多仍是同一次启动。
  - `failed` 且行内没有完成指针 → 允许重新审阅后以**新** operationId 重试，旧失败行保留为审计。
  - `operationId` 由 review token 派生（同一 review 双击 = 同一 operation；新 review = 新 attempt），
    因此“过期审阅 → 重新审阅 → 确认成功”是一条正常路径，而不是永久失败。
- **副作用结论必须可证**：`PeerComposeConfirmResult.verification` 三态
  `no_launch_recorded` / `launch_recorded` / `not_checked`。bridge 拒绝但已写 launch 行时，结果为
  `failed` + `launch_recorded`（附真实 launchId 与 state），绝不说“什么都没启动”；只有
  `peer_trial_launches` 无该 plan 时才说 `no_launch_recorded`。
- 快照按 `(draft_id, revision, snapshot_sha256)` 唯一：同一 resolution 的重试不产生第二份审计。
- 失败保留记录：`state=failed` + 具名 gap；重试不换 trial/grant，不会二次消费授权。

## 2. RPC 与 capability

| 方法 | 输入 | 语义 |
| --- | --- | --- |
| `orchestration.peerComposeOptions` | 无 | 主机 policy 摘要（不含凭据/记录内容）、能力矩阵、缺项 gaps |
| `orchestration.peerDraftList` | 无 | 主机持有的草稿摘要（id、revision、repo/preset、任务摘要、updatedAt）；重开窗口后据此继续 |
| `orchestration.peerDraftRead` | `draftId` | 读取草稿正文与当前 revision；不存在的 id 以 `peer_compose_draft_not_found` 拒绝 |
| `orchestration.peerDraftSave` | `draftId\|null`, `expectedRevision\|null`, `draft` | 创建/交换保存，返回新 revision |
| `orchestration.peerDraftReview` | `draftId`, `revision` | 只读解析；返回 `reviewed`（含 token）或 `blocked`（含 gaps + 请求摘要）。不建目录/终端/Run，不 mint |
| `orchestration.peerComposeConfirm` | `draftId`, `revision`, `reviewToken`, `operationId` | 幂等；先落操作再解析比对，再调既有 `peerLaunch` |
| `orchestration.peerComposeResult` | `operationId` | `pending/completed/failed` + 回执或 gaps |

- 封闭 envelope：`assertPeerEnvelope`（未知字段 → `peer_schema_unsupported`），与旧桥同一规则。
- `peerLaunch/peerStatus/peerStop` 与 `peer-trial-v1` 计划/hash 完全不动；compose 在主机内生成旧桥
  接受 plan + pins 后调用它，因此旧调用者不破。
- 协议版本不 bump：新增方法与可选字段不 bump（`shared/protocol-version.ts` 头部规则）。
- 能力广告：`PEER_COMPOSE_RUNTIME_CAPABILITY = 'orchestration.peer-compose.v1'`，方法注册后进入
  `RUNTIME_CAPABILITIES`。旧主机返回 `method_not_found`，新入口不降级。

## 3. 主机策略（`peer-compose-host-v1`）

```jsonc
{
  "schemaVersion": 1,
  "policyId": "host-a",
  "archiveRoot": "/abs/persistent/archive",
  "schedulerPolicies": [{ "path": "/abs/scheduler-policy.json", "sha256": "<64 hex>" }],
  "repos": [{
    "repoId": "repo-a",
    "repoPath": "/abs/repo",          // 可省略；省略时由主机仓库注册表推导
    "workspaceRoot": "/abs/workspaces", // 可省略；同上（= computeWorkspaceRoot(repoPath, workspaceDir)）
    // 两种写法二选一，同时出现是 policy_invalid（不静默择一）。
    "scaffoldSha": "<40 hex>" | null,   // 旧写法：等价于一个 label/id 为 default 的候选
    "scaffolds": [{                      // 新写法（issue #190）：非空，恰好一个 default: true
      "scaffoldId": "s-clean-2026-12",
      "label": "clean · 2026-12",
      "sha": "<40 hex>",                // 必须是该 repo 内可达的 commit（review 时校验）
      "sourceBaseSha": "<40 hex>",        // 仅溯源，不参与 plan
      "default": true
    }]
  }],
  "presets": [{
    "presetId": "kernel-default", "label": "…",
    "runtime": { "cli": "orca", "agent": "trae", "model": "gpt-5.6-sol" },
    "peers": { "max": 4, "suggested": 2 }, "boardSuggested": true,
    "durationMinutes": { "suggested": 60, "max": 240 },
    "limits": { "controllerLimit": 2, "launchSkewMs": 30000, "startupTimeoutMs": 120000,
                "stopGraceMs": 30000, "evaluatorDrainMs": 60000 },
    "budget": { "maxSubmissions": 12, "maxCostUnits": null },
    "evaluator": null,
    "selection": { "direction": "maximize", "tieBreak": ["earliestAccepted", "candidateSha256"] }
  }],
  "approvedGrants": [{ "grantId": "<uuid>", "record": { "path": "/abs/grant.json", "sha256": "…" } }]
}
```

- 文件本身按字节 sha256 进入 review 摘要；scheduler 引脚文件按引脚重新哈希。
- `scaffoldSha: null` = 主机没有批准的 scaffold 策略 → `scaffold_missing`，**不猜** `= baseSha`。
- `scaffolds`（issue #190）非空、id 不重复、且**恰好一个** `default: true`；违反任一条都是
  `policy_invalid`。`scaffoldSha` 与 `scaffolds` 同时出现也同样是 `policy_invalid`。
  - 候选必须"预先造好并登记"：UI 现场扫 git 只会列出未清洗的 commit（评分器、隐藏数据也在历史里）。
  - `sha` 在 review 时按该 repo 校验可达性（`cat-file` + `refs --contains`，detached HEAD 单独确认）；
    不可达给 `scaffold_unreachable`，不拖到 provision 才变成 `peer_provision_failed`。
  - `sourceBaseSha` 只记录这份脚手架从哪个 base 洗出来，**不参与 plan**，仅供审阅。
  - draft 可选 `scaffoldId`；省略取该 repo 的 default，未知 id → `scaffold_unknown`（与
    `scaffold_missing` 区分：一个是"没有候选"，一个是"选了不存在的"）。
  - 一次 trial 只有一个 scaffold：`plan.baseline.scaffoldSha` 仍是单个 SHA，`peer-trial-v1` 形状不变；
    resolution/snapshot 记录 `{ scaffoldId, sha, sourceBaseSha?, source: 'host_policy' }`。
  - 选择随 draft 保存，因此换 scaffold 会递增 revision，`trialKey = sha256(draftId + revision + prompt)[:12]`
    随之变化，旧目录不复用；`baseline.scaffoldSha` 在 plan 内，所以 `planSha256` 与 confirm 幂等键也变化。
    这是**正确行为**，不是 bug。
- `repoPath` / `workspaceRoot` **可选**（issue #188）：`repoId` 已经指向主机仓库注册表里的一条 repo，
  注册表知道这两个值；`workspaceRoot` 按定义就是该主机 `computeWorkspaceRoot(repoPath, workspaceDir)`
  的结果。在 policy 里手抄它们只会与注册表和路径设置漂移。
  - 推导来源与规则：`getWorktreePathSettings` + `computeWorkspaceRoot`（与 worktree 创建同一套 placement），
    即 `runtime-host-repo-facts.readHostRepoFacts`；主进程专有，不进 paired-client 设置投影。
  - 推导不出（未注册、注册表不可读、答案不是绝对路径）→ `repo_registry_unavailable`，**不猜路径**；
    两者都缺且注册表查不到时同样给这个码，不是 `repo_not_allowed`（后者是白名单语义）。
  - **来源进快照**：resolution 写 `repo.repoPathSource` 与 `directories.workspaceRootSource`
    （`policy` \| `host_registry`），快照里同时保留实际值与来源，读者能分辨“被批准写下的”和
    “review 时推导出来的”。
  - 文件同时给出两个值时以**文件值**为准（既有部署行为不变）；与推导值不一致时在 `resolution.notes`
    里逐项报告，不静默采纳任一侧，也不因不一致而拒绝启动。
  - `repos[]` 出现与否仍是白名单本身；grant 的 repo scope 是第二道闸，不是替代。
- preset 只含可复用偏好：没有 prompt、SHA、grant、绝对 deadline（这是 #168 要消除的混层）。
- preset 的 `runtime` 就是冻结计划的 Worker launch pin（`agent` + `model` 必有，`effort`/`backendVariant` 可选；#169）。它被逐字复制进 plan，因此不能保留已被替换的 `profile` 字段——否则 compose 成功、launch 才被拒。

## 4. 授权解析（只读）

1. 对 policy 的每个 `approvedGrants`：读记录文件 → 校验 sha256 与 `start_grant` 提交形状；
2. `objectiveHash = sha256(JSON.stringify(promptText))`（与 `start-grant-policy.objectiveHashOf` 同一
   规则），并要求 `objectiveText` 与草稿文本逐字节相等；
3. 主机 DB 读取该 grant：撤销 / 已绑定 Run / 期限 / `maxWorkers` / repo 范围；
4. Board ON：一份 grant 覆盖全部 peer（`maxWorkers >= peers`），`maxWorkers = peers`；
   Board OFF：每个 peer 一份不同 grant（`start_grant_runs` 一 grant 一 Run）；
5. 不匹配 → `grant_missing` + 可复制的请求摘要；匹配但不可用 → 具体码（`grant_revoked` /
   `grant_already_bound` / `grant_expired` / `grant_worker_limit` / `grant_repo_scope_mismatch` /
   `grant_record_invalid`）。

## 5. 目录与归档 root/leaf

```text
<workspaceRoot>/.orca/peer/<draftId>/trial-<12 hex>/     # 传给旧桥的 workingDir
  plan.v1.json / launch-manifest.v2.json / .peer-trial/…
<archiveRoot>/trial-<trialId>-<slug>/                    # Runner 用 delivery_archive 命名并登记
```

- `trialKey = sha256(draftId + revision + prompt)[:12]`：审阅、确认、崩溃重试得到同一目录。
- 不变量：`workingDir` realpath 必须仍在 `workspaceRoot` 内（符号链接逃逸 → `workspace_root_outside_policy`）；
  该不变量对推导出的 root 同样成立（来源不改变校验）；
  `archiveRoot` 必须存在、可写、与 `workingDir` 不相等且不互相包含（`archive_unconfigured` /
  `archive_overlaps_working_dir`）；未配置持久归档根即阻断，不回退临时目录或 Worker checkout。
- **root/leaf 语义**：`archiveRoot` 是部署配置一次的持久根；leaf 由 Runner 用
  `delivery_archive.name_for_trial` 生成并写入 `index.jsonl`，重试复用同一 leaf。审阅只显示
  `<archiveRoot>` 与 `trial-<trialId>-<slug>` 模式，**不预测具体 slug**（避免第二套命名规则）。

## 6. 归档交接（`inputSchema: 2`）

- 旧的冻结 argv 不变：`… --launch-id --plan --state-dir --control-plane-url --bearer-file`。
- host policy 的 scheduler 文件可声明 `peerTrialScheduler.inputSchema: 2`；此时桥在 spawn **之前**：
  1. 在 state dir 写 `launch-manifest.v2.json`（`launchId`、`planSha256`、`workingDir`、`archiveRoot`、`createdAt`）；
  2. argv 追加 `--archive-root <approved>`。
- Runner：manifest 必须存在并与本次 launch id / 工作目录 / plan hash 一致；`--archive-root`、
  manifest、`PEER_TRIAL_ARCHIVE_DIR` 之间任何不一致 → `peer_archive_mismatch`；只有
  `--archive-root` 没有 manifest → `peer_archive_manifest_missing`；都没有 → `peer_archive_unconfigured`。
  校验通过后把 `archiveHandoff` 写进 journal/summary，回执不靠 argv 记忆。
- `inputSchema: 1`（或缺省）保持旧行为以便旧部署可读；新入口要求 2 并以
  `scheduler_handoff_unsupported` 拒绝，绝不把环境变量当批准值。

## 7. review → confirm

- review token 存服务器端一行：`(token, draftId, revision, 解析摘要 sha256, expiresAt, consumedAt)`。
  TTL = min(5 分钟, 任务 deadline, 每个匹配 grant 的 deadline)。过期可由用户重新审阅生成新 token，
  但旧 token 不静默续期、不换执行身份。
- confirm 顺序：读草稿 → 落操作 `pending` → 校验 token → 重新解析 → 与 token 摘要比对
  （不同 → `review_stale`，无副作用）→ 写不可变快照 → 调 `peerLaunch` → 消费 token →
  完成/失败落库。
- 不自动顺延 deadline、不缩小额度、不替换 grant；任何条件变化都回到 review。

## 8. 最低能力矩阵与降级

| 能力 | 缺失时 |
| --- | --- |
| `orchestration.peer-compose.v1` | 老界面保留旧 profile 入口，或提示升级；新入口 `capability_missing` |
| `orchestration.controller-launch.v1` | `capability_missing`，不落到“重启即失去 owner”的启动路径 |
| scheduler `inputSchema 2` | `scheduler_handoff_unsupported`，不降级到环境变量 |

混合版本由两组测试固定：TS `peer-supervisor-handoff.test.ts`（1 与 2 两种 argv/manifest）
与 Python `tests/core/test_peer_runner_archive_handoff.py`（接受/拒绝矩阵）。

## 9. 证据等级

- **D（解析/存储/幂等/路径）**：离线单测，见各模块旁 `*.test.ts` 与 Python `swarm/tests/`。
- **I（接线）**：使用真实 SQLite 文件与临时目录、stub scheduler（明确标注）。
- **L（实机）**：**未做**。真实 host policy、真实 grant、真实 Worker/controller、真实归档 SHA256
  读回都需要部署与 live 授权，本记录不宣称。

已知缺口（不隐藏）：

- 真机 host policy 与 scaffold 策略由部署提供；本仓库只有合成 fixture。
- 四屏 UI 的数据层（compose client + hook）已实现并单测；创建页交互与 Settings 的完整视觉/
  无障碍检查仍需在可用依赖树上跑 UI 检查，本记录不把它当验收。
- 草稿可重新打开：composer 打开时经 `peerDraftList` 列出主机草稿，选择后经 `peerDraftRead` 回填
  draftId/revision/字段；Settings 导入成功后设置**绑定 runtime target** 的一次性交接
  （`{targetKey, draftId, revision}`）并以 `initialLaunchMode: 'peer'` 打开 composer，composer 消费后
  仍从主机回读正文。切 host 时交接被丢弃，迟到响应也按 generation 丢弃。
- 入口门禁抽成纯函数 `peerGatePrimaryDisabled`（`peer-compose-gate.ts`）：无 review 时可点（发起审阅）、
  有 review 时交给确认面板、blocker/忙碌时禁用；modal 直接使用该函数，并有 modal 级回归测试。
- 旧 profile 的显式导入已实现为“生成草稿”的显式动作（`peer-compose-legacy-import.ts` + Settings 按钮）：
  只带任务意图（文本、人数/Board/时长/提交上限）；repo 必须已在主机 policy 批准，旧绝对路径不提升；
  base ref 由主机重新解析，旧 baseSha/scaffoldSha 不复制；旧 grant/workingDir/archiveDir 不采用；
  过期 deadline 原样保留并显示为缺口。未覆盖的部分：导入后仍需人工审阅，且没有任何自动启动。
