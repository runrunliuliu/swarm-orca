# Sidebar Global BOT Entry（重型推荐 Agent TUI）设计方案

> 状态：Draft（设计方案，尚未实现，不授权自动修改代码、创建分支或部署）

## 1. 背景与目标

在 Orca 中，用户发起跨项目调研、架构规划、通用问答或编排控制（如调用全局 `orca-cli` / `swarm-orchestration` 等 skills）时，通常需要先选择某个仓库、新建或切入 worktree，再手动对比额度、选择重型 Agent 和模型。

本设计在左侧边栏 **Projects / Workspaces 区块上方** 增加一个与“项目”同级视觉风格的 **BOT** 独立区块/入口：
- 点击后进入独立的全局 `BOT` 主视图，支持**多 Tab 会话**，新建会话时默认启动 **Quota Routing `heavy` 档位推荐**的现有 TUI Agent（带推荐模型）；
- 运行在独立的全局专用目录（默认 `~/.orca/bot`，可配置），v1 仅依赖用户全局 skills（不耦合具体仓库路径）；
- 切走再切回时保留所有运行中的 PTY Tab 会话，页内提供新建 Tab 与带防误触确认的“按最新推荐重启”操作。

### 1.1 预期目标与验收标准

1. **长期稳定的逻辑 BOT + 可随时替换的干净会话**：将“逻辑 BOT 身份 + 持久任务记忆”与“随时可丢弃/重开的原生 Agent 进程”彻底解耦。用户一直使用同一个 BOT，同时可以放心结束任何一个具体 Agent 会话；核心验收标准为：**全新 Agent 读取任务记忆后，能否准确恢复目标、关键决策、已完成事项和下一步，避免重复劳动**（而不是企图靠改写外置文件清空原生 harness 已加载的历史上下文）。
2. **入口极简、切换零中断、防误触**：发起跨项目重型 Agent 从多步操作压缩为 1 次点击；项目 worktree ↔ BOT 来回切换不污染 `activeWorktreeId`、**0 PTY 重启、0 终端输出丢失**、快捷键不误伤后台项目；运行中重启或关闭 Tab 必须经二次确认；推荐变更仅轻量提示、绝不打断当前对话。
3. **安全隔离与合法路由**：记忆固定存放在独立 `botHome`（默认 `~/.orca/bot`），与可配置的执行目录 `botCwd` 分离，防止私人记忆污染项目仓库；`BOT_WORKTREE_ID` 显式区分于项目 worktree 和 `FLOATING_TERMINAL_WORKTREE_ID`，不误继承远程 SSH/WSL 环境；Quota Routing 推荐走完整启动校验与 `reserveLaunch` 预占，自动路径不降级到 `standard`，也不得绕回已判定不可用/冷却的池。
4. **不伤原生 Harness 与可信记忆**：不修改各 Agent 私有 session 文件、不每轮拼入系统前缀（保住商用 API Prefix Cache）；确定性元数据（任务身份、Tab 绑定、派生 `SCOREBOARD.md`、有限快照）由 Orca 维护，语义整理与上下文裁剪由 Agent 用原生 Bash / Python 完成；普通临时问答默认不建任务，防目录膨胀。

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
    Route -->|1. heavy only| QR["quotaRouting.recommend(heavy)"]
    Route -->|2. routing unavailable| Def["settings.defaultAgent"]
    Route -->|3. configured but no heavy candidate| Notice["unavailable + cooldown detail"]
    QR --> Plan["buildAgentStartupPlan(agent, model)"]
    Def --> Plan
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

