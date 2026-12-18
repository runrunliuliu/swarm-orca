# AE-16 Agent Trace 效率分析（实现契约）

**状态：离线实现已交付，未启用任何真实发布。** 目标与分工见
[开发计划](development-plan.md) M4 与 issue #335；本文定义模块边界与不变量。
与 #277（AE-13）共用 Trace 契约、检测器骨架、独立审核、根因注册表与发布
机制；本实现只覆盖效率侧，故障侧模块不在本次范围。

## 模块

| 模块 | 职责 |
| --- | --- |
| `auto_evolve_efficiency.py` | §1 开销还原：单任务六维报告（time / tokens_cost / tools / decisions / collaboration / human），同单调钟区间并集、跨钟不可比、按归属分桶的 token、重试计入原任务、重复上报只计一次；观测与推断分字段，缺证据记 named gap |
| `auto_evolve_efficiency_detect.py` | §2 检测器 `duplicate_read.v1`、`no_progress_poll.v1`（K 为版本化策略参数，未设只报计数）；可比基线 `build_baseline`（五个可比键缺一即 incomparable，不足样本只作观察） |
| `auto_evolve_efficiency_collect.py` | 只读采集：`session_adapters`/`session_retrospective` 解析记录 → 逐调用 trace；`build_facts` JSON → 粗粒度 trace（只有回合区间与会话用量，逐调用证据按构造缺失）；字段源不记录即 `None` 进 `missing`，绝不填值。适配层对五个原生格式（pi / codex / codex-ark / trae / agy）只做调用-结果配对与字段提取：`custom_tool_call` 脚本按裸键 `cmd:` 静态字面量（双引号/单引号/无插值反引号）取命令，动态包装（`load`/`eval`/插值）不执行不猜；一条脚本多调用共享一个结果记录时不归属任何内层调用；配对成功的调用记录 `output_digest`（失败、截断、空输出、共享输出均不给），rollout 侧递归剥离 `Script <state>`/`Wall time`/JSON chunk 信封，pi 正文逐字哈希不裁剪；`wait` 类调用的 `cell_id` 等参数记为 `poll_object` 供轮询对象键控，轮询判定要求状态查询语义（orchestration 或 check/status/wait 命令），普通 exec_other/搜索不算 |
| `auto_evolve_efficiency_review.py` | §3 两轮独立审核 bundle（round1 无草稿字段，沿用 `ReviewSession` 隔离）、版本化效率策略（周期/主指标/单位/下限）、保守净收益核算、发布前程序化门禁 `publish_gate`/`evaluate_gates`/`gate_and_publish`、`EfficiencyPublisher` 在真实入口重算 admission 并注入共享 `Publisher` 的 `efficiency_gate` |
| `auto_evolve_efficiency_verify.py` | §4 改动前后验证：同任务集或声明可比组、绝对/相对变化、质量门（验收/固定测试/一次通过率/返工/回归）、新成本计入；质量回归判 `quality_failed`，证据不足判 `unverified`，绝不宣称净收益 |
| `auto_evolve_efficiency_replay.py` | 可回放离线报告与合成夹具数据集：逐案分析 + 双检测器 + 反例核对 + draftWorthy 汇总，确定性输出 |
| `auto_evolve_issue_draft.py` | `build_draft(..., kind='efficiency')` 措辞分支（可避免开销口径）；白名单、敏感扫描、摘要不变 |
| `auto_evolve_issue_publish.py` | `Publisher.publish` 对 `kind='efficiency'` 强制调用注入的 `efficiency_gate`，无校验器或门禁不通过即拒绝——`admission.admitted=True` 不再是充分条件 |

## 不变量

- **未知不为零**：token 缺失保持 `unknown`/`unrecorded`，不进合计；时间只有
  同一 `clockSource` 的区间才求并集，跨钟只给逐源数字并标
  `incomparableClocks`；会话记录没有的 contentDigest/progressDigest 进
  `missing`，对应检测结论落在 `pending_verification`/`insufficient_evidence`。
- **重试归原任务**：同一 taskKey 的全部 attempt 计入任务总开销；内容签名
  完全相同的重复上报只计一次并记 `duplicateReports`。
- **检测边界**：`duplicate_read` 要求同一路径同一区间同一内容摘要且两次读
  之间无写、无声明的强制复核；摘要或写覆盖不全 → `pending_verification`。
  `no_progress_poll` 要求同对象同工具连续 K 次且状态/进度摘要不变；K−1 不
  命中、K 命中；首次变化即 flush 并以当前项起新段（A,A,A,B 在 K=3 下前三
  次仍计）；必需节奏、正常等待、心跳经 `detail.polling` 排除；计为可避免
  开销还需响应截止证明（`detail.deadlineProof` 或策略 `proof`），否则
  `pending_verification`。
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
