# auto_evolve RPC reference

本文件相对 `SKILL.md` 使用。RPC 名称/字段据本仓库源码核对；运行时仍必须只读核验。
第一版附带的 Python 客户端只支持 Linux/macOS Unix socket 与 GitHub issue，非通用 RPC shell。
它没有 WebSocket 配对、自动安装依赖、进程提权、CLI fallback 或重试逻辑。

## 调用方式

由操作者给出目标 runtime 的 `orca-runtime.json` 路径及刚核验的 runtime ID。
使用现有授权读取 metadata，但不要打印/复制它：其中有 authToken。脚本不自动搜索 profile。
元数据 ID 不符、响应不带相符 `_meta.runtimeId` 或 socket 被拒绝都停止。

以下变量均须来自**本次授权或已核验的授权配置**，不要求用户逐次重填，不能照抄占位符执行；`SKILL_DIR` 是本 skill 的绝对目录。
`PRIVATE_DIR` 是已批准的持久私有目录，不是公共 checkout。`params.json` 是 JSON object。

```bash
python3 -B "$SKILL_DIR/scripts/rpc.py" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" \
  --method github.listWorkItems --params-file "$PRIVATE_DIR/list-params.json"
```

列表参数示例（需替换 repo ID、标签）：

```json
{"repo":"id:<owner-repo-id>","query":"is:issue is:open label:agent-ready","limit":20,"page":1,"noCache":true}
```

同一方式可调用的只读方法：

| 方法 | 参数 | 用途 |
| --- | --- | --- |
| `status.get` | `{}` | runtime/能力/退化状态 |
| `repo.show` | `{"repo":"id:<repo-id>"}` | 路径、归属、repo 配置 |
| `github.repoSlug` / `github.repoUpstream` | 同上 | 核对 issue source 与 fork/upstream，不能只用 checkout origin 猜 |
| `github.listWorkItems` | 上例 | 候选，限制页数并记录未覆盖范围 |
| `github.workItem` / `github.workItemDetails` | `{"repo":"id:<repo-id>","number":123,"type":"issue"}` | 当前状态、标题/URL及详情（两个响应形状不同，不预设同一 schema） |
| `worktree.list` | `{"repo":"id:<repo-id>","limit":200,"includeArchived":false}` | 只数未归档工作区（截断在过滤之后）；检查 truncated 与 hostScope，再对每条核验 |
| `worktree.show` | `{"worktree":"id:<完整worktree.id>"}` | 绑定与 taskWorkspace readiness |
| `worktree.createStatus` | `{"repo":"id:<repo-id>","limit":20}` | 任务 sparse 创建日志，只读对账，不是通用幂等查询 |
| `terminal.list` | `{"worktree":"id:<完整worktree.id>"}` | 新工作区的终端 |
| `terminal.show` | `{"terminal":"<handle>"}` | 终端身份与事实 |
| `terminal.agentStatus` | `{"terminal":"<handle>"}` | 只读送达断言：`isRunningAgent` 与 agent 自己上报的 `status` |
| `terminal.agentTurnEvidence` | `{"terminal":"<handle>"}` | 只读历史回合证据：最新 hook 行（无 30 分钟新鲜度门），含 `state`/`turnStartedAt`/`providerSession`/`executionId`；能力 `terminal.agent-turn-evidence.v1`，旧端不支持时按无证据处理 |
| `terminal.read` | `{"terminal":"<handle>","limit":1000}` | 启动证据；后续按原生 cursor 分页 |

返回原生 envelope `{id,ok,result|error,_meta}`，不能只看进程退出码。
只读 RPC 不表示零网络/缓存活动；此处含义是不会创建工作区/Agent 或改写 issue。

## 固定创建请求

这是字段说明示例，**不是可执行的授权**。所有占位符必须来自读回事实和用户授权。
`baseBranch` 替换成完整 40 位 commit SHA，不能用移动的 `main` 代替。
`projectId` 从目标 project/host setup 取得，不凭字符串规则推导。

```json
{
  "repo": "id:<owner-repo-id>",
  "name": "issue-123-short-description",
  "baseBranch": "<confirmed-40-character-commit-sha>",
  "linkedIssue": 123,
  "linkedWorkItem": {
    "provider": "github", "type": "issue", "number": 123,
    "title": "<verified title>",
    "url": "https://github.com/<owner>/<repository>/issues/123",
    "repoId": "<owner-repo-id>"
  },
  "linkedTaskSourceContext": {
    "kind": "task-source", "provider": "github",
    "projectId": "<verified-project-id>",
    "hostId": "local", "repoId": "<owner-repo-id>",
    "providerIdentity": {
      "provider": "github", "host": "github.com", "owner": "<owner>", "repo": "<repository>"
    }
  },
  "noParent": true,
  "setupDecision": "skip",
  "activate": false,
  "startupAgent": "<approved-agent-id>",
  "startupPrompt": "<brief: issue, goal, authority, scope, tests, budgets, archive, stop conditions>",
  "clientMutationId": "<one-fixed-unique-operation-id>"
}
```

