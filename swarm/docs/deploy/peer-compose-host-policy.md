# 主机 Peer 策略（`peer-compose-host-v1`）：什么时候要写、谁来签、看到哪个 gap 改哪

状态：**操作路径（runbook）**。契约本身已冻结在
[`m0-contracts.md` §3](../design/peer-task-launch/m0-contracts.md#3-主机策略peer-compose-host-v1)，
生成器 `deploy/peer_compose_policy_init.py` 已实现。本文不定义 schema（唯一权威是
`orca/src/shared/peer-compose.ts`），只回答四个问题：**什么时候要动这个文件、每个值由谁给、按什么顺序做、
看到哪个 gap 改哪里**，并给一份可直接抄改的值示例。

本文不授权任何动作。部署、切指针、设置环境变量、重启运行时、铸造 grant、启动真实 trial 各自是
独立的授权动作。文中的命令都是"在某台执行主机上执行"的步骤，执行本身需要该主机的授权。

## 0. 本文不重复什么

| 想知道 | 读哪 |
| --- | --- |
| 这个工具是什么、还有哪些部署工具 | [`deploy/README.md`](../../deploy/README.md) 的文件表 |
| 字段、类型、上限、单值/多值写法的唯一权威 | `orca/src/shared/peer-compose.ts`（`PeerComposeHostPolicySchema`、`PeerComposeRepoPolicySchema`、`PeerComposeScaffoldSchema`、`PeerComposePresetSchema`、`PEER_COMPOSE_GAP_CODES`）；值示例见 [`m0-contracts.md` §3](../design/peer-task-launch/m0-contracts.md#3-主机策略peer-compose-host-v1) |
| 控制平面产物、指针、`install.sh` | [控制平面发布](control-plane-publish.md) |

策略默认位于**执行账号**的 `~/.config/swarm/peer-compose-host-v1.json`，独立于版本化产物和
`current`。本地桌面读取桌面进程所在账号的主目录，配对的远端 runtime 读取服务进程所在账号的主目录。
使用同一执行账号运行安装器即可对齐路径。该路径也适用于从 Finder 启动的桌面以及设置了
`XDG_CONFIG_HOME` 的远端服务。既有部署可以继续通过 `PEER_COMPOSE_HOST_POLICY` 显式指定文件。
指定的文件不可读时，诊断会显示该路径及原因。

## 1. 什么时候需要动这个文件

这是一台执行主机的**一次性部署配置**，不是 per-task、不是 per-user、不是每台桌面一份。判定口诀：
**"被批准的东西"变了吗？** 变了才改文件；只是"这次任务怎么用已批准的东西"，不改文件。

| 时机 | 改哪里 | 谁 |
| --- | --- | --- |
| 首次在这台主机启用 Peer | 通过安装器初始化策略（§6） | 部署者 |
| 新增、移除或移动一个允许跑的仓库 | `repos[]`（`repoId` + scaffold 候选；路径可省略，§3） | 部署者 |
| 换归档落点 | `archiveRoot` | 部署者 |
| 改批准范围：runtime pin（CLI/agent/model）、人数/时长/提交上限、scheduler 策略版本、可选的 scaffold 候选 | `presets[]` / `schedulerPolicies[]` / `repos[].scaffolds[]` | 作出该项批准的人（部署者代签则需其明确同意） |
| 再批一个任务授权 | `approvedGrants[]` 增加一条引脚 | 有权铸 grant 的人；部署者只做"引脚"，不铸 |
| 主机侧修复：注册仓库、修盘位/权限、换 checkout | 通常**不改文件**（见 `repo_registry_unavailable`、`archive_unconfigured`） | 该主机的维护者 |
| **普通跑任务**：改写 prompt、换 `baseRef`、选另一个已登记的 scaffold、选另一个已 pin 的 preset、改人数/预算/截止时间 | **不需要改动** | — |

两类常见误读：

- "换 preset" 不是改文件，是 draft 里换一个 `presetId`；只有**新增/调整批准范围**才动 `presets[]`。
- "换 scaffold" 不是改文件，是 draft 里换一个 `scaffoldId`；只有**登记新候选或撤销旧候选**才动
  `repos[].scaffolds`。

## 2. 最小可用配置

一份能让第一次 review 通过的文件，形状如下（**占位符必须换成该主机自己的值**；下面是普通 JSON，
主机用 `JSON.parse` 读它，**不能写注释**，也不能写 `"<40 hex>" | null` 这类类型语法）：

```json
{
  "schemaVersion": 1,
  "policyId": "<deployment-id>",
  "archiveRoot": "/abs/persistent-archive-root",
  "schedulerPolicies": [
    { "path": "/abs/scheduler-policy.json", "sha256": "<64 hex>" }
  ],
  "repos": [
    {
      "repoId": "repo-a",
      "scaffolds": [
        {
          "scaffoldId": "s-clean-1",
          "label": "clean · baseline",
          "sha": "<40 hex>",
          "sourceBaseSha": "<40 hex>",
          "default": true
        }
      ]
    }
  ],
  "presets": [
    {
      "presetId": "preset-default",
      "label": "<human readable>",
      "runtime": { "cli": "<cli>", "agent": "<agent-id>", "model": "<model-id>" },
      "peers": { "max": 4, "suggested": 2 },
      "boardSuggested": true,
      "durationMinutes": { "suggested": 60, "max": 240 },
      "limits": {
        "controllerLimit": 2,
        "launchSkewMs": 30000,
        "startupTimeoutMs": 120000,
        "stopGraceMs": 30000,
        "evaluatorDrainMs": 60000
      },
      "budget": { "maxSubmissions": 12, "maxCostUnits": null },
      "evaluator": null,
      "selection": { "direction": "maximize", "tieBreak": ["earliestAccepted", "candidateSha256"] }
    }
  ],
  "approvedGrants": [
    { "grantId": "<uuid>", "record": { "path": "/abs/grants/<uuid>.json", "sha256": "<64 hex>" } }
  ]
}
```

`repos[]` 里只需要一个候选时也可以写成旧的单值形状（二者**只能出现一个**，同时出现是 `policy_invalid`）：

```json
{ "repoId": "repo-a", "scaffoldSha": "<40 hex>" }
{ "repoId": "repo-b", "scaffoldSha": null }
```

七个顶层键**都必须在**（缺键是 `policy_invalid`），但两个数组**允许为空**：

| 键 | 必填 | 允许为空 | 空了的后果 |
| --- | --- | --- | --- |
| `schemaVersion` | 是 | — | 只接受 `1`，未知版本整体拒绝 |
| `policyId` | 是 | — | 只是这份部署的稳定 id，进 resolution/snapshot 供人识别 |
| `archiveRoot` | 是 | — | 见 §7 的 `archive_unconfigured` |
| `schedulerPolicies` | 是，至少 1 条 | 否 | 空数组是 `policy_invalid`；见 §7 的 `scheduler_handoff_unsupported` |
| `repos` | 是，至少 1 条 | 否 | 空数组是 `policy_invalid`；`repos[]` 本身就是白名单 |
| `presets` | 是 | **是（schema）** | **功能上不可省**：空数组时创建页没有可选项，任何 draft 的 `presetId` 都解析不到，review 永远 `preset_unknown` |
| `approvedGrants` | 是 | **是（schema）** | **功能上不可省**：空数组时 review 永远 `grant_missing`，没有任何任务能被批准 |

也就是说，"能通过校验"与"能用"是两件事：`"presets": []` 和 `"approvedGrants": []` 是合法文档，
但它们的每一次 review 都会因为同一组 gap 被拒。授权是按任务给的，所以 `approvedGrants[]`
**会随任务增长**（§3.1 与 §7 的 grant 部分）。

## 3. 谁给值：人签字 / 主机推导 / 工具计算

三种来源不能混。把"主机已知的东西"写成"部署者必须手填的审批项"，只会产生一份与主机漂移的副本。

### 3.1 由人签字（这是批准，不能由工具或 UI 代填）

| 值 | 含义 |
| --- | --- |
| `repos[].repoId` | "允许在这台主机上用这个 repo 跑 Peer"。出现即白名单；grant 的 repo scope 是第二道闸，不是替代。 |
| `repos[].scaffoldSha` 或 `repos[].scaffolds[].sha` | **批准过的起步提交**。它是一个事先清洗好的 commit，不是"这个分支现在指向哪"。 |
| `presets[].runtime`（`cli` / `agent` / `model`，可选 `effort` / `backendVariant`） | Worker 启动 pin。被逐字复制进冻结计划，没有默认模型。 |
| `presets[].peers.max`、`durationMinutes.max`、`limits.*`、`budget.*` | 这张主机批准的上限。draft 只能在上限内取值（`preset_over_budget` / `preset_over_duration` / `peers_out_of_range`）。 |
| `presets[].selection`、`boardSuggested`、`evaluator` | 任务语义与评估器配置的批准项；`tieBreak` 在契约里固定。 |
| `schedulerPolicies[]` 的**选择**（pin 哪一个文件） | 这台主机跑哪个受监督 scheduler。 |
| `approvedGrants[].grantId` | 哪一次任务授权在这台主机上有效。grant 由有权者铸造，本文件只**引脚**它。 |

### 3.2 由主机推导（不要写进文件，除非该主机确实需要覆盖）

| 值 | 从哪来 |
| --- | --- |
| `repos[].repoPath` | 这台主机的仓库注册表（该 repo 已注册的 checkout 路径）。**可省略**。 |
| `repos[].workspaceRoot` | 同一套 worktree 落点规则算出来的分配根（`computeWorkspaceRoot(repoPath, workspaceDir)`）。**可省略**。 |

省略时 review 会推导并**在 resolution 里写明来源**：`repo.repoPathSource` 与
`directories.workspaceRootSource` 取 `policy` 或 `host_registry`。两者语义不同，即使字符串相同也分开记录。

- 推导不出（该 repo 未在这台主机注册、注册表读不到、答案不是绝对路径、或答的是另一个 `repoId`）→
  `repo_registry_unavailable`，**不猜路径**。修法在主机侧（注册 repo）或显式写出这两个值。
- 文件**写了**就用文件值（既有部署不被重新解释），与推导值不一致时作为提示出现在 resolution 的
  notes 里，不静默采纳任何一侧，也不因此拒绝启动。所以这里写死一个值等于放弃"跟着主机走"。
- `--pin-paths` 是给确有覆盖需求的主机的（WSL 镜像根、`worktreeBasePath`、符号链接布局），
  不是默认步骤。

### 3.3 由工具计算（人不该手算，手抄必错）

| 值 | 怎么算 |
| --- | --- |
| `schedulerPolicies[].sha256` | 引脚文件的字节 sha256。文件内容变了就必须重新批准并重算，否则 `policy_invalid`。 |
| `approvedGrants[].record.sha256` | grant 记录文件的字节 sha256。记录被改过 → 引脚不符 → `grant_record_invalid`。 |
| `presets[].evaluator.configSha256` | 评估器配置文件的字节 sha256（`--evaluator-config`）。 |
| `repos[].repoPath` / `workspaceRoot`（仅在 `--pin-paths` 时） | `git -C <dir> rev-parse --show-toplevel` / worktree 落点规则。 |
| trial 工作目录（`<workspaceRoot>/.orca/peer/<draftId>/<trialKey>`） | review/confirm 每次自己算，不写进文件。 |

**"三处内容哈希 + 两个主机路径"就是这个工具存在的理由**：它们的唯一正确答案来自读取文件与询问主机，
而这正是人最不该手抄的部分。

### 3.4 `scaffoldSha` / `scaffolds` 的语义边界

- `"scaffoldSha": null` = **这台主机没有批准的 scaffold 策略** → review 报 `scaffold_missing`。
  它**绝不等于** `baseSha`，也绝不等于"用 draft 的 baseRef 当起步提交"。
- `"scaffolds": []` 不是合法值（schema 要求至少一个候选）。
- 两种写法同时出现 = `policy_invalid`：它们表示同一个批准，主机不会替你挑一个。
- `scaffolds[]` 里 `scaffoldId` 必须唯一，且**恰好一个** `default: true`（draft 省略 `scaffoldId` 时用它）。
- `sourceBaseSha` 只记录"这份候选从哪个基线洗出来"，是给审阅者看的溯源，**不参与计划**。

## 4. scaffold 候选从哪来：预先清洗并登记，不是现场扫描

候选（`scaffolds[]`）是 Peer 试验的起点，也是本项目里最容易被随手写错的一处。

- **候选必须被"造好"再登记**：项目准备阶段由人或工具清洗出一个不含评分器、隐藏数据的 commit，
  然后把它登记进 `repos[].scaffolds[]`。
- **不由 app 现场扫 git 生成候选**：一个工作 checkout 的 `git log` 里同样有携带评分器与隐藏数据的
  提交，把它们列成下拉项等于把"未清洗的历史"包装成"已批准的起点"。
- **不从分支/tag 派生**：`main`、`release/x` 这类引用会移动；候选一旦登记就应是一个固定 commit。
  review 冻结的是 commit SHA，不是引用。
- **可达性在 review 时按该 repo 校验**：登记了一个不在这份 checkout 里的 commit（shallow clone、
  已删分支、已 gc）→ `scaffold_unreachable`，不会拖到 provision 阶段才失败。
- **一次 trial 只有一个 scaffold**：`plan.baseline.scaffoldSha` 仍是单个 SHA，`peer-trial-v1` 形状不变；
  同一 trial 内所有 peer 从同一个清洗后的 commit 起步。成员级的 scaffold 选择会被守卫拒绝
  （`scaffold_inconsistent`），不是被忽略。
- 换候选会改变 draft 的 revision，因此 trial 目录与计划哈希随之变化、旧目录不复用——这是**正确行为**。

## 5. 操作主线：以生成器为准

工具：`deploy/peer_compose_policy_init.py`（产物 `code/` 内；源码检出里是 `swarm/deploy/`。简介见
[`deploy/README.md`](../../deploy/README.md)）。
三种模式，**顺序就是它希望你走的顺序**：

| 模式 | 命令 | 作用 | 退出码 |
| --- | --- | --- | --- |
| dry run（默认） | 直接给参数 | 文档打到 **stdout**，notes 打到 **stderr**，不写任何文件 | `0` / `2` / `10` / `11` / `12` |
| 只读校验 | `--check <policy>` | 校验一份**已存在**的文件：结构、三处哈希、本地路径，并打印主机也会算的 notes | `0` 可用 / `2` 用法 / `10` 字段缺失或非法 / `11` 仍含占位符 / `12` 路径不成立 |
| 落盘 | 同 dry run 加 `--output <file> --write` | 原子写入（临时文件 + rename + fsync） | 同上；目标已存在且内容不同时需 `--force` |

`10/11/12` 的优先级是 `11 > 12 > 10`：先填值、再看路径、最后看结构。

### 5.1 命令骨架

占位符用 `<...>` 与 `/abs/...` 标注，**必须换成该主机的真实值**；工具会把字面量占位符当成问题
（`<40 hex>`、`PLACEHOLDER`、`TODO`、字符串里的 `...` 都会以退出码 `11` 拒绝）。

```bash
# 位置：代码根目录（产物 code/，源码检出 swarm-orca/swarm）；生成器只读输入、只写 --output，不需要部署权限
cd <code-root>

# 1) dry run：先看它准备写什么。stdout 是文档，stderr 是 notes/问题
python3 -B deploy/peer_compose_policy_init.py \
  --policy-id <deployment-id> \
  --archive-root /abs/persistent-archive-root \
  --scheduler-policy /abs/scheduler-policy.json \
  --repo repo-a=/abs/path/to/repo-a-checkout \
  --scaffolds repo-a=/abs/prepared-scaffolds-repo-a.json \
  --preset /abs/preset-default.json \
  --grant <uuid>=/abs/grants/<uuid>.json \
  > /abs/candidate-policy.json

# 2) 只读校验这份候选文件（也可以用它校验别人的文件；--check 不接受会重建文档的生成参数，
#    但 --workspace-dir / --evaluator-config 仍可用）
python3 -B deploy/peer_compose_policy_init.py --check /abs/candidate-policy.json

# 3) 与在用的文件比对（生成模式是"从参数重建整份文档"，不是增量编辑）
diff -u /abs/peer-compose-host-policy.json /abs/candidate-policy.json

# 4) 落盘。已有的文件内容不同 → 需要 --force 才会替换
python3 -B deploy/peer_compose_policy_init.py \
  --policy-id <deployment-id> \
  --archive-root /abs/persistent-archive-root \
  --scheduler-policy /abs/scheduler-policy.json \
  --repo repo-a=/abs/path/to/repo-a-checkout \
  --scaffolds repo-a=/abs/prepared-scaffolds-repo-a.json \
  --preset /abs/preset-default.json \
  --grant <uuid>=/abs/grants/<uuid>.json \
  --output /abs/peer-compose-host-policy.json --write --force
```

同一个 `--repo` 重复传参即批准多个仓库；`--scheduler-policy`、`--preset`、`--grant` 同理。
**建议把这段命令固化成该主机自己的一份脚本**：生成模式每次都重建整份文档，手打参数迟早会漏掉一条
`--grant`，而漏掉的后果是 review 报 `grant_missing` 而不是"文件坏了"。

### 5.2 三个值得单独说明的开关

| 开关 | 什么时候用 | 什么时候不要用 |
| --- | --- | --- |
| `--scaffolds REPOID=FILE` | 一个 repo 有多个已清洗候选，draft 要能挑。文件是候选 JSON 数组，或带 `scaffolds` 数组的对象；工具**只复制**，并检查格式与 commit 存在性 | 需要"帮我造一个候选"——工具不造，也不从分支/`git log` 派生 |
| `--pin-paths` | 该主机的 `workspaceRoot` 不能由落点规则得到（WSL 镜像根、`worktreeBasePath`、特殊布局），必须显式钉进文件 | 默认情况。省略 `repoPath`/`workspaceRoot` 才是推荐形状（§3.2）；`--pin-paths` 需要同时给 `--workspace-dir` 或逐 repo 的 `--workspace-root` |
| `--scaffold REPOID=SHA\|null` | 旧写法（单候选）仍被主机接受；`null` 明确表示"没有批准的候选" | 把它当成"先占位、以后再填"——`null` 会让 review 永远 `scaffold_missing` |

`--evaluator-config PRESETID=FILE` 用于重算某个 preset 的 `evaluator.configSha256`（preset 里
`evaluator` 为 `null` 时它没有可哈希的配置，工具会明确报错而不是跳过）。

两个 scaffold 开关都不给时，该 repo 会被写成 `"scaffoldSha": null`，并附一条 note 提醒 review 会报
`scaffold_missing`：这是"还没有批过的候选"，不是"以后再说"。

### 5.3 它明确不做的事

- **不铸造 grant**：`--grant` 只读已存在的记录并算哈希。`approvedGrants[]` 里的每一条背后都必须有
  一次真实的授权动作。
- **不生成/清洗 scaffold**：只检查格式与可达性，候选的内容是别人的责任。
- 手动生成时，把 `--output` 指向默认路径即可供运行时读取。自定义文件路径用
  `PEER_COMPOSE_HOST_POLICY` 传给运行时。
- **不部署、不重启、不切指针**：与 [`control-plane-publish.md`](control-plane-publish.md) 是两条线。
- **不是最终裁决**：它做结构、内容哈希、本地路径；其余由主机的 `orchestration.peerComposeOptions`
  判定（§6）。

## 6. 首次启用：从"没有 policy"到"第一次 review 通过"

按顺序做，每一步只回答一个问题。任何一步给出的 gap 都在 §7 里有对应修法。

1. **确认主机能力**：执行主机必须提供 `orchestration.peer-compose.v1` 这组方法（否则调用直接
   `method_not_found`，不是 gap），并在 `orchestration.peerComposeOptions` 的能力矩阵里报告
   `controllerLaunch`（依赖 `orchestration.controller-launch.v1`）与 `schedulerHandoff`。
   缺 controller-launch 报 `capability_missing`；scheduler 交接不支持报
   `scheduler_handoff_unsupported`。这些都是运行时版本 / 主机选择问题，**不是文件问题**（§7.2）。
2. **定下这台主机批准什么**：哪些 repo 允许跑（`repoId`）、每个 repo 用哪个清洗后的 commit 起步、
   scheduler 策略是哪份文件、预设的 runtime pin 与各项上限、哪些任务授权已经铸好。这一步是本页
   唯一"不可自动化"的部分，也是 §3.1 那张表。

> **本机单人主机**：桌面端 Settings → Peer Swarm 的“配置本机 Peer Swarm”按同一 schema 生成
> `policyId: orca-local-peer` 的默认路径文件：`archiveRoot`、一份声明
> `controlPlane: {"transport": "orca-cli"}` 且 `inputSchema: 2` 的 scheduler pin、一个 `local`
> 预设，以及可选的 `repos[]`（`repoId` + 可达的 `scaffoldSha`，路径留给主机推导）。它是第 2 步
> 人工选择在桌面端的等价入口，不是自动批准：`repos` 可以为空（随后在新任务里选 repo），
> `approvedGrants` 仍为空，任务授权仍按第 4/7 步由授权方登记。设置了
> `PEER_COMPOSE_HOST_POLICY` 或选中远程执行主机时，这个表单不出现，仍按部署流程处理。

3. **确认主机侧的既有事实**：`archiveRoot` 存在、可写、位于持久存储上，且**不在**任何
   `workspaceRoot` 之内或之上；允许的 repo 已在这台主机注册（或用 `--pin-paths` 显式写出路径）；
   `git cat-file` 能看到候选 commit。
4. **只读检查**：用执行账号运行下列命令。替换示例值，并按实际部署附上安装器的布局、产物和技能目录参数。

   ```bash
   ./swarm/deploy/install.sh --source-root /path/to/workspace --enable-peer \
     --peer-policy-id peer-host \
     --peer-archive-root /path/to/archive \
     --peer-scheduler-policy /path/to/scheduler-policy.json \
     --peer-repo repo-a=/path/to/repo --peer-scaffolds repo-a=/path/to/scaffolds.json \
     --peer-preset /path/to/preset.json
   ```

   `--peer-scaffold repo-a=<SHA>` 可用于每个 repo 只有一个候选的部署。重复相应选项可提供多个
   repo、scheduler 文件或 preset。已有任务授权时可附带 `--peer-grant "$grant_id=/path/to/existing-grant-record.json"`，
   也可重复传入多个 grant。首次启用时可以省略该参数，生成的 `approvedGrants` 为空，等任务获批后再登记。
   安装器会显示策略来源、路径以及校验结果或缺少的输入。
5. **落盘**：只读检查返回 `3` 且计划符合预期时，附加 `--apply` 重跑。策略已存在时会校验并保留，
   此时只需 `--enable-peer`。常规安装可以省略该开关，安装器仍会报告策略状态，缺失或无效的策略
   不影响常规安装。使用自定义路径时，在安装器和执行主机的运行时环境中使用同一
   `PEER_COMPOSE_HOST_POLICY` 绝对路径。
6. **读回 gaps**：打开 Peer 创建页（它进入时会调 `orchestration.peerComposeOptions`），或者用你们
   主机上现有的 RPC 调用方式请求同名方法。`gaps[]` 为空、且策略摘要里的 `repos`/`presets`/
   `approvedGrants` 与你的预期一致，才算这一步完成。
7. **写一份 draft 并 review**：draft 的 `repoId` / `presetId` / `scaffoldId` 都必须落在本文件批准的范围
   内。review 返回 `reviewed` + 短期 token 表示这一页到此为止；返回 `blocked` + `gaps` 就按 §7 改
   （改文件后重新 review，旧 token 会失效）。

> 一个小测：如果创建页的下拉是空的，先看 `gaps[]`。空的 `presets` 与空的 `repos` 能通过校验，
> 却会让创建页看起来"什么都没连上"。

## 7. 校验与 gap 对照表

### 7.1 两级校验

| 校验 | 回答什么 | 不回答什么 |
| --- | --- | --- |
| `deploy/peer_compose_policy_init.py --check <policy>` | 结构是否齐全合法、三处内容哈希是否与引脚一致、本地路径是否存在/可写、`scaffoldSha: null`/空 `presets`/空 `approvedGrants` 等"能用性"提示 | 主机注册表能不能推导路径、归档根是否持久、grant 是否被撤销/过期/已用、候选是否**可达**（文件里省略了 `repoPath` 时连存在性也不查） |
| `orchestration.peerComposeOptions` 的 `gaps[]` | 这台主机此刻的真实裁决（含能力矩阵、由主机推导的路径能否得到） | draft 级别的限制（`preset_over_budget` 等要在 review 才出现） |

**改文件内容不需要重启运行时**：每次调用都会重新读取环境变量与文件内容，没有任何缓存
（`peer-compose-policy.ts` 的 `loadPeerComposeHostPolicy` 由 options / review / confirm / result 各自
调用，用 `readFileSync` 每次重读）。换句话说：

- 改**文件内容** → 下一次请求（下一次打开创建页 / 下一次 review）生效，不必重启；
- 改**环境变量本身**（换路径、首次设置）→ 需要重启该运行时，因为进程环境是启动期固定的；
- 已经发出的 review token 绑定的是**文件字节的摘要**，所以改文件后旧 token 的 confirm 会报
  `review_stale`；重新 review 即可，不需要重启，也不会启动任何东西。

`orchestration.peerComposeOptions` 目前没有对应的 CLI 子命令；它的第一个调用者是桌面的 Peer 创建页
（并发起真正调用前还会先核对能力列表）。纯命令行环境只能用 `--check` 加 review 的 gaps 作为证据。

### 7.2 `gaps[]` 里的 code → 该改哪

`PEER_COMPOSE_GAP_CODES`（`orca/src/shared/peer-compose.ts`）是 code 的唯一清单；本表覆盖部署者
会遇到的那些，并在末尾点名"清单里有、当前基线不产出"的 code。"谁的问题"一列决定你该动文件、
动主机、还是动 draft。

**文件本身**

| code | 谁的问题 | 处理动作 |
| --- | --- | --- |
| `policy_unconfigured` | 执行主机 | 默认策略或 `PEER_COMPOSE_HOST_POLICY` 指定的策略不可读。根据报告的路径和原因确认文件及权限。 |
| `policy_invalid` | 文件 | `field` 已经指到具体位置。常见：不是 JSON（注释、`"<40 hex>" \| null` 类型语法）、顶层键缺失或多余（schema 是 strict）、类型/范围不符、`scaffoldSha` 与 `scaffolds` 并存、两者都缺、`default: true` 不是恰好一个、`scaffoldId` 重复、`archiveRoot`/`workspaceRoot` 非绝对路径、scheduler 引脚文件读不到或 sha256 已漂移、没有任何（或不止一个）scheduler 文件声明 `peerTrialScheduler`。改完重新 `--check`。 |
| `capability_missing` | 主机/版本 | 能力矩阵里的 `controllerLaunch` 为 false：这台运行时没提供 `orchestration.controller-launch.v1`。**不要改文件**：升级运行时、或换一台执行主机。`field` 是能力名（`controllerLaunch`）。 |
| `scheduler_handoff_unsupported` | scheduler 引脚 | 被 pin 的 scheduler 策略声明的是 `inputSchema: 1`，无法接收批准的归档根。换成 `inputSchema: 2` 的策略文件并用 `--scheduler-policy` 重算 sha256；不降级、也不靠环境变量顶替。 |

**repo 与路径**

| code | 谁的问题 | 处理动作 |
| --- | --- | --- |
| `repo_not_allowed` | 文件（白名单） | draft 的 `repoId` 不在 `repos[]`。要让它能跑就加进 `repos[]`（并且必须同时给 scaffold）；不跑就是 draft 选错了。主机注册了也不等于被批准——两道闸都要过。 |
| `repo_registry_unavailable` | 主机或文件 | 文件省略了 `repoPath`/`workspaceRoot`（或只省略了一个），而主机的仓库注册表答不出来：未注册、注册表不可读、答案不是绝对路径、或答的是另一个 `repoId`。两条修法：在这台主机上注册该 repo（与新建 worktree 同一套注册），或显式写出缺的那一个。`detail` 里有 `missing` / `registryError`。**不要用另一台主机的路径凑。** |
| `workspace_root_outside_policy` | 主机布局 | 分配出的 trial 目录其 realpath 逃出了 `workspaceRoot`（符号链接或路径别名）。修符号链接/布局，或修正 `workspaceRoot`。这是确认阶段的安全不变式，不受"来源是 policy 还是 host_registry"影响。 |
| `archive_unconfigured` | 主机 | `archiveRoot` 不存在、不是目录或不可写（非绝对路径属于 `policy_invalid`）。创建它并给写权限，且必须落在**持久**存储上（不能是随主机消失的本地临时目录或 Worker checkout）。 |
| `archive_overlaps_working_dir` | 文件 | `archiveRoot` 与 trial 工作目录相等或互相包含。换一个在 `workspaceRoot` 之外的归档根：一个随主机消失，一个必须留下来。 |
| `baseline_unresolvable` | draft / checkout | draft 的 `baseRef` 在该 checkout 里解不成 commit。改 `baseRef`，或修这份 checkout（fetch/权限）。它与 scaffold 是两件事。 |

**scaffold**

| code | 谁的问题 | 处理动作 |
| --- | --- | --- |
| `scaffold_missing` | 文件 | 该 repo 解析出的候选列表为空（`scaffoldSha: null` 就是这种情况）。登记一个已清洗的 commit（`--scaffolds` 或 `--scaffold`）。**绝不把 `baseSha` 抄进去**：`baseSha` 是审阅时解出的 base，候选是另一次批准。 |
| `scaffold_unknown` | draft | draft 的 `scaffoldId` 不在该 repo 的候选里。`detail.available` 列出可用 id：改 draft 选一个，或把该 id 真正登记进文件。注意它与 `scaffold_missing` 的差别——后者是"没有候选"，前者是"选了不存在的"。 |
| `scaffold_unreachable` | 候选或 checkout | 被选中的 commit 在当前 checkout 里不可达（shallow clone、已删分支、已 gc）。换一个这份 checkout 确实含有的 commit，或扩大该 checkout 的 fetch 范围。 |
| `scaffold_inconsistent` | 内部守卫 | 出现成员级 scaffold 选择时会报它。draft schema 里没有这样的字段，正常路径不可达；**看到即 bug**，需要代码层修复，不要试图在文件里绕过。 |

**grant（授权）**

| code | 谁的问题 | 处理动作 |
| --- | --- | --- |
| `grant_missing` | 授权 / 文件 | 两种情况：(a) 没有任何一条已批准记录匹配这次任务文本（`objectiveHash` 与 `objectiveText` 都要对上）→ 由有权者铸造/批准，再把记录 `--grant <uuid>=<file>` 引脚进 `approvedGrants[]`；(b) Board OFF 时"每个 peer 一份不同 grant"，匹配到的数量少于 peer 数（`detail.matched` / `detail.peers`）。`detail.approvedGrants` 是文件里被检查的条数，为 `0` 时说明你还没引脚任何授权。 |
| `grant_expired` | 授权 | 主机 DB 里该 grant 已过期（`detail.deadline`）。重新授权；**不要**改记录文件里的期限。 |
| `grant_revoked` | 授权 | grant 已被撤销。重新授权，并把新记录引脚进来（旧的应移除）。 |
| `grant_repo_scope_mismatch` | 授权 | 该 grant 不覆盖这个 `repoId`。换一份覆盖该 repo 的 grant，或重新授权。 |
| `grant_already_bound` | 授权 | 一份 grant 只能覆盖一个 Run，且已被绑定。为这次 trial 用另一份 grant。 |
| `grant_worker_limit` | 授权 / preset | Board ON 需要**一份** `maxWorkers >= peers` 的 team grant。换更大的授权，或降低 draft 的人数（降到 preset 上限内）。 |
| `grant_record_invalid` | 文件或记录 | 记录读不到、sha256 与引脚不符（被改过）、不是该 `grantId` 的 `start_grant` 提交、或 `executionAuthorized` 不是 `false`。先查记录**为什么**变了；确认是一次新的批准后，用 `--grant` 重算引脚（并重跑 `--check`）。 |
| `grant_objective_mismatch` | 授权 | 声明在 code 清单里，当前基线没有 resolver 产出它（看到它说明运行时比本页新）。按 `grant_missing` 的 (a) 处理。 |

**preset 与 draft 的数值**

| code | 谁的问题 | 处理动作 |
| --- | --- | --- |
| `preset_unknown` | 文件或 draft | `presets` 为空，或 draft 的 `presetId` 不在其中。pin 一个 preset（`--preset`），或改 draft 选一个已有的。 |
| `preset_over_budget` | draft 或批准范围 | `budgetMaxSubmissions` 超过 `preset.budget.maxSubmissions`。降 draft 的请求，或由批准人调高 preset（那是改批准范围）。 |
| `preset_over_duration` | draft 或批准范围 | `durationMinutes` 超过 `preset.durationMinutes.max`。同上。 |
| `peers_out_of_range` | draft 或批准范围 | `peers` 超过 `preset.peers.max`；或 `maxWorkers > peers`；或 Board ON 时 `maxWorkers` 必须**恰好等于** `peers`（一个团队整体准入）。 |
| `deadline_invalid` | draft | 截止时间不是未来，或"每人时长"越过绝对截止时间。改 draft 的时间，不是改文件。 |
| `review_token_expired` | 时间 | review token 只有 5 分钟且不可续期。重新 review。 |
| `review_stale` | 时间 / 变更 | 审阅之后文件、基线、grant 或目录变了（文件字节摘要参与 review 绑定）。重新 review；confirm 不会把批准值套到另一次解析上。 |

**confirm / launch 运行期**

| code | 谁的问题 | 处理动作 |
| --- | --- | --- |
| `review_token_invalid` | 时间 / 变更 | confirm 带的 token 不属于当前 draft revision，或已被另一次 confirm 用过。重新 review 拿新 token；不要复用旧 token。 |
| `launch_recorded` | 已发生 | 主机已为这份计划记录过 launch（含 native bridge 拒绝前已落行的情况），本次没有另起一个 trial。按返回的 `launchId` 用 `peerStatus` 查它，**不要**当成"什么都没启动"。 |
| `launch_state_unknown` | 未知状态 | 早先一次尝试留下过 launch 指针或 snapshot，但主机没有对应的 launch 行：无法判断 trial 是否存在，本次确认不启动任何东西。先查主机，再决定是否重新发起。 |
| `compose_failed` | 主机 / 运行时 | trial 目录创建失败，或 native bridge 在记录 launch **之前**就拒绝。看 gap 里的 `message` / `detail`；这表示本次没有可核对的 launch，按报错修主机或运行时后重新 review。 |

`archive_not_persistent`、`grant_objective_mismatch`、`draft_not_found`、`draft_revision_conflict`、
`operation_conflict` 同样声明在 code 清单里，但当前基线不产出这些裸 gap code：归档根是否持久由
主机判断（生成器也只检查"存在且可写"）；方法层对 draft/operation 用的是带前缀的错误码
（`peer_compose_draft_not_found` / `peer_compose_draft_revision_conflict` /
`peer_compose_operation_conflict`）。看到这些裸 code 同样说明运行时比本页新。持久性是部署者的
责任，不是工具能证明的事。

## 8. 明确不做

- **不内置默认 policy**：没有"开箱即可用"的 `peer-compose-host-v1`，也不会有。
- **不提供缺省回退**：缺失即具名 gap 拒绝（`policy_unconfigured` / `scaffold_missing` /
  `grant_missing` / `archive_unconfigured` …），不回退到旧全局启动配置、临时目录或宽松默认值。
- **不猜 `scaffoldSha = baseSha`**：两者是不同事实，只有前者被批准。
- **不由 app 铸 grant**：审核只解析与匹配，授权是人的动作。
- **不自动清洗 scaffold、不从分支/tag 派生候选、不在 UI 现场扫 git 生成候选**（§4）。
- **不让客户端填值**：桌面只能选 repo/preset/scaffold 并提交 draft；路径、哈希、grant、scaffold SHA
  都不是渲染进程能提供的启动输入。
- **不在本页定义 schema**：字段与上限以 `orca/src/shared/peer-compose.ts` 为准，值示例以
  [`m0-contracts.md` §3](../design/peer-task-launch/m0-contracts.md#3-主机策略peer-compose-host-v1) 为准。

## 9. 相关入口

| 想知道 | 读哪 |
| --- | --- |
| 契约、RPC、存储与目录不变量 | [`peer-task-launch/m0-contracts.md`](../design/peer-task-launch/m0-contracts.md) |
| 生成器与其它部署工具 | [`deploy/README.md`](../../deploy/README.md) |
| 控制平面产物与指针切换 | [控制平面发布](control-plane-publish.md) |
| 单机 MLS bench 等其它装置 | [`mls-bench-local-conda.md`](mls-bench-local-conda.md) |
