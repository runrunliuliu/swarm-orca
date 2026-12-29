# 在线发现与受控提单（#339）

在源码目录 `swarm/` 下手动运行。入口独立于 M2，不注册定时任务。每个目标仓库使用独立的私有状态目录，故障与效率共用该目录中的注册表和每日限额。

在 Orca 终端直接运行，默认从 `$ORCA_USER_DATA_PATH/auto-evolve-host.json` 读取 `stateDir`、仓库标识和默认分支。也可用 `--host-config` 指定宿主文件。宿主模式核对仓库和 GitHub 身份。

```bash
python3 -B auto_evolve_live.py run --report
python3 -B auto_evolve_live.py run --execute
python3 -B auto_evolve_live.py summary
```

默认按本机 Orca 注册的同仓库工作树与账本绑定的并集发现会话，包含主工作区、手动创建与已归档的工作树。复用 `session_retrospective` 的 Pi、Codex、Codex Ark、Trae、Antigravity 和 CodeBuddy 解析器。Devin 通过只读 `sessions.db` 关联工作目录，从 `ATIF-v1.*` 用户步骤提取议题意图，并按调用 ID 配对工具结果。CodeBuddy 读取 `~/.codebuddy/projects/<bucket>/<session-id>.jsonl`，按记录自身的 `cwd` 归属工作区（不靠编码目录名猜测），`function_call` 与 `function_call_result` 按 `callId` 精确配对。Devin 和 CodeBuddy 与其他 Agent 共用下述账本绑定判定。

`agentSessions` 按 Agent 统计。只有账本绑定唯一且议题意图匹配的会话进入任务分析（`sessionsLedgerBound`），仍需通过基线、审核与发布门禁。其余会话逐个分析（`sessionsObservedOnly`），不推断归属、不缓存分析行、不进入发布候选。`--report` 的 `inputs` 列出发现量、分组和缺失文件数。注册表不可用时报告错误，保留账本覆盖。

在宿主文件的 `live.sources.sessionRoots` 按 Agent 配置会话目录。键为 `pi`、`codex`、`codex-ark`、`trae`、`agy`、`devin`、`codebuddy`。每项可填一个绝对路径或非空的绝对路径列表，多账号可用列表。同一文件按真实路径去重。前四项指向会话目录，`agy` 指向含 `history.jsonl` 和 `brain/` 的目录，`devin` 指向含 `sessions.db` 的 CLI 数据目录，`codebuddy` 指向 `~/.codebuddy/projects` 形式的项目根目录（默认 `~/.codebuddy/projects`）。

宿主模式按 Agent 依次采用 `--config` 的 `sources.sessionRoots`、宿主的 `live.sources.sessionRoots`、环境变量或默认路径。已配置的目录缺失时不会改扫其他账号。仅在本机私有文件里维护实际路径。

可用 `live.sources.sessionScope` 设为 `ledger` 限定为已绑定会话。设置 `live.sources.discoverSessions` 为 `false` 或显式传入 Trace、会话、复盘文件时跳过自动发现。

## 增量索引（#583 M2）

执行批次在状态目录维护可重建的 SQLite 索引（`auto_evolve_incremental.py`，`live/incremental/index.sqlite`），按来源修订标记、文件标记（stat+大小+mtime）与目录标记决定是否重读。账本任务目录、显式 `--trace`/`--session`/`--facts` 文件、会话文件与轨迹文档的解析结果、逐检测器命中、效率分析与基线复现判定都按版本化键缓存：检测器 ID+算法版本、效率策略摘要、分析 schema 与代码指纹进入键，单个检测器升级只重算其适用记录。绑定（taskKey+issue+SHA）变化的会话按新上下文重算；仅观察会话不落库。Devin `sessions.db` 每轮在单个只读事务快照内重读，从不复用缓存结果。

`sources.backfillBudget`（默认 500，范围 1..100000）限制每轮新解析的来源数；超出部分记 `pending`，下一轮续算，报告 `incremental.pending` 与游标。回填未完成时新 Issue 发布延后（`backfill_incomplete`），既有回执对账不受影响。`--full-scan` 完全绕过索引与行缓存，等价旧全量路径。只读预演使用只读连接，不建库、不写游标；索引损坏时受限重建，未完成前暂停依赖发布。报告 `incremental` 段给出复用/重算/回退/待办计数、按调用类别的次数、字节与耗时。

## 问题池与只读对照（#584 M3）

有效执行批次在状态目录维护可撤销的问题池（`auto_evolve_problem_pool.py`，`live/problem-pool/pool.sqlite`）。每个检测器事件按（taskKey、attemptId、detectorId、锚点摘要）落一条 occurrence，携带机制、决策阶段、具体原因、位置、基线复现判定、尝试结局与事件时间；同一 occurrence 被多个来源上报时合并 `source_refs`，不重复计数。来源被完整重扫但未再观察到的 occurrence 记 `withdrawn(not_reobserved)`，来源从索引移除记 `withdrawn(source_removed)`，来源本轮未被观察只记 `suspended`——绝不据此推断删除。同一 occurrence 出现相互矛盾的结论记 `conflict`，对应问题暂停待人工复核。

池按（scope、repo、mechanism、stage、reason、location）聚合 problem_key，分别对 failure 与 efficiency 做准入判定：failure 要求窗口内至少两个独立 taskKey 的 attempt 级 `confirmed_failure` 且基线复现为真；efficiency 另过收益与质量门槛。事件时间缺失、证据缺口、未复现或结局未知的行只进未验证/仅观察计数，不进合格集。报告 `problemPool` 段给出漏斗（occurrences→problems→admitted）、每个问题的首个阻塞原因、issue 链接状态（关闭后无新事件 covered、有新事件 recurrence_candidate、关闭时间未知 recurrence_unverified）以及与当轮实际发布准入结果的逐组对照（agree/delta/split_manual_check/unmapped）。池是纯只读对照：不写发布路径、不产生草稿，dry-run 不建库。