`hostId: local` 表示当前**被调用的 owner runtime**本地拥有，不是桌面 context 中的 local。
带 SSH/WSL/paired 委托的 repo 不在此 helper 创建范围；不可改个 hostId 冒充本地。
若 repo 存在 `projectHostSetupId`，在 context 中保留已核验值。不要填 CLI provenance 冒充 CLI。

需要 task sparse 时，在上面的固定请求里增加这一段（字段名与 `scripts/rpc.py` 的校验一致；
下面按本仓库布局举例，换目标仓库时要换成核验过的路径）：

```json
{
  "sparseCheckout": {
    "mode": "task-workspace-v1",
    "directories": ["swarm/skills", "swarm/tests"],
    "requiredPaths": ["AGENTS.md", "swarm/AGENTS.md", "swarm/tests/run_offline.sh"]
  }
}
```

- `mode` 只能是 `"task-workspace-v1"`；`directories` 与 `requiredPaths` 都必须是非空数组，
  元素是非空字符串（helper 要求两者非空；服务端本身允许 `requiredPaths` 为空数组）。
  压缩写法（省略空格）同样合法，字段顺序不影响校验。
- `directories` 是 cone：相对仓库根、无前导 `/`、无 `..`、无空段、不带尾随 `/`，且**在基线 commit 上
  已存在并且是目录**，否则服务端以 `sparse_task_directory_missing` / `sparse_task_directory_not_tree` 拒绝。
  cone 必须包含**实际要改的路径**，以及读取任务所需入口所在的目录；新 skill 或新文件用其已存在的
  父目录（如 `swarm/skills`），只写一个还不存在的目录会失败。
- `requiredPaths` 声明“创建后必须能读到”的文件，服务端创建后逐个 `stat` 校验，缺失或不可验证一律
  以 `sparse_task_required_path_missing` 失败（fail closed）。它**不会**把路径加进 cone，也不会回退全量：
  cone 模式只自动带上仓库根文件与 cone 目录祖先层的文件，其余路径必须在某个 `directories` 之下。
  所以要放 `AGENTS.md`、`swarm/AGENTS.md` 这类分层政策文件、角色技能、测试入口与配置文件，
  并确认它们确实被 cone 覆盖。
  例子里 `swarm/tests/run_offline.sh` 靠 `swarm/tests` 这个 cone 目录取出，`swarm/AGENTS.md` 靠祖先层取出。
- 稀疏检出是**检出范围，不是写权限**；某个目录检不出来时不能回退成全量检出重试。
- task sparse 只在固定请求已带 `"setupDecision": "skip"` 时成立：helper 对任何 create 都要求
  `setup_skip_required`，sparse 没有“边 checkout 边跑 setup”的例外。不能 skip setup 就按 `blocked` 处理。

### 启动形态（single / swarm / blocked）与授权文件

启动形态由 `scripts/launch_mode.py` 判定；它是只读脚本，不发 RPC、不写文件，只打印 JSON：

```bash
python3 -B "$SKILL_DIR/scripts/launch_mode.py" \
  --facts-file "$PRIVATE_DIR/launch-facts.json" \
  --authorization-file "$PRIVATE_DIR/launch-authorization.json"
```

事实文件示例（字段来自第 3 步核验，不是推断；`base_ref` 用完整 40 位 SHA；三个信号键各自的
判定条件与反例见 `SKILL.md` 的“什么算适合 swarm”，读不到证据就填 `false`；`swarm_benefit_argued`
是“并行收益能覆盖启动/交接/集成/额外 token 成本”的结论，拿不出论证就填 `false`）：

```json
{"issue_url":"https://github.com/<owner>/<repository>/issues/123",
 "repo_path":"<verified-worktree-path>","base_ref":"<confirmed-40-character-commit-sha>",
 "requires_parallel_roles":true,"requires_dag":false,"cross_repo":false,
 "single_check_suffices":false,"needs_deploy_or_merge":false,
 "swarm_benefit_argued":true}
```

swarm 授权文件示例（来自用户原始授权；`budget` 只能是 `"unlimited"` 或正数；`max_workers` 必须由
用户显式给出，本文件不提供默认值）：

```json
{"allows_swarm":true,"max_workers":4,"budget":"unlimited",
 "write_scope":"worktree","merge_deploy":false}
```

