# 监督等待事件化：能力核对、等待引擎与离线回放（issue #338）

状态：**离线实现与回放，无线上部署、无真实 Agent 验证**。本文是 #338「监督等待事件化、
增量状态反馈与轮询开销治理」的人工分诊材料：先回答"已有能力是什么、缺口是什么"，
再给出可离线验证的等待引擎与对照回放。#335 会话的实测对比（验收第 2 条）需要真实
trace 数据与运行侧 hook，**本次未执行，结论保持 unknown**。

## 1. 已有能力核对（实现范围第 1 条）

| 等待对象 | 已有入口 | 证据 | 缺口 |
| --- | --- | --- | --- |
| 普通终端 / pane 回合边界 | `terminal wait --for tui-idle --timeout-ms ≤300000` | `terminal_idle_wait.py`、`wait_pane.py`（须绑定同一次 `turn_started`，否则 `unverifiable`） | 无：单次 ≤300 s、超时重进片、blockedReason 分类已存在 |
| 受监督 Dispatch 的 mailbox 事件 | `orchestration check --wait --types … --timeout-ms ≤300000` | `wait_for_events.py`（keepalive 过滤、超时/空批/传输失败分类、elapsed 兜底判定） | 无：FIFO Delivery、`--types` 只决定唤醒；注意 §3.5 的 mutation 形状待确认前只当"枚举+阻塞" |
| 消息回执 / 增量读 | `orchestration check`（peek/消费）、`worker-list --cursor` 分页、`terminal read --cursor` | `progress_watch.collect` 的 worker 分页；orca `src/cli/handlers/terminal.ts` 的 `--cursor` 非负整数滚动 | 无专用"监督增量流"：现有游标各自分页，不是统一事件流 |
| 文件发布 | `publication_wait` / `wait_for_file.py`（inotify 提前唤醒 + deadline 兜底） | `docs/design/publication-wait.md` | 无 |
| 监督者定时轮询 | `operator_monitor.py` `poll_seconds`（1–60 s）每轮全量 `watch.collect` | `operator-monitor.md` | **缺口**：固定间隔全量采集，无事件唤醒、无"距上次观察的最大间隔"上限语义 |

结论：阻塞原语三层都已存在（mailbox / 文件 / pane 回合边界），缺的是**把它们按等待对象
选择、并在能力不足时降级为有界查询的统一循环**，以及把监督者成本与被监督任务时间
分列的记账。这正是 `supervised_wait.py` 补的部分；`operator_monitor` 的接入是另一层
变更（需部署授权），本议题不做。

### 1.1 入口适配（`supervised_wait_native.py`，离线可注入）

`supervised_wait_native.py` 把引擎接到上面两类目标的既有原语上；`call(argv,
timeout)` 是注入的传输（测试中为脚本化 `(rc, stdout)`），**不跑真实 CLI**：

- **受监督 Dispatch**（`build_dispatch_waiter`）：wait = `orchestration check
  --wait --types …`，由 `wait_for_events.classify` 分类（keepalive 过滤、超时/
  空批/传输失败、elapsed 兜底判定原样复用）；observe = 有界 `orchestration
  inbox` 读，游标是"已投递消息 id 集合"的不透明记号——运行时没有原生 inbox
  游标时由引擎去重保证累计语义；`dispatch_receipt` 复用
  `orchestration request-show` 做发送回执核对（`state=completed` +
  `method=orchestration.send`），与 `operator_monitor.deliver` 同一形状。
- **普通终端**（`build_terminal_waiter`）：wait = `terminal wait --for
  tui-idle`（`terminal_idle_wait.decode_idle_wait`），且**只在** `wait_pane`
  相位 A 通过后启用——turn 证据文件 → `prompt_receipt`（`turn_started` +
  requestId + incarnation）→ `terminal show` → `incarnation_matches`
  （ptyId/incarnationId 绑定）。证据不可核验 → wait 返回 `unsupported`，
  引擎记 `event_entry_declined` 降级；**tui-idle 永远不等于完成**（I1/I2）。
  observe = `terminal show`（身份：handle/incarnationId/worktreeId/connected/
  orphaned，缺 handle/incarnationId/worktreeId 任一 → identity=None →
  `unverifiable`）+ `terminal read --cursor` 增量读；`invalid_argument`
  游标错误 → `CursorInvalid` → 引擎全量重定基一次。
- **身份基线**：终端身份是发现值而非配置值，引擎新增
  `expected_identity='first_observation'` 哨兵——首次给出 identity 映射的
  观察成为基线，之后任何差异 → `identity_changed`，缺映射 → `unverifiable`。

## 2. `supervised_wait.py`：等待引擎

一个同步循环，`observe`/`wait`/`decide`/`handle`/`clock`/`sleep` 全部注入，纯标准库、
完全离线。两种策略共用同一观察与结算路径，正确性与策略无关：

