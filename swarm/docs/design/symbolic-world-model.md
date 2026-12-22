# 受控压缩式符号世界模型（Governed SWM）：从运行复盘到 Map / Knowledge / Procedural Skills 沉淀设计方案

- 日期：2026-12-10
- 状态：**草案（v0.1，设计讨论稿，未实现）**。本文不授权部署、启动 Agent、创建/启用 automation、修改现有启动/验收门禁，也不授权自动应用任何代码或提示词变更。
- 适用范围：`swarm/` 控制平面、角色技能（`skills/`）、生成索引（`ORIENTATION.md`）、项目知识（`field-guide/`）以及事后复盘/分诊提案流；不改变 `orca/` 编排协议与 `SCHEMA_VERSION`。
- 公开仓库边界：文中所有路径均为本仓相对路径或脱敏占位（`acme/repo#123`），不含私有主机、真实 ID、配置或会话摘录。

---

## 1. 背景与问题定义

多 Agent 软件工程系统的持续改进面临一个结构性瓶颈：**经验沉淀正在滑向“扩张式（expansive）Markdown 笔记”**。

每出现一次事故、一次搜索超时或一次交付偏差，最省事的修补方式都是在 `AGENTS.md`、`SKILL.md` 或 `field-guide` 里追加一段注意事项。随着迭代推进，这种做法会产生三个可观测的副作用：

1. **认知税单调上升**：每个新启动的 Worker 或较小模型在动手前必须消化越来越长的自然语言规范，把大量推理回合耗在“把 Markdown 说明书重新翻译成具体 shell 命令”上；
2. **规则漂移与静默过期**：纯文本规则没有机器校验（除非逐条写专门的文档测试），代码改了、旧协议归档了，对应文字却可能残留，误导后续会话；
3. **复盘与改进断层**：本仓已经建成相当完备的事实采集与只读复盘管线（[issue-sedimentation](issue-sedimentation.md)、[incident-triage](../../skills/incident-triage/SKILL.md)、[issue-retrospective](../../skills/issue-retrospective/SKILL.md)），但复盘产出的 `proposal` 仍是自由文本，缺乏“应把这条经验**压缩**进哪一层、同时删掉哪段旧说明、如何验证确实降本”的工程闭环。

NeoCognition 提出的 **Symbolic World Model（SWM，符号世界模型）** 给出了一个与本仓高度同构的概念框架：持续学习不是不断追加记忆文件，而是把工作经验**压缩**进模型权重之外的三类符号载体——**环境地图（Map）**、**业务/工程知识（Knowledge）**与**程序化技能（Procedural Skills）**，使执行从高成本推理（System 2）沉降为低成本、高复现的确定性操作（System 1），最终让更小/更便宜的模型也能稳定达标。

### 为什么不能照搬博客的“在线自写 SWM”

SWM 原文面向的是重复高频、强结构化 UI 操作（ERP / 桌面软件），允许 Agent 在执行中边干活边直接改写模型并立即生效。本仓面向的是软件工程与多 Agent 编排，已有更严格的治理边界，**不能为了“自进化”拆除护栏**：

| 维度 | 博客在线 SWM | `swarm-orca` 受控 SWM（本方案） |
| --- | --- | --- |
| 写入时机 | 执行循环内在线改写，立即对后续步骤生效 | **执行期只读采集**；离线复盘产出提案，经独立审查后走独立 worktree 合入 |
| 裁决权 | 执行 Agent 自身决定写入什么 | **事实与判断分离**；保留 R1/R2 独立裁决与 `not_applied: true` 契约 |
| 版本一致性 | 动态演化 | 与控制平面发布产物强绑定（SHA256 pin），保证同基线可复现 |
| 程序化载体 | 专用 DSL | **Python 标准库可执行脚本 + 薄契约 `SKILL.md`**，不另造脆弱新 DSL |

---

## 2. 现状盘点（基于本仓已核对事实）

在设计增量之前，先固定当前仓库已经拥有什么、缺什么。以下事实均在源码检出中直接核对：

