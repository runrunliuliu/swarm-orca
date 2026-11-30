# 新建工作区的「起步方式」：单 Agent / Swarm Coordinator

状态：M1 已在 `orca/` 落地（未部署、未发布）。§1–§9 是设计定稿，§10 记录落地时的
两个决定、与设计的差异和证据层级。本文不授权部署、重启、Agent 启动或费用；
文中数据为脱敏占位（`acme/web-app`、`main`），不含真实主机、运行 ID 与用量。

- 目标问题：从 issue 建工作区后，agent 会起来，但输入框只有 issue 链接且不提交；
  Swarm 起步在这个入口没有选择。
- 相关实现：`orca/renderer` 的新建工作区 composer 与启动投递路径（上游 v1.4.219 快照，
  改动必须窄且有测试）。
- 相关约定：`orca/` 是 public-safe 层，**不得**写入模型清单、profile 文件、host、runtime ID
  等私有值；本文的模板同样只引用仓库内路径，不写私有配置。

## 1. 现状（只读核对过）

从 issue 起步有两条互不相同的路径：

| 入口 | 代码 | 交付方式 |
| --- | --- | --- |
| composer「Start from work item」/ 从 issue 打开新建工作区 | `renderer/src/hooks/composer-state/quick-creation-execution.ts:187` | `promptDelivery = quickDraftPrompt ? 'draft' : 'auto-submit'` |
| 任务页/项目行「Start work」 | `renderer/src/lib/launch-work-item-direct.ts:78` | `promptDelivery ?? 'draft'` |

两条路径的 draft 内容都来自 `renderer/src/lib/linked-work-item-context.ts:180-197`：
GitHub 直接 `return args.url`，Linear 只给 `Linked Linear issue: ABC-123` + URL，均不含正文。
正文快照是另一条链路：建 worktree 后异步 `gh` 抓取一次并写入 `WorktreeMeta.linkedIssueContext`
（`main/github/linked-issue-context-capture.ts:63-118`），只有**后续**在同一个 worktree 里开
agent 时才会被 `renderer/src/lib/linked-issue-context-draft.ts:44-101` 渲染成受控块，
且仍然以 `promptDelivery: 'draft'` 交付。

结论：现在的行为是"起一个 agent + 把链接放进输入框 + 不提交"。这不是缺陷，是
`planLinkedIssueContextLaunch` 注释里写明的取舍（"nothing is submitted on the user's behalf"）。

## 2. 目标与非目标

目标（M1，只在 rebuilt composer 这一条路径）：

1. 新建工作区表单里加一个**起步方式**选择：单个 Agent（默认，行为不变）/ Swarm Coordinator。
2. 选 Swarm 时，初始 prompt 换成一段固定模板 + 当前 issue 链接 + max_workers，
   并把交付方式从 `draft` 改为 `submit-after-ready`（建完即开始对话）。
3. 选择只影响"初始 prompt 与是否提交"，**不**派生任何 Worker 终端，也不读私有 swarm 配置。

非目标（明确不做）：

- 不做配置页/表单化 swarm 参数。Coordinator 当前的形状是"prompt file + 私有 policy"
  （`swarm/coordinator_launch.py:88-115`、`swarm/pi_coordinator.py:93-114`），
  用 trae 形状的表单字段（model/effort/max_mode）去套会引入错误的兼容映射。
- 不把 Coordinator 的运行时参数写进 UI（model/effort/max_mode 等）：它们属于私有 policy，
  UI 里造字段只会造出一份需要映射的假契约。
  （issue #81 起，设置里的「Swarm Coordinator launch terms」把**用户自己的授权声明**随模板携带；
  issue #99 起这段文本由结构化表单生成，字段限于预算/截止时间/尝试上限/可写根/操作授权——
  它们本来就是用户写在那段自由文本里的内容，不是 Coordinator 的运行时参数。结构化只改输入端，
  Run/grant 协议不变，见 §10.5。）
- 不改「Start work」直投路径（`launch-work-item-direct`）；该入口保持 draft，留作后续。
- 不改 `worker-model-profiles.json`，不做"从候选池随机选"的 UI（属 Coordinator 侧行为）。

