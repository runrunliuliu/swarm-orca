# Sidebar Global BOT Entry（重型推荐 Agent TUI）设计方案

> 状态：Draft（设计方案，尚未实现，不授权自动修改代码、创建分支或部署）

## 1. 背景与目标

在 Orca 中，用户发起跨项目调研、架构规划、通用问答或编排控制（如调用全局 `orca-cli` / `swarm-orchestration` 等 skills）时，通常需要先选择某个仓库、新建或切入 worktree，再手动对比额度、选择重型 Agent 和模型。

本设计在左侧边栏 **Projects / Workspaces 区块上方** 增加一个与“项目”同级视觉风格的 **BOT** 独立区块/入口：
- 点击后进入独立的全局 `BOT` 主视图，支持**多 Tab 会话**，新建会话时默认启动 **Quota Routing `heavy` 档位推荐**的现有 TUI Agent（带推荐模型）；
- 运行在独立的全局专用目录（默认 `~/.orca/bot`，可配置），v1 仅依赖用户全局 skills（不耦合具体仓库路径）；
- 切走再切回时保留所有运行中的 PTY Tab 会话，页内提供新建 Tab 与带防误触确认的“按最新推荐重启”操作。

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

### 4.8 外置活上下文文件与跨模型接力（借鉴 Context-as-a-File 思想）

借鉴 *Context Language Models (CLMs)* “将工作上下文抽象为可编辑文件”的思想，但**不侵入、不改写各第三方 TUI Agent 自身的私有 harness 上下文**，而是在 `~/.orca/bot/` 目录下建立**外置分层工作记忆**：

#### 目录布局
```text
~/.orca/bot/
├── AGENTS.md                         # 受保护静态规则（只读约定、全局 skills 与上下文文件协议）
├── SCOREBOARD.md                     # 多 Tab / 多子 worktree 共享任务记分板（可选，v2 增强）
└── sessions/
    └── <tab-id>/
        ├── CONTEXT.md                # 该 Tab 的唯一活工作记忆（受保护目标区 + 可自由裁剪工作区）
        └── snapshots/                # 轻量快照 / 本地 git 审计（防误删、可 diff 回滚）
```

#### 与各 Agent 原生 Harness 的隔离原则
1. **不碰私有会话存储**：Claude Code / Codex / Gemini CLI 各自的 session 文件、compaction 和 tool-call 状态机保持原样，Agent 内部对话作为“短期执行缓冲”。
2. **保住商用 API Prefix Cache**：`AGENTS.md` 保持静态稳定；动态的 `CONTEXT.md` **不每轮自动拼入系统提示前缀**，只在会话启动或切模型接力时告知路径，运行期间由模型通过 Bash / 文件工具按需读取、精简和重写。
3. **单一事实源**：在 `AGENTS.md` 中约定跨重启、跨 Tab 的任务结论与状态以 `CONTEXT.md` 为准，避免与各 Agent 自带的 auto-memory 产生双写漂移。
4. **防误删与可审计**：`CONTEXT.md` 划分为“受保护目标 / 约束区”与“可自由裁剪工作区”，并保留本地轻量快照或 git 历史，防止模型改写时误删关键约束。

#### 分阶段落地
- **v1（预留骨架与轻量接力）**：首次初始化 `~/.orca/bot/` 时生成默认 `AGENTS.md` 与 `sessions/<tab-id>/CONTEXT.md` 模板；点“按最新推荐重启”时，可选保留同一 `tab-id` 的 `CONTEXT.md` 路径，让新拉起的推荐 Agent（如从 `claude · opus` 切到 `codex · o3`）在首轮直接读取接力。
- **v2（体验增强）**：在 `BotHeaderBar` 提供“整理上下文 → 切模型接力”一键流程，并补充多 Tab 共享的 `SCOREBOARD.md` 面板/快捷查看。

---

## 5. 涉及文件与改动范围预估

### Shared (`orca/src/shared/`)
- `constants.ts`：新增 `BOT_WORKTREE_ID` 及 `isSyntheticWorktreeId()` 辅助函数。
- `ui-chrome-types.ts`：`TopLevelView` 增加 `'bot'`。
- `global-settings-types.ts`：新增 `showBotSection?: boolean`、`botCwd?: string`。

### Main / Preload (`orca/src/main/`, `orca/src/preload/`)
- 新增极简 IPC（如 `bot:ensureCwd`）用于解析默认 `~/.orca/bot` 路径并在首次启动时创建目录。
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
3. **合成 worktree 隔离测试**：
   - `BOT_WORKTREE_ID` 不出现在 `WorktreeList` 且不触发 git preflight / repo 扫描。
4. **手工 / E2E 冒烟验证**：
   - 冷启动首次点击 BOT → 自动创建 `~/.orca/bot` → 启动 `heavy` 推荐 TUI；
   - 通过 `+` 再开第二个 BOT Tab → 两个会话并行独立运行；
   - 切到某个项目 worktree 操作后再点 BOT → 所有 Tab 与终端输出完整保留；
   - 运行中点重启/关闭触发确认 → 确认后干净退出旧进程并按最新推荐重拉起。

---

## 7. 已确认决策记录

1. **入口形态**：在左侧 `Projects` 区块正上方新增与“项目”同级风格的 `BOT` 独立区块（带 `+` 快捷新建）。
2. **防误触保护**：运行中重启或关闭 Tab 需经过轻量二次确认；已退出 Tab 直接执行。
3. **会话形态**：v1 即支持多 Tab 并行会话，复用 `BOT_WORKTREE_ID` 下的终端 Tab 管线。
4. **上下文管理**：采用外置活上下文文件分层方案（`~/.orca/bot/AGENTS.md` + `sessions/<tab-id>/CONTEXT.md` + 快照审计），不侵入各 Agent 原生 harness 与 Prefix Cache，支持跨模型重启接力。
