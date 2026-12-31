# Auto Evolve 自动交付开发计划

状态为拟实施。Topic 范围从一次审查接受到交付收尾。本文不改变现有权限，也不启动任务、部署或迁移存量数据。

## 1. 用户路径与交付边界

项目负责人在设置里一次选好交付 Agent、模型和允许执行的动作。之后，无论人工还是 Mentor 路径，只要当前尝试形成有效的 Accepted 记录，后台就能接手。正常路径无需打开 Center、点击交付或再次选模型。需要人处理时，任务卡直接显示原因、已完成的步骤和下一步。

首个可用版本 AD1–AD7 复用既有 PR 流程，AD8 再接入可选 Merge Train。示例场景如下。

| 已授权动作 | 自动推进到哪里 | 下一步 |
| --- | --- | --- |
| 未开启自动交付 | 保留手动入口 | 操作者发起 |
| 仅检查 | 返回检查结果，明确缺少的写权限 | 等待授权 |
| 可推送来源分支并创建 PR | 记录 PR，等待合并，不重复创建 | 外部合并后对账，或另行授权 |
| 再允许合并 | 经仓库认可的方法合并、核验结果并收尾 | 按独立配置处理 Issue 和工作区 |
| 已合并但证据不完整 | 显示已合并、待收尾 | 只修复缺失证据 |

部署、重启、物理删除、默认关闭 Issue 均不在自动交付的授权中。不得改变以前已接受任务的执行方式。

## 2. 现有实现与复用边界

- [后台 tick](../../../auto_evolve_tick.py) 的 _sync_task_deliveries 目前基于本地引用对账。保留只读查询语义，执行模式增加独立的领取与启动路径。远端核验需另行实现，不把本地观察升级为远端证明。
- [交付指令](../../../../orca/src/renderer/src/lib/task-workbench/task-workbench-deliver-instruction.ts) 已处理 deliveryReceipt 和 record-merge。[模型记忆](../../../../orca/src/shared/delivery-agent-models.ts) 只说明上次选择。把可复用逻辑从 renderer 中分离，禁止后台模拟点击或读取当前焦点。
- [交付规范](../../../skills/worktree-delivery/SKILL.md) §1–6 约束每个入口。程序执行可验证的门禁，Agent 处理需要判断的差异、冲突和报告。授权、去重和成功标准不能只写进提示词。
- [Peer Merge Train](../../../peer_swarm/merge_train.py) 读取 Board 的 patch_summary，并可直接更新目标引用。Auto Evolve 需要独立 PR 来源和发布适配器，沿用仓库保护规则。

## 3. 配置、事件与并发

建议新增项目级 delivery 配置，带 schemaVersion 和策略修订号。旧配置默认关闭。首次启用明确展示生效范围和开始位置，保存接受事件水位，历史积压只允许显式逐项补发。项目暂停、只读计划、无有效授权时不得启动。配置示意如下，权限默认均关闭。

```json
{
  "schemaVersion": 1,
  "enabled": false,
  "agent": null,
  "model": null,
  "target": null,
  "integration": "pr",
  "allow": {
    "commit": false, "pushSource": false, "createPr": false,
    "merge": false, "closeIssue": false, "archiveAfter": false
  },
  "maxConcurrent": 1,
  "maxRetries": 2
}
```

启用前校验目标仓库、远端、目标分支、Agent 和模型可用性。上限受现有项目配额和宿主容量约束。记录配置快照及来源，凭证只保存引用。每次外部写入前重新检查实时权限与快照的交集。放宽权限必须重新确认请求，撤销即时阻止后续写入。手动覆盖只影响本次请求。

交付状态独立于开发 attempt。稳定键由仓库、taskKey、attemptId、reviewedHead、目标远端和目标 ref 组成。请求绑定原 worktree、策略版本和触发来源。切换目标必须先处理旧请求，同一 attempt 只允许一个活跃交付。每次领取增加代次。事件记录阶段、操作键、时间、结果引用、错误分类和下一次检查时间，不含密钥。复用任务锁和追加式账本，锁内领取，锁外调用，回写校验代次。出现跨主机竞争时由单一权威调度端裁决。