## 3. 交互设计

### 3.1 选择控件

位置：Agent 选择器之下、`Advanced` 之前（它决定 agent 收到什么，紧邻 agent 更合理）。
形态：两段式分段控件，标签 `单个 Agent` / `Swarm Coordinator`；默认前者，不持久化为全局偏好
（每次建工作区显式选择，避免陈旧策略）。

选中 Swarm 后，在同一区域展开一行参数与一行说明：

| 元素 | 内容 | 说明 |
| --- | --- | --- |
| `max_workers` | 数字输入，默认 4，必须为 1–1000 的整数 | 用户值，不是仓库私有策略；留空则禁用主按钮 |
| 摘要行（只读） | `Coordinator = <所选 agent> · Workers ≤ 4 · 任务源 = issue #123` | 只显示本次解析结果，不显示模型/profile |
| 提示行（muted） | `Coordinator 会在开工前确认预算、可写范围与是否允许合并。` | 让"自动提交"的后果可预期：先问答，不直接开跑 |

### 3.2 初始 prompt（模板）

模板是 renderer 内的 public-safe 常量（无 host、无模型、无 profile 路径），只引用仓库内相对路径：

```text
以 Swarm Coordinator 模式开始工作；先完整读取 swarm/skills/swarm-orchestration/SKILL.md 再动手。
目标：<issue URL>；仓库 <repo 绝对路径>，基线 <base ref>。
max_workers=<N>；含审查、集成、嵌套与讨论用 agent，不另开 Run 绕过该上限。
开工前先把任务源落盘为一个文件（issue 正文 + 本次授权），把路径与 SHA 报给我，并以它作为任务源。
缺预算、可写根、是否允许合并或部署时先问我，不要用默认值。
```

- `issue URL` 只在本次选择带了 work item 时出现；否则写 `目标：见下（未提供链接，开工前问我）`。
- 仓库绝对路径与 base ref 来自表单已有状态（`repoId` 解析出的 path、`baseBranch`），
  不是新增输入。
- 用户若在 note 里写了内容，模板追加在其后，不覆盖。
- 仍然满足"URL 不是任务源"：模板要求 Coordinator 先落盘再开工，`start_grant.py:87-95`
  需要的绝对路径文件由它产出。

> issue #81 起：设置里的「Swarm Coordinator launch terms」非空时，模板用「本次已给定」段替换最后
> 一行「先问我」，未覆盖项（缺预算、缺可写根、合并、部署、写根外写、超预算）按不授权处理、记
> `blocked` 后继续；设置为空时模板逐字不变。§3.1 的提示行同步改为"未覆盖项会在开工时按不授权处理"。
>
> issue #99 起：同一设置由结构化表单生成（`src/shared/swarm-launch-terms.ts` 的
> `serializeSwarmLaunchTerms`）。生成规则有两条可观察的性质：只写用户填过的项（没填的项不出行，
> 是否授权仍由模板那一句"未覆盖项按不授权处理"回答，避免出现"未确认"与补充条款自相矛盾）；
> 只有补充条款时输出就是那段文本本身，全空时输出空串，因此未使用表单的既有 profile 简报逐字不变。
> 表单不解析旧自由文本，只把它原样搬进补充条款。

### 3.3 交付语义

| 起步方式 | promptDelivery | 结果 |
| --- | --- | --- |
| 单个 Agent | `draft`（现状）或 `auto-submit`（现状，短 prompt 走 argv） | 逐字不变 |
| Swarm Coordinator | `submit-after-ready`（新增到创建工作区请求上） | 首终端就绪后 bracketed paste + Enter |

创建工作区这条链目前的类型只有 `'draft' | 'auto-submit'`
（`renderer/src/lib/pending-worktree-creation.ts:113`），而 `submit-after-ready` 已存在于
新标签页启动路径（`renderer/src/lib/launch-agent-startup-prompt-plan.ts:59-63`）。M1 的做法是
把这一位扩到创建请求上，而不是在创建链里新写一套投递逻辑。