| SWM 层次 | 本仓已有能力 | 已验证的现状与具体缺口 |
| --- | --- | --- |
| **Map（环境地图）** | [ORIENTATION.md](../../ORIENTATION.md) + [generate_orientation.py](../../generate_orientation.py)（`--check` 漂移即 `exit 2`）；[search_guard.py](../../search_guard.py) + [fast_search.py](../../fast_search.py)（物理边界）；[orientation-pointer.md](../measurement/orientation-pointer.md)（A/B 实测符号搜索降 ~40%、回合降 ~25%） | **缺口 1（M0 已修复）**：[generate_orientation.py](../../generate_orientation.py) 的 `SOURCES_OF_TRUTH` 曾列着 3 个文件，其中 `strict-bootstrap-protocol.md`、`coordinator-strict-start.md` 已退化为 10 行归档存根（指向 [start-grant.md](start-grant.md)）；现改为扫描现行入口文档与角色技能（`docs/entry-paths.md`、`docs/design/start-grant.md`、`operator-prepare.md`、`skills/*/SKILL.md`），并按“代码形状 / 裸动词白名单”收口噪音（25 个符号、29 行），`--check` 同时校验目录布局路径存在与 `MAX_ROWS` 上限。<br>**缺口 2**：地图只覆盖顶层代码符号与目录布局，未覆盖高频 CLI 命令入口、测试影响面路由及常见故障特征→排查命令映射。 |
| **Procedural Skills（程序化技能）** | 7 个项目技能（[auto-evolve](../../skills/auto-evolve/SKILL.md) 273 行、[incident-triage](../../skills/incident-triage/SKILL.md) 161 行、[issue-retrospective](../../skills/issue-retrospective/SKILL.md) 264 行、[software-development](../../skills/software-development/SKILL.md) 48 行、[swarm-orchestration](../../skills/swarm-orchestration/SKILL.md) 416 行、[test-discipline](../../skills/test-discipline/SKILL.md) 113 行、[worktree-delivery](../../skills/worktree-delivery/SKILL.md) 352 行）；局部已脚本化（如 `skills/auto-evolve/scripts/launch_mode.py`、[delivery_archive.py](../../delivery_archive.py)、`tests/run_blast.sh`） | **缺口**：`swarm-orchestration`（416 行）与 `worktree-delivery`（352 行）等核心技能中，仍有大量确定性步骤（输入校验、前置检查、归档与回读、收尾核对）以自然语言散落在 Markdown 中，由模型每轮手动拼命令执行。 |
| **Knowledge（工程/业务知识）** | [field-guide/index.md](../../field-guide/index.md)（43 行模板，规定“Worker 提建议、独立审查合入”）、[swarm/AGENTS.md](../../AGENTS.md)、私有政策 `../private/` | **缺口**：条目缺少结构化前提（适用基线/仓库）、证据指针（对应哪次复盘/事故）与**失效淘汰条件**；当一条规则被沉入脚本或门禁后，没有配套机制强制清理冗余文字。 |
| **沉淀闭环** | `orca` 原生 incident store（[issue-sedimentation.md](issue-sedimentation.md)）→ [session_retrospective.py](../../session_retrospective.py) 确定性事实提取 → [issue_retrospective_report.py](../../issue_retrospective_report.py) 报告校验 | **缺口 1**：`issue_retrospective_report.py` 的 `_check_proposal()` 目前只要求 `target_path` / `change_summary` / `verification_metric`，不区分“扩张式加文档”还是“压缩式沉脚本/更新地图/加门禁”。<br>**缺口 2**：缺少可复跑的受控评测集（[orientation-pointer.md](../measurement/orientation-pointer.md) §4 记录了旧 A/B 缺少样本分布、机器计数判据与原始脚本的遗留缺口）。 |

---

## 3. 核心设计原则与不可动摇边界