### 4.1 左侧边栏入口（与“项目”同级的单一全局 `BOT` 区块）
- **位置与样式**：位于 `SidebarNav` 下方、`SidebarHeader`（`Projects` / `Workspaces`）**正上方**，采用与 `SidebarHeader` 一致的分组视觉风格（`h-8` 标题行 + `text-xs font-semibold text-muted-foreground/80`），标题为 `BOT`。全局仅存在唯一一个 BOT，**标题行不放 `+` 按钮**（避免与 `Projects` 的“新增项目”语义混淆，新建会话 Tab 统一收口在主区域顶部 `BotTabBar` 的 `+`）。
- **交互与状态展示**：
  - 点击 `BOT` 条目切换到 `activeView === 'bot'`（高亮样式与侧边栏选中项一致）；若尚无任何 BOT Tab，自动创建一个默认 Tab 并启动推荐 TUI。
  - 区块内展示轻量状态摘要（如运行中 Tab 数、waiting / attention 状态点，复用 `AgentStateDot` / `AgentWorkingSpinner`），保持紧凑不挤压下方项目列表空间。
- **显隐配置**：`GlobalSettings` 新增 `showBotSection?: boolean`（默认 `true`，支持右键隐藏，设置页可重新打开）。
- **Paired Web Client 边界**：若配对 Web 客户端不支持本地全局 PTY，按 `isPairedWebClientWindow()` 规则隐藏入口或禁用启动。

### 4.2 顶层视图、导航隔离与会话保活（`AppWorkspaceShell` + `BotViewContainer`）
- **核心约束**：`AppWorkspaceShell.tsx` 中其他 `ActivePage` 子页面在切走时会 unmount；BOT 视图承载的是交互式 TUI，**不能在切走时销毁终端与 PTY**。
- **保活方式**（参照 `orca/src/renderer/src/components/TerminalWorkbenchContainer.tsx`）：
  - 首次打开 `activeView === 'bot'` 后将 `BotViewContainer` 标记为已挂载（lazy mount on first open，未点过 BOT 时零启动开销）。
  - 切到其他 `activeView` 时，通过 `hidden` + `inert` + `aria-hidden` 隐藏而非卸载；切回 `activeView === 'bot'` 时立即显示并恢复终端焦点（`focusTerminalTabSurface`），必要时触发一次 xterm `fit`。
  - 在 `AppWorkspaceShell.tsx` 中将 `'bot'` 加入自带页面顶栏的视图集合（不叠加多余的 36px 空 titlebar）。
- **导航、焦点与快捷键隔离**：
  - 切入 `activeView === 'bot'` **不得覆盖或污染 `activeWorktreeId`**，保证切回项目视图时原工作区上下文不变。
  - 当 `activeView === 'bot'` 时，全局终端/工作区快捷键（新建 tab、关闭 tab、切 tab、搜索等）必须定向到 BOT 视图，避免误操作后台隐藏的项目 worktree。
  - BOT 强制绑定本地执行宿主（`local`），不得错误继承当前后台项目的 SSH / WSL 远程运行时环境。

### 4.3 保留工作区标识、`botHome` 与 `botCwd` 分离
- **保留标识（不机械继承 Floating 特判）**：在 `orca/src/shared/constants.ts` 新增 `BOT_WORKTREE_ID = '__orca_bot__'`。
  - `FLOATING_TERMINAL_WORKTREE_ID` 在代码库中牵扯启动路由、会话恢复、移动端、浏览器等专用特判，**不能**机械抽成一个通用 `isSyntheticWorktreeId()` 全局替换；需按语义逐类显式区分“全局本地 BOT 工作区”与“Floating Terminal 工作区”，确保 `WorktreeList`、git 状态扫描、最近工作区持久化等跳过 `BOT_WORKTREE_ID`，同时不误带 Floating 的浏览器/浮窗耦合逻辑。
- **`botHome` 与 `botCwd` 分离**：
  - **`botHome`（固定记忆目录）**：固定为 `~/.orca/bot`（首次启动前由 main 进程 `mkdir({ recursive: true })` 确保存在），集中存放 `AGENTS.md`、`PROFILE.md`、`SCOREBOARD.md`、`sessions/` 与 `tasks/`。
  - **`botCwd`（独立执行目录）**：默认等于 `botHome`（`~/.orca/bot`），允许在 `GlobalSettings.botCwd` 单独配置为其他目录（如某个工作区根目录）；即使修改 `botCwd`，私人记忆仍留在 `botHome`，**绝不把私人任务记忆写进项目仓库**。
  - 若自定义 `botCwd` 不存在，启动前提示错误并允许一键回退至默认 `botHome`。
  - **为什么不默认 `~`**：避免部分 Agent CLI 在家目录启动时递归扫描无关文件或把临时产物写入 `~`。

