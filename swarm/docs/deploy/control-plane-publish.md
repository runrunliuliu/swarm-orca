# 控制平面发布：把部署输入做成不可变产物

状态：**契约 + 已实现（发布工具与只读就绪检查）**，尚未发布产物、未部署、未接入任何现有入口，
也不迁移既有 Run 的 pins。发布产物、切指针、安装技能都需要各自授权；本文不构成其中任何一项。
实现范围与未实现项见 §9 与 §10。

配套私有材料：宿主落地（`/opt` 权限、本机路径清单、技能安装缺口）留在私有工作区，
不写进本目录。

## 1. 问题

能力、部署输入、项目材料三类输入现在的归属不一致：

| 输入 | 内容 | 现在在哪 | 应该在哪 |
| --- | --- | --- | --- |
| 能力 | `swarm-orchestration`、`worktree-delivery`、`orca-cli`、`orchestration`、`orca-local-redeploy` | 用户级 `~/.agents/skills`（各 agent 覆盖不一致） | 用户/机器级 |
| 部署输入 | 启动器代码、Coordinator 模型与 runtime、Worker 白名单、CLI 选择、归档/台账政策 | 某个源码 checkout 的某个目录 | 机器级、版本化、不可变 |
| 项目材料 | `AGENTS.md`、领域/角色技能、归档落点 | 目标项目仓库 | 目标项目仓库 |

中间一层被放在“一份可变的开发检出 + 当前工作目录”上，因此任意新项目都会断开：
技能刻意不携带私有策略，公开代码刻意不向父目录搜索私有配置，Orca 的 project setup
只保存 `path` / `worktreeBasePath` 等字段，没有 env 或配置承载位。

结论：需要一个**机器级指针 + 不可变发布产物**，让任意项目在零配置的情况下解析到同一套
部署输入，同时保住“路径即身份、内容不可变、切换可回滚”。

## 2. 产物形状

```text
/opt/swarm/swarm-control-plane-<buildId>/
├── .swarm-build.json      # 身份文件（§3.1）
├── MANIFEST.sha256        # 逐文件摘要（§3.2）
├── code/                  # = swarm-orca/swarm/（保内部相对结构）
│                          #   入口文档 code/AGENTS.md 也在这一层（= swarm-orca/swarm/AGENTS.md）
│                          #   code/skills/ = 清单、项目技能 + orca-cli/orchestration 两个发现桩
├── private/               # = 私有 swarm/ 的政策、acceptance、配置 JSON
├── overlay/               # = 私有根 skills/ 的入口材料
├── workspace/             # = 源码根 AGENTS.md、索引与目录策略
├── LICENSE                # = swarm-orca/LICENSE（仓库自身/Swarm 层的 MIT 许可）
├── LICENSE-orca           # = swarm-orca/orca/LICENSE（两个 Orca 发现桩的上游 MIT 许可）
├── NOTICE.md              # = swarm-orca/NOTICE.md（许可证边界，必带）
├── MIGRATION_STATUS.md    # = swarm-orca/MIGRATION_STATUS.md
└── README.md              # = swarm-orca/ARTIFACT.md（按产物布局书写，不是仓库 README）
/opt/swarm/current -> swarm-control-plane-<buildId>    # 唯一“本机当前控制平面”声明
```

顶层目录可以重命名（脚本与入口只依赖 `code/` **内部**的相对位置）；`code/` 内部层级不得重排。

### 2.1 白名单（实测大小，2026-11-12 观察值）

| 来源 | 大小 | 进产物 | 理由 |
| --- | --- | --- | --- |
| `swarm-orca/swarm/`（排除 `tests/`、`__pycache__/`） | 14M → 约 5M | ✅ `code/` | 启动器、协议、`code/skills/` |
| `swarm/` 的政策与配置（排除 `tests/`、`__pycache__/`、`docs/validation/`、`trials/`） | 6.6M | ✅ `private/` | 模型/runtime/白名单/归档政策 |
| 根 `skills/` | 140K | ✅ `overlay/` | 私有路由入口（如 runtime selection） |
| 根 `AGENTS.md`、`swarm-private-integration.md`、`workspaces.json`、`workspace-directory-policy.md` | 小 | ✅ 产物根 | 策略与索引，供角色读取 |
| `swarm-orca/{NOTICE.md,MIGRATION_STATUS.md}` | 小 | ✅ 产物根 | 许可证与公开边界（NOTICE 必带）、迁移状态 |
| `swarm-orca/LICENSE` | 小 | ✅ `LICENSE` | 仓库自身（`code/`）的 MIT 许可与版权声明 |
| `swarm-orca/orca/LICENSE` | 小 | ✅ `LICENSE-orca` | `code/skills/` 下两个 Orca 发现桩的上游 MIT 许可与版权声明 |
| `swarm-orca/ARTIFACT.md` | 小 | ✅ `README.md` | 产物形态的 README（§2.3） |
| `swarm-orca/swarm/AGENTS.md` | 小 | ✅ `code/AGENTS.md` | 代码层入口文档，按产物布局书写（§2.3） |
| `swarm-orca/{AGENTS.md,README.md}` | 小 | ❌ | 仓库文档：描述 `orca/`、`swarm/` 两个产物里不存在的目录（§2.3） |
| `swarm-orca/orca/skills/{orca-cli,orchestration}/` | ~8K | ✅ `code/skills/` | 两个发现桩；正文仍由选定的二进制用 `orca skills get` 提供，进产物只为让全部技能都能仅从产物解析 |
| `swarm-orca/orca/` 其余部分 | 2.5G | ❌ | CLI 开发检出，与产物无关 |
| `.git/`（含子模块 git） | 241M | ❌ | 身份改由 `.swarm-build.json` 记录 commit |
| `remote-server/`、`pi-extensions/`、`training-monitor/`、`retrospective/`、根 `docs/` | 约 1.5M | ❌ | 与本产物无关 |
| `.vscode/`、`.codex/`、`.aws/`、`.trae/`、`.agents/` | — | ❌ | 按项目放置的本地/凭据配置，机器级产物不得携带 |
| `__pycache__/`、`tmp/`、`draft_*` | 约 4M | ❌ | 生成物 |