输出 `{decision, prompt}`：`decision.mode` 为 `single|swarm|blocked`；`swarm` 时 `prompt` 就是
`worktree.create` 的 `startupPrompt`，`blocked` 时 `prompt` 为 `null` 且 `reason` 说明缺口。
swarm **不新增** `worktree.create` 字段：`startupAgent` 仍用已批准的 Coordinator agent，swarm
语义完全由该 prompt 承载，Coordinator 再按 swarm-orchestration 展开。`cross_repo=true` 判
`blocked`：本入口只建一个 worktree，无法授权逐仓库 worktree 与写者，不靠放宽 prompt 消除冲突。
仅在进入 swarm 授权检查时，`max_workers` 缺失或越界（允许 1–1000）、缺失/非法预算、`write_scope` 非 `worktree`、
`merge_deploy` 非显式 `false`、缺少 issue URL，都判 `blocked`，不猜默认——包括不把缺失的
`max_workers` 当成 4。`single` 用原开发 prompt，不要求 swarm 的预算/并发字段；未给值就省略，
不要为了通过判定而编造 `budget: "unlimited"`。形态判定不是启动授权，其他输入仍按 SKILL.md 核验。

### 先预览，后显式执行

这是 helper 的防误操作默认值，不是让用户再次确认的关卡。用户已明确要求开工且必要检查通过时，
执行者自行使用 `--execute`；不能只运行 preview 就把整个任务退回等用户批准。

```bash
# 不连接 runtime、不建目录、不生成 intent、不启动 Agent；只验证和显示请求
python3 -B "$SKILL_DIR/scripts/rpc.py" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" \
  --method worktree.create --params-file "$PRIVATE_DIR/create-params.json"

# 仅在 skill 的授权、能力、去重与政策门检查完毕后
# create 必须显式写 --timeout 600：不写就退回默认 60s，比大仓库 checkout 短得多
python3 -B "$SKILL_DIR/scripts/rpc.py" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" \
  --method worktree.create --params-file "$PRIVATE_DIR/create-params.json" \
  --execute --state-dir "$PRIVATE_DIR/launch-intents" --timeout 600
```

`--timeout` 是**这一次 RPC 的总时限**，不是两次 keepalive 之间的空闲时限：`rpc_transport.call` 在
发出请求前算一次 `deadline`，服务端的 `_keepalive` 帧只被跳过、不续期。helper 允许
`0 < timeout <= 600`，600 就是这个客户端的上限。

`worktree.create` 的等待包含 checkout：约 3 万 tracked 文件的大仓库（如本仓库，`orca/` 占绝大多数）
在慢速（如 NFS）工作区上约 3–4 分钟。Orca 侧 `git worktree add` 的默认等待是 180s
（`ORCA_WORKTREE_ADD_TIMEOUT_MS` 可在 180s–30min 内调整），且到点只结束等待、**不杀 git 进程**。
用 180s 做客户端时限会比 checkout 先到点，随后服务端仍可能建成——回执收不到，这就是“假超时”，
不是创建失败。用 helper 上限 600s 覆盖这段 checkout；服务端 env 调到 600s 以上时客户端仍会先到点，
这种组合只能按下面的只读顺序对账，加大重试不解决问题。

首条输出 `mode: preview, sent: false`。第二条将 state-dir 解析为规范路径，创建目录后自底向上
fsync 目录及全部祖先（包含已存在的目录，覆盖上次准备失败留下的目录项）；任何 fsync 失败都在
发请求前停止。再以 O_EXCL 创建私有意图文件（0600，文件与目录 fsync），然后一次 RPC；
回执另存 `.response.json`（不包含 metadata/authToken）。参数文件和回执可能含任务敏感
信息，须按私有政策保存，报告中用摘要/hash 引用。state-dir 只能由本 launcher/操作者写入。

同 profile 使用**同一 state-dir**，它不随进程或 runtime 重启变化；同 repo/provider issue 的意图已存在
就拒绝再次提交（并发同目录也如此）。这是刻意保守：崩溃在发送前也可能留下未发送意图；
只读核对后由操作者处理。不能删掉它、换目录、换 repo ID 或修改配置来“重试”。
原生 clientMutationId 的去重不当成跨重启持久保证；本地 journal 也不替代原生事实。

`--execute` 还在 `<state-dir>/ledger/tasks/<task-key>/` 维护任务账本：先以 O_EXCL 取得 claim，
再写 intent 与 `Starting` 事件，最后发送；回执、送达与身份结论都落到同一个 attempt。已有其他
attempt 持有 claim 时返回 `mode: preview, sent: false, reason: active_claim_held`（`detail.code`
为 `claim_held` 或 `manual_hold`），不写 intent、不发送；换 `clientMutationId` 不能绕过。
账本模块不可解析时 `--execute` 以 `ledger_unavailable` 拒绝。`--authorization-version` 与
`--launch-mode single|swarm` 写入 task，缺省记 unknown；`--archive-dir <绝对路径>` 校验为绝对路径后
写入 `attempt-opened` 账本事件（不污染 `worktree.create` RPC payload 字段白名单，缺省记 `null`）。布局、状态与占用表见
[生命周期记录](../../../docs/design/auto-evolve/lifecycle-records.md)。

helper 仅校验有限字段、防意外写方法和同目录重复提交。**它不是安全沙箱、授权签发器或完整
工作流引擎**：用户授权来源、候选资格、预算、单一启动者、host/source 一致性与实时已有绑定
仍由 skill 执行者按 SKILL.md 核验。换脚本/直连 API 不会获得额外权限。

