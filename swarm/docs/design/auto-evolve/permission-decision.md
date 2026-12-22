# Auto Evolve · Agent 权限阻塞透出与 codex 启动参数修复

**状态：提案，待实施。** 动机来自 #419 试运行的实测观测（attempt `be8a3066`，2026-12-21）：
一个 codex 任务在权限确认界面停住数小时，账本保持 `Running`，驾驶舱只显示「进行中」，
没有任何待决策提示，直到人工发现并在终端处理。本文定义两层修复：从源头消除 codex
权限弹窗（方案 A），以及把「agent 阻塞等人」统一透出为待决策卡（方案 B），
并给出决策卡 UI 的设计稿（`ui/design-11-permission-decision.png`）。
本文不改变 `decide()` 的既有语义，也不新增调度状态。

## 1. 现象与证据

- 账本：`#419` attempt `be8a3066548f4622aa068fe1f9d9c0ab`，recommendation
  `{agent: codex, profile: fast, modelId: gpt-6.2-sol, poolId: codex_code_plan}`，
  `origin: auto_refill`，launch 确认后停在 `Running`。
- 观测：`terminal.agentStatus` 报告 `status: "permission"`（agent TUI 停在权限确认），
  之后人工在终端批准，agent 继续并完成（archive 产出 `verification.json`/`report.md`）。
- 期间驾驶舱 items 中该任务为 `kind: notification`、`state: Running`，
  晨报「待决策 0」「人工积压 0/3」——用户无从得知它在等批准。

## 2. 根因：两层缺口

### 2.1 codex 的 auto-evolve 启动参数丢了权限绕过（源头）

- Orca 给 TUI agent 的默认启动参数里，codex 的 yolo 参数是
  `CODEX_TUI_YOLO_ARGS = '--dangerously-bypass-approvals-and-sandbox'`
  （`orca/src/shared/codex-tui-agent.ts`），bypass 是默认姿态。
- auto-evolve 的显式候选启动走 `startupAgentArgs`，它**整体替换**配置的默认参数
  （`agent-startup-plan-inputs.ts`：`agentArgs !== undefined ? agentArgs : 默认`）。
  `autoEvolveLaunchAgentArgs('codex', …)` 只产出 `--profile fast --model gpt-6.2-sol`，
  bypass flag 被静默丢弃——与 #307 devin 丢 `--permission-mode bypass` 同类。
- `AUTO_EVOLVE_UNATTENDED_ARGS`（`auto-evolve-launch-args.ts`）已为
  devin/codebuddy/antigravity 补回各自的 yolo 参数，codex 被注释
  「its profiles carry the posture」排除；但实测 `~/.codex/fast.config.toml`、
  `deep.config.toml` 只含 `model`/`model_reasoning_effort`，没有
  `approval_policy`，该假设不成立。

### 2.2 「阻塞等人」没有任何透出路径（兜底）

- `terminal.agentStatus.status == 'permission'` 属于 `TURN_STATES`
  （`auto_evolve_completion.py`）：turn 未结束 → tick 不结算；也没有任何代码把它
  升级为 `NeedsDecision` 或 attention 条目。
- 驾驶舱 `kind: decision` 的唯一来源是账本 `NeedsDecision`，而它只能由
  `auto_evolve_cli.py request-decision` 触发；无人值守链路（launch prompt、tick
  reconcile、completion 评估）都不调用它。启动 prompt 也没有告知接收 Agent
  存在这条路径。
- 结果：agent 何时恢复完全依赖人恰好看见终端。其他状态（`Failed`、`Blocked`、
  `ManualTakeover`）都至少作为 notification/晨报条目出现，唯独「等权限」完全静默。

## 3. 方案 A · codex 启动参数补回 bypass（`orca/`）

`src/main/quota-routing/auto-evolve-launch-args.ts` 的 `AUTO_EVOLVE_UNATTENDED_ARGS`
增加：

```ts
codex: YOLO_TUI_AGENT_ARGS.codex   // '--dangerously-bypass-approvals-and-sandbox'
```

产出 `--dangerously-bypass-approvals-and-sandbox --profile fast --model gpt-6.2-sol`，
与 devin/codebuddy/antigravity 同一 prepend 机制。同步更新文件头注释中
「Codex … profiles carry the posture」的过时假设。

- 该 flag 与 sandbox 一起关闭，但这正是 Orca codex 默认 yolo 启动参数，
  auto-evolve 对齐默认姿态，不是新增风险面；交互约束仍由启动 prompt 承担
  （不合并、不部署、不关 issue）。
- 身份核验不受影响：`launchReceipt`/`agent.quota.launchOutcome` 只核
  candidateId/agent/profile/modelId/poolId 五字段。
