# Peer Swarm：任务级启动与自动目录方案

状态：**设计提案，未实现**。2026-12-04。
本文与 UI 图只描述建议行为，不证明真实启动、授权、归档或远端兼容已通过验收；不授权实现、
部署、重启、启动 Agent 或迁移已有 Run。图中任务、主机标签、额度与路径均为虚构示例。

## 1. 决策摘要

把 Peer 从“在全局 Settings 粘贴一次任务的完整 JSON”，改为“在创建页填写任务，由执行主机
解析可复用配置，生成启动快照，审阅后确认启动”。

1. **任务不是 profile。** 任务正文、基线、预算申请、截止时间和授权绑定属于这次任务。
2. **Settings 只放可复用配置。** 运行配置、默认值、资源上限、授权策略与归档根按执行主机分域。
3. **目录由后端分配。** 代码约定相对布局，不编译机器绝对路径；运行资料放在 worktree 根目录
   下的独立管理目录，与 Worker worktree 同属工作区存储，但不寄存在某个 Worker 的可修改目录里。
4. **长期归档单独存。** 部署配置一次持久归档根；每次任务自动分配并记录落点，不要求用户手填。
5. **自动生成不等于自动授权。** 哈希、路径、基线解析交给程序；任务与资源申请仍须落在有效授权内。
6. 保留“审阅 → 确认启动”两步；重复确认只对应同一启动，不重复扣额度或创建 Agent。

推荐方案是**创建页内编辑 + 同页确认摘要**，不是设置向导，也不增加一个与 Runs 竞争的新控制台。
替代方案“多个完整 JSON profile 下拉选择”只减轻切换成本，仍混淆任务与模板，故不采用。

## 2. 当前实现与问题证据

以下为本次源码核对结果；路径均为源码布局，不是部署产物地址。