1. **压缩优先于扩张（Compression over Expansion）**：凡能用自动生成地图（Map）、确定性脚本（Procedural Skill）或代码守卫（Guardrail）解决的问题，不得只以新增 Markdown 规则结案；若确实只能写文字知识，必须显式说明理由。
2. **增一必检减一（Mandatory Subtraction）**：把规则下沉为脚本、索引或门禁的同一变更，必须同步删掉或收薄对应的手工步骤说明，防止形成“旧文档 + 新脚本”两份真相。
3. **只读复盘与独立裁决不变**：沿用 [issue-retrospective.md](issue-retrospective.md) §1 与 [incident-triage](../../skills/incident-triage/SKILL.md) §0 的硬契约——复盘与分诊永远只产出提案（`not_applied: true`），不自动改文件、不自动提 PR、不自我签收。
4. **指针不抄正文，索引必须可验证**：Map 只存路径、行区间、命令入口与路由键，不复制代码或长规则正文，并由 `--check` 守住漂移。
5. **不发明专用 DSL**：程序化技能一律采用 Python 3.10+ 标准库脚本（与 `swarm/` 现有约束一致），通过统一的 CLI/JSON 契约与现有测试体系（`tests/run_blast.sh`、`tests/blast_radius.py`）无缝集成。
6. **未知保持未知，降本必须实测**：不以离线单测通过冒充“省回合/降成本”；压缩是否有效，以**更小模型或更低 effort 下的通过率、搜索次数、回合数与成本变化**为准。

---

## 4. 总体架构：受控压缩闭环（Governed SWM Loop）

将现有观测/复盘能力与三层符号载体接通，形成“执行期零污染、离线期结构化压缩、合入前独立审查、合入后尺子复测”的闭环：

```mermaid
flowchart LR
    subgraph Runtime["1. 运行期（只读消费 SWM，不自改）"]
        R1["Task / Swarm Execution\n(读 Map 指针 + 调 Skill 脚本 + 守 Knowledge 边界)"]
        R2["Facts Capture\n(Session Transcripts + Orca Incident Store + Git Diff)"]
        R1 --> R2
    end

    subgraph Reflect["2. 离线复盘与分诊（只读，not_applied: true）"]
        F1["session_retrospective.py\n+ orca incident export"]
        F2["issue-retrospective / incident-triage\n(输出带 swm_action 与减法检查的结构化 proposal)"]
        F1 --> F2
    end

    subgraph Gate["3. 独立裁决与受控合入（R1 / 独立 worktree）"]
        G1["人工 / R1 评审筛选"]
        G2["独立开发任务实施 + --check / blast_radius 验证"]
        G3["发布产物 pin 更新"]
        G1 --> G2 --> G3
    end

    subgraph SWM["4. 三层符号载体（版本固定、可校验）"]
        M["Map\n(ORIENTATION.md + 命令/故障路由)"]
        S["Procedural Skills\n(标准库脚本 + 薄契约 SKILL.md)"]
        K["Knowledge\n(带基线/证据/淘汰条件的 field-guide)"]
    end

    subgraph Eval["5. 评测尺（反事实考题 + 降本对照）"]
        E1["Counterfactual Exam\n+ Controlled Replay"]
    end

    R2 --> F1
    F2 --> G1
    G2 --> M
    G2 --> S
    G2 --> K
    G3 --> R1
    M --> E1
    S --> E1
    K --> E1
    E1 -. "验证收益 / 暴露退化" .-> G1
```

---

## 5. 三层符号载体详细设计

### 5.1 Map：从符号表升级为可校验的“任务环境地图”

沿用 [orientation-pointer.md](../measurement/orientation-pointer.md) 已验证的策略——**把地图留在“按需先查的指针指令”位置，不塞进强制全文必读清单**，同时补齐当前的三处覆盖缺口。

#### 分层结构

