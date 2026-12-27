# AE-16 Agent Trace 效率分析（实现契约）

**状态：离线实现已交付，未启用任何真实发布。** 目标与分工见
[开发计划](development-plan.md) M4 与 issue #335；本文定义模块边界与不变量。
与 #277（AE-13）共用 Trace 契约、检测器骨架、独立审核、根因注册表与发布
机制；本实现只覆盖效率侧，故障侧模块不在本次范围。

## 模块

| 模块 | 职责 |
| --- | --- |
| `auto_evolve_efficiency.py` | §1 开销还原：单任务六维报告（time / tokens_cost / tools / decisions / collaboration / human），观测与推断分字段，缺证据记 named gap。时间维度拆分四种口径互不合并：`sessionSpanMs`（首末事件）、`turnUnionMs`（回合区间并集）、`toolCallUnionMs`/`toolCallCumulativeMs`（调用发出→返回的并集/合计，外层回合不再并入）、`toolExecutionCumulativeMs`/`toolExecutionUnionEstimateMs`（工具自身墙钟，如 rollout `wall_time_seconds` 的**外层**报告值；union 由调用结束时刻向前锚定、只是放置估算，故字段名带 `Estimate`，合计为精确值）、`toolExecutionInnerCumulativeMs`（更深层信封自报的耗时合计——嵌套信封可能重复报告同一区间，只计合计不做并集，也不并入外层）、`nonToolSpanMs`（回合覆盖减去调用覆盖，**不是**"模型推理时间"，跨时钟键标 unknown）；`detail.exec` 可选 `clockId`，同 `clockSource` 不同 `clockId` 不合并。tools 维度汇总 `failedCalls`/`unknownOutcomeCalls`/`consecutiveFailures`/`failedCallCumulativeMs`/`failedCallOutputBytes`（只计数求和，不做重试归因）。报告顶层 `observation.fieldCoverage`/`scopeCoverage`/`byAgent` 给出各观测字段（outputBytes/duration/exitCode/readScope 等）的覆盖数——`outcome='unknown'` 不计为已知，`scopeCoverage` 把外层可测调用（call/script）与共享输出内部动作（inner）分开统计，即跨 Agent 观测能力摘要，分析层不写品牌分支 |
| `auto_evolve_efficiency_detect.py` | §2 检测器 `duplicate_read.v1`、`no_progress_poll.v1`（K 为版本化策略参数，未设只报计数）；可比基线 `build_baseline`（五个可比键缺一即 incomparable，不足样本只作观察）。另有三个**纯观察器** `large_output.v1`（输出字节总量/覆盖/最大单次/Top-K 占比/超阈值与截断计数，字节不换算 token 或时间）、`long_wait_or_sleep.v1`（按任务聚合、允许穿插的等待/休眠证据分级：显式 sleep/wait、权限请求参数（≠人工审批）、长耗时低输出、未解释耗时；默认 `observed`，不把低输出工作判为浪费）与 `long_session_span.v1`（按 attempt 输出 top-K 最大时间段并按证据分级归因：长工具调用复用 long_wait 四级标签、连续 sleep/check 序列记 `poll_series`、回合覆盖减调用覆盖的剩余段先由带明确 429/retry/backoff 时间戳证据的 `provider_retry_wait` 事件区间划出该类别（区间与工具调用重叠部分不重复计），其余剩余段在 `parentThreadId` 确定性链接且子代理 exec 区间重叠时记 `delegated_agent_wait`、否则 `model_or_unattributed`——时间重叠本身不构成父子关系，缺链接字段一律不误链；无显式重试事件时绝不按时长阈值猜测限流）。观察器结构上不返回 `hit`。`long_session_span.v1` 另按会话入口确定性标记输出 `phase`（`delivery` / `development` / `unknown`：交付指令契约或 `worktree-delivery` 标记 vs 冻结简报/任务提示等开发入口标记，缺失或冲突一律 `unknown`）与已记录的会话级 `tokens`（`inputTokens` / `outputTokens` / `totalTokens`，未记录保持 `null` 绝不填 0）；`auto_evolve_live` 的 `longSessions` 携带这两字段，并新增 `longSessionPhaseSummary` 按 phase 汇总耗时、token 合计与 `tokenCoverage`（`knownSessions` / `eligibleSessions`），仍为纯观察、不进入候选与建单链路 |
| `auto_evolve_efficiency_collect.py` | 只读采集：`session_adapters`/`session_retrospective` 解析记录 → 逐调用 trace；`build_facts` JSON → 粗粒度 trace（只有回合区间与会话用量，逐调用证据按构造缺失）；字段源不记录即 `None` 进 `missing`，绝不填值。适配层对原生格式（pi / codex / codex-ark / trae / agy / Devin / CodeBuddy）只做调用-结果配对与字段提取：`custom_tool_call` 脚本按裸键 `cmd:` 静态字面量（双引号/单引号/无插值反引号）取命令，动态包装（`load`/`eval`/插值）不执行不猜；一条脚本多调用共享一个结果记录时归属外层脚本调用、内层动作不重复计；CodeBuddy 以 `callId` 精确配对 `function_call` 与 `function_call_result`，结果 `durationMs` 映射为 `toolWallMs`，输出事实复用共享 `_output_facts`，`turn-metrics.tokenDelta` 语义未验证时保持 unknown；配对成功的调用记录 `output_digest`（失败、截断、空输出、共享输出均不给），rollout 侧递归剥离 `Script <state>`/`Wall time`/JSON chunk 信封，pi 正文逐字哈希不裁剪；`wait` 类调用与 `write_stdin` 的 `cell_id`/`session_id` 等参数记为 `poll_object` 供轮询对象键控，轮询判定要求状态查询语义（orchestration 或 check/status/wait 命令），普通 exec_other/搜索不算；配对结果已明确记录为空输出（running/ok）时仍给出进度摘要，未配对/共享/失败/截断保持 unknown。写覆盖只看可能隐藏工具调用的 transcript gap（malformed_line/malformed_record/empty_transcript/unsupported_version/broken_parent_link/truncated_without_full_file），元数据、回合或 unknown_record_type 等 gap 不把已观测的读写序列判为未覆盖。所有适配器统一记录通用观测事实：`recordedOutputBytes`（解包后实存输出文本 UTF-8 字节数，不计 JSON 包装）、`outputTruncated`、`outcome`（ok/failed/running/unknown）、`callId`/`parentCallId`、`measurementScope`（call/script/inner）、`toolWallMs`/`innerToolWallMs`、`requiresEscalation`；一条脚本多调用共享一个结果时，外层脚本调用持有 `call_id` 计一次输出，内层动作 `measurementScope=inner` 各自 unknown——总量不重复也不丢弃。墙钟口径：多 part 结果按记录序取**首个**信封耗时为外层报告（如 Script 头），其后所有 part/更深层的 chunk 耗时一律归内层，互不重复累加；`sandbox_permissions: "require_escalated"` 从普通参数与静态脚本内工具参数按调用边界映射（字符串字面量内部与动态变量不算），仅记为权限*请求*参数；`session_open` detail 透传 `parentThreadId`/`threadSource`（源未记录即 `None`），供长 session 父子链接；原生 transcript 中带明确 429/retry/backoff 标记与结构化时间戳（`started_at`+`ended_at`，或 `timestamp`+正的 `retry_after_ms`/`retry_after` 秒）的事件提取为 `provider_retry_waits`，collector 转为 `phase=provider_retry_wait`、`evidence=explicit_retry_event` 的 note step（带 `exec` 区间与 `statusCode`/`reason`/`retryAfterMs`/`sourceLine`）；只有错误时间戳没有区间端点或延迟时跳过，不解析消息文本、不按上下文猜测；`session_retrospective` 的公开 session 记录透传 `provider_retry_waits`，使 `build_facts` → `collect_facts` 链路保留这些事件 |
| `auto_evolve_efficiency_review.py` | §3 两轮独立审核 bundle（round1 无草稿字段，沿用 `ReviewSession` 隔离）、版本化效率策略（周期/主指标/单位/下限）、保守净收益核算、发布前程序化门禁 `publish_gate`/`evaluate_gates`/`gate_and_publish`、`EfficiencyPublisher` 在真实入口重算 admission 并注入共享 `Publisher` 的 `efficiency_gate` |
| `auto_evolve_efficiency_verify.py` | §4 改动前后验证：同任务集或声明可比组、绝对/相对变化、质量门（验收/固定测试/一次通过率/返工/回归）、新成本计入；质量回归判 `quality_failed`，证据不足判 `unverified`，绝不宣称净收益 |
| `auto_evolve_efficiency_replay.py` | 可回放离线报告与合成夹具数据集：逐案分析 + 检测器 + 反例核对 + draftWorthy 汇总，确定性输出；`_candidate_rows` 只把 `status='hit'` 转候选，且显式跳过 `OBSERVER_DETECTORS`——纯观察项永不进入建单、净收益或审核链路（P1-3 硬边界） |
| `auto_evolve_issue_draft.py` | `build_draft(..., kind='efficiency')` 措辞分支（可避免开销口径）；白名单、敏感扫描、摘要不变 |
| `auto_evolve_issue_publish.py` | `Publisher.publish` 对 `kind='efficiency'` 强制调用注入的 `efficiency_gate`，无校验器或门禁不通过即拒绝——`admission.admitted=True` 不再是充分条件 |
| `auto_evolve_incremental.py` | #583 M2 增量索引（与故障侧共用）：效率检测工件键含检测器版本与 `detectorPolicy`/效率策略摘要，`efficiency.analyze` 结果按 schema+代码指纹缓存；策略或算法升级只重算受影响记录，回填未完成时新发布延后但回执对账照常 |
| `auto_evolve_problem_pool.py` | #584 M3 问题池（与故障侧共用）：效率候选按读组事件落 occurrence，准入需窗口内复现基线加收益/质量门槛，缺时间证据只计 `timingUnknown`；池只做只读对照，不进入发布路径 |

