# Sidebar Global BOT Entry（重型推荐 Agent TUI）设计方案

> 状态：Draft（设计方案，尚未实现，不授权自动修改代码、创建分支或部署）

## 1. 背景与目标

在 Orca 中，用户发起跨项目调研、架构规划、通用问答或编排控制（如调用全局 `orca-cli` / `swarm-orchestration` 等 skills）时，通常需要先选择某个仓库、新建或切入 worktree，再手动对比额度、选择重型 Agent 和模型。

本设计在左侧边栏 **Projects / Workspaces 区块上方** 增加一个与“项目”同级视觉风格的 **BOT** 独立区块/入口：
- 点击后进入独立的全局 `BOT` 主视图，支持**多 Tab 会话**，新建会话时默认启动 **Quota Routing `heavy` 档位推荐**的现有 TUI Agent（带推荐模型）；
- 运行在独立的全局专用目录（默认 `~/.orca/bot`，可配置），v1 仅依赖用户全局 skills（不耦合具体仓库路径）；
- 切走再切回时保留所有运行中的 PTY Tab 会话，页内提供新建 Tab 与带防误触确认的“按最新推荐重启”操作。

### 1.1 预期目标与验收标准

1. **单 BOT 长期跨任务不污染、不爆窗**：同一个全局 BOT（即使长期使用同一模型）连续或穿插处理多个跨项目任务时，可通过原生 Bash / Python 原地裁剪已完成任务的中间排查噪声，只留精简结论与状态，不污染后续任务推理。
2. **任务记忆与 PTY 进程解耦（可随时断点续传）**：在途任务总览（`SCOREBOARD.md`）与受保护目标/精简工作记忆（`CONTEXT.md`）沉淀在 `~/.orca/bot/` 文件中，不再绑死在某一次脆弱的 PTY 会话里；隔天重启同一模型、新开 Tab 或顺带切换推荐模型，都能直接续上而无需手工粘贴背景。
3. **入口极简、切换零中断、防误触**：发起跨项目重型 Agent 从多步操作压缩为 1 次点击；项目 worktree ↔ BOT 来回切换 **0 进程重启、0 终端输出丢失**；运行中重启或关闭 Tab 必须经二次确认；推荐变更仅轻量提示、绝不打断当前对话。
4. **安全隔离与不伤原生 Harness**：默认运行于 `~/.orca/bot`，`BOT_WORKTREE_ID` 不进入 `Projects` 列表、不触发 git 扫描；不修改各 Agent 私有 session 文件、不每轮拼入系统前缀（保住商用 API Prefix Cache）；关键节点自动留快照，防误删可 diff 回滚。

### 非目标（v1 不做）
- 不新增独立的 `deepagents` CLI 适配（复用现有 `TuiAgent` 集合）。
- 不做仓库级 skills 自动同步或跨仓库上下文注入（仅使用全局 skills 与用户可配置的 `cwd`）。
- 不把 BOT 暴露为左侧项目 / worktree 列表中的一项。
- 不在推荐变化时强行重启或打断正在进行的 TUI 对话。

---

## 2. UI 示意（深色 / 浅色）

### 深色主题

![Sidebar BOT TUI 深色示意](assets/sidebar-bot-tui-dark.png)

### 浅色主题

![Sidebar BOT TUI 浅色示意](assets/sidebar-bot-tui-light.png)

---

## 3. 核心架构与数据流

```mermaid
flowchart LR
    Sec["Sidebar: BOT 独立区块 (与 Projects 同级)"] --> View["activeView = 'bot'"]
    View --> Host["BotViewContainer (保活挂载 + 多 Tab)"]
    Host --> Tabs["BotTabBar (+ 新建 / 切换 / 关闭)"]
    Host --> Header["BotHeaderBar (当前 Tab 的 Agent/Model/Pool/cwd + 防误触重启)"]
    Host --> Route["resolveBotLaunchTarget()"]
    Route -->|1. heavy| QR["quotaRouting.recommend(heavy)"]
    Route -->|2. fallback| QRStd["quotaRouting.recommend(standard)"]
    Route -->|3. fallback| Def["settings.defaultAgent"]
    Route --> Plan["buildAgentStartupPlan(agent, model)"]
    Plan --> Pty["TerminalPane[] + BOT_WORKTREE_ID (cwd: ~/.orca/bot)"]
```

