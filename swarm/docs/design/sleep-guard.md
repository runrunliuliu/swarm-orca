# sleep 护栏：把「sleep 当等待」变成确定性拒绝

状态：**仓库侧已实现（判定表 + 离线测试 + 文档），运行侧 hook 未做、未做 live 验收**。本文是
[pane-handoff-wait.md](pane-handoff-wait.md) §5 P6 的仓库侧落点：P6 的 hook 本体属 agent 运行侧
（不进本仓），本仓交付与 `search_guard.py` 同构的「决策表 + 测试 + 文档」，供 hook 调用。
本文不授权部署、不授权启动 Agent，也不改变任何 gate、协议或证据要求；它只约束「用 `sleep`
等待」这一种写法。

## 1. 问题

[pane-handoff-wait.md](pane-handoff-wait.md) §1 的现场证据：一个 live session 19 次 `sleep`
调用累计 1554 s 盲等，12 次 `N>=60` 合计 1445 s，直接违反仓内三处文档的既有禁令。规则没有拦住，
因为它只是文档约束——运行时没有任何门禁。压缩优先于扩张、硬护栏优先于口头约束：判定必须是
命令文本的函数，与 `search_guard.py` 对递归搜索越界的处理同一范式。

## 2. 规则（只有一条，两种形状）

> **`sleep` 不是等待原语。** 等待走三层阻塞通道（mailbox `check --wait` / 文件 `wait_for_file.py`
> / pane 回合边界 `wait_pane.py` + `terminal wait`），不走时长。

| 形状 | 判定 | 阈值依据 |
| --- | --- | --- |
| 单次 `sleep` 总时长 ≥ 30 s | **deny** | 仓内文档禁用线是 `N>=60`；P6 刻意取更严的 30 s，把「快但没用的唤醒」也算进去（pane-handoff-wait.md §5 P6） |
| `sleep` 位于 `while`/`until`/`for`/`select` 循环体内（含条件位） | **deny**，与单次时长无关 | 逐次 8 s 的微循环同样把「慢」读成「死」（swarm-orchestration SKILL「Waiting」节、operator-startup.md 同一条款） |

其余一律 **allow**：循环外 <30 s 的 sleep（限流、有限退避）、`sleep` 只出现在文件名/参数/字符串/
注释里、无法解析的调用——判定失败一律放行（fail-open），与 `search_guard` 同一立场：这是效率
约定，不是权限边界。

时长解析：GNU sleep 语义——多个操作数求和（`sleep 1m 30s` = 90 s）、`s/m/h/d` 后缀、浮点、
`1m30s` 连写、`sleep -- 60`、`/bin/sleep`、`VAR=x`/`sudo`/`env`/`time`/`nohup`/`command` 包装。
任何一个操作数解析不了 → 时长未知 → allow。

## 3. 判定表（与 `tests/core/test_sleep_guard.py` 一一对应）

| 命令 | 判定 |
| --- | --- |
| `sleep 30` / `60` / `120` / `2m` / `1m30s` / `1h` / `1m 30s` / `20 10` | deny |
| `sleep 29` / `29.9` / `0.5` / `1 20`（=21 s）/ `20 9`（=29 s） | allow |
| `while/until/for/select …; do … sleep N; done`（N 任意，含 `while sleep 5` 条件位） | deny |
| `if x; then sleep 60; fi`、`{ sleep 60; }`、`( sleep 60 )`、`! sleep 5`、`coproc sleep 60` | deny（前缀透明，继续判命令位） |
| `bash -c 'sleep 45'`、`sh -lc 'while … sleep 1 …'`、`echo $(sleep 90)`、`` echo `sleep 2m` `` | deny（`-c` 与 `$(…)`/反引号递归判定） |
| `cat sleep.log`、`echo "sleep 60"`、`grep sleep f`、`sleepwell 600`、`# sleep 60`、`ls # sleep 60` | allow（`sleep` 不在命令位） |
| `git grep while && sleep 1`、`for sleep in 1 2; do …`、`echo 'while … sleep 1 …'` | allow（循环关键字不在命令位） |
| `sleep abc` / `sleep` / `sleep --help` / `sleep 1x` | allow（fail-open） |
| `sleep 60 >/dev/null 2>&1`、`sleep 60 > /dev/null`、`sleep 60s>log` | deny（重定向不是操作数） |
| `sleep 1 2>err`、`sleep 29 >/dev/null` | allow |
| 多行命令：`echo hi\nsleep 60`、`while true\ndo\n sleep 5\ndone` | deny（换行是分段符） |
| heredoc 正文里的 `sleep 60` / `while … sleep …` | allow（正文是数据不是命令） |

