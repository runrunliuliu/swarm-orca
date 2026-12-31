# Design: Runs 页面信箱与辅导协作（Mentored Pair）消息流观察面

**状态**：设计提案（待实施）。纯前端渲染层（Renderer）只读观察扩展——不新增或修改后端 RPC、数据库表、`orchestration.board.*` 协议或 Mentor Mode 通信契约，不构成部署、重启、Agent 启动或迁移既有 Run 的授权。本文所有标识（如 `rt-demo01`、`run_mentor01`、`term_demo_worker`）均为合成占位数据，遵守公开仓库边界。

关联设计：
- [Runs 页面 v2（Board-first & msgboard 信息架构）](runs-page-ui.md)
- [辅导者模式（Mentor Mode）开发计划](mentor-mode/development-plan.md)
- [Peer Swarm 与 Native Board 协议契约](peer-swarm-board.md)

HTML 原型与合成数据渲染效果图（**仅作设计目标参考，不作为实机/E2E 证据**）：
- 静态原型：[assets/runs-mentored-messages-mockup.html](assets/runs-mentored-messages-mockup.html)
- 预期 UI 渲染图：[assets/runs-mentored-messages-preview.png](assets/runs-mentored-messages-preview.png)

![Desktop Runs Mentored Pair Messages & Checkpoints Stream](assets/runs-mentored-messages-preview.png)

---

## 1. 背景与现网体验断层

核对当前源码事实，Mentor Mode（以及未启用 Shared Board 的普通 Supervised Coordinator Swarm）在 `Runs` 页面存在明显的**“已入列表、点开全空”**体验断层：

1. **Mentored Run 已注册进 `orchestration.runList`**：
   - UI 启动路径（`orca/src/renderer/src/lib/mentor-pair-runtime.ts` 的 `createMentoredRun`）与 Auto Evolve 后台启动路径（`swarm/auto_evolve_mentor.py`）均调用 `orchestration.runCreate` 创建 `kind = 'manual'`、`objective = "Mentored pair: <name>"` 的原生 Run。
   - 按 `orca/src/main/runtime/orchestration/db/runs/run-lookup.ts` 的 `LISTED_RUN_PREDICATE_SQL`（`kind <> 'auto_pane' OR ...`），这些 Run **已经展示在 `Runs` 页左侧目录中**，且在结对释放或工作区清理（`runUnbind`）后仍持久保留在 SQLite 历史中。
2. **点选后右侧详情区出现“双空壳”**：
   - 现有 `orca/src/renderer/src/components/runs/RunDetailPane.tsx` 仅提供 `Board` 与 `Workers` 两个子标签页。
   - Mentor Mode 走 `orchestration.send` / `orchestration.inbox` 原生信箱（`messages` 表），既不启用 `orchestration.board.*`（返回 `board_disabled`），也不创建 `workerStart` / `dispatch_contexts`（`workerList` 返回空）。
   - 结果：用户在 `Runs` 列表点击任意 `Mentored pair: ...` 条目时，`Board` 显示 `Shared Board is off for this Run`，`Workers` 显示 `No Worker Dispatch has been reported for this Run yet`，没有任何实质内容。
3. **跨工作区与工作区归档/清理后的审计盲区**：
   - 工作区内的 `MentorPairHistoryDrawer`（`orca/src/renderer/src/components/mentor-pair-history-drawer.tsx`）仅挂载在单个活动工作区的顶部条 `MentoredPairBar` 上，且仅以纯文本拼接 `[时间] Worker -> Mentor` 渲染。
   - 在 Auto Evolve 后台批量执行 Mentored 任务、或任务交付后工作区已归档/清理的场景下，用户缺少一个全局、高信噪比的关卡裁决复盘入口，也难以在 2 轮止损（`ESCALATE`）时快速看清双方的分歧焦点。

---

## 2. 核心设计原则与协议边界

### 2.1 为什么不写入后端 `orchestration.board.*`，也不伪造 `Board ON`

必须严格区分**底层通信契约**与**前端视觉排版**：