### 显式候选：Profile/Model 透传（AE-15）

操作者显式指定 Agent 配置时，`worktree.create` params 增加 `autoEvolveCandidate`，或改用
`--candidate-file <json>`（文件内容即该对象；两者同给必须逐字段一致，否则
`candidate_conflict`）。候选是精确五字段、全部非空字符串：

```json
{"candidateId":"<host-candidate-id>","agent":"<approved-agent-id>",
 "profile":"<named-profile>","modelId":"<unique-model-id>","poolId":"<pool-id>"}
```

`modelId` 必填（不是 `null`），多一个或少一个字段都按 `invalid_auto_evolve_candidate`
拒绝。显式候选只用于 `worktree.create`（读方法带候选按 `candidate_requires_create` 拒绝），
但**不要求** `--auto-refill`：一次性交接用它锁定推荐模型，无人值守补单再加 `--auto-refill`，
两者走同一条三段核验链，任一阶段失败都 fail-closed，不回退裸 `startupAgent` 创建。
默认路径（无候选）契约不变。

链路三段核验，缺一即拒绝、绝不回退默认排序：

1. `agent.quota.recommend`：params 为 `{"mode":"auto","clientMutationId":<同一ID>,
   "autoEvolveCandidate":<候选>}`。result 必须有 `autoEvolveCandidate` 回显同值五字段
   （新主机支持证明；旧端忽略字段 → `explicit_candidate_unsupported`），且
   `selectedCandidateId == candidateId`（否则 `explicit_candidate_not_selected`），
   `rankedCandidates` 中该 ID 恰一行、`eligible`、agent 与请求的 `startupAgent` 一致、
   五字段与请求一致（否则 `explicit_candidate_not_admitted` /
   `explicit_candidate_mismatch`）。
2. `worktree.create`：在已准入的固定请求上由脚本内部添加 `launchSource: "auto_evolve"`
   （不在 `CREATE_FIELDS` 用户可填集合内，用户给 `launchSource` 按
   `unsupported_create_fields` 拒绝）与 `autoEvolveCandidate`。result 的 `launchReceipt`
   必须回显同五字段；缺失/形状非法/值不符时抛 `LaunchReceiptMismatch`（`.code`
   恒为 `launch_receipt_mismatch`，message 分别为 `launch_receipt_missing` /
   `launch_receipt_invalid` / 不符），账本先记 `Unconfirmed` 再抛出。
3. `agent.quota.launchOutcome`：`status: verified` 且 `poolId` 匹配之外，显式路径还要求
   result 回显同五字段，缺任一字段按 `auto_launch_identity_not_verified` 拒绝，账本记
   `identity_mismatch`。终端的 model/status 行落盘有数秒延迟，主机在证据未就绪时返回
   `pending`（不消费待核验记录、不禁用路径）；客户端在独立的 `--identity-timeout` 窗口内按
   `--delivery-poll` 轮询（窗口同时约束重试起点与单次读超时），仅终态
   （`verified`/`mismatch`/`unverified`/`unknown_launch`/超时）才记录并判定。窗口耗尽仍为
   `pending` 时按 `identity_unverified` 记 `Unconfirmed`，这是证据未就绪而非错配：不暂停池，
   claim/slot/reservation 保持保留，对账继续等待真实终态。

账本按来源记 `origin: "auto_refill"`（带 `--auto-refill`）或 `origin: "manual"`（一次性交接），
并记 `explicitCandidate: true` 与推荐五字段。送达（delivery）先于身份读数落账，所以带候选的
启动在身份结论到达前保持 `Starting`，不会先按 `not_applicable` 进入 `Running`；身份错配因此
仍能转 `Unconfirmed` 并保留占用。

一次性交接的调用形态（不带 `--auto-refill`；`create-params.json` 仍是不含候选的固定请求，
候选文件内容见上面的五字段对象）：

```bash
# 先预览：不连接 runtime，只显示将带上的候选
python3 -B "$SKILL_DIR/scripts/rpc.py" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" \
  --method worktree.create --params-file "$PRIVATE_DIR/create-params.json" \
  --candidate-file "$PRIVATE_DIR/auto-evolve-candidate.json"

# 执行：recommend 准入 → create（带候选与 launchReceipt 断言）→ launchOutcome 身份核验
python3 -B "$SKILL_DIR/scripts/rpc.py" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" \
  --method worktree.create --params-file "$PRIVATE_DIR/create-params.json" \
  --candidate-file "$PRIVATE_DIR/auto-evolve-candidate.json" \
  --execute --state-dir "$PRIVATE_DIR/launch-intents" --timeout 600
```