- `poll`：每 `poll_interval_s` 观察一次（现状基线）。
- `event`：每次阻塞 ≤ `wait_slice_s`（仓库 300 s 单次上限），被唤醒或超时后立即
  增量观察；`max_observe_gap_s`（默认 = `wait_slice_s`）保证**相邻两次观察的最大
  间隔有界**——丢失通知时检测延迟 ≤ 该值，而不是无限等待。

不变量（对齐 pane-handoff-wait I1–I7）：

- **唤醒不是回执**：`decide(observation)` 是唯一结算路径；idle、timeout、lost、
  断线都不构成完成/死亡/可重派的证据。
- **事件只能缩短等待**：deadline 由调用方给出；每次阻塞调用都被
  `min(wait_slice_s, remaining, observe_gap)` 截断。
- **能力缺失 fail closed**：`strategy='event'` 但无 `wait` 可调用，或唤醒返回
  `kind='unsupported'`，降级为有界 poll 并记录 `degraded_reason`
  （`no_event_entry` / `event_entry_declined`），绝不静默 sleep。
- **wait 入口持续失败同样降级**：`wait()` 的 `TransportError` 与 `observe()`
  分开计 streak（健康的 observe 不会重置 wait 的失败计数，否则永不降级）；
  连续失败 ≥ `max_transport_errors` → `effective='poll'` +
  `degraded_reason='transport_unstable'`，且每次失败先 sleep 轮询间隔，
  **绝不零间隔忙等**。
- **无进展唤醒退避**：一次唤醒后的观察既没有新处理事件也没有结算时，视为无进展，
  先按 `min(poll_interval_s, max_observe_gap_s, remaining)` 退避再进入下一次阻塞
  等待——已 idle 的 pane 或重复回放的 mailbox delivery 会让 `wait()` 立即返回，
  没有这一步就会零间隔自旋并无限累加 `wakeups`。
- **游标失效**：`CursorInvalid` → 一次全量重定基（`cursor=None`）；连续失效超
  `max_cursor_resets` 转 TransportError 路径。
- **断线重连**：连续 `TransportError` ≥ `max_transport_errors` 进入降级窗口，
  恢复后计 `reconnects`；永不把传输失败当结算。
- **重复投递**：按 `id`/`message_id`/`request_id`/`event_id` 或规范化摘要去重，
  `handle` 每个逻辑事件至多一次，顺序保持投递序。
- **终端身份变化**：`observation.identity != expected_identity` →
  `outcome='identity_changed'`，该次观察的事件**不**进入 handle，也不参与结算；
  这是重新核验（re-fence）的证据，不是完成也不是死亡。`expected_identity` 缺失
  配置时不做检查；配置后观察给不出 identity 映射 → `unverifiable`（fail
  closed）。wake 载荷里的事件先缓冲，**只有下一次观察通过身份核验后才投递**——
  被替换的终端无法注入已处理事件。`'first_observation'` 哨兵见 §1.1。
- **观察间隔上界受期限约束**：`max_observe_gap_s` 必须 ≤ `deadline_s`，
  显式超限直接 `ValueError`——比响应期限更宽的"上界"不构成上界。

## 3. 成本分列（实现范围第 4 条）

`report.ledger` 字段：

| 字段 | 含义 |
| --- | --- |
| `waits` / `wakeups` / `wait_timeouts` / `wait_blocked_ms` | 阻塞调用次数、唤醒（每次阻塞返回 = 一次监督者唤醒/潜在模型回合）、其中超时次数、阻塞总时长（**与被监督任务执行时间重叠**，单列） |
| `wait_queries` / `wait_bytes` | wait 自身上报的查询数/字节；任一缺失 → `null` + `*_unknown` |
| `observes` / `observe_queries` / `observe_bytes` / `observe_active_ms` | 观察次数与调用方上报的查询数、字节、活跃耗时（**监督者自身成本**） |
| `interactions` / `lost_wakes` | blockedReason 类唤醒、失联类唤醒计数 |
| `duplicates_suppressed` / `cursor_resets` / `reconnects` / `degraded_windows` / `transport_errors` | 去重、游标重定基、重连、降级窗口、传输错误 |
| `tokens` / `tokens_unknown` | 仅当每次调用都给出可核实 token 才求和；`tokens` 键缺失视为"该调用不耗 token"（如阻塞等待），显式非数值才置 unknown——**绝不补零** |
| `event_to_handled` | 事件 `at`/`clockSource` 与注入时钟可比时记 `known` 延迟，否则计 `unknown_count`；时钟不可比保留 unknown |

## 4. 离线回放（`supervised_wait_replay.py`）

`ScriptedRuntime` 在虚拟时钟上回放定时事件脚本：`observe(cursor)` 是累计游标读
（丢失的唤醒由下一次观察补回——这正是被测性质），`wait(budget)` 推进虚拟时钟到
下一条通知或预算耗尽。`compare()` 对同一脚本跑 poll 与 event 两种策略，断言：