Devin 的 `ATIF-v1.*` JSON 也通过 `session_adapters` 进入逐调用 Trace。适配器用
`tool_call_id` 与 `observation.results[].source_call_id` 做一对一配对，并用共享工具分类
提取读取区间、轮询对象和写入。缺失或歧义配对记为 `tool_results_unverified`，写入覆盖随之标为
不完整。配对结果沿用失败、截断、空输出和共享输出的摘要限制。步骤时间用于会话首末时间和调用
观测点，工具完成时间与墙钟时长保持未知。用量继续取 `final_metrics` 的会话总计。

## 不变量

- **未知不为零**：token 缺失保持 `unknown`/`unrecorded`，不进合计；时间只有
  同一 `clockSource`（及可选 `clockId`）的区间才求并集，跨钟只给逐源数字并标
  `incomparableClocks`；会话记录没有的 contentDigest/progressDigest 进
  `missing`，对应检测结论落在 `pending_verification`/`insufficient_evidence`。
  观测字段（outputBytes/outcome/toolWallMs 等）缺失保持 `None`/unknown，不填 0。
- **时间口径**：回合区间、调用区间、工具自身墙钟是三种不同测量，分别报告；
  `nonToolSpanMs` 只是"回合覆盖减去调用覆盖"的剩余，不得命名为模型推理时间；
  `toolExecutionUnionEstimateMs` 由调用结束时刻向前锚定墙钟得出，只是放置
  估算而非实测区间（旧报告字段 `toolExecutionUnionMs` 已更名迁移）；
  `toolExecutionInnerCumulativeMs` 是更深层信封自报耗时的合计——嵌套信封
  可能重复报告同一区间，因此只出合计、不做并集，也绝不并入外层墙钟。