### 3.1 复用现有能力（避免重复造轮子）

| 层次 | 复用目标 | 参考位置 |
| --- | --- | --- |
| 侧边栏入口 | `SidebarNav` 顶部导航项模式 + 右键隐藏 | `orca/src/renderer/src/components/sidebar/SidebarNav.tsx` |
| 顶层视图切换 | `TopLevelView` 增加 `'bot'` + `openBotPage` | `orca/src/shared/ui-chrome-types.ts`、`orca/src/renderer/src/app-shell/AppWorkspaceShell.tsx` |
| 路由推荐 | `quotaRouting.recommend({ taskTier: 'heavy', mode: 'advisory' })` + `quotaRoutingCandidateLaunchModel` | `orca/src/renderer/src/hooks/useQuotaRoutingRecommendation.ts`、`orca/src/renderer/src/components/agent/agent-row-recommendation.ts` |
| 非项目终端承载 | 参照 `FLOATING_TERMINAL_WORKTREE_ID` 的保留 worktreeId 机制，新增 `BOT_WORKTREE_ID = '__orca_bot__'` | `orca/src/renderer/src/components/floating-terminal/use-floating-terminal-create-actions.ts` |
| TUI 启动命令构造 | `buildAgentStartupPlan` / `planAgentCliArgsSuffix` | `orca/src/renderer/src/lib/tui-agent-startup.ts` |

---

## 4. 详细模块设计

### 4.1 左侧边栏入口（与“项目”同级的独立 `BOT` 区块）
- **位置与样式**：位于 `SidebarNav` 下方、`SidebarHeader`（`Projects` / `Workspaces`）**正上方**，采用与 `SidebarHeader` 一致的分组视觉风格（`h-8` 标题行 + `text-xs font-semibold text-muted-foreground/80`），标题为 `BOT`，右侧提供 `+` 快捷新建会话按钮。
- **交互与状态展示**：
  - 点击 `BOT` 区块/条目切换到 `activeView === 'bot'`（高亮样式与侧边栏选中项一致）；若尚无任何 BOT Tab，自动创建一个默认 Tab 并启动推荐 TUI。
  - 点击标题行右侧 `+` 按钮直接切入 `activeView === 'bot'` 并新建一个 BOT Tab（按最新 `heavy` 推荐启动）。
  - 区块内展示轻量状态摘要（如运行中 Tab 数、waiting / attention 状态点，复用 `AgentStateDot` / `AgentWorkingSpinner`），保持紧凑不挤压下方项目列表空间。
- **显隐配置**：`GlobalSettings` 新增 `showBotSection?: boolean`（默认 `true`，支持右键隐藏，设置页可重新打开）。
- **Paired Web Client 边界**：若配对 Web 客户端不支持本地全局 PTY，按 `isPairedWebClientWindow()` 规则隐藏入口或禁用启动。

### 4.2 顶层视图与会话保活（`AppWorkspaceShell` + `BotViewContainer`）
- **核心约束**：`AppWorkspaceShell.tsx` 中其他 `ActivePage` 子页面在切走时会 unmount；BOT 视图承载的是交互式 TUI，**不能在切走时销毁终端与 PTY**。
- **保活方式**（参照 `orca/src/renderer/src/components/TerminalWorkbenchContainer.tsx`）：
  - 首次打开 `activeView === 'bot'` 后将 `BotViewContainer` 标记为已挂载（lazy mount on first open，未点过 BOT 时零启动开销）。
  - 切到其他 `activeView` 时，通过 `hidden` + `inert` + `aria-hidden` 隐藏而非卸载；切回 `activeView === 'bot'` 时立即显示并恢复终端焦点（`focusTerminalTabSurface`），必要时触发一次 xterm `fit`。
  - 在 `AppWorkspaceShell.tsx` 中将 `'bot'` 加入自带页面顶栏的视图集合（不叠加多余的 36px 空 titlebar）。

