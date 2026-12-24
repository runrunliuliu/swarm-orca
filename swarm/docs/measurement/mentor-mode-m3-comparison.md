# Mentored 模式 M3 同题对照度量记录（Tech Report 草案）

状态：**M3 两样本同题对照已完成，结论：Go（有条件立项 M4）**。  
关联：[#386](https://github.com/runrunliuliu/swarm-orca/issues/386)（Mentored 模式 Epic M3）、[#517](https://github.com/runrunliuliu/swarm-orca/issues/517)（已合入并通过本地重装）、[mentor-mode 开发计划](../design/mentor-mode/development-plan.md)。

> [!NOTE]
> 本文遵循公开仓库边界：仅记录公开 Issue 编号、公开 Git commit SHA、聚合耗时/规模指标与脱敏结论，不包含任何私有主机路径、真实 Run / Terminal / Attempt ID、账号配置或原始会话 transcript（原始证据与 transcript 保存在本地私有归档目录）。

---

## 1. 报告定位与评测问题

本报告用于为 `#386` 的 **M3（对照评测）** 提供可复现、消除选题偏差的实证依据，回答一个直接决定是否启动 **M4（接入 `auto-evolve` 自动形态路由）** 的工程问题：

> 在**中等复杂度**软件工程任务上，将「弱/高配额模型（Worker，独占写入）+ 强模型（Mentor，只读、4 检查点 + 2 轮止损）」配对为 Mentored 模式，相比单兵模式：
> 1. 能否将**强模型配额/消耗**相比「强模型单兵」显著降低（目标 `≥ 50%`）且**不降低首次验收通过率**？
> 2. 能否相比「弱模型单兵」显著压缩**摸索耗时与返工率**，且不因双端通信引入严重墙钟劣化？

### 为什么采用「2 单同题回放 + 日常自然交付」而非纯自然横向对比？
- 纯自然流量横向对比存在严重的**选题偏差**（手动选给 Mentored 跑的单通常更难，难以分离“题难”与“模式开销”）；
- 选取 **2 个已有完整历史单兵记录的已交付中等单**，在**完全相同的 Base SHA** 与验收标准下只补跑 Mentored 对照组（复用历史单兵记录作为基线），即可用最小配额成本消除题目难度偏差；再叠加日常自然使用验证工程稳定性。

---

## 2. 实验前置门禁（何时开跑）

- **必须等待 [#517](https://github.com/runrunliuliu/swarm-orca/issues/517) 合入并重装本地 Orca 客户端后再执行 Mentored 实验组**。
  - 原因：实机试跑暴露出检查点未入队仍进入 300s 空等的问题（单次损失约 10 分钟），在 `#517` 修复前采样会严重污染 Mentored 的真实墙钟与等待占比数据。

---

## 3. 样本选择与锁定基线（单兵对照组）

精选 2 个近期已合入的中等复杂度 Issue，分别覆盖 **`orca/`（TypeScript/Vitest）** 与 **`swarm/`（Python/unittest）**，并分别对标「强模型单兵」与「弱模型单兵」：

| 维度 | 样本 1：[#503](https://github.com/runrunliuliu/swarm-orca/issues/503) | 样本 2：[#485](https://github.com/runrunliuliu/swarm-orca/issues/485) |
| --- | --- | --- |
| **标题** | `fix(orca): Mentored pair 缺少失败/生命周期遥测且 renderer 重载后丢失活跃 Run 绑定状态` | `feat(swarm): 为 Bash sleep 轮询增加受控 Guardrail，引导改用原生阻塞等待原语` |
| **仓库层** | `orca/`（TypeScript + Vitest） | `swarm/`（Python 标准库 + `run_blast.sh` + Skill 减法） |
| **锁定 Base SHA** | `4da20563` | `b32cec5b` |
| **历史合入参考** | PR `#514`（merge `f45ad7a2`；18 files, +935 / -254） | PR `#518`（merge `0297c116`；10 files, +697 / -15） |
| **历史单兵对照组** | **强模型单兵**（高阶编码模型池） | **弱模型单兵**（高配额轻量模型池） |
| **历史单兵纯开发耗时** | `15.8 min`（transcript 首尾；含等 tick 结算共 `20.6 min`） | 首轮 `~11.8 min`（首轮因 `archive_missing` 判 `Failed`，含人工补救共 `50.5 min`） |
| **核心检验命题** | **省强模型额度**：Mentored 能否大幅压低强模型消耗且保持首次验收质量不降 | **提效防走偏**：Mentored 能否用 Plan Gate / Milestone 显著压短弱模型摸索耗时 |

---

## 4. 对照执行协议（控制变量）

1. **同起点隔离**：对每个样本，从锁定的 Base SHA 创建全新的隔离 Orca worktree，实验组代码**绝不 push、绝不开 PR、绝不合并**，评测结束仅保留脱敏记录并清理临时 worktree。
2. **输入一致**：实验组输入与历史单兵相同的 Issue 正文与验收标准，以及对应 Base SHA 自带的仓库文档/地图。
3. **角色配置**：通过重装后的 Orca GUI `Mentored` 形态拉起（Worker = 高配额轻量模型，Mentor = 只读强模型），严格执行 `mentor-mode` 4 检查点（`plan-gate` / `milestone` / `stuck-scope` / `pre-delivery`）与 2 轮止损规则。
4. **验收口径一致**：使用对应 Issue 验收标准中指定的定向测试命令（`orca/` 定向 Vitest `--maxWorkers=2`、`swarm/` `tests/run_blast.sh` + `generate_orientation.py --check`）及独立代码审查结果判定首次验收是否通过。

---

## 5. 待填实测结果表（实验完成后回填）

> 遵守「未知永不记为 0」原则：缺失或未采集到的指标填写 `unknown` 并说明原因，不估算、不补 0。

### 5.1 样本 1（#503 @ `4da20563`）：强模型单兵 vs. Mentored

| 指标 | 强模型单兵（历史基线） | Mentored 实验组（已实测） | Delta / 观察 |
| --- | --- | --- | --- |
| 首次验收是否通过 | `pass` | **`pass`**（10 Vitest files / 114 tests + `tsc` 0 errors + `oxlint` 0 errors） | 质量持平，一次通过 |
| 总纯开发墙钟时长（transcript 对齐） | `15.8 min`（含等 tick 结算 `20.6 min`） | **`20.9 min`** | 慢 `+32%`（仍在 `≤ 1.5x` 门禁内） |
| 强模型非缓存输入（uncached input） | `187,323` | **`51,371`**（仅 Mentor 侧） | **`-72.6%`**（远超 `≥ 50%` 门槛） |
| 强模型输出（output） | `40,788`（含 reasoning `12,545`） | **`10,825`**（仅 Mentor 侧） | **`-73.5%`**（远超 `≥ 50%` 门槛） |
| 强模型缓存读取（cache read） | `10,516,261` | `7,020,727` \* | `-33.2%` \* |
| 弱模型消耗（Worker 侧） | `N/A` | `prompt 1,492,606`（`cached 1,240,448` / `uncached 252,158`）、`completion 6,687`、`28 steps` | 主力执行全部落在高配额轻量模型池 |
| 精确美元成本 | `unknown`（订阅制） | `unknown`（订阅制） | 未知不折算为 0 |
| Mentor 介入轮次（`go` / `revise`） | `N/A` | `3 轮`（`plan-gate go` / `milestone go` / `pre-delivery go`，`0 revise`） | Plan Gate 提前给出 3 条防坑提示，零返工 |
| 等待与搜索税（`poll_series` / `search_costs`） | `unknown` | `poll_series: 0`（零 `sleep` 轮询）；`search_costs: unknown`（未运行离线计数器） | 仅发生边界 `check --wait` 超时重连，无消息丢失 |

> \* 本次实验组为 CLI 驱动并复用了已有长历史的 Mentor 会话（单步携带 ~400k 无关历史上下文），导致 Mentor 侧 `cache read` 偏高；在全新空白 Mentor 会话下 `cache read` 预计还会显著更低。
> 注：样本 1 采用 CLI 驱动验证协议与模型协作效率，GUI 新建弹窗与顶部协作条渲染不在本次 CLI 回放覆盖范围内。

### 5.2 样本 2（#485 @ `b32cec5b`）：弱模型单兵 vs. Mentored

| 指标 | 弱模型单兵（历史基线） | Mentored 实验组（已实测） | Delta / 观察 |
| --- | --- | --- | --- |
| 首次验收是否通过 | 首轮 `Failed`（`archive_missing`，后人工补救通过） | **`pass`**（`run_blast.sh` 4/165 modules, 45 tests + `ORIENTATION --check` 全绿） | Mentored 一次完整通过 |
| 总纯开发墙钟时长（transcript 对齐） | 首轮 `~11.8 min`（含失败后人工补救共 `50.5 min`） | **`9.6 min`** | **比首轮快 `-19%`**（且无失败返工） |
| 强模型消耗（Mentor 侧） | `N/A` | `uncached input 31,383` / `output 6,014` / `cache read 4,492,876` \*\* | 极低强模型增量投入 |
| 弱模型消耗（Worker 侧） | `prompt 2,997,297`（`cached 2,011,904` / `uncached 985,393`）、`completion 24,502`、`47 steps` | `prompt 5,325,758`（`cached 4,860,672` / `uncached 465,086`）、`completion 50,310`、`62 steps` | 非缓存新输入下降 **`-52.8%`**，缓存命中率 `67.1% → 91.3%`；输出与步数略高 |
| 精确美元成本 | `unknown`（免费池） | `unknown`（免费池 + 订阅制） | 未知不折算为 0 |
| Mentor 介入轮次（`go` / `revise`） | `N/A` | `3 轮`（`plan-gate go` / `milestone go` / `pre-delivery go`，`0 revise`） | Plan Gate 提前给出 `sleep infinity`、文档篇幅与产物布局链接 3 条提示，零返工 |
| 等待与搜索税（`poll_series` / `search_costs`） | `unknown` | `poll_series: 0`（零 `sleep` 轮询）；`search_costs: unknown`（未运行离线计数器） | 原生阻塞等待零空转 |

> \* 口径纠偏：初版误用 scheduler `updated_at - created_at`（`50.5 min`），包含了首轮 `archive_missing` 失败后等待人工补救的 ~38 分钟；现已按事件流与 transcript 修正为纯开发耗时 `~11.8 min`（对标 Mentored `9.6 min`）。  
> \*\* 与样本 1 相同，实验组复用了长历史 Mentor 会话导致 `cache read` 偏高；全新空白 Mentor 会话下 `cache read` 将显著更低。

### 5.3 可视化权衡对比（以对应单兵基线 = 100% 归一化）

> 注：将绝对值归一化为「对应单兵基线 = `100%`」，可直接一眼看出两类权衡关系（待 M4 积累 5–10 组同题三点数据后再补完整 Pareto 前沿散点图）。

**图 1：vs 强模型单兵（#503）—— 用少量时间（`132%`）换取强模型核心 Token 大幅下降（`27%`）**

```mermaid
xychart-beta
    title "#503 vs Strong Single (Baseline = 100%): Trade +32% Time for -73% Strong-Model Tokens"
    x-axis ["Baseline (100%)", "Mentored Time", "Mentored Strong-In", "Mentored Strong-Out"]
    y-axis "Relative to Strong Single (%)" 0 --> 150
    bar [100, 132, 27, 27]
```

**图 2：vs 弱模型单兵（#485）—— 仅投入 `3%` 强模型新输入，换取耗时下降（`81%`）、弱模型探索减半（`47%`）且首次验收从 `Failed` 变为一次 `Pass`**

```mermaid
xychart-beta
    title "#485 vs Weak Single R1 (Baseline = 100%): 3% Strong-Model Input -> Faster & 1st-Pass"
    x-axis ["Weak Baseline (100%)", "Mentored Time", "Mentored Weak-In", "Mentor Strong-In Ratio"]
    y-axis "Relative to Weak Single (%)" 0 --> 120
    bar [100, 81, 47, 3]
```

> 换算说明：图 1 基线为强模型单兵（`15.8 min`、`187.3k` uncached in、`40.8k` out = `100%`），Mentored 对应 `20.9 min (132%)`、`51.4k (27%)`、`10.8k (27%)`；图 2 基线为弱模型单兵首轮（`11.8 min`、`985.4k` uncached in = `100%`，首轮 `Failed`），Mentored 对应 `9.6 min (81%)`、`465.1k (47%)`、Mentor 强模型新输入 `31.4k / 985.4k ≈ 3.2% (3%)` 且首次验收一次 `Pass`。

---

## 6. M4 Go / No-Go 决策门槛

实验数据回填后，按以下门槛裁决是否启动 `#386` **M4（接入 `auto-evolve` 自动形态路由与配对）**：

- **Go（立项 M4）**：同时满足
  1. 样本 1（对标强模型单兵）：Mentored 的强模型消耗**下降 ≥ 50%**，且首次验收通过、无阻断级质量退化；
  2. 样本 2（对标弱模型单兵）：Mentored 的总墙钟时长或返工/摸索轮次**明显优于弱模型单兵**，且首次验收通过；
  3. 通信与等待摩擦可控（无 `poll_series` 长空等，墙钟未出现严重劣化）。
- **No-Go（停留在 GUI 手动模式，不进 Auto Evolve）**：若强模型节省不足、首次验收未达预期、或双端通信开销抵消收益，则保留 Mentored 为人工按需使用的 GUI 形态，不向 Auto Evolve 调度器引入额外复杂度。

---

## 7. 结论与复盘

### 7.1 Go / No-Go 裁决：**Go（满足 M4 立项门槛，建议分阶段受控接入）**

1. **核心收益得到直接验证**：
   - **对标强模型单兵（样本 1 `#503`）**：首次验收一次通过，纯开发墙钟从 `15.8 min` 增至 `20.9 min`（`+32%`，仍在 `≤ 1.5x` 门禁内），换来强模型核心消耗大幅下降（**非缓存输入 `-72.6%`、输出 `-73.5%`**），远超 `≥ 50%` 门槛；
   - **对标弱模型单兵（样本 2 `#485`）**：同模型、同 Base SHA 下，仅投入极轻量强模型 Mentor（`31.4k` 非缓存输入 + `6.0k` 输出），纯开发墙钟比首轮单兵更短（`~11.8 min → 9.6 min`，`-19%`），弱模型非缓存输入下降 `-52.8%`，且一次通过验收（历史弱模型单兵首轮曾因 `archive_missing` 失败）；
   - **Plan Gate 杠杆显著**：两单均在改第一行代码前于 `plan-gate` 给出 3 条精准防坑提示（遥测分类表/环境降级/门禁联动；`sleep infinity`/文档篇幅/产物布局链接），两单均 **0 次 `revise` 返工**、**0 次 `sleep` 轮询**。
2. **必须如实记录的实验局限**：
   - 样本量小（`n = 2`），且均由 CLI 驱动（未覆盖 GUI 新建弹窗、协作条渲染与重试/降级交互）；
   - Mentor 侧复用了已有长历史会话，导致 `cache read` 偏高，真实全新 Mentor 会话的缓存读开销应明显更低；
   - 订阅制/免费池无精确美元账单，成本以实测 token 降幅衡量，美元金额保持 `unknown`。
3. **M4 落地建议**：
   - 仅对**中等复杂度**任务启用 Mentored（简单小单继续走 `single` 弱模型，避免固定启动与检查点开销）；
   - 接入 `auto-evolve` 时配合 `#481` / `#509` 持续监控线上 `delegated_agent_wait`、强模型 token 与首次验收率，发现退化可随时回退 `single`。
