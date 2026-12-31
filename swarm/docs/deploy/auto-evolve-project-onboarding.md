# Auto Evolve 新项目接入与多项目配置指引（Agent / 操作者手册）

状态：**操作指南**。本文面向 Agent 与操作者，给出将一个新项目接入 Auto Evolve（或在同一台主机上并行接入多个项目）的端到端步骤与验证清单。

- 单项目定时模板、有界授权细节与排障见 [auto-evolve-unattended.md](auto-evolve-unattended.md)。
- 调度状态机与证据门禁见 [lifecycle-records.md](../design/auto-evolve/lifecycle-records.md)，RPC 契约见 [rpc.md](../../skills/auto-evolve/references/rpc.md)。

> [!IMPORTANT]
> **边界与授权规则**
> - 本文所有路径、ID、仓库名均为占位符。**严禁**将私有配置、`stateDir`、`workDir`、`archiveDir` 或 `orca-runtime.json` 提交到任何公开仓库，也**严禁**将 `orca-runtime.json` 中的 `authToken` 打印到日志或报告中。
> - 只读检查与生成草案不改变运行状态；**签发调度器授权、修改 `auto-evolve-center.json`、安装定时任务（`launchd`/`cron`）与首次 `--execute`** 属于独立生效动作，Agent 在执行前须取得操作者明确确认。

---

## 0. 架构速览：项目粒度与多项目隔离

| 组件 | 隔离粒度 | 多项目接入方式 |
| --- | --- | --- |
| **Auto Evolve Center（UI）** | 跨项目聚合 | `auto-evolve-center.json` 的 `stateDirs` 为数组，追加新项目的 `$STATE_DIR` 即可同时展示 |
| **调度与执行（`auto_evolve_tick.py`）** | 一项目一实例 | 每个项目独占一套 `$PRIVATE_DIR`（`state/`、`work/`、`archive/`、`authorization.json`、`launch.json`） |
| **宿主配置（`auto-evolve-host.json`）** | 单项目顶层配置 | 为新项目放置独立的 `host.json`，在 `run-tick.sh` 中用 `--host-config` 指定 |
| **底层 Agent 配额池** | 本机共享 | 各项目独立计数 `maxActive`，但共享同一台主机的模型配额池与 `pool_held` 保护 |

---

## 1. 前置信息采集（只读）

Agent 开始配置前，先只读核验以下事实（缺项必须向操作者确认，不得猜测）：

1. **确认仓库已注册到 Orca**，并读取显式 ID：
   ```bash
   orca worktree list
   ```
   记录目标仓库的：
   - `repo`：显式 `id:<repoId>`（切勿省略 `id:` 前缀）
   - `projectId`（如 `github:<owner>/<repo>`）与 `projectHostSetupId`（如有）
2. **确认 Git 远端与 Issue/PR 权限边界**：
   ```bash
   git -C "<abs-repo-path>" remote -v
   ```
   - 若目标仓库指向外部上游仓且本机无写权限，**先向操作者确认**是否改用个人 fork，或用 `authorization.json` 的 `query` 精准限定候选 issue，避免误拉上游公开 issue 或推送权限失败。
3. **确认候选 Issue 满足准入格式**：
   - 默认 `requireAcceptance: true`：Issue 正文需包含明确的验收标准段落（如 `## 验收标准` / `Acceptance`），否则会被过滤为 `acceptance_missing`。
4. **确认 Orca 运行时元数据路径** `$RUNTIME_JSON`（`orca-runtime.json`，位于 Orca 用户数据目录；仅读取其中的 `runtimeId`，切勿读取或输出 `authToken`）。
5. **向操作者确认目标项目的工程约束**：
   - 允许使用的 Agent（`allowedAgents` / `startupAgent`）
   - 默认基线分支（`baseRef`，默认 `origin/main`）
   - 目标项目的最小定向测试命令与环境约束（例如是否禁止安装依赖、如何复用依赖目录）
   - 是否启用 Goals LLM Judge（及所用 `agent` / `model`）

---