计划预览（`scripts/plan.py`）在授权文件给 `explicitCandidate` 时，向 recommend 只发
`{"mode":"auto","autoEvolveCandidate":<候选>}`（不带 `clientMutationId`，不绑定启动）；
形状校验与主机回显确认都在 `auto_evolve_plan.build_plan`：无回显
`explicit_candidate_unsupported`、回显不同值或 selected 行五字段不符
`explicit_candidate_mismatch`，`recommended` 带 `selection: "explicit"`。执行时仍走上面
准入与三段核验链路重新核验。

Codex 的显式 profile 由主机实现：`codex --profile <name>` 只认独立的
`<name>.config.toml`，其中 `model` 需唯一；legacy `[profiles.*]` 段不能单独使用。
宿主为 `codex`、`devin`、`pi`、`codebuddy`、`antigravity` 都实现了显式 `--model` 透传
（无人值守启动另带 bypass 参数），并在启动后按终端反查身份；最终支持集合以
`agent.quota.recommend` 回显与 `launchReceipt` 为准，回显缺失即
`explicit_candidate_unsupported`。模型不能与默认模型或其他 Profile 共用，不能切换到
其他供应商；宿主会拒绝自定义启动命令或环境覆盖。实际 Profile 由终端钩子报告的
Agent、模型与宿主配置唯一反查，并非钩子直接报告。无法唯一归属时停止该路径。

### 任务分档 taskTier（issue #260）

`agent.quota.recommend` params 可带可选 `taskTier`（`"light" | "standard" | "heavy"`）：
主机按该档做候选过滤与打分，不支持该档的候选以 `task_tier_unsupported` 跳过；result 必须回显
同值 `taskTier`，缺失或不同值时 helper 以 `task_tier_not_honored` 拒绝，不回退默认档。
`auto_evolve_tick` 的派发准入自动解析并携带（规则见 SKILL.md「任务分档」）；手工
`worktree.create` 可用 `--task-tier <档>` 与 `--task-tier-source <来源>`（仅在走
`--auto-refill`/显式候选准入路径时有效，否则 `task_tier_requires_admission`）。

`scripts/task_tier.py` 是分档的唯一实现：`prompt` 打印分类提示与 verdict 契约
（`{"tier": ...}` / `{"insufficient": true}`），`resolve` 离线解析有效档（标签优先，
冲突/非法/范围变化回落 verdict 再回落 `standard`），`labels` 规划或写入
`task-tier:*` 标签（默认 plan 只读，加 `--execute --repo --issue --metadata
--runtime-id` 才发 `github.updateIssue`，写后读回校验）。三者均为标准库，不调用模型。

批量与建单接入同一契约：`backfill --repo … (--issues 1,2 或 --query … --limit N)
--verdicts-file verdicts.json [--execute]` 逐条补标并把 `missing_verdict` /
`classifier_error` / `verify_failed` 汇总进 `retry`；`after-create --repo … --issue <编号>
[--verdict-file …] [--execute]` 是建单后的后置打标钩子，分类不足或分类器故障时
返回 `ok` + `status` 供记录与重试，绝不阻断建单。两者都只经 `github.workItem` /
`github.updateIssue` 写 `task-tier:*`，写后读回校验。

### 只读计划预览与固定时刻回放（AE-04/AE-06）

`scripts/plan.py` 只发只读 RPC，读取授权 issue、`github.workItemDetails`、`worktree.list` 和
`agent.quota.recommend`（`{"mode":"auto"}`，不带 `clientMutationId`，因此只复用准入结论、不绑定启动；
当派发目标 issue 解析出非 `standard` 的 taskTier 时会补发一次带 `taskTier` 的同参数读，
使快照与 `prepare` 的派发准入使用同一分档），
再交给控制平面的 `auto_evolve_plan.build_plan`。它不创建工作区、不启动 Agent、不写文件。

```bash
# 只读预览：授权范围只来自 authorization-file，没有 --repo/--query 覆盖
python3 -B "$SKILL_DIR/scripts/plan.py" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" \
  --authorization-file "$PRIVATE_DIR/plan-authorization.json"

# 需要保存快照时，把 {snapshot, plan} 打到 stdout，由调用方重定向到私有位置
python3 -B "$SKILL_DIR/scripts/plan.py" ... --emit-snapshot > "$PRIVATE_DIR/plan-snapshot.json"

# 固定时刻离线回放：不连接 runtime，--at 只允许与 --snapshot 同用
python3 -B "$SKILL_DIR/scripts/plan.py" --snapshot "$PRIVATE_DIR/plan-snapshot.json" --at <ms>
```

授权文件至少包含 `repo`（`id:<repo-id>`）、`query`、`providerIdentity`，以及可选的
`labels`/`excludeLabels`/`excludeIssues`、`priorityLabels`/`defaultPriority`、
`requireAcceptance`（默认 `true`）、`expiresAt`、`maxSnapshotAgeMs`、`maxLaunchable`、
`concurrency: {maxActive, currentActive}` 和 `dependencyStates`。`expiresAt` 在首个 RPC 前用真实
时钟检查；正文里的 `依赖 #N` 不会被当成查询授权，未在 `dependencyStates` 里核实的依赖只让候选等待。
`selectedCandidateId` 为 `null` 时不自行挑选 Agent。`--at` 只用于回放；live 的最终时刻在配额读取后
才确定，避免把 host 的 `decidedAt` 误判成未来快照。