- **底层协议语义互斥**：
  - Native Board（`orchestration.board.*`）的核心不变量是 **Pull-only 异步广播板**（发帖绝不唤醒对端、不阻塞等待，且强绑定 `start_grant.boardConfigHash` 与 `workerStart` 的 `author_dispatch_id` 访问审计）。
  - Mentor Mode 的核心不变量是 **硬阻塞双人同步关卡**（Worker 发送 `checkpoint:<name>` 后通过 `check --wait` 阻塞等待 Mentor 唤醒并返回 `verdict: go | revise | stop | escalate`，且刻意采用零 `start_grant` 的单工作区双终端轻量模型）。
- **诚实投影原则（沿用 `runs-page-ui.md` §1.1 & §3）**：
  - `Board` 状态芯片与 `Board` Tab 必须继续诚实反映 `boardInspect` 的真实状态（`Board OFF` / `board_disabled`），**严禁把 `messages` 信箱记录伪装成 `Board ON` 或合成 `BoardInspectWire` 帖子**。

### 2.2 复用既有只读 RPC，零后端改动

全部数据均来自宿主机现成只读接口，**不消耗未读状态、不触发 `consumer_fenced`、不轮询终端输出**：

| 数据源 | 现有 RPC 方法 | 用途与降级规则 |
| --- | --- | --- |
| Run 信箱历史 | `orchestration.inbox`（`{ run: runId, limit }`） | 只读拉取该 Run 的 `messages` 序列（复用 `mentor-pair-activity.ts` 已验证的 `rawHistoryMessageSchema`）；无论结对处于 `active`、`released` 还是工作区已销毁均可读取。 |
| 辅导结对元数据（可选增强） | `orchestration.mentoredPairList`（`listRuntimeMentoredPairs`） | 按 `pair.runId === selectedRunId` 精确匹配（严禁靠标题前缀或时间戳猜测关联）。匹配命中时展示双角色 Agent/句柄、结对状态与 `Pair Info` 抽屉；旧宿主返回 `method_not_found`（`unsupported`）或未命中时优雅降级为通用信箱消息流。 |
| 终端跳转 | `terminal.focus`（复用 `RunsPageContainer.tsx` 的 `openTerminal`） | 仅当对应角色句柄存在且可聚焦时提供 `Open pane ↗` 操作。 |

---

## 3. UI 信息架构与交互规范

### 3.1 左栏 `Runs` 目录行标识（不破坏非推断契约）

- `RunsCatalogue` 继续保留主标题（`objective`）、短 `runId`、创建时间与右侧诚实的 `Board` 观察芯片（未检查为 `—`，检查后为 `ON` / `OFF` / `Closed`）。
- 当 `mentoredPairList` 已返回 `kind === 'ok'` 且存在 `pair.runId === run.id` 的**精确绑定记录**时，允许在该行展示紧凑紫色的 `Mentor` 角色徽章（无精确记录时绝不仅凭 `objective.startsWith('Mentored pair:')` 臆造结对状态；若仅做文本视觉弱提示须与已验证绑定明确区分，推荐仅在 `pair.runId` 精确命中时渲染 `Mentor` 徽章）。

### 3.2 右侧详情顶栏与三段子标签切换（`RunDetailPane.tsx`）

将详情页子标签扩展为 **`Messages` | `Board` | `Workers`**：

1. **智能默认标签页（消除空壳首屏）**：
   - 若选中的 Run 已知 `Board` 为启用状态（`enabled-empty` / `enabled-posts` / `closed`），默认停留在 `Board` Tab（保持 Peer Swarm 既有体验零变化）。
   - 若选中的 Run 返回 `board_disabled`（`Board OFF`）且 `Messages` 非空（或精确命中 `mentored_pairs` 记录），自动将默认活动标签切至 **`Messages`**（用户手动点击切换标签后，在该 Run 选中期间尊重用户手动选择）。