### 4.4 Agent 推荐解析、预占与 heavy 锁定

新增纯函数模块 `resolveBotLaunchTarget`（便于单测覆盖），复用完整的 Quota Routing 启动链路（而不仅是静态 `advisory` 预览）：

1. **首选（`heavy-recommended`）**：调用 `window.api.quotaRouting.recommend({ taskTier: 'heavy', mode: 'advisory' })`，复核推荐有效期（避免使用过期 P0/P1 决策）并取 `topCandidate`：
   - 校验 `topCandidate.agent` 属于合法 `TuiAgent` 且本机已安装（在 PATH 可用）；
   - 通过 `quotaRoutingCandidateLaunchModel(agent, topCandidate)` 解析模型参数，按 Agent 能力完成参数适配；
   - 启动前执行 `reserveLaunch` 预占（启动失败时释放预占）。
2. **不自动降级 `standard`**：当 `heavy` 无可用候选（例如所有 `heavy` 池子处于 `pool_cooldown` / `pool_concurrency_full`、未配置 `heavy` 候选、决策过期或预占失败）时，直接返回 `unavailable` 并附带冷却/跳过原因摘要；不再查询 `taskTier: 'standard'`，也不借 `defaultAgent` 静默绕过路由判定。用户在菜单中显式点选已安装且未禁用的具体 CLI（`resolveBotAgentLaunchTarget`）保持原有候选/默认行为，作为极端情况下的手动逃生舱。
3. **唯一回退（`default-agent`，仅 routing 不可用/未配置）**：
   - 当 Quota Routing **未配置、配置报错或 recommend 调用失败**时，回落到 `settings.defaultAgent`（若未设置则取第一个已检测到的可用 `TuiAgent`）；
   - **防降级绕回漏洞**：当 Quota Routing 已配置且明确判定 `heavy` 候选不可用时，**禁止静默绕回硬拉**，改为在 BOT 页面明确展示不可用原因与冷却剩余时间，由用户显式选择“等待 / 手动指定其他可用 Agent / 打开 Quota Routing”。
4. **兜底状态（`unavailable`）**：若本机未检测到任何可用 TUI Agent，或 routing 已配置但 `heavy` 无可用候选，不启动空壳错误命令，而在 BOT 页面展示空状态卡片，给出检测说明、不可用原因与前往 Settings / Quota Routing 的按钮。

### 4.5 多 Tab 生命周期与防误触机制

BOT 视图下复用 `tabsByWorktree[BOT_WORKTREE_ID]` 支持**多 Tab 并行会话**。生命周期状态需显式区分 4 个正交维度，避免简化为单一 `running / exited` 导致误判：
- **视图挂载态**（`mounted / hidden`）：React 组件保活状态；
- **PTY 存活态**（`spawning / alive / exited`）：底层终端进程是否存在；
- **Agent 存活态**（`starting / ready / exited`）：TUI Agent 进程是否已进入可交互态或已退回 shell；
- **Agent 工作态**（`idle / working / waiting`）：复用现有终端状态检测，用于侧边栏与 Tab 状态点。