## 4. UI 图

两张图都是 HTML/CSS 渲染的设计稿，不是生产组件渲染、也不是截图；证据层级低于实现渲染。
源文件在本目录 `ui/src/`，用共享脚本
[`docs/design/tools/render-design-mockup.mjs`](../tools/render-design-mockup.mjs) 可重渲染（见脚本头注释）。

**A. 单个 Agent（现状）**

![起步方式默认：单个 Agent](ui/design-swarm-entry-default.png)

**B. 选中 Swarm Coordinator（新增控件与参数行）**

![起步方式：Swarm Coordinator，max_workers=4](ui/design-swarm-entry-swarm.png)

尺寸 A 540×530、B 540×655（2x 输出 1080×1060 / 1080×1310）。图中 `acme/web-app`、`#123`、`main`、`4` 均为占位值。

版面规则（实现时照此落地，不再逐尺寸调）：

- 分段控件高 32px，`12.5px` 字号；选中态用 `--accent` 实心，未选中为透明描边；
- 参数行与摘要行同为 `13px`，标签 `12px` muted；数字输入宽 64px，右对齐；
- 说明行 `12px` muted，不与错误提示抢位置（错误仍走 footer 的 `createError`）；
- 主按钮文案在 Swarm 下改为 `Create workspace & start coordinator`，仍是 footer 唯一主按钮。

## 5. 数据流

```text
表单(起步方式, max_workers, note, repoId/baseBranch, workItem)
  → quick-creation-execution.ts
      prompt     = 单 agent ? 现有 draft/URL : 模板 + URL + repo/base + max_workers
      delivery   = 单 agent ? 现有 : submit-after-ready
  → buildQuickCreationRequest（新增 promptDelivery 值透传）
  → createWorktree（startup.command / draftPrompt / launchDraftText）
  → 首终端激活 → 就绪 → bracketed paste → Enter
```

`launchDraftText` 仍要设置，否则 native chat 视图拿不到"未发送上下文"的镜像语义
（`renderer/src/lib/worktree-startup-payload.ts:15-40`）。

## 6. 失败与边界

| 情况 | 行为 |
| --- | --- |
| `max_workers` 为空/非 1–1000 整数 | 主按钮禁用，字段级提示；不发请求 |
| 所选 agent 未被检测到 | 沿用现有 agent 选择逻辑禁用提交（不新增分支） |
| 就绪等待超时（长启动 agent） | 保留 draft + 现有 toast 提示，不静默失败 |
| pi 作为 Coordinator（选 Swarm 且 agent=pi） | 走 prefill 提交（`ORCA_PI_PREFILL` + `ORCA_PI_PREFILL_SUBMIT=1`），不经就绪 paste；见 §7 风险 1 |
| 选择 Swarm 但没有 work item | 允许；模板写"开工前先问我目标"，不猜 issue |

## 7. 风险

1. **pi 的提交可靠性（M1 的硬前置，已由 issue #54 收口）**。`submit-after-ready` 带
   `forcePaste`，会绕过 `ORCA_PI_PREFILL` 预填，改走终端就绪检测；超时分支是**完全不 paste**
   （`renderer/src/lib/agent-paste-draft.ts`）。M1 先按 "抬预算" 处理（给 pi 补
   `draftPasteReadyTimeoutMs: 20_000` 并把超时降级为 draft），但 #54 的首次真实运行显示：
   pi 的输入框为空、没有 turn、没有 toast —— 20s 预算不是解法。现在改走
   (a)：`orca-prefill` 扩展在 `session_start`（`reason === 'startup'`）读到
   `ORCA_PI_PREFILL_SUBMIT=1` 时调用 `pi.sendUserMessage(prefill)`，由 agent 自己起一轮；
   `20_000` 预算保留为**兜底**（旧版 pi 没有 `sendUserMessage`、或 Windows 环境块放不下
   prefill），不再被当成 pi 的测量依据。详见 §10.1。