### 4.3 合成工作区与工作目录（`BOT_WORKTREE_ID` & `cwd`）
- **保留标识**：在 `orca/src/shared/constants.ts` 新增 `BOT_WORKTREE_ID = '__orca_bot__'`（与 `FLOATING_TERMINAL_WORKTREE_ID` 同级）。
  - 统一抽取 `isSyntheticWorktreeId(id)`，覆盖所有引用 `FLOATING_TERMINAL_WORKTREE_ID` 的守卫分支，确保 `WorktreeList`、git 状态扫描、最近工作区持久化等逻辑跳过 `BOT_WORKTREE_ID`。
- **默认 `cwd` 策略**：
  - 默认目录：`~/.orca/bot`（通过 main 进程 IPC 在首次启动 BOT 前 `mkdir({ recursive: true })` 确保存在）。
  - 可配置项：`GlobalSettings` 新增 `botCwd?: string`，为空时回落到 `~/.orca/bot`；若用户配置了自定义路径但目录不存在，启动前提示错误并允许一键改回默认目录。
  - **为什么不默认 `~`**：避免部分 Agent CLI 在家目录启动时递归扫描无关文件或把临时产物写入 `~`。

### 4.4 Agent 推荐解析与降级链

新增纯函数模块 `resolveBotLaunchTarget`（便于单测覆盖），输入为当前 `heavy` / `standard` 推荐快照、已检测到的本地 Agent 列表、以及 `settings.defaultAgent`：

1. **首选（`heavy-recommended`）**：调用 `window.api.quotaRouting.recommend({ taskTier: 'heavy', mode: 'advisory' })`，取 `indexQuotaRecommendations(decision).topCandidate`：
   - 校验 `topCandidate.agent` 属于合法 `TuiAgent` 且本机已安装（在 PATH 可用）；
   - 通过 `quotaRoutingCandidateLaunchModel(agent, topCandidate)` 解析 `launchModel`（`'default'` 表示不额外传 `--model`）。
2. **一级降级（`standard-recommended`）**：当 `heavy` 无可用候选（例如所有 `heavy` 池子处于 `pool_cooldown` / `pool_concurrency_full` 或未配置 `heavy` 候选）时，查询 `taskTier: 'standard'` 的推荐结果，在顶部状态条标注“已降级至 standard 推荐”及原因。
3. **二级降级（`default-agent`）**：当 Quota Routing 未配置、配置报错、或 `heavy` / `standard` 均无可用候选时，回落到 `settings.defaultAgent`（若未设置则取第一个已检测到的可用 `TuiAgent`）。
4. **兜底状态（`unavailable`）**：若本机未检测到任何可用 TUI Agent，不启动空壳错误命令，而在 BOT 页面展示空状态卡片，给出检测说明与前往 Settings / Quota Routing 的按钮。

### 4.5 多 Tab 生命周期与防误触机制

BOT 视图下复用 `tabsByWorktree[BOT_WORKTREE_ID]` 支持**多 Tab 并行会话**，每个 Tab 独立维护各自的 PTY 进程与会话元数据（`tabId`、`agent`、`model`、`poolId`、`source: 'heavy' | 'standard' | 'default'`、`startedAt`、`cwd`、`status: 'running' | 'exited'`）：

- **首次进入 BOT（尚无 Tab）**：
  1. 切换到 `activeView = 'bot'`；
  2. 确保 `botCwd` 存在；
  3. 执行 `resolveBotLaunchTarget()`；
  4. 调用 `buildAgentStartupPlan` 生成对应 Agent + 推荐模型的启动命令，在 `BOT_WORKTREE_ID` 下创建首个终端 Tab 并通过现有 PTY 管线启动。
- **已有运行中 Tab 时再次点击 BOT**：
  - 仅切换 `activeView = 'bot'` 并聚焦上次激活的 BOT Tab，**不重新查询推荐、不重启任何进程**。
- **新建 Tab（顶部 Tab 栏 `+` 或侧边栏 `BOT` 区块 `+`）**：
  - 每次新建 Tab 都实时执行 `resolveBotLaunchTarget()`，按当下最新的 `heavy` 推荐（及降级链）拉起独立 PTY，不影响已有 Tab 中的对话。
- **进程退出后的处理**：
  - 若用户在某个 Tab 内主动退出（`/exit`、Ctrl+C/D）或进程异常退出，保留终端输出以便查看，该 Tab 状态切为“已退出”，提供一键 **重新启动（按最新 heavy 推荐）**（已退出状态无需二次确认）。