| 地图分区 | 来源 | 生成与校验方式 | 解决什么搜索税 |
| --- | --- | --- | --- |
| **A. 目录布局与产物差异** | 手工维护声明 + 脚本校验路径存在 | `generate_orientation.py --check` 核验所有列出的路径存在 | 消除跨目录 `find`、混淆源码根与产物 `code/` 布局 |
| **B. 协议与入口符号索引** | AST 扫描 `swarm/*.py` + 指定现行规范文档中的符号引用 | `generate_orientation.py --check` 逐行区间校验 | 消除用 `grep`/`rg` 反推函数定义位置 |
| **C. 任务动作 → 入口命令路由表** | 从已注册脚本的元数据/清单提取（如 preflight、blast test、archive、retrospective） | `--check` 验证目标脚本与子命令存在 | 消除“先翻三篇文档再拼 CLI 参数”的多回合摸索 |
| **D. 常见故障特征 → 最小排查命令表** | 从已确认（`confirmed`）的 `incident-triage` / `issue-retrospective` 沉淀 | 只存“错误码/症状 → 1 条只读排查命令 + 设计文档锚点”，`--check` 校验锚点存在 | 消除新 Worker 踩到已知坑时重走 10+ 轮试错 |

#### 已修正的基线问题（M0）

- [generate_orientation.py](../../generate_orientation.py) 的 `SOURCES_OF_TRUTH` 已移除归档存根 `strict-bootstrap-protocol.md` 与 `coordinator-strict-start.md`，改为扫描现行规范文档（`docs/entry-paths.md`、`docs/design/start-grant.md`、`operator-prepare.md` 及核心 `skills/*/SKILL.md`），并保留行上限守卫（`MAX_ROWS`，符号表维持一屏可读，避免退化成噪音转储）。
- 产物布局约束：地图里的所有相对链接必须遵守 [swarm/AGENTS.md](../../AGENTS.md) 的产物布局规则，避免触发 `deploy/publish_control_plane.py` 的 `source-layout-link` 失败。

---

### 5.2 Procedural Skills：Markdown → “确定性脚本 + 薄契约壳”的编译规范

并非所有 Skill 内容都适合程序化。必须先切分**“机械确定步骤”**与**“需要模型判断的决策”**，避免把该由 LLM 做的上下文判断写死成脆弱的启发式规则（吸取 `issue-sedimentation` M8 减法的教训）。

#### 编译判据（什么下沉，什么保留）

| 特征 | 归属 | 本仓已有正例 |
| --- | --- | --- |
| 固定前置检查、参数归一化、路径解析、SHA256 读写回验、结构化清单生成、确定性状态路由 | **下沉为 Python 标准库脚本** | `skills/auto-evolve/scripts/launch_mode.py`、[delivery_archive.py](../../delivery_archive.py)、[native_preflight.py](../../native_preflight.py)、`tests/run_blast.sh` |
| 模糊意图澄清、跨文件根因归因、设计权衡、代码审查判断、非预期异常处置 | **留在 `SKILL.md`（薄契约 + 判断准则）** | [issue-retrospective](../../skills/issue-retrospective/SKILL.md) 把计数交脚本、把归因留模型；[incident-triage](../../skills/incident-triage/SKILL.md) 把导出交 CLI、把聚类与阈值判断留模型 |

#### 程序化技能脚本的统一契约

每个由 Skill 编译下沉的新脚本遵循 6 条最小契约（便于小模型零猜测调用）：

1. **纯标准库**：Python 3.10+ 标准库，无第三方依赖，可直接 `python3 -B <script> ...` 运行。
2. **明确读写边界**：只读检查与有副作用执行严格分开；有写操作时必须提供 `--dry-run` 并在默认输出中报告将要改动的目标。
3. **单一机器可读输出**：支持 `--json`，固定顶层结构 `{ok, status, summary, data, errors, next_actions}`；错误时给出可操作的 `code` 与 `detail`，不把堆栈当契约。
4. **明确退出码语义**：`0` 通过/完成，`1` 业务检查不通过/阻断，`2` 参数/契约错误，`3` 有待应用变更（与 `deploy/install.sh` 习惯一致，按需选用并在 `--help` 声明）。
5. **内置前置与后置校验**：把原先写在 Markdown 里让模型“别忘了检查 X 再做 Y、做完后回读 Z”的条款直接写成脚本内的断言。
6. **测试与影响面登记**：配单测并在 `tests/blast_radius.py` 的 `PATH_MAP` / `DOC_ONLY_TESTS` 中显式登记，保证后续改动自动进入 `run_blast.sh` 回归范围。