### 2.2 为什么不能“只把 py 和 skills 拎出来”

三条硬约束，来自实际布局：

1. `code/` 顶层约 100 个 `.py` **平铺同级**，互相按裸模块名 import；`supervisor/`、
   `swarm_ledger/`、`release_radar/` 带 `__init__.py`。扁平化会直接 import 失败。
2. 多个模块用 `__file__` 相对定位拼下一步 argv（例如 `bootstrap_events.py` 取
   `with_name("coordinator_launch.py")`，`start_grant.py` 同理）。兄弟文件必须原地相邻。
   2026-11-13 旧握手的 `coordinator_strict_start.py` / `startup_handoff.py` 删除后，这条规则不变。
3. 相邻数据文件是运行时输入：`coordinator_worker_profiles.py` 读同级
   `worker-model-profiles.json`；`evidence_policy.py` 收集同级文件清单；
   `operator_monitor_deploy.py` 以自身目录为 `SOURCE_ROOT` 部署 monitor。

另外 `code/skills/` 内部 references 使用 `../../` 相对引用（例如
`code/skills/swarm-orchestration/SKILL.md` 指向 `code/README.md`、`code/configuration.md`），
压平或拆散都会断链。

### 2.3 入口文档按目标布局书写

入口文档不做事后改写，直接在**它将要落到的位置**写：`swarm/AGENTS.md` 就是产物的 `code/AGENTS.md`
（`code/` = `swarm/`，相对路径两处相同），产物根 `README.md` 来自仓库根 `ARTIFACT.md`。

原因是一次实测的失败模式：早先 `code/AGENTS.md` 复制的是仓库 `swarm-orca/AGENTS.md`，它写“all paths are
repository-relative”并指向 `swarm/docs/entry-paths.md`；在产物里这个路径不存在（真实位置是
`code/docs/entry-paths.md`，就在同目录 `docs/` 下）。会话按提示找不到，改用 `find / -maxdepth 8` 全盘搜索——
全盘搜索还会遍历无关的网络挂载，这一步是纯耗时，而且 `ls docs` 里本来就有那个文件。

#### 死链检查（`source-layout-link`）

`plan` 与 `publish` 都会对**就地阅读**的文档做相对链接解析，任何落不到产物内路径的目标即 `78`，报告
“文件 -> 链接”。检查范围按“读者在哪打开它”划分：

| 文档位置 | 判据 |
| --- | --- |
| `code/**`、产物根 `*.md` | 就地阅读。每个本地链接按文档在产物里的位置归一化后必须命中产物内路径；`./x`、`../x` 与裸 `x` 同等对待，爬出产物根的同样拒绝 |
| `code/tests/…`、`orca/…` 下的目标 | 例外放行（`EXCLUDED_PATHS`）：这两处刻意不进产物，指向它们的是源码检出里的开发者文档，文中已说明 |
| `private/`、`overlay/`、`workspace/` | 发布时不判：这些文件在**作者位置**被读取（部署方工作区、项目工作区），`../` 目标在那边存在。`overlay/` 在安装后的 readiness 里按**产物布局**再判一次（正文可读、属于当前 `buildId`、引用可解析），见 §6 |

实现细节：围栏代码块与行内代码先剔除——**讲链接语法的文档不应被当成链接**（本次实测中本节的
`](target)` 示例就曾被自己的检查判为死链）；同时识别行内链接与参考式 `[id]: target`；正文不是 UTF-8 的
`.md` 直接拒绝（`document-not-utf8`），不静默跳过。

已知未覆盖：正文里以代码块形式写的路径（不是链接）、行内代码里的路径、HTML `<a href>`。它们不产生
“点了就 404”的行为，因此不在本规则内。

## 3. 身份与摘要

