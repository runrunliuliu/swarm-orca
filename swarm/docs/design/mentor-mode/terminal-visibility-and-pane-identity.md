# Mentored 后台终端身份漂移与侧边栏不可见：技术方案

状态：设计方案（待实施，未授权部署/发布/Agent 启动）。
本文遵循公共仓库边界：文中仓库路径、工作区名、终端句柄与 paneKey 均为脱敏占位，不含私有主机、账号或真实运行 ID。

相关上下文：
- [辅导者模式开发计划](development-plan.md)
- `#585`：后台 `orchestrate` 终端 `paneKey` 漂移未同步更新 `auto_pane` Run，导致邮箱读写错位与消息失联
- `#586`：Mentored Mentor 启动就绪判定（`tui-idle`）与 `terminal.send(agentPrompt: true)` 受管投递对齐

---

## 1. 现象与问题边界

Auto Evolve 以 Mentored 模式启动任务时，Worker（如 Devin）与 Mentor（如 Antigravity / `agy`）均在同一工作区正常运行，且主进程 `agent-hooks` 存储与 `orca worktree ps` 都能看到两个 Agent 处于 `working`；但桌面端左侧边栏对应分支下**只能看到 Worker，看不到正在运行的 Mentor TUI**。

与 UI「新建工作区 → 导师结对」路径对比：
- **UI 路径**（`orca/src/renderer/src/lib/mentor-pair-launch.ts`）：在 Renderer 内直接调用 `launchAgentInNewTab`，先建好带 `launchAgent` 和确定 `tabId:leafId` 的正式 Tab，再由该 Tab spawn PTY。Renderer Tab 与 PTY 环境变量中的 `ORCA_PANE_KEY` 天生一致。
- **Auto Evolve 路径**（`auto_evolve_tick.py` `_launch_mentor_pair`）：通过 RPC `terminal.create` 传入 `presentation: 'background'` 创建 Mentor 终端。该路径跳过了 Renderer 侧 Tab 落盘，导致后续挂载时产生身份分裂。

---

## 2. 根因链（三处契约断层叠加）

### 2.1 `presentation: 'background'` 跳过了 Renderer Tab 落盘

- `auto_evolve_tick.py` 创建 Mentor 时希望“不抢焦点、不切换当前工作区”，但 `terminal.create` RPC 的 `presentation` 仅支持 `'background' | 'focused'`（`orca/src/shared/rpc-contract/terminal-unary-params.ts`），未暴露主进程内部已有的 `surfaceOwner: false` 选项，因此调用方只能传 `presentation: 'background'`。
- 在 `orca/src/main/runtime/orca-runtime-create-terminal.ts` 中：
  1. spawn 前生成 `<tabA>:<leafA>` 并固化进 PTY 环境变量 `ORCA_PANE_KEY`、`ORCA_TAB_ID`；
  2. 因 `presentation === 'background'`，直接跳过 `notifier.revealTerminalSession`，Renderer 中此时不存在 `<tabA>`。
- 之后用户点开该工作区时，Renderer 将这枚已存活的后台 PTY 挂载到一个新建的普通标签页 `Terminal 2`（分配了全新的 `<tabB>:<leafB>`，无 `launchAgent`），并通过 `syncWindowGraph` 把新绑定同步回主进程，覆盖了该 PTY 在 runtime 中的 `tabId` / `paneKey`。

> 这与 `#585` 中 `auto_pane` Run `coordinator_pane_key` 漂移源于**同一根因**：后台 PTY 在 spawn 时写死 `<tabA>:<leafA>`，后续被 Renderer 以 `<tabB>:<leafB>` 接管。

### 2.2 Hook 状态路径被 Renderer 静默挂起（`unknown_tab_id`）