2. **模板归属**。模板是 renderer 常量，意味着它和仓库内 skill 路径耦合；skill 改名要同步改模板。
   缓解：模板只写一个路径 + 一句"按其执行"，不复制 skill 内容。
3. **`max_workers` 的语义**。它是单 Run 并发上限且含审查/集成/嵌套/讨论 agent；
   用户填 4 却另开一个讨论 agent 即超限。模板里必须带这句，否则值会被误读。
4. **"自动提交"的可预期性**。选 Swarm 后第一轮是 Coordinator 的提问而不是开工；
   UI 说明行必须写清，否则会被当成"点了没反应"。

## 8. 测试计划（实现时）

窄集合，只覆盖本改动：

- `orca`：`NewWorkspaceComposerCard.test.tsx`、`NewWorkspaceComposerCard.start-from.test.tsx`
  （默认单选、选中 Swarm 展开参数行、`max_workers` 校验禁用提交）；
- `orca`：composer-state 的请求构造用例（swarm → prompt 含模板与 URL，delivery 为
  `submit-after-ready`；单 agent → 逐字不变）；
- `orca`：创建链 paste 用例（新 delivery 值确实提交；超时降级为 draft）。
- 不跑全量 vitest；按批次小集合执行并报告批次。`swarm/` 侧无 Python 改动，故不涉及
  `tests/run_blast.sh`。

## 9. 实施清单（窄 diff）

1. `renderer/src/components/NewWorkspaceComposerModal.tsx`：新增 `launchMode` 与
   `maxWorkers` 状态，随 `submitQuick` 下传。
2. `renderer/src/components/new-workspace/NewWorkspaceComposerLaunchModeSection.tsx`（新建）：
   分段控件 + 参数行 + 说明行。仅此一处新组件，不引入抽象层。
3. `renderer/src/components/NewWorkspaceComposerCard.tsx`：在 Agent 与 Advanced 之间插入该分区。
4. `renderer/src/lib/swarm-launch-prompt.ts`（新建）：模板常量与 `buildSwarmLaunchPrompt({...})`。
5. `renderer/src/hooks/composer-state/quick-creation-execution.ts`：按 `launchMode` 选 prompt 与 delivery。
6. `renderer/src/lib/pending-worktree-creation.ts`：`promptDelivery` 增加 `'submit-after-ready'`。
7. 首终端 draft 投递处：新值走 submit；超时降级保持 draft。

不改：`launch-work-item-direct*`、`linked-issue-context-*`、`worktree-startup-payload` 的现有字段语义。

## 10. M1 落地记录

### 10.1 需要先定的两件事：已定

1. **pi 的提交最先走 (b)，#54 之后改走 (a)，(b) 降级为兜底。** M1 当时的结论是
   "(a) 不可行：pi 的扩展 API 里只有 `ctx.ui.setEditorText` 这类 fire-and-forget 方法，没有
   提交入口"，于是给 pi 补 `draftPasteReadyTimeoutMs: 20_000` 并把超时降级为"至少留 draft"。
   **那个前提是错的**：pi v1.5.0 的扩展 API 有 `pi.sendUserMessage(content, options?)`
   （`dist/core/extensions/types.d.ts`，注释写明 "Always triggers a turn"；
   `docs/extensions.md` 也把它的输入与"被提交"归为同一条路径），所以 (a) 不需要发明新 API。
   而 #54 的真实运行也证明 (b) 走不通：输入框为空、没有 turn、没有 toast。
   现在的实现（issue #54）：
   - `shared/tui-agent-config.ts`：pi 增加 `draftPromptSubmitEnvVar:
     'ORCA_PI_PREFILL_SUBMIT'`，与 `draftPromptEnvVar` 成对；`draftPasteReadyTimeoutMs:
     20_000` 只描述 paste **兜底**，不再是提交路径的预算。
   - `main/pi/prefill-extension-source.ts`：`session_start`（`reason === 'startup'`）读到
     `ORCA_PI_PREFILL_SUBMIT=1` 时调 `pi.sendUserMessage(prefill)`；装了不支持该入口的旧 pi
     则退回 `setEditorText`（留 draft，而不是丢掉）。
   - `shared/tui-agent-startup.ts` 的 `buildAgentDraftLaunchPlan({ submitDraft: true })`：把
     `ORCA_PI_PREFILL` + `ORCA_PI_PREFILL_SUBMIT=1` 一起放进启动 env，启动命令里同时清掉这两个
     变量；没有 `draftPromptSubmitEnvVar` 的 agent 返回 null，调用方仍走 paste。
   - `hooks/composer-state/quick-startup-plan.ts`：swarm 首条 prompt 先试 prefill 提交，成功则
     delivery 记为 `auto-submit`、`startupPlan.draftPrompt` 为空（没有留给 paste 的东西）；否则
     保持原 `submit-after-ready` paste 路径。仅当 status hooks 与 pi 都启用时才走 prefill——
     托管扩展不安装时提交标志无人消费，必须退回 paste。
   **验证状态**：headless E2E（`tests/e2e/new-workspace-swarm-pi-brief.spec.ts`）已覆盖
   「新建工作区 + Swarm Coordinator + pi」整链在 exec 边界的 env/argv；真实 pi 1.5.0 的
   opt-in 用例（`new-workspace-swarm-pi-real-agent.spec.ts`，`ORCA_PI_REAL_AGENT=1`）证明
   brief 以已提交 user 消息进入 session，并紧跟一条 assistant 记录。仍未端到端覆盖：
   托管扩展由 `buildPtyHostEnv` 安装到 pi 会加载的位置（真实用例自行种入生成扩展）。