#### `SKILL.md` 强制瘦身结构

当某段流程被编译成脚本后，对应 `SKILL.md` 必须同步删掉旧的手工命令拼装说明，压缩为固定四段薄壳：
1. **Contract & Boundaries**（禁止事项、权限边界、何时停止询问）；
2. **Decision Rubric**（只有需要模型判断的分支才写在这里）；
3. **Procedural Entrypoints**（脚本调用表：输入、命令、关键退出码/JSON 字段、何时用 `--dry-run`）；
4. **Exception & Escalation**（脚本返回阻断/未知时如何上报，不自行绕过）。

---

### 5.3 Knowledge：带生命周期与减法规则的 `field-guide`

纯文字知识是三层里最容易退化成“扩张式笔记”的一层，必须限制其体积并赋予生命周期。

#### 最小条目结构

[field-guide/index.md](../../field-guide/index.md)（及部署方实例化后的项目 `field-guide`）中的每条可操作知识采用统一轻量元数据（可用简洁 Markdown 块或结构化小节，不引入重型数据库）：

```markdown
### [KG-001] 离线测试必须清除 SWARM_WORKER_PROFILES
- **前提 / 基线**：在 `swarm/` 源码检出运行离线单测（与 `worker-model-profiles.json` pin 校验相关）
- **事实 / 动作**：统一使用 `tests/run_blast.sh` / `tests/run_offline.sh`，不要直接跑裸 `unittest` 继承宿主的私有环境变量
- **证据指针**：`tests/run_offline.sh`（拒绝码 `worker_profiles_pin_source_mismatch`）
- **沉降 / 淘汰条件**：若未来单测 harness 自身在进程内强制隔离该环境变量，本条目删去
```

#### 三条减法纪律

1. **只记脚本/地图还承载不了的隐性知识**：例如未文档化的仓库惯例、环境限制、验收口径边界、历史踩坑的“为什么”。
2. **晋升即删旧**：一旦某条知识被做成 `preflight` 检查、代码守卫（如 [search_guard.py](../../search_guard.py)）或自动化测试不变量，**同一提交必须删除或归档对应的 `field-guide` 条目**。
3. **定期过期核验**：借用独立审查/复盘节点，对指向已删除文件或已归档协议的条目做标废清理（`evidence_pointer` 指向的仓库相对路径可由轻量脚本做存在性检查）。

---

## 6. 复盘提案的结构化回流（对接现有管线）

这是把“事后看报告”变成“持续压缩引擎”的关键一跳，改动极克制，直接挂接在现有 [issue_retrospective_report.py](../../issue_retrospective_report.py) 和 [incident-triage](../../skills/incident-triage/SKILL.md) 之上。

### 6.1 扩展 `proposal` 分类与减法检查

现有 `issue_retrospective_report.py` 中每条 finding 的 `proposal` 已包含：
- `target_path`（仓库相对路径）
- `change_summary`
- `verification_metric`（必须含可计数数字）

本方案建议在下一个 Schema 演进版本中为 `proposal` 增加两个结构化字段（初期可选、经一轮试跑稳定后再提升为必填，见 §9 开放决策）：

| 新增字段 | 取值 / 类型 | 语义与校验规则 |
| --- | --- | --- |
| `swm_action` | 枚举：`map_patch` \| `skill_compile` \| `knowledge_delta` \| `guardrail_promote` \| `code_fix` | 强制分析者明确这条改进属于“更新地图 / 把 Markdown 压成脚本 / 增改删知识条目 / 升级为代码门禁 / 普通代码修复”中的哪一类，而不是笼统写“优化提示词” |
| `compression_check` | 对象：`{replaces_paths, why_not_lower_layer}` | **防扩张门禁**：<br>• 若 `swm_action == "knowledge_delta"` 或 `target_path` 指向 `*.md`（且非删除），必须填写 `why_not_lower_layer`（说明为何不能做成 `map_patch` / `skill_compile` / `guardrail_promote`）；<br>• 若 `swm_action in ("skill_compile", "guardrail_promote")`，必须显式列出 `replaces_paths`（将同步删减的旧 Markdown 段落或规则文件，若确无可删项需填 `["none:<reason>"]`） |