### 3.1 `.swarm-build.json`

```json
{
  "schemaVersion": 1,
  "artifact": "swarm-control-plane",
  "buildId": "<sha12>",
  "source": {
    "orcaSrcCommit": "<40/64 hex>",
    "swarmOrcaCommit": "<40/64 hex>",
    "branch": "<branch>",
    "dirty": false,
    "dirtyPaths": []
  },
  "copyRuleVersion": 7,
  "included": ["..."],
  "excluded": ["..."],
  "host": "<host>",
  "deployUser": "<user>",
  "deployedAt": "<ISO8601>"
}
```

当源根本身就是一个普通目录（不是 git 检出）时，`source` 显式记录这一点，且不为它编造 commit：

```json
{
  "source": {
    "orcaSrcCommit": null,
    "orcaSrcBranch": null,
    "swarmOrcaCommit": "<40/64 hex>",
    "dirty": false,
    "unpinned": false,
    "superproject": "none",
    "superprojectNote": "root-.git-undescribable",
    "privateInputs": "content-digest"
  }
}
```

`superproject: none` 的含义是：公共代码仍由 `swarm-orca` 的 commit 钉住，私有输入（`private/`、
`overlay/`、`workspace/`）由**内容摘要**钉住——`buildId` 本来就对暂存区的全部字节计算，`MANIFEST.sha256`
让任何一方都能复核。此时 `dirty` 只覆盖公共检出：私有文件没有可用基线，改动只能通过内容摘要体现，
“哪些字节被发布”仍是可证的，“相对上一版改了什么”需要自己保存上一份产物来比对。
`superprojectNote` 区分两种现场：`no-root-.git`（根目录从未有 `.git`）与
`root-.git-undescribable`（根目录留着 `.git` 但不可描述，例如只剩子模块对象库）。后者被记录而不是
当作“从来不是仓库”，也不允许它静默升级成 commit pin。

规则：

- `buildId` 由**暂存区实际写入的字节 + 来源摘要**派生并进入目录名，因此“路径即身份”不是口号：
  `verify` 会从清单与 `source` 复算 `buildId`，并要求它既等于身份字段、又等于目录名。
- 来源摘要参与身份：`orcaSrcCommit`、`swarmOrcaCommit`、`dirty`、`unpinned`、`copyRuleVersion`。
  没有这一条，`dirty: true` 就能被改写成 `false` 而 `verify` 照旧通过；而“内容相同、来源从脏变净”
  会与旧产物同名，导致无法重发。声明 `--source-superproject none` 时摘要额外带
  `superproject`/`superprojectNote`/`privateInputs`（见 §3.1 第二段）；**带 commit 的源根不带这三个键**，
  因此本次规则新增前后，历史产物的 `buildId` 仍能逐字节复算。
- 身份文件本身不在清单覆盖内（否则清单会自引用），所以它可复算的字段全部被复算：`buildId`、
  目录名、`included` 与清单路径集合、`installDir` 与实际路径，以及作为 `buildId` 输入的来源摘要。
  `deployedAt`/`host`/`deployUser`/`platform` 不参与身份，它们是发布声明，不是可验证事实；
  `source.sourceRoot`、`source.*Branch`、`source.dirtyPaths` 同样只是记录。
- `dirty: true` 时发布必须显式 `--allow-dirty`，产物仍然产出，但 readiness 在 `--require-pin` 下
  以 `control-plane-dirty` 拒绝把它当作带 pin 的启动来源；`unpinned` 同理。
- `copyRuleVersion` 记录白名单与身份规则的版本：`2` 起把 `orca-cli`/`orchestration` 两个发现桩放进
  `code/skills/`；`3` 起来源摘要参与 `buildId`；`4` 起入口文档按目标布局书写（`code/AGENTS.md` 来自
  `swarm/AGENTS.md`，产物根 `README.md` 来自 `swarm-orca/ARTIFACT.md`）并新增 `source-layout-link` 拒绝（§2.3）；
  `5` 起把 `LICENSE`/`LICENSE-orca` 随产物发布，使 MIT 许可与版权声明跟随 `code/` 和两个 Orca 发现桩；
  `6` 起来源可声明为普通目录（`superproject: none`），身份按公共代码 commit + 私有输入内容摘要绑定，
  且 `verify` 对旧产物保持原有复算口径（见上一条）；
  `7` 起支持显式 `--layout standalone` 独立公开仓库发布（及可选 `--config-dir` 本地配置目录），
  仅在 `standalone` 产物来源摘要里追加 `layout`/`configSource`，传统 `workspace` 产物复算口径保持不变。
  `1`/`2` 的旧产物按**内容寻址**核对，`verify` 通过但
  报告 `identityKind: legacy-content-only`，readiness 在 `--require-pin` 下以
  `control-plane-legacy-identity` 拒绝把它们当作 pin 来源。
  issue #201 的核对口径放宽（运行期副产物不再判 `manifest-mismatch`，见 §3.2）**不**提升本字段，保持 `7`：
  产物的字节集合与 `buildId` 输入都没有变，变的只是核对方怎么读产物，历史产物的 `buildId` 仍逐字节复算通过；
  这条取舍由维护者在 issue #201 确认。