1. Agent 进程内写死的环境变量不可变，所有 hook 事件继续以 `<tabA>:<leafA>` 上报主进程 `agentHookServer`（因此 `orca worktree ps` 仍能读到该行）。
2. 主进程转发 `agentStatus:set` 给 Renderer 时（`orca/src/main/startup/main-window-agent-status.ts`），调用 `runtime.getAgentStatusTerminalHandleForPaneKey(<tabA>:<leafA>)` 与 `getAgentStatusOrchestrationContextForPaneKey(<tabA>:<leafA>)`。
3. 由于 runtime 的 `leaves` 和 `pty.paneKey` 已被 `syncWindowGraph` 改写为 `<tabB>:<leafB>`，`getPtyRecordForPaneKey`（`orca/src/main/runtime/orca-runtime-get-pty-record-for-pane-key.ts`）按 `<tabA>:<leafA>` 查不到任何记录，两个 enrichment 字段均为 `undefined`。
4. Renderer 在 `agent-status-event-applicator.ts` 收到事件后：
   - `resolvePaneKeyFromRoutingIndex` 找不到 `<tabA>`（`exists = false`）；
   - `hasRuntimeBackedWorktreeAttribution(data)` 因 `terminalHandle` 和 `orchestration` 均缺失而返回 `false`；
   - 事件以 `agent_hook_unattributed`（`reason: 'unknown_tab_id'`）滞留在 pending 队列，永不写入 `store.agentStatusByPaneKey`。
5. 同时，`orca/src/shared/pane-key-alias.ts` 的 `canRegisterPaneKeyAlias` 仅允许旧数字 key 或 `$$...$$` remint key，不桥接两个普通 UUID。

### 2.3 标题 / 进程兜底路径将默认标题误判为退出证据

- 真实挂载的 Tab（`<tabB>:<leafB>`）没有 hook 状态，左侧边栏转入 `buildTitleDerivedAgentRows`（`orca/src/renderer/src/components/sidebar/worktree-title-derived-agent-rows.ts`）。
- 该 Tab 是普通挂载产生的，`launchAgent` 为空；对于 `agy` 等不写 OSC 标题的 TUI，Tab 标题停留在 `defaultTitle`（如 `Terminal 2`）。
- `resolveTitleDerivedPaneAgent`（`orca/src/renderer/src/components/sidebar/title-derived-pane-agent-identity.ts`）在消费 `paneForegroundAgentByPaneKey`（`agentEvidence === 'process-read'`）前，调用 `titleRetiresProcessRead` → `titleShowsNoAgent(title, defaultTitle)`（`orca/src/shared/shell-process-detection.ts`）。
- 因 `trimmed === defaultTitle.trim()` 命中，`titleShowsNoAgent` 返回 `true`，把仍然存活的前台进程识别结果也一并丢弃，最终返回 `null`。

结果：**Hook 路径被拒收 + 进程兜底被清退 → 左侧边栏完全不可见**。

---

## 3. 设计原则

1. **单一真相与源头消漂移**：能从源头避免 `paneKey` 裂开的场景（桌面主机上的静默 Agent 启动），优先在创建阶段直接落盘同 ID 的 Renderer Tab，与 `worktree.create`（Worker）和 UI 导师结对保持一致的静默可见语义。
2. **后台 PTY 身份可追踪（纵深防御）**：对确实以纯后台创建的 PTY（无头主机、CLI、移动端或窗口尚未就绪），主进程必须保留其 spawn 原始 `paneKey` 与实时 `paneKey` 的映射，确保挂载后 hook 状态不会失联。
3. **保守修补兜底启发式**：`titleRetiresProcessRead` 存在的原因是 Codex 退出时会清空 OSC 标题回落到默认标题（`#23767`），调整兜底逻辑时不能破坏该退出检测不变量。
4. **远端线缆向后兼容**：严格遵守 `orca/docs/reference/remote-wire-compatibility.md`——仅新增可选字段，旧主机忽略新字段时安全降级，不引入破坏性变更。

---

## 4. 方案拆分