下方 JSON 可放在宿主文件的 `live` 字段，也可通过 `--config` 单独指定，后者优先。宿主模式可省略 `github.repo` 和 `sources.allowedRepos`，默认只允许宿主仓库。未指定 `sources.baselines` 时，仅在本地源码的 origin 与宿主仓库一致时使用本地默认分支 SHA，不自动拉取。自动开发使用的 `authorizationFile` 不授予提单权限。

基线复现判定：观测基线 SHA 与当前基线相等即复现；观测 SHA 是当前基线祖先时，仅当该机制受控路径集合（`auto_evolve_live.MECHANISM_PATHS`）在两点间无变更才判复现，相关路径有变更判未复现；观测 SHA 缺失、非祖先、机制无受控路径或 git 不可用一律按未核实处理。判定使用的检出依次取 `sources.baselines[repo].repoPath`、任务 meta 的 `repoPath`、宿主自身检出。

单独传 `--state-dir` 时不会加载环境中的宿主文件，适合隔离回放。默认读取 `$STATE/ledger/tasks`，可用 `--ledger-state-dir` 指定其他获准账本。可重复传入 `--trace`（标准 Trace 或列表）、`--session`（含任务字段和已解析 `sessions` 列表的 JSON）和 `--facts`（复盘材料）。使用 `--at` 固定演练时间，单位为毫秒。未配置当前基线的命中仅供观察。

默认 `--dry-run` 不写文件。执行时按真实时间核验授权，目标仓库必须列入 `sources.allowedRepos` 且与 `authorization.repo` 一致。授权或效率策略无效、过期或顶层 `paused` 为真时只出报告。有效执行会在私有目录保存 `live/runs/`、`live/latest.json`、分析缓存、证据、审核记录与注册表。对账失败时停止新发布。未知回执只按标记查询，禁止盲重发。

配置页选择 Codex 或 Antigravity 时，执行器按当前代码位置生成受信任的审核命令。独立配置也可指定审核命令。每轮启动独立进程，从 stdin 读一个 JSON 对象。首轮收到要求和脱敏证据，次轮收到首轮结论、草稿和版本绑定。stdout 仅返回符合 `auto_evolve_issue_review.validate_verdict` 的 JSON，含 `verdict`、`findings` 和可选的 `evidenceRefs`。超时、无效输出或无法核实的证据进入人工队列。审核要求改稿时转人工处理，避免重复提交相同草稿。配置文件含可执行命令，只使用可信的私有配置。

同一状态目录只允许一个执行批次。审核时可暂停，发布前会核对配置摘要和基线。已发出的请求仍须按标记对账。

在报告的 `detectionCounts` 中查看检测状态、待核实的重复读取组和轮询序列。效率策略使用分钟时，执行器将可验证的节省时间从秒换算为分钟，按配置周期统计，缺少时间证据的事件不计入收益。

以下示例默认禁用。启用前需单独授权，并填写审核命令、基线、到期时间和项目实际成本。当前自动估算仅支持可测得的时间收益，其他主指标保留为未知。

```json
{
  "schemaVersion": 1,
  "runner": {"drafter": "auto-evolve-live", "reviewer": "reviewer-sub"},
  "reviewer": {"command": ["python3", "/path/to/reviewer.py"], "timeoutSeconds": 30},
  "github": {"repo": "owner/repo", "command": ["gh"], "timeoutSeconds": 30},
  "sources": {
    "allowedRepos": ["owner/repo"],
    "baselines": {"owner/repo": {"baselineSha": "<40-hex>"}},
    "backfillBudget": 500
  },
  "authorization": {"repo": "owner/repo", "enabled": false, "paused": false,
                    "expiresAt": 0, "dailyCap": 5},
  "efficiency": {
    "detectorPolicy": {"k": 3},
    "policy": {"version": "eff/1", "period": "daily",
               "primaryMetric": "time", "unit": "seconds", "floor": 0.5},
    "newCosts": {"development": {"value": 0.1, "unit": "seconds"},
                 "analysis": {"value": 0.1, "unit": "seconds"},
                 "review": {"value": 0.1, "unit": "seconds"},
                 "maintenance": {"value": 0.1, "unit": "seconds"}},
    "qualityRisk": {"verificationPlan": ["rerun detector on baseline"]}
  },
  "efficiencyMining": {
    "thresholdMs": 120000, "topN": 10,
    "judge": {"agent": "codex", "reasoningEffort": "low",
              "timeoutSeconds": 120, "totalBudgetSeconds": 180}
  },
  "limits": {"maxGroupsPerRun": 20}
}
```

`efficiencyMining` 是可选的任务级效率粗筛（#638），整段缺省或 `"enabled": false` 时不运行，行为与之前一致。启用后阶段一只从已归一化的 trace step 生成按 taskKey 聚合的内部简报：同归一化命令键重复出现的次数、实测/估算时长、检查点阶段归因与覆盖缺口；浪费时间只统计重复出现中**实测**时长的下界，估算值单列，不进入 `avoidableMs`。阶段二仅在有效执行轮启动一次有界 judge（受 `timeoutSeconds`/`totalBudgetSeconds`/`topN` 限制，输入只有脱敏简报，绝对路径一律拒绝），finding 的时长与证据取自确定性简报而不是模型输出，并重新进入既有的聚类、准入、两轮审稿与 ROI 闸门，不新增发布旁路。单任务 finding 仍会被 `independent_tasks_N<2` 拦下，`latest.json` 的 `efficiencyMining` 段记录扫描任务数、简报数、finding 数以及每条的门禁判定与首个阻断原因。