- 不持久化任何一次性的回执字段；`MANIFEST.sha256` 是文件级事实，身份文件是发布级事实。

### 3.2 `MANIFEST.sha256`

逐文件摘要，格式与 `sha256sum` 兼容，路径相对产物根。任何校验方都应能仅凭产物与清单证明
“这份产物没有被就地改过”。

核对口径（`verify` 与拷贝侧共用）：

- 运行期副产物由同一个判定函数识别，拷贝侧与核对侧不是两套近似规则：`__pycache__`、`*.pyc`/`*.pyo`、
  `.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.DS_Store` 既不要求出现在清单里，
  也不因出现在产物里而被判 `manifest-mismatch`。版本控制元数据（`.git`、`.gitignore`）只在拷贝侧排除，
  **不**纳入核对期忽略。issue #201 的现场是一次裸 `python3` 调用在
  `code/skills/auto-evolve/scripts/` 旁写下两个 `.pyc`，于是“有人跑过一次脚本”被读成“产物被就地改过”。
- 放宽只覆盖这一条命名规则，不是普遍容忍：清单里**声明过**的文件缺失仍报 `missing`，内容变化仍报
  `changed`，非副产物的多余文件（包括落进产物里的 `.git` / `.gitignore`）仍报 `extra`，`included` 与清单路径集合的比对保持严格。
- 判定次序是显式的：先判运行期副产物，再判 `symlink-in-artifact`——命中 `runtime_byproduct` 的路径不参与身份，
  这类副产物路径下的符号链接不值得让整个产物失败；产物其余位置（含 `.git`）的符号链接仍一律拒绝。
- 这里忽略的是**核对口径**，不是产物的字节集合：这些路径本来就不进 `MANIFEST.sha256`、`included`
  与 `buildId` 输入，所以本次没有提升 `copyRuleVersion`（§3.1）。

## 4. 发布流程

```text
1. 校验源：读 commit、branch、子模块 commit；源根为普通目录时要求显式 `--source-superproject none`；
   工作树非空脏文件时要求 `--allow-dirty`
2. 复制白名单到 <产物根>.new/（先不触碰 current）
3. 在 <产物根>.new/ 内生成 .swarm-build.json 与 MANIFEST.sha256
4. 自检：清单可复算、入口可导入、指针身份与实际路径一致
5. mv <产物根>.new <产物根>；用 rename 原子替换 current
6. 保留上一份产物目录供回滚
```

边界：

- 发布**不启动**任何 Agent、Run、monitor 或 scheduler，也不修改已有 Run 的 pins。
- 清单对**暂存区已写入的字节**计算，`rename` 前必须通过 `inspect_artifact` 自检；不通过则不发布。
- 失败时保留暂存目录，并把它的路径写进拒绝原因（便于诊断），不切换指针、不清理上一份产物。
- 发布显式设置权限：产物根/`code`/`overlay`/`workspace` 及公共文件 0755/0644，`private` 与其中文件
  0750/0640；不依赖发布进程的 umask。**源文件的可执行位被保留**（产物里的 `deploy/*.sh` 必须能自己运行），
  其余位一律按上面的规则重设。
- 指针切换是可回滚的原子动作，但“切换指针”与“部署/重启服务”是两件事，各自授权。

### 4.1 工具接口

实现：`deploy/publish_control_plane.py`（`python3 -B`，仅标准库）。默认模式是只读的。

| 模式 | 作用 | 必需参数 |
| --- | --- | --- |
| `plan`（默认） | 打印白名单结果、生效的排除项、文件数与内容寻址的 `buildId` | `--source-root` |
| `publish` | 在 `--artifact-root` 下新建产物；拒绝已存在的目标、脏源与无法固定的源 | `--source-root`、`--artifact-root` |
| `verify` | 复算清单并与身份文件比对 | `--artifact` |

| 开关 | 语义 |
| --- | --- |
| `--allow-dirty` | 允许发布含未提交修改的源；产物在身份文件里保留脏路径，只可作本地试验 |
| `--allow-unpinned-source` | 允许 git 无法描述源（非仓库/不可读）时发布；身份记为 `unpinned` |
| `--layout <workspace\|standalone>` | `workspace`（默认）：要求含 `swarm-orca/`、`swarm/`、`skills/` 与工作区根策略文件的完整私有工作区；`standalone`：直接从自包含的 `swarm-orca` 检出发布（不要求私有父工作区），并在来源摘要中显式记录 `layout: "standalone"` 与 `configSource` |
| `--config-dir <dir>` | 可选本地配置目录，仅允许与 `--layout standalone` 同用；复制到产物 `config/`（`0750/0640` 权限）并按内容摘要绑定（`configSource: "config-dir"`），缺省时显式标记 `configSource: "public-baseline"` |
| `--source-superproject <auto\|none>` | `auto`（默认）要求源根是可描述的 git 检出；`none` 声明源根是普通目录：只为 `swarm-orca` 取 commit，私有输入按内容摘要绑定。对可描述的源根声明 `none` 即拒绝（`source-superproject-present`），声明本身不能丢掉可用的 pin；`standalone` 布局下不适用 |
| `--switch-pointer <symlink>` | 发布成功后用 `os.replace` 原子切换指针；父目录缺失或指针不是符号链接即拒绝 |
| `--json` | 输出机器可读报告 |

