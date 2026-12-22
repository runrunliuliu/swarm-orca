# Issue 级事后 Session 深度复盘 Agent（`issue-retrospective`）设计方案

状态：**M1 S1/S2、M2、M3 已实现**。M1 S1：`session_retrospective.py`（`trae` / `pi` / `codex-ark` 三适配器、完整性门禁、工具归一化、Token 分组、异常切片指针）+ `tests/core/test_session_retrospective.py`。M2：`skills/issue-retrospective/{SKILL.md,method.md,report-template.md}`（`method.md` 由独立 `agy` 评审 Agent 依真实样本起草、人工拍板两个判断后并入）+ `issue_retrospective_report.py`（`report.json` 校验器：数字必须照抄 facts、证据指针必须解析到会话与 sha、finding 四要素齐全、`not_applied` 必须为真）+ `tests/core/test_issue_retrospective_report.py`，并已登记 `tests/blast_radius.py` 的 `DOC_ONLY_TESTS` / `PATH_MAP`。M1 S2（`agy` 薄适配）已完成：`parse_agy` 读 `brain/<conv-id>/.system_generated/logs/transcript.jsonl`，按 `truncated_fields` 行号从 `transcript_full.jsonl` 回补，workspace 只经 `history.jsonl` 的 `conversationId` 绑定，绑不上就 `cwd: null` + `workspace_unbound`，无绑定的会话计为 `sessions_unbound` 而不是静默丢弃；token 记 `counter_semantics: "unverified"`，工具无退出码 → 走 `blind_rules`。M3 试跑（#92）暴露的覆盖口径缺口已补：完整性门禁增加覆盖窗口校验（§5.1 第 6 条），提交时间落在全部被采纳会话窗口之外时产出 `git_activity_outside_sessions` 独立 gap；`issue_closed_at` 由调用方只读查询传入并记录；`summary_metrics.turn_semantics_by_agent` 标注轮次口径，跨适配器不比较。**M3 已完成**：四处入口登记在位（根 `AGENTS.md`、`swarm/AGENTS.md`、`swarm/README.md`、`docs/entry-paths.md`）；首次真实试跑（#92）在私有归档产出 `issue-facts.json` / `report.json` / `report.md` / `manifest.txt`，校验器 `exit 0`、只读重读重算 SHA256 全部匹配（记录见 #100 评论；产物与被复盘 worktree 的会话数据不在本仓）。试跑暴露的两个机制缺口已修（#110 覆盖窗口、#111 覆盖型/越权类 finding 无秒数），并补了 `blind_symbol_search` / `unnecessary_full_suite` 两条切片规则。`abandoned_file_edits` 已实现（编辑目标路径 + 只读 `base..HEAD` diff 名单比对，三态口径见 §5.2）；`workspace_trust_stall` 经查证 transcript 中不存在可核验的证据形状，降级为 `completeness.unidentifiable_rules` 声明的「无法识别」，不再是「未实现」。跨 Issue 聚合与长期趋势不在本设计范围。
**§9 是 2026-12-01 的方案讨论稿**（每小时定时接入与客户端呈现）：未实现，不授权创建/启用 automation、
不授权启动 Agent 或任何部署动作，也不改变 §0 的只读边界。

本文定义针对单个已结束 Issue 的跨 Agent 会话事后复盘架构、四类 Agent（`pi` / `codex-ark` / `trae` / `agy`）Transcript 归一化契约、确定性指标与异常切片规则，以及只读复盘报告 Schema。本文不授权启动 Agent、不改变现有启动或验收门禁、不授权自动修改代码或提示词；文中示例数据均为脱敏占位（`acme/repo#123`），不含真实主机、会话 ID、路径或用量。

§4.1 与 §4.2 的落盘路径、字段与量级已在单台开发主机上**实测核对（2026-11-30）**：方法是对四类各取最新文件做定点 `stat`/`head` 与逐行 `type`/`payload.type` 直方图、再按目录项计数取量级，没有递归扫描用户目录。标注「实测」的结论才有这个凭据，其余仍是设计意图。

---

## 1. 背景与设计边界

当前仓库已有两块相关拼图，但尚未覆盖**单次任务全链路的事后深度复盘**：

1. [incident-triage](../../skills/incident-triage/SKILL.md)：面向宿主级异常表（`incident`、`pane_clock`、`tool_failure`）做跨窗口聚类与定级提议，不深入单个任务的完整推理轨迹与代码变更性价比。
2. [orientation-pointer 度量记录](../measurement/orientation-pointer.md)：证明了通过分析 Transcript 中的工具调用结构（如符号搜索占比 52%–70%），可以精准定位提示词与索引机制的效率杠杆，但当时依赖人工计数与仓外脚本。

`issue-retrospective` 的目标是把这种分析能力制度化，面向每一个已结束的独立任务挖掘两类核心价值：
- **发现当前 Swarm 系统的缺陷**：控制平面/工具 Bug、协议门禁摩擦（Protocol Friction）、异构 Agent 适配缺口、状态同步延迟与可观测性盲区。
- **挖掘系统运行效率提升点**：定位与搜索税（Orientation Tax）、Swarm 拆分性价比（ROI）、反复试错返工循环（Thrashing）以及冗余测试开销。

### 核心契约（对齐 M8 原则）

- **只读不写**：输入全部来自已结束任务的只读快照（Worktree 元数据、Git 提交历史、Session Transcripts、Orca 编排账本与 Incident 导出）。唯一允许写入的是归档复盘报告（`report.md` + `report.json`）。
- **事实与判断分离**：Python 标准库提取器负责跨 Agent 格式归一化、完整性校验、确定性计数与异常切片定位（Facts）；分析 Agent Skill 负责结合 Issue 目标做根因归因与改进提议（Judgement）。
- **未知绝不记为 0**：缺失的 Transcript、截断且无法回补的窗口、确实没有用量字段的记录必须原样记为 `partial` 或 `null`（`unknown`），严禁折算为 `0` 次错误或 `0` Token。**实测四类 Agent 都自带用量字段**（见 §4.1），所以 `null` 只该出现在缺失或语义未验证被显式标注的地方，不能当默认值。
- **绝不自动应用（No Auto-Apply）**：所有产出的代码修复候选、Skill 提示词调整、`ORIENTATION.md` 增补建议均只写入报告，附带证据指针与可验证指标，由人工（R1）审阅确认后再立项执行。

---

## 2. 为什么以“单个 Issue（独立修改任务）”为复盘单元？

按照 [以任务为中心的工作区设计](task-workspaces.md)，隔离单位和选路起点都是**独立修改任务**，而非单个 Terminal 或单个进程。按单个已结束 Issue 组织复盘，具备天然闭环的三要素：

1. **明确的初始意图与决策基线（Intent）**：包含 Issue 原始需求、由 [auto-evolve](../../skills/auto-evolve/SKILL.md) `launch_mode.py` 给出的事前启动形态判定（`single` vs `swarm`）、固定基线 `pinnedSha` 以及验收约束。
2. **完整的异构会话拓扑树（Session Tree）**：
   - `single` 形态：1 个主任务 worktree + 1～N 段续接的 Agent Session。
   - `swarm` 形态：1 个 Coordinator Session + N 个异构 Worker Dispatches（例如 Coordinator 使用 `trae` 或 `pi`，Worker 混用 `trae`、`codex-ark`、`pi`、`agy`，见 [worker-model-profiles.json](../../worker-model-profiles.json)）。
3. **客观的最终交付结果（Outcome）**：最终合入或提交的 `git diff <pinnedSha>..HEAD` 与测试回执。只有把**最终净产出的有效代码变更**与**全过程消耗的回合数、墙钟时间、工具调用及返工量**对照，才能客观评估系统效率。

---

## 3. 总体架构：三层流水线（Adapters → Extractor → Analyst）

直接让分析模型通读完整的原始 JSONL Transcript（常达数十 MB 的工具输出）会导致严重的上下文稀释与计数幻觉。系统拆分为确定性预处理与按指针精读两步：

```mermaid
flowchart LR
    subgraph Adapters["1. 多 Agent Transcript 适配层"]
        A1["pi\n(~/.pi/agent/sessions/<cwd-slug>/*.jsonl)"]
        A2["codex-ark\n(~/.codex-ark/sessions/YYYY/MM/DD/rollout-*.jsonl)"]
        A3["trae\n(~/.trae/cli/sessions/YYYY/MM/DD/rollout-*.jsonl)"]
        A4["agy (Antigravity)\n(brain/<id>/.system_generated/logs/transcript.jsonl)"]
    end

    subgraph Extractor["2. 确定性提取器 (session_retrospective.py)"]
        B0["Canonical Turn Timeline\n(统一 Turn / ToolCall / Usage 事件流)"]
        B1["Completeness Gate\n(校验链完整性与缺失项)"]
        B2["Metrics & Waterfall\n(回合/搜索/测试/空闲耗时计算)"]
        B3["Anomaly Slicer\n(高嫌异常回合提取 + SHA256 行指针)"]
    end

    subgraph Analyst["3. 复盘分析 Agent (SKILL.md)"]
        C1["按指针精读高嫌切片\n(不读全量日志)"]
        C2["五大维度归因\n(系统缺陷 + 效率瓶颈)"]
        C3["生成带证据链报告\n(report.md + report.json)"]
    end

    Adapters --> B0
    B0 --> B1 --> B2 --> B3
    Extractor -- "issue-facts.json" --> Analyst
    C1 --> C2 --> C3
```

---

## 4. 多 Agent（`pi` / `codex-ark` / `trae` / `agy`）归一化适配设计

四类目标 Agent 的会话落盘路径、事件 Schema、工具调用表达与 Token 记账语义互不相同。提取器通过四个只读 Adapter 将原始记录统一转换为 `NormalizedSession` 与 `NormalizedTurn` 序列。

**范围**：当前 Swarm Worker 的 `agent` 取值为 `trae` / `pi` / `codex-ark` / `codebuddy`（`swarm/coordinator_worker_profiles.py`），本复盘设计现已支持前三类及 `codebuddy`（#355 以 `codebuddy-jsonl-v1` 适配器接入）；`agy` 不在其中——它是人驱动会话的来源，作用域等同于 Coordinator 自己的会话。故 M1 以三类 Worker Agent 为准，`agy` 适配排在后面（见 §8）。四类里只有 `codex-ark` 与 `trae` 共用同一套 envelope，但它们不是同一家：`trae` 是 `codex-ark` 的 fork（`originator=traex-tui`）。