| 阶段 | 必要事实 | 失败处理 |
| --- | --- | --- |
| pending → claimed | 当前 Accepted、策略有效、容量足够 | 无容量继续等待 |
| launching → running | 启动意图已落盘，查到对应会话及指令回执 | 回执不明按操作键查原会话，禁止盲重启 |
| verifying → pending_merge | 预检通过、审查与 HEAD 匹配、PR 对应同一来源 | 漂移触发增量审查，旧请求失效 |
| pending_merge → merged | 托管平台或授权远端证明目标与合入结果 | 冲突、保护规则或权限不足时等待处理 |
| closing → delivered | 必需证据及报告可读回 | 仅重试收尾，独立展示归档告警 |

所有阶段允许进入 blocked，并记录最后成功步骤。可重试的暂时错误采用有上限的指数退避。权限拒绝、连接失败或结果不明时停止相关操作，保留现场并提示核对。租约过期只允许接管对账，不能证明旧操作停止。重启先查会话、PR、远端与归档，再决定续做。等待外部合并不占 Agent 执行槽。手动与自动共用互斥和去重逻辑，旧版本客户端也不能绕开。

## 4. 门禁和收尾顺序

1. 以完整 selector 绑定原工作区，运行 delivery_closeout.py preflight。核对主检出、工作树、目标及子模块可达性。任何阻断原因均保留原状，不自动清理。
2. 校验 deliveryReceipt 与实时 HEAD。按规范复用 check 通过的 verification.json，列出覆盖命令。缺失或失效时重跑相关测试。显式要求独立审查或 HEAD 漂移时按 §2 办理，禁止沿用旧结论。
3. 先读已有 PR 与来源 SHA，再按允许的方法创建或复用。集成后验证实际组合。真实合并 SHA 与 PR URL 写入 record-merge，保留来源 SHA 和目标证据。squash 不单靠祖先关系推断成功。
4. 归档验证记录和日志，重算摘要，登记索引，写回并读回独立的 archived 行。缺根目录报告未完成，确实无证据才可声明 none 及原因。明确保留或释放会话并核验 receipt。按既有 Mentor 生命周期处理，不能在 Accepted 提前回收。
5. 分列合并、发布、Issue、证据、会话和工作区结果。Task Workbench 的 archiveAfter 先报告再归档一次，失败单列告警，不改写已证明的交付结论。默认保留工作区。

启用 Merge Train（AD8）时，上述顺序按 `pending_merge` 切为前后两段：前半段执行第 1–2 步与建 PR，将 PR 入队后即停在 `pending_merge` 并释放交付 Agent 执行槽，不提前执行 `record-merge`、证据归档、会话释放或 `worktree archive`；Merge Train 完成托管平台合并并写回真实结果（或对账确认 `merged`）后，后半段由 AD5 确定性收尾（`auto_evolve_delivery_closeout`）接管完成第 3 步的 `record-merge` 与第 4–5 步，无需重新拉起交付 Agent。若 Merge Train 判定冲突隔离、PR 换头、验证失败或撤权，则保留原 worktree 与会话并转入阻塞或重跑，不进入收尾。

## 5. 工作包与依赖

AD1 完成后并行推进 AD2、AD3。AD6 可与 AD4 并行。AD7 是普通交付试点门槛。AD8 单独开关、单独验收；AD9 在 AD6 与 AD8 完成后补齐 Center 内的 Merge Train 队列视图。

### AD1 · 定义项目交付策略和不可变交付凭证

无前置依赖。建议任务等级为 standard。

在 swarm/auto_evolve_* 策略读取与 Orca shared/RPC 边界定义版本化配置和请求。将 deliveryReceipt 的 taskKey、attemptId、reviewedHead 与仓库、完整 worktree selector、目标远端及分支绑定。记录策略版本、来源和授权范围，禁止把凭证当成合并许可。

验收要求为以下可观察结果。旧配置保持手动。禁用、越权、未知版本及跨仓库凭证均无法启动。不同 Agent 的模型不可串用。Python 与 TS 使用同一组脱敏契约样例。

### AD2 · 在 Auto Evolve 设置中一次配置交付 Agent、模型和权限

前置工作为AD1。建议任务等级为 standard。

扩展项目设置和持久化路径，复用 Task Workbench 的模型发现、配额和可用性检查。显示实际生效的模型、目标、授权、并发和重试上限，区分手动最近选择与自动策略。

验收要求为以下可观察结果。保存后重启可读回。切换 Agent 清除不兼容选择，模型失效展示修复入口。仅开启自动交付不能隐式开启合并、关闭 Issue 或归档。手动覆盖不改项目策略。

