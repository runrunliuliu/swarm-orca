# Mentored 模式 M3 同题对照度量记录（Tech Report 草案）

状态：**样本 1（#503）已实测回填，样本 2（#485）待测**。  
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
| **历史单兵墙钟耗时** | `~20.6 min`（已验证通过验收） | `~50.5 min`（已验证通过验收） |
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
| 总墙钟时长 | `20.6 min` | **`20.9 min`** | 基本持平（`+1.5%`），无通信拖慢 |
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

| 指标 | 弱模型单兵（历史基线） | Mentored 实验组（待测） | Delta / 观察 |
| --- | --- | --- | --- |
| 首次验收是否通过 | `pass` | _pending_ | — |
| 总墙钟时长 | `50.5 min` | _pending_ | — |
| 强模型消耗（token / 回合） | `N/A` | _pending_（仅 Mentor 侧） | — |
| 弱模型消耗（token / 回合） | _待从私有 transcript 回填_ | _pending_（仅 Worker 侧） | — |
| Mentor 介入轮次（`go` / `revise`） | `N/A` | _pending_ | — |
| 等待与搜索税（`poll_series` / `search_costs`） | _待从 `#481`/`#496` 回填_ | _pending_ | — |

---

## 6. M4 Go / No-Go 决策门槛

实验数据回填后，按以下门槛裁决是否启动 `#386` **M4（接入 `auto-evolve` 自动形态路由与配对）**：

- **Go（立项 M4）**：同时满足
  1. 样本 1（对标强模型单兵）：Mentored 的强模型消耗**下降 ≥ 50%**，且首次验收通过、无阻断级质量退化；
  2. 样本 2（对标弱模型单兵）：Mentored 的总墙钟时长或返工/摸索轮次**明显优于弱模型单兵**，且首次验收通过；
  3. 通信与等待摩擦可控（无 `poll_series` 长空等，墙钟未出现严重劣化）。
- **No-Go（停留在 GUI 手动模式，不进 Auto Evolve）**：若强模型节省不足、首次验收未达预期、或双端通信开销抵消收益，则保留 Mentored 为人工按需使用的 GUI 形态，不向 Auto Evolve 调度器引入额外复杂度。

---

## 7. 结论与复盘（待实验后填写）

_pending（待 `#517` 合入重装并完成两组实验回填）。_