2. **紧凑单行头部（对齐 `runs-page-ui.md` §2.2）**：
   - 标题行：`Mentored pair: ...` + 结对状态徽章（如 `Mentored · Active` / `Mentored · Released`，仅在 `mentoredPairList` 精确命中时显示）+ 诚实的 `Board OFF` 徽章。
   - 元数据行：`runId` · `<N> mailbox msgs` · 解析出的关卡进度摘要（如 `3/4 checkpoints passed`）· 精确绑定的工作区分支/标识 · `observed HH:mm:ss`。
   - 右侧控件：`Messages (<N>) | Board (OFF) | Workers (<M>)` 分段切换 +（命中结对或存在关卡摘要时的）`Pair Info` 右侧抽屉开关 + `↻` 刷新按钮。

### 3.3 类 `msgboard` 结构的信箱与关卡流（`RunMessagesPanel.tsx`）

复用 `RunBoardPanel` 的无边框高密度流式骨架，并针对信箱消息做**纯展示层结构化解析**（遵循 `swarm/auto_evolve_mentor.py` 既有的严格整行头部规则 `checkpoint:\s*([A-Za-z0-9][A-Za-z0-9._-]*)` 与 `verdict:\s*(go|revise|stop|escalate)`）：

1. **角色识别与头像**：
   - 若命中 `RuntimeMentoredPair`：按 `fromHandle === pair.worker.handle` / `pair.mentor?.handle` 精确映射为 `Worker`（蓝底 `WK`）与 `Mentor`（紫底 `MT`，标注 `read-only`）；`run:<runId>` 映射为 `Run`。
   - 若未命中结对记录（如普通 Supervised Coordinator Swarm 或历史无记录 Run）：直接展示真实 `fromHandle → toHandle` 与消息 `type` / `subject`，自然退化为通用信箱流，确保普通 Swarm Run 同样受益。
2. **关卡分组与裁决高亮**：
   - 识别到 `checkpoint: plan-gate | milestone | stuck-scope | pre-delivery` 时，渲染紧凑关卡分隔条（如 `CHECKPOINT 1 · PLAN GATE`）与蓝色关卡标签、轮次计数（`round 1/2`、`round 2/2`）。
   - 识别到 Mentor 裁决头 `verdict: go | revise | stop | escalate` 时，渲染高对比度裁决徽章与极淡语义底色框：
     - `VERDICT: GO`：翠绿徽章与轻绿边框；
     - `VERDICT: REVISE`：琥珀色徽章与轻琥珀色边框，直接突出拦截原因；
     - `VERDICT: STOP` / `VERDICT: ESCALATE`：红色/高亮警示徽章，便于人工在 2 轮止损时 5 秒定位阻塞上下文。
3. **渐进式载荷折叠（防长日志刷屏）**：
   - 提取首行有效摘要（或 `subject` / 首段结论）作为粗体 `headline`；
   - 长载荷（如拟改文件列表、`git status --porcelain`、`diff --stat`、测试输出摘录）默认折叠在 `▸ Show payload (<bytes>)` 下，按需展开为等宽代码块；短裁决意见或关键报错可默认展开首段并支持收起。
   - 排除或弱化合成系统释放通知（如 `subject` 为 `Mentor released` / `Mentor released for delivery`），可折叠为单行状态事件而非当作普通对话轮次（与 `fetchMentoredPairTurnCount` 口径一致）。

### 3.4 右侧可折叠 `Pair & Checkpoints` 抽屉（及窄屏兼容）

当选中的 Run 命中 `RuntimeMentoredPair`（或解析出标准 Mentor 关卡消息）时，右侧提供可开关的 `Pair & Checkpoints` 抽屉（窄视口 `< 46rem` 下降级为可折叠顶部摘要卡或子面板，不挤压主消息流）：

1. **4-Gate Protocol Status**：固定列出 `1. plan-gate`、`2. milestone`、`3. stuck-scope`、`4. pre-delivery` 四道关卡的最新观测裁决（`GO` / `REVISE` / `STOP` / `ESCALATE` / `pending` / `not triggered`）与消耗轮次。
2. **Role Endpoints**：展示 `Worker (Single Writer)` 与 `Mentor (Read-Only)` 的 Agent 标识、终端句柄与存活/释放状态；对仍存活的终端句柄提供 `Open pane ↗` 一键聚焦跳转。
3. **Protocol Truth 说明**：明确标注数据投影自只读 `orchestration.inbox`，原生 `Shared Board` 保持 `OFF`。