- **防误触保护（运行中重启 / 关闭）**：
  - 对**仍在运行中**的 Tab 点击“重启会话”或关闭按钮时，触发轻量二次确认（Popover / AlertDialog，明确提示当前对话进程将被终止），防止误点丢失长上下文；进程已退出时直接执行，不做多余打扰。

### 4.6 顶部多 Tab 栏与极简状态条（`BotTabBar` + `BotHeaderBar`）

顶部紧凑布局，将绝大部分视口留给 TUI：
- **Tab 栏（`BotTabBar`）**：展示当前所有 BOT Tab（标题默认 `<agent>` 或 `<agent> · <model>`，带运行态/退出态状态点）、关闭按钮（运行中触发防误触确认）以及 `+` 新建 Tab 按钮。
- **当前 Tab 状态条（`BotHeaderBar`）**：
  - **左侧**：当前激活 Tab 的会话徽标：`Agent` · `Model`（非 `default` 时显示）· `Pool`（来自 Quota Routing 时显示，hover 展示 `formatPoolHintTooltip` 详情）· `cwd`（可点击复制或打开目录）。
  - **中间 / 右侧动态提示**：后台以现有 `useLiveDecision` 机制订阅 `heavy` 推荐新鲜度；若最新 `topCandidate` 与当前 Tab 不同（例如原池子进入 cooldown 或出现 P0/P1 更高优先级池子），仅显示轻量 pill（如 `推荐已更新: <agent>/<model>`），点击可选择**新开 Tab 使用新推荐**或**重启当前 Tab（带防误触确认）**，**绝不自动打断当前对话**。
  - **右侧操作**：
    - `重启当前会话`（运行中需二次确认，按最新 `heavy` 推荐重启）
    - `打开 Quota Routing` 快捷图标（仅当 Quota Routing 已启用时显示）
    - `目录 / 设置` 快捷入口

### 4.7 Skills 使用边界（v1）
- v1 **仅依赖全局 skills**（例如 `~/.agents/skills/` 以及用户通过 Orca Skills 页面共享给对应 Agent 的全局目录）。
- BOT 不自动扫描或软链特定仓库的私有 skills，避免 `orca/` 耦合仓库结构。
- 若某个推荐 Agent（如 Claude Code / Codex）不直接读取 `~/.agents/skills/`，通过 Orca 现有 Skills 共享功能完成一次共享即可。

### 4.8 外置活上下文管理：单 BOT 跨任务演进与断点续传（吸收 CLM 上下文方法）

单一全局 BOT 的核心挑战不仅是“切换推荐模型”，更在于**哪怕一直使用同一模型，也要长期、连续、穿插地处理多个跨项目任务**：传统 append-only 会话会迅速积累跨任务噪声并触发硬压缩，而频繁重开会话又会导致在途状态和历史结论丢失。

借鉴 *Context Language Models (CLMs, arXiv:2609.37725)* 的上下文管理方法，同时尊重第三方 TUI Agent 各自闭环 harness 与商用 API 仅支持 Prefix Caching 的现实约束，在 `~/.orca/bot/` 建立**外置分层活上下文体系**（同时顺带解锁跨模型无损接力）。

#### 目录布局与三层稳定记忆（Tab 与任务解耦）
**核心原则**：Tab 只是临时的执行窗口，**任务（`<task-slug>`）才是持久化记忆单位**；任何 Tab 都可以随时接手、穿插或切换任务，关闭或重开 Tab 不会丢失任务绑定。

```text
~/.orca/bot/
├── AGENTS.md                         # 静态受保护规则（全局 skills 约定、上下文维护策略，可按 Skill Evolution 迭代）
├── PROFILE.md                        # 长期跨任务偏好与环境常识（常用仓库拓扑、沟通/工程约定，低频更新）
├── SCOREBOARD.md                     # 热集合索引：仅保留当前 Active / Paused 在途任务（控制在 ~10–20 条以内）
└── tasks/
    ├── <task-slug>/
    │   ├── CONTEXT.md                # 该任务的唯一活工作记忆（受保护目标区 + 可自由裁剪工作区）
    │   └── snapshots/                # 变更 / 重启 / 切任务前自动快照（对应 context_snapshots，防误删、可 diff 回滚）
    └── archive/
        └── YYYY-MM/
            └── <task-slug>/          # 已完结任务归档（保留最终结论，不进入日常热扫描）
```