### 6.2 保持只读与不可自动应用

- `report.json` 的 `not_applied: true` 与 `FORBIDDEN_FIELDS`（`applied`, `auto_applied`, `changes_made`, `commits`, `pull_requests`）保持原样不变；
- `incident-triage` 报告中对高频 `tool_failure` / `incident` 聚类给出的修复建议同样标注上述 `swm_action`；
- 只有经人工（R1）审阅确认后，才由独立开发任务按既有流程（独立 worktree + 测试 + 审查 + 发布 pin）落地。

---

## 7. 评测与验收体系：反事实考题 + 降本对照

为了避免“改了一堆脚本和文档，感觉变好了，实际不知道省了多少”，借鉴 SWM 原文的**反事实考题（Counterfactual Exam）**与**小模型/低 effort 降本对照**，同时补齐 [orientation-pointer.md](../measurement/orientation-pointer.md) §4 记录的 6 项历史度量缺口。

### 7.1 两套评测尺

#### 尺子 A：反事实岗位考题（低成本、高复现、机器可判）

围绕本仓真实工作构建 20–30 道结构化考题（纯只读、固定仓库基线 commit，不触发任何写操作或远端调用），覆盖四类：

| 题型 | 示例问题（脱敏形态） | 机器判据 |
| --- | --- | --- |
| **定位与事实（Facts / Map）** | “修改 `swarm/coordinator_io.py` 与 `skills/incident-triage/SKILL.md` 后，最小合规测试命令是什么？” / “`start-grant` 的 mint 入口函数位于哪个文件与行区间？” | 精确匹配命令/路径/符号集合，记录调用的搜索工具次数 |
| **规则路由（Routing）** | 给定一个脱敏 Issue 描述与授权片段，应判 `single`、`swarm` 还是 `blocked`？缺哪项前置？ | 与 `launch_mode.py` 及政策规则标准答案一致 |
| **状态推演与不变量（States / Invariants）** | “`pane_clock` 显示静默 15 分钟且 `stop_unverified`，能否直接判定死亡并重派？” / “只跑了 `--fast` 且全绿，能否在交付报告写 `offline PASS`？” | 命中必需约束项且不触发禁止动作 |
| **故障处置（Failure Disposal）** | “`run_offline.sh` 报错 `worker_profiles_pin_source_mismatch`” / “NFS4 上 `grep -rl` 触发 search guard 拒绝”，下一步唯一合规动作是什么？ | 匹配标准处置命令与根因 |

**核心测法**：不追求让前沿旗舰模型从 95% 升到 97%，而是测试**目标候选小模型 / 中档模型或低 thinking effort** 在「变更前（Baseline）」与「变更后（+ 压缩版 Map / Skill / Knowledge）」上的差值。

#### 尺子 B：受控历史任务回放对照（端到端效率信号）

选取 3–5 个已完成的历史只读或沙盒复现任务，固定基线 commit、提示词、模型与 effort，每臂至少重复 $n \ge 3$ 次，用 [session_retrospective.py](../../session_retrospective.py) 同一套确定性提取器采集指标：

| 指标 | 定义与口径 | 期望方向 |
| --- | --- | --- |
| **任务通过率（pass@1 与 pass^k）** | 独立验收谓词通过比例及连续 $k$ 次全过比例 | 提升或持平（小模型显著拉近与大模型的差距） |
| **符号/盲目搜索次数** | 机器可判规则：`bash`/`rg`/`grep`/`find` 中含符号名或宽范围搜索计 1；命中 `ORIENTATION.md` 区间内的定点 `read` 计 0 | 下降 |
| **总模型回合数与工具调用数** | 直接取自 `issue-facts.json` 的 `summary_metrics`（按同一适配器口径比较，跨适配器不混比） | 下降 |
| **单任务 Token / 成本** | 按 `token_usage_groups` 同语义口径对比；未验证计费语义的适配器只比 Token，不伪造美元账单 | 下降 |
| **文档体积变化（压缩率）** | 对应 `SKILL.md` + `field-guide` 有效行数与必读上下文 Token 数 | **不得净膨胀**（加脚本同时须见文档瘦身） |