关键流转规则：
- **首次进入 BOT（尚无 Tab）**：切换 `activeView = 'bot'` → 确保 `botHome` / `botCwd` → `resolveBotLaunchTarget()` + 预占 → `buildAgentStartupPlan` 启动首个 Tab。
- **已有运行中 Tab 时再次点击 BOT**：仅切换 `activeView = 'bot'` 并聚焦上次激活的 BOT Tab，**不重新查询推荐、不重启任何进程**。
- **新建 Tab（主区域顶部 `BotTabBar` 的 `+`）**：实时执行 `resolveBotLaunchTarget()` 拉起独立 PTY，不影响已有 Tab；交互上**优先引导用新开 Tab 切任务或切模型**，减少原地杀进程。
- **进程退出后的处理**：保留终端输出以便查看，提供一键 **重新启动（按最新 heavy 推荐）**（已退出状态无需二次确认）。
- **安全重启顺序与防误触保护**：
  - 对**仍在运行中**的 Tab 点击“重启会话”或关闭按钮时，触发轻量二次确认（Popover / AlertDialog），防止误点丢失长上下文；
  - 确认重启后遵循 **“先校验新启动目标可用 → 对当前绑定任务留快照 → 再停止旧 PTY → 拉起新进程”** 的安全顺序，避免新目标不可用时把正在跑的旧会话白白杀掉。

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

### 4.8 外置任务级活上下文：确定性托管 + Agent 自主整理（吸收 CLM 上下文方法）

单一全局 BOT 的核心命题是：**让“逻辑 BOT 身份 + 持久任务记忆”与“随时可丢弃/重开的原生 Agent 会话”解耦**。第三方 TUI Agent 已经加载进自己会话窗口的历史无法通过改写外置文件清空；因此外置记忆的真实价值在于——**当跨任务切换、原生上下文变脏、进程退出或推荐模型切换时，可以放心开一个干净的新会话，让新 Agent 准确恢复目标、关键决策、已完成事项与下一步**。

借鉴 *Context Language Models (CLMs, arXiv:2609.37725)* “Context as a File + 原生 Bash/Python 维护 + 快照审计”的思想，但**把少量确定性机制（任务身份、Tab 绑定、派生索引、有限快照）交给 Orca，把语义理解与上下文裁剪留给 Agent**，兼顾灵活性与长期可靠性。

#### 目录布局（固定位于 `botHome = ~/.orca/bot/`）
```text
~/.orca/bot/
├── AGENTS.md                         # 静态规则（全局 skills 约定、记忆使用规范，按 Skill Evolution 迭代）
├── PROFILE.md                        # 长期跨任务偏好与环境常识（低频更新）
├── SCOREBOARD.md                     # 派生索引：由 Orca 根据 tasks/*/task.json 自动重建（消灭并发覆盖）
├── sessions/
│   └── <tab-id>.json                 # Orca 维护：当前 Tab 绑定的 taskId、上次快照时间等
└── tasks/
    ├── <task-id>/
    │   ├── task.json                 # Orca 维护：名称、状态 (active/paused/done)、更新时间
    │   ├── GOAL.md                   # 目标与硬约束（独立受保护文件，比 Markdown 注释更稳）
    │   ├── CONTEXT.md                # Agent 用原生 Bash / Python 自由裁剪、合并与重写的活记忆
    │   └── snapshots/                # 有限保留策略的轻量快照（防误删、支持 diff 回滚）
    └── archive/
        └── YYYY-MM/
            └── <task-id>/            # 已完结任务归档（保留最终结论，不进入热索引）
```

#### 关键设计约束（补齐长期运行脆弱点）
1. **普通问答默认不建任务**：临时查询、一次性脚本或闲聊直接在新 Tab 对话，**不创建 `tasks/<task-id>/`**；只有值得延续的多阶段工作才由用户或 Agent 显式建立/绑定任务，避免长期积累数百个无意义目录。
2. **`<task-id>` 确定性生成与展示名解耦**：`<task-id>` 由 Orca 在显式建任务时生成不可变 ASCII 目录名（如 `20261225-auth-migration-a3f9`），避免中文/空格在 Bash / Python 脚本中引发转义问题；可读标题存在 `task.json.title`，重命名任务不搬移目录；关联仓库、Issue 或 worktree 记在 `task.json` 的关联字段，不硬绑为主键。
3. **显式绑定优先 + 首轮轻量匹配兜底**：已绑定任务的 Tab 记在 `sessions/<tab-id>.json`，对话期间**不每条消息重扫历史**；未绑定的新 Tab 仅在冷启动首轮轻扫一次热索引 `SCOREBOARD.md`（不扫 `archive/`），明显续做某项时自动加载对应 `GOAL.md` + `CONTEXT.md`，临时问答直接回答零打扰。
4. **`SCOREBOARD.md` 作为可重建派生索引**：彻底消除多 Tab 并发写 `SCOREBOARD.md` 互相覆盖的竞态；同任务被多 Tab 同时修改 `CONTEXT.md` 时，通过文件 mtime / hash 检测做冲突提示。
5. **`GOAL.md` 与 `CONTEXT.md` 物理分离**：比单文件内的 Markdown 注释约束更可靠，Agent 可以放手用 Bash / Python 原地重写 `CONTEXT.md` 而不易误伤核心目标与红线约束。
6. **不依赖“Agent 永远记得主动写”**：应对额度耗尽、崩溃、突然退出等情况，Orca 提供显式检查点（重启/切任务/关闭前留快照）与 UI 可见状态（当前绑定任务、上次保存时间），而不是完全寄望于隐式自觉。