### AD3 · 为 Accepted 建立持久交付队列与互斥领取

前置工作为AD1。建议任务等级为 heavy。

在 auto_evolve_lifecycle、taskflow、tick 实现独立交付事件与投影。监听接受事实并由执行 tick 补扫，按任务锁原子去重，记录租约、代次、操作键和阶段。区分新接受、历史积压和旧 attempt。

验收要求为以下可观察结果。双 tick、重复接受、手动抢跑只产生一个有效领取。开关启用前的积压不倒灌。只读刷新不写入。进程崩溃后恢复同一请求，旧代次不能提交结果。

### AD4 · 统一手动和后台交付启动，执行预检及审查门禁

前置工作为AD2、AD3。建议任务等级为 heavy。

提取 task-workbench-deliver-launch、deliver-instruction 的公共参数和指令构建，接入宿主运行时与执行 tick，后台无需页面挂载。按 worktree-delivery §1–3 对账真实 HEAD、授权、已存在 PR 与验证记录。保留手动入口并共享领取。

验收要求为以下可观察结果。独立与 Mentor 任务接受后无需点击即可各启动一次。脏树或 HEAD 漂移阻断旧请求，过期验证需重跑。启动回执丢失先查原会话。无授权时不推送、不合并，禁用自动模式仍可手动交付。

### AD5 · 按 worktree-delivery 收尾并回写合并、归档与会话事实

前置工作为AD4。建议任务等级为 heavy。

复用 record-merge、sync_task_delivery、delivery_closeout.py 和 delivery_archive.py。分开记录 PR、远端合并 SHA、验证、证据、报告、工作区与会话。支持仅提交 PR 的授权边界及 archiveAfter 顺序，延迟 Mentor 回收。

验收要求为以下可观察结果。模拟合并后断电、归档读回不一致和报告后归档失败。恢复只补缺失步骤，合并事实不回退。无合并许可时保留待合并状态。缺归档根不可伪造成功，保留会话可恢复，禁止物理删除。

### AD6 · 在 Center 展示交付进度、阻塞原因和恢复操作

前置工作为AD3。建议任务等级为 standard。

从 taskFlow 投影到 Auto Evolve Center、Reviews 与任务入口，区分排队、执行、等待合并、待收尾、已交付和阻塞。展示实际 Agent/模型、PR、最近成功步骤及可执行操作，沿用已有提醒通道。

验收要求为以下可观察结果。同一请求跨入口状态一致。运行中不能二次启动，过期操作被服务端拒绝。仅需人工处理时提醒，可定位凭证漂移、模型不可用及归档失败。重试复用原请求。

### AD7 · 验证无人值守交付闭环与故障恢复，提供灰度手册

前置工作为AD5、AD6。建议任务等级为 standard。

用隔离 Git 远端、模拟运行时和托管平台覆盖设置、Accepted、后台启动、PR、合并与归档。补充并发、额度、暂停、重启和授权撤销故障场景。记录灰度启停、观察指标与回退方式。

验收要求为以下可观察结果。无页面、零额外点击完成授权路径。并发上限生效，重复启动及重复合并均为零。未知结果先对账，撤权停止新写入。手动路径无回归。分列离线、集成和待授权实机证据。

### AD8 · 为 Merge Train 增加 Auto Evolve PR 入队与结果回传

前置工作为AD7。建议任务等级为 heavy。

从 peer_swarm/merge_train.py 提取复用的候选、验证和发布边界。保留 Peer Board 来源，新增 PR 来源，按仓库与目标 ref 串行发布。使用托管平台支持的 PR 合并方式，按项写回真实结果，禁止直接推送绕开保护。

与 `worktree-delivery` 及 AD5 的衔接按两段解耦：前半段完成预检、验证与建 PR 后入队并停在 `pending_merge`，释放交付 Agent 执行槽且保留原 worktree（不提前执行 `record-merge`、证据归档、会话释放或 `worktree archive`）；Merge Train 合入后按项写回真实合并 SHA 与 PR 结果并落盘 `integrator.jsonl`，响应丢失时由后台对账核验托管平台与账本兜底，推动状态进入 `merged`；进入 `merged` 后直接复用 AD5 确定性收尾路径（`claimed → closing → delivered`）完成 `record-merge`、证据归档读回、会话核验、交付报告与可选 `allow.archiveAfter` 工作区归档，不重新拉起交付 Agent。冲突二分隔离、PR 换头、验证失败或权限撤销均不进入 `closing`，保留原 worktree 与会话并转阻塞或重跑。AD8 实现落地时同步在 `worktree-delivery/SKILL.md` 补充 Merge Train 分段交付说明。

