# 启动命令契约：wrapper、shell 兼容与送达断言

本文说明**启动命令（launch command）**必须满足的形状，以及启动入口如何判断“任务是否真的
进入了会话”。起因是 issue #88：在一个已有工作区里新建交付终端时，真正写入的启动命令不是
agent 本体，而是一段 shell wrapper；wrapper 只在某个专用分支里透传 prompt，实际走的分支只把
`--yolo` 交给 agent，于是 TUI 正常起来、输入框为空、brief 从未送达。而屏幕上唯一像“报错”的
东西是 wrapper 自己的 shell 兼容性问题（`shopt: command not found`、`bad substitution`）——
它出现在 TUI 之前，被读成“启动失败”。

本文只规定可离线验证的契约与断言，不授权部署、不重启服务、不修改任何私有启动命令。

## 1. 启动命令是什么

“启动命令”是创建终端（或创建带 agent 的 workspace）时写入 PTY 的那一整串字符串。它对 agent
而言有两条可能的来源：

| 来源 | 形状 | 谁拥有 prompt 的透传 |
| --- | --- | --- |
| agent 自己的可执行文件 | `traecli --yolo '<brief>'` | agent 的 CLI（位置参数） |
| 包装器（wrapper） | `sh -c '<脚本>' wrapper-dispatch --yolo '<brief>'` 等 | **wrapper**，CLI 看不到被丢掉的部分 |

第二种形状是合法配置，但 wrapper 因此获得了“可以静默丢掉 brief”的能力：它退出 0、agent
正常启动，任何进程/标识/退出码都仍然像成功。

## 2. 契约（wrapper 必须满足）

1. **要么透传 brief，要么失败**。唯一不允许的行为是“退出 0 但丢掉 brief”。需要区分模式时，
   非目标分支必须**非零退出并把原因写到 stderr**，不能 `exec agent "$@"` 式地“看起来转发了”。
2. **单一路径**。冒烟/演练用的受限分支（例如只允许某个固定 worktree、带
   `--sandbox read-only --disable plugins`）不得与交付启动器共用同一份脚本：把受限守卫写在一条
   分支里、其余分支直通，等于让只读边界变成无保护执行。
3. **`exec` agent 本体**。不要让 wrapper 留在进程树里：Orca 识别 agent 用的是前台进程名
   （`expectedProcess` 及其别名），wrapper 常驻会让可观测性、送达断言与后续恢复判断都变差。
4. **shell 兼容**：POSIX 下启动命令由 `/bin/sh`（Debian/Ubuntu 上是 dash）执行；登录 shell 为
   zsh 时同样可能命中。因此：
   - bash 专有语法（`shopt`、`${!var}`、`[[ ]]`、数组、`source` 的部分行为）不得出现在被
     `sh`/zsh 直接执行的脚本里；
   - 需要 bash 时显式 `exec bash -lc '<脚本>'`（或给脚本 `#!/usr/bin/env bash` 并由它自己
     exec），不要假设外层 shell 是 bash；
   - bash-only 的环境脚本不得在 `sh`/`zsh` 下被**静默 source**。要容忍坏环境就把它放进子 shell
     并显式处理失败（见 §3 的 fixture），否则一个展开错误会直接终止外层 shell。

## 3. 最小复现 fixture

`swarm/tests/fixtures/launch-command/` 下有三个可执行 fixture，用同一个 stub agent 就能复现
issue #88 的两个现象。它们不连接 Orca、不启动任何真实 agent：

```bash
# 1) bash-only 环境脚本 + wrapper：复现 shopt / Bad substitution
AGENT_CLI=<stub> sh swarm/tests/fixtures/launch-command/bash-only-env-wrapper.sh --yolo '<brief>'
#   stderr:
#   bash-only-env-wrapper.sh: 11: ./bash-only-env.sh: shopt: not found
#   bash-only-env-wrapper.sh: 14: ./bash-only-env.sh: Bad substitution
#   exit 0，agent 仍然启动 —— 噪声不是“启动失败”

# 2) 只在专用分支透传的 wrapper：复现“退出 0 但 brief 丢失”
AGENT_CLI=<stub> sh swarm/tests/fixtures/launch-command/prompt-swallowing-wrapper.sh --yolo '<brief>'
#   stub 收到的 argv: --yolo          （brief 不在其中，stderr 为空，exit 0）

# 3) 契约形状：单一路径转发
AGENT_CLI=<stub> sh swarm/tests/fixtures/launch-command/prompt-passthrough-wrapper.sh --yolo '<brief>'
#   stub 收到的 argv: --yolo <brief>
```