2. **`max_workers` 是表单值（默认 4），不是"开工前问我"。** 模板里同时写值与语义
   （含审查、集成、嵌套与讨论用 agent），所以选完即开工，不需要多一轮问答；字段非 1–1000 整数时
   主按钮禁用。

### 10.2 与设计的差异

- §5 的 `launchDraftText`：swarm 路径不写"未发送上下文"的 draft 镜像，而是把已提交的首条
  prompt 镜像成 chat 的 prompt 气泡（`deliverLaunchPromptToAgentTab` 的 seed）。理由：这条
  prompt 是**提交**而非留白，draft 镜像会让 GUI 显示一段其实已经发出去的未发送文本。
- 校验与摘要的实现归属：`max_workers` 的解析/门禁在 `lib/swarm-launch-prompt.ts`
  （`parseSwarmMaxWorkers`、`launchModeBlocksCreate`），首条 prompt 与 delivery 的选择在
  `hooks/composer-state/quick-startup-plan.ts`（`buildQuickComposerStartup` 内调用
  `planQuickCreateLaunchPrompt`），因此 `quick-creation-execution.ts` 只多了一次
  `buildQuickComposerStartup` 的入参，没有新增抽象层。
- 新增 `lib/swarm-launch-prompt-delivery.ts`（第 7 项的实现体）：创建链的"首终端投递"原本
  只有 draft paste，提交语义与超时降级需要单独一处可测代码。

### 10.3 证据层级（做到了什么、没做到什么）

已执行（`orca/`，批次小集合，`--maxWorkers=2`）：

- `src/renderer/src/lib/swarm-launch-prompt.test.ts`、`.../swarm-launch-prompt-delivery.test.ts`、
  `src/renderer/src/hooks/composer-state/quick-startup-plan.test.ts`、
  `src/renderer/src/hooks/composer-state/quick-creation-request.test.ts`、
  `src/renderer/src/lib/new-workspace.test.ts`（新增 `submitDraft` 两例）、
  `src/renderer/src/components/new-workspace/NewWorkspaceComposerLaunchModeSection.test.tsx`、
  `src/renderer/src/components/NewWorkspaceComposerCard.launch-mode.test.tsx`；
- 既有回归：`hooks/composer-state`、`components/NewWorkspaceComposer*`、`components/new-workspace`、
  `lib/launch-work-item-direct*`、`lib/agent-paste-draft*`、`components/terminal-pane/pty-connection`、
  `shared/tui-agent-config.test.ts`；