`CONTEXT.md` 默认模板显式划分受保护区与可编辑区：
```markdown
## Protected: Goal & Constraints
<!-- 模型只读不可删除：由用户或初始任务确立的核心目标与硬约束 -->

## Working Context
<!-- 模型通过原生 Bash / Python 原地裁剪、合并与重写，禁止写成 append-only 流水账 -->
```

#### 任务生命周期、并发隔离与冷启动找回
1. **生命周期与归档（防记分板膨胀）**：任务遵循 `Active → Paused → Done` 流转。完结后由 Agent 浓缩最终结论并移入 `tasks/archive/YYYY-MM/<task-slug>/`，同时从 `SCOREBOARD.md` 移除，确保热索引长期轻量。
2. **多 Tab 并发写隔离**：多 Tab 并行工作时，各任务正文天然隔离在各自的 `tasks/<task-slug>/CONTEXT.md` 中互不踩踏；全局 `SCOREBOARD.md` 仅在任务创建/状态变更/归档时低频更新，且通过原子写（写临时文件后 `mv` 替换）或按任务元信息汇总，避免多 Tab 同时改写造成覆盖。
3. **冷启动找回（隔天打开直接续做）**：
   - **v1（零 UI 成本）**：在 `AGENTS.md` 约定新会话启动后先读取 `SCOREBOARD.md`（仅几十行、开销极低），若存在 `Active / Paused` 任务则简短列出，由用户决定续做哪项或开启新任务；
   - **v2（UI 增强）**：在 `BotHeaderBar` 增加轻量 `Tasks` 下拉/抽屉，直接展示在途任务列表与关联的 `CONTEXT.md`，点击即可切换续做；当某份 `CONTEXT.md` 超过软阈值（如 ~300 行）时显示轻量“建议精简”提示。

#### 核心方法借鉴（5 条可落地做法）
1. **原生 Bash / Python 程序化维护（不造专用 Memory API / MCP）**：重型 TUI Agent 天生具备 Bash / Python 执行能力，直接通过通用命令行/脚本对 `CONTEXT.md`、`SCOREBOARD.md` 执行切片、正则提取、批量去重与原地覆盖，零样本即可工作。
2. **原地裁剪而非只追加（Edit-in-Place）**：鼓励模型把冗长的排查过程浓缩为结论、删除已完成或过时步骤，避免记忆文件退化为只增不减的日志。
3. **受保护区 + 自由编辑区**：锁死核心目标与约束，防止模型在积极裁剪上下文时误删红线条件。
4. **结构化记分板（`SCOREBOARD.md`）解耦多任务日志**：BOT 并行调度多个 worktree 或多 Tab 时，只把 `Task / Repo / Worktree / Status / Next` 回写到记分板，避免把大段子 Agent 终端输出灌进主对话窗口。
5. **Skill Evolution 持续优化策略**：将“何时更新、如何精简、何时归档”写在静态 `AGENTS.md`（或全局 skill）中，通过实际使用反馈直接迭代自然语言指令，无需改动 Orca 代码或模型权重。

#### 三方权责分工（明确谁管什么）

| 角色 | 负责什么 | 明确不做 |
| --- | --- | --- |
| **Orca（宿主机 / 护栏）** | 初始化 `~/.orca/bot/`（`AGENTS.md`、`PROFILE.md`、`SCOREBOARD.md`、`tasks/`）；启动/重启 PTY 时注入路径环境变量（`ORCA_BOT_HOME`、`ORCA_BOT_TASKS_DIR`、`ORCA_BOT_SCOREBOARD_FILE`、`ORCA_BOT_ACTIVE_TASK`）；在变更、重启前、关闭前自动留快照；提供软体积提示（v2） | **不**调用额外 LLM 替 Agent 做外部硬压缩；**不**触碰各 Agent 私有 session 文件；**不**每轮把 `CONTEXT.md` 拼入系统提示前缀 |
| **运行中的 TUI Agent（唯一内容作者）** | 使用原生 Bash / Python 自主维护 `tasks/<task-slug>/CONTEXT.md`、更新 `SCOREBOARD.md`、归档已完结任务至 `tasks/archive/`；新会话冷启动先扫 `SCOREBOARD.md`；收到交接提示时收口整理最新进展 | 不删改 `AGENTS.md` 及 `CONTEXT.md` 的 `Protected` 区；不往各家私有 auto-memory 重复双写任务状态 |
| **用户（最终审阅者）** | 随时直接打开 Markdown 手改、增删硬约束或更新 `PROFILE.md`；模型改坏时通过快照 diff 回滚；决定续做、归档或新开 Tab | 无需手工维护繁琐格式 |

