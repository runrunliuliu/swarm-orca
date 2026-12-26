# auto-evolve 无人值守定时运行：配置、模板与排障

状态：**操作指南**。本文只描述已实现的入口（`auto_evolve_tick.py`、
`auto_evolve_scheduler.SchedulerStore`、`auto_evolve_cli.py`）的配置方法；
签发授权、安装定时任务、rebind runtime 都是各自独立的操作者动作，本文不构成
其中任何一项的执行授权。调度语义、占用与证据门禁见
[生命周期记录](../design/auto-evolve/lifecycle-records.md) §8，RPC 字段契约见
[RPC reference](../../skills/auto-evolve/references/rpc.md)。

所有路径、ID、仓库名与期限都是占位符。本文不含任何本机路径、真实 runtime /
repo / issue ID、凭据或私有策略；私有配置文件一律落在**仓库外**的私有目录
（建议单个用户可读写、组和其他用户无权限的 `0700` 目录），严禁提交到任何
公共仓库。`orca-runtime.json` 内含 authToken，按私有文件处理，永不打印、
复制进报告或归档。

约定：`$CODE_ROOT` 是控制平面代码根（源码检出为 `swarm/`，发布产物为
`code/`）；`$PRIVATE_DIR` 是本任务批准的私有目录；`$STATE_DIR` 是
`$PRIVATE_DIR` 下独占的状态目录（绝对路径、0700、不得在任何 git checkout
内——`auto_evolve_tick.py` 以 `state_dir_in_checkout` /
`private_state_dir_required` 拒绝不满足的目录）。同一 profile 的所有
无人值守入口共用同一个 `$STATE_DIR`。

## 1. 私有配置文件模板

### 1.1 计划授权 `authorization.json`（`--authorization-file`）

每轮 tick 读取它圈定候选范围与准入上限；它**不是**调度器授权（见 §2），
两者是不同的文件、不同的存储。必填与常用字段：

```json
{
  "repo": "id:<owner-repo-id>",
  "query": "is:issue is:open label:<authorized-label>",
  "providerIdentity": {
    "provider": "github",
    "host": "github.com",
    "owner": "<owner>",
    "repo": "<repository>"
  },
  "excludeIssues": [<issue-number>, <issue-number>],
  "expiresAt": <epoch-ms>,
  "maxLaunchable": 1,
  "writeScope": "worktree",
  "requireAcceptance": true
}
```

| 字段 | 说明 |
| --- | --- |
| `repo` | Orca repo 的显式 `id:` 形式；缺 `id:` 前缀或缺失即 `explicit_repo_id_required` |
| `query` | `github.listWorkItems` 的查询串；缺失即 `authorization_query_required` |
| `providerIdentity` | `provider`/`host`/`owner`/`repo` 四键非空字符串；用于 task key 与身份核对 |
| `excludeIssues` | 整数 issue 号列表，命中即排除 |
| `expiresAt` | epoch 毫秒；首个 RPC 前按真实时钟检查，过期即 `authorization_expired`；可省略 |
| `maxLaunchable` | 本轮计划最多判定可启动的数量，默认 1；无人值守每轮最多启动 1 单 |
| `writeScope` | 必须为 `"worktree"`；其他值在执行准入处被拒 |
| `requireAcceptance` | 默认 `true`；issue 缺验收条件时不进入可启动候选 |

可选字段（语义见 `auto_evolve_plan._normalize_authorization` 与
`references/rpc.md`「只读计划预览」一节）：`labels`、`excludeLabels`、
`priorityLabels`、`priorityOrder`、`defaultPriority`、`excludeAssigned`、
`maxSnapshotAgeMs`（默认 5 分钟）、`concurrency: {maxActive, currentActive}`、
`dependencyStates`（issue 号 → 状态映射）、`explicitCandidate`（AE-15 五字段
显式候选）、`mentored`（issue #525 只读规划形态，见下）、
`autoLabelTaskTier`（issue #555 judge 提示回写开关，见下）。
`dependencyStates` 之外的正文依赖声明不会被当成查询授权。