方案分为 **M1（源头对齐：静默可见 Tab）** 与 **M2（底层兜底：后台 PTY 接管与身份映射）** 两个可独立交付、互不阻塞的阶段；M1 立即解决 Mentored Mentor 与 Worker/UI 体验不一致，M2 根治所有后台 PTY 后续挂载引发的 hook 归属断裂（并与 `#585` 的 `paneKey` 漂移治理形成闭环）。

### 4.1 M1：`terminal.create` 暴露静默可见创建，对齐 Mentor 与 Worker 启动语义

#### 4.1.1 Orca RPC 层：暴露可选字段 `surfaceOwner`
- **Schema**（`orca/src/shared/rpc-contract/terminal-unary-params.ts`）：在 `TerminalCreateParams` 新增可选字段 `surfaceOwner: z.boolean().optional()`（仅 `false` 生效，与内部 `ownerSurfacing()` 约定一致）。
- **Handler**（`orca/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts`）：将 `params.surfaceOwner === false ? { surfaceOwner: false } : {}` 透传给 `runtime.createTerminal(...)`。
- **行为矩阵**：

| 调用参数 | PTY Spawn 位置 | 是否调用 `revealTerminalSession` | 是否切工作区 / 抢焦点 | 适用场景 |
| --- | --- | --- | --- | --- |
| `presentation: 'focused'` | Renderer 或后台后聚焦 | 是（`activate: true`） | 是 | 人工显式打开并聚焦 |
| 省略 `presentation` + `surfaceOwner: false` | 后台 spawn，随后静默建 Tab | 是（有桌面窗口时）；无头主机自动降级为纯后台 | **否**（`shouldActivate=false`、`shouldSurfaceOwner=false`） | Worker（`worktree.create`）、Orchestration Worker、**Auto Evolve Mentor** |
| `presentation: 'background'` | 纯后台 spawn | 否 | 否 | 明确不需要桌面 Tab 的纯后台/临时 PTY |

- **向后兼容**：旧版 Orca 宿主机不认识 `surfaceOwner` 时会忽略该字段；但对桌面端调用方，若需兼容旧宿主，可在文档/能力探测中明确行为，或在 `auto_evolve_tick.py` 仅在宿主支持或直接省略 `presentation: 'background'` + 传 `surfaceOwner: false`（需确认宿主机同步升级，与 `#585` / `#586` 一致）。

#### 4.1.2 Swarm 层：`auto_evolve_tick.py` 对齐静默可见创建
- 在 `auto_evolve_tick.py` `_launch_mentor_pair` 调用 `terminal.create` 时：
  - 移除 `'presentation': 'background'`；
  - 传入 `'surfaceOwner': False`（保留 `'title': 'Mentor'`、`'startupAgent'`、`'autoEvolveCandidate'`、`'orchestrate': True`）。
- 预期效果：
  - 桌面端启动 Mentored 任务时，Mentor 立即在对应 worktree 中落盘为正式 Tab（标题 `Mentor`、`launchAgent` 正确、`tabId:leafId` 与 `ORCA_PANE_KEY` 完全一致），且不切换用户当前工作区、不抢焦点；
  - 无桌面窗口/无头主机上，`orca-runtime-create-terminal.ts` 中 `this.notifier?.revealTerminalSession` 不存在时自动保持 `surface: 'background'`，不报错。

---

### 4.2 M2：后台 PTY 被 Renderer 接管时的 `paneKey` 身份守恒与 Hook 归属修复

M1 解决 Mentor 自身误用 `background` 的问题；M2 解决**任意** `presentation: 'background'` PTY 之后被桌面端挂载时的通用缺陷。

