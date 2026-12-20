# Trace 分析方法

`SKILL.md` 规定报告形状，本文规定怎么做分析。拿到 `issue-facts.json` 后按本文读字段、开切片、判浪费。所有数字只能引用 `issue-facts.json`；未打开切片证实的怀疑一律写入 `## 5. Gaps`。

初稿由独立评审 Agent（`agy`）根据真实样本写成，两个由人工确认的判断记在 §7。

## 1. 五步流程

1. **排时间线**：输入 `completeness`（含 `git_coverage`）、`sessions`、`summary_metrics` 与空闲断点，按会话起止排出执行顺序与缺口边界，输出各阶段轮数与耗时占比表。
2. **选最大项**：输入耗时占比表与 `anomaly_pointers`，按潜在浪费耗时降序挑出前 `<= 5` 个异常点（理由见 §4），输出待读切片清单。
3. **拼三元组**：输入待读切片的 `path` 与 `line_start..line_end`，按 §3 规则关联前置推理、调用行与同 `call_id` 输出行，输出单次动作完整事实。
4. **判是否 brief 要求**：输入三元组事实、Issue 正文与调用方 brief，剥离契约、门禁与人工指令强制要求的动作，输出净冗余 `turns` 与 `wall_seconds`。
5. **归因定级**：输入净冗余与同根因症状，合并同因项、按 §4 门槛定 `severity` 并映射闭合 `dimension`/`category`（无匹配项则记入 `Gaps`），输出 `findings`。