`autoLabelTaskTier` 是显式 opt-in（缺省/`false` 关闭；出现非 bool 值在
`collect_snapshot` 首个 RPC 前 fail-closed 报
`authorization_auto_label_task_tier_invalid`——tick 轮次可能先跑对账，该检查
位于 collect 阶段）。置 `true`
后，每轮 tick 在 collect 产出 `goalJudgement.taskTier` 之后，对快照中无有效
`task-tier:*` 标签的 issue 经 `task_tier.py` 的唯一写路径补打
`task-tier:<light|standard|heavy>` 并读回校验：已有任何有效档标签（含冲突
组合）一律跳过，绝不覆盖人工分类；每轮写入上限 10 条；`--execute` 在每次
`github.updateIssue` 前重新核对活授权（缺失、repo/providerIdentity/runtimeId
不符、调度器 `deadlineAt` 或计划 `expiresAt` 已过即跳过/中止剩余写入），
`--dry-run` 只输出 `planned` 预览、`--reconcile-only` 与 `plan.py` 预览零写。
逐条结果记入报告 `taskTierLabelBackfill`，单条失败不阻断派发与对账。语义细节
见 [auto-evolve SKILL](../../skills/auto-evolve/SKILL.md)「任务分档」一节。
与之配套的 Agent 建单约定：Agent 通过 `github.createIssue` 建单时应直接在
`labels` 携带唯一有效的 `task-tier:<light|standard|heavy>`（判不出按
`standard`），或建单后执行 `task_tier.py after-create --execute`；见仓库根
`AGENTS.md`「Issue creation」。

`mentored` 是显式 opt-in：缺省（或 `"enabled": false`，非 bool 值报
`authorization_mentored_invalid`）时计划与派发行为与之前完全一致（一律 `single`，
规范化后不保留该键，inputDigest 零变化）。
配置形如 `{"tiers": ["standard", "heavy"], "excludeLabels": ["documentation"],
"workerCandidates": ["devin:swe-2-flash", "devin:deepseek-v4.1-flash"],
"mentorCandidates": ["codex:deep", "devin:gemini-4-neon"]}`——`tiers` 必填且只能取
`light`/`standard`/`heavy`，命中 `task_tier.resolve_dispatch` 分档且不在
`excludeLabels` 的 issue 在计划中标注 `launchMode: "mentored"`。角色选择器有两种
粒度（issue #561）：`workerCandidates`/`mentorCandidates` 每项含 `:` 时精确匹配
`candidateId` 或 `agent:modelId`（如 `devin:swe-2-flash`、`codex:deep`），不含 `:`
的裸 agent 名匹配该 agent 的任意候选；旧键 `workerAgents`/`mentorAgents` 是等价
别名，与同角色新键同配时报 `authorization_mentored_invalid`。缺省不限制角色候选。
collect 会把每个 issue 的分档决策（tier 与来源）和 `launch.json`
`facts.<issue>.launchMode`（`single`/`mentored`，其他值 fail-closed 为 `single`）
写进快照，`build_plan` 据此透出 `launchMode`、`taskTier` 与 worker/mentor 配对
（按 admitted 候选配额序回溯选择，不同 candidateId 且不同 poolId；同时配置
`explicitCandidate` 时 mentored fail-closed 为 `single` 并记
`explicit_candidate_forces_single`）；任一角色无可用 admitted 候选或无合法配对时
按 `mentor_unavailable_fallback_single` 降级为 `single` 并在 item/recommended 的
`launchModeReason` 记录原因（正常路径记录分流依据 `explicit_override`/
`excluded_label`/`task_tier`/`task_tier_not_mentored`/`task_tier_unresolved`）。