- `pi` 仍无 yolo 参数可补，维持现状；`codex-ark` 不在
  `AUTO_EVOLVE_LAUNCH_SPEC_AGENTS`，不在本次范围。

## 4. 方案 B · permission 阻塞自动透出为待决策（`swarm/`）

### 4.1 触发点

`auto_evolve_tick.py` `reconcile()` 的逐 attempt 循环中，`observe()` 成功后、
`settle()`/`_observe_completion`/`_settle_completion` 全部跑完之后：

- 仅当账本 attempt `state == 'Running'`（`Starting`/`Unconfirmed` 的权限等待
  已由 launch 投递窗口覆盖语义，`Validating` 之后 turn 已结束不可能再等权限）；
- 且重查账本 attempt 仍为 `Running`——同一 tick 内 identity 校验失败
  （`Running→Unconfirmed`）或 completion 结算都可能先改状态，
  `request_decision` 要求 `Running`，不满足时记 `OpsError` 即可；
- 且 `facts['agentStatus']['isRunningAgent'] is True` 且
  `facts['agentStatus']['status'] == 'permission'`。`isRunningAgent=False` 时
  `turn_ended` 已判 turn 结束、completion 路径优先，不应再要决策卡；
- 且 `self.store` 存在（`--execute`，或 `--reconcile-only` 且有 scheduler store）
  且 `request['runtimeId'] == self.args.runtime_id`（与 settle 同一配对守卫）；
- 调 `ops.request_decision(...)`，`OpsError` 捕获后记入
  `facts['decisionRequest'] = {'code': …}`，不中断 tick 其余对账。

首次观测即升级，不加时间阈值：`permission` 状态本身即「turn 阻塞等人」，
不是瞬态噪声。代价要写明：`NeedsDecision` 不在 `ACTIVE` 集合，观测循环对它
整体跳过——期间 tick 不对账、不结算，turn 若实际已结束也要等人工 `decide`
解冻。若 `agentStatus` 采样误报（陈旧/抖动），attempt 会被冻结到有人处理；
这是有意取舍，若实践中噪音大再议加连续观测阈值。
`request_decision` 对同题同选项同 card 幂等返回 `duplicate`；
用户 resolve 回 `Running` 后若仍阻塞，下一 tick 重新生成——每次 resolve
至多一对 transition，有界。

### 4.2 决策卡内容

`request_decision` 的 `question`/`options`/`card` 在同一 attempt 生命周期内保持
稳定（含 agent、terminal handle、issue 号），保证幂等与 UI 分组稳定：

- `question`：说明 agent、terminal handle、issue，指示「在终端批准或拒绝该权限
  请求，然后回来确认」；
- `options`：`continue`（recommended，语义「我已在终端处理，继续」）与
  `keep_waiting`。两个选项缺一不可——center 只在 `len(set(options)) >= 2`
  时渲染 `kind: decision`。但 `decide()` 对任何合法选项都回 `Running`，
  `keep_waiting` 若被提交语义等同 `continue`：UI 特判必须把它渲染为
  不可提交的说明项（不进 radiogroup、不参与确认），只让「关闭抽屉」承担
  「暂不处理」；想退出由卡片旁既有的 takeover/cancel 入口承担，
  不在 options 里伪造路由；
- `card`：`type: 'permission'`（`decisionTypeLabel` 已有该 label）、
  `impact`/`consequence`/`evidence`/`rollback`/`reversibility` 按契约填文本，
  `comparison` 为两个 option 各填 benefit/cost/risk；
- `valid_until` 传授权 `deadlineAt`：`decide()` 的过期判定只看
  `detail.validUntil`（`_decision_expired`），`None` 会让到期 decide 仍回
  `Running`。注意过期是懒惰的——只有下一次 `decide` 调用才落
  `Blocked(decision_expired)`，系统内没有自动过期清扫；且 center 展示侧
  `validUntil or auth.deadlineAt` 的回落在授权续期后会跟着延长（展示期限
  ≠ 记录期限，以记录值为准）；
- **`context` 扩展**：card 携带
  `context: {worktreeId, terminalHandle}`（可附 `agentStatus` 原文）。
  agent/modelId/poolId/issue/issueUrl item 顶层已由 `_item_display` 提供，
  不必重复透传。`auto_evolve_center.py` `_item()` 的 card 字段白名单
  增加 `'context'` 透传给渲染层——这是「打开工作区终端」深链的数据来源。

### 4.3 生效面

`NeedsDecision` 进入既有管线：驾驶舱 decision 流、侧栏待决策 badge、晨报
「待决策」、人工积压计数（合计 3 项暂停补单）。语义成立——它确实占用执行槽
且确实需要人。

## 5. UI 设计（`orca/renderer` + 设计稿）

