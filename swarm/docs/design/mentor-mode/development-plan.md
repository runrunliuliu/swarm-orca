# 辅导者模式（Mentor Mode / 强带弱全程监督）开发计划

状态：设计草案（未实施，未授权部署/发布/Agent 启动）。
本文遵循公共仓库边界：文中仓库名、分支名、模型角色与运行标识均为脱敏占位，不含私有主机、账号、profile 路径或真实 Run ID。

---

## 1. 背景与定位

### 1.1 要解决的问题

日常开发 issue 时，现有启动形态存在明显断层：

| 现有形态 | 特点 | 痛点 |
| --- | --- | --- |
| `Single agent` | 单 worktree 起 1 个 TUI Agent | 用强模型配额消耗快；用弱模型容易中途走偏、陷入无效重试，到交付审查才发现返工 |
| `Swarm Coordinator` | 重型多 Worker 编排 + start grant + 独立审查 | 对单个中等复杂度 issue 过重，启动和协调开销高 |
| `Peer Swarm` | 无 LLM Coordinator 的并行探索 | 面向对照/探索实验，不是日常单 issue 强带弱开发 |

历史上手动实践验证过一种高性价比跑法——**强带弱 + 全程盯着**：由便宜/高配额的弱模型做主力执行（读代码、改文件、跑测试），由稀缺的强模型作为**只读辅导者**全程保持上下文，在关键节点把关和纠偏。

本计划的目标是把这种跑法产品化为 Orca 的一等启动形态：**在「新建工作区并自动启动 Agent」的基础上，同时拉起执行者与辅导者两个 TUI Agent，自动分屏展示，并通过 Orca 原生 `orchestration` 通道完成可靠的双向交互。**

### 1.2 目标与非目标

**目标（MVP：M0–M2）**：
1. 在 Orca「新建工作区」入口新增「辅导协作（Mentored）」启动形态，支持同时选择**执行者 Agent（主力写代码）**与**辅导者 Agent（只读把关）**。
2. 创建 worktree 后，在同一个工作区内自动拉起 **2 个 TUI 终端（默认左右分屏）**，建立轻量双人 `orchestration` Run，并将各自角色指令、Run 坐标与对端句柄互相注入。
3. 两个 TUI Agent 通过 `orca orchestration` 原生消息机制（`ask`/`reply`/`send`/`wait`）在固定检查点双向交互，辅导者**只读不写**，执行者**独占写入**。
4. 兼容现有交付门禁：辅导者终端不会在空闲/常驻时误阻塞「交付」入口，支持一键释放辅导者或直接人工往任意一侧 TUI 插话接管。

**非目标（明确不做）**：
- **不做逐回合 PTY 轮询 / 全量终端抄送**：绝不让强模型每回合重读弱模型的全部终端输出（那样强模型 token 消耗会反超单兵，得不偿失）。采用「长会话常驻 + 节点事件唤醒」。
- **不新增一套平行通信协议**：直接复用 Orca 已有 `orchestration` mailbox 与消息投递回执，不基于裸 `terminal send/read` 拼装双向聊天。
- **不引入 Strict Swarm 的 start grant / 多 Worker 并发调度**：辅导模式固定为 `1 执行者 + 1 辅导者`，不派生第三者，不改动 `swarm` / `peer` 既有契约。
- **不在 `orca/` 硬编码私有模型清单或配额策略**：Agent 与模型选择完全复用 Orca 现有 `AgentCombobox` / 宿主模型目录；自动分档接入 `auto-evolve` 与 `quota-routing` 放到 M4（在 M3 实机数据验证有效之后）。

---

## 2. 核心架构与协作协议

### 2.1 运行时拓扑

```text
+-----------------------------------------------------------------------+
|                       Orca Worktree (单一独立分支)                      |
|                                                                       |
|  +-------------------------------+  +-------------------------------+ |
|  |  左 Pane: 执行者 TUI (Worker)  |  |  右 Pane: 辅导者 TUI (Mentor)  | |
|  |  - 弱模型 / 高配额执行主力      |  |  - 强模型 / 只读顾问           | |
|  |  - 独占 worktree 写入权限      |  |  - 禁止修改/提交代码            | |
|  |  - 写代码、跑测试、回传证据     |  |  - 审方案、看 diff、破卡点      | |
|  +---------------+---------------+  +---------------+---------------+ |
|                  |                                  |                 |
|                  |    orca orchestration (轻量 Run)   |                 |
|                  +---- ask / reply / send / wait ---+                 |
|                        (结构化投递回执 + 线程关联)                      |
+-----------------------------------------------------------------------+
                                  |
                      人工随时可直接在左/右任意 TUI 插话接管
```

