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

`auto_evolve_tick.py` `reconcile()` 的逐 attempt 循环中，`observe()` 成功后：

- 仅当账本 attempt `state == 'Running'`（`Starting`/`Unconfirmed` 的权限等待
  已由 launch 投递窗口覆盖语义，`Validating` 之后 turn 已结束不可能再等权限）；
- 且 `facts['agentStatus']['status'] == 'permission'`；
- 且 `self.store` 存在（`--execute`，或 `--reconcile-only` 且有 scheduler store）
  且 `request['runtimeId'] == self.args.runtime_id`（与 settle 同一配对守卫）；
- 调 `ops.request_decision(...)`，`OpsError` 捕获后记入
  `facts['decisionRequest'] = {'code': …}`，不中断 tick 其余对账。

首次观测即升级，不加时间阈值：`permission` 状态本身即「turn 阻塞等人」，
不是瞬态噪声。`NeedsDecision` 不在 `ACTIVE` 集合，观测循环不会对它重复触发；
`request_decision` 对同题同选项同 card 幂等返回 `duplicate`。
用户 resolve 回 `Running` 后若仍阻塞，下一 tick 重新生成——这是有意的：
卡片消失意味着「不再阻塞」为假。

### 4.2 决策卡内容

`request_decision` 的 `question`/`options`/`card` 在同一 attempt 生命周期内保持
稳定（含 agent、terminal handle、issue 号），保证幂等与 UI 分组稳定：

- `question`：说明 agent、terminal handle、issue，指示「在终端批准或拒绝该权限
  请求，然后回来确认」；
- `options`：`continue`（recommended，语义「我已在终端处理，继续」）与
  `keep_waiting`（「暂不处理，保持等待」）。`decide()` 语义不变：任何合法选项
  都回 `Running`，真正的批准动作发生在终端；想退出由卡片旁既有的
  takeover/cancel 入口承担，不在 options 里伪造路由；
- `card`：`type: 'permission'`（`decisionTypeLabel` 已有该 label）、
  `impact`/`consequence`/`evidence`/`rollback`/`reversibility` 按契约填文本，
  `comparison` 为两个 option 各填 benefit/cost/risk；
- `validUntil` 缺省（`None`）：center 侧回落到授权 `deadlineAt`，到期
  `decision_expired`；
- **`context` 扩展**：card 携带
  `context: {agent, modelId, terminalHandle, worktreeId, issue, issueUrl}`，
  `auto_evolve_center.py` `_item()` 的 card 字段白名单增加 `'context'` 透传给
  渲染层——这是「打开工作区终端」深链的数据来源。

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

- **context 区**：agent / model / pool 徽标、issue 链接、terminal handle；
- **主 CTA「打开工作区终端处理」**：用 `decision.context.worktreeId` 走
  `useWorktreeById`，复用 deliver entry 的工作区/终端 tab 导航
  （`revealTaskWorkbenchDeliverTab` 一类），把用户直接带到能批准的终端；
- **选项区**：`continue` 设为 recommended 主按钮「我已处理，继续」→
  `decide(ids, 'continue', scope)`；「稍后处理」只关闭抽屉、不发 decide
  （卡片保留，继续计入积压与 badge）；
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
- resolve 后仍阻塞 → 每 tick 一对 transition，量级有界；若实践中噪音大，
  再议加观测次数阈值（本版按「首次观测即透出」）。
- 其他 agent（devin/codebuddy/antigravity/pi）本就 bypass 或无可补参数，
  透出机制对它们同样兜底。

## 7. 测试计划

- `swarm/tests/core/test_auto_evolve_tick.py`：Running+permission →
  NeedsDecision（scheduler 与 ledger 双写）、`working`/`idle` 不触发、
  dry-run（store=None）不升级、ledger-only attempt、`OpsError` 不中断 tick。
- `swarm/tests/core/test_auto_evolve_center.py`：decision card `context`
  字段透传。
- 回归：`tests/run_blast.sh --range <base>`。
- `orca/`：`auto-evolve-agent-specs.test.ts` 更新 codex 期望；扫其他 pin
  codex auto-evolve args 的用例；vitest 定向跑 quota-routing 与
  auto-evolve-center（`--maxWorkers=2`）。
- UI：permission 卡 context 渲染、CTA 的 decide choice、模型层 context
  透传的 vitest 用例。