分档准入按角色拆分（issue #561）：Mentor 必须满足 issue 自身的 `taskTier`；
mentored Worker 在 `heavy` issue 上可降一档按 `standard` 评估（collect 为 Worker
单独再读一次 `agent.quota.recommend`，快照记为 `workerQuotaDecision`），因此
`allowedTaskTiers: ['light','standard']` 的快速模型仍可担任 heavy issue 的
Worker 而永不单独跑 heavy；一旦配对失败或降级 `single`，单 Agent 选择仍严格使用
issue 原 `taskTier`。prepare 的准入读同样按 Worker 档位发出，账本 `taskTier`
记录 issue 原档、`admissionTaskTier` 记录实际准入档。Mentor 终端创建时经
`terminal.create` 的 `autoEvolveCandidate` 五字段带上选中候选，host 用与
`worktree.create` 相同的 per-agent 参数构造器钉住 profile/model；回执与账本记录
`mentorCandidateId`/`mentorProfile`/`mentorModelId`。公共安全参考配置见
[`examples/auto-evolve-mentored-authorization.example.json`](../../examples/auto-evolve-mentored-authorization.example.json)；
主机私有配置（host 路径、密钥、私有 ID）不进仓库。

### 1.2 启动交接 `launch.json`（`--launch-file`，仅 `--execute` 需要）

```json
{
  "startupAgent": "<approved-agent-id>",
  "startupPrompt": "<交接正文：政策入口、任务范围、允许写入范围、测试与验收、预算与截止期、停止条件、回报责任人>",
  "projectId": "<verified-project-id>",
  "projectHostSetupId": "<verified-project-host-setup-id>",
  "baseRef": "origin/main",
  "workDir": "<abs-private-work-root>",
  "archiveDir": "<abs-private-archive-root>",
  "facts": {},
  "projectPolicy": { "<可选：见 auto-evolve-project-onboarding.md §3.4>": "省略则使用向后兼容默认值" }
}
```