### 2.2 为什么复用 `orchestration` 而不是裸 `terminal send`

- **防输入流碰撞**：两个 TUI 同时在跑时，裸 `terminal send` 容易在对方正在输出或未就绪时把文本糊进 PTY，丢失或破坏输入。
- **带回执的阻塞等待**：`orca orchestration` 已实现 mailbox、线程关联、`ask`/`reply` 阻塞等待与投递确认（代码位于 `orca/src/main/runtime/rpc/methods/orchestration/messaging/`），无需重复建设。
- **双终端生命周期可见**：通过轻量 Run 绑定两个终端句柄，工作区状态、释放清理和后续 `issue-retrospective` 复盘都能自然读到双方交互轨迹。

### 2.3 「常驻会话 + 事件唤醒」的 4 个固定检查点

辅导者保持在同一个长会话内（保留全局架构心智与 KV cache），仅在以下 4 个边界被执行者唤醒：

| 检查点 | 触发时机 | 执行者上报内容 | 辅导者动作 |
| --- | --- | --- | --- |
| **1. Plan Gate** | 读完代码、**首次修改文件前** | 根因/思路、拟改文件清单、验证命令 | 拍板放行，或指出盲区/更简方案 |
| **2. Milestone** | 每完成一个子步骤或一组核心文件 | `git diff --stat` + 变更摘要 + 局部测试结果 | 快速核查是否走偏、是否引入过度抽象 |
| **3. Stuck / Scope Drift** | 同一报错/测试连挂 2 次，或需修改原清单外文件 | 最小复现输出 + 已尝试排查路径 | 只读查源码后给出定向定位与下一步动作 |
| **4. Pre-Delivery** | 全部改动与验证命令跑通后 | 完整 `git diff` 摘要 + 测试命令与结果 | 审查边界条件、是否夹带无关改动，确认过关 |

**硬约束（写入双方角色协议）**：
- **单写者原则**：辅导者严禁执行任何写文件、修改 git 状态、commit 或运行有副作用命令的操作；所有代码修改只能由执行者完成。
- **轮次止损**：同一卡点经辅导者指导 **2 轮** 后执行者仍无法解决，双方停止拉扯，由辅导者输出简明阻塞摘要，交给人工插话或接管，防止无限循环空耗配额。
- **不替用户交付**：双方均无权自动 `git push`、合并或部署，收尾仍走 Orca 既有交付流程。

---

## 3. UI 形态设计与草图

### 3.1 草图 A：新建工作区卡片（`NewWorkspaceComposerCard`）

位置：复用 `orca/src/renderer/src/components/new-workspace/NewWorkspaceComposerLaunchModeSection.tsx` 的 `Start with` 分段控件，在 `Single agent` 与 `Swarm Coordinator` 之间（或作为第 2 项）增加 **`Mentored`（辅导协作）**。

选中 `Mentored` 后：
- 上方主 Agent 选择器语义明确为 **执行者（Worker）**；
- `Start with` 下方展开紧凑配置块，选择 **辅导者（Mentor）** Agent、布局选项（默认左右分屏），并展示只读摘要与预期提示。

```text
+-------------------------------------------------------------------+
|  New Workspace                                                [x] |
+-------------------------------------------------------------------+
|  Project       [ acme/web-app (main)                         v ]  |
|  Start from    [ #381 fix(auto-evolve): ...                  x ]  |
|                                                                   |
|  Agent (Worker · 执行主力)                                    [⚙] |
|  [ Codex  ·  gpt-5.3-codex  (高配额推荐)                     v ]  |
|                                                                   |
|  Start with                                                       |
|  +--------------+----------------+------------------+-----------+ |
|  | ◇ Single     | ◆ Mentored     | ◈ Swarm          | ◎ Peer    | |
|  +--------------+----------------+------------------+-----------+ |
|  |                                                              | |
|  |  Mentor Agent (辅导者 · 只读强模型)                           | |
|  |  [ Claude Code  ·  claude-opus                            v ] | |
|  |                                                              | |
|  |  Layout   (●) 左右分屏（推荐）   ( ) 双标签页                  | |
|  |                                                              | |
|  |  Summary: Worker = Codex · Mentor = Claude Code (read-only)  | |
|  |           Task = issue #381 · 4 checkpoints (Plan→Verify)    | |
|  |  Hint:    将同时启动两个 TUI 终端并自动建立对话通道；          | |
|  |           辅导者只读把关，不直接改代码，随时可手动插话。        | |
|  +--------------------------------------------------------------+ |
|                                                                   |
|  > Advanced                                                       |
|                                                                   |
|  Note (optional)                                                  |
|  +--------------------------------------------------------------+ |
|  | 重点关注交付确认框里的 HEAD 漂移提示，不要改动状态机终态...      | |
|  +--------------------------------------------------------------+ |
|                                                                   |
|                                        [ Cancel ] [ Create ⌘↵ ]   |
+-------------------------------------------------------------------+
```