`same_outcome`、`same_settlement`、`same_handled_set`、`no_missed_*`（真值流中
已发生事件全部被处理）、`event_not_pricier`（事件策略观察数 ≤ 轮询）。

验收场景 → 脚本映射与结果（`python3 -B supervised_wait_replay.py`，poll=5 s 间隔，
event 切片 60 s，deadline 600 s）：

| 场景 | 结算 | 观察数 event/poll | 说明 |
| --- | --- | --- | --- |
| fast_task | complete | 3 / 5 | 快任务同样正确，等待更少 |
| slow_task | complete | 12 / 65 | 长任务收益最大 |
| settled_before_wait | complete | 1 / 1，waits=0 | 等待前已完成：首次观察即结算 |
| question_during_execution | question | 3 / 7 | 执行中提问按 question 结算，不误判 complete |
| necessary_heartbeats | complete | 9 / 31 | 心跳全部送达且不结算 |
| deadline_timeout | deadline | 4 / 17 | 超时是 deadline，绝不 complete |
| lost_notification | complete | 3 / 9 | notify=False 的事件由有界观察补回；event 延迟 61 s > poll 40 s——**这就是 `max_observe_gap_s` 的取值依据**：要守住响应期限就把它压到期限内 |
| duplicate_delivery | complete | 5 / 8 | 同 id 重复投递只处理一次，`duplicates_suppressed≥1` |
| reconnect_recovery | complete | 4 / 23 | 连续传输失败后恢复并结算，`reconnects≥1` |
| cursor_invalidation | complete | 4 / 19 | 游标失效一次全量重定基后继续 |
| unsupported_notifications | complete | 10 / 10 | 无事件入口 → `degraded_reason=no_event_entry`，退化为有界 poll |

11/11 场景 `invariants_hold=true`。注意 lost_notification 一行：事件策略在通知丢失时
的检测延迟上界是 `wait_slice_s`/`max_observe_gap_s`，**差于** 5 s 轮询——这不是缺陷而是
该旋钮的语义；接入方必须按原响应期限设定它，不能为了省观察而放大。

### 4.1 `verify_impact` 前后对比（验收第 2–3 条，离线部分）

`run_all()` 在全部场景跑完后调用
`auto_evolve_efficiency_verify.verify_impact`（#335 契约原样复用，未放宽
`auto_evolve_efficiency_detect` 的严格轮询规则）：before=scheduled poll，
after=event-first，任务集相同（11 个 scenario taskKey），`basis='estimated'`。

- **预注册**：`PRIMARY_POLICY={'primaryMetric':'time'}`（endToEndMs，虚拟时钟
  到结局的时长；`wait_blocked_ms` 与任务执行重叠，**不计为节省**），
  `BENEFIT_FLOOR_MS=1000` 收益下限；结果附 `preregistered.floorAssessment`。
- **指标映射**：`toolCalls`=observes+waits，`tokens`=ledger 可证值（缺失保
  `unknown`），`humanSeconds`=离线不可测 → `unknown`。
- **诚实结论**：`new_costs` 的 analysis/review/maintenance 全部 `unknown` →
  verdict=`unverified`、claim=`not_verified`。实测 delta：toolCalls −99
  （−51%）、tokens −284（−36%），而 **endToEndMs +21 s（+2.3%）**——全部来自
  lost_notification：通知丢失时事件等待的检测延迟上界是 observe gap，差于
  5 s 轮询。`floorAssessment='not_met'`。这不是回放缺陷而是该权衡的真实形状：
  事件等待省监督者查询/唤醒/token，代价是通知缺失场景的响应延迟；是否划算取决于
  真实负载中丢通知的频率，离线无法回答。

## 5. 明确未做（诚实边界）

- **未接入 `operator_monitor` / coordinator 任何运行路径**：引擎与入口适配都是
  注入式核心，接入意味着给 monitor 增加事件源与游标观察适配，需要部署授权与
  live 验证。
- **#335 真实会话对比未执行**：`verify_impact` 已在离线回放上跑通并按契约返回
  `unverified`；验收第 2 条要求的**同任务集、同响应期限、真实 trace** 下的工具
  调用/读回字节/模型唤醒/响应延迟/端到端对比仍需运行侧数据，离线结论不外推。
- **真实 CLI 语义未验证**：`check --wait` 的 mutation 形状（pane-handoff-wait
  §3.5）、`terminal read --cursor` 的失效行为、inbox 的 run/to_handle 过滤
  字段、跨客户端 inotify 送达，在适配层都由注入的 `call` 抽象掉；接入时必须
  按各自契约再核验（尤其 inbox 无原生游标时依赖去重累计语义）。
- **收益下限已预注册但离线未达成**：主指标（endToEndMs）与 1000 ms 下限已在
  `supervised_wait_replay` 冻结；离线结果 `not_met`，线上净收益结论保持
  unknown，待真实会话数据。