## 2. 创建项目独占私有目录骨架

为新项目分配一个**位于所有 Git checkout 之外**的私有目录 `$PRIVATE_DIR`（建议权限 `0700`，例如 `$HOME/.local/share/auto-evolve-<project-slug>`）：

```bash
PRIVATE_DIR="<abs-private-dir-for-project>"
mkdir -p "$PRIVATE_DIR/state" "$PRIVATE_DIR/work" "$PRIVATE_DIR/archive" "$PRIVATE_DIR/logs" "$PRIVATE_DIR/bin"
chmod 700 "$PRIVATE_DIR" "$PRIVATE_DIR/state" "$PRIVATE_DIR/work" "$PRIVATE_DIR/archive"
```

约束：
- `state`（`$STATE_DIR`）不得位于任何 Git 仓库内（否则 tick 会以 `state_dir_in_checkout` 拒绝）。
- `workDir` 与 `archiveDir` 必须是两个**互异的绝对路径**（否则报 `distinct_absolute_directories_required`）。

---

## 3. 编写项目配置文件

### 3.1 `$PRIVATE_DIR/authorization.json`

完整字段说明见 [auto-evolve-unattended.md §1.1](auto-evolve-unattended.md#11-计划授权-authorizationjson--authorization-file)。最小模板：

```json
{
  "repo": "id:<repo-id>",
  "query": "is:issue is:open",
  "providerIdentity": {
    "provider": "github",
    "host": "github.com",
    "owner": "<owner>",
    "repo": "<repository>"
  },
  "excludeIssues": [],
  "expiresAt": 1900000000000,
  "maxLaunchable": 1,
  "writeScope": "worktree",
  "requireAcceptance": true,
  "priorityLabels": {
    "P0": ["P0", "urgent"],
    "P1": ["P1"],
    "P2": ["P2"]
  }
}
```

> 提示：如需仅处理特定标签的 issue，将 `query` 收窄为 `"is:issue is:open label:<tag>"`。

### 3.2 `$PRIVATE_DIR/launch.json`

完整字段说明见 [auto-evolve-unattended.md §1.2](auto-evolve-unattended.md#12-启动交接-launchjson--launch-file仅---execute-需要)。最小模板：

```json
{
  "allowedAgents": ["<agent-1>", "<agent-2>"],
  "startupAgent": "<agent-1>",
  "projectId": "github:<owner>/<repository>",
  "baseRef": "origin/main",
  "workDir": "<PRIVATE_DIR>/work",
  "archiveDir": "<PRIVATE_DIR>/archive",
  "startupPrompt": "请完成下方指定的 GitHub Issue。先核验当前 worktree（确认非主检出、基于指定 Base SHA）并阅读仓库 AGENTS.md（重点 `## Verification` 章节：最小定向测试命令、全量检查命令与纯文档豁免）与冻结简报 issue-brief.md。\n验证要求：仅在当前 worktree 内改动并运行覆盖变更的最小定向测试（命令优先取自 AGENTS.md `## Verification`；该章节缺失、不完整或与本项目约束冲突时，回退到 <替换为本项目的定向测试命令与环境约束>）。\n收尾要求：在当前 worktree 分支提交最终 commit（确保 git status --porcelain 干净）；将 report.md、测试日志与 verification.json 写入下方 Archive directory 并做只读 SHA256 回读校验（严禁全局 sync）。严禁创建 PR、合并、推送、部署、重启服务、关闭 Issue 或挑选下一题。",
  "projectPolicy": { "<按下方 3.4 声明的项目级验证/交付策略>": "省略则该字段使用向后兼容默认值" }
}
```

> 说明：`verification.json` 的 JSON schema 与字段契约会由 `auto_evolve_tick.py` 自动追加到启动提示末尾，无需手写重复。
>
> `startupPrompt` 约定直接引用仓库根 `AGENTS.md` 的 `## Verification` 章节作为验证命令真源（配合 §3.5 的脚手架契约），接入时只需把 `<替换为…>` 兜底文案写成本项目的环境约束，不必逐项目手工拼接测试命令。

### 3.3 `$PRIVATE_DIR/host.json`（可选：启用 Goals LLM Judge）

如果希望新项目启用基于目标文档（`$STATE_DIR/goals.json`）的 Agent 相关性打分与排序，创建独立 host 配置并在 tick 中用 `--host-config` 传入：

```json
{
  "schemaVersion": 1,
  "live": {
    "goals": {
      "judge": {
        "agent": "antigravity",
        "model": "<approved-fast-model>",
        "reasoningEffort": "low",
        "timeoutSeconds": 60,
        "maxIssues": 20,
        "totalBudgetSeconds": 180
      }
    }
  }
}
```

> `agent` 目前支持 `antigravity`（调用 `agy` CLI）或 `codex`（调用 `codex exec`）。

### 3.4 项目策略 `projectPolicy`（平台通用能力 vs 项目特有策略）

Auto Evolve 的平台通用能力**不内置任何项目的路径或测试命令作为唯一实现**：通用模块
`auto_evolve_evidence.py`、`auto_evolve_lifecycle.py`、`auto_evolve_completion.py`、
`auto_evolve_ops.py`、`auto_evolve_center.py`、`auto_evolve_cli.py`、`auto_evolve_record.py`、
`launch_mode.py` 都优先读取项目策略，缺省时回退安全默认值（保持旧行为）。项目特有规则按项目
`stateDir` 隔离：可写在项目 `launch.json` 的 `projectPolicy` 字段（`tick --execute` 会同步到
`<stateDir>/project-policy.json`），或直接放在 `<stateDir>/project-policy.json`；单项目场景下也可
在 `auto-evolve-host.json` 顶层 `projectPolicy` 作为回退，仅当宿主配置中的绝对路径 `stateDir` 解析到当前项目时生效。多项目 Center 严格按各自
`<stateDir>/project-policy.json` 解析，互不串味；CLI 与 Record 工具默认读取对应
`<stateDir>/project-policy.json`，也支持 `--policy-file` 显式覆盖。新项目只需声明配置，不需要
修改平台源码。

```json
{
  "schemaVersion": 1,
  "docsOnlyRoots": ["docs/", "docs-site/"],
  "emptySelection": {
    "exitCode": 2,
    "commandContains": ["run_blast.sh", "--range"]
  },
  "coordinatorSkillPath": "swarm/skills/swarm-orchestration/SKILL.md",
  "restartRules": [
    {
      "id": "example-runtime",
      "paths": ["src/"],
      "restartScope": "example-gui",
      "restartLevel": "required",
      "e2eLevel": "required",
      "afterMerge": true,
      "targets": ["example-gui"],
      "hint": "涉及运行时：需隔离 E2E，合并后重启并实机复核。",
      "checklist": ["运行隔离 E2E", "合并后重启目标运行时"]
    }
  ],
  "defaultDelivery": {
    "restartScope": "none",
    "restartLevel": "none",
    "e2eLevel": "not-required",
    "afterMerge": false,
    "targets": [],
    "hint": "",
    "checklist": []
  }
}
```

| 字段 | 语义 |
| --- | --- |
| `docsOnlyRoots` | 纯文档根目录前缀列表；每个目录前缀**必须以 `/` 结尾**，仓库根目录的 `*.md` 始终视为文档。纯文档改动允许 `not-applicable` 验证或空选择探针；混合改动中的单个文档路径也不会触发 `restartRules` |
| `emptySelection` | 允许空选择的定向测试命令规则：`exitCode` 与命令必须同时包含的 `commandContains` 片段；设为 `null` 可禁用空选择放行。缺省保持历史 `run_blast.sh --range` 退出码 2 的规则 |
| `coordinatorSkillPath` | swarm 模式首轮 prompt 要求先读取的 Coordinator 技能路径 |
| `restartRules` | 按 `changedPaths` 匹配的验证/重启提示规则；`paths` 支持目录前缀（末尾 `/`）、glob 或精确路径，按声明顺序每路径取首个命中规则，多路径命中会聚合且主 `restartScope` 按规则声明顺序（优先级）确定，不依赖路径输入顺序。字段：`restartScope`（交付提示标识）、`restartLevel`（`none`/`suggested`/`required`）、`e2eLevel`（`not-required`/`suggested`/`required`）、`afterMerge`、`targets`、`hint`、`checklist` |
| `defaultDelivery` | 未命中任何规则（含纯文档改动）时使用的交付提示 |

纯文档改动始终使用 `defaultDelivery`，不会命中代码路径规则。结算与展示层会把派生结果写入
change 证据摘要的 `restartScope` / `deliveryHint`：`ReadyForReview` 视图、晨报待审与已接受
条目以及交付摘要都会标出“离线验证已过，合并后需执行哪类重启/实机复核”；开发 Agent 的启动
prompt 在策略存在重启规则时会要求在交付报告附上对应清单，但**仍然禁止自动合并、部署或重启宿主**。
这些提示只是交付说明，不授予任何执行权限。

`swarm-orca` 自身的策略样例见
[auto-evolve-project-policy.swarm-orca.json](auto-evolve-project-policy.swarm-orca.json)
（覆盖 `swarm/` 控制平面发布、`orca/` 运行时隔离 E2E + 合并后 GUI 重启、
且 `orca/src/main/daemon/` 优先于 `orca/` 常规规则，命中合并后 Daemon 重启；纯文档走默认无重启）。
`auto_evolve_live.py` 的 `MECHANISM_PATHS` 同样只是 `swarm-orca` 自身诊断的默认映射，
其他项目可通过配置文件顶层 `mechanismPaths`（机制名 → 仓库相对路径前缀列表）注入自己的受控路径。

### 3.5 仓库侧 `AGENTS.md` / `orca.yaml` 脚手架（可选但推荐）

平台为业务仓库提供一份与宿主私有路径解耦的轻量 `AGENTS.md` 章节契约（`## Project & Layout`、
`## Setup & Environment`、`## Verification`、`## Guardrails`），以及可选的最小 `orca.yaml`
注释模板；两者均不含任何 `swarm-orca` 私有路径或凭据，可直接提交到业务仓库。

- **新建项目**：Orca「新建项目」流程（本地建仓与 Forge 远端建仓 clone 落盘）自带
  “Generate AGENTS.md scaffold” 开关，默认开启；已存在同名文件时绝不覆盖。
- **存量已注册仓库**：用 CLI 非破坏性补齐缺失文件，并用 `doctor` 只读检查章节完整度：

  ```bash
  orca repo doctor --repo id:<repo-id>          # missing / ok / incomplete + 缺失章节
  orca repo scaffold --repo id:<repo-id>        # 仅写入不存在的文件；--no-orca-yaml 跳过 orca.yaml
  ```

  SSH 连接的仓库暂不支持（返回 `unsupported`）；`doctor` 的 `incomplete` 只报告缺失章节，
  不改写原文件，补齐由仓库 owner 决定。

- **Agent 兼容性**：并非所有 Agent CLI 原生读取仓库根 `AGENTS.md`（例如部分 CLI 默认读
  `CLAUDE.md`/`GEMINI.md` 或需额外配置）。接入前对照
  [agent-baseline-matrix.md](agent-baseline-matrix.md) 的「项目级 `AGENTS.md`」列：对不读
  `AGENTS.md` 的 CLI，保持业务仓库单一真源（在 `AGENTS.md` 写契约章节，用 `CLAUDE.md` 的
  `@AGENTS.md` 等桥接方式引用），不要复制出第二份会漂移的规则文件。

---

## 4. 接入 Auto Evolve Center（多项目 UI）

打开 Orca 用户数据目录下的 `auto-evolve-center.json`，将新项目的 `$STATE_DIR` 追加到 `stateDirs` 数组（保留已有项目，不要覆盖）：

```json
{
  "schemaVersion": 1,
  "scriptPath": "<CODE_ROOT>/auto_evolve_center.py",
  "stateDirs": [
    "<existing-project-state-dir>",
    "<PRIVATE_DIR>/state"
  ]
}
```

---

## 5. 配置 `run-tick.sh` 包装脚本

参考 [auto-evolve-unattended.md §3.1](auto-evolve-unattended.md#31-run-ticksh-包装脚本脱敏模板)，注意两个常见踩坑点：

1. **显式补齐 `PATH`**：`launchd` / `cron` 的默认 `PATH` 通常不包含 `$HOME/.local/bin`；如果 `live.goals.judge` 使用 `agy`（常见安装路径为 `$HOME/.local/bin/agy`），缺少该目录会导致全部 judge 报错 `UNKNOWN: agent_unavailable` 并静默退回 `baseline_fallback`。
2. **传入 `--host-config`**：未传 `--host-config` 时，tick 不会读取 `live.goals.judge`，Goals 页面将无法匹配任何目标。

最小模板（`$PRIVATE_DIR/bin/run-tick.sh`，记得 `chmod +x`）：

```sh
#!/bin/sh
set -eu

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

CODE_ROOT="<abs-path-to-swarm-code-root>"
PRIVATE_DIR="<abs-private-dir-for-project>"
RUNTIME_JSON="<abs-path-to-orca-runtime.json>"
HOST_CONFIG="$PRIVATE_DIR/host.json"
LOG="$PRIVATE_DIR/logs/tick.log"

[ -f "$RUNTIME_JSON" ] || exit 0
RID="$(python3 -B -c 'import json,sys; print(json.load(open(sys.argv[1]))["runtimeId"])' "$RUNTIME_JSON")"
[ -n "$RID" ] || exit 1

exec python3 -B "$CODE_ROOT/auto_evolve_tick.py" \
  --state-dir "$PRIVATE_DIR/state" \
  --metadata "$RUNTIME_JSON" \
  --runtime-id "$RID" \
  --authorization-file "$PRIVATE_DIR/authorization.json" \
  --launch-file "$PRIVATE_DIR/launch.json" \
  --host-config "$HOST_CONFIG" \
  --execute >> "$LOG" 2>&1
```

> 定时安装（macOS `launchd` / Linux `cron` & `systemd`）见 [auto-evolve-unattended.md §3.2–3.3](auto-evolve-unattended.md#32-macos-launchd)。多项目并存时建议先错开运行频率、保持单并发试跑，观察共享配额池水位。

---

## 6. 签发授权与 `--dry-run` 验收清单（上线前必做）

1. **按 [auto-evolve-unattended.md §2](auto-evolve-unattended.md#2-有界授权签发) 签发有界调度器授权**（确认 `repo`、`provider_identity`、`runtime_id` 与新项目一致）。
2. **先运行一次 `--dry-run`（只读预演，不派单、不写账本）**：
   ```bash
   PATH="$HOME/.local/bin:$PATH" python3 -B "$CODE_ROOT/auto_evolve_tick.py" \
     --state-dir "$PRIVATE_DIR/state" \
     --metadata "$RUNTIME_JSON" \
     --runtime-id "$RID" \
     --authorization-file "$PRIVATE_DIR/authorization.json" \
     --launch-file "$PRIVATE_DIR/launch.json" \
     --host-config "$PRIVATE_DIR/host.json" \
     --dry-run
   ```
3. **逐项核对输出 JSON（全部通过后再接入 `--execute` 定时任务）**：
   - [ ] `plan.counts.authorized > 0`，且预期候选进入 `eligible`（未被意外的 `acceptance_missing` / `dependency_unverified` 全部拦下）
   - [ ] `plan.recommended` 命中预期的 issue 与允许的 Agent/池
   - [ ] 若配置了 `goals.json` 与 `live.goals.judge`：核对生成快照中的 `snapshot.goalJudge` 为 `failed: 0, errors: []`（无 `UNKNOWN: agent_unavailable`），且 `plan.goals.rankingSource` 非降级态
   - [ ] `stops` 中无异常阻塞，`occupancy` 正常
   - [ ] Auto Evolve Center UI 可正常展示新项目的 `stateDir`