| 字段 | 说明 |
| --- | --- |
| `startupAgent` | 单 Agent 形态的获准 Agent；或改用 `allowedAgents`（非空字符串数组，元素去重、禁空串与 `*`）做 Quota Routing 白名单。两者同配时 `startupAgent` 必须在 `allowedAgents` 内；皆缺失即 `agent_authorization_required` |
| `startupPrompt` | 每次启动拼接的交接前缀；tick 会在其后追加 issue URL、Base SHA、工作目录/归档目录、冻结简报路径、deadline 与 verification.json 契约，操作者只写任务本体与政策入口 |
| `projectId` | `linkedTaskSourceContext.projectId`；仓库有 `projectHostSetupId` 时一并给出（可选键） |
| `baseRef` | 已注册 Git 远端的分支，格式 `<remote>/<branch>`。两个基线字段都省略时跟踪 `origin/main` |
| `baseBranch` | 用 **固定 40 位小写 hex commit SHA** 锁定基线（`pinned_base_sha_required`）。与 `baseRef` 二选一，同时配置报 `base_config_conflict` |
| `workDir` / `archiveDir` | 两个已批准的**互异绝对路径**（`distinct_absolute_directories_required`）；tick 在其下追加 `issue-<n>-<attemptId 前 12 位>` 任务子目录 |
| `facts` | 可选，按 issue 号字符串索引的启动形态事实，供 `launch_mode` 判定；无人值守只允许 single，swarm/blocked 候选不会启动。配置 `mentored` 规划时其中 `launchMode: "single"|"mentored"` 是该 issue 的显式形态覆盖（其他值按 `single` 处理） |
| `projectPolicy` | 可选，项目级验证/交付策略（`docsOnlyRoots`、`emptySelection`、`coordinatorSkillPath`、`restartRules`、`defaultDelivery`），字段与 `swarm-orca` 样例见 [onboarding §3.4](auto-evolve-project-onboarding.md#34-项目策略-projectpolicy平台通用能力-vs-项目特有策略)；省略时保持向后兼容默认值，仅派生交付提示，不授权自动合并/部署/重启 |

跟踪分支时，每次准备创建 worktree 都在已校验的本地仓库中 fetch 指定远端分支，
随后将同一个完整 commit SHA 写入创建请求、启动提示和账本。账本 `baseline` 记录
`source: remote_ref`、`ref` 和 `resolvedAt`（epoch 毫秒）。将旧配置中的 `baseBranch`
替换为 `baseRef`，或移除 `baseBranch` 以跟踪默认分支。
远端不可用、fetch 失败或 SHA 解析失败时，本轮拒绝启动，不消耗启动名额，也不使用本地旧引用。

`verification.json` 契约由 tick 自动写进 prompt，无需在 `startupPrompt` 里重复：
归档目录下的 JSON 数组（或单条 / `{"verifications": [...]}`），每条含
`command`、`cwd`（绝对路径）、`startedAt`/`finishedAt`（epoch ms）、
`exitCode`、`passed`（必须等于 `exitCode==0`）、`headSha`（worktree
`git rev-parse HEAD`）、可选 `log: {path, sha256}` 与 `scope`
（`targeted`/`full`/`unknown`）；日志文件留在归档目录内，sha256 为日志字节
的小写十六进制摘要，tick 对账时只读回读校验。

## 2. 有界授权签发

调度器授权（`SchedulerStore.authorize`）是**一次性显式签发**：记录
`maxStarts`、`deadlineAt`（epoch 毫秒，距签发不超过 12 小时
`AUTHORIZATION_MAX_MS`）、`reservePercent` 等窗口策略，且同一时刻只允许一份
active 授权（`authorization_active`）。`max_starts` 上限为 5
（`MAX_STARTS`），`launch_mode` 接受 `"single"`（默认）或 `"mentored"`，`write_scope` 只接受
`"worktree"`。签发不续期、不重置：暂停、重启、恢复都不延长期限或名额。

当前没有对应的 CLI 子命令；从 `$CODE_ROOT` 用 Python 标准库调用：

```bash
python3 -B - <<'PY'
import json, sys
sys.path.insert(0, "<CODE_ROOT>")
import auto_evolve_scheduler as scheduler
store = scheduler.open_store("<STATE_DIR>")
auth = store.authorize(
    repo="id:<owner-repo-id>",
    provider_identity={"provider": "github", "host": "github.com",
                       "owner": "<owner>", "repo": "<repository>"},
    runtime_id="<runtimeId read live from orca-runtime.json>",
    deadline_at=<granted-at-ms + bounded-window-ms>,
    max_starts=3,
    version="<operator-chosen-version-tag>",
    scope={"requiredWindows": [300, 10080],
           "reservePercent": 30.0,
           "buffers": {"300": 15, "10080": 5}},
)
print(json.dumps({"authId": auth["authId"], "deadlineAt": auth["deadlineAt"],
                  "maxStarts": auth["maxStarts"]}, indent=2))
PY
```

`scope` 缺省即试点值（5h/7d 窗口、30% reserve、15/5 点缓冲）；`requiredWindows`
是窗口分钟数列表，`buffers` 按分钟数键给各窗口缓冲点数，
`localBudgetBuffer` 可选。`runtime_id` 必须取签发当时 `orca-runtime.json`
里的实时 `runtimeId`——它把这一夜的授权绑定到原 runtime。

`scope.poolConcurrency` 可选，按 Orca 的池 ID 授权同池并发，例如
`{"poolConcurrency":{"devin_free_models":2}}`。缺省、空映射和未列出的池均为全局单并发。
计划文件显式设置的 `concurrency.maxActive` 和宿主配置的 `maxConcurrency` 都是额外上限，
取最严值。一个在途尝试只占一个名额，执行槽与预留均释放后才归还。缩容保留在途尝试，
等待其自然退出。每轮仍至多启动一个 issue，已有占用时只会查询同池候选。

宿主必须能把在途活动关联到原始启动的 mutation ID、活终端和池。最新快照仍检查预算投影、
人工活动和冷却。旧宿主、重启后归属尚无法证实、外部活动或身份冲突时停止补单，
各尝试仍按既有对账规则独立恢复和结算。状态中的池、占用数、有效上限和上次阻塞原因
可在 Activity 的运行环境检查中查看。

签发后先**预演**再接定时任务：

```bash
python3 -B "$CODE_ROOT/auto_evolve_tick.py" \
  --state-dir "$STATE_DIR" \
  --metadata "$RUNTIME_JSON" --runtime-id "$RUNTIME_ID" \
  --authorization-file "$PRIVATE_DIR/authorization.json" \
  --launch-file "$PRIVATE_DIR/launch.json" \
  --dry-run
```

`--dry-run` 是默认模式也可显式写出；它收集快照、跑 plan 与对账预演，
**不写账本、不改 scheduler、不释放占用、不调用 `prepare()`/`launch()`**，
输出 `mode: "dry-run"` 的 JSON 报告（含 `snapshotPath`、`plan`、
`reconciliation`）。核对 `result.action`/`reason`、`stops`、`occupancy` 与
plan 中各候选的排除理由；确认候选、配额窗口与门禁都符合预期后再把同一条
命令的 `--dry-run` 换成 `--execute` 交给定时器。`--execute` 才需要
`--launch-file` 与有效的调度器授权；缺授权时报 `authorization_missing`。

## 3. 定时运行模板

### 3.1 `run-tick.sh` 包装脚本（脱敏模板）

包装脚本的唯一职责是**每次运行时**从 `orca-runtime.json` 实时读出
`runtimeId` 再调 tick；读不到、为空或 JSON 非法一律非零退出（fail-closed），
绝不缓存上一次的值——Orca 重启后 `runtimeId` 变化，旧值会让 tick 按
`runtime_identity_mismatch` 暂停，见 §4。`--metadata` 同样指向该文件，
tick/RPC 层还会核对响应 `_meta.runtimeId`。

```sh
#!/bin/sh
# run-tick.sh — auto-evolve unattended tick wrapper (template, sanitize before use)
set -eu

CODE_ROOT="<abs path to control-plane code root>"
PRIVATE_DIR="<abs private dir>"
RUNTIME_JSON="${ORCA_USER_DATA_PATH:-$HOME/.orca}/orca-runtime.json"
STATE_DIR="$PRIVATE_DIR/state"
AUTH_FILE="$PRIVATE_DIR/authorization.json"
LAUNCH_FILE="$PRIVATE_DIR/launch.json"
MODE="${1:---execute}"   # pass --reconcile-only for the light reconcile schedule

RUNTIME_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["runtimeId"])' \
  "$RUNTIME_JSON" 2>/dev/null)" || {
  echo "run-tick: cannot read runtimeId from $RUNTIME_JSON" >&2
  exit 1
}
[ -n "$RUNTIME_ID" ] || { echo "run-tick: empty runtimeId" >&2; exit 1; }

if [ "$MODE" = "--reconcile-only" ]; then
  exec python3 -B "$CODE_ROOT/auto_evolve_tick.py" \
    --state-dir "$STATE_DIR" \
    --metadata "$RUNTIME_JSON" --runtime-id "$RUNTIME_ID" \
    --reconcile-only
fi

exec python3 -B "$CODE_ROOT/auto_evolve_tick.py" \
  --state-dir "$STATE_DIR" \
  --metadata "$RUNTIME_JSON" --runtime-id "$RUNTIME_ID" \
  --authorization-file "$AUTH_FILE" \
  --launch-file "$LAUNCH_FILE" \
  --execute
```

`$RUNTIME_JSON` 的实际位置以部署为准：`orca-runtime.json` 位于 Orca 宿主
数据目录（`ORCA_USER_DATA_PATH` 指向的目录或其默认位置），不要写死猜测路径。
stdout 是单行 JSON 报告，stderr 是错误；定时器应把两者都落到私有日志文件。

### 3.2 macOS `launchd`

`~/Library/LaunchAgents/<label>.plist`（label 例如
`local.auto-evolve.tick`；plist 内所有路径换成 §3.1 填好的绝对路径）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.auto-evolve.tick</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string><abs path to run-tick.sh></string>
  </array>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string><abs private log dir>/tick.out.log</string>
  <key>StandardErrorPath</key><string><abs private log dir>/tick.err.log</string>
</dict>
</plist>
```

`StartInterval` 建议 300 秒（5 分钟）：一次 tick 包含只读采集 + 至多一个
启动，间隔过短只会重复读快照。launchd 对同一 label 不会并发运行两个实例，
天然防重叠；上一轮未结束时本轮被跳过而不是排队叠加。授权窗口是 12 小时
上限，`StartInterval` 只是轮询节奏，不延长任何授权。

```bash
# 安装 / 卸载 / 查看
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.auto-evolve.tick.plist"
launchctl bootout  "gui/$(id -u)/local.auto-evolve.tick"
launchctl print   "gui/$(id -u)/local.auto-evolve.tick"
# 日志
tail -f "<abs private log dir>/tick.out.log" "<abs private log dir>/tick.err.log"
```

修改 plist 后必须 `bootout` 再 `bootstrap` 才生效。`--reconcile-only` 的轻量
对账可以另挂一个 label（`ProgramArguments` 传 `--reconcile-only`），建议
`StartInterval` 900；它不需要 `authorization.json`/`launch.json`，只对账
结算、不补单。

### 3.3 Linux `cron` / `systemd`

cron 没有防重叠语义，用 `flock` 包一层；PATH 极简，脚本内全部用绝对路径：

```cron
# every 5 minutes, no overlap
*/5 * * * * /usr/bin/flock -n /tmp/auto-evolve-tick.lock /bin/sh <abs path to run-tick.sh> >> <abs private log dir>/tick.log 2>&1
# light reconcile-only, every 15 minutes
*/15 * * * * /usr/bin/flock -n /tmp/auto-evolve-reconcile.lock /bin/sh <abs path to run-tick.sh> --reconcile-only >> <abs private log dir>/reconcile.log 2>&1
```

systemd 用 service + timer 两个 unit；同一 service 未结束时 timer 触发会
被跳过（`Type=oneshot` 不并发）：

```ini
# auto-evolve-tick.service
[Service]
Type=oneshot
ExecStart=/bin/sh <abs path to run-tick.sh>
# auto-evolve-tick.timer
[Timer]
OnBootSec=5min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
```

`systemctl --user enable --now auto-evolve-tick.timer`；对账单元把
`ExecStart` 换成 `run-tick.sh --reconcile-only` 并另起 timer。

## 4. 暂停与排障清单

先读状态再动手：`python3 -B "$CODE_ROOT/auto_evolve_cli.py" status
--state-dir "$STATE_DIR"`（JSON，含 scheduler `authorization`、`stops`、
`occupancy` 与逐任务账本），`report` 出晨报，`facts` 取新鲜事实供 resume
复核。所有变更类命令（pause/resume/revoke-authorization/rebind-runtime/takeover/cancel/decide）
都是显式操作者动作。

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| tick 报 `runtime_identity_mismatch` / status 出现 reason `runtime differs from authorization` 的 global stop | Orca 重启后 `orca-runtime.json` 的 `runtimeId` 变了；授权仍绑定旧 runtime | 确认新 `runtimeId` 属于同一仓库/同一 providerIdentity 后执行 `auto_evolve_cli.py rebind-runtime --state-dir "$STATE_DIR" --runtime-id "<new>" --actor "<you>" --reason "<why>" --expected-repo "id:<repo-id>" --expected-provider-identity '{"provider":"github","host":"github.com","owner":"<owner>","repo":"<repository>"}'`。它只改 `runtime_id`，不延 `deadlineAt`、不重置 `startsUsed`，并在同一事务清掉该 runtime-mismatch stop；存在其他 global stop 时拒绝（`blocking_global_stop`） |
| rebind 后旧 runtime 的在途任务仍占槽，对账报 `runtime_identity_mismatch` 且 `recovery.verdict=blocked` | 授权已重绑到新 runtime，但 attempt 的原始请求仍绑定旧 runtime | execute/`--reconcile-only` 轮会先按原启动记录核对仓库、provider、issue、工作区、终端与 agent 绑定：核验通过则记录 `runtimeRecovery` 接管并继续正常结算（已结束且验证通过进待审、验证失败按规则 Failed、仍在跑继续占槽不重复启动）；`blocked`（未 rebind、身份/工作区不符、无 scheduler 绑定、证据不足）保持占槽防重，健康页 `reconcileErrors` 给出 attempt 与原因，人工走 `takeover` 接管，不要手工改 `request.runtimeId` |
| `authorization_expired` / `authorization_missing` | `deadlineAt` 已过或从未签发 | 先 `status` 确认；确需继续则走 §2 重新 `authorize`（旧授权过期或经 `revoke-authorization` 撤销后才允许新授权，`authorization_active` 拒绝重叠） |
| `start_limit_reached` / `startsUsed == maxStarts` | 本夜名额用完 | 名额不随暂停、重启恢复；要更多须新授权，不能改库 |
| 新授权仍被历史 stop 阻断 | `authorize()` 只清 `global` 级的 `authorization_expired`；其他 stop 跨授权存活（pool 级如 `pool_snapshot_stale`、`pool_held`、`admission_unverified`、`pool_cooldown`；global 级如 `consecutive_failures`、`human_backlog`、`duplicate_start`；`config_mismatch` 可为 global 或 path） | `status` 里看 `stops` 的 `scope`/`target`/`code`；瞬态 pool stop（`pool_snapshot_*`、`pool_held`、`admission_unverified`、`pool_cooldown` 等）在下一轮快照复核通过后由 tick 自清；其余 stop 用 `auto_evolve_cli.py resume --scope <scope> --target "<target>" --actor ... --reason ... --recovery-basis ... --facts <facts.json>`（global stop 的 target 留空），facts 必须来自刚跑的 `facts` 命令 |
| `held` / `active_claim_held` | 在途 attempt 未结算（Running/Unconfirmed/Reconciling） | 等对账：execute 轮或 `--reconcile-only` 轮会按原身份核对工作区/终端/投递并结算；不要手工删账本或换 `clientMutationId` |
| `--reconcile-only` 报 `settle_context_missing` | 历史独立尝试缺 `archiveDir`/基线 | 保持 `Running` 等人工；补齐归档与基线事实后重跑对账 |
| `state_dir_in_checkout` / `private_state_dir_required` | `$STATE_DIR` 在 git checkout 内、不是绝对路径或权限过宽 | 换到 checkout 外的 0700 目录；不要为了过检把状态目录挪进仓库 |
| dry-run 正常、execute 报 `launch_file_required` / `agent_authorization_required` / `startup_prompt_required` | `launch.json` 缺失或字段不全 | 对照 §1.2 补齐；Agent 授权缺失是刻意 fail-closed，不回退默认 Agent |
| `base_remote_unavailable` / `base_fetch_failed` / `base_resolution_failed` | 跟踪分支的远端配置、拉取或 commit 解析失败 | 核验目标仓库的远端、分支与无人值守 Git 凭据；修复后由下一轮重新 fetch |

边界提醒：本文模板不构成授权本身。每次签发 `authorize`、安装或修改
launchd/cron/systemd 单元、执行 `rebind-runtime`/`resume`/`revoke` 都需要
操作者当次明确授权；定时器只负责按既定节奏调用已配置好的入口。