读取上限都是显式参数：`--details-limit`（默认 20）之外的 issue 仍进队列，但记为
`detail_unavailable` 等待，不会把队列前缀当成整个队列；`--pr-limit`（默认 20）之外的关联 PR 不读
状态，保留 `unknown`（`unknown` 按未关闭处理，因此仍排除候选，不会漏掉已有 PR）。单个
`github.workItemDetails` 被拒只让该 issue 等待，不阻塞整份计划；只有 `worktree.list` 截断、缺 host
或 PR 列表标记为未查询时才 `blocked`。

**已知边界（AE-04 的已有工作区判断）**：`worktree.list` 受工作区可见性来源设置过滤，运行时不返回
被隐藏的工作区，也没有「隐藏了多少」的字段。被隐藏的绑定在这个快照里无法被证明，plan 只能对列出的
工作区做排除；预览不因此视为已确认未绑定，真实启动仍按 SKILL.md 的实时绑定核验。

### 客户端超时后的只读对账

`--timeout` 到点（`runtime_timeout`）、`runtime_eof`、断线或回执身份不匹配，都只证明**这次等待**
结束，不证明创建失败：服务端的 `git worktree add` 在自身等待到点后仍继续跑，工作区可能随后建成，
Agent 也可能已经启动。这时按固定顺序只读对账，不重提请求：

1. 已知 `worktree.id` 时直接 `worktree.show`（`{"worktree":"id:<id>"}`）核验绑定；
   只有 id 未知（如创建超时冷恢复）才 `worktree.list`
   （`{"repo":"id:<repo-id>","limit":200,"includeArchived":false}`）：先看 `truncated` 与
   `hostScope`，再按 provider 身份 + issue 号 + owner runtime/repo 匹配绑定，不按显示名或数字猜。
   `includeArchived:false` 让截断与计数只覆盖未归档工作区；旧 runtime 忽略该字段、
   仍按全量截断时照旧 fail-closed。
2. `worktree.show`（`{"worktree":"id:<完整worktree.id>"}`）：核对 `linkedWorkItem`、
   `linkedTaskSourceContext`、`createdWithAgent` 与 `taskWorkspace` readiness；Agent 可能已提交，
   所以核验 pinned base 是否为 HEAD 祖先，不能只因为 HEAD 不再等于 base 就判错。
3. `terminal.list`（`{"worktree":"id:<完整worktree.id>"}`）→ `terminal.show`（`{"terminal":"<handle>"}`）：
   找到该工作区的终端并核对身份；没有终端不证明没有创建工作区。
4. `terminal.agentStatus`（`{"terminal":"<handle>"}`）：`isRunningAgent` 与 Agent 自己上报的
   `status`；`working`/`permission` 才是一个 turn 在跑。

任务 sparse 还可读 `worktree.createStatus`（`{"repo":"id:<repo-id>","limit":20}`），但它只覆盖
任务 sparse 创建日志，不是通用 `clientMutationId` 幂等查询。任何一步查不到都记为未知，
不当作“没创建”。不要重提请求、不要换 `clientMutationId`、不要删除 intent（包括未发送的意图）、
不要换 state-dir 或 repo ID；后续恢复动作另行授权，报告里写“结果未知 + 已观察到的事实”。

### 回执断言：工作区建好不等于 Agent 启动

`--execute` 收到成功的 `worktree.create` 回执后不只转发，还会断言请求的 Agent 真的起来了：

- handle：`result.agentTerminalHandle`，或退回 `result.startupTerminal.handle`，必须是非空字符串；
  `startupTerminal.spawned: false` 不得当作已启动。
- 身份：`result.worktree.createdWithAgent` 必须等于请求的 `startupAgent`。缺失也算不满足（fail closed）——
  无法核实的 Agent 不能记作已创建。

任一不满足：非 0 退出，错误码 `agent_not_started`，message 带具体判定（如 `no_agent_terminal_handle`、
`agent_identity_mismatch`）。intent 与 `.response.json` 都保留，作为“已创建但未启动”的证据；
不重试、不补发 prompt、不换 `clientMutationId`。这类结果就是半成功，报告里必须写成半成功。
账本在报错前先写 `Starting → Unconfirmed`（reason `agent_not_started`），claim/slot/reservation
保持保留。成功回执里的 `worktree.id`/`path`/`branch`/`head`、`createdWithAgent` 与
`terminalHandle` 先作为 `worktree` 事件落账，再判 Agent；即使随后进入 `Unconfirmed`/`Failed`，
也能从 attempt 反查已创建的工作区。