- **建单隔离**：`large_output`/`long_wait_or_sleep`/`long_session_span` 是纯观察器，只产出
  `observed`/`insufficient_evidence`；`_candidate_rows` 对观察器 id 无条件跳过，
  伪造 `hit` 也进不了候选、净收益或审核。`session_open` detail 透传
  `parentThreadId`/`threadSource`（源未记录即 `None`），`long_session_span`
  只用该确定性链接做父子归因，缺失或不匹配时剩余时段保持
  `model_or_unattributed` 并把未证实的重叠计数记为 `unprovenChildOverlaps`。
  `provider_retry_wait` 仅在存在 `evidence=explicit_retry_event` 且带明确
  429/重试/backoff 信号与实测区间的 note step 时成立，区间从剩余段划出且
  不与工具调用重复；没有显式证据（包括只有很长空白）时严格保持
  `model_or_unattributed`（fail-closed），观察器仍永不返回 `hit`。
- **重试归原任务**：同一 taskKey 的全部 attempt 计入任务总开销；内容签名
  完全相同的重复上报只计一次并记 `duplicateReports`。
- **检测边界**：`duplicate_read` 要求同一路径同一区间同一内容摘要且两次读
  之间无写、无声明的强制复核；写后重读不与写前读配对；摘要或写覆盖不全 →
  `pending_verification`。
  `no_progress_poll` 要求同对象同工具连续 K 次查询且状态/进度摘要不变；
  非查询步骤（turn、read 等）不打断查询序列；K−1 不命中、K 命中；首次变化
  即 flush 并以当前项起新段（A,A,A,B 在 K=3 下前三次仍计）；必需节奏、
  正常等待、心跳经 `detail.polling` 排除；计为可避免
  开销还需响应截止证明（`detail.deadlineProof` 或策略 `proof`），否则
  `pending_verification`。