**交互细节**：
- `Mentored` 模式下，**必须同时选定 Worker 与 Mentor**（允许同 CLI 不同模型，也允许跨 CLI 组合），任一缺失时禁用主按钮 `Create`。
- **基于现有 Agent 推荐自动区分强弱档**：复用 `AgentCombobox` 与 `useQuotaRoutingRecommendation`，给 `AgentCombobox` 暴露可选 `taskTier?: TaskTier`：
  - **Worker** 走 `taskTier: 'standard'`（默认，或沿用 issue 自身分档），推荐高配额执行主力；
  - **Mentor** 固定走 **`taskTier: 'heavy'`**（与 Auto Evolve Reviewer 选择器一致），由路由器优先推荐 `deep` 类强模型 profile 候选，并通过 `onRecommendedSelect` 自动透传推荐的 `modelId` 到辅导者启动参数（仍保留用户手动任选其他 Agent 的自由度）。
- 不持久化为全局默认起步方式（与 `swarm` 一致，每次新建工作区显式选择，避免简单任务误开双终端）。
- `promptDelivery` 对两侧均使用 `submit-after-ready`：worktree 建好、两个 TUI 就绪并完成 Run 绑定后，自动注入各自初始 prompt 进入工作流。

---

### 3.2 草图 B：工作区运行态（双 TUI 左右分屏 + 顶部协作条）

创建完成后，新工作区默认以**左右分屏**打开单个 Tab（或在双标签页模式下开两个相邻 Tab）：

```text
+-------------------------------------------------------------------------------+
|  [wt] issue-381-head-drift   branch: fix/issue-381  |  [Deliver v]  [Split]   |
+-------------------------------------------------------------------------------+
|  ◆ Mentored · Run #r8a2  |  Stage: Plan Gate  |  Turns: 1/8  | [释放辅导者]    |
+--------------------------------------+----------------------------------------+
|  [Worker · Codex · 可写]     ● Idle   |  [Mentor · Claude · 只读]   ◉ Working  |
+--------------------------------------+----------------------------------------+
| > 已读取 AutoEvolveDeliverEntry.tsx  | > 收到 Worker 的 Plan Gate 请求：       |
|   拟修改 3 个文件：                   |   - AutoEvolveDeliverEntry.tsx         |
|   1. AutoEvolveDeliverEntry.tsx      |   - TaskWorkbenchDeliverConfirm.tsx    |
|   2. TaskWorkbenchDeliverConfirm.tsx |   - zh.json / en.json                  |
|   3. i18n/locales/{zh,en}.json       |                                        |
|                                      |   正在只读核对 record_merge 校验逻辑... |
| > 已通过 orchestration 发送 Plan 给   |   [Read swarm/auto_evolve_evidence.py] |
|   Mentor，正在等待回复...             |                                        |
|                                      |   建议补充：                            |
|                                      |   1. liveHead === '' 保持强拦截不变     |
|                                      |   2. 指令里补上 reviewedHead..HEAD 提示 |
|                                      |   已回复放行，等待 Milestone 汇报。     |
+--------------------------------------+----------------------------------------+
|  $ _  (随时可在此直接向 Worker 插话)   |  $ _  (随时可在此直接向 Mentor 提要求)  |
+--------------------------------------+----------------------------------------+
```

**交互细节**：
- **顶部协作条（轻量、可折叠，不占高）**：仅在当前工作区存在活跃 Mentored Run 时显示，展示当前配对状态、消息轮次以及 **`[释放辅导者]`** 按钮（点击后体面关闭/释放右侧 Mentor 终端并结束轻量 Run，工作区平滑退回普通单 Agent 状态）。
- **人工零门槛介入**：两侧都是标准 Orca TUI 终端，用户可以直接在左侧给 Worker 下指令，或在右侧给 Mentor 补充约束（例如“别纠结样式，先过单测”）。
- **部分启动失败兜底**：若 Worker 启动成功但 Mentor 启动/就绪失败，顶部协作条显示明确告警并提供「重试启动辅导者」或「降级为单 Agent 继续」按钮，**不回滚已建好的 worktree**。