拒绝语义与退出码：`0` 成功；`2` 用法错误（缺必需参数、无法解析的 `--expect-config`）；
`78` 前置或完整性检查失败，stderr 只给一行原因（`source-dirty`、`source-unpinned`、
`source-symlink`、`artifact-exists`、`destination-collision`、`source-layout-link`、
`document-not-utf8`、
`build-id-mismatch`、
`artifact-name-mismatch`、`included-mismatch`、`install-dir-mismatch`、`symlink-in-artifact`、
`manifest-mismatch`、`pointer-not-a-symlink` 等），不尝试修复、不回退默认值。

只读模式不写任何文件；`publish` 只写 `--artifact-root` 下的暂存目录与最终产物，不改源树、
不清理旧产物。`verify` 拒绝被搬移或改名过的产物：`installDir` 必须等于实际路径，目录名必须等于
`swarm-control-plane-<buildId>`。

### 4.2 安装与收敛

**入口**：`deploy/install.sh`——新主机上唯一需要记住的命令。它检查环境（python3 / git / orca 是否存在）、
按固定规则探测工作区根（父目录同时具备 `swarm-orca/swarm`、`swarm`、`skills`，并打印探测结果），
然后把参数原样交给 `install-control-plane.sh`。它不增加任何行为：同样的开关、同样的默认只读、
同样的退出码（`0` 收敛 / `3` 有待执行 / `78` 前置失败）。

安装本仓库本身**不改任何主机状态**；没有钩子会调用这些脚本，`install.sh` 的存在只是为了让第一次使用的人
知道要做什么（`README.md`、`AGENTS.md` 与 `deploy/README.md` 都指向它）。

`deploy/install-control-plane.sh` 把"发布 + 切指针 + 技能链接 + 自检"合成一个**幂等、默认只读**的动作。
它不做隐式安装：仓库里没有任何钩子会自动调用它，Orca 的 project setup hook 也不应挂它——那是
"克隆即改机器状态"，与部署单独授权冲突。

| 模式 | 行为 | 退出码 |
| --- | --- | --- |
| 默认 / `--check` | 只读，打印同一份计划：buildId、是否已发布、技能链接和规则区块现状、Peer 策略检查和将做的变更 | `0` 已收敛 / `3` 有变更待执行 / `78` 前置失败 |
| `--apply` | 执行变更；已收敛时仍退出 `0` 且不写 | 同上 |
| `--provision` | 缺失 `--artifact-root`（或 `--skills-dir`）时自动创建：父目录当前用户可写时直接 `mkdir -p`（无需 `sudo`），仅对 `/opt/swarm` 这类系统目录调用 `sudo install -d` | — |
| `--enable-peer` | 要求可用的 [Peer 主机策略](peer-compose-host-policy.md)。已有策略原样保留。缺失时根据获批输入生成，并在 `--apply` 的安装自检通过后写入。 | 同上 |

`code/skills/manifest.json` 的 core 与 general 默认启用。domain 与 host 按名称重复传
`--enable-skill <name>` 启用。下次省略会撤下对应的受管链接，包括旧版默认的本机重部署技能。
默认同步到 `~/.agents/skills`，以及宿主上已存在的各 Agent CLI 用户目录中的 `skills/` 与全局规则文件。
各 Agent 的能力矩阵（全局 skills 目录、规则文件、SessionStart 注入协议、项目级 `AGENTS.md` 支持）
以 [agent-baseline-matrix.md](agent-baseline-matrix.md) 为准，由 `deploy/sync_skills.py` 的
`AGENTS` 注册表落地：仅当该 Agent 的用户配置根目录（或其任一探测目录）已存在时才同步，
不在未安装的机器上制造空配置目录；共享规则路径按 `resolve()` 去重。
用户目录分别取 `TRAE_HOME`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`PI_CODING_AGENT_DIR`、
`OMP_CODING_AGENT_DIR`、`PRIME_AGENT_CODING_AGENT_DIR`、`GROK_HOME`、`HERMES_HOME`、
`COPILOT_HOME`、`QODER_CONFIG_DIR` 与 `XDG_CONFIG_HOME`，
默认是 `~/.trae`、`~/.codex`、`~/.claude` 等（见矩阵文档）。
Trae 与 Codex 使用 `AGENTS.md`（Codex 已有 `AGENTS.override.md` 时优先），Claude 使用 `CLAUDE.md`，
CodeBuddy 使用 `CODEBUDDY.md`，Copilot 使用 `copilot-instructions.md`；无用户级全局规则文件的
Agent 只扇出 skills。
只更新 `code/policy/platform-baseline.md` 对应的 ORCA-PLATFORM-POLICY 区块。
指定非默认技能目录时仅管理该目录，`--skip-skills` 同时跳过链接与规则。
新启动的本机和 SSH 原生终端按启动目录探测 `ORCA_CHECKOUT_KIND`，从工作树标识提取 `ORCA_REPO_ID`。
POSIX 托管 Hook 在 primary 的 SessionStart 用 Python 3 解析事件并补充提醒。
探测失败时不推断身份，Windows 原生 Hook 与 WSL 依赖用户规则。规则是提示，未拦截写操作。