- **Antigravity 配对**：`agy` 缺少调用 ID。只有一条 `PLANNER_RESPONSE`
  含一个工具调用且紧随恰好一条 `GENERIC` 时才配对，记录结果时间、状态与已有退出码。
  内容摘要取自与 compact 同行对齐的 `transcript_full.jsonl` 正文。仅有 compact、
  全文行缺失或截断、输出为空、调用失败或仍在执行时，摘要留空。并行调用和结果数量
  不匹配的批次保留未配对状态。读取摘要可用于上述 `duplicate_read` 判定。
- **准入独立**：效率准入要求 ≥2 个不同 taskKey、`kind='efficiency'`、
  非 observationGap 且 `reproducibleOnBaseline is True`；重试与重复上报
  只算一次；`None`（未核实）不通过；failure 证据与效率证据的独立任务数
  永不合并，但同一根因指纹（mechanism+location+signature）两类分析器命中
  时落在同一注册表行、同一额度。
- **净收益下限**：保守估计 = 单次可避免成本（低估口径）× 预期发生次数 −
  开发/分析/审核/维护新成本，单一单位内计算；任一关键成本未知、单位不
  一致、低于策略下限或策略缺失/非法 → 不可发布，只留离线报告。时间、
  token、金额分列，不可验证的换算不合并。
- **审核隔离**：round1 只见任务要求与可核验证据；round2 绑定
  draftDigest + evidenceVersion + baselineSha；PASS 永远不是充分条件——
  `EfficiencyPublisher` 在 `Publisher.publish` 实际入口重算 admission、
  净收益与质量验证方案，直调或伪造 `admission.admitted` 均被拒绝。
- **发布**：沿用 AE-13 共享管线——注册表排他认领、跨类型共享每日额度、
  failure 优先 supersede 待决 efficiency 意图、回执对账、`needs-triage`
  未分诊拦截。效率策略版本、净收益与质量方案在每次 `kind='efficiency'`
  发布时重算，缺输入拒绝。
- **验证**：`verified` 要求可比集、质量门通过、主指标改善且全部必需成本
  已知；质量回归一票否决；零分母、缺维护成本、样本不足 → `unverified`。

## 明确不做

不启用真实发布权限、不实际创建/评论/重开/关闭 GitHub 议题、不授权开发/
合并/部署、不接触真实私有会话（采集只消费已脱敏的解析记录与 facts JSON）、
不引入 AutoFA 运行时。所有 analyzer/reviewer/github adapter 均为注入接口；
`auto_evolve_efficiency_replay.py` 是当前唯一可运行的端到端离线路径。