### 4.1 四类 Agent 的 Transcript 解析契约对比

| 维度 | `pi` | `codex-ark` | `trae` | `agy`（Antigravity） |
| :--- | :--- | :--- | :--- | :--- |
| **默认存储根路径**（实测） | `$PI_CODING_AGENT_DIR` 或 `~/.pi/agent/sessions/`；变量可指向 `<home>`、`<home>/agent` 或 `.../sessions`，Orca 侧按叶子名归一（`session-scanner-values.ts` 的 `normalizeAgentSessionsDir`）。实际按 cwd 分目录：`<root>/--<cwd 的分隔符换成短横>--/<ISO 时间戳>_<session-id>.jsonl`，无日期分层 | `$CODEX_ARK_HOME`（Orca 侧的 install-root 指针；launcher 自己不读该变量）或 `~/.codex-ark`，会话在 `<ark home>/sessions/YYYY/MM/DD/rollout-<时间戳>-<id>.jsonl`，索引 `<ark home>/session_index.jsonl`；与 Codex JSONL 同构但 wrapper 独立持有 `CODEX_HOME`，见 `orca/src/main/codex-ark/workspace-trust.ts` | `~/.trae/cli/sessions/YYYY/MM/DD/rollout-<时间戳>-<id>.jsonl`，同名 `.artifacts/{tool-results,background-tasks}` 放大块输出；`~/.trae/cli/{session_index,history}.jsonl` 是索引。**实测不是** `log_root/*.jsonl`，也不是 `~/.trae/tasks/<id>/<n>.json`（后者是数百字节的步骤文件）；[trae_exec_capture.py](../../trae_exec_capture.py) 产出的是它自己的 stdout/stderr 私有流，不是 transcript | `~/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript.jsonl`（按需回退同目录 `transcript_full.jsonl`）；`~/.gemini/antigravity-cli/{history.jsonl,conversations/<conv-id>.db}` 提供工作区与摘要 |
| **可复用的仓库现有逻辑** | [pi_transcript.py](../../pi_transcript.py) | [swarm_ledger/codex.py](../../swarm_ledger/codex.py) 及 `orca/src/main/ai-vault/session-scanner-codex-parser.ts` 口径 | [swarm_ledger/trae_jsonl.py](../../swarm_ledger/trae_jsonl.py)、[trae_tui.py](../../trae_tui.py) | 对齐 `orca/src/main/ai-vault/session-scanner-antigravity-parser.ts` 与 `session-scanner-antigravity-history.ts` 口径 |
| **身份与工作区绑定** | 首行 `type=="session"` 的 `id`（UUID）、`cwd`、`version>=3`；强校验 `id/parentId` 单链与字节前缀 SHA256 | `type=="session_meta"` 的 `payload.id`（**本 rollout 自己的线程，作会话主键**）、`payload.cwd`、`payload.runtime_workspace_roots`、`payload.git`；子会话的 `payload.session_id` 存的是**父线程**（实测两者不同，用 `session_id` 当主键会让父子共享一个身份），非用户线程由 `thread_source` 与 `source` 外层 tag（`subagent` / `internal`）判定，父子 join 键是 `source.subagent.thread_spawn.parent_thread_id`，不是一个布尔 `nonUserOrigin`（口径见 `orca/src/main/ai-vault/session-scanner-codex-non-user-origin.ts`）。**复盘必须保留子会话/Worker 会话**，不能像 AI Vault 列表那样早停丢弃 | `type=="session_meta"` 的 `payload.id`（本 rollout 自己的线程，作会话主键）、`payload.session_id`（子会话时是父线程）、`payload.cwd`/`runtime_workspace_roots`、`originator=="traex-tui"`；子会话以 `thread_source=="subagent"` 与 `payload.source.subagent.thread_spawn.{parent_thread_id,depth,agent_nickname,agent_path}` 表达，与 Codex 系同构，parentage 解析可共用一套 | 从规范路径提取 `<conv-id>`；工作区优先由显式归档清单或关联 worktree 指定，其次 `history.jsonl` 的 `conversationId` 精确 join（实测新记录带该字段），老记录才用首条 `<USER_REQUEST>` 与 `history.jsonl` 的 2 s 窗口唯一匹配；歧义保持 `cwd: null` |
| **Turn 边界与模型设置** | `role=="user"` 锚定 Turn 起点；`role=="assistant"` 提取 `model`、`provider`、`thinkingLevel` 与工具调用 | `turn_context`（提取 `cwd`、`model`）配合 `response_item` 或 `event_msg`（兼容 `paginated` 模式的 `item_completed`） | `event_msg`（`task_started`, `turn_id`）→ `turn_context` → `event_msg`（`task_complete`, `duration_ms`） | `source in ("USER_EXPLICIT","USER")` 且 `type in ("USER_INPUT","REQUEST")` 锚定用户请求（剥离 `<USER_REQUEST>` 外壳）；每个 `type=="PLANNER_RESPONSE"` 记为一个推理步（含 `thinking`、`tool_calls`、`status`、`created_at`） |
| **Token 用量提取**（实测） | 每条 `role=="assistant"` 的 `message` 自带 `usage{input,output,cacheRead,cacheWrite,reasoning,totalTokens,cost}`：token 记 `known: true`，总量取 `totalTokens`（已含 input+output+cacheRead，**不要再加 reasoning**），`cost.totalFromProvider==false` 表示成本是估算，另记 `cost_known: false`，不得当账单。只有缺 `usage` 的消息才记 `null` | 解析 `event_msg`（`type=="token_count"`）的 `total_token_usage` / `last_token_usage`，复用 `codex.resolve()` 处理累加基线与回退警告；同一用量还会以 `token_usage_record` 镜像出现，只取一组累加并在报告里写明来源，镜像不得二次计入 | 三层字段并存：`payload.usage` 是**本响应增量**，`turn_token_usage` / `thread_token_usage` 是**累积**，`per_model_token_usage.entries[].usage` 是**按模型的累积**。取最后一个 `thread_token_usage` 快照（或对 `payload.usage` 求和，实测两者相等），**禁止跨记录累加 `entries[].usage` 或 `total_token_usage`**——实测同一 200 s 会话会从 762,482 虚报成 5,794,089（≈7.6×）。保留 `counter_semantics: "cumulative_thread_snapshot"` | 实测 `PLANNER_RESPONSE` 自带 `input_tokens` / `output_tokens` / `cache_read_tokens`，按步累加即可，**不是“无计数器”**；但计费语义未验证，记 `known: true, counter_semantics: "unverified"`，且不与 Codex 系口径直接相加；缺字段的步记 `null` |
| **截断与大字段回补** | 单行完整 JSON | 单行完整 JSON | JSONL 本身完整，但大块输出同时可能落在 `<同名>.artifacts/tool-results`；记录带 `_trae_batch{start,index,len}` 包装，解析器不得假设顶层只有 `type`/`payload`。Exec Capture 的 `CaptureStatus` 与私有流文件只作补充证据 | **特有双文件机制**：先扫紧凑版 `transcript.jsonl`；当某步存在非空 `truncated_fields`（如 `["thinking", "tool_calls"]`）且命中异常切片规则时，按对应行号从 `transcript_full.jsonl` 精确回读完整内容 |

### 4.2 落盘位置实测与提取器分片约束（2026-11-30）

实测方法：四类各取最新的 1–2 个文件做定点 `stat`/`head` 与逐行 `type`/`payload.type` 直方图，再按目录项计数取量级；不递归扫描用户目录，也不逐行解析全部历史会话。

| Agent | 一台开发主机上的量级 | 目录分层 | 预筛键 |
| :--- | :--- | :--- | :--- |
| `pi` | ≈529 个 rollout / ≈440 MB | 83 个 cwd 目录，无日期层 | 目录 slug 反解 cwd，再用首行 `cwd` 复核 |
| `codex-ark` | ≈385 个 rollout / ≈2.2 GB | 39 个日目录 | `session_meta.payload.cwd` / `runtime_workspace_roots` |
| `trae` | ≈326 个 rollout / ≈1.2 GB | 30 个日目录 | 同上（`payload.cwd` / `runtime_workspace_roots`） |
| `agy` | 本机 3 个 conv | `brain/<conv-id>` | `history.jsonl` 的 `conversationId` / `workspace` |

合计约 1240 个 rollout、约 3.8 GB。由此得到三条硬约束：

1. **先预筛再解析**：不得对全部 rollout 逐行解析。先按上表预筛键收敛到本 Issue 关联的工作区（`pinnedSha` 对应的 worktree 路径），再流式读取（`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`）并对稳定字节前缀算 SHA256。
2. **同构不等于同一家**：`codex-ark` 与 `trae` 共用 `{timestamp, ordinal, type, payload}` envelope，但 `trae` 多 `_trae_batch`、token 分组是驼峰 `per_model_token_usage`；解析器必须按 `agent` 分派，不做“看到 `payload` 就按 Codex 解”的猜测。
3. **大输出可能不在 JSONL 里**：`trae` 的 `.artifacts/tool-results` 与内联 `function_call_output.output` 并存；证据指针仍以 JSONL 行区间为准，artifacts 只作补充，读不到时记 `partial`。

跨主机边界沿用 [agent session 归档设计](agent-session-archive-b.md)：会话落在执行主机本地，归档（B 方案）未覆盖的主机只能做本机复盘，报告必须记 `partial`，不能假装完整。

### 4.3 跨 Agent 工具调用语义分类（Canonical Tool Taxonomy）

不同 Agent 的工具命名差异很大（例如 `agy` 有专用 `read_file` / `edit_file` / `run_command`，而 `codex-ark` / `pi` / `trae` 大量通过 `bash` / `exec_command` 执行搜索、读文件与跑测试）。为使效率指标跨 Agent 可比，适配层对每次工具调用做**两级归一化**，映射到 6 个标准类别（`canonical_kind`）。

