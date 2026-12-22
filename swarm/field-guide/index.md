# Swarm field guide

这是公开仓库的项目知识入口模板，不是已验证的私有试点项目知识。部署后须替换为远端可读路径，并在每个 Task 的 references 中明确提供；禁止写入私有主机路径、真实 ID、密钥或依赖本机 Mac 文件。

## 条目生命周期格式与减法纪律

每条可操作知识使用 `### [KG-NNN] <简短标题>` 并包含四个固定元数据字段（由 `python3 -B generate_orientation.py --check` 只读核验字段完整、相对证据路径未悬空且未指向已归档存根）：

- **前提 / 基线**：适用目录、运行阶段或基线前提
- **事实 / 动作**：只写脚本/地图还承载不了的隐性规则与确定动作
- **证据指针**：相对 `swarm/`（产物 `code/`）的可核验路径与错误码/锚点
- **沉降 / 淘汰条件**：一旦规则下沉为脚本、门禁或测试不变量，同一提交须删去对应条目

## 通用控制平面知识条目（模板基线）

### [KG-001] 离线测试必须清除 SWARM_WORKER_PROFILES
- **前提 / 基线**：在 `swarm/` 源码检出运行离线单测（Python 3.10+ 标准库，无联网、无真实 Agent 启动；与 `worker-model-profiles.json` pin 校验相关）
- **事实 / 动作**：默认用 `tests/run_blast.sh --range <rev>` 跑影响面（报 `TARGETED OK`），全量用 `tests/run_offline.sh`（仅全量可报 `offline PASS`，`--fast` 只作迭代反馈）；不要裸跑 `unittest` 继承宿主 `SWARM_WORKER_PROFILES` 或 `RSI_CHECKER_TEST_ROOT`
- **证据指针**：`tests/run_offline.sh`、`tests/run_blast.sh`、`coordinator_worker_profiles.py`（拒绝码 `worker_profiles_pin_source_mismatch`）
- **沉降 / 淘汰条件**：若未来单测 harness 在进程内强制隔离全部私有环境变量，本条目删去

### [KG-002] ready / completed / 静默均不等于业务验收或进程死亡
- **前提 / 基线**：受监督 Swarm 或单写者任务状态判读（控制平面与 `orca` 编排通用边界）
- **事实 / 动作**：`ready` 是启动态、Task `completed` 不等于业务通过；`timeout`、静默、`stop_unverified` 均不能证明死亡，记 `unknown` 且不自动重派；实施、审查与集成三责分离，不凭作者报告直接合并
- **证据指针**：`docs/design/issue-sedimentation.md`、`docs/entry-paths.md`
- **沉降 / 淘汰条件**：若运行时状态机与调度层完全强制拦截 `stop_unverified` 重派并移除人工判读分支，本条目删去

### [KG-003] 交付归档必须只读回读校验，严禁全局 sync
- **前提 / 基线**：工作区释放前将报告、测试日志与 SHA256 索引写入独立 Archive directory（含 NFS4 挂载场景）
- **事实 / 动作**：经 `delivery_archive.py` 派生归档目录并追加 `index.jsonl`，读回副本重算 SHA256；严禁在校验前执行全局 `sync`（NFS4 可能卡在 `D` 状态 `iterate_supers`），落盘确认仅对目标文件及父目录 `fsync`；`unverified` 不可降级为 `none`
- **证据指针**：`delivery_archive.py`、`skills/worktree-delivery/SKILL.md`
- **沉降 / 淘汰条件**：若交付归档全部由单一校验脚本自动闭环且移除手工归档步骤，本条目删去

### [KG-004] 预算、回执与未实测边界保持未知不填零
- **前提 / 基线**：控制平面记账、预算准入与跨宿主恢复声明（控制器入口见 `README.md`，原生技能以所选 CLI 当前指南为准）
- **事实 / 动作**：预算为预留准入而非供应商硬上限，未知账单记 `unknown` 不填 `0`；whole Delivery 须完整处理，API 回执丢失不自动重放，不复制身份、不删状态库、不推主分支；Mac 离线自治、24 小时驻留与宿主故障恢复尚未实测
- **证据指针**：`README.md`、`docs/testing/reliability.md`
- **沉降 / 淘汰条件**：若记账与恢复边界全部由运行时强校验与实测报告覆盖，本条目删去

## 试点构建与验收（待批准）

- 仓库完整 ID / 基线 SHA：待填。
- 模块 A/B 的 build、test 命令和前置条件：待核验。
- 独立 Review 的只读 diff 和测试材料化方法：待核验。
- 串行集成顺序、合并后完整验收命令：待核验。
- 源码/状态/脱敏产物/临时测试输出的远端位置：待确认。
- 共享接口及唯一决策负责人：待确认。

## 知识变更

Worker 仅提交建议，含实际证据、适用基线、失败尝试与淘汰条件；不自动修改或自动删除知识条目。
由独立审查/集成责任人统一合入；未把本文件列为 allowed_paths 的任务不得写入。
不得保存 API key、token、配对码、完整会话或敏感数据。