### 3.5 工作区内 `MentorPairHistoryDrawer` 组件复用（可选收敛）

抽离共享的纯展示消息卡片列表组件（如 `MentoredMessageStream`），同时供 `Runs` 页 `RunMessagesPanel` 与工作区顶部条的 `MentorPairHistoryDrawer` 复用，消除工作区抽屉内裸文本拼接的割裂感。

---

## 4. 状态矩阵与容错边界

| 场景 | UI 行为要求 |
| --- | --- |
| 初始加载 `orchestration.inbox` | 显示加载态；消息计数保持未知，不提前渲染“0 条消息”或闪现空态。 |
| `inbox` 成功返回 `messages: []` | 中性空态提示（“No mailbox messages recorded for this Run.”）。 |
| `inbox` 刷新失败但已有前次同 Run 观测数据 | 保留前次消息流并显式提示“Host did not answer; showing last observed messages (stale)”，绝不清空为零（对齐 `RunWorkersPanel` 与 `RunBoardPanel` 契约）。 |
| 宿主不支持 `mentoredPairList`（`unsupported`）或读取失败（`unavailable`） | 不阻塞 `Messages` 流渲染；隐藏依赖结对表的 `Role Endpoints` 或标注未知，绝不把 `unavailable` 当作“非辅导模式”。 |
| 切换 `host` 或切换选中 `runId` | 按 `(host, runId)` 隔离请求序号与缓存状态，丢弃迟到的跨 Run 响应，防止串台。 |

---

## 5. 验证与 UI 视觉比对验收要求

1. **确定性组件/单元测试（Vitest，小批量 `--maxWorkers=2`）**：
   - `checkpoint:` / `verdict:` 头部解析器测试（严格匹配整行头部，正文引用不误判；无头部消息平滑退化为通用信箱卡片；合成释放通知过滤/弱化）。
   - `RunDetailPane` 标签页选择逻辑测试：`Board ON` 默认落 `Board`；`Board OFF` 且有信箱消息/结对记录时默认落 `Messages`；跨 Run 切换与刷新失败保留 stale 数据。
   - `mentoredPairList` 三态（`ok` / `unsupported` / `unavailable`）诚实渲染测试：仅 `ok` 且 `pair.runId === run.id` 时展示精确结对端点，不靠标题前缀臆造。
2. **真实渲染 UI 视觉比对验收（必做门禁）**：
   - 必须在真实桌面端 Renderer / Electron E2E 环境（遵循 `swarm/docs/testing/e2e-evidence.md` 的标准证据采集契约）下构造或加载包含多轮 Mentor 关卡交互（至少覆盖 `plan-gate` 的 `REVISE → GO`、`pre-delivery` 的 `GO`、折叠/展开长 payload 以及右侧 `Pair & Checkpoints` 抽屉）的 Run 视图并截图。
   - **逐项视觉比对清单（对照 `swarm/docs/design/assets/runs-mentored-messages-preview.png`）**：
     - 左栏选中 `Mentored pair` 条目时，徽章与 `Board OFF` 状态诚实、无伪造 `Board ON`；
     - 顶栏单行紧凑布局、三段子标签（`Messages` 激活、`Board OFF`、`Workers 0`）与元数据密度对齐设计图，主消息流占据 80%+ 垂直视口；
     - 消息流中 `WK` / `MT` 角色头像、关卡分隔线、`VERDICT: REVISE`（琥珀色高亮）与 `VERDICT: GO`（绿色高亮）、`▸ Show payload` 折叠交互及等宽代码块排版与设计图一致；
     - 右侧 `Pair & Checkpoints` 抽屉的四关状态卡、角色句柄卡与底部只读页脚布局对齐，窄视口（`< 46rem`）下无横向溢出或无界垂直挤压。