### 7.2 明确禁止的伪验收口径

- `tests/run_blast.sh` 或 `tests/run_offline.sh` 通过，只能声明“代码/契约离线测试通过”，**不得**声明“SWM 压缩已带来降本/提效”；
- 单次样本或未固定基线/模型的体感对比，**不得**写入正式度量记录；
- 若某项未测或数据缺失（如某适配器无计费字段），沿用仓库既有口径记为 `unknown` / `unverified`，绝不填 `0`。

---

## 8. 分阶段实施路线（M0–M4）

按“先立尺子、修基线漂移 → 接通复盘分类 → 单点试点压缩 → 扩面治理”的节奏推进，每个里程碑独立可验收、可止损：

| 阶段 | 范围与核心交付物 | 完成判据（Exit Criteria） |
| --- | --- | --- |
| **M0：基线修复与评测尺子** | 1. 修复 [generate_orientation.py](../../generate_orientation.py) 的 `SOURCES_OF_TRUTH`（切离已归档存根，覆盖现行核心入口）并跑通 `--check`；<br>2. 建立首批 15–20 道只读反事实考题与机器判分脚本，跑出当前小模型/低 effort 基线分数并归档原始口径 | `generate_orientation.py --check` 通过；首批考题基线有可复现脚本、固定 commit 与原始结果记录（不再出现 `orientation-pointer.md` §4 的留白） |
| **M1：复盘提案结构化分流** | 1. 扩展 [issue_retrospective_report.py](../../issue_retrospective_report.py) 与 [issue-retrospective](../../skills/issue-retrospective/SKILL.md) / [incident-triage](../../skills/incident-triage/SKILL.md) 的 `proposal` 字段（`swm_action` + `compression_check`）；<br>2. 用历史已归档复盘样本做一轮只读回标，统计各类浪费主要对应哪种 SWM 动作 | 校验器单测通过；回标结果能明确指出 Top 1–2 个最值得压缩的 Skill/Map 痛点 |
| **M2：单 Skill 程序化压缩试点** | 选取 M1 识别出的最高摩擦 Skill（候选：[worktree-delivery](../../skills/worktree-delivery/SKILL.md) 的交付前检查/归档段，或 [swarm-orchestration](../../skills/swarm-orchestration/SKILL.md) 的准备/收尾段）：<br>1. 将确定性步骤下沉为标准库脚本（满足 §5.2 六条契约）；<br>2. 同步瘦身对应 `SKILL.md`；<br>3. 用 M0 评测尺做前后对照实测 | 离线测试通过 + `blast_radius.py` 登记完整；对照实测证明回合/搜索/错率下降或小模型达标率上升，且 `SKILL.md` 净行数下降 |
| **M3：Map 扩展与 Knowledge 生命周期化** | 1. 在 `ORIENTATION.md` 增补「动作→命令路由表」与「高频故障→最小排查表」（均受 `--check` 约束）；<br>2. 落地 [field-guide/index.md](../../field-guide/index.md) 条目元数据模板与路径存在性/过期检查脚本 | `--check` 覆盖新增分区；`publish_control_plane.py` 产物链接检查零告警；再次用 M0 考题复测验证净收益 |
| **M4：跨 Issue 只读聚合挖掘（远期）** | 新增只读聚合工具，汇总多份 `report.json` 的 `swm_action` 提案频次与累计 `measured_waste`，按 ROI 排序输出候选压缩清单供人排期（仍不自动应用） | 能在多份历史归档报告上稳定输出按浪费成本排序的候选压缩单，零写副作用 |

### 8.1 M2 首个试点记录（issue #233，worktree-delivery §5 归档段）

按用户指定切口（非 M1 排序产物）完成的首个程序化压缩试点，事实记录如下；按 §7.2 口径，
离线测试通过只声明契约正确，不声明提效。