离线测试把这些结果钉在 `swarm/tests/core/test_launch_delivery.py`
（`WrapperContractFixtureTests`）与启动入口的断言上。fixture 只是证据，不是可部署的启动器。

## 4. 送达断言：启动入口必须证明任务进入了会话

`agentTerminalHandle`、`createdWithAgent`、`startupTerminal.spawned` 只能证明**进程起来了**，
不能证明 brief 送达。因此启动入口（当前是 `swarm/skills/auto-evolve/scripts/rpc.py`）在
`worktree.create` 回执通过 agent 断言之后，继续做一次**有界、只读**的观察：

- 只读方法：`terminal.agentStatus`（每轮）+ 判定失败后的 `terminal.read`（只用于分类 pane 文本）；
- 观察窗口：`--delivery-timeout`（默认 120s）、轮询 `--delivery-poll`（默认 2s）、单次读超时
  `--status-timeout`（默认 30s）；
- 唯一正证据是 agent 自己上报的 turn：`status` 为 `working` 或 `permission`；
- 其余一律 `launch_unconfirmed`，并带上证据：

| reason | 含义 | 读者应做的 |
| --- | --- | --- |
| `no-turn-observed` | agent 在跑，但窗口内没有任何 turn | 可能是 brief 没送到（wrapper 分支），也可能是 agent 还在启动；见 `launchOutputClass` |
| `agent-not-running` | 终端前台不是 agent | 启动命令本身有问题（wrapper 失败/exec 了别的东西），不是“稍后会送达” |
| `status-unavailable` | 读不到/读不懂状态，agent 在跑但从不发布 `status`，或 handle 不一致 | 该 agent 没有状态 hook，或该 host 没有 `terminal.agentStatus`；送达无法证明 |

读次数另有一个硬上限（`MAX_STATUS_READS`，10,000）。默认 120s / 2s 远达不到它；若把
`--delivery-poll` 设得极小同时窗口很大，receipt 的 `statusReads` 会等于该上限，表示观察被读次数
截断，而不是窗口到期——此时同样不能声称“任务没送到”。

证据字段：`agentHandle` / `agentHandlePresent` / `statusReads` / `agentRunningObserved` /
`lastAgentStatus` / `lastReadError` / `launchOutputClass`。判定失败时 receipt 写在 intent 旁边
（`<intent>.delivery.json`），**不重发 prompt、不重试 Enter、不重开 agent、不删意图**。

`launchOutputClass` 是与 verdict 并列的独立事实：

| 值 | 含义 |
| --- | --- |
| `shell-compatibility` | pane 里出现 bash-only 构造在 `sh`/`zsh` 下的报错（`shopt: … not found`、`bad substitution`）。这是启动命令的缺陷，**不是**送达失败的判据；给读者的说明必须两者分开 |
| `none` | 没有识别到该类噪声（不代表送达或失败） |

因此“命令没用”（`agent-not-running`）与“任务没送到”（`no-turn-observed`）在回执里是两个
reason，不会共用一句“启动失败”。

## 5. 边界与已知限制

- 断言依赖 agent 的状态 hook 与 host 的 `terminal.agentStatus` 读；两者任一缺失就是
  `status-unavailable`，而不是“假装送达”。这类 agent 通过本入口启动时无法证明送达。
- 事故主机上的 Trae 报 `isRunningAgent: true` 且 `status: null`（不发布 turn 状态）。这同样是
  `status-unavailable`，不是 `no-turn-observed`：后者会被读成“任务没送到”，而这里的事实是
  “这个 agent 没有状态面”。
- `working`/`permission` 只证明“一个 turn 开始了”，不证明 turn 的内容就是这份 brief。
  内容级别的证明属于会话本身（agent 的日志/回执），不在本断言的证据范围内。
- 观察窗口是有界的：窗口外才开始的 turn 会被记成 `launch_unconfirmed`，这属于“未知”，
  不是“未送达”，也不构成自动恢复或重试的授权。
- 断言只覆盖由本入口发起的 `worktree.create`（带 `startupPrompt`）。桌面 UI、CLI、其他 RPC
  调用方不因此获得送达证明；它们各自的入口需要自己的断言。
- 本文与 fixture 均为公共仓库内容：不得写入私有主机名、私有路径、真实终端/会话 ID。