#### 与各 Agent 原生 Harness 及 Prefix Cache 的隔离边界
- **不侵入私有会话**：Claude Code / Codex / Gemini CLI 各自的 session 存储、compaction 与 tool-call 状态机完全原样运行，作为“短期执行缓冲”。
- **保住商用 API Prefix Cache**：`AGENTS.md` 与 `PROFILE.md` 保持静态/低频稳定；动态的 `SCOREBOARD.md` 与 `CONTEXT.md` 仅在**启动、切换任务或切模型接力时**按需读取，不每轮拼入系统提示前缀。

#### 分阶段演进
- **v1（任务级记忆骨架 + 快照 + 冷启动找回）**：初始化 `~/.orca/bot/` 目录骨架与默认模板；启动 PTY 时注入 `ORCA_BOT_*` 路径环境变量；关键节点自动留快照；新会话按 `AGENTS.md` 自动读取 `SCOREBOARD.md` 找回在途任务；重启 Tab 时保留当前关联的 `ORCA_BOT_ACTIVE_TASK` 路径，实现同模型/跨模型无损续做。
- **v2（自整理接力流 + Tasks 抽屉 + 软体积提示）**：在 `BotHeaderBar` 提供“整理上下文 → 切模型接力”一键流程（先向当前运行中的 TUI 发送自整理指令，等当前模型写完 `CONTEXT.md` 后再停旧 PTY 起新模型），增加 `Tasks / Scoreboard` 快捷抽屉、快照 diff 回滚入口以及 `CONTEXT.md` 超软阈值提醒。
- **远期预留**：若未来接入自托管开源模型 + CLM Harness（如 SGLang + Suffix Cache Reuse），可直接作为新 `TuiAgent` 接入 BOT，无缝演进至原生单层 CLM。

---

## 5. 涉及文件与改动范围预估

### Shared (`orca/src/shared/`)
- `constants.ts`：新增 `BOT_WORKTREE_ID` 及 `isSyntheticWorktreeId()` 辅助函数。
- `ui-chrome-types.ts`：`TopLevelView` 增加 `'bot'`。
- `global-settings-types.ts`：新增 `showBotSection?: boolean`、`botCwd?: string`。

### Main / Preload (`orca/src/main/`, `orca/src/preload/`)
- 新增 `bot-context-store.ts` 及对应 IPC（如 `bot:ensureHome`、`bot:snapshotTaskContext`）：
  - 解析默认 `~/.orca/bot`（或自定义 `botCwd`），首次初始化 `AGENTS.md`、`PROFILE.md`、`SCOREBOARD.md`、`tasks/` 与 `tasks/archive/` 目录骨架；
  - 在变更 / 重启前 / 关闭前自动写入 `tasks/<task-slug>/snapshots/` 轻量快照。
- 启动 BOT PTY 时注入环境变量 `ORCA_BOT_HOME`、`ORCA_BOT_TASKS_DIR`、`ORCA_BOT_SCOREBOARD_FILE` 与（如有）`ORCA_BOT_ACTIVE_TASK`。
- 检查主进程中基于 `FLOATING_TERMINAL_WORKTREE_ID` 的保护分支，确保 `BOT_WORKTREE_ID` 不被当作 git worktree 扫描或持久化进 repo 列表。