现状 `DecisionDetailSheet` 是通用「选选项 → benefit/cost/risk 对比 → 确认」
工作台；`decisionTypeLabel` 已识别 `permission` 类型但从未有生产者。
设计稿见 [`ui/design-11-permission-decision.png`](ui/design-11-permission-decision.png)
（源码 `ui/src/11-permission-decision.html`，1360×860 @2x）。

`decision.type === 'permission'` 时特判渲染：

- **context 区**：agent / model / pool 徽标、issue 链接、terminal handle
  （agent/model/pool/issue/issueUrl 直接用 item 顶层字段，context 只补
  worktreeId 与 terminalHandle）；
- **主 CTA「打开工作区终端处理」**：用 `decision.context.worktreeId` 走
  `useWorktreeById` 激活工作区，再按 `context.terminalHandle` 定位其
  tab/pane 聚焦（`activateAndRevealWorktree` + `activateTabAndFocusPane`
  一类路径）。注意 `revealTaskWorkbenchDeliverTab` 不适用——它只 reveal
  deliver 会话的 marker tab，无 marker 时返回 false；
- **选项区**：`continue` 设为 recommended 主按钮「我已处理，继续」→
  `decide(ids, 'continue', 'once')`；`keep_waiting` 渲染为不可提交的说明项，
  「稍后处理」由关闭抽屉承担（卡片保留，继续计入积压与 badge）；
- **scope 锁定 `once`**：permission 卡的 `decision.key` 含逐 attempt 唯一的
  context，`project`/`all`/`deny` 写出的 policy 永不匹配未来卡片，
  特判隐藏 `DecisionScopePicker` 或强制 once；
- 通用字段（question、evidence、有效期、授权范围、对比表）保持兼容渲染，
  permission 卡同样走 radiogroup，context 只是附加信息，不特判破坏其他类型。

模型层：`auto-evolve-center-model.ts` 的 decision 类型增加可选 `context`
字段；labels 补 permission 相关文案。

## 6. 非目标与边界

- 不扩展 `decide()`/`resolve_decision` 的状态机：不为 permission 卡发明
  takeover/cancel 选项路由，退出走既有独立动作。
- 不放宽任何准入/安全门禁；bypass 对齐的是 Orca 各 agent 已有的默认姿态。
- `--reconcile-only` 与 `--dry-run` 行为：前者在有 store 时同样透出；
  后者只在 reconciliation facts 保留 `agentStatus`，不写账本。
- ledger-only attempt（无 scheduler row）：`request_decision` 可用，但 center
  的 decision kind 要求 ledger+scheduler 配对，不渲染卡片——auto-refill
  均有 row，属可接受边界。
- resolve 后仍阻塞 → 每次 resolve 至多一对 transition（NeedsDecision 期间
  tick 不再观测），量级有界；若实践中噪音大，再议加观测次数阈值
  （本版按「首次观测即透出」）。
- 授权续期/重绑会改变 `authId`，使 `decide()` 的 conditions 漂移检查落
  `Blocked(decision_conditions_changed)` 而非 `Running`——对「我已在终端
  处理」的语义不符，但属既有 decide 语义不改；Blocked 在
  `RECONCILE_STATES` 内，下一 tick 可自愈拉回 Running 再重新透出，
  代价是一轮额外 transition 噪音。
- 到期语义是懒惰的：`valid_until=deadlineAt` 只保证「到期后的 decide 落
  `Blocked`」，系统不自动把 NeedsDecision 转走；到期后 center 展示侧把卡片
  移出 decision 流（`reason=decision_expired`），账本停留 NeedsDecision
  计入积压，退出仍靠人工 decide/takeover/cancel。
- 其他 agent（devin/codebuddy/antigravity/pi）本就 bypass 或无可补参数，
  透出机制对它们同样兜底。

## 7. 测试计划

- `swarm/tests/core/test_auto_evolve_tick.py`：Running+permission+
  `isRunningAgent` → NeedsDecision（scheduler 与 ledger 双写，
  `valid_until` 等于授权 `deadlineAt`）、`working`/`idle`/`isRunningAgent=False`
  不触发、settle 同 tick 改状态后不请求、dry-run（store=None）不升级、
  ledger-only attempt、`OpsError` 不中断 tick。
- `swarm/tests/core/test_auto_evolve_center.py`：decision card `context`
  字段透传。
- 回归：`tests/run_blast.sh --range <base>`。
- `orca/`：`auto-evolve-agent-specs.test.ts` 更新 codex 期望；`worktree-auto-evolve.test.ts`
  等 pin codex `startupAgentArgs` 的用例同步更新；vitest 定向跑
  quota-routing 与 auto-evolve-center（`--maxWorkers=2`）。
- UI：permission 卡 context 渲染、CTA 按 terminalHandle 聚焦终端、
  `keep_waiting` 不可提交、scope 锁定 `once`、模型层 context 透传的
  vitest 用例。