- `tsc -p config/tsconfig.web.json` / `tsconfig.node.json`、`oxlint`、`oxfmt --check`、
  `check-max-lines-ratchet.mjs`、`verify-localization-catalog.mjs`（含 `--fix` 写入 11 个 en 键）、
  `verify-localization-extraction.mjs`、`check-reliability-gates.mjs` 均通过。

**真实组件渲染核对（A8 后半条，一次性证据，未入库）**：用 `tests/e2e` 的 Electron fixture
在 Xvfb 下启动真实应用，打开 rebuilt composer 并截了 4 张图（默认单 agent / 选中 swarm 且
`max_workers=4` / 填 0 的非法态 / 填 6 的合法态）。截图脚本是一次性的，跑完即删，没有作为
回归门禁提交。核对结果：

| 项 | 真实渲染 | 设计稿 |
| --- | --- | --- |
| 位置 | Agent 与 Advanced 之间 | 一致 |
| 默认态 | `单个 Agent` 选中，无 `max_workers`/说明行 | 一致 |
| 选中态 | `max_workers` 输入框（64px、右对齐、默认 4）+ 摘要行 + 说明行 | 一致 |
| 非法态 | 输入框红边 + `Enter a whole number of 1 or more.` + `Workers ≤ —` + 主按钮禁用 | 一致 |
| 选中段填充 | 应用 `--primary` 实心 | 稿里是稿内的 `--accent`（蓝）；应用内 `--accent` 是中性 hover 色，28px 段上用它会读成 hover，故改用 `--primary` |
| 标题 | 跟随 `primaryActionLabel`：swarm 下变成 `Create workspace & start coordinator` | 稿里标题固定 `New workspace`（沿用现状，不改标题逻辑） |
| 摘要行 | 无 agent 标签时（`Blank Terminal`）会折成两行 | 单行；有真实 agent 名时单行 |

A8 之后按审查意见把上限收到 1000：字段提示现为 `Enter a whole number from 1 to 1000.`，
校验在 `lib/swarm-launch-prompt.ts`（`MAX_SWARM_MAX_WORKERS`）；本轮未重拍真实渲染。

**没做**：pi（或其他 agent）在真实终端里 `submit-after-ready` 的成功率与就绪时序；任何 swarm
Run 演练。因此 §10.3 的证据只覆盖 M1 的形态层——"表单能给出正确的指令、并把它交给就绪后的
paste，UI 与设计稿一致"——不证明任何 Run 能跑起来；#54 之后 pi 的首条 brief 已改走 prefill
提交（见 §10.4），不再依赖这条 paste 路径。

### 10.4 issue #54 修复记录（pi 首条 brief 不再走 paste）

改动：见 §10.1 第 1 项。另补了失败面（原来只能 `console.warn` 或被 `void` 掉）：

- `renderer/src/lib/agent-prompt-delivery-failure.ts`（新增）：统一 toast + `agent_error`
  `delivery_write_failed`；
- `swarm-launch-prompt-delivery.ts` 包一层 catch；`agent-startup-delayed-delivery.ts` 的队列
  `deliver` 拒绝不再只 warn；`worktree-creation-completion.ts` 的 `void
  ensureAgentStartupInTerminal(...)` 补 `.catch`。

已执行的证据（`orca/`，`--maxWorkers=2`，仅本次受影响文件）：

- `src/main/pi/prefill-extension-source.test.ts`（新增：在沙箱里 transpile 并运行生成的
  `orca-prefill` 扩展——`SUBMIT=1` 时走 `pi.sendUserMessage`、否则 `setEditorText`、旧 pi 退回
  留 draft；提交模式下 send 抛错、非 startup 或 pane key 缺失时也退回可编辑 draft，而不是
  丢掉 brief）；
- `src/shared/tui-agent-startup.test.ts`（`submitDraft: true` 的 env/清理命令、无 submit 变时的
  null 退回）、`src/shared/telemetry-events.test.ts`（新错误类）；