执行分两段，坏产物不会成为 `current`：

1. **A 段（不碰指针）**：发布到 `<artifact-root>/swarm-control-plane-<buildId>`（不带 `--switch-pointer`），
   先 `verify`，再用 `--control-plane <artifact>` 对新产物跑 readiness（含 host override 与产物自带技能）。
   失败即停，指针与技能链接零改动。
2. **B 段（提交，带回滚）**：切指针 → 替换技能链接 → 用**安装后的路径**再跑一次 readiness。
   任何一步失败都会回滚：恢复指针（首次安装则删除）、恢复被替换的链接、删除新建的链接，并还原用户规则文件。

安全语义：

- 源脏 → 拒绝（`--allow-dirty` 才继续，且产物被标记为非 pin 来源；此时自检自动降级、不再要求 pin，
  并打印原因）；源无法被 git 描述 → 需要 `--allow-unpinned-source`。
- 源根是普通目录 → 需要显式 `--source-superproject none`。此时产物**仍是 pin 来源**（公共代码按 commit、
  私有输入按内容摘要），所以 A/B 两段的 pin 探针照常执行；`swarm-orca` 仍必须可描述且干净，否则依旧
  报 `source-unpinned` / `source-dirty`。把普通目录当 `auto` 会得到 `source-unpinned` 拒绝——这是有意的：
  “仓库坏了”和“本来就没有仓库”必须分开。
- 本机值文件缺失 → `workspace` 布局下打印模板并以 `78` 退出，**不猜路径**；`standalone` 布局下若未显式传 `--host-override` 则视为可选并记录为 `absent`，显式给出或文件已存在时仍按 fail-closed 校验。
- 技能项：非符号链接 → 拒绝（`78`）；符号链接但指向**本安装器不管理的位置**（不在 `--artifact-root`
  下）→ 拒绝。已移除覆盖外部链接的 `--force-links`。
- 链接与指针都用唯一临时目录 + `ln -s`（不用 `ln -f`）+ Python `os.replace` 原子替换（跨 Linux 与 macOS/BSD，不依赖 GNU `mv -T`），临时目录在失败时清理。
- 环境变量贯通：`install.sh`、`install-control-plane.sh` 与 `control_plane_readiness.py` 共享
  `SWARM_ARTIFACT_ROOT`（默认 `/opt/swarm`）、`SWARM_POINTER`（默认 `<artifact-root>/current`）、
  `SWARM_HOST_OVERRIDE_DIR`（默认 `<artifact-root>/hosts`）与 `SWARM_SKILLS_DIR`（默认 `~/.agents/skills`）；显式 CLI 参数始终优先。
- 缺值选项（如裸 `--source-root`）立即报 `78`，不进入死循环。

## 5. 指针语义

复用 [`cli-version-pointer.md`](../design/cli-version-pointer.md) 的闭集，不新增第二套解析规则：

| 状态 | 含义 | 消费者行为 |
| --- | --- | --- |
| `ok` | 指针可解析、身份可读、`installDir` 与真实路径一致、清单与来源摘要可复算 | 使用该产物；`identityKind: legacy-content-only` 时仅作试验 |
| `missing` | 指针不存在（自包含部署） | 报告“本机未声明控制平面”，要求显式路径 |
| `dangling` | 链接在、目标不在 | fail-closed，不回落 |
| `invalid` | 非符号链接、身份缺失/非法、`installDir` 不一致、清单不符 | fail-closed，不回落 |
| `dev-checkout`（新增） | 指针指向可变的开发检出 | 显式降级：可用于本地试验，禁止作为 pin 来源 |

`dev-checkout` 是唯一为“开发态”保留的状态：它必须在报告里与 `ok` 分开，不能伪装成已发布产物。
判据至少包含：目标不是 `swarm-control-plane-*` 目录名、缺身份文件、或源工作树处于脏状态。

## 6. 消费者契约：只读 readiness

只读入口：`control_plane_readiness.py`，对任意项目输出五块：

1. **控制平面**：指针状态、`buildId`、两个 commit、配置逐文件 hash；另报 `superproject`
   （`commit` / `none`）与 `privateInputs`（`commit` / `content-digest`），让读者知道这份 pin 到底绑了什么；