#### 4.2.1 Runtime 层：记录不可变的 `spawnPaneKey` 并在查找与同步时保持映射
- 在 `RuntimePtyWorktreeRecord`（`orca/src/main/runtime/runtime-terminal-state-records.ts` 与 `orca-runtime-record-pty-worktree.ts`）增加只读/首次写入字段 `spawnPaneKey: string | null`，在 `registerPty` 首次绑定该 incarnation 时写入（同 `incarnationId` 生命周期内不被 `syncWindowGraph` 覆盖；进程重建/换 incarnation 时重置）。
- 在 `getPtyRecordForPaneKey(paneKey)`（`orca/src/main/runtime/orca-runtime-get-pty-record-for-pane-key.ts`）的回退查找中，除匹配当前 `pty.paneKey` 与 `leafId` 外，同时匹配 `pty.spawnPaneKey === paneKey`（优先返回 `connected === true` 的记录）。
- **直接收益**：
  - 即使 PTY 后来被挂载到了 `<tabB>:<leafB>`，Agent 用环境变量 `<tabA>:<leafA>` 发出的 hook 仍能通过 `getPtyRecordForPaneKey` 解析到同一条 live PTY，从而拿到正确的 `terminalHandle` 与 `orchestration` 上下文；
  - `main-window-agent-status.ts` 在转发 `agentStatus:set` 时，若发现 `paneKey === pty.spawnPaneKey` 且当前 live `pty.paneKey` 已变更为 `<tabB>:<leafB>`（且属于同一 `worktreeId` 与同一 `incarnationId`），可一并把当前权威 `paneKey`（或通过 `agentHookServer` 的受控 alias 机制）归并到 `<tabB>:<leafB>`，使状态直接绑定到 Renderer 真实 Tab 上，而不是靠合成 fallback tab 悬空显示。

#### 4.2.2 Hook Server 别名边界（受控扩展，不放开任意字符串）
- 若采用 `agentHookServer` 侧别名映射（而非仅在 IPC 转发层重写），须严格保持 `pane-key-alias.ts` 的安全边界：
  - **禁止**放开任意两个 UUID 的无条件 alias；
  - 仅允许主进程 runtime 在**验证了同一 `ptyId` + 同一 `incarnationId` + 同一 `worktreeId`** 且 `fromPaneKey === pty.spawnPaneKey`、`toPaneKey === liveLeafPaneKey` 时，以 `authorityVerified: true` 显式注册一次 `spawnPaneKey → livePaneKey` 映射（并在 PTY 退出/换代时随 `ptyId` 一起清理）。
- 这样主进程 canonical store（`lastStatusByPaneKey`）与 Renderer、Mobile、`worktree ps` 看到的 `paneKey` 全部收敛到同一个 live key，完全符合 `orca/docs/reference/agent-status-store.md` 的单一 store 原则。

#### 4.2.3 Renderer 接管已有后台 PTY 时的身份保留（可选增强）
- 检查 Renderer 挂载 detached/eager live PTY 的路径（`deferred-session-reattach-choice.ts` 及对应 tab 创建入口）：当一个后台 PTY 尚未在任何 Tab 中存在、且 runtime 已有其 `tabId`/`leafId`/`launchAgent`/`title` 时，优先复用该 PTY 的原始 `tabId`/`leafId`（与 `terminal-presentation-ipc-bridge.ts` L106 的 `id: tabId` 思路一致）。
- 若该点与 M2.1 同时落地，后台 PTY 挂载后甚至不再发生 `paneKey` 漂移，也能从源头消除 `#585` 的同类漂移风险。

#### 4.2.4 进程兜底路径的审慎边界（不破坏 `#23767`）
- 现有 `titleRetiresProcessRead` 把 `title === defaultTitle` 视为退出证据，是为了处理 Codex 退出时发空 OSC 0 回到默认标题的情况。
- 经分析，只要 M1 + M2.1/M2.2 落地，有 hook 的 Agent（包括 `antigravity` / `agy`）就会走主路径 `agentStatusByPaneKey`，不再依赖 `buildTitleDerivedAgentRows`。
- 若需进一步覆盖**完全无 hook 且永不写 OSC 标题**的 TUI Agent，应仅在「该 pane 从未观察到过非默认标题（即没有发生过从 Agent 标题回落到默认标题的边沿）」且 `foreground.shellForeground === false` 时才不触发 `titleRetiresProcessRead`；**不得**简单删除 `trimmed === defaultTitle?.trim()` 检查，以免回归 `#23767`。建议将此项作为低优先级可选跟进，避免与 M1/M2 混改。