---

### 3.3 草图 C：侧边栏状态与交付门禁联动

```text
Sidebar Worktree Row:
+------------------------------------------+
|  issue-381-head-drift                    |
|  fix/issue-381                           |
|  [Worker: Idle]  [Mentor: Idle]          |  <-- 明确区分主/辅角色状态
+------------------------------------------+

点击「交付」时：
- Worker Working              -> 保持现有逻辑：禁止交付（正在改代码）
- Worker Idle + Mentor Idle   -> 允许交付（提示：交付启动前将自动释放只读辅导者）
- Worker Idle + Mentor Working-> 警告提示：辅导者仍在审查中，可等待完成或手动释放后再交付
```

---

## 4. 代码落点与分层改造清单

### 4.1 `orca/` 渲染层（UI 与表单状态）

| 模块路径 | 改造内容 |
| --- | --- |
| `orca/src/renderer/src/lib/swarm-launch-prompt.ts` | 将 `NewWorkspaceLaunchMode` 扩展为 `'single' \| 'mentored' \| 'swarm' \| 'peer'`，或抽离共享类型；更新 `launchModeBlocksCreate` 支持 `mentored` 校验（Worker + Mentor 均已选） |
| `orca/src/renderer/src/lib/mentor-launch-prompt.ts`（新增） | 生成 Worker 与 Mentor 各自的 public-safe 首轮 prompt 模板，引用仓库内协议路径 `swarm/skills/mentor-mode/SKILL.md`，注入 `runId`、对端 handle、issue URL、repo 路径、base ref 与用户 note |
| `orca/src/renderer/src/components/agent/AgentCombobox.tsx` | 暴露可选 `taskTier?: TaskTier`（默认 `'standard'`），透传给 `useQuotaRoutingRecommendation` |
| `orca/src/renderer/src/components/new-workspace/NewWorkspaceComposerLaunchModeSection.tsx` | 增加 `Mentored` 分段按钮与展开区 |
| `orca/src/renderer/src/components/new-workspace/NewWorkspaceComposerMentorSection.tsx`（新增） | 辅导者 Agent 选择器（复用 `AgentCombobox`，固定传 `taskTier="heavy"` 推荐 `deep` 类候选并通过 `onRecommendedSelect` 透传推荐模型）、布局选择（左右分屏 / 双标签页）、摘要与提示行 |
| `orca/src/renderer/src/hooks/composer-state/quick-creation-execution.ts` | 当 `launch.mode === 'mentored'` 时，走双 TUI 配对启动链路而非单终端启动 |
| `orca/src/renderer/src/components/sidebar/worktree-context-menu-deliver.ts` | 区分只读辅助 Agent（Mentor）与主写者（Worker）的运行状态，保证 Mentor `Idle` 时不误挡交付 |
| `orca/src/renderer/src/i18n/locales/{zh,en}.json` | 新增 `mentored` 启动模式、协作条与失败兜底文案 |

### 4.2 `orca/` 主进程与 Runtime 编排层

| 模块路径 | 改造内容 |
| --- | --- |
| `orca/src/renderer/src/lib/worktree-creation-flow.ts` & `launch-agent-in-new-tab.ts` | 在 worktree 创建完成后执行双终端配对编排：① 创建轻量 `mentored` Run → ② 启动 Worker 终端与 Mentor 终端（并按所选布局执行左右分屏）→ ③ 等待两侧就绪并把 `runId` 与对端 handle 写入各自首轮 prompt 提交 |
| `orca/src/main/runtime/rpc/methods/orchestration/` | 复用现有 `run-create`、`worker-start`、`send`/`ask`/`reply`/`wait` 与 `worker-release`；必要时给 Run 元数据增加轻量标签（如 `mode: 'mentored'`、`role: 'worker' \| 'mentor'`），以便 UI 识别并渲染顶部协作条与释放动作 |

### 4.3 `swarm/` 协议与文档层

| 模块路径 | 改造内容 |
| --- | --- |
| `swarm/skills/mentor-mode/SKILL.md`（新增） | 辅导者模式入口协议：总览、单写者约束、4 个检查点、2 轮止损规则、禁止自动合并/部署声明 |
| `swarm/skills/mentor-mode/references/mentor.md`（新增） | 辅导者（只读强模型）行为细则：如何接收 `ask`、如何用只读工具核实代码、回复格式与升级条件 |
| `swarm/skills/mentor-mode/references/worker.md`（新增） | 执行者（单写者弱模型）行为细则：何时必须阻塞等待辅导者、上报载荷格式（控长度，不贴整屏日志） |
| `swarm/docs/entry-paths.md` & `swarm/README.md` | 落地后在入口决策表补充 `Mentored` 路由说明（保持双处同步） |