- `src/renderer/src/hooks/composer-state/quick-startup-plan.test.ts`（pi+swarm → prefill 提交；
  codex+swarm 仍为 `submit-after-ready`；单 agent pi 仍 seed-only）、
  `src/renderer/src/lib/swarm-launch-prompt-delivery.test.ts`（拒绝→上报）、
  `src/renderer/src/lib/agent-startup-delayed-delivery.test.ts`、
  `src/renderer/src/lib/worktree-creation-completion.test.ts`（新增）、
  `src/renderer/src/lib/new-workspace.test.ts`、`src/renderer/src/lib/worktree-creation-flow.test.ts`；
- `tests/e2e/new-workspace-swarm-pi-brief.spec.ts`（headless，随 CI 跑）：真实渲染进程点
  「新建工作区 → Swarm Coordinator → Create」，用 PATH 上的假 pi 在 exec 边界断言
  `ORCA_PI_PREFILL` + `ORCA_PI_PREFILL_SUBMIT=1` + 非空 `ORCA_PANE_KEY` 到齐、brief 不在
  argv；`tests/e2e/new-workspace-swarm-pi-real-agent.spec.ts`（opt-in `ORCA_PI_REAL_AGENT=1`，
  一次模型请求）用真实 pi 1.5.0 断言 session jsonl 里 brief 是已提交 user 消息、紧跟一条
  assistant 记录、cwd 为新工作区；
- `tsc -p config/tsconfig.node.json` / `tsconfig.web.json`、`oxlint`（改动文件）、
  `check-max-lines-ratchet.mjs`、`verify-localization-extraction.mjs`、
  `verify-localization-catalog.mjs` 均通过。

**没做**：托管扩展安装路径的端到端验证——扩展由 `buildPtyHostEnv` 的 host-env 装配安装，
但真实 pi 用例在空 agent 目录里没有观察到 `extensions/` 文件，因此该用例自行把生成扩展种进
agent 目录；「Orca 自己把文件写到 pi 会加载的位置」仍只有代码与单测。另未跑全量 vitest /
全量 e2e；`swarm/` 侧无 Python 改动。

已知与本改动无关的红点：`audit-localization-coverage.mjs --check` 在
`components/right-sidebar/incidents/IncidentDetailDrawer.tsx:131`（`sha256:`）与
`IncidentGrayTables.tsx:186`（`exit`）上失败，两文件本次未修改；本改动自己的 `max_workers`
字样已按技术字面量登记进 `config/localization-coverage-allowlist.json`。

### 10.5 issue #99 记录（启动条款改为结构化表单生成）

改动：§10.5 之前的自由文本仍是唯一存储入口，本轮在它上面加一层结构化输入，**不改** Run/grant
协议、不改首轮 prompt 模板的句式、不改 `max_workers` 的唯一入口。

- `orca/src/shared/swarm-launch-terms.ts`（新增，纯逻辑）：`SwarmLaunchTerms` 模型、
  `normalizeSwarmLaunchTerms`（版本号不匹配或字段非法一律读成"没有结构化条款"，不等同于授权）、
  `validateSwarmLaunchTerms`（金额/截止时间/尝试次数/绝对路径/合并目标分支，以及补充条款与字段
  的措辞级冲突）、`serializeSwarmLaunchTerms`、`resolveSwarmLaunchAuthorizationTerms`、
  `planSwarmLaunchTermsSettingsPatch`。
- `orca/src/shared/global-settings-types.ts`：新增 `swarmLaunchTermsStructured`。与
  `swarmLaunchTerms` 同为 renderer-writable only（不进 `SettingsUpdate` RPC schema），理由相同：
  worker 不能通过 `orca settings update` 给自己签发合并/部署权限。
- `orca/src/renderer/src/components/settings/SwarmLaunchTermsSetting.tsx`：表单（预算三态 / 带时区的
  截止时间 / 每 Task 尝试上限 / 四个可写根 / 8 个操作授权的三态 / 补充条款），下方显示"brief 将要
  携带的文本"原文，非法时只提示不保存（旧值继续生效）。
- 启动确认面：`NewWorkspaceComposerModal` → `NewWorkspaceComposerCard` →
  `NewWorkspaceComposerLaunchModeSection`，用**与简报同一个** resolver 渲染本次授权摘要。