**名字匹配大小写不敏感**：`pi` / `codex-ark` 用小写（`bash` / `read` / `edit`），`traex-tui` 用 Claude 风格首字母大写（`Bash` / `Read` / `Agent`）。实测一次大小写敏感的实现把该会话 20/20 次调用全判成 `exec_other`，`orchestration` 成本整段归零。

| `canonical_kind` | 一级映射：原生专用工具名（跨四类 Agent） | 二级映射：当工具为 Shell 执行器（`run_command` / `bash` / `exec_command`）时的命令首词/参数解析 |
| :--- | :--- | :--- |
| **`search`** | `grep`, `rg`, `find_by_name`, `glob`, `fast_search`, `search_web` | 拆解管道与 `cd` 前缀后，主命令为 `grep`, `rg`, `git grep`, `find`, `fd`, `ag`, `fast_search.py` |
| **`read`** | `read_file`, `view_file`, `read`, `cat` | 主命令为 `cat`, `sed -n`, `head`, `tail`, `nl`, `git show`, `git diff`, `git status`, `git log` |
| **`edit`** | `edit_file`, `write_file`, `apply_patch`, `multi_edit`, `replace`, `write` | 含文件写入重定向、`git apply`、`git checkout --`、`git restore`、`git revert` 或内联修改脚本。**只认真实写文件的重定向**：`2>&1`、`>&2`、`\| tail` 是管道不是写入（实测把它们当写入，会把一个零文件写入的交付会话判成 8 次 `edit`）；写归档、`/tmp` 或证据目录的也不算代码改动，Churn Ratio 只统计仓库内路径 |
| **`test`** | 专用测试运行工具（若有） | 命令命中 `tests/run_blast.sh`, `tests/run_offline.sh`, `-m unittest`, `-m pytest`, `pytest`, `vitest`, `pnpm test` |
| **`orchestration`** | `invoke_subagent`, `send_message`, `swarm`, `manage_task`, `manage_subagents`, `run_workflow`，以及 `Agent` / `Task` 这类派生子代理的工具（`traex-tui` 实测就叫 `Agent`） | 命令命中 `orca orchestration`, `coordinator_launch.py`, `start-grant-mint`, `rpc.py`, `orca worktree`, `orca terminal`, `orca incident`，以及**交付类远端 mutation**：`git push` / `git fetch` / `gh pr` / `gh issue`。把 `gh pr merge` 归成 `edit` 会让交付会话的返工指标完全失真 |
| **`exec_other`** | `ask_question`, `schedule` 及其他未归类工具 | 环境检查（`readlink -f`, `findmnt`, `stat`, `sha256sum`）、构建编译及其他命令 |

记录通道不止 `function_call`：实测语料里 `codex-ark` / `trae` 还有 `custom_tool_call`（4180 条）/ `custom_tool_call_output`（4179 条）/ `agent_message`（46 条）。前两者的 `input` 是脚本，**内层 `tools.<Name>(...)` 才是真正的工具调用**（`exec_command` / `apply_patch` / `SendMessage`），一个脚本可含多次调用，按内层计数；`agent_message` 是 agent 间消息，归 `orchestration`。只读 `function_call` 会把这类活动静默丢掉。

---

## 5. 第一阶段：确定性事实提取器（`session_retrospective.py`）

提取器为纯 Python 标准库 CLI，输入指定 Issue 的关联工作区与会话路径清单，输出结构化的 `issue-facts.json`：

```bash
python3 session_retrospective.py --worktree <worktree> --issue 89 --out issue-facts.json
python3 session_retrospective.py --worktree <worktree> --issue 89 --explain   # 人读摘要
python3 session_retrospective.py --worktree <worktree> --root trae=<store> --agents trae,pi
python3 session_retrospective.py --worktree <worktree> --issue 89 --dispatch-binding ctx_x=89
```

退出码：`0` 表示事实已产出（`verdict` 可能是 `partial`/`unavailable`，它们是结论不是失败）；`2` 是用法错误（例如要求尚未支持的 `agy`）。

### 5.1 完整性门禁（Completeness Gate）

在输出任何统计值之前，先执行完整性判定（`complete` | `partial` | `unavailable`）：

1. **文件与哈希固定**：对每个输入文件使用 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 读取稳定字节前缀并计算 `sha256`（复用 `runtime_binding.ordinary_file` 安全约束，拒绝特殊文件系统与中途篡改）。
2. **归属确认（意图匹配）**：`cwd` / `runtime_workspace_roots` 只给出**候选**。同一 worktree 上可以先后跑实施、评审、交付多次会话（实测 #89 就是这样：1 个 pi 实施 + 1 个 trae 交付 + 1 个 trae 评审子会话），且子会话的 `cwd` 可能是 worktree 的子目录。`cwd` 用等值或“位于其下”的前缀判定，不用字符串相等。归属本身按**三态**判定，并记录来源（`intent_source`）：
   - **`user_text`**：会话自己的任务陈述里出现 issue 引用（`#89` / `issues/89` / `issue 89` / `issue-89`）。dispatched Worker 把 Dispatch 正文粘进 user 文本时就是这一路；harness 前置注入的说明（AGENTS.md、环境上下文）在 Worker 前言之前，不算任务陈述。
   - **`dispatch`**：会话是 dispatched Worker（user 文本含 `You are a newly launched Orca Worker` 或 `You are a dispatched worker` + `Expected Task:` / `task ID`），而 brief 不在 user 文本里。证据来自两处：调用方显式传入的 dispatch/task id → Issue 绑定（`--dispatch-binding <dispatch-or-task-id>=<issue>`，**不得由 facts 猜路径**），或本会话 `orca orchestration check` 取回的**自有 inbox** 正文——带 `--run` / `--terminal` 的 check 读的是别人的 inbox，属于编排动作，不能当作本会话的任务陈述。
   - **`unknown`**：以上都拿不到可解析证据。这是「没看到」，不是「不属于」：会话留在 `sessions` 里且 `intent_match: null`，同时记一条 `intent_unverified` gap 并让 `verdict` 降级；不要静默计入，也不要静默排除。

   判定顺序：显式绑定 → 自有任务陈述 / 自有 inbox 中的**正向**命中（任一路命中即计入，避免同一会话顺带轮询别处而误排除）；只有在没有正向命中时，才用「陈述明确指向另一个 Issue」或「未截断的 inbox 正文指向另一个 Issue」判 `intent_mismatch` 并进 `excluded_sessions`（排除条目带 `intent_source` 与 `issue_refs`，便于复核）。inbox 正文被读取预算截断时不判排除，按 `unknown` 处理：没读完的 brief 不能当作「没有这个 Issue」。
3. **协议链完整性**：
   - `pi` 断链、非单调时间戳或缺少设置记录 → 记入 `gaps`。
   - `codex-ark` / `trae` 缺少 `session_meta`、存在 `partial_final_line` 或 `malformed_record` → 记入 `gaps`。
   - `agy` 出现 `truncated_fields` 但缺失 `transcript_full.jsonl` → 记入 `gaps`。
   - `codex-ark` / `trae` 的 `task_complete` 没有对应 `task_started` → 合成 turn 并记 `turn_without_start`，不能静默算成 0 回合。
   - 时间戳接受秒或毫秒 epoch；非法值（NaN、负数、越界、`true`）记 `null`，不抛错丢整个会话。
   - `event_msg/turn_aborted` 关闭当前 turn 并记 `turn_aborted`（实测语料 65 条）；`task_started` 之后到文件末尾都没有 `task_complete` 记 `open_turn`，不把它算成 0 秒。
   - 适配器不认识的记录类型（如将来新增的 `local_shell_call`）记 `unknown_record_type` 并计数，**不许静默跳过**。
4. **编排拓扑对齐**：若存在 Swarm Run 账本，核对账本中的 Dispatch 列表与已绑定的 Worker Session 是否一一对应；任一 Dispatch 缺少对应 Session Transcript 则整次复盘降级为 `partial`。`single` 形态没有账本，此时以 worktree 元数据 + 会话 `cwd` 为准，并在报告里说明这条门禁**未验证**，不能写成通过。
5. **异构 Token 分组汇总**：严格复用 [raw_usage.py](../../swarm_ledger/raw_usage.py) 的分组原则，按 `(agent, contract, counter_semantics)` 分桶统计，不把未归一化的跨代理计费数字直接相加。
6. **覆盖窗口校验（提交 × 会话）**：只看只读 git 元数据（`rev-parse`、`merge-base`、`git log --no-patch` 的 committer 时间），不读 diff、不读提交正文、不联网。调用方用 `--base <pinnedSha>` 指定基线；窗口是每个被采纳会话「首个 turn 起点 → 最后一条记录」（不是每个 turn 的 `ended_at`：`pi` 的 turn 在最后一条 assistant 消息结束，而产生提交的工具结果在更晚的行）。落在全部窗口之外的提交计入 `completeness.git_coverage.commits_outside_session_windows`，并在 `gaps` 里产出 `git_activity_outside_sessions`（含 `count`、`last_git_activity_at`），作为独立 gap kind 参与 verdict 降级，`detail` 写明总量指标为下界。没给 `--base` 记 `status: unverified`，git 读不到记 `unavailable`：这两种都是「没校验」而不是「0 个窗口外提交」，不伪造 gap。`issue_closed_at` 由调用方用只读查询（如 `gh issue view <n> --json closedAt`）经 `--issue-closed-at` 传入并记录，用于判断覆盖终点，但不单独降级——关单与合并常发生在另一个会话或主机。
7. **轮次口径标注**：`summary_metrics.turn_semantics_by_agent` 给出每个适配器「一个 turn 是什么」（`pi`：每个用户消息；`trae`/`codex-ark`：每个 `task_started`/`task_complete`；`agy`：每个用户请求）。同一任务下 8 个 `pi` turn 与 1 个 `trae` turn 不是同一种单位，轮数与 `max_turn_seconds` 只在同一适配器内比较。

### 5.2 核心指标与异常切片触发规则（Anomaly Slicer）

提取器不输出长篇文本，只输出全局统计指标与**异常切片指针（`EvidencePointer`：`{agent, session_id, role, path, sha256, line_start, line_end, step_or_turn_range, trigger_rule, summary}`）**。