原生失败（`ok: false`）照旧直接返回并退出非 0，不触发本断言，也不重试；账本先记
`Starting → Unconfirmed`（reason `workspace_create_failed`）。`transport` 超时/断线同样先记
`launch_outcome_unknown` 再抛出，保留 claim 与 intent。

### 送达断言：Agent 启动不等于任务送达

`agent_not_started` 通过后，只要本次请求带 `startupPrompt`，`--execute` 还会断言任务真的进入了
会话。启动命令可能是 wrapper，而 wrapper 可以在退出 0 的同时把 brief 丢掉（issue #88）：
handle 与 `createdWithAgent` 只能证明进程起来了。

- 证据：只读 `terminal.agentStatus` 的 `isRunningAgent` 与 agent 自己上报的 `status`；唯一的
  正证据是 `working`/`permission`（一个 turn 在跑）。PTY 存在、TUI 空闲、界面有文本都不算。
- 窗口：`--delivery-timeout`（默认 120s，上限 3600）、`--delivery-poll`（默认 2s）、
  单次读超时 `--status-timeout`（默认 30s）。每次读都独立超时，读不到/读不懂不算 turn。
  启动后身份核验的 `pending` 轮询使用独立窗口 `--identity-timeout`（默认 30s，上限 3600），
  与 delivery 窗口分开计，不消耗授权时间预算。
- 判负：非 0 退出，错误码 `launch_unconfirmed`，`error.details.reason` 为
  `no-turn-observed`（agent 在跑、也发布过状态，但没有 turn）、`agent-not-running`（前台不是 agent）、
  `status-unavailable`（读不到状态、agent 在跑但从不发布 `status`，或 handle 不一致）。
- 证据：`error.details.evidence` 带 `agentHandle`/`statusReads`/`agentRunningObserved`/
  `lastAgentStatus`/`lastReadError`/`launchOutputClass`，并写入 intent 旁边的
  `<intent>.delivery.json`。intent 与 `.response.json` 同样保留。
- 禁止：不补发 prompt/Enter、不重开 agent、不删意图、不换 ID、不把窗口外的情况说成“未送达”。
- 账本：报错前先写 `Starting → Unconfirmed`（reason `launch_unconfirmed`，带 receipt 与 reason），
  claim/slot/reservation 保持保留。

`launchOutputClass: shell-compatibility` 表示 pane 里有 bash-only 构造在 `sh`/`zsh` 下的报错
（`shopt: … not found`、`bad substitution`）；它只是与 verdict 并列的旁证，不是送达失败的判据。
启动命令自己的契约（wrapper 透传/非零退出、`exec` agent、shell 兼容）见
[启动命令契约](../../../docs/design/launch-command-contract.md)。

### 只读自查：不是 skill 发出的创建

CLI 等价命令（`orca worktree create --issue ...`）会丢掉 `linkedWorkItem`、`linkedTaskSourceContext`、
`startupAgent`、`startupPrompt`、`launchSource`，但仍以成功返回一个裸 shell 工作区。它是**无效执行**，
不能用“工作区成立”代替。核对自己或别人报的那次创建时，用同一个 helper 的只读方法：

```json
{"worktree":"id:<完整worktree.id>"}
```

```bash
python3 -B "$SKILL_DIR/scripts/rpc.py" \
  --metadata "$METADATA_PATH" --runtime-id "$RUNTIME_ID" \
  --method worktree.show --params-file "$PRIVATE_DIR/show-params.json"
```

判定：`result.worktree` 缺 `linkedWorkItem`、`linkedTaskSourceContext` 或 `createdWithAgent` 任一项，
即为“这次创建不是 skill 发出的”；`createdWithAgent` 与意图里的 `startupAgent` 不符也按未开工报告。
该命令只读，不改绑定、不补 Agent。需要继续开工只能在单独授权下重新走完整 `worktree.create`。

### 身份核验后的账本结论

`agent.quota.launchOutcome` 为 `verified` 时 attempt 进入 `Running`；`mismatch`、`unverified`、
`unknown_launch`、窗口耗尽仍为 `pending` 或不可识别的状态先写 `Starting → Unconfirmed`
（reason `identity_mismatch` / `identity_unverified`），再按原语义报错；只有真实错配
（`mismatch`、或显式路径缺字段/字段不符）才暂停池，`pending` 超时不暂停。`verified` 但返回的 `poolId` 与推荐不一致同样记
`identity_mismatch`，不进入 `Running`。显式候选（attempt 带 `explicitCandidate`）额外要求
verified result 回显全部五字段（`candidateId`/`agent`/`profile`/`modelId`/`poolId`）且与
recommendation 一致，缺任一字段或值不同同样记 `identity_mismatch`（detail 列出不一致字段）。
claim/slot/reservation 保持保留；不重试、不换 ID。

## 生命周期账本与记录命令

账本只由 `--execute` 和 `auto_evolve_record.py` 写入；后者不发送 RPC：