2. **私有政策入口**（`overlay`）：必需入口 `orca-cli`、`orchestration` 的 `overlay/<name>/SKILL.md`
   解析路径、当前 `buildId`、frontmatter 名称、已解析引用数与断链清单。正文必须属于当前产物（路径
   出现在身份清单里），`references/` 必须按**产物布局**解析：overlay 文档里的相对链接要在产物里
   可解析（例如从 `overlay/<name>/references/` 指向 `../../../code/...`），不能写成只在源码检出
   成立的 `../../../swarm-orca/swarm/...`。`private/`、`overlay/`、`workspace/` 在发布时按作者位置
   豁免，不代表安装后也可豁免；
3. **能力安装**：清单中的默认技能、已探测用户目录的规则区块，以及解析出的真实路径与 frontmatter 名称；
4. **项目材料**：`AGENTS.md`（必需）、领域/角色技能与 binding 文件（**信息项**，只报告存在性）。
   无领域适配是受支持的形态，因此缺角色技能不阻断启动。
5. **缺失项与计划**：缺失清单 + 将要使用的 argv 与环境，`max_workers` 一律标注“待用户确认”。

fail-closed 条件（任一命中则不输出可执行计划）：指针 `dangling`/`invalid`、
身份与清单不符、`dev-checkout` 且请求带 pin、`ok` 但发布源 `dirty`/`unpinned` 且请求带 pin、
必需配置缺失、`--expect-config` 给出的哈希不符、`code/` 是符号链接、必需技能缺失或名称不符、
`overlay/` 目录缺失、私有政策入口缺失或名称不符、入口不在身份清单里、`overlay/` 引用断链，
以及 `--require-pin` 下产物的 `identityKind` 不是 `provenance`（`control-plane-legacy-identity`）。

readiness 不创建 worktree、不建 Run、不启动 Agent、不写任何状态；它不是启动授权。

### 6.1 工具接口

| 参数 | 语义 |
| --- | --- |
| `--project <dir>`（必需） | 报告对象；不搜索父目录，不根据 cwd 猜测 |
| `--control-plane <dir>` | 显式产物目录或开发源根；给定时跳过指针 |
| `--pointer <path>` | 指针路径，默认 `$SWARM_POINTER` 或 `$SWARM_ARTIFACT_ROOT/current`（未设时 `/opt/swarm/current`） |
| `--agent <agents\|pi\|claude\|codex\|trae\|…>` | 报告哪个 agent 的技能安装（默认 `agents`；取值为 `deploy/sync_skills.py` `AGENTS` 注册表全量，见 [agent-baseline-matrix.md](agent-baseline-matrix.md)；`agents`/`pi` 在未传 `--skills-dir` 时读取 `SWARM_SKILLS_DIR`） |
| `--skills-dir <dir>` | 覆盖技能目录，用于审计与测试 |
| `--artifacts <dir>` | 产物/证据根必须先存在，否则阻断；优先于 host override |
| `--host-override <path>` | 本机值文件；默认 `$SWARM_HOST_OVERRIDE_DIR/<host>.json` 或 `$SWARM_ARTIFACT_ROOT/hosts/<host>.json`；显式给出则缺失/非法即阻断 |
| `--require-host-override` | 要求本机值存在且有效，否则阻断 |
| `--expect-config NAME=SHA256` | 要求该配置文件的实际哈希等于给定值；可重复；不符或未出现即阻断 |
| `--require-pin` | 要求已发布、可核验且源未被修改的控制平面；`dev-checkout`、`dirty`、`unpinned` 均阻断 |
| `--json` | 机器可读报告 |

退出码：`0` 就绪，`2` 用法错误，`78` 阻断（stderr/stdout 只给原因，不自动修复）。
报告不写入任何文件，也不修改被测项目的状态。

## 7. 私有配置与公开基线的隔离

`coordinator_worker_profiles.py` 在 `SWARM_WORKER_PROFILES` 未设置时会回退到**相邻的公开
`worker-model-profiles.json`**。因此只发布代码 + 公开基线不会报错，而会静默使用公开白名单。

发布侧约定：

- 私有配置放进 `private/`，并在身份文件里记录逐文件 hash；
- readiness 必须显式给出私有路径与 hash，优先级高于环境变量，且两者不一致即 fail-closed；
- 独立公开仓库部署必须显式声明 `--layout standalone`：若提供 `--config-dir`，产物把配置放进 `config/` 并标记 `configSource: "config-dir"`（缺必需文件时照常阻断，不回落公开基线）；未提供时显式标记 `configSource: "public-baseline"`、`overlay: not-applicable`，与 `workspace` 产物身份严格隔离；
- 不依赖外层 shell `export` 自动传递到新 Agent 或远端。

### 7.1 宿主值解析（per-host override）

产物是机器级的，必须可以在多台主机上逐字节相同；因此**只在本机成立的值不进产物**，由一份按主机
命名的文件在运行时提供。默认路径 `/opt/swarm/hosts/<hostname>.json`，由 `--host-override <path>`
指定或 `--require-host-override` 强制要求。它不在产物内，也不进公开仓库。