**M1 S1 已实现的规则**（其余按表后续补齐，未实现的不得在报告里写成“无异常”）：`turn_duration_outlier`、`idle_gap_gt_120s`、`consecutive_tool_error`、`repeated_failing_test`、`edit_thrashing`，以及 `method.md` 依赖的两条——`test_repeat_without_edit`（同一测试命令无 `edit` 重跑；把 `| tail`/`| grep` 这类输出管道归一化后比较，实测正是这个形状）与 `duplicate_command_without_edit`（非测试命令的同样重跑）。重跑命中不等于浪费：brief 要求抓归档证据的重跑由分析者按 `method.md` 第 4 步剔除。以及 `inter_session_gap_gt_60s`（同一 worktree 两次会话之间的空档；它不是浪费，但「谁启动了后一个会话」在 transcript 里查不到，所以必须有指针）。`abandoned_file_edits` 已实现（口径见下）；`workspace_trust_stall` 无法识别（口径见下），两者都在 `completeness` 里显式声明，不得在报告里写成“无异常”。

**读重复与输出诊断四条的实现口径**（`redundant_read` / `search_guard_refused` / `observation_timeout` / `protocol_gate_bounce`）：

- `redundant_read` 用解析期记录的 `read_target`（`{path, start, end}`；`end: null` 表示读到文件尾，`cat f` 与不带 `offset`/`limit` 的读工具都是这种）。只统计**能定出范围**的读：`head f` 隐含 10 行却什么都没说，返回 `null` 不计入，否则重叠算术会凭猜测造出一次重复读。簇的定义是同文件、行区间重叠、且**两次读之间没有 `edit`**（有编辑则文件可能已变，另起一簇）；簇内 ≥ 3 次才发指针（阈值取本表；`method.md` §2.3 的判据是 2 次，定级由分析者决定）。`measured_waste` 只计重复的那几次（首次读买到的是信息），且每次都要有配对时间戳。
- 三条诊断规则共用一个标记注册表 `session_records.OUTPUT_MARKERS`（规则名 ↔ 输出里的字符串），解析期扫配对输出、存在调用的 `output_markers` 上。两道形态闸门都是被真实样本逼出来的——在同一个会话里，`file_pin_changed` 同时出现在源码行、worktree 目录名（`bug-…-launch_unconfirmed-shell`）和 issue 正文里，只做子串匹配会把三处都报成门禁打回：（a）该调用**不得是成功**的（`ok is True` 说明它是在*引用*这段文字）；（b）标记必须落在诊断形态的行上——门禁 JSON（`"code"`/`"error"`/`"reason"`/`"status"` : 标记）、类名 + 冒号（`ValueError: file_pin_changed`、`…ObservationBusy: busy`）、或标记独占行首并后接冒号。`result["error"] = "file_pin_changed"` 这种赋值行故意不算诊断。**标记仍不等于结论**：指针保留 `name` / `kind` / `command`，分析者要开切片核实。
- `protocol_gate_bounce` 额外记 `retried`（同一命令之后又跑了一次）与 `next_line` / `next_kind`：「门禁发了话就重试」与「门禁发了话就停」是两件事实，哪一种算浪费由 `method.md` §2.6 判。
- **标记来源分两类**：`tui_turn_end_observation_timeout` / `ObservationBusy` 与 `file_pin_changed` / `agent_not_started` / `launch_unconfirmed` 都是本仓产生的字符串，改名会有本仓测试变红；`Refused by the search-scope gate` 由 agent-runtime hook 打印（不在本仓），它改词就会让 `search_guard_refused` 失明而本仓没有任何测试会红——报告因此不得把空的拒绝小节读成「没被拒过」。
- `agy` 不保存每调用输出文本，所以三条标记规则对它整体失明，`blind_rules` 里与 `silent_check_skipped` 并列列出。

**搜索税与测试成本两条的实现口径**（`blind_symbol_search` / `unnecessary_full_suite`）：

- 两者都依赖解析期新增的每调用字段，而不是事后从 facts 反推：`search_terms`（搜索工具的参数或 shell argv 里真正的模式，`--max-depth 3` 这类 flag 值不会被当成模式）、`test_scope`（`full` / `targeted` / `null`）、`result_line` + `result_at`（配对的工具结果行与时间戳，按 `call_id` 关联；找不到就 `null`）。`annotate_call` 是唯一的填值点，`_finish` 给未标注的调用补默认值，因此「没读」与「没有」在 facts 里可区分。
- `blind_symbol_search` 只认**精确 token**：`file_sha256sum` 不命中索引里的 `file_sha256`。索引来自工作区内的 `swarm/ORIENTATION.md`（生成文件，行号即证据）；一个会话发射**一条**指针，`symbols[]` 列出命中的符号名与其索引行号（按命中次数降序，最多 12 条并给出 `symbols_total`），`line_start` 为首次命中、`line_end` 为最后一次命中的配对结果行——分析者打开的是切片，不是符号清单。索引缺失/为空/搜索调用没给模式时，分别写进 `completeness.blind_rules`（能力限制，不降级 verdict），而不是让规则悄悄不触发、被读成「没有盲搜」。
- `unnecessary_full_suite` 的触发条件是「同一会话 `full` 跑 ≥ 2 次」**且**「本次 Issue 的某个会话跑过 `targeted`」——后者是「更窄入口确实存在」的可核对证据，不由 facts 猜 `blast_radius.py` 映射；没有该证据时只在 `summary_metrics.test_scope` 里计数，不发射指针。`--list` / `--dry-run` 属选择动作，计为 `unknown` 而不是一次全量。
- 两条规则的 `measured_waste` 只在**每一次**命中调用都拿到配对时间戳时给出；任一条缺时间就不发射该字段，由分析者按切片计时（`source: "slice"`）。

**`abandoned_file_edits` 的实现口径**（编辑目标路径 × 只读 diff 名单）：

- 编辑目标来自解析期新增的每调用字段 `edit_paths`：结构化 edit/write 工具读参数里的路径键，`apply_patch` 读负载里 `*** Update/Add/Delete File:` 与 `*** Move to:` 头（多文件证据只在这里），shell 写操作从命令行读——`>`/`>>`/`&>` 重定向（`2>`、`>&`、`->`、`=>`、引号内文本、`[[ a > b ]]` 比较都不算）、`sed -i` 操作数（BSD 独立后缀参数不算文件；无 `-e`/`-f` 时首个位置参数是脚本不是文件）、`cp`/`mv` 目的端、`tee`、`git checkout --`/`git restore` 的路径参数。`custom_tool_call` 脚本内层调用用 `_custom_call_args` 提取静态字符串实参（`file_path`/`input`/`patch`/`cmd` 等，插值与裸标识符一律不猜）。解析不出的写调用记 `edit_paths: null` 并计入 `edit_calls_unresolved`，**不猜目标**。
- 最终 diff 由 `final_diff_names` 只读执行 `git diff --name-only -z --no-ext-diff <base>..HEAD`（`-z` 保住含空格/换行的路径，不读 diff 正文、不联网），与 `git_coverage` 同一组三态：无 `--base` → `unverified`，git/rev 不可读 → `unavailable`，只有 `measured` 发射指针；另两态与 `edit_calls_with_targets`/`edit_calls_unresolved` 计数一起进 `completeness.abandoned_file_edits`，空指针小节在非 measured 下读作「未检查」而不是「没有放弃的编辑」。
- 路径归一化：相对路径按会话记录的 `cwd` 解析、绝对路径按 worktree 根解析，落到 worktree 之外的一律丢弃；编辑目标是目录时（`cp -r`、`mv`），diff 里任一路径位于其下即算覆盖。指针带 `status: "measured"`、`abandoned_paths`、`edited_calls`、`unresolved_edit_calls`、`final_diff_paths`，`line_start`/`line_end` 覆盖全部作证调用。

**`workspace_trust_stall` 的处置**：目录信任提示是会话记录产生**之前**的 TUI/启动门禁——被它阻塞的会话要么根本没有 transcript，要么 transcript 里只剩正常记录；逐一核查本机 `agy` brain、`pi`、`codex` 会话存储后，没有任何字段被证实承载该提示（命中的「trust」字样全部是任务内容本身，不是停滞证据）。在拿到真实样本指认字段之前，该规则列入 `completeness.unidentifiable_rules`（含理由），指针永不发射——空小节读作「无法识别」，不是「没有停滞」。

**能力边界要显式记录**：`completeness.blind_rules` 列出因数据缺失而**无法触发**的规则（例如某次 `pi` 会话的 34 条工具结果正文都没有退出码 → `consecutive_tool_error` / `repeated_failing_test` 结构性失明）。它是能力限制，不是会话缺陷，所以不降低 verdict；但没有它，「错误一节为空」就无法区分「没出错」与「读不到」。

已实现规则还包括 `silent_check_skipped`：shell/执行调用的配对输出含行首 zsh glob 拒绝诊断时发射指针，
`masked_by_exit_zero` 区分退出码 0 / 非 0 / 未知；marker 也可能是搜索结果内容，指针不等于失败结论。
相邻结果记录与下一条记录的时间戳有效且不倒退时，附上 `source: "slice"` 的 `measured_waste`；
否则省略该字段并在 summary 说明不可测原因（不是把未知写成 0 或 null）。

