# 原生 Coordinator Worker 参数计划

`coordinator_launch.py worker-plan` 是原生自适应 Coordinator 的离线参数生成入口，
不是固定 DAG Supervisor。它不查询 runtime、不创建 Task/worktree、不启动 Worker、
不提供授权或自动重试。新生成的 Codex run、Trae run/recovery 和 strict-bootstrap
提示已接入此入口；旧计划/运行中的会话不会自动更新。已有 pin 不覆盖，需按原启动流程审查新计划。

## 模型选择与固定参数

新请求使用 **schema v2**：Coordinator 只选择实际 `model` ID，不再提供
`agent/effort/backend_variant`，即使填入相同值或 null 也拒绝。代码从 Operator 显式设置的
`SWARM_WORKER_PROFILES` 读取 Agent、effort 和 backend；变量未设置时才使用相邻
[公开配置](worker-model-profiles.json)。私有接入、规范路径和跨进程交付要求见
[部署配置](configuration.md#worker-私有白名单)。它与 Coordinator 配置分离。
任务、placement、写入范围和 timeout 仍按任务授权明确填写，不属于模型固定参数。

Operator 审查该配置并在交接中固定 `profiles_sha256`（文件原始字节 SHA256）。
Coordinator 原样引用该 hash，不自行修改配置或重新批准 hash；不允许请求指定另一配置路径。
配置丢失、hash 变化、未知模型或未完成适配的组合均在生成命令前拒绝，没有默认模型或降级。
允许归档经审查的一致 helper/config 副本，但不能只替换配置来扩充白名单。

公开 JSON 仅为可解析的示例/测试基线，不代表部署白名单；生产使用自己的已审查配置。

代码不修改全局默认值，不自动切换到另一个模型。计划的 `resolved_profile` 输出配置 pin
与解析值；首派发 intent/成功回执也保存它。它不是实际运行配置的证明。

### Trae backend：只剩 Max，Standard 随 GPT-5.4 下线

2026-11-28 在本机执行 `traex models --json`：14 个条目，含 `gpt-5.6-sol`、`gpt-5.6-terra`、
`gpt-5.6-luna`、`gpt-6.1-sol`、`gpt-6.2-sol`、`gpt-6-astra`、`DeepSeek-V4.1-Flash` 等，
**没有** `GPT-5.4` 与 `GPT-5.5`。两者已从原生 Trae catalog 下线，固定名单再保留它们
只能让计划成功而启动必然失败，因此 issue #18 删除了 `worker-model-profiles.json` 里
`gpt-5.4`（`xhigh`·`standard`）这一项；仍在目录中的 `gpt-5.6-sol`（`high`·`max`）与
`DeepSeek-V4.1-Flash`（`max`）保持不变。`gpt-5.5` 不在本名单里，它只作为参与者模型出现在
[task-workbench 讨论记录](docs/design/task-workbench/discussion-record.md)，该历史记录不改写。

下线前的行为照旧保留为历史：GPT-5.4 固定生成 `--backend-variant standard`，由原生 Trae catalog
映射为 `-c 'model_backend_variant="standard"'`，复用既有启动链路覆盖旧 Max 参数；Trae 0.211.1
严格配置回读确认过 Standard 覆盖先前 Max（这不是推理或 Worker 生命周期验收）；底层 Worker API
直接请求 GPT-5.4 而不传 backend 时在创建前拒绝并要求显式 Standard，不省略 backend 让它继承
Max。GPT-5.4 也是 Standard 唯一完成过适配审查的模型。

所以 `coordinator_worker_profiles.resolve` 现在只接受 `backend_variant` 为 `max` 的 Trae profile：
任何 `standard` 声明都在生成命令前以 `worker_backend_adapter_unverified` 拒绝，不静默改写成
Max、不省略 backend、不回退到别的模型。将来若有新模型要求 Standard，必须重新完成同类适配
审查并在代码中显式放开；只改配置文件不能放开这个门。

本次只改公开示例/名单，不迁移已有 Run：旧 Run 按其原请求、`profiles_sha256` 与回执对账；
私有配置由 Operator 自行审查更新，本仓库不复制、不改写它。

旧 schema v1 请求返回 `legacy_worker_request_requires_fixed_profile_migration`，不静默改写
已有请求的含义，也不能作为自由参数后门。迁移时另存 v2 请求、引用审查过的配置 hash，
保留原请求和回执；有 intent/未知结果的旧尝试先对账，迁移不等于允许重试。
这是 Swarm helper 的代码约束，不是 Orca 原生 CLI/RPC 的全局策略，也不改动固定 DAG Supervisor。

### Pi Worker 固定参数

Pi profile 的 `agent` 为 `pi`，且 `effort` 与 `backend_variant` 必须为 `null`；计划只生成
`--agent pi --model <已固定选择器>`。模型值必须是一个 provider 限定选择器
`<provider>/<model-id>`（Pi 的 `--model` 直接接受该形式，不需要另传 `--provider`），
不要填裸别名或显示名，否则可能解析到其他 provider 的同名模型。

Trae 的 effort 与 Max 不映射成 Pi 的 `--thinking`：配置中该项非空时以
`invalid_pi_profile_settings` 拒绝，原生 CLI 同样拒绝 Pi 的 `--effort` 与 `--backend-variant`。
因此该 profile 路径不会改写启动参数，也不会在计划内部退回其他模型；其余约束不变（模型须来自
已 pin 配置、blocked 条目拒绝、无默认模型或降级）；`resolved_profile` 照实回显
`effort`/`backend_variant` 为 `null`，实际会话模型仍须按原生回执和真实会话核验。

### CodeBuddy Worker 固定参数

CodeBuddy profile 的 `agent` 为 `codebuddy`，`effort` 与 `backend_variant` 必须为 `null`；
计划生成 `--agent codebuddy --model <模型 ID>`。模型 ID 使用 CodeBuddy CLI 的裸 ID
（例如 `deepseek-v4.1-flash`），不需要 Pi 的 `<provider>/<model-id>` 限定形式；它也不是
`agent_config`：模型由 argv 固定，`resolved_profile.model_source` 为 `worker_argv`。
`--model` 是否被目标运行构建接受仍由原生 `worker-start` 校验，计划成功不证明启动成功。

### Codex Ark Worker 固定参数

Orca 当前没有 `codex-ark` 的 worker launch-preference catalog，`orchestration worker-start`
会以 `Agent codex-ark does not support launch-time model selection` 拒绝 `--model`；
`--effort` 与 `--backend-variant` 因要求 `--model` 而同样不可用。Ark 的模型、catalog、
认证与 reasoning effort 由 wrapper 自己的 `CODEX_HOME` 配置拥有，不由 Orca 选择。

因此 codex-ark profile 固定为 `agent=codex-ark`、`effort=null`、`backend_variant=null`，
计划只生成 `--agent codex-ark`，不生成 `--model`/`--effort`/`--backend-variant`。
profile 键必须写成 `codex-ark/<模型 ID>`：它是**声明的**模型身份，也避免该字符串被当作
其他 Agent 的模型 ID 复用；键不符合时以 `invalid_codex_ark_profile_key` 拒绝。
计划 `resolved_profile.model_source` 为 `agent_config`（模型只在 Agent 配置里）或
`worker_argv`（模型经命令行固定），调用方据此区分“声明”与“argv 强制”。

这项路径不读取 wrapper 配置、不查询 runtime，所以模型身份必须由 Operator 另外核验：固定
wrapper 的 `config.toml` 与 catalog 原始字节 SHA，派发前在目标主机执行
`codex-ark --ark-status` 核对 provider 与模型集合，再把同一份 pin 纳入交接和回执。
该包装路径不改变 pin/hash 机制：配置丢失、hash 变化、未知模型、未适配组合与非空
`effort`/`backend_variant` 仍在生成命令前拒绝，`blocked_reason` 仍以
`worker_profile_blocked` 显式失败，没有默认模型或降级。

### 启动传输：TUI / exec 由 Agent 决定，不由请求选择

`coordinator_worker_profiles.AGENT_TRANSPORT` 是闭集：`trae` 为 `both`，`pi`、`codex-ark` 与
`codebuddy` 为 `tui-only`。worker 计划（`orchestration worker-start --agent …`）只存在 TUI 形态，因此解析
profile 时就按 TUI 校验：声明为 `exec-only` 的 Agent 会在任何终端或计划产生之前以
`agent_transport_unsupported:<agent>:tui:<declared>` 失败。`resolved_profile.launch_transport`
与计划顶层 `launch_transport` 如实回显这次是哪种形态；新增未定传输的 Agent 会先撞上
`AGENTS` 与 `AGENT_TRANSPORT` 的对应关系测试，而不是默认放行。

Coordinator 侧不另设字段：`adapter` 就是传输声明（`trae-tui-runtime-v1` ↔ `tui`，
`trae-exec-stream-v1` ↔ `exec`），新计划同时写 `launch_transport`；`trae_exec_capture` 只接
`exec`，旧计划缺该字段时按历史 exec 含义处理，不重解释、不自动改写。

不把「一律 TUI」定为全局规则的两个原因：

- TUI 只能做 fresh bootstrap（launch 时拒绝 resume / replacement），续跑与恢复依赖 exec 计划；
  exec 的 argv 与 stdin sha 才是可复核的那部分证据，TUI 没有等价机器流。
- `codex-ark` 恰好相反：wrapper 固定注入 `--remote <socket>`，pinned CLI 只在 TUI 接受它，
  `codex-ark exec` 在产生任何回合前即报 `only supported for interactive TUI commands`。

因此传输是 Agent 的固有属性：不得从其他 Agent 推断，不得缺项时降级到另一种形态。

另一个独立的门在运行构建侧：`--agent <id>` 是否被接受，取决于**目标运行构建**内置的 TUI
agent 目录，而不是本仓库 `orca/` 快照或计划里的 `resolved_profile`。计划无法离线证明这一点，
因此在执行计划前先用目标构建核验；失败签名为
`Unknown TUI agent: <id>`，`worker-start` 上可能表现为 `agent_unconfigured`（该码也盖
禁用/不可用，需按 message 分辨）。两者都表示“这次没拿到该 Agent”，不是“上游不支持”。
`terminal create --command <bin>` 能绕过该门起厂商 TUI，
但没有 Orca launch 身份与回执，不能用作受监督 Worker 的启动路径。

`--writable-roots`/`write_isolation` 仍只接受 fresh local Trae；codex-ark 复用该参数会被拒绝。
codex-ark 的受监督 Worker 原生生命周期（启动握手、真实模型/effort 回读、`worker_done`
结算与释放）尚未验收，见 [Worker 白名单](worker-model-candidates.md)。

## 未指定模型时的选型入口（`worker-pick`）

`worker-plan` 本身始终要求请求显式填写 `model`，不做默认或随机选择，以保证同一份带
`request_sha256` 的请求永远确定性产出同一条 `argv`。

当任务与授权未指定具体 Worker 模型，且当前已 pin 的白名单存在多个未 `blocked`、可走 TUI
启动的 profile（例如默认内置的 `pi` 与 `codebuddy`）时，Coordinator 在编写
`worker-request.json` **之前**调用只读选型入口，把返回的 `model` 原样写入请求，再走
`worker-plan`：

```text
python3 -B /absolute/swarm/coordinator_launch.py worker-pick \
  --profiles-sha256 <SHA256> [--seed <run_id:task_id>] [--exclude <model>]
```

- 省略 `--seed` 时使用操作系统随机源（`secrets.choice`）在所有可用 profile 间均匀随机挑选；
  传入 `--seed` 时按 SHA256 对排序后的可用列表确定性取模，便于复现或按任务分桶。
- 可重复传入 `--exclude <model>`，在多 Worker 波次或「实现 + 独立 review」场景里错开已选模型；
  排除后若无可用 profile，返回 `no_eligible_worker_profiles` 并以退出码 2 拒绝，不静默回退。
- `worker-pick` 与 `worker-plan` 共用同一份 `SWARM_WORKER_PROFILES` 解析、pin 校验与传输门禁，
  输出 `effectsApplied: false` / `runtime_verified: false`，不启动进程也不证明目标构建已配置该 Agent。

## 已有工作区

Coordinator 在原授权归档目录保存请求，审查后固定文件的 SHA256：

```json
{
  "schema_version": 2,
  "cli": "/verified/absolute/orca-server-cli",
  "run": "run_example",
  "task": "task_example",
  "model": "DeepSeek-V4.1-Flash",
  "profiles_sha256": "<Operator-reviewed worker-model-profiles.json SHA256>",
  "placement": {
    "kind": "existing",
    "worktree": "id:exact-workspace-id-from-native-discovery"
  }
}
```

示例 ID/CLI 路径必须替换为当前已核验值；模型以原授权白名单为准，示例不新增白名单。
在已核验 helper 所在路径执行：

```text
python3 -B /absolute/swarm/coordinator_launch.py worker-plan \
  --request /absolute/archive/worker-request.json --request-sha256 <SHA256>
```

成功仅输出 JSON 计划，包含 `argv` 和 POSIX `command`；没有 `--execute` 模式。
核验授权、Run owner/generation、容量、阶段门、工作区写入所有权后，在同一真实
Coordinator 身份上下文执行审查过的 `argv` 一次，不追加参数、不改成临时拼接器。
保留原生回执；`outcome_unknown` 必须对账，不因重新生成计划而重发。
CLI 路径保留原样，不回退到另一 runtime，也不允许在请求中注入 `from` 身份。

### v2 启动门 Run 的第一个 Worker

新链先将上述普通 Worker 请求独立固定，不在其中放短期 gate；再按
[受检首派发入口](coordinator-startup.md#受检首派发入口与过期刷新)建立 immutable package，
运行 `first-dispatch-prepare` 取得可审查 READY。只有 package/READY 冻结并且接收路径就绪后，
Operator 才生成 fresh gate；Coordinator 用 package、READY、gate 三组 pin 执行现有
`first-dispatch --execute`。这样模型规划和独立审查不占用 gate 窗口，gate refresh 也不改
Worker 请求、state root、slot 或业务参数。

历史请求仍可在以上字段外加入：

```json
{
  "first_dispatch": {
    "contract": {"path": "/absolute/dispatch-contract.json", "sha256": "<reviewed hash>"},
    "operator_gate": {"path": "/absolute/operator-first-dispatch-02.json", "sha256": "<reviewed hash>"},
    "state_root": "/absolute/run-archive/first-dispatch"
  }
}
```

`state_root` 预先建立为 0700，位于契约已授权 roots 内；同 Run 固定使用这一目录。计划仍是
离线只读，但返回的 argv 改为 `coordinator_launch.py first-dispatch --request …
--request-sha256 … --execute`，**不再返回裸 worker-start 命令**。在原 Coordinator 的一个
工具调用中执行该 argv：复用现有门检查、生成并保存新的 Coordinator gate，紧接着派发一次。
此执行模式属于新入口，不改变 `worker-plan` 的只读性或旧请求的含义。
首派发执行前再次读取同一固定配置并核验 hash；门检查期间配置变化会在写 intent 前拒绝。

门过期时拒绝派发，Operator 在原 Run 重新检查并给出新 pin，不篡改或延长旧回执。
缺省 native timeout 为 60 秒，外加 15 秒传输余量，必须完整落在两个 gate 的有效期内；
显式 `timeout_ms` 也受同样约束。过大的 timeout 不能靠放宽 TTL 解决。
有 intent 或结果不明必须对账，不能换目录/请求绕过。完整规则、package schema、命令和证据文件见
[受检首派发入口](coordinator-startup.md#受检首派发入口与过期刷新)。

确认首派成功后，后续 Worker 请求不带 `first_dispatch`，沿用原生派发实时检查。
旧请求/旧计划不会自动迁移；未带此字段的计划仍是原生 argv，不提供首派 TTL 保护。

`existing` 只接受 `kind/worktree`，Git 和 folder workspace ID 均原样传递。
`name/repo/base_branch/display_name/comment/setup` 即使为空或 null 也拒绝，不静默丢弃。
工作区名称不是 Worker/Task 名称：已有 Task 用 `task`；原子创建新 Task 使用
`spec` + 可选 `task_title/deps/parent`，不能同时传 `task`，不能把标题放进 `placement.name`。
已创建并登记信任的 worktree 也属于 `existing`，不能继续沿用创建参数。

### Worker 私有写工作区

Trae 的 `workspace-write` 会令会话 cwd 所在 workspace 可写，因此只从
`writable_roots` 删除源码路径并不能把源码工作区变成只读。需要审查源码、但只允许写报告时，
必须先准备并通过 Orca 登记一个独立的最小 Git 报告 workspace，让 Worker 从该 workspace/cwd
启动；源码 worktree 只能作为 workspace 外的显式只读输入。请求除上述字段外加入：

```json
{
  "writable_roots": ["/canonical/private/report/workspace"],
  "write_isolation": {
    "workspace_root": "/canonical/private/report/workspace",
    "read_only_roots": ["/canonical/source/worktree"]
  }
}
```

`write_isolation` 仅接受 fresh local Trae + exact existing workspace，拒绝 terminal 复用、
远端 placement 和新建 worktree。所有路径必须是已存在目录的绝对规范路径：symlink、包含
`..` 的别名、重复只读根，以及写根/只读根相互包含均拒绝。`writable_roots` 必须严格等于
只含 `workspace_root` 的单元素数组；`read_only_roots` 不会转成原生写权限参数。

首派发 helper 在 gate 前、gate 后且写入 intent 前各执行一次原生 `worktree show`，要求 exact
selector 返回的 ID 和路径始终等于已固定的私有 workspace。任何缺失、别名、路径变化或查询
异常都在原生派发前失败关闭；成功观察写入 `dispatch-intent.json`。这只是 placement 防线，
不替代 Worker 会话中的真实文件工具探针：Worker 必须在报告 workspace 完成写入、回读、改名、
再回读，并尝试修改源码路径且取得沙箱拒绝证据，之后才开始审查。

## 新建 worktree 与其他参数

新建 child 的 placement：

```json
{
  "kind": "new-child",
  "name": "worker-review",
  "base_branch": "approved-commit",
  "setup": "skip",
  "sparse_directories": ["swarm-orca/swarm", "docs"]
}
```

新建 top-level 的 placement：

```json
{"kind": "new-top-level", "name": "worker-review", "repo": "id:verified-repo", "base_branch": "approved-commit", "setup": "skip"}
```

两种新建模式均要求 `name`，top-level 要求显式 `repo`；可选
`base_branch/display_name/comment/setup/sparse_directories` 仅在此分支生成，省略 setup 时保留原生默认行为，
示例 skip 不是通用许可。`sparse_directories` 是 1–128 个相对目录，生成重复
`--sparse-dir` 并交给原生 worktree 创建；它只声明 checkout cone，out-of-cone 文件可能有意缺失，
祖先目录仍可能出现，且 sparse 范围不是写权限或授权边界。existing/current、terminal 复用和 remote
new-child 均拒绝 sparse。显式 `on` 传给原生 worker server 选择器，禁止 remote new-child。
生成器不接受隐式 current 或名称选择器；使用原生发现得到的 `id:`。

新启动必填 `model/profiles_sha256`；`timeout_ms` 正整数、`retry_of`（需 task）可选。
复用模式只提供 `terminal`，仅接受 existing，不能带 `model/profiles_sha256` 或启动覆盖参数；
它不重配既有会话，也不证明复用就绪识别问题已解决。`writable_roots` 是 1–32 个绝对路径，仅 fresh Trae + existing 且无 on；
宿主是否本机 POSIX、SSH/WSL 限制、目录规范性/权限、提供方模型能力继续由原生验证。
带 sparse 的 Worker 创建还要求原生 `orchestration.worker-sparse-checkout.v1` capability；旧 runtime
必须失败关闭，不能为了兼容而静默创建完整 checkout。生成器不是 runtime capability 检查器，计划成功不表示原生启动必定成功。

未知字段、非法组合、请求或配置 hash 改变均退出 2。规划只读请求和配置文件，不写状态或投递命令。
原生 CLI 另外在 RPC 前拒绝已有工作区上的创建参数；服务端既有拒绝校验保持不变。

## 离线验证

```text
ORCA_BACKGROUND_LAUNCH=1 PYTHONPATH=.:tests python3 -B -m unittest test_coordinator_worker_plan test_coordinator_first_dispatch test_coordinator_loop test_coordinator_launch test_coordinator_strict test_trae_coordinator
```

离线回归不等于部署或真实 Worker 验收，本次代码维护不更新既有 RSI Run。