为每条 finding 构造提案时，先判断能否把经验沉到地图、脚本或代码门禁，再按
[SWM 分类与减法规则](SKILL.md#swm-classification-and-compression-check)填写 `swm_action`
和 `compression_check`。列出下沉后应同步删减的旧说明。保留 Markdown 内容或变更知识条目时，
说明下层为何无法承载这条经验。将分类与减法检查同步写入 `report.json` 和 `report.md`。

## 2. 十维判据

### 2.1 意图与交付对齐
- **看什么**：读调用方 brief、Issue 正文、`sessions[0]` 首条输入记录，对比 `git -C <wt> diff --stat <pinnedSha>..HEAD` 的变更文件集。
- **怎么判**：diff 漏掉 brief 指定目标，或改动跨出目标模块 `>= 2` 个无关目录（跨 1 个目录常见于连带测试，跨 2 个以上无引用目录说明范围失焦）。
- **别误判**：brief 或仓库规则要求改代码后同步运行生成脚本更新索引（如 `ORIENTATION.md`），由此产生的跨目录 diff 属合规交付。
- **对应 category**：传达漏项或跑偏记 `swarm_roi` / `brief_distortion`；纯未交付结果如实写入 `## 1. Outcome`，不硬套 finding 类别。

### 2.2 时间结构
- **看什么**：读 `summary_metrics` 总墙钟、`sessions[*]` 起止时间戳，`anomaly_pointers` 中 `idle_gap` 指向的前后相邻两条记录，以及 `observation_timeout`（`marker` 写明命中的是 `tui_turn_end_observation_timeout` 还是 `ObservationBusy`）。
- **怎么判**：机器侧连续两条记录间隔 `> 60 s` 且无长耗时测试输出（常规本地 RPC 与定向单测均在 60 s 内结束，超限指向命令阻塞或派发空窗）。
- **别误判**：上一条记录是向用户提问或等待审批授权，随后的空窗是人工响应时间，不计入执行浪费。**轮次口径跨适配器不可比**：读 `summary_metrics.turn_semantics_by_agent`（`pi`：每个用户消息一轮；`trae`/`codex-ark`：每个 `task_started`/`task_complete` 一轮，可能覆盖整次交付；`agy`：每个用户请求一轮）。同一工作量下 8 个 `pi` 轮与 1 个 `trae` 轮不是同一种单位，`max_turn_seconds` 不等于「某一步卡住」，跨 Agent 的轮数与耗时既不比较也不相加。
- **对应 category**：多会话交接等待记 `swarm_roi` / `over_swarmed`；阻塞系统调用记 `system_defect` / `protocol_friction`（代码死锁记 `code_defect`）。

### 2.3 动作构成/定位成本
- **看什么**：读 `summary_metrics.canonical_tool_calls` 的 `search`/`read`/`edit` 比例、`calls_before_first_edit`、首个 `edit` 前的调用切片，`anomaly_pointers` 中 `blind_symbol_search` 指向的调用（`symbols[]` 的 `symbol` / `index_line` / `index_where` 说明该符号在 `ORIENTATION.md` 里本来就有一行路径与行区间，`symbols_total` 给出命中符号总数），以及 `redundant_read`（`path` / `ranges` 说明重叠的是哪几段行区间，`reads` 是簇内次数）。
- **怎么判**：`calls_before_first_edit > 8`（读索引表加打开源码与测试文件通常只需 3–5 步，超 8 步说明未用索引而在目录里盲搜），或无 `edit` 介入时同文件同区间被读 `>= 3` 次（规则阈值：两次读取只有一次是重复，不足以发射指针；文件未变无需重读）；有 `blind_symbol_search` 指针时，看该次搜索的模式是否**就是**索引已收录的符号名（是则说明索引就在工作区里却被绕过）。
- **别误判**：只读评审或故障诊断任务全程无 `edit`（`calls_before_first_edit` 为 `null`），不能按「修改前探测过多」判浪费。
- **对应 category**：绕开索引广域搜索记 `orientation_tax` / `blind_search`；未修改却重复读取同一范围记 `orientation_tax` / `redundant_read`。

### 2.4 返工与打转
- **看什么**：读 `anomaly_pointers` 中针对同一路径的 `edit` → 测试报错 → `edit` 交替切片，核对最终 `git diff` 是否保留中间改动；`abandoned_file_edits` 指针给出 `abandoned_paths`（会话里改过但 `base..HEAD` diff 中不存在的文件）、`edited_calls` / `unresolved_edit_calls`（解析出目标的编辑调用数 / 解析不出目标的编辑调用数）与 `final_diff_paths`。
- **怎么判**：同一文件出现 `>= 3` 轮「修改—报同类错—再改」（1 轮定位、2 轮收敛属正常调试，第 3 轮仍报同错说明未读懂根因），写入 `>= 2` 处改动后整段回滚丢弃（多处推翻说明未先核清约束），或 `abandoned_file_edits` 指针点名的文件确为过程产物而非交付内容（指针只给事实：改过且不在 diff；是探索性草稿还是真丢弃要读切片与 diff 判）。
- **别误判**：先写失败回归测试确认红灯、再补修复代码转绿的 1 轮红绿切换，是测试驱动门禁要求；`abandoned_file_edits` 指针为空且 `completeness.abandoned_file_edits.status == "measured"` 才可读作「没有放弃的编辑」——`unverified`（未给 `--base`）与 `unavailable`（git 读不到）下规则根本没运行，`edit_calls_unresolved` 里的调用也从未参与比对，两种情形都写进 `## 5. Gaps`。
- **对应 category**：同错反复试改记 `thrashing` / `edit_thrashing`；成片改动后回退丢弃记 `thrashing` / `abandoned_edits`。

### 2.5 验证质量
- **看什么**：读测试类工具调用的命令行参数、`function_call_output` 中的用例数与耗时，`summary_metrics.test_scope`（`full` / `targeted` / `unknown` 与两侧累计耗时）及 `anomaly_pointers` 中的 `unnecessary_full_suite`，并检查相邻两次测试调用之间有无 `edit`。
- **怎么判**：有 `run_blast.sh` 或单模块入口却在迭代中跑全量且单次 `> 60 s`（局部改动无需承担百秒级全量成本），或中间 `0` 次 `edit` 重跑同一测试 `>= 2` 次（确定性单测在无变更时结果不变）。“有更窄入口”的证据由 facts 给出：`unnecessary_full_suite` 只因本次 Issue 存在 `targeted` 调用才发射；它不擅自判断 `blast_radius.py` 映射是否存在，映射要看的工作区 diff 仍由你按 §2.1 读。
- **别误判**：开发期跑过定向测试后，交付前按 brief 要求再跑一遍以截取归档证据，属于契约动作而非重复浪费。
- **对应 category**：窄改动跑全量记 `verification` / `unnecessary_full_suite`；原样重跑失败命令记 `verification` / `repeated_failure`；**已通过且无 `edit` 又重跑同一窄测试**记 `verification` / `redundant_verification`（若首遍输出被截断导致无法确认结果，则根因归 `system_defect` / `agent_adapter_gap`）。

### 2.6 错误与门禁
- **看什么**：读 `anomaly_pointers` 的 `consecutive_tool_error` 切片，按 `call_id` 查 `function_call_output` 的退出码、拒绝码与下一轮参数变化；`search_guard_refused` / `observation_timeout` / `protocol_gate_bounce` 三条给出 `marker` 与触发调用的 `name` / `kind` / `command`，门禁类另有 `retried`、`next_line` / `next_kind` 说明打回后是重试还是换路。
- **怎么判**：同一工具或门禁连续报错 `>= 2` 次（首次拒绝可能是边界探测，未按报错改参又撞第 2 次说明理解或规则有缺口），或单次报错直接暴露仓库脚本异常栈。
- **别误判**：`search_guard` 首次拦截越界搜索并提示改写命令，Agent 下一轮即改用 `git grep` 通过，这 1 次拦截属护栏正常生效。
- **对应 category**：脚本缺陷记 `system_defect` / `code_defect`；文档或门禁提示不清记 `system_defect` / `protocol_friction`；工具封装异常记 `system_defect` / `agent_adapter_gap`。

### 2.7 上下文与成本
- **看什么**：读 `token_usage_groups` 的 `counter_semantics`、`known`、`total_tokens`，结合切片中大体积 `function_call_output` 的行数。
- **怎么判**：在 `per_response_delta` 口径下，单次工具输出灌入 `> 200` 行未被引用的日志或源码（切片窗口通常只需数十行，超 200 行会在后续每轮对话重复计费）。
- **别误判**：`counter_semantics` 为累积值导致的账面大数，或 `known: false` / `total_tokens: null` 的不可考字段，严禁当成单轮增量或改写成 `0`。
- **对应 category**：闭集无独立 token 项，按根因归类——未限范围读取记 `orientation_tax` / `blind_search`，适配器未截断大输出记 `system_defect` / `agent_adapter_gap`，缺采集记 `system_defect` / `observability_gap`。

### 2.8 多 Agent 协作
- **看什么**：读 `summary_metrics.sessions_count`、`agents_involved`、brief 的 `launch_mode`、跨会话 `idle_gap` 及最终 `git diff --stat` 规模。
- **怎么判**：`swarm` 模式（`sessions_count >= 2`）净改动 `<= 30` 行且涉及 `<= 2` 个文件（派发、建工作区与回收的固定轮数已超过直接改完的成本）；或 `single` 模式串行改 `>= 4` 个无耦合模块且 `total_turns > 40`（独立子集本可并行缩短墙钟）。
- **别误判**：按流程强制拉起独立只读评审会话核验交付物，即便评审会话 `0` 行代码产出也是合规隔离要求。
- **对应 category**：小改动拆多会话记 `swarm_roi` / `over_swarmed`；大跨度串行硬扛记 `swarm_roi` / `under_swarmed`；派发 brief 丢上下文记 `swarm_roi` / `brief_distortion`。

### 2.9 轨迹可信度
- **看什么**：读 `completeness.verdict`、`completeness.gaps`、`completeness.excluded_sessions`、`completeness.git_coverage`（`status`、`commits_outside_session_windows`、`last_git_activity_at`）、`completeness.abandoned_file_edits`（`status`、`diff_paths`、`edit_calls_with_targets`、`edit_calls_unresolved`）与 `completeness.unidentifiable_rules`（当前含 `workspace_trust_stall`），以及单模式是否存在 Run 账本。
- **怎么判**：`verdict` 为 `partial` 或 `gaps` 非空（如 `open_turn`、`malformed_line`、`intent_unverified`、`sessions_unbound`、`git_activity_outside_sessions`、缺会话存储），即判定总量指标仅为下界（漏 1 个会话即可掩盖主要耗时，`0` 容忍软化为 `complete`）。`git_coverage.status` 不是 `measured` 时覆盖窗口**未经校验**（`unverified` 未给 `--base`，`unavailable` 是 git 读不到）：报告必须重跑 `session_retrospective.py --base <pinnedSha>` 或人工按 `git log --format='%H %ct' <pinnedSha>..HEAD` 核对，结论写进 `## 5. Gaps`，不得写成「无缺口」。`abandoned_file_edits.status` 同理三态：非 `measured` 时该维度未验证；`unidentifiable_rules` 里的规则 transcript 中不存在可核验证据形状，指针恒空，按「无法识别」写进 `## 5. Gaps` 而不是「无此问题」。
- **别误判**：`excluded_sessions` 按路径或时间窗剔除同机无关议题会话，属于正常过滤，不等于本任务漏采；排除条目的 `intent_source` / `issue_refs` 说明它是按哪条证据判定的。`intent_unverified` 是**覆盖缺口**而不是排除：dispatched Worker 的 brief 没能读到或绑定，该会话 `intent_match: null` 留在 `sessions` 里，需要补 `--dispatch-binding <dispatch-or-task-id>=<issue>` 或人工核对，不能当成「不属于本议题」。`git_activity_outside_sessions` 用 committer 时间（rebase/cherry-pick 会改写），它只证明「这段时间没有任何被采纳会话的记录」，不等于该提交有问题；`issue_closed_at` 晚于最后一条会话/提交时，只能说明覆盖终点之后还有未归属时段（关单与合并常发生在另一个会话或主机），写进 `## 5. Gaps`，不按浪费定级。
- **对应 category**：缺口原样抄入 `## 2. Completeness` 与 `## 5. Gaps`；仅当采集链路本身有可定位漏记缺陷时，额外立 `system_defect` / `observability_gap`。

### 2.10 授权与交接来源
- **看什么**：读 `anomaly_pointers` 的 `inter_session_gap_gt_60s`（同一 worktree 两次会话之间的空档），两侧会话的首条 user 文本里的 brief 约束，以及会话内出现的越界动作（合并、关单、部署、归档、跨仓写）。
- **怎么判**：后一个会话执行了前一个会话 brief 明确禁止的动作（如实施 brief 写「不合并、不关闭 issue」，交付会话却 `gh pr merge` + `gh issue close`），且 facts 或切片里没有任何授权记录；或两次会话之间 > 60 s 且无人/无账本说明谁启动的后者。
- **别误判**：brief 之间可以不同授权——交付会话的 brief 若写明允许合并，就不算越界；`inter_session_gap` 本身不是浪费（可能是人不在或等待审批），**只有「动作超出可查授权」或「授权记录缺失」才立案**。
- **对应 category**：超出授权记 `authority_provenance` / `unauthorized_action`；动作合理但查不到谁批准记 `missing_authorization_record`；空档本身查不到发起者记 `handoff_provenance_gap`。

## 3. 切片阅读规则

- 打开 `anomaly_pointers` 的 `line_start..line_end` 时，禁止只读工具调用那一行；单行指针需前后各扩读 3–5 行以拿全上下文。
- 在 `trae` 与 `codex-ark` 转录里，工具结果存放在独立的 `function_call_output` 记录中，必须按相同 `call_id` 向后 join 才能拿到退出码、返回正文与截断提示。
- 模型为何发起该调用，写在调用行之前的 `reasoning` 或 `trae_extra_info` 字段里；只读调用行会漏掉「上一轮输出被截断」或「前置推理已说明重试原因」，导致把被动补跑误判成盲目重复。

## 4. 影响门槛与停止规则

- **影响门槛**（只有两项都小时才允许 `low`，避免「单轮挂起 300 s」被 `turns: 1` 封顶）：
  - `wall_seconds < 30` **且** `turns < 2` → 封顶 `low`（低于一次常规推理往返，加规则的长期提示词税可能高于收益）；
  - 其余 `30–120 s` 或 `turns` 2–4 → `medium`；
  - `wall_seconds > 120 s` 或 `turns >= 5` → `high`（已占单任务主体墙钟）；
  - 覆盖型缺陷（`observability_gap`、`exit_code_coverage` 为 0）没有秒数：可按「让哪类规则失明」定级——使失败类规则完全失效 → `medium`，只让某一诊断维度变弱 → `low`；据此定级时必须在 `root_cause` 里写清失明范围。
  - 越权动作（`unauthorized_action`）不受时间门槛约束：按影响定级，改远端状态（合并/关单/部署）→ `high` 起。
  - 破坏只读/门禁或致错误交付 → `critical`。
- **覆盖型/越权类怎么落成 finding（无秒数）**：这两类允许缺席秒数，但必须把成本写成可核对的影响描述，否则仍不算 finding（“没有成本的判断不是 finding”）。`measured_waste` 填 `{"kind": "coverage", "impact": "...", "basis": "..."}` 或 `{"kind": "authority", ...}`，且：
  - `kind` 必须与 `dimension` 匹配：`coverage` → `system_defect`（典型 `observability_gap`），`authority` → `authority_provenance`；不匹配会被 `waste_kind_mismatch` 拒。
  - `impact` 写影响面：`coverage` 写“让哪类规则失明”（哪个规则/门禁从此不发声），`authority` 写“越权改了什么”（合并、关单、部署、跨仓写等远端状态）。
  - `basis` 写定级依据：引用本条 §4 的哪一句把它定到该 `severity`（覆盖型按失明范围、越权按影响）。
  - **不得写 `0`**：`turns: 0` / `wall_seconds: 0` 会被 `waste_mixed` 拒，因为那是“没人量过的测量值”；没有秒数就省略或写 `null`，也不要写 `source`。
  - `root_cause` 仍需写明根因，影响面写在 `impact` 里而不是只散落在正文。
- **停止规则**：每次复盘按潜在浪费降序**最多打开 `5` 条内容切片**（前 5 项已覆盖主要耗时异常，继续开窗会违背切片化初衷并拉高复盘自身定位税）。
- **什么算切片**：读记录正文（命令、输出、推理）才算。为定位切片而做的一次**元数据扫描**（只取 `type`/时间戳/参数前 200 字符）不占这 5 条预算——但不许把扫描到的内容当成已核实的事实，凡未读正文的结论一律进 `Gaps`。
- **超限写法**：第 6 条及以后未打开的指针禁止凭指针摘要硬写 finding，必须写入 `report.md` 的 `## 5. Gaps` 说明未核查的指针数与原因。

## 5. 实例推演（脱敏）

**观测事实**：① 同一测试模块 `publish.test_publish_control_plane` 连续执行两遍，中间仅隔一句文本、无 `edit`，第二遍耗时 `0.364 s`、`41` 个用例通过；② 含该模块在内的一组 `80` 个测试共跑三遍：首遍 `run_blast.sh` 自动选中执行、次遍手动 `unittest` 重跑、第三遍在交付前为归档抓证据执行（brief 明确要求）。

- **指针覆盖两类记录**：`evidence_pointers` 的 `line_start..line_end` 必须同时框住：① 两次命令调用行及中间那句无 `edit` 的 `reasoning` / assistant 文本行；② 按 `call_id` 关联的两条 `function_call_output` 行（核实首遍末尾是否已有 `41` 用例 `OK` 及次遍 `0.364 s` 输出）。
- **根因分两层判定**：先查首遍 `function_call_output`——第一层看 **harness 截断**：若首遍输出被适配器截断丢了末尾 `OK` 汇总，迫使模型单跑确认，根因归 `system_defect` / `agent_adapter_gap`（改截断策略保留尾部结果行）；第二层看 **模型重复**：若首遍输出（及首遍 `run_blast.sh` 的 `80` 用例输出）已完整显示 `OK` 与退出码 `0`，模型仍在无 `edit` 时手动重跑，根因归验证指令缺口（闭集中记 `system_defect` / `protocol_friction` 或范围放大时记 `verification` / `unnecessary_full_suite`）。
- **为何第三遍不算浪费**：第 1 遍 `run_blast.sh` 是改动后的必要回归，第 3 遍是履行调用方 brief「归档前抓取实测证据」的强制契约动作（在 §1 第 4 步剔除），全过程只有无 `edit` 的第 2 遍重跑属于净浪费。
- **`measured_waste` 从哪来**：规则自己发射了 `measured_waste` 就照抄（`source: "facts"`，可省略）；规则只发射指针时，按切片首尾两条记录的时间差计算，并写 `source: "slice"` 与一句 `basis` 说明算法，正文里也要写明这是按切片估的。
- **`measured_waste` 填法**：只抄 `issue-facts.json` 中净冗余轮次的数字，不把第 1、3 遍算入——若仅针对单模块第二次重跑独立成条，填该冗余轮的 `turns: 1` 及 facts 对应轮次 `wall_seconds`（子进程耗时仅 `0.364 s`，因 `< 2` turns 且 `< 30 s` 按 §4 标 `low`）；若与第 2 遍手动重跑 `80` 用例同根因合并，则只累加这两次冗余重跑在 facts 中的 `turns` 与 `wall_seconds`。
- **无秒数两类的填法**：覆盖型（`kind: "coverage"`，如某会话的退出码全部缺失使 `consecutive_tool_error` / `repeated_failing_test` 结构性失明）与越权类（`kind: "authority"`，如交付会话在无授权记录时 `gh pr merge`）走 §4 新增分支：只写 `impact` 与 `basis`，**不填 `turns` / `wall_seconds`，也不填 `0`**。这两类正是最该立为 finding 却最容易被挤进 `## 5. Gaps` 的结论——`Gaps` 只留“无法核实”的，不留给“无法用秒数表达”的。

## 6. 方法盲区

- **glob 拒绝 marker 的内容歧义**：`silent_check_skipped` 只认 shell/执行工具输出中的行首诊断形态，但搜索结果内容若原样以该形态开头仍会命中，须读切片区分真实诊断与引用，不能仅凭 marker 判浪费。
- **规则覆盖的两种空白**：`abandoned_file_edits` 只在 `completeness.abandoned_file_edits.status == "measured"` 时才可能发射指针，且只覆盖解析出目标的编辑调用（`edit_paths` 为 `null` 的计入 `edit_calls_unresolved`）——`unverified`/`unavailable` 与解析盲区都意味着「未检查」而非「无放弃编辑」，读 facts 这两个字段才知道规则跑到哪一步；`workspace_trust_stall` 则在 `completeness.unidentifiable_rules` 里被显式声明为无法识别（目录信任提示发生在会话记录产生之前，transcript 中无可核验字段），指针恒空，未读切片不得推定「无此问题」，必须在 `## 5. Gaps` 注明未验证。
- **标记类规则的两种脆弱**：`search_guard_refused` 认的是 agent-runtime hook 打印的拒绝文案（不在本仓），hook 改词就让规则失明，而本仓没有测试会红；另外 facts 只保留**形态像诊断**的命中（失败调用 + 门禁 JSON / 类名冒号 / 行首标记），但仍不保证是诊断本身——同一段文字可能被工具打印出来。所以标记命中都要开切片核实，不能凭 `marker` 定级；空的标记小节也不等于「没发生过」。
- **已发射指针也不等于已覆盖**：`blind_symbol_search` 只能看到「模式里出现了索引收录的名字」，索引不存在/为空/搜索没给模式时 facts 会写进 `completeness.blind_rules`，读它才知道规则是真没命中还是根本没运行；`unnecessary_full_suite` 只在每次全量调用都拿到配对时间戳时才给 `measured_waste`，缺一条就得自己按切片计时（`source: "slice"` 与 `basis`），且它不判定「有没有更窄的 `blast_radius.py` 映射」——那是 §2.1 的 diff 阅读。
- **累积或缺失 Token 口径**：当 `token_usage_groups` 仅提供会话级累积值（非 `per_response_delta`）或 `known: false` 时，无法把单次冗余动作折算成精确 Token 浪费，只能填 `turns` 与 `wall_seconds`。
- **异机归档与会话清理**：跨主机复核或原会话文件清理后，转录路径不可读会触发 `pointer_unreadable`，此时无法补算新切片的 `prefix_sha256`，只能基于已有 facts 记录并在 `Gaps` 标明不可读会话。
- **测试充分性与静默逻辑错**：切片只能识别「多跑、重改、报错」，识别不出「一次写完、测试全绿但漏测关键边界」的语义缺陷，后者必须靠人工结合 `git diff` 审阅。

## 7. 由人工确认的两个判断（原稿在此处请示）

1. **已通过的目标单测无修改重复跑**：原稿只能借用 `protocol_friction` / `unnecessary_full_suite`。决定：在 `verification` 闭集下新增 `redundant_verification`，因为「该跑的全跑了、还多跑一遍」与「范围过大」和「重复失败」是三种不同根因；首遍输出被截断时仍归 `agent_adapter_gap`。
2. **影响门槛的连接词**：原稿按「`< 30 s` 或 `< 2 turns`」封顶 `low`，会让单轮阻塞 300 s 的 finding 被降级。决定：改为**两项都小**才封 `low`，并给 `> 120 s` 设 `high` 下限。