| 维度 | 确定性统计指标 | 自动生成切片指针的触发规则（`trigger_rule`） |
| :--- | :--- | :--- |
| **检查静默跳过** | • shell 诊断 marker 与退出码遮蔽三态<br>• 可测时的相邻记录切片时间差 | • `silent_check_skipped`：配对 shell 输出含行首 glob 拒绝形态；marker 也可能是搜索结果内容，需读切片核实 |
| **1. 时间瀑布与调度空转** | • 总墙钟耗时、各阶段耗时占比<br>• 模型推理耗时 vs 工具执行耗时<br>• **Handoff Idle Gap**（Worker 完成时刻到 Coordinator 首次读取结果的间隔） | • `idle_gap_gt_120s`：Worker 结束后静置超过 120s 未被消费<br>• `turn_duration_outlier`：单个 Turn/Step 耗时超过 180s<br>• `observation_timeout`：输出里出现 [observation_budget.py](../../observation_budget.py) 的 `tui_turn_end_observation_timeout` 或 `ObservationBusy`（已实现） |
| **2. 定位与搜索税** | • 首轮实质 `edit` 前的探索 Turn 数与耗时占比<br>• `(search + read) / total_tool_calls` 比例<br>• 命中 [search_guard.py](../../search_guard.py) 拒绝的次数 | • `blind_symbol_search`：`search` 参数精确包含 `ORIENTATION.md` 已收录的符号名（已实现）<br>• `redundant_read`：同一会话内对同一文件重叠行区间读取 ≥ 3 次、且读之间无 `edit`（已实现）<br>• `search_guard_refused`：越出当前 worktree 递归搜索被拒（已实现；拒绝文案属运行时 hook） |
| **3. 返工与打转循环（Thrashing）** | • 净变更比（**Churn Ratio** = 过程累计编辑行数 / 最终 `git diff` 净变更行数）<br>• 单文件编辑频次分布 | • `edit_thrashing`：同一文件出现 `edit → test(非0退出) → edit` 连续循环 ≥ 3 轮<br>• `abandoned_file_edits`：过程中修改过但最终 `pinnedSha..HEAD` 无差异的文件（已实现；三态口径见 §5.2） |
| **4. 测试执行效率** | • `test` 调用次数、累计耗时及占总墙钟比例<br>• 定向测试（`run_blast.sh` / 单模块）vs 全量 `run_offline.sh` 次数（`summary_metrics.test_scope`） | • `unnecessary_full_suite`：同一会话重复跑全量套件，且本次 Issue 存在定向入口证据（已实现；范围可再窄时也不自动降级，损耗口径交给分析者）<br>• `repeated_failing_test`：两次相同失败测试之间没有任何 `edit` 操作 |
| **5. 会话间空档与授权来源** | • 同一 worktree 两次会话之间的空档时长<br>• 两侧 brief 的授权差异（能否合并/关单/部署）<br>• 越界动作（`gh pr merge`、`gh issue close`、`orca worktree archive`） | • `inter_session_gap_gt_60s`：空档 > 60 s 且 transcript 不记录谁启动了后一个会话 |
| **6. 重复执行** | • 同一命令（归一化输出管道后）无 `edit` 重跑次数<br>• 重跑间隔与被重跑命令的耗时 | • `test_repeat_without_edit`：同一测试命令无 `edit` 重跑<br>• `duplicate_command_without_edit`：非测试命令的同样重跑 |
| **7. 工具失败与门禁摩擦** | • 工具非 0 退出码、`status=="ERROR"`、流错误计数<br>• 控制平面门禁错误码频次（如 `file_pin_changed`、`agent_not_started`、`launch_unconfirmed`） | • `consecutive_tool_error`：同一工具或命令连续报错 ≥ 2 次<br>• `protocol_gate_bounce`：启动、交接或归档读回校验被门禁打回后发生重试（已实现；`retried` 字段区分重试与停手）<br>• `workspace_trust_stall`：`codex-ark` / `trae` / `agy` 因精确目录信任缺失导致的启动阻塞（无法识别：证据形状不在 transcript 中，见 §5.2 `unidentifiable_rules`） |

---

## 6. 第二阶段：复盘分析 Agent 的五大诊断剧本（`SKILL.md`）

分析 Agent 启动后，先读取 `issue-facts.json`、Issue 描述与最终 `git diff --stat` / 关键变更摘要，再**仅针对 `anomaly_pointers` 指向的行区间**调用文件读取工具查看上下文推理与报错原文，执行五项归因诊断：

### 6.1 诊断一：Swarm 控制平面与工具链缺陷（System & Tooling Defects）
- **输入切片**：`consecutive_tool_error`、`protocol_gate_bounce`、`observation_timeout`、`workspace_trust_stall`（该规则已声明无法识别，facts `completeness.unidentifiable_rules`；指针恒为空时按「未验证」写进 Gaps，不得当作「无停滞」）。
- **归因判定**：
  - **`code_defect`（代码/基础设施缺陷）**：如 RPC 超时阈值短于大仓检出耗时、NFS4 上误用全局 `sync` 导致卡死、状态对账竞态，或 helper 脚本对合法边界输入抛异常 → 指向具体源码文件与函数。
  - **`protocol_friction`（协议与提示词摩擦）**：安全门禁本身合理，但错误码含糊或前置条件未写进角色入口文档，导致 Agent 每次都需试错 2～3 轮才能通过 → 指向需补充说明的 `SKILL.md` 或报错文案。
  - **`agent_adapter_gap`（异构 Agent 适配差异）**：特定 Agent（如 `codex-ark`、`pi`、`trae` 或 `agy`）在工具参数格式、沙箱环境继承或目录信任预设上表现异常 → 提出适配层补丁或 `worker-model-profiles.json` 准入调整建议。
  - **`observability_gap`（可观测性缺口）**：发生停滞或失败，但现有账本与 Transcript 均缺乏定位根因所需的状态字段 → 提议新增只读诊断字段。

### 6.2 诊断二：Swarm 拆分性价比与调度瓶颈（Swarm ROI & Orchestration）
- **输入指标**：事前 `launch_mode` 判定、会话拓扑时间轴、`handoff_idle_seconds`、最终净 Diff 规模。
- **归因判定**：
  - **过度拆分（Over-Swarmed）**：事前判为 `swarm`，但实际修改高度集中于单模块少量代码，Coordinator 准备材料、派发与收割耗时超过 Worker 并行节省的时间，或各 Worker 实际退化为串行等待 → 反哺 [auto-evolve](../../skills/auto-evolve/SKILL.md) `launch_mode.py` 的信号排除表。
  - **拆分不足（Under-Swarmed）**：事前判为 `single`，但单会话回合数极高、兼任实现与独立审查导致漏检或长上下文退化 → 评估是否满足 `requires_parallel_roles` / `requires_dag`。
  - **Brief 交接失真**：Worker 启动后耗费大量回合重新搜索 Coordinator 已知的文件位置或漏掉归档目录约束 → 给出了不完整的 Brief，需改进 Brief 生成模板。

### 6.3 诊断三：定位与搜索税优化（Orientation & Search Tax）
- **输入切片**：`blind_symbol_search`、`redundant_read`、`search_guard_refused`。
- **归因判定**：
  - 识别 Agent 反复搜索但尚未纳入 `ORIENTATION.md` 的高频协议符号，提议加入 `generate_orientation.py`。
  - 若符号已在 `ORIENTATION.md` 中仍发生盲搜，核查对应 Agent 角色的首轮 Prompt 是否缺失“先查索引表、未命中再搜索”的可执行动作指令（对照 [orientation-pointer](../measurement/orientation-pointer.md)）。

### 6.4 诊断四：无效打转与返工根因（Thrashing & Rework）
- **输入切片**：`edit_thrashing`、`abandoned_file_edits`。
- **归因判定**：精读打转回合的模型推理（`thinking` / assistant message）与失败输出，区分是**缺少隐式仓库契约提示**（例如环境变量污染文件 pin 哈希），还是**未先写最小复现测试就盲目大改**，给出文档前移或工作流约束建议。

### 6.5 诊断五：测试与验证成本优化（Verification Efficiency）
- **输入切片**：`unnecessary_full_suite`、`repeated_failing_test`。
- **归因判定**：对比实际修改文件与 `tests/blast_radius.py` 的计算结果。若因 `blast_radius.py` 返回空选择（exit 2）迫使 Agent 退回全量测试，则提议补充 `PATH_MAP` / `SHARED_MAP`；若已有精确模块映射而 Agent 仍习惯性跑全量，则优化角色测试指令。

---

## 7. 报告输出与归档契约（`report.md` + `report.json`）

实现：`issue_retrospective_report.py --facts <issue-facts.json> --report <report.json> --markdown <report.md>`，退出码 `0` 通过 / `1` 逐行列出问题 / `2` 用法或读取错误。它做四类机械校验，其余（根因对不对）不判断：

1. **照抄而非回忆**：`summary_metrics`（至少 `sessions_count` / `total_turns` / `canonical_tool_calls`）与 `token_usage_groups` 必须与 facts 完全相等；写成“约 80 万”会被拒。两个字段**都不许省略**（省略曾是最便宜的绕过）。
2. **来源必须绑定**：`facts: {path, sha256}` 必填且 `sha256` 必须等于被校验的 facts 文件摘要；`issue` 与 facts 的编号必须一致（`89` / `#89` / `acme/repo#89` 视为同一个）。
3. **完整性不许软化**：`completeness.verdict` 必须等于 facts 的判定（只有 `complete` / `partial`；`unavailable` 不出报告）；`partial` 还必须逐条抄 `gaps`，与 facts 不完全相同即拒。
4. **证据必须可解析**：每个 `evidence_pointers` 要能在 facts 里找到同 `(agent, session_id, path)` 且 `sha256` 相同的会话；`prefix_sha256` 必填并按 `O_NOFOLLOW` 读到的文件重算；`line_end` 不得超出文件行数；文件读不到记 `pointer_unreadable` 而不是抛异常。
5. **分类不许乱配**：`dimension` / `category` 都取自闭集，且 `category` 必须属于该 `dimension`（`CATEGORY_BY_DIMENSION`），`over_swarmed` 不能挂在 `system_defect` 下；`verification` 下的 `redundant_verification` 与 `unnecessary_full_suite`、`repeated_failure` 并列——「该跑的全跑了又重跑一遍」是第三种根因，不能借用 `protocol_friction`。
6. **数字必须有限**：`measured_waste` 拒绝 `NaN` / `Infinity`；`generated_at` 接受 `Z` 与 `+HH:MM`（曾把合法的 `+00:00` 判成失败）。**时间不是唯一成本**：`coverage` / `authority` 两类用 `{kind, impact, basis}` 声明无秒数成本（`kind` 与 `dimension` 必须匹配，见 §7.1），`turns` / `wall_seconds` / `source` 一并出现即拒——`0` 仍然是「没量过的测量值」，不是合法填法。
7. **不许自动应用**：`not_applied` 必须为 `true`；`applied` / `commits` / `pull_requests` 等字段直接拒。
8. **markdown 与 json 一致**：`--markdown` 必填；必须含只读声明与全部固定章节、必须写出 facts 里的 worktree（空模板因此过不了）；Findings 一节**只有**一句话说 “No findings” 而 `findings` 非空才判冲突（finding 正文引用这句话不算），`findings` 为空则必须显式写出。
9. **`unavailable` 不出报告**：facts 判为 `unavailable` 时校验器直接拒任何 report（`unavailable_verdict`），与 SKILL.md §1 一致；行号按 `\n` 计数，文件尾部换行不额外增加一行。`report.json` 的完整字段表（含 `schema_version` / `issue` / `generated_at` / `finding.id` / `severity` 闭集）写在 SKILL.md §4，外部 Agent 不需要读代码。