- 旧文本兼容：不解析、不推断；原样载入补充条款，首次保存时若补充条款与旧文本逐字相同则清空旧字段，
  否则保留并给一个显式的"清除旧记录"按钮。结构化值存在时优先，旧字段不再被读取。

两项明确的边界（写在这里以免被下一次改动当成遗漏）：

- 表单校验**不是**运行时强制。`start_grant` 的 `spend`/`writableRoots` 是声明/审计字段，不是预算
  拦截器或文件系统沙箱；`max_workers` 之外的限流没有服务端实现。UI 文案按此写。
- 控制面（`SWARM_CONTROL_PLANE`）在客户端**没有**对应设置项，本轮也不新造一个；界面只说明
  "这里写的内容只随简报传递，不注入 agent 环境变量，路径存在不等于 readiness 或启动授权"。

已执行（`orca/`，复用同一 workspace 里已准备好的依赖树，按目录分批、`--maxWorkers=2`）：

- 单元/组件：`src/shared/swarm-launch-terms.test.ts`、`.../settings/OrchestrationPane.test.tsx`、
  `.../new-workspace/NewWorkspaceComposerLaunchModeSection.test.tsx`、
  `.../composer-state/quick-startup-plan.test.ts` → **4 files / 63 tests passed**；
  相邻回归 `hooks/composer-state` + `components/new-workspace` + `lib/swarm-launch-prompt*`
  → **34 files / 294 tests passed**；
- 类型：`tsc -p config/tsconfig.tc.web.json`、`config/tsconfig.node.json`、`config/tsconfig.cli.json`
  均 0 error（`config/tsconfig.web.json` 那 41 条 TS6307 在改动前的同一棵树里同样是 41 条，
  与本次改动无关，全部落在 main/preload/无关测试文件上）；
- 风格：`oxlint`、`oxfmt --check` 对全部改动文件通过；`check-max-lines-ratchet.mjs` OK
  （为此把 `global-settings-types.ts` 里的 `OrcaWorkspaceLayout` 并成一行：该文件正好在 300 行上限，
  加一个设置项没有别的余量）；
- 本地化：`verify-localization-extraction.mjs`、`verify-localization-catalogs.mjs` 通过；
  `audit-localization-coverage.mjs --check` 仍报 `right-sidebar/incidents` 的两条旧问题，
  改动前的同一棵树报同样两条；
- e2e（真实 Electron，`--project electron-headless --workers=1`，Xvfb）：新增
  `tests/e2e/swarm-launch-terms-form.spec.ts` 两例通过——表单保存/预览/非法值不保存，
  组合器只对 swarm 显示摘要——并与既有的 `tests/e2e/new-workspace-swarm-pi-brief.spec.ts`
  同批跑通（3 passed），说明新增的摘要没有打断真实派发链路；
- 视觉证据（未入库，位于 `orca/pr-evidence/issue-99/`，该目录已被 `orca/.gitignore` 忽略）：
  3 张表单态截图（旧文本原样载入 / 结构化填写 + 简报预览 / 相对路径被拒）、组合器摘要截图、
  窗口上下文截图，以及一段 16.4 s 的流程录像 `flow.mp4`。录像由 CDP screencast 帧合成
  （5 fps）：`x11grab` 在无头窗口上只能拿到黑屏，因为无头 Electron 不往 Xvfb 绘制；单帧像素
  仍是真实渲染，帧率不代表交互流畅度。

**没做**：没有任何真实 Run/Coordinator 演练，所以"授权文本被 Coordinator 正确读取、未覆盖项按
blocked 处理"仍未验证；headful（可见窗口 + 真实指针）一遍也没有跑，e2e 只在 headless 下通过；
`audit-localization-coverage` 的两条旧红点未修（不属于本议题）；采集录像用的
`tests/e2e/swarm-launch-terms-demo.spec.ts`（`ORCA_TERMS_DEMO=1` 才跑）作为一次性工具留在工作区，
未入库。