---

## 5. 分阶段里程碑与验收标准

### M0：协议与双 TUI 通信最小闭环（不改 UI）
- **内容**：落地 `swarm/skills/mentor-mode/` 协议文档，用现有 `orca` CLI 手动在同一个 worktree 启动 2 个 TUI 并挂进同一个轻量 `orchestration` Run，跑通 1 个真实中等复杂度 issue。
- **验收**：
  - 双方通过 `orchestration` 完整走完 Plan Gate → Milestone → Pre-Delivery，无消息丢失或 PTY 串台；
  - 辅导者全程零文件写入（`git status` 仅反映执行者改动）；
  - 记录真实交互轮次与强模型耗时，校验 4 检查点载荷是否过长。

### M1：新建工作区 UI + 双 TUI 分屏配对启动（核心可用）
- **内容**：完成 `NewWorkspaceComposerLaunchModeSection`、`NewWorkspaceComposerMentorSection`、`mentor-launch-prompt.ts` 与 `quick-creation-execution.ts` / 双终端分屏启动编排。
- **验收**：
  - 单元测试覆盖 `launchModeBlocksCreate`、双角色 prompt 拼装（含/不含 issue、含 note、无私有硬编码）与组件渲染；
  - 真实桌面端（本地 worktree）：选择 Worker + Mentor 并点 Create，自动建 worktree、左右分屏起两个 TUI、自动互发首轮握手并进入 Plan Gate；
  - 不影响 `single` / `swarm` / `peer` 既有行为（原有单测全绿）。

### M2：运行态协作条、失败降级与交付门禁兼容
- **内容**：实现顶部协作条（阶段/轮次/一键释放辅导者）、Mentor 启动失败降级提示、以及交付入口与 Mentor 状态解耦。
- **验收**：
  - 模拟 Mentor 启动失败：不破坏 worktree 与 Worker，UI 明确提示并支持「重试」或「降级单 Agent」；
  - 点击「释放辅导者」后右侧终端与轻量 Run 干净回收，不再残留后台状态；
  - Worker `Idle` + Mentor `Idle` 时可正常触发交付并完成合并。

### M3：实机对照评测（用事实决定是否扩面）
- **内容**：用 M1–M2 版本在 5–10 个真实日常 issue 上运行辅导者模式，并通过 `issue-retrospective` 对比历史同类 issue 的单兵表现（端到端耗时、强模型 token/配额占用、交付打回率、人工介入次数）。
- **验收**：产出复盘对比表，确认哪类 issue 显著受益、哪类 issue 不值得开启。

### M4（可选，依赖 M3 正向结论）：接入 `auto-evolve` 与 `quota-routing`
- **内容**：在 `auto-evolve` 的形态判定表（`single` / `swarm` / `blocked`）中增加 `mentored` 档位，结合 `quota-routing` 在强模型配额偏紧、弱模型充裕且任务为中等复杂度时自动选用强带弱配对。

---

## 6. 风险、边界与待确认决策

1. **只读约束的强制层级**：M1 阶段先通过角色 prompt 协议 + 明确禁令约束辅导者只读；若 M3 观察到强模型偶发越权写文件，再考虑在启动辅导者 CLI 时传入对应 CLI 的只读/plan-only 权限标志（需按各 CLI 能力逐一适配，不假设统一标志）。
2. **SSH / 远端工作区兼容性**：双终端配对启动与 `orchestration` 轻量 Run 必须走目标 worktree 对应的 execution host（不能假设本地 localhost），M1 需同步覆盖远端 host 路径校验。
3. **同 CLI 不同模型的组合**：通过 `AgentCombobox` 的 `taskTier="heavy"` + `onRecommendedSelect` 透传 `modelId`，Worker（standard）与 Mentor（heavy / `deep` profile）使用同一 CLI 的不同模型可自然支持；若用户需手动指定非推荐模型，后续可按需复用交付页的模型覆盖下拉。
4. **成本护栏**：需要给轻量 Run 设置默认的对话轮次提醒（例如超过 8 轮在顶部协作条高亮提示），防止强模型和弱模型在细节上反复来回辩论导致耗时失控。