### 7.1 强制质量门禁：无证据不立项、无指标不提优
每条诊断发现（`Finding`）必须同时包含以下四项，缺一不可：
1. **分类标签（`category`）**：限定于上述受控枚举词表。
2. **精确证据指针（`evidence_pointers`）**：包含 `agent`、`session_id`、文件路径、`sha256` 及行区间，确保审阅者可一键复核原文。
3. **实测损耗（`measured_waste`）**：该问题在本 Issue 中实际消耗的回合数与墙钟秒数（来自 `issue-facts.json`，不靠主观估算）。**覆盖型缺陷与越权动作没有秒数**（被它致盲的规则本来就不发声，越权按影响定级）：这两类改填 `{kind: "coverage"|"authority", impact, basis}`，`impact` 写失明范围或越权影响面，`basis` 写定级依据；不得写 `0` 充数，也不得因此把结论挤回 `## 5. Gaps`（`Gaps` 只收「无法核实」的）。
4. **可验证改进建议（`proposal`）**：指明目标文件、改动摘要，以及一条**机器可计数的验收指标（`verification_metric`）**。

### 7.2 `report.json` Schema 定义（v1）

```json
{
  "schema_version": 1,
  "generated_at": "2026-11-30T06:00:00Z",
  "issue": {
    "identifier": "acme/repo#123",
    "worktree_id": "id:<repoId>::<worktreePath>",
    "pinned_sha": "0123456789abcdef0123456789abcdef01234567",
    "head_sha": "89abcdef0123456789abcdef0123456789abcdef",
    "launch_mode_decided": "swarm",
    "agents_involved": ["trae", "codex-ark", "pi", "agy"],
    "net_diff": {"files": 3, "added_lines": 68, "deleted_lines": 14}
  },
  "completeness": {
    "verdict": "complete",
    "gaps": [],
    "issue_facts_sha256": "...",
    "transcripts": [
      {
        "agent": "trae",
        "role": "coordinator",
        "session_id": "00000000-0000-4000-8000-000000000001",
        "path": "<archive-or-session-path>",
        "sha256": "...",
        "bytes": 184320
      }
    ]
  },
  "summary_metrics": {
    "sessions_count": 3,
    "total_turns": 64,
    "total_wall_seconds": 1420,
    "orientation_turns_ratio": 0.42,
    "canonical_tool_calls": {
      "search": 38,
      "read": 44,
      "edit": 19,
      "test": 12,
      "orchestration": 15,
      "exec_other": 8
    },
    "edit_churn_ratio": 2.4,
    "test_wall_seconds_ratio": 0.35,
    "max_handoff_idle_seconds": 195,
    "token_usage_groups": [
      {"agent": "trae", "contract": "trae-jsonl-0.214.1-token_usage_record", "known": true, "total_tokens": 310000},
      {"agent": "codex-ark", "contract": "codex-jsonl-v1", "known": true, "total_tokens": 172000},
      {"agent": "pi", "contract": "pi-transcript-v3", "known": true, "total_tokens": 228000, "cost_known": false},
      {"agent": "agy", "contract": "antigravity-transcript-v1", "known": true, "total_tokens": 96000, "counter_semantics": "unverified"}
    ]
  },
  "swarm_roi_verdict": {
    "decided_mode": "swarm",
    "retrospective_optimal_mode": "single",
    "rationale": "净改动仅限同一模块 3 个文件（+68/-14），Coordinator 组织派发与交接等待耗时 410s，大于并行收益。"
  },
  "findings": [
    {
      "id": "F-01",
      "dimension": "system_defect",
      "category": "protocol_friction",
      "severity": "high",
      "title": "Worker 归档校验阶段误调全局 sync 引发阻塞重试",
      "evidence_pointers": [
        {
          "agent": "codex-ark",
          "session_id": "00000000-0000-4000-8000-000000000002",
          "path": "<transcript-path>",
          "sha256": "...",
          "line_start": 142,
          "line_end": 158
        }
      ],
      "measured_waste": {"turns": 5, "wall_seconds": 310},
      "root_cause": "派发 Brief 要求归档后做读回哈希核对，但未包含 NFS4 环境禁止执行全局 sync 的提示。",
      "proposal": {
        "target_path": "coordinator_worker_plan.py",
        "change_summary": "在 Worker 归档指令模板中显式写明只做文件重读与 SHA256 比对，禁止调用全局 sync。",
        "verification_metric": "后续同类任务 Worker 会话中执行裸 sync 命令的次数为 0。"
      }
    }
  ]
}
```

### 7.3 归档与读回校验规则

与仓库通用归档契约一致（操作细则见 [worktree delivery](../../skills/worktree-delivery/SKILL.md) §5），命名方、登记点与反查方式**只有一处定义**：

1. 复盘任务需显式指定独立的**工作目录**与**持久化归档目录**。归档根是部署输入；具体名字由
   `delivery_archive.py` 机械派生（`issue-<编号>-<标题 slug>`，重名追加 UTC 时间戳），不由调用方临时起名，
   也不从目录名反推归属。
2. 登记只有两处、来自同一个决策：`delivery_archive.py` 的一次调用追加 `<archive root>/index.jsonl`（append-only，
   一条 JSONL 一行决策）并返回工作区 comment 值 `archived: <绝对目录> at <时间>`，由调用方写入并读回。索引是
   登记点（工作区被删后仍在），comment 是指针；调用方漏写 comment 不会改变索引事实，但必须显式发现并报告。
3. 反查只读索引：给定 issue 号或 worktree selector 返回 `archived` / `none` / `unverified` / `unknown` 四态；
   `unverified`（已登记但目录或 manifest 不再相符、或索引尾部是崩溃残片）不得读成 `none`，`unknown`
   （从未声明过）不得读成“没有归档”。
4. 「本次没有证据归档」是显式值：`kind: "none"` 加理由，comment 写 `archived: none (<理由>)`；空字段或
   默认省略不构成声明。
5. 写入归档目录的 `report.md`、`report.json` 与 `issue-facts.json` 须对目标文件执行 `os.fsync` 及父目录 `fsync`，随后**只读重读副本并重算 SHA256** 进行比对（严禁在校验前调用全局 `sync`）。

`worktree archive` 的 `isArchived` 布尔不是上述任一状态的替代：它不记路径、不记时间、不记文件。

**第三种目的地：选择器的尝试目录（#122，#9.3 甲段）。** §7.3 第 1~2 条防的是「调用方临时起名一个目录就当成归档」。
甲段的尝试目录不是这种：它是被写下来的工具为**这一次**运行新建的目录（或已存在、证据摘要完全相同且尚无报告的
待分析目录，回执里 `reused: true`），并且同一份机器可读回执（`attempt.directory` 与 `attempt.facts.sha256`）
就是它的命名凭据；`needs-analysis` 回执因此是该目录的写入授权，报告对与
`issue-facts.json` 同目录写（§4.1 的 `record` 需要两者在一起），不必也不得再另起一个名字。它仍然**不是**
`index.jsonl` 的登记对象：尝试目录**不进**交付索引，交付索引的四态问的是「目录 + manifest」，把没有 manifest 的
尝试目录登记进去会让 `lookup` 读到一个虚假的已归档条目。两条登记线不合并：交付物走 §7.3，复盘报告走 §7.4。

### 7.4 出料端：报告索引与 `verification_metric` 复核入口

实现：`retrospective_index.py`（`record` / `none` / `reports` / `metrics` 四个子命令）。报告写完之后，一条调用把这次尝试登记进
**另一个** append-only 索引 `<archive root>/retrospective-index.jsonl`：与 §7.3 的 `index.jsonl` 同一个归档根、同一套四态词表、
同一个写入实现（`delivery_archive._append` 的锁 + 单次写入 + fsync + 锁内读回），但**不是同一个文件**——`index.jsonl` 的行
是 `kind: archive|none`，是「目录 + manifest」的登记，把报告行混进去会让 `lookup` 把报告行读成缺失的目录，那是改变既有契约。

一行登记什么：issue、完整 worktree 选择器 `id:<repoId>::<path>`、`report.json` 与 `issue-facts.json` 的 sha256 与字节数、
`completeness.verdict`、findings 数与 severity 分布、`generated_at`、`recorded_at`、报告目录（`path`，相对归档根的 `attempt` 标签）。
摘要与判定都是从文件里读出来的，不是从调用方口述的。**同一 issue 的第二次尝试追加第二行，历史行不改写**。

`reports` 只读反查，回答与 §7.3 同样的四态：`archived`（每行都按登记的摘要读回）、`unverified`（某行读不回，或索引里有无法解析的行）、
`none`（显式 `kind: retrospective-none` 加理由）、`unknown`（从未声明）；两种“没有报告”与“报告不见了”不合并。行自身另带
`unreadable` / `mismatch` 两态（文件读不到 / 摘要对不上），**有损坏的行按行号保留并计数**，不静默丢弃；只要存在一行无法解析，
任何 key 都不能声称 `archived`——坏行无法归属，因此也无法证明“没有”。

`metrics` 是 `verification_metric` 的复核入口：列出每份已验证报告声明的指标文本、文本里的数字（逐字引用，不解析成阈值）与
该 finding 的 `measured_waste`，并给出同一指标在相邻两次报告之间哪些字段发生变化。它**只列出与对照**：不判定指标是否达成、
不评分、不跨 Issue 聚合、不解释变化原因；摘要对不上的报告不贡献任何指标（否则等于替它背书）。

---

## 8. 分阶段实施计划（待立项）

按 [入口选择](../entry-paths.md) §4 的接入规范，后续实施拆分为三个可独立验证的里程碑：