### Renderer (`orca/src/renderer/src/`)
- `store/slices/ui/`：新增 `openBotPage`、`closeBotPage`（在 `ui-slice-view-actions.ts`）以及 BOT 会话元数据状态。
- `components/sidebar/index.tsx` & `components/sidebar/SidebarBotSection.tsx`（新增）：在 `SidebarHeader`（Projects）正上方渲染与“项目”同级风格的 `BOT` 区块（含 `+` 新建会话按钮与运行状态点）。
- `app-shell/AppWorkspaceShell.tsx`：接入保活的 `BotViewContainer` 及 titlebar 排除规则。
- `components/bot/`（新目录）：
  - `BotViewContainer.tsx`（保活容器 + 多 Tab 渲染 + 焦点恢复）
  - `BotTabBar.tsx`（多 Tab 切换、`+` 新建、运行中关闭防误触确认）
  - `BotHeaderBar.tsx`（当前 Tab 会话信息、推荐变更轻量提示、运行中重启防误触确认）
  - `bot-launch-target.ts`（`resolveBotLaunchTarget` 纯逻辑 + 降级链）
  - `use-bot-sessions.ts`（多 Tab PTY 生命周期、退出检测、新建与重启流）

---

## 6. 测试计划（单一职责与高信号原则）

1. **纯逻辑单测**（`bot-launch-target.test.ts`）：
   - `heavy` 推荐可用时返回 `agent + launchModel + poolId`；
   - `heavy` 全部 cooldown / 不可用时降级到 `standard`；
   - Quota Routing 未配置或异常时降级到 `defaultAgent`；
   - 无可用本地 Agent 时返回 `unavailable`。
2. **导航、多 Tab 与保活单测**（`SidebarBotSection` / `ui-page-navigation` / `BotViewContainer`）：
   - `activeView: 'bot'` 切换与持久化 / 回退行为；
   - 切走 `bot` 再切回时，恢复上次激活 Tab 且不重建任何已有 PTY；
   - 新建 Tab 使用当下最新推荐，不影响其他运行中的 Tab；
   - 运行中重启 / 关闭触发防误触确认，已退出 Tab 直接执行；
   - `heavy` 推荐变更时仅显示提示 pill，不自动杀死当前会话。
3. **合成 worktree 隔离与任务级上下文存储测试**（`bot-context-store.test.ts`）：
   - `BOT_WORKTREE_ID` 不出现在 `WorktreeList` 且不触发 git preflight / repo 扫描；
   - 首次初始化创建 `AGENTS.md`、`PROFILE.md`、`SCOREBOARD.md` 与 `tasks/` 骨架（不覆盖已有文件）；
   - 重启前自动落盘 `tasks/<task-slug>/snapshots/` 快照，且重启后保留当前 `ORCA_BOT_ACTIVE_TASK` 绑定。
4. **手工 / E2E 冒烟验证**：
   - 冷启动首次点击 BOT → 自动创建 `~/.orca/bot` 骨架 → 启动 `heavy` 推荐 TUI 并自动读取 `SCOREBOARD.md`；
   - 通过 `+` 再开第二个 BOT Tab → 两个会话并行独立运行、各自读写独立 `tasks/<task-slug>/CONTEXT.md`；
   - 切到某个项目 worktree 操作后再点 BOT → 所有 Tab 与终端输出完整保留；
   - 运行中点重启/关闭触发确认 → 确认后先留快照、干净退出旧进程，并按最新推荐重拉起接力同一任务上下文。

---

## 7. 已确认决策记录

1. **入口形态**：在左侧 `Projects` 区块正上方新增与“项目”同级风格的 `BOT` 独立区块（带 `+` 快捷新建）。
2. **防误触保护**：运行中重启或关闭 Tab 需经过轻量二次确认；已退出 Tab 直接执行。
3. **会话形态**：v1 即支持多 Tab 并行会话，复用 `BOT_WORKTREE_ID` 下的终端 Tab 管线。
4. **外置任务级活上下文与权责**：以“单 BOT 长期跨任务不污染、可断点续传”为核心目标（兼顾跨模型接力），将记忆单位从 Tab 解耦为任务（`AGENTS.md` + `PROFILE.md` + `SCOREBOARD.md` + `tasks/<task-slug>/CONTEXT.md` + `tasks/archive/` + 快照审计）；Orca 只管目录骨架、环境变量指针与快照护栏，TUI Agent 通过原生 Bash / Python 自主原地裁剪、归档与冷启动找回，不侵入各 Agent 私有 harness 与商用 API Prefix Cache。