---

## 5. 与 `#585`、`#586` 的关系

| Issue | 关注层 | 与本方案的协作关系 |
| --- | --- | --- |
| `#585` | `orchestration.db` 的 `auto_pane` Run `coordinator_pane_key` 随 `paneKey` 漂移未同步 | 本方案 M1 从源头避免 Mentor 触发后台漂移；M2.1/M2.3 进一步守恒 PTY 身份；`#585` 仍需独立保证 `runs.coordinator_pane_key` 在任何 `paneKey` 变更时同步更新 |
| `#586` | Mentor 启动等待 `tui-idle` + `terminal.send(agentPrompt: true)` 受管投递 | 正交，可并行推进；合并后 Mentor 启动将同时具备“正确可见 Tab + 可靠就绪与投递” |
| 本方案 | Mentor 静默可见 Tab 对齐 + 后台 PTY 接管后 hook/侧边栏归属守恒 | M1 改 `terminal.create` RPC 与 `auto_evolve_tick.py`；M2 改 `orca/src/main/runtime` 与 `agent-hooks` |

---

## 6. 验收与测试计划

### M1 验收
1. **Orca 单元测试**：
   - `TerminalCreateParams` 接受 `surfaceOwner: false`，拒绝非布尔值；
   - `terminal.create` 传入 `surfaceOwner: false`（不传 `presentation`）时，桌面端调用 `revealTerminalSession` 且透传 `surfaceOwner: false`，Renderer 创建与 `ORCA_PANE_KEY` 同 `tabId:leafId` 的 Tab、带 `launchAgent` 与 `title`，且不触发 `activateTerminalInitiatedWorktree` / `revealWorktreeInSidebar` / `focusTerminalInitiatedTab`。
2. **Swarm 单元测试**（`tests/core/test_auto_evolve_tick.py` 或相关 blast-radius 模块）：
   - `_launch_mentor_pair` 调用 `terminal.create` 时不传 `presentation: 'background'`，传 `surfaceOwner: False`。

### M2 验收
1. **Orca Runtime / Hook 单元测试**：
   - 模拟 `presentation: 'background'` 创建 PTY（`spawnPaneKey = <tabA>:<leafA>`），随后 `syncWindowGraph` 将同一 `ptyId`（同 `incarnationId`）绑定到 `<tabB>:<leafB>`：
     - `getPtyRecordForPaneKey(<tabA>:<leafA>)` 仍返回该 live PTY，`getAgentStatusTerminalHandleForPaneKey` 与 `getAgentStatusOrchestrationContextForPaneKey` 非空；
     - Agent 以 `<tabA>:<leafA>` 上报 hook 后，状态正确归属到 live Tab 并进入 Renderer `store.agentStatusByPaneKey`，侧边栏展示该 Agent（无需依赖 OSC 标题）；
     - 同一 `ptyId` 换代（新 `incarnationId`）或退出后，旧 `spawnPaneKey` 映射被清理，不串染新进程。
2. **实机验证**（需重建并重启本地 Orca 客户端 + 部署 control plane 后执行，不在纯代码提交阶段宣称）：
   - 触发一次 Auto Evolve Mentored 任务（含 `antigravity` / `agy` 作为 Mentor），确认：
     - 不切换当前工作区/不抢焦点；
     - 目标分支左侧边栏同时显示 Worker 与 Mentor（`Antigravity`）；
     - `orca terminal list` 与 `orca worktree ps` 中 Mentor 的 `tabId:leafId` 一致。