| 阶段 | 交付物 | 验收标准 |
| :--- | :--- | :--- |
| **M1：三类 Worker Agent 归一化与事实提取器**（+ `agy` 薄适配） | `session_records.py` / `session_taxonomy.py` / `session_adapters.py` / `session_retrospective.py` + 4 个测试模块 | **S1 已完成**：`trae` / `pi` / `codex-ark` 三适配器、Completeness Gate（含意图匹配）、工具二次分类、Token 分组（含 `cost_known` / `counter_semantics`）、5 条切片规则；离线用例 26 个。已用真实已结束 Issue 试跑并复现 §4.2 的口径（同一会话 770,773 / 680,567 tokens，与手工核算一致）。S2 已完成 `agy` 薄适配（`truncated_fields` 双文件回补，workspace 只经 `history.jsonl` 的 `conversationId` 绑定）。 |
| **M2：只读复盘 Skill（契约 + 方法）与模板** | `skills/issue-retrospective/SKILL.md` + `method.md` + `report-template.md` + `issue_retrospective_report.py` + `tests/core/test_issue_retrospective_report.py`（已登记 `DOC_ONLY_TESTS` / `PATH_MAP`） | **已完成**：契约测试固定必需章节、只读权限声明与禁自动应用；校验器覆盖 §7 的 8 条（省略即拒、facts 摘要绑定、token 分组必填、`prefix_sha256` 必填且行号不越界、dimension↔category 配对、拒绝 `NaN`、时间戳接受 `+HH:MM`、空模板过不了），44 个离线用例。首轮 `agy` 独立评审提出 14 条，逐条处理后剩 1 条按设计拒绝（见提交说明）。 |
| **M3：入口注册与真实历史 Issue 试跑** | 更新根 `AGENTS.md`、`AGENTS.md`（控制平面）、`README.md` 与 `docs/entry-paths.md`；用已归档真实 Issue 做端到端只读复盘试跑 | `publish_control_plane.py` 死链检查（`source-layout-link`）与离线回归通过；在私有归档产出首份经读回 SHA256 校验的真实复盘报告。**已完成**：入口登记四处落地；试跑产物 4 个文件、校验器 `exit 0`、`readback_verdict: all-match`（记录见 #100 评论）；`publish.test_publish_control_plane` 覆盖 `source-layout-link` 死链检查，本仓离线通过 |

实现注记（M1 的实际约束）：

- `orca/` 在部分工作区是 sparse checkout 之外的内容（只检出 `swarm/`），TS 解析器只能用 `git show HEAD:orca/...` 读口径；即便全量检出，标准库提取器也不能 import TS，所以 §4.1 引用它的意义是**对齐语义**，不是复用代码。等价的 Python 解析与 fixture 必须按 §4.1 的契约重写。
- fixture 不得取自真实主机会话：按 §4.1 的字段契约合成，覆盖 `_trae_batch` 包装、`token_usage_record` 与 `token_count` 双写、`agy` 的 `truncated_fields` 回补、以及 `pi` 的 `usage` / `cost_known` 两种情况。
- `agy` 在 M1 的 S2 之前没有台账：§5.1 的编排拓扑对齐只对 `swarm` 形态的 Run 有效，`single` 形态以 worktree 元数据 + 会话 `cwd` 为准。

## 8.1 分析方法的来源与两个判断

`skills/issue-retrospective/method.md` 由独立 `agy` 评审 Agent 依 `#89` 真实样本起草，人工只拍了两个判断：

1. **已通过的单测无 `edit` 重跑**归哪一类。`verification` 原有 `unnecessary_full_suite`（范围过大）与 `repeated_failure`（重复失败）都不贴切，故新增 `redundant_verification`；若首遍输出被截断导致无法确认结果，根因改归 `system_defect` / `agent_adapter_gap`。
2. **影响门槛的连接词**。原稿 `wall < 30 s` **或** `turns < 2` 就封顶 `low`，会让「单轮阻塞 300 s」被降级；改为两项都小才封 `low`，并给 `wall > 120 s` 设 `high` 下限。

方法里写死的阈值（`calls_before_first_edit > 8`、间隔 `> 60 s`、窗口 `> 200 行`、最多 5 条切片）目前是**方法约定**，不是 facts 的产物；facts 没有对应指针时，这些判据只能从切片手工确认，未确认的写进 `Gaps`。

## 9. 每小时自动化与客户端呈现（2026-12-01 设计；甲段选择器已实现，#122）

本节记录“把复盘放进每小时定时任务、并在客户端看得见”的方案讨论。**甲段（候选选择 + 幂等）已按下方
§9.3 实现为 `retrospective_automation.py`**，其余仍是设计：不新建调度器、不创建 Automation、不改 §0 的
只读边界、不改本 skill 的契约、不授权任何部署或重启。

### 9.1 现状：能自动到哪一步

| 环节 | 形态 | 每小时自动化 |
| --- | --- | --- |
| 事实提取 `session_retrospective.py` | 纯 CLI、只读、给定字节后确定性 | 可以。本机 2026-12-01 实测单工作区 **3.5 s**（17 个会话、18 个 turn），所以算力不是障碍；甲段（`retrospective_automation.py`）已在调用它 |
| 报告校验 `issue_retrospective_report.py` | 纯 CLI、无状态 | 可以 |
| 索引登记 `retrospective_index.py record` | CLI、append-only、带 append lock | 可以，但**没有幂等**（§9.3） |
| 归因与成文（`findings` / `proposal`） | **需要 Agent** | 不可以“免费跑”：每次都是真实模型花费，须有显式授权的模型与预算 |

结论：**每小时自动出事实可以；每小时自动出报告要额外授权，而且必须先解掉下面四个缺口。**

### 9.2 阻挡“每小时直接跑全套”的四个缺口

1. **没有候选选择器。** 谁枚举“已关闭 issue → 关联 worktree → `pinnedSha` → `closedAt`”？skill 自己无网络
   访问，这三样本就必须由调用方给（`gh issue view <n> --json closedAt`、worktree 选择器、基线 commit）。
   仓内原本没有任何组件做这件事；现已由 §9.3 的 `retrospective_automation.py`（#122）承担，且它不联网：
   输入就是调用方查好的候选 JSON。手工入口的对应物是 #117 的 `retrospective_intake.py`：同一组三态
   （`resolved|missing|unavailable`）从 auto-evolve ledger、delivery archive 索引、`gh issue view`
   与只读 orchestration 查询解析，产出 JSON 由 `session_retrospective.py --intake` 消费；解析不到
   就保持 `missing`/`unavailable`，绝不猜一个最像的值。
2. **没有幂等（已由 §9.3 甲段的 `--skip-recorded` 解决）。** `record()` 每次调用追加一行，没有“该 issue 已有 `archived` 报告就跳过”的判断。
   两条路都会破坏契约：写进同一目录 → 索引多行重复，且 `issue-facts.json` 一旦被覆盖，旧行按 digest
   重算变成 `unverified`（`_verify` 是重算，不是信任记录）；每轮开新目录 → 索引每小时一行，`metrics`
   里全是同一 issue 的连续对比。策略必须由包装层明确，不能靠 `record` 自己猜。
3. **自污染（已由 §9.3 甲段的 `--ops-worktree` 拒绝式解决，启用前必须实测）。** 复盘会话本身也是 agent session，落在同一个 store、`cwd` 也可能命中
   被复盘的工作区，于是**下一轮会把上一轮复盘会话当成任务会话扫进去**。现在就会发生（那类会话没有
   任务陈述，走 `intent_unverified`）。三种做法，按代价排序：
   - **专用工作区（零代码，推荐）**：automation 跑在一个只用于运维的工作区里，它的 `cwd` 不属于任何
     被复盘的 worktree，自然不进候选；验收方式是 facts 的 `sessions` 列表里不出现该工作区。
   - **独立 store 根**：给这类会话单独的 agent 配置目录，提取器用 `--root` 指向原 store，扫描面天然不含它。
   - **显式标记**：在会话首条 user 文本里写标记并在选择器里排除。最后选，因为它依赖对转录内容的猜测。
4. **在跑 / 静默策略未定义（甲段已按本条落地）。** issue 还开着、会话还在写时，facts 每轮都不一样；`verdict: unavailable`
   按契约**不许出报告**（校验器直接拒），`partial` 出了也会马上失真。建议候选门槛：issue 已关闭
   （`closedAt` 非空）**且** 该工作区最后一次会话记录静默 ≥ 30 分钟。阈值是方法约定，不是 facts 产物。

另外两条工程事实，不是缺口但会决定设计：

- **会话是主机本地的**（见 [agent session 归档](agent-session-archive-b.md)）。调度器所在主机只能复盘自己的
  会话，别主机的工作区一律 `partial`，且这条必须写进报告，不能读成“没有异常”。
- **3.5 s 是提取，不是总成本。** 每轮还要枚举候选、比对索引、写归档；这些都在秒级，成本大头是
  Agent 归因那一轮。

### 9.3 建议的两段式

**甲段（每小时，零模型成本）**：只读包装件 `swarm/retrospective_automation.py`，职责固定为：

1. 选候选：已关闭 + 静默 ≥ 阈值 + 有 worktree 绑定；给不出 `pinnedSha` 的候选记 `unverified`，不猜。
2. `--skip-recorded`：用 `retrospective_index.py reports --issue <n>` 读回，若已 `archived` 且本次 facts
   摘要与记录一致则跳过；重试沿用同一 attempt 标记，**不新开目录**。
3. 输出目录：`<archive>/<issue>-<UTC stamp>/`，**每次尝试一个目录**；同一摘要不新开目录（复用会让先前
   登记的旧行按 digest 变 `unverified`，见 §9.2 第 2 条，所以只复用“证据字节完全相同且尚无报告”的目录）。
4. 机器可读结果：`no-candidate` / `skipped-recorded` / `unavailable` / `facts-only` / `needs-analysis`
   （最后一种表示“有新指针，值得花一次 Agent”）。
5. 边界：只写 `<archive>` 下的新目录与一份候选清单；**不写** profile-state、不碰 worktree、不开 issue。

实现注记（#122 已落地，口径以代码与 `tests/core/test_retrospective_automation.py` 为准）：