预处理顺序（`_prepare`）：先剥注释（引号/转义感知的 `#` 到行尾），再剥 heredoc 正文
（`<<`/`<<-` 引号感知定界符；`<<<`、`<<&`、算术 `$((a << 2))`、引号内 `<<` 不误判），
最后把续行 `\\\n` 消掉、其余换行折成 `; `。重定向在 sleep 参数解析前剥离（`_split_redir`）。

## 4. 运行侧 hook 的对应关系

与 [搜索纪律](search-discipline.md) §5 同一先例：拦截实现属 agent 运行侧
（`~/.pi/agent/extensions/`），**不进本仓**；本仓只保证「决策表 + 测试 + 文档」一致。

- hook 只做三件事：过滤 `bash` 调用里含 `sleep` 命令词的命令、把命令文本交给
  `sleep_guard.py --command <cmd>`、把 `deny` 转成 `{block: true, reason}`。判定逻辑不在 hook 里。
- 模块解析顺序（建议，与 search_guard 对齐）：`$SWARM_SLEEP_GUARD_MODULE` →
  `$SWARM_CONTROL_PLANE/code/sleep_guard.py` → `/opt/swarm/current/code/sleep_guard.py` →
  从 `cwd` 向上 5 层找 `swarm/sleep_guard.py` 或 `code/sleep_guard.py`。都没有就放行。
- 关闭开关：`SWARM_SLEEP_GUARD=0`（人用；不写进拒绝文本，避免模型自己关掉）。脚本内 backoff、
  进程内轮询（`coordinator_driver.py` 的 `wait_poll_seconds` 一类）不经 agent `bash` 工具，
  不受影响；确需豁免的交互式调用由 hook 侧 env 控制。
- 成本：只有命令文本出现 `sleep` 词才起进程；判定是纯文本处理，无子进程、无文件读取。

## 5. 不做 / 已知边界

- 不判 `python3 -c 'time.sleep(60)'` 一类非 shell `sleep`（命令词不是 `sleep`）。
- `case x in a) sleep 60;; esac` 分支体内的 `sleep` 不判（fail-open）；
- 循环体内经 `$(sleep 5)` 形式出现的短 sleep 不携带循环上下文（<30 s 漏判，≥30 s 仍 deny）；
- `coproc NAME { sleep 60; }` 命名 coproc 漏判；
- 不删除任何既有 helper 里的进程内 `time.sleep`/`wait_poll_seconds`——那是进程内轮询，不是
  agent 回合等待（pane-handoff-wait.md §9 同一边界）；
- 不把 `sleep` 从文档禁令里删掉：护栏是兜底，三层等待形态的正面规则仍在
  swarm-orchestration SKILL「Waiting」节与 operator-startup.md。

## 6. 验收状态

| issue #485 验收项 | 状态 |
| --- | --- |
| 确定性识别 `sleep 30/60/120`、`sleep 2m`、`while … sleep …` 并返回结构化改写提示 | **离线已覆盖**：`tests/core/test_sleep_guard.py`（19 个用例：命中、放行、引号/管道/多行/heredoc/重定向边界、改写文案结构、fail-open） |
| 不误拦无关命令（文件名/注释/参数文本含 `sleep`、短延时合法场景） | **离线已覆盖**：同上；已知边界见 §5 |
| 同步 `ORIENTATION.md` 并收薄重复文档说明 | 见本次 diff（`generate_orientation.py --write` + 各入口文档单行指针） |
| `tests/run_blast.sh` 相关模块通过 | 见交付报告 |
| 运行侧 hook 实际拦截 | **未做**：hook 属 agent 运行侧，不进本仓；live 验收另获授权 |