#### 三方权责分工（确定性 vs 语义）

| 角色 | 负责什么 | 明确不做 |
| --- | --- | --- |
| **Orca（确定性宿主机）** | 初始化 `botHome`；维护任务身份（`task.json`）与 Tab 绑定（`sessions/<tab-id>.json`）；从 `task.json` 重建 `SCOREBOARD.md`；管理有限快照、冲突提示与保留策略；目录安全隔离 | **不**调用额外 LLM 替 Agent 做外部硬压缩；**不**触碰各 Agent 私有 session 文件；**不**每轮把 `CONTEXT.md` 拼入系统提示前缀 |
| **运行中的 TUI Agent（语义作者）** | 理解任务、通过原生 Bash / Python 自主整理与原地裁剪 `CONTEXT.md`、记录关键决策与下一步、判断哪些知识值得保留；新会话冷启动读取绑定任务的 `GOAL.md` + `CONTEXT.md` 或 `SCOREBOARD.md` | 不绕过 Orca 破坏 `task.json` / `sessions/` 一致性；不擅自删改 `GOAL.md` 与 `AGENTS.md`；不往各家私有 auto-memory 重复双写 |
| **用户（最终审阅者）** | 决定哪些工作值得建任务、随时手改 `GOAL.md` / `CONTEXT.md` / `PROFILE.md`、通过轻量任务入口切换或归档、必要时按快照 diff 回滚 | 无需手工维护索引格式 |

#### 与各 Agent 原生 Harness、Hook 能力及 Prefix Cache 的演进边界
- **会话内 CLM（Intra-session）归各家 TUI，跨 TUI 持久层（Inter-session）归 Orca**：
  - 未来各主流 TUI（Claude Code / Codex / Gemini CLI 等）很可能在各自 harness 内原生实现类似 CLM 的实时上下文编辑与服务端 Suffix Cache Reuse；Orca **不通过本地 API Proxy 篡改各家的 `messages[]`**（避免协议校验失败、双脑状态分裂和上游更新脆弱性），从而零冲突地享受各家 TUI 未来的内建能力。
  - **对已开放 `context(raw)` 深度钩子的 Runtime（如 Pi）**：可直接配合开源扩展 `@lolipopshock/pi-clm` 实现会话内实时 CLM（并将 `~/.orca/bot/AGENTS.md` / 任务约束挂接至其 `steering`，配合 `reserve` / 紧凑 `budget` 与阶段性批量清理策略）。
  - **对仅开放旁路生命周期钩子的 TUI（如 Claude Code / Codex）**：可选利用 `SessionStart` / `PreCompact` / `Stop` 等外围 Hook 自动提示绑定任务路径或触发快照留痕，而不触碰其内部 `messages[]`。
  - **跨会话 / 跨 TUI / 跨模型的长期任务连续性**天然只能由站在所有 TUI 之上的 Orca 承接——这正是 `botHome` 外置任务层的长期护城河。