```bash
python3 -B "$CODE_ROOT/auto_evolve_record.py" task-key --repo id:<repo-id> --issue 123 \
  --host github.com --owner <owner> --repo-name <repo>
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

`submit-for-review` 只在当前 head 的最新验证通过时进入 `ReadyForReview`；缺失/失败/旧 head
分别拒绝为 `verification_missing` / `verification_failed` / `verification_stale`。
`tests/run_blast.sh --dry-run` 是选区预览，不作为 verification 证据；docs-only 变更
（`changedPaths` 全在 `swarm/docs/**`、`docs/**` 或顶层 `*.md`）记 `scope: "not-applicable"`，
`run_blast.sh` 空选择（exit 2）也只在 docs-only 变更上被接受；含任一代码路径仍为
`verification_failed`。
`Accepted` 不隐含 `merged`；合并用 `record-merge --commit <sha>` 或 `--not-merged` 单独记录。
另有 `record-intervention`、`fail`、`cancel`、`takeover`、`release-claim`。拒绝时退出 1，
stderr 为 `{ok:false,error:{code,message}}`。

## 源码核对入口（仅源码布局，不随控制平面产物发布）

下列为仓库相对代码定位，不是运行时需要安装的依赖：

- `orca/src/cli/runtime/transport.ts`：Unix RPC NDJSON、authToken、keepalive、请求 ID。
- `orca/src/shared/runtime-bootstrap.ts`：`orca-runtime.json` 与 transports/legacy transport。
- `orca/src/shared/rpc-contract/github-repo-work-item-params.ts`：查询/详情请求。
- `orca/src/main/runtime/rpc/methods/github-repo-work-item-methods.ts`：方法注册。
- `orca/src/shared/rpc-contract/worktree-create-params.ts`：创建字段与 clientMutationId。
- `orca/src/main/runtime/rpc/methods/worktree.ts`：创建/去重、show、createStatus。
- `orca/src/shared/rpc-contract/worktree-params.ts`：task sparse mode 与 requiredPaths。
- `orca/src/shared/task-source-context.ts`、`workspace-linked-item.ts`：绑定/source 结构。
- `auto_evolve_lifecycle.py`、`auto_evolve_evidence.py`、`auto_evolve_record.py`、`auto_evolve_plan.py`：
  任务账本、AE-09 证据门禁与记录 CLI、AE-04/AE-06 只读候选队列与计划（控制平面根下，和 `skills/` 同级）。

## 验证与已知边界

离线定向测试（源码仓库 `swarm/` 下，串行 1 job）：

```bash
env -u SWARM_WORKER_PROFILES -u RSI_CHECKER_TEST_ROOT \
  PYTHONPATH=.:tests python3 -B -m unittest core.test_auto_evolve core.test_launch_delivery \
  core.test_auto_evolve_lifecycle core.test_auto_evolve_evidence core.test_auto_evolve_record \
  core.test_auto_evolve_plan -v
```

测试覆盖 preview 无副作用、写方法白名单、请求身份/sparse 校验、排他意图与未知结果、
创建回执的 Agent 断言（有 handle / 缺 handle / 身份不符或缺失）、送达断言的判定与证据
（turn 出现/只有 idle/没有 agent/状态不可读/handle 不一致）、三种启动 wrapper fixture
（bash-only 环境、吞掉 brief、透传 brief）、
Unix framing/keepalive/响应身份、目录及父级同步顺序/失败拒绝发送、连接与发送共享总超时、
启动形态判定（single/swarm/blocked 每条门、显式 4 与缺失/非法/越界拒绝、`cross_repo` 缺口、
prompt 不放大授权），以及账本的状态边/单一认领/占用结算/窗口重置/证据门禁。
只读计划另测优先级/FIFO、去重、已有工作区与 PR、依赖与验收筛选、配额/人工活动/并发门、
明细与 PR 读取上限、单条明细失败不阻塞，以及固定时刻回放与 `planDigest` 的确定性。
AE-15 另测显式候选：plan 的主机回显确认/拒绝与同 agent 双 profile 切换、rpc 的
recommend 回显/selected/eligible/字段一致性核验、`launchReceipt` 三种拒绝、
`--candidate-file` 冲突与 preview 展示、launchOutcome 五字段核验、不带 `--auto-refill`
的一次性交接同样走完整链路且账本记 `origin: manual`、`codex`/`devin`/`pi`/`codebuddy`/
`antigravity` 五个 Agent 的五字段核验，以及 lifecycle 的 explicit 五字段身份核验与
送达后等待身份才转 `Running` 的顺序。
这些测试验证 syscall 顺序和模拟失败，不是实际主机断电或存储后端耐久性验收；也不证明真实
Agent 收到任务、UI 显示一致、跨设备互斥或业务完成。
真实创建 + 关联 + Agent 首轮任务的端到端验证需要单独获准的 issue/工作区/费用预算。
安装、发布和定时调用均不由添加这个 skill 自动发生。