| 现状 | 来源 | 问题 |
| --- | --- | --- |
| 一个 `settings.peerLaunchProfile` 文本字段 | [设置组件](../../../../orca/src/renderer/src/components/settings/PeerLaunchProfileSetting.tsx) | 不同任务竞争一个全局值 |
| profile 含 prompt、baseline、grant、budget、绝对 deadline、两个目录 | [profile 类型](../../../../orca/src/shared/peer-trial-launch-profile.ts) | 不是可复用的运行模板 |
| 创建页只选择人数、Board、并发与时长 | [composer](../../../../orca/src/renderer/src/components/new-workspace/NewWorkspaceComposerPeerSection.tsx) | 换任务需要离开创建页修改 JSON |
| 文档解析无配置即 `profile_not_configured` | [客户端](../../../../orca/src/renderer/src/lib/peer-launch-client.ts) | 面向开发者的配置错误占据普通任务入口 |
| `workingDir/.peer-trial` 是固定布局；工作目录须存在，两目录不能相等或互相包含 | [目录解析](../../../../orca/src/main/runtime/rpc/methods/orchestration/peer/peer-plan.ts) | 一个 workingDir 不能随意承载多个并发 trial |
| 请求带 `archiveDir`，scheduler argv 未传该值 | [Runner 输入与已知缺口](../../peer-swarm/runner.md#2-inputs-the-scheduler-receives) | 只改表单不能证明实际归档落点与批准值一致 |

现有 UI 文档说明，JSON 方案是为了不向 renderer 增加读取任意主机文件的权限。新方案保留此
边界：renderer 发任务意图，执行主机解析配置，不给 renderer 任意文件读取能力。

## 3. 配置、任务和快照分层

下列模型名是提案内的概念名，不是已注册 RPC 或已存在的 schema。

| 对象 | 内容 | 所有者与生命周期 |
| --- | --- | --- |
| `PeerHostPolicy` | 可用 Worker 配置；人数/并发/时长/资源上限；授权来源；归档根；scheduler 配置 | 执行主机的可信配置；有版本与摘要；桌面 Settings 默认只读展示 |
| `PeerLaunchPreset` | 显示名、Worker 配置选择、Board/人数/时长建议值、可选评估器 | 可复用偏好；按 host/runtime 与项目作用域保存；不能扩大 policy 权限 |
| `PeerTaskDraft` | 草稿身份与 revision；任务正文；repo 选择；base ref；preset；本次资源申请 | 执行主机保存、版本并发控制；每份草稿独立；关闭窗口后可恢复 |
| `PeerLaunchSnapshot` | 任务原文和哈希；完整 Git SHA；已解析配置/policy 摘要；授权引用；明确 deadline；目录分配；计划/hash | 确认时冻结；不可原地修改；后续设置变动不改变已启动任务 |
| launch receipt / execution journal | draft revision → snapshot → launch → Run/Worker/worktree 的真实关系 | 复用桥的启动回执和 Runner journal；UI 只投影，不伪造执行状态 |

### 3.1 字段归属

| 当前 profile 字段 | 新来源 | UI 是否可编辑 |
| --- | --- | --- |
| `profileId` | preset 身份（不再代表任务） | 创建页选择已有 preset |
| `task.prompt` | 本次任务编辑器；可从明确选中的 issue 导入 | 是；不因相似标题自动合并任务 |
| `promptSha256` | 后端按 UTF-8 原文计算 | 否；高级详情可复制 |
| `runtime` | 主机批准的 Worker 配置目录 | 选择，不手写路径/CLI |
| `baseline.repo/baseSha/scaffoldSha` | 已选仓库、用户确认的 base ref、项目登记的一个或多个起始提交（#190） | repo/ref 可选；SHA 自动解析并固定；多候选时选择随 draft 保存；没有候选就明确报缺口，不猜等于 baseSha |
| `peers.max` / grant refs | 主机上限与本任务有效授权共同约束 | 选人数；不手填 grant 文件或哈希 |
| `budget` | 用户本次申请 ∩ policy ∩ grant | 额度可调低或申请变更；没有批准不执行 |
| `trialDeadlineAt` | 用户选择的本次绝对截止时间 ∩ 授权期限 | 显示时区；相对建议在审阅时解析为绝对时间，确认时不能悄悄顺延 |
| per-worker duration | 本次申请 ∩ policy 上限 | 是；明确与整个 trial 截止时间不同 |
| evaluator / selection | 已配置的评估器目录与选择规则 | 可选；`null` 明示无自动评分，不能凭空选出“最佳” |
| working/archive directories | 执行主机分配器 + 持久归档策略 | 普通表单不填；确认页可展开查看 |
| authorization refs | 可信授权服务返回的固定引用 | 只读摘要，不暴露凭据 |

预算文案必须标单位和执行能力。`maxSubmissions` 只叫“提交上限”；`maxCostUnits` 没有主机定义
的单位和可验证执行机制时不显示成美元、token 或“硬费用上限”。金额未知显示“未提供费用估算”，
不显示 0。图中示例只确认人数、时限、提交额度，不能据此宣称费用可控。

### 3.2 持久化与 Tasks 工作台边界

- 不把完整 prompt、授权文件或实时状态塞回全局 settings。settings 只存偏好和所选 preset 标识。
- 新增草稿/快照存储必须由执行主机持有，走已批准的持久化层与 CAS；不能让远端草稿仅落在
  桌面端 profile-state。确切 domain/表及迁移策略是 M0 的交付，不在本文假称已存在。
- 不另造全产品逻辑任务系统。首版用 host-scoped `draftId` 表达启动草稿，以明确的
  `taskRecordId` 或 tracker 来源作可选关联；它不是跨项目全局 Task ID。
- 沿用 [Tasks 工作台存储分工](../task-workbench/README.md#8-关系怎么存持久化设计)：
  `taskRecords` 管任务身份/绑定/用户意图，工作区字段保留创建来源，运行态与用量仍从权威源派生。
  不把整个启动日志复制进 `taskRecords`；关联仅保存稳定引用，具体扩展须做 schema 兼容验证。
- 现有 `taskRecords` 已有部分实现，但不能据此假定跨 runtime 路由、草稿管理和新增关联已可用；
  实施前核对 [开发计划](../task-workbench/development-plan.md) 的阶段与兼容缺口。

## 4. 目录规则：用户不填，后端确定

“放在 worktree 所在目录”的推荐解释是**使用同一工作区根目录**，而不是把整队管理资料放入
第一个 Worker worktree。Peer 的多个 Worker 是平级候选，某一个失败或被清理不能带走全队记录。

### 4.1 固定相对布局

`worktreeRoot` 从选定执行主机、repo 注册与现有 worktree 分配器解析，不能用 renderer cwd 推断。
下面的键是示意占位符，实际由主机生成并记录，不从任务标题反查身份。

```text
<worktreeRoot>/
├── <worker-worktree-a>/                # 沿用原生 worktree 分配规则
├── <worker-worktree-b>/
└── .orca/peer/<draftKey>/<trialKey>/    # 整队管理目录，不是另一个 Git worktree
    ├── launch-snapshot.json             # 只含非秘密启动快照；host 写入
    └── .peer-trial/                     # 保持现有 bridge 的内部相对布局
        ├── plan.v1.json
        ├── journal.v1.jsonl
        └── …

<configuredArchiveRoot>/
├── index.jsonl                         # 复用现有 append-only 归档索引
└── <registeredTrialArchive>/           # 名称/冲突规则复用 delivery_archive.py
    ├── manifest…
    └── …
```

向旧桥传的 `workingDir` 是上述 `<trialKey>` 目录，不是整个 worktreeRoot；这样每次 trial 拥有
独立的 `.peer-trial` 和锁。草稿存数据库，**只在确认后**准备运行目录；审阅不能留下空 worktree。
普通全量 worktree 足够，不因这项设计自动启用 sparse task 模式。

### 4.2 不变量

1. 主机先解析真实路径、符号链接和文件系统身份，再核验 root 允许范围与可写性。创建期与执行期
   均核验，不能只拼字符串或把用户输入拼进目录名；拒绝穿越、别名逃逸和覆盖其他任务。
2. 运行根不可落在任一 Worker 可写 checkout 内；目录按账户限制访问。worktree 本身不是 OS 安全
   沙箱，本文不声称同账户 Worker 因目录分开就无法读取管理数据。
3. 工作目录与最终归档目录既不相等也不互相包含。归档必须满足部署的持久存储政策，
   “另一个目录”或“同级目录”本身不证明持久。
4. 部署未提供归档根时显示“此执行主机未配置持久归档位置”，提供设置/管理员说明；不能回退
   到工作区内的 `archive/` 或临时目录，不能把 `worktree archive` 当成文件归档。
5. 分配结果首次写入启动记录，重试复用，不随显示名、全局设置或 UI 所选项目变化。
6. **补齐现有归档传递缺口是上线前置条件。** 明确协议中的 archive root 与最终目录语义，
   通过版本化 scheduler 输入/启动清单传入批准值；Runner 读回并比对。同一值用于批准、写入、
   归档索引和回执，不允许 env 偷换。不能未经协商直接修改冻结 argv。
7. 交付时复制报告/证据、写包含宿主/账户/源工作目录/实际归档路径/文件系统/逐文件 SHA256 的
   索引，并读回验哈希；只对具体文件与父目录 fsync，不调用全局 sync。

## 5. 授权与启动时序

一期优先**解析并匹配已有授权**。缺授权时展示明确缺口和申请材料，不把“确认启动”按钮变成
匿名 mint 接口。后续接授权工作流时，只有已有权限的批准主体可签发，且必须保留独立审计记录。

```text
编辑草稿 → 保存草稿 revision → 审阅（只读解析，不启动）
                                 ├─ 缺配置/授权 → 保留草稿，定位缺口
                                 └─ 可启动 → 展示解析摘要与确认令牌
确认启动 → 主机重新核验 → 记录幂等操作 → 固定快照/准备目录
                                       → 复用 peerLaunch → 保存回执 → Runs
```

建议增加独立 capability `orchestration.peer-compose.v1`（**拟议名称，未注册**），使新旧客户端
可共存。不修改 `peer-trial-v1` 的计算含义；新入口在主机内生成旧桥接受的计划与 pins。

| 拟议操作 | 输入 | 返回/副作用 |
| --- | --- | --- |
| 读取可用配置 | 目标 host/runtime、repo 身份 | policy/preset 摘要、可选 Worker/evaluator、能力与配置缺口；不读出密钥 |
| 保存草稿 | draftId、新草稿、expectedRevision | 新 revision；冲突报错，不覆盖另一窗口 |
| 审阅草稿 | draftId + revision | resolved summary、缺口列表，或绑定内容摘要的短期 review token；不 mint、不建目录/终端/Run |
| 确认启动 | draftId + revision + review token + operationId | 再核验并调用既有桥；返回原生 launch receipt，或具名失败 |
| 查询确认结果 | operationId | pending / launch receipt / failed / unverifiable；用于丢响应恢复，不触发新启动 |

实现前在 M0 冻结准确 RPC 名、params/result、权限、限额及错误码，并更新 capability/catalog；
本表不是可直接调用的 API 清单。

### 5.1 审阅快照与确认约束

- 后端按用户选定 ref 解析基线为 SHA，显示给用户。确认绑定该 SHA，不重新取“最新 main”。
  如基线对象不可用就拒绝；用户主动刷新 ref 后重新审阅。
- review token 至少绑定 host/runtime、draft revision、repo/SHA、task hash、preset/policy revision、
  grant 身份及内容摘要、成员形状、预算、deadline、候选目录计划。有效期建议 5 分钟，
  且不得超过 grant/deadline 的剩余有效期；最终数值由 M0 固定。
- token 不是授权。确认必须重新验证 grant 有效性、撤销/使用状态、policy、权限、路径和 capability。
  条件改变时回到审阅，不静默夹小额度、不自动重新批准。
- Board ON：一个团队 Run/一份团队 grant，`maxWorkers = peers`，并发显示为联动只读值。
  Board OFF：每 Peer 一个 Run/独立 grant，`1 ≤ maxWorkers ≤ peers`，显示总数与同时活动数。
- 整个 trial 的 deadline 和每 Worker 时长分别展示；本次窗口不足必须在摘要提示。
  重试不能刷新 deadline 或预算；明确“新一轮”才生成新 trial 并重新取得适用授权。
- 评估器可选；不用评估器仍保存结果，但不展示不存在的分数或自动排名。

### 5.2 幂等与中断

1. `operationId` 在确认前稳定生成并保存；同一 host/draft/revision 的重复确认对账到同一操作。
   相同 operationId 携不同内容必须拒绝；两个不同 operationId 也不能并发提交同一已提交 revision。
2. 主机先持久记录操作，再按分配器回执创建目录、写快照、调用旧桥。调用旧桥的 idempotencyKey
   来自冻结快照，不因网络重试改变；桥回执丢失时用同一请求对账。
3. 部分失败保留操作、目录和已确认对象的身份，显示“准备失败”或“启动结果待核验”；不删现场，
   不偷偷换 trialId/grant 再试。设置页保存成功不是启动成功。
4. 只有真实回执可导航到对应 launch；状态来自现有 peerStatus/workerList。失联是“不可核验”，
   不是“已停止”；缺 usage 是未知，不是 0。
5. 清理与归档是后续显式动作，遵守现有交付流程；删除工作区不能级联删除任务历史或持久证据。

## 6. UI 设计

[打开四屏静态设计稿](ui/index.html)。全部图是 HTML/CSS 设计稿，不是生产组件截图，不是点击原型。
视觉沿用 Orca 的中性配色、字号层级、单个主按钮与渐进展开；实现时复用 shadcn primitives。
画板采用创意设计 skill 的 section/artboard 组织方式，做本地无外部依赖的静态适配，不接发布平台。

### A. 创建页：本次任务在这里编辑

![Peer 创建页设计稿](ui/create.png)

- 延用 New Workspace composer 的三种模式，不新增全局默认模式。
- 首屏保留 repo/base、任务正文、Worker 配置、Peer/Board/时长及本次额度；路径和 hashes 不占输入位。
- 提交上限与绝对截止时间是本次申请，不藏在全局设置里；展开项放评估器、选择规则与解析细节。
- “保存草稿”不执行，“审阅启动方案”只读检查；从任务入口进入可预填任务，但要允许确认与修改。
- 切 host/repo 时保留草稿正文，清除原审阅结果，重新加载适用配置；不沿用另一主机的授权。

### B. 确认页：看懂会发生什么再启动

![Peer 确认页设计稿](ui/review.png)

- 展示任务、主机、固定基线、人数/Run/worktree/controller 数、额度、两类时间、授权范围与配置来源。
- “目录与技术详情”可展开；普通用户无须编辑，但可以检查实际落点。
- 确认按钮命名“确认并启动 4 个 Peer”，明确这是产生执行与费用的动作，不叫模糊的“完成”。
- 明示“不自动合并、不部署”；如果 policy 不允许这些动作，不能由任务文本绕过。
- 确认中禁用重复点击；长于 3 秒时用“核验授权 / 准备目录 / 提交启动”等真实阶段反馈。

### C. Settings：一次配置，供多个任务复用

![Peer 设置页设计稿](ui/settings.png)

- 先选执行主机。展示配置来源、可用 Worker、资源上限、工作区目录策略、持久归档状态。
- 普通用户编辑的是默认建议值，不是主机的权限上限；主机管理项默认只读，单独的管理权限另审。
- 不显示任务 prompt、base SHA、某任务 grant、某任务 deadline，不要求粘贴完整任务 JSON。
- 旧 JSON 移到“高级 → 导入旧版启动文档”，保留兼容与导出，不自动删除或写回旧字段。

### D. 缺授权：停在任务上，告诉用户缺什么

![Peer 缺授权状态设计稿](ui/blocked.png)

- 保留已填任务，不引导用户重新填整份 JSON。
- 逐条区分：没有匹配授权、主机未配置、归档不可用、能力不支持、网络不可达；不能都叫缺 profile。
- “复制申请摘要”包含任务/仓库/资源申请等非秘密信息，不隐含已提交申请；“重新检查”只读。
- 若以后有真实审批入口，明确显示申请状态与审批者；未接线时不画一个会假成功的“申请授权”。

### 6.1 键盘、布局与失败态

- 初始焦点落任务正文；多行编辑器 Enter 换行，不自动启动。审阅后的确认是第二个明确动作。
- Esc 返回编辑/关闭而不启动；Tab 顺序随表单阅读顺序，错误关联 `aria-describedby`，不只靠颜色。
- 宽屏为单列主表单，相关小字段可同行；≤720px 字段堆叠、路径换行，按钮不被长路径推出可视区。
- 缺 capability 时只读说明旧版本限制，不偷偷回退 Coordinator 或 Single Agent。
- 已存在有效旧 profile 但新主机不支持 compose 时，可显式打开旧版入口；不能无提示改变语义。

### 6.2 缺口文案与恢复入口

以下为拟议分类，具体 wire 错误码在 M0 冻结；任何失败都保留草稿，不复用过期的确认令牌。

| 缺口 | 用户看到的文案 | 恢复动作 |
| --- | --- | --- |
| 主机配置缺失 | 此执行主机尚未配置 Peer 运行环境 | 查看该主机设置；由部署方补齐配置；不要求用户填写任务 JSON |
| 未匹配授权 | 还缺一份匹配的任务授权 | 复制申请摘要 / 重新检查；不代替批准人签发 |
| 归档不可用 | 此执行主机未配置可用的持久归档位置 | 查看主机归档状态；修复后重新检查；不回退临时目录 |
| 不支持新能力 | 此执行主机版本尚不支持任务级启动 | 保留草稿；仅在旧 profile 有效时提供显式旧版入口 |
| 网络不可达 | 无法连接执行主机，当前结果不可核验 | 重连后查原操作；不以新的 operationId 重启 |
| 审阅失效 | 配置、授权或草稿已变化，请重新审阅 | 展示变化项，返回审阅；不静默改变额度或截止时间 |

## 7. 兼容、迁移与实现顺序

### 7.1 旧 profile 的处理

“导入旧版启动文档”是用户动作，解析成功后拆出**一份草稿**和可选 preset 建议，展示导入差异：
过期 deadline、不可用 grant、旧目录和不匹配主机均标记待处理。旧绝对路径不能直接提升为主机
可信配置；导入不 mint grant，不创建目录，不启动，不覆盖旧字段。历史 launch 的 plans/pins
与归档目录保持原样。回滚时停用新入口，保留新记录供读取，不把快照反写成全局 profile。

### 7.2 工作包与落点（均未实施）

| 阶段 | 主要改动 | 退出条件 |
| --- | --- | --- |
| M0 契约冻结 | 核对现有 host 配置/持久化/授权入口；确定草稿存储、RPC、权限、deadline、归档 root/leaf 语义与 scheduler 协商 | schema/错误码/兼容矩阵获确认；没有未知的授权来源或归档参数 |
| M1 主机解析与草稿 | 新增 compose capability 和主机侧 resolver；复用 profile-state 或 host 已有持久化层；CAS | 两任务隔离、跨窗口冲突、重启恢复、远端作用域、只读审阅均有测试 |
| M2 确认与执行 | 幂等操作、目录分配、固定快照、已有 peerLaunch 适配；补齐 Runner 归档输入一致性 | 各中断点恢复无重复 Agent/授权消费；真实路径与 pins 校验；归档落点一致 |
| M3 UI | 改造 composer/hook；Settings 模板/主机状态；确认/缺口/旧文档导入 | 四屏与状态矩阵、键盘/窄屏/双主题、i18n、旧服务器降级验证 |
| M4 端到端与上线判定 | 主机配置齐备后按授权测试真实 lifecycle、归档和重连 | D/I/L 分别列证据；没有真实验证不得宣称可投入执行 |

建议复用/改造的源码位置：

- `orca/src/renderer/src/components/new-workspace/NewWorkspaceComposerPeerSection.tsx`
- `orca/src/renderer/src/hooks/use-peer-launch-composer.ts`
- `orca/src/renderer/src/components/settings/PeerLaunchProfileSetting.tsx` 与 `OrchestrationPane.tsx`
- `orca/src/shared/peer-trial-compose.ts`、`peer-trial-launch-profile.ts`（保留旧格式解析）
- `orca/src/main/runtime/rpc/methods/orchestration/peer/`（主机侧解析、幂等与现有桥适配）
- `swarm/peer_swarm/` 与 Runner 输入契约（归档一致性，不新增第二套调度器）

如跨 `orca/` 和 `swarm/` 实施，提交需解释桥到 Runner 的目录/归档契约为何一起变动。
改动远端 wire 前读 [兼容规范](../../../../orca/docs/reference/remote-wire-compatibility.md)；
不把本设计当成修改冻结协议或默认增加调用权限的授权。

## 8. 验收矩阵与本次文档验证

以下是**未来实现的验收项，不是本次测试结果**。

| 层级 | 必须覆盖 |
| --- | --- |
| D / 解析 | prompt 哈希、明确 baseline/scaffold、policy/grant 交集、deadline 时区/过期、单位与未知费用 |
| D / 持久化 | 两草稿无串写、CAS 冲突、未知版本不丢数据、旧 build 往返与导出/恢复 |
| D / 目录 | 两 trial 不共锁、符号链接逃逸、目录重叠、重名、不覆盖、重试复用、归档 root/leaf 一致 |
| D / 授权 | Board ON/OFF 对应 grant 数；撤销/已使用/目标或 task hash 不符；确认不 mint；跨 host 拒绝 |
| D / 幂等 | 双击、两窗口、相同 revision 不同 operationId、回执丢失、不同 payload 重用 key、逐阶段 crash |
| D / UI | 四屏、加载/失联/授权缺失/归档缺失/策略变更、Board 联动、旧配置导入、窄屏/键盘/双主题 |
| I | 隔离运行时上的实际持久化/RPC/目录/bridge 接线；stub scheduler 必须明确标 stub |
| L | 获授权后真实 Workers/controllers、截止停止、重连、退出证据、归档副本与 SHA256 读回 |

本次只交设计文档、静态 HTML 和由它渲染的设计图。生成命令（仓库根，复用准备好的依赖树）：

```bash
ORCA_BACKGROUND_LAUNCH=1 node swarm/docs/design/peer-task-launch/ui/render.mjs
git diff --check
```

本次执行结果：`STATIC DESIGN OK`，4 屏 × 3 种宽度（1080 / 640 / 390）× 明暗主题，共 24 种
布局；默认四屏画布可显示；DOM 未横向越界，无 page error 或网络请求。生成 4 张浅色预览图。
检查范围是静态渲染与 DOM 几何，不替代人工视觉审阅、可访问性测试或生产交互验收。

渲染脚本自行启动隔离 Xvfb（无需 xauth），只创建隐藏的离屏 Electron 窗口，不启动 Orca 应用/服务、不调用业务 RPC、
不发送模型请求；截图只能证明设计稿可渲染。未添加或执行生产回归测试，未执行 offline 全量、
vitest、真实 Peer 启动或 live 验收。UI 图不是历史运行证据，不含真实 IDs/宿主/会话。

证据归档声明：`none (本次是公共设计源稿及可再生成配图，无真实任务执行证据；未指定独立证据归档)`。

## 9. 关联设计

- [Peer 总体设计](../peer-swarm-board.md) 与 [M0 冻结契约](../peer-swarm-m0-decisions.md)
- [当前 UI 实现与证据](../../../../orca/docs/reference/peer-launch-ui.md)
- [任务工作区设计](../task-workspaces.md)：入口不是任务身份、按明确绑定解析目标
- [Tasks 工作台](../task-workbench/README.md)：身份/来源/派生事实分离、未知用量不记 0

本文提出对“必须提供全局完整 launch profile”的后续改造；在实现前，当前入口与契约仍按原文工作。