- **保住商用 API Prefix Cache**：`AGENTS.md` 与 `PROFILE.md` 保持静态/低频稳定；动态的 `GOAL.md` / `CONTEXT.md` / `SCOREBOARD.md` 仅在**启动、切换任务或接力时**按需读取，不每轮拼入系统提示前缀。

#### 分阶段落地路线（拆分为可独立验收的阶段）
- **v1.0（先把全局 BOT 做到每天愿意用）**：
  - `Projects` 正上方独立 `BOT` 区块 + 多 Tab + 切页保活 + `activeWorktreeId` / 快捷键 / 本地宿主隔离；
  - 明确的 `BOT_WORKTREE_ID` 本地工作区语义；
  - `heavy` 推荐 + 有效期复核 + `reserveLaunch` 预占 + 不自动降级 `standard` 的不可用提示 + 安全顺序重启与防误触确认；
  - 独立 `botHome` 与 `botCwd` 分离 + 基础模板（`AGENTS.md`、`PROFILE.md`）+ 支持手动建立和恢复任务。
- **v1.1（再把任务延续做到可信）**：
  - 显式 `sessions/<tab-id>.json` 任务绑定与 `tasks/<task-id>/task.json`；
  - 由 Orca 派生重建的 `SCOREBOARD.md`；
  - `GOAL.md` / `CONTEXT.md` 分离 + 有限快照保留与同任务并发写冲突提示；
  - **提前至 v1.1 的轻量 `Tasks` 下拉入口**（在 `BotHeaderBar` 展示当前绑定任务、上次保存时间与未保存风险，支持一键切换/归档）；
  - 跨 Agent 冷启动恢复质量验证。
- **v2 / 远期预留**：
  - “整理上下文 → 新开/切换推荐模型接力”一键流、`CONTEXT.md` 软体积提示与快照可视化 diff；
  - 若未来接入自托管开源模型 + CLM Harness（如 SGLang + Suffix Cache Reuse），可直接作为新 `TuiAgent` 接入 BOT，无缝演进至原生单层 CLM。

---

## 5. 涉及文件与改动范围预估

### Shared (`orca/src/shared/`)
- `constants.ts`：新增 `BOT_WORKTREE_ID`（与 `FLOATING_TERMINAL_WORKTREE_ID` 分开按语义判别）。
- `ui-chrome-types.ts`：`TopLevelView` 增加 `'bot'`。
- `global-settings-types.ts`：新增 `showBotSection?: boolean`、`botCwd?: string`。

### Main / Preload (`orca/src/main/`, `orca/src/preload/`)
- 新增 `bot-context-store.ts` 及对应 IPC（v1.0 负责 `botHome` / `botCwd` 初始化与基础模板；v1.1 补齐 `task.json`、`sessions/<tab-id>.json`、`SCOREBOARD.md` 派生重建、有限快照与并发写冲突检测）。
- 检查主进程中基于 `FLOATING_TERMINAL_WORKTREE_ID` 的保护分支，按语义显式接入 `BOT_WORKTREE_ID`（跳过 git 扫描与 repo 持久化，强制本地宿主，不继承 Floating 特判）。

### Renderer (`orca/src/renderer/src/`)
- `store/slices/ui/`：新增 `openBotPage`、`closeBotPage`（不污染 `activeWorktreeId`）以及 BOT 多 Tab 状态（区分挂载 / PTY / Agent 存活 / 工作态）。
- `components/sidebar/index.tsx` & `components/sidebar/SidebarBotSection.tsx`（新增）：在 `SidebarHeader`（Projects）正上方渲染与“项目”同级风格的单一全局 `BOT` 区块（不放 `+` 按钮，仅展示入口、Tab 数与运行状态点）。
- `app-shell/AppWorkspaceShell.tsx`：接入保活的 `BotViewContainer`、titlebar 排除规则与 BOT 态快捷键隔离。
- `components/bot/`（新目录）：
  - `BotViewContainer.tsx`（保活容器 + 多 Tab 渲染 + 焦点恢复）
  - `BotTabBar.tsx`（多 Tab 切换、`+` 新建、运行中关闭防误触确认）
  - `BotHeaderBar.tsx`（当前 Tab 会话信息、推荐变更轻量提示、安全顺序重启、v1.1 轻量 `Tasks` 下拉）
  - `bot-launch-target.ts`（`resolveBotLaunchTarget` 纯逻辑 + 有效期复核 + 预占 + heavy 锁定与不可用处理）
  - `use-bot-sessions.ts`（多 Tab 生命周期、新建与安全重启流）