```json
{
  "schemaVersion": 1,
  "label": "example-host",
  "hostnames": ["<本机 hostname，必填其一等于 gethostname()>"],
  "verifiedOn": "2026-11-13",
  "paths": {
    "worktreeBase": "/abs/new/worktree/base",
    "artifactRoot": "/abs/artifact/root",
    "serverCli": "/abs/executable/orca-server-cli"
  },
  "runtime": {"default": "<runtime 名字>", "legacy": "<runtime 名字>"},
  "projectSetups": {"<repo 名>": "<setup id>"}
}
```

| 规则 | 行为 |
| --- | --- |
| 键白名单 | 顶层只允许 `schemaVersion`/`label`/`hostnames`/`verifiedOn`/`paths`/`runtime`/`projectSetups`；`paths` 只允许三个键；多一个即 `host-override-unknown-key` |
| 主机匹配 | `hostnames` 必须包含本机 `gethostname()`，否则 `host-override-host-mismatch`（`label` 只是标签，不参与匹配） |
| 路径 | 必须是绝对路径（`host-override-not-absolute`）；叶子本身不得是符号链接（`host-override-symlink`）；`worktreeBase`/`artifactRoot` 必须是已存在目录（`host-override-path-missing`）；`serverCli` 必须是可执行普通文件（`host-override-server-cli-not-executable`）；校验后把规范路径写进 `pathsResolved` |
| 结构 | `hostnames` 必须是非空字符串列表（否则 `host-override-invalid-value`，避免字符串包含匹配）；`paths`/`runtime`/`projectSetups` 必须是对象；JSON 重复键直接拒绝（`host-override-invalid-json`） |
| 优先级 | 显式参数 > host override > 未设置。**不发明默认路径**；未设置时计划里写 `source: unset` |
| 缺失 | 隐式（默认路径不存在）只报告、不阻断，通用项目照常出计划；显式给出或 `--require-host-override` 时 fail-closed |
| 记录 | 报告带 override 的 `sha256`；它与产物 `buildId` 一起固定，改变本机值是一次可见变更 |

边界：override 只承载本机路径与 runtime 归属，**不改模型、Worker 白名单、`max_workers`、授权或归档政策**。
`runtime` 与 `projectSetups` 目前只记录、不向 Orca 运行时查询（readiness 不依赖运行时），因此它们是
交接输入而不是已核验事实；需要时由启动方另行核验。

## 8. 验证与验收

验收必须在**产物副本**上进行，不得用源 checkout 代替：

| 用例 | 期望 |
| --- | --- |
| 正例：任一与源码 checkout 无关的新项目 | 输出完整计划，`max_workers` 标未确认，不启动任何 Agent |
| 负例：删除该项目的 `AGENTS.md` | 具体列出缺失项并拒绝，不去父目录搜索、不静默降级 |
| 信息项：项目没有角色技能或 binding 文件 | 仍然就绪；只在报告里列出为 0 项，不阻断 |
| 负例：`SWARM_WORKER_PROFILES` 未设且产物无私有白名单 | 拒绝，不回退公开基线 |
| 负例：指针指向旧产物或被就地改过 | `invalid`，hash 不符即停 |
| 负例：指针指向脏开发检出 | `dev-checkout`，拒绝作为 pin 来源 |

## 9. 不做与不承诺

- 不实现写入硬隔离：指针与 cone 都不是授权边界。
- 不自动跨主机传播产物、不自动切换指针、不自动清理旧产物。
- 不代做技能安装（各 agent 的安装矩阵是独立部署动作）。
- 不迁移、不刷新既有 Run 的 pins 与历史配置。
- 不改变公开代码“不向父目录搜索私有配置”的规则；指针是唯一且显式的机器级输入。

仍未实现（不因本文而具备）：

- 对 `runtime`/`projectSetups` 的运行时核验：host override 只记录，不查询 Orca 运行时。
- 把 readiness 写进 `swarm-orchestration` 技能的第一步：技能仍是全局共享文件，改动需单独授权与
  逐 agent 验证。
- 对 host override 中路径的 TOCTOU 复核：readiness 只做一次校验并报告规范路径（`pathsResolved`），
  从校验到实际使用之间若目标被替换，当前工具不会发现。
- 让 `verify` 顺带做入口导入自检（见上一条，当前只校验清单/名称/符号链接）。
- 在产物上做导入自检：当前只校验清单、名称与符号链接，不 import `code/` 中的模块。

## 10. 兼容

- 现有“显式传入绝对路径 + SHA”的交接方式继续有效，本契约不取代它，只提供机器级默认入口。
- 未发布指针时，`missing` 为正常状态；已有 Run 仍按原 pins 读取。
- 产物目录命名与身份字段可扩展，但 `schemaVersion` 之外的未知形态一律读作不可用，不猜测。