- **出口即契约**：`needs-analysis` / `facts-only` 退出 0，`no-candidate` 退出 1、`unavailable` 退出 3、
  `skipped-recorded` 退出 4。“没有候选”和“已经复盘过”给不同非 0 码，因为它们是关于这一小时的两件不同
  事实，而 `--precheck` 只需要“非 0 即 `skipped_precheck`”。
- **三态进料**：`completeness` 之外，候选的 `closedAt` / `worktree` / `pinnedSha` / 静默时长各记
  `{value, status: resolved|missing|unavailable, source}`：`missing` 是调用方没给（或台账没有），
  `unavailable` 是给了但本机用不了（别的机器上的 worktree、裸路径而不是全选择器、不是 commit id、不是可读
  时间戳）。缺 `pinnedSha` **不阻断**候选——facts 的 `git_coverage` 记 `unverified`，报告按 §7.3 必须在
  `## 5. Gaps` 说明，这才是既有契约；给了但**不是 commit id** 则不进入分析（`pinned_sha_unusable`），否则
  facts 会写成“没给 `--base`”，与回执矛盾。`--base` 与 `--issue` 一起用可显式补基线。
- **静默口径**：`session_retrospective.discover()` 决定“哪些会话属于这个 worktree”，静默取这些记录文件的
  最新 `mtime`。选择器不另写一套归属规则，否则门槛与 facts 会对同一批字节给出两种答案；但只要有
  一条记录的 `stat` 失败、或某个 store 根存在却不可列举（根、slug 子目录、day 目录任一层），静默就是
  `unavailable`——那条读不到的记录可能正是正在写入的那一条，“没找到”在这种时候是不成立的结论。根目录的
  “是目录 / 还是不存在”由**那一次** `os.stat` 的结果判定，不再补一次 `isdir`，否则第二次 `stat` 的 EIO 会被
  折成“根不存在”。facts 阶段的同类失败进 `session_store_unreadable` gap，让 verdict 至少是 `partial`。
- **幂等靠摘要而非时间**：先在内存里构建 facts 并取 `_facts_bytes()` 的摘要（与 `session_retrospective.py
  --out` 写出的字节完全相同：同一份 `json.dumps(sort_keys=True, indent=2, ensure_ascii=False)`、同一个结尾换行、
  且 `issue` 也按字符串传，因为 CLI 传的就是字符串，进出两端必须同字节），再和 `retrospective_index.py reports`
  里每一行的 `facts.sha256` 比对；`--skip-recorded` 只在读回状态为 `archived` 且摘要一致时跳过（坏行无法归属，
  所以 `unverified` 不能用来证明“已经做过”）。跳过时**不建尝试目录、不追加索引行**，只重写候选清单快照；工作区
  真的变了摘要才会变（多一个会话、多一条记录）。
- **跳过不会饿死后面的候选，也不会无限积累目录**：`--skip-recorded` 命中时继续看下一个，而不是直接返回
  `skipped-recorded`；每次探测是一次 facts 提取（秒级、零模型），`--max-probes`（默认 5）是成本上界。上界之外的
  候选靠回执里的**轮转游标** `probe_cursor` 在后续轮次轮到（每次成功提取后更新，跳过与失败时也更新），否则固定列表
  `[已登记 × 5, 新]` 会永远只探前 5 个。某个候选的 facts 提取失败时本轮是 `unavailable`、`failed` 点名它，游标
  同样前移：留下不动会让一个坏工作区每小时占满预算并把后面的候选一直挡住，而“前移”不等于静默跳过——这一轮仍然
  非 0 且写明了是谁。本轮**完全没探测**的候选记在 `unprobed`（探测失败的那条路径也填），选中的候选之后的记在 `deferred`，命中的登记记在
  `skipped`，三者都不静默丢。
- **写失败是 outcome，不是用法错误**：facts 已写之后失败（`attempt.json` 写不下去）返回 `unavailable` +
  `partial: true` + `attempt.directory`（若回执文件已落盘则一并给 `attempt.record` 与 `record_bytes`），
  `attempt.facts.bytes` 是写入句柄 `fstat` 到的实际大小、`intended_bytes` 是应有字节数；写没走完时 `bytes`
  为 `null`（不填应有值），两者不同即说明写被截断。回执一旦开始写，`attempt.record` 就给出路径，`record_bytes`
  在大小未知时为 `null`——名字已知与大小未知分开写，不用 `null` 同时表示两件事。
  尝试目录一创建就进回执，父目录 `fsync` 失败也只降级为 `directory_durable: false` 而不隐藏目录。快照写失败
  不改结局：`ok: false` 与 `snapshot: {written: false, error}` 写明这轮缺的是durable 回执，stdout 的结论与退出码照旧。
  上次崩溃留下的**无可用回执**目录（缺文件、解析不了、或与 facts 摘要不符）由 `_residue` 在下一份回执里点名，
  既不删除也不冒领；回执完好且摘要一致的待分析目录不算 residue。
- **没有调用方指定的快照路径**：快照固定写 `<archive root>/retrospective-candidates.json`。曾经有过 `--out`，
  但它让一次跳过就能覆盖归档根内任意文件（包括两个索引），而设计 §9.3 只允许“一份候选清单”，所以该参数被删掉，
  而不是继续加白名单。
- **写入绑定的是目录句柄，而且句柄是逐段打开的**：从 `/` 开始按路径分量 `open(..., O_DIRECTORY|O_NOFOLLOW,
  dir_fd=)` 拿到归档根的 fd（不解析任何符号链接，换掉一个祖先目录会在打开这一步失败），之后新建尝试目录、打开
  尝试目录、写 facts / 回执、发布快照全部相对这个 fd（`os.open(..., dir_fd=)`、`os.replace(src_dir_fd=,
  dst_dir_fd=)`）。校验后、打开前的祖先替换因此被拒绝而不是被跟随；校验后已持有句柄的替换不会改变写入目标。
  `root_directory` 只负责“选对了根”，路径字符串本身不承担防替换的职责。句柄在 `evaluate` 的 `finally` 里关闭。
- **“没查”不等于“查过是干净的”**：`self_contamination` 只对路径作断言（`verified_absent`）；被采纳会话的
  `parent_thread_id` 不在 facts 里时记在 `ancestry_unverified`（无法追溯来历，不猜），会话没有任何工作区元数据时
  `verified_absent` 保持 `null`。
- **不可用不是可分析**：`unavailable` 有五个入口，回执的 `reason` 分开写：facts 提取抛错（不写任何目录）、
  运维工作区会话被检出（不写 facts）、facts 的 `verdict` 已是 `unavailable`（写尝试目录作为证据，仍非 0）、
  写盘失败（目录已存在，`partial: true`）、**索引有一行读不懂**（`retrospective_index_unusable`：不建尝试目录、
  不授权乙段，只重写候选清单快照）。
- **只写两处**：`<archive>/<issue>-<UTC stamp>/`（`issue-facts.json` + `attempt.json`；重名加 `-2` 后缀）
  与 `<archive>/retrospective-candidates.json`（每轮覆盖的候选清单与决策记录）。新摘要只写进新目录；同一摘要
  指向既有目录时不写（见上）——所以“目录只属于一组事实”，而不是“每次运行一个目录”。唯一的例外是索引不可读：
  那本轮根本不产出候选（`unavailable`），既不复用也不新建，只留下候选清单快照作为回执。`attempt.json` 是这次尝试
  的证据，不是登记：没有 `report.json` 就不会有索引行。
- **不自己调度**：没有 cron、没有 RPC、没有网络，也不会 `worktree archive`、开/关 issue、写 profile-state。

**乙段（按需或每日一次 Agent）**：对 `needs-analysis` 的候选跑本 skill：读 facts → 按指针开 ≤5 个切片 →
写 `report.md`/`report.json` → 校验器 exit 0 → `record`。每轮有界（建议每轮至多 1 个 issue），
跳过数量与原因要写在回执里，不能静默丢。

### 9.4 调度落点：Orca automations，不新建调度器

先例写在 [issue-sedimentation](issue-sedimentation.md) §10：定时任务用 automations（`trigger: 'scheduled'`），
**不新建调度器**，且配方只做只读。套到本设计：

- `--trigger hourly`（`AutomationSchedulePreset` 已有该预设）。
- `--precheck <甲段选择器>`：非 0 退出即 `skipped_precheck`，**不派发会话、零花费**——这是“没有候选的
  小时”的正确形态，也是每小时跑得起的前提。
- prompt 只做甲段 + 乙段，且写明“只读、不应用 proposal、不建 issue、不改文件”。
- 目标工作区用 §9.2 第 3 条的**专用运维工作区**；`--provider` 与模型按当前授权选，不在此文件里写死。
- 先在 `--disabled` 状态创建并手工跑一次，确认 `skipped_precheck` / `dispatched` / `completed` 三种路径
  都有回执，再启用。**启用是单独动作**，不由本设计授权。

### 9.5 客户端呈现：两层，别混

| 层 | 现成能力 | 结论 |
| --- | --- | --- |
| **运行层**（这工作在跑、跑了多久、成功还是被跳过） | automations 的 run 历史、runs dashboard、run 详情页（状态机含 `skipped_precheck`、用量归因） | 已可用，零 UI 开发 |
| **报告层**（这次复盘发现了什么） | 无 | 需新增只读面，设计见 [task-workbench §7.14](task-workbench/README.md#714-复盘报告面把-issue-retrospective-的结果放进来2026-12-01设计稿未实现) |

两层必须印**不同的事实**：run `completed` 只说明会话跑完了，`retrospective-index` 里 `archived` 才是
“报告已归档且读回匹配”。把前者当后者就是再造一个假状态。

### 9.6 边界（本节不改变的部分）

- 报告仍只写注册过的归档目录（或 §7.3 例外里的选择器尝试目录）+ 一行索引；不写 worktree、不改代码、不建/关 issue、
  不 `worktree archive`。
- `proposal` 永不自动应用；`not_applied: true` 由校验器强制，界面也不提供执行入口。
- 不聚合跨 issue、不做趋势、不评分排序（`retrospective_index.py metrics` 只列与对比）。
- 新增的只有“选候选 + 幂等”这一件只读工具（`retrospective_automation.py`，已实现）；其余是配置
  （automation 配方）与既有能力的使用。