---

## 6. 测试计划（单一职责与高信号原则）

1. **纯逻辑与路由预占单测**（`bot-launch-target.test.ts`）：
   - `heavy` 推荐有效时返回 `agent + launchModel + poolId` 并触发 `reserveLaunch`；启动失败时释放预占；
   - `heavy` 过期、全部不可用或预占失败时返回 `unavailable`，且不查询 `standard`、不静默回退 `defaultAgent`；
   - Quota Routing 未配置/配置错误/recommend 失败时回退 `defaultAgent`；手动指定 Agent 仍走 `resolveBotAgentLaunchTarget`；无可用本地 Agent 时返回 `unavailable`。
2. **导航、快捷键隔离、多 Tab 与保活单测**（`SidebarBotSection` / `ui-page-navigation` / `BotViewContainer`）：
   - 切入 `activeView: 'bot'` 不污染 `activeWorktreeId`，快捷键不误伤后台项目，不继承远程 SSH/WSL 环境；
   - 切走 `bot` 再切回时，恢复上次激活 Tab 且不重建任何已有 PTY；
   - 运行中重启按“先校验新目标 → 留快照 → 再停旧进程”执行，取消或新目标不可用时不杀旧进程；
   - `heavy` 推荐变更时仅显示提示 pill，不自动杀死当前会话。
3. **任务级上下文存储与一致性测试**（`bot-context-store.test.ts`）：
   - `botHome` 与自定义 `botCwd` 物理分离，不往 `botCwd` 写记忆文件；
   - `SCOREBOARD.md` 可从 `tasks/*/task.json` 确定性重建；
   - `GOAL.md` 与 `CONTEXT.md` 分离、有限快照留痕、同任务并发写冲突可检测。
4. **手工 / E2E 冒烟与任务恢复质量验收**：
   - v1.0：冷启动首次点击 BOT → 自动创建 `botHome` → 启动 `heavy` 推荐 TUI；多 Tab 并行；项目 ↔ BOT 切换保活；防误触重启；
   - v1.1：跨会话 / 跨 Agent 冷启动恢复验证——全新 Agent 读取 `GOAL.md` + `CONTEXT.md` 后能准确复述目标、关键决策、已完成事项与下一步，无需人工重复喂背景。

---

## 7. 已确认决策记录

1. **入口形态**：在左侧 `Projects` 区块正上方新增与“项目”同级风格的单一全局 `BOT` 区块（标题行不放 `+`，新建会话 Tab 统一在主区域 `BotTabBar` 的 `+` 完成）。
2. **防误触与安全重启**：运行中重启或关闭 Tab 需经过轻量二次确认；重启先校验新目标并留快照再停旧进程；优先引导新开 Tab。
3. **会话形态与隔离**：v1.0 支持多 Tab 并行与切页保活；切入 BOT 不污染 `activeWorktreeId`，显式区分 `BOT_WORKTREE_ID` 与 `FLOATING_TERMINAL_WORKTREE_ID`，强制本地宿主。
4. **分阶段与任务级活上下文**：将 `botHome`（固定 `~/.orca/bot`）与 `botCwd` 分离；确定性元数据（`task.json`、`sessions/<tab-id>.json`、派生 `SCOREBOARD.md`、有限快照）由 Orca 维护，语义整理与原地裁剪由 Agent 用原生 Bash / Python 完成，普通问答默认不建任务；按 **v1.0（可用全局 BOT）→ v1.1（可信任务延续 + 轻量 `Tasks` 下拉）** 分两阶段独立验收。