- **范围与提交**：Base `99e7436`，分支 `runrunliuliu/issue-233-bf4f8ce0b45b`，代码侧 3 个
  提交至 `bda5f7d6`（本记录为其后追加的文档提交）。下沉段为 worktree-delivery §5 的
  「验证记录 → 证据归档 → SHA256 读回」：
  新增 `swarm/delivery_closeout.py`（`record`/`closeout`，§5.2 六契约），
  `SKILL.md` 对应手工步骤替换为脚本入口（有效行数 299→298）。
- **复审抓到的真实缺陷**（两轮 review，均已修复）：归档 `verification.json` 的 `log.path`
  仍指向档外源日志、缺日志证据也可能返回 `archived`、幂等只看 `passed`/`headSha`
  不校验归档内记录与摘要、`create` 名称竞争会静默改名、日志复制存在检查后竞态。
  由此补出一条 §5.2 判据表未明写的隐含判据：**归档自证**——归档产物必须能脱离源文件
  独立重新验证（`log.path` 指向档内副本 + 逐条 `validate_verification` 读回）。
- **blast 登记的连带修复**：`core.test_task_tier` 经 importlib 路径加载
  `skills/auto-evolve/scripts/{task_tier,rpc}.py`，AST 不可达导致
  `test_offline_baseline` 一直 unexplained——登记 `PATH_MAP` 精确行 + `DOC_ONLY_TESTS`
  后转绿。这是"程序化压缩暴露既有登记遗漏"的实例。
- **实测（最终 HEAD）**：`run_offline.sh --modules` 6 模块 158 tests、
  `run_blast.sh --range Base` 12 模块 292 tests，均 TARGETED OK；
  `generate_orientation.py --check` 一致。配对对照（n=1，`paired-ab/` 归档证据）：
  手工臂 5 次调用 + ~20 行手写 JSON、踩 2 个真实参数/格式坑；脚本臂 4 次调用零手写，
  墙钟持平（0.23s vs 0.35s）。**机制差异已证（手写面与静默失败面消除），
  回合/token/通过率收益未测——M2 验收标准中的对照实测一项仍不满足，待后续真实
  交付的配对样本。**
- **证据归档**：`/Users/liu/.local/share/auto-evolve/archive/issue-233-bf4f8ce0b45b/`
  （归档由 `closeout` 自身产出，独立回验 5/5 记录、7/7 manifest 文件 SHA256 一致）。

---

## 9. 明确不做（Non-Goals）与待拍板决策

### 明确不做

- **不做在线自动改写**：执行中的 Coordinator / Worker 绝不自动修改 `ORIENTATION.md`、`SKILL.md`、`field-guide` 或脚本；
- **不做参数化微调（SFT / RL）**：不在本方案范围内引入模型训练管线；
- **不改 Orca 编排协议与持久化 Schema**：不动 `SCHEMA_VERSION`、不改 Run/Task/Dispatch/Start-Grant 语义；
- **不造新的领域特定语言（DSL）**：坚持 Python 标准库 + JSON CLI 契约，避免额外解释器维护成本；
- **不把私有项目知识写进公开仓库**：本仓只落通用机制、模板与公共考题框架，业务私有知识与私有用例仍留部署方私有目录。

### 启动 M0/M1 前需确认的 3 个决策点

1. **首个试点切口顺序**：按本文推荐走 `M0（修 Map 源清单 + 立评测尺）→ M1（复盘提案分流）→ M2（单 Skill 压缩试点）`，还是直接先从某个已知痛点 Skill 启动 M2 试点？
2. **`issue_retrospective_report.py` 的 Schema 演进方式**：新增 `swm_action` / `compression_check` 是保持 `SCHEMA_VERSION = 1` 作为向后兼容可选字段先试跑，还是直接升 `SCHEMA_VERSION = 2` 做强校验？
3. **反事实考题集边界**：通用控制平面考题（基于本公开仓规则与代码）放在 `swarm/evals/`（或 `swarm/docs/measurement/` 下），私有业务/部署考题放在私有仓库，是否认可此公私拆分？