验收要求为以下可观察结果。覆盖混合来源竞争、权限撤销、PR 换头、基线前移、冲突二分、部分成功与响应丢失。无法证明批次验证对应实际落地结果时重新验证或阻断。验证入队即释放执行槽、合入后自动衔接 AD5 完成证据归档与可选 `archiveAfter`、冲突隔离或失败项不提前归档。Peer 原有专项通过，关闭 Train 后新任务仍可走普通交付。

### AD9 · 在 Auto Evolve Center 增加 Merge Train 队列与验证池视图

前置工作为AD6、AD8。建议任务等级为 standard。

在 Auto Evolve Center 中新增按仓库与目标分支聚合的 `Merge Train` 子视图（设计稿见 [design-12-merge-train.png](./ui/design-12-merge-train.png)，HTML 原型见 [12-merge-train.html](./ui/src/12-merge-train.html)）。仅在启用 Merge Train 或存在并发合入队列时重点展示，复用 AD8 的列车状态与 `integrator.jsonl` 账本投影，展示活跃验证批次、推测预验证批次、排队与冲突二分隔离清单、Verifier Pool 槽位及列车安全护栏，提供立即对账、暂停/恢复列车、冲突项重跑验证与移出队列等受控操作。

验收要求为以下可观察结果。未启用 Merge Train 时不干扰普通单 PR 交付入口；启用后实时反映正式批次、推测批次、冲突隔离与 Verifier 状态，跨入口状态与 AD6 交付进度一致。暂停/移出/重跑等写操作均经服务端校验代次与权限，禁止前端绕过策略直接触发直推或合并。

实现状态（#717）：Center 通过只读 `mergeTrain` 投影（[auto_evolve_merge_train_view.py](../../../auto_evolve_merge_train_view.py)）复用 AD8 的 `integration-status.json`、`integrator.jsonl` 与 AD6 交付队列，按仓库 + 目标分支聚合；未启用且无排队/隔离时隐藏标签。受控操作走服务端 `merge-train` action：对账只做非发布式 `settle_journal`；暂停/恢复仅写列车标记（与调度器全局暂停无关）；重跑为仅验证式重新入队（生成新 postId，不重启交付 Agent）；移出队列写入终态 `merge_cancelled` 以阻止陈旧候选继续合入。写操作校验目标分支、策略修订与代次，并在任务锁内复核。`batches`/`verifierPool` 在 tick 验证进行中写入即为实时观测，否则标注为上一次 tick。交付策略里的 `mergeTrain` 在渲染端线上类型中为可选（后端快照不下发 `plan`/`stateDir` 等主机路径，保留脱敏），因此旧快照仍可解析。隔离 Electron 已用桩后端在私有依赖副本中验证六个用例（未启用、启用、停用仍排队、深链与返回、切换目标分支、列车暂停独立性）并截图；类型检查按 `typecheck:node/web/cli/e2e` 项目配置执行，node/web/cli 无错误，e2e 仅剩与本议题无关的既有错误。

## 6. 验证、试点与回退

- 每个工作包在所属层加入行为测试。Python 按 tests/run_blast.sh --range 选择模块，动态调用补跑相关模块。Orca 复用已准备依赖，Vitest 按文件小批量运行，--maxWorkers=2。界面端到端证据遵守现有 E2E 规范。
- 集成试验用隔离仓库对比自动关闭、仅 PR、允许合并三组。分别覆盖手动竞态、同一事件重复投递、进程在外部写入后崩溃、撤权、错误目标和日志篡改。记录每个请求的启动次数、PR 数、合入 SHA、阻塞原因及归档回执。
- 试点按只观察、单项目单槽、扩大并发、可选 Train 的顺序推进。统计 Accepted 到启动及完成的耗时、人工介入率、重复副作用、误合并、证据缺失与模型用量。未知数据保持未知。重复写入、越权或错误目标必须为零，发生即暂停。
- 停用自动领取后保留已知结果和只读对账，逐项核对在途操作再手动接管。不得因回退而重放合并、重置分支或清理任务历史。实机试点、发布与服务操作另行授权。
