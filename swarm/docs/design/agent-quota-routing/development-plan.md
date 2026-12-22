# 多 Agent 配额感知动态推荐与选定开发计划（v2 精简务实版）

> **状态**：设计草案与开发计划（Draft v2，经跨 Agent 评审收敛）。本文件仅用于架构评审与任务拆解，**不授权**任何部署、服务重启、自动切换线上 runtime 或迁移既有 Run。后续代码实现应在独立 Orca worktree 中分阶段推进。

---

## 1. 背景、目标与核心约束

### 1.1 问题背景

当前工作区同时配置了多种 Agent（如 `codex`、`agy` / Antigravity、`devin`、`codebuddy`、`pi`），各 Agent 及其不同模型通道的限流与计费形态差异很大：

- **订阅窗口型**：例如 `codex`（5h / 7d 窗口）、`agy`（共享 Google Code Assist 配额）、`devin`（免费 quota 额度）。
- **免费频控型**：例如 `codebuddy` 海外版免费 DeepSeek 通道，无积分消耗但有并发/频控限制。
- **积分/余额型**：例如 `codebuddy` 国内/海外积分模型、`pi` 下的 DeepSeek 官方积分通道。
- **跨 Agent 共享底层池**：例如 `pi` 下的反代通道与 `codebuddy` 海外版免费通道共用同一个上游频控池。

手工凭感觉选择新开 Agent 容易导致：
1. 撞上已限流/冷却的账号或共享频控池；
2. 快重置的周期额度未及时消耗而浪费；
3. 在免费频控或订阅窗口仍充裕时，误消耗了真金白银的积分/按量余额。

### 1.2 核心设计目标与克制原则

1. **先推荐（Advisory），再受控自动选定（Opt-in Auto）**：先以纵切 MVP 把只读推荐跑通，验证真实体感后再开放显式 `auto` 模式。
2. **两级解耦建模**：
   - 调度候选粒度为 **`Candidate = (agent, profile)`**，直接**引用** Orca 现有启动配置（[AgentsPane.tsx](../../../../orca/src/renderer/src/components/settings/AgentsPane.tsx) 与 `deliveryModels`），不另起一套平行启动配置。
   - 配额与频控建模在 **`QuotaPool (pool_id)`** 上，支持多个 Candidate 绑定到同一个共享池（多对一），统一计算并发与冷却。
3. **优先级边界清晰**：**手选模型 / 交付专用默认 / Swarm pin > 路由推荐**；推荐模块永远不阻塞手动选择（fail-open）。
4. **分层信号源，不做重型防御状态机**：
   - 支持 `live_quota`、`local_budget`、`cooldown_only`、`unknown` 四级信号，严守**“未知用量绝不记为 0”**；
   - 不做脆弱的 PTY 裸文本正则硬封池（防止终端日志/代码片段误触发封池）；
   - V1 并发统计采用“现有活跃终端按池计数 + 10 秒内存防连点预占”，不上重型 `launchToken` 分布式接管状态机；
   - 不为五家形式拉齐去逆向不稳定私有端点。
5. **公开仓库边界**：公开代码与文档仅包含通用 schema、算法与脱敏示例，不写入私有账号、内网反代地址、真实凭据或部署路径。

---

## 2. 仓库现状盘点与缺口矩阵

### 2.1 已有基础设施

| 层级 | 现有模块 | 已有能力 | 缺口 |
| --- | --- | --- | --- |
| Orca 启动与设置 | `orca/src/renderer/src/components/settings/AgentsPane.tsx`、`orca/src/shared/global-settings-types.ts`、`orca/src/renderer/src/lib/task-workbench/task-workbench-deliver-launch.ts` | 管理默认 Agent、命令/参数/环境及交付专用 `deliveryModels` | 缺少“候选 ↔ 共享池”映射与成本/任务档位策略 |
| Orca 实时限额 | `orca/src/main/rate-limits/`、`orca/src/shared/rate-limit-types.ts` | `codex` 完整 session/weekly 探针；`antigravity` 通过 `antigravity-usage-mirror.ts` 镜像 Gemini CLI 共享配额 | 无 `devin` / `codebuddy` / `pi` 接入；无共享 `pool_id` 抽象；Gemini/Antigravity 镜像需绑定同一共享池避免重复计额 |
| Orca 本机用量扫描 | `orca/src/main/pi-usage/pi-usage-provider.ts`、`orca/src/main/usage/`、`orca/src/main/ai-vault/` | `pi` 可按 turn 归因模型与成本（区分 `provider` / `estimated` / `unknown`） | `codebuddy` / `devin` 的 AI Vault 解析不宜直接当计费账本；`pi` 尚无软预算映射 |
| Swarm Worker 白名单 | `swarm/coordinator_worker_profiles.py`、`swarm/worker-model-profiles.json` | 已审核 `(model -> agent)` 固定映射与 SHA256 pin | 仅在 P3 之后考虑只读建议或派发前固化，不破坏现有 pin 协议 |

### 2.2 五类 Agent 信号源规划矩阵

| 示例 Candidate `(agent, profile)` | 池类型 (`kind`) | 成本层级 (`costTier`) | 首版信号来源 | 后续可选升级 |
| --- | --- | --- | --- | --- |
| `codex / default` | `window` | `subscription` | `live_quota`（复用 `RateLimitService` 缓存）+ 池并发 | — |
| `antigravity / default` | `window` | `subscription` | 有 Gemini 登录态时 `live_quota`（与 Gemini 共享同一 `poolId`），否则 `cooldown_only` + 并发 | 独立官方配额查询（若有） |
| `devin / free` | `window` | `subscription` | `cooldown_only` + 池并发 | 官方 CLI/API 剩余 quota 探针（若稳定） |
| `codebuddy / intl-free-ds` + `pi / proxy-codebuddy-intl` | `rate_limit_only`（**共享同一 `poolId`**） | `free` | 共享池并发 + 手动/结构化冷却 | 结构化 429 / `Retry-After` 接入 |
| `codebuddy / credits`、`pi / deepseek-official` | `credits` | `credits` | `pi` 接本地 `local_budget` 软预算；其余 `cooldown_only` + 并发 | 官方余额 API（可选） |

---

## 3. 核心领域模型（Schema 设计）

共享类型落在 `orca/src/shared/agent-quota-routing-types.ts`，保持精简，不重复定义启动命令与环境变量。

### 3.1 静态配置：池与候选映射（存用户数据目录，仓库仅留脱敏样例）

```ts
export type QuotaPoolKind = 'window' | 'rate_limit_only' | 'credits'
export type QuotaCostTier = 'free' | 'subscription' | 'credits'
export type TaskTier = 'light' | 'standard' | 'heavy'

export type QuotaPoolConfig = {
  /** 显式命名区分不同账号/渠道（如 codex_primary、codebuddy_intl_free_ds、deepseek_official） */
  poolId: string
  label: string
  kind: QuotaPoolKind
  costTier: QuotaCostTier
  maxConcurrency: number
  /** 发生可信限流且无 Retry-After 时的默认冷却秒数（如 120） */
  defaultCooldownSec: number
  /** 可选：关联现有 RateLimitService 的 provider，并记录 runtime 避免 host/wsl 串读 */
  rateLimitSource?: {
    provider: 'codex' | 'antigravity' | 'gemini' | 'claude' | 'cursor' | 'grok' | 'kimi' | 'opencode-go' | 'zcode'
    runtime?: 'host' | 'wsl'
    bucket?: string
  }
  /** 可选：本地软预算。`maxTokens` 是 admission 判定的策略上限（分母），建议按套餐量级或明确策略设定；本地 usage 统计仅用于事后校准上限是否合理，不作为配置生成输入。 */
  softBudget?: {
    window: 'daily' | 'weekly' | 'monthly'
    usageProvider: 'pi' | 'devin' | 'codebuddy' | 'trae'
    modelFilter?: string
    maxTokens?: number
    maxCostUsd?: number
  }
}

export type AgentCandidateConfig = {
  /** 例如 "codex:default"、"pi:proxy-codebuddy-intl" */
  candidateId: string
  agent: string
  /** 引用现有启动配置/模型标识，不在此重复定义 command/env */
  profile: string
  poolId: string
  enabled: boolean
  /** 硬能力门槛：仅允许承接列表内的任务档位（防止弱模型被免费加分顶上 heavy 任务） */
  allowedTaskTiers: TaskTier[]
  /** 合法档位内的亲和分（0–100） */
  taskAffinity: Partial<Record<TaskTier, number>>
  capabilities?: string[]
}
```

### 3.2 运行时状态：池快照

```ts
export type PoolObservationSource = 'live_quota' | 'local_budget' | 'cooldown_only' | 'unknown'

export type PoolWindowObservation = {
  /** 0–100，已用比例 */
  usedPercent: number
  windowMinutes: number
  resetsAt: number | null
}

export type PoolRuntimeSnapshot = {
  poolId: string
  observedAt: number
  source: PoolObservationSource
  isStale: boolean
  primaryWindow: PoolWindowObservation | null
  secondaryWindow: PoolWindowObservation | null
  /** 本地软预算已用比例（0–100+）；未启用或无数据时为 null，绝不记为 0 */
  localBudgetUsedPercent: number | null
  /** 当前池内活跃终端数 + 10 秒短时预占数 */
  activeInFlight: number
  /** 冷却截止时间戳（Unix ms），null 表示未冷却；支持手动一键清除 */
  cooldownUntil: number | null
  cooldownReason: string | null
  recentErrorCount: number
}
```

### 3.3 决策输出：可审计快照

```ts
export type CandidateSkipReason =
  | 'disabled'
  | 'pool_missing'
  | 'task_tier_unsupported'
  | 'capability_mismatch'
  | 'pool_cooldown'
  | 'pool_concurrency_full'
  | 'pool_exhausted'
  | 'unknown_disallowed_in_auto'

export type CandidateScoreBreakdown = {
  costTierScore: number
  headroomScore: number
  resetUrgencyBonus: number
  taskAffinityScore: number
  inFlightPenalty: number
  softBudgetOverrunPenalty: number
  healthPenalty: number
  uncertaintyPenalty: number
  totalScore: number
  /** 量化后的整数分，用于可传递的确定性排序 */
  quantizedScore: number
}

export type RankedCandidate = {
  candidateId: string
  agent: string
  profile: string
  poolId: string
  eligible: boolean
  skipReasons: CandidateSkipReason[]
  breakdown: CandidateScoreBreakdown | null
  summary: string
}

export type RoutingDecisionSnapshot = {
  schemaVersion: 1
  decisionId: string
  decidedAt: number
  mode: 'advisory' | 'auto'
  taskTier: TaskTier
  requiredCapabilities: string[]
  selectedCandidateId: string | null
  rankedCandidates: RankedCandidate[]
  poolSnapshots: Record<string, PoolRuntimeSnapshot>
}
```

---

## 4. 动态推荐与选定算法设计（已修复 v1 逻辑缺陷）

纯函数实现，无同步 IO，微秒级完成计算（端到端含 IPC 目标 `< 50ms`）。

### 4.1 第一层：硬过滤（Eligibility Gate）

按顺序检查，记录所有命中的 `skipReasons`：

1. `candidate.enabled === false` → `disabled`。
2. `pool` 不存在 → `pool_missing`。
3. `!candidate.allowedTaskTiers.includes(taskTier)` → `task_tier_unsupported`（直接拦住弱模型承接 `heavy` 任务）。
4. `requiredCapabilities` 未被全覆盖 → `capability_mismatch`。
5. `snapshot.cooldownUntil !== null && snapshot.cooldownUntil > now` → `pool_cooldown`。
6. `snapshot.activeInFlight >= pool.maxConcurrency` → `pool_concurrency_full`。
7. **仅新鲜的实时窗口**触发硬耗尽：`!snapshot.isStale && (primaryWindow?.usedPercent >= 98 || secondaryWindow?.usedPercent >= 99)` → `pool_exhausted`（过期缓存和本地软预算不判硬耗尽）。
8. 若 `mode === 'auto'` 且 `allowUnknownInAuto === false` 且 `snapshot.source === 'unknown'` → `unknown_disallowed_in_auto`（`advisory` 模式仍展示并标注“额度未知”）。

### 4.2 第二层：可解释打分（Scoring）

对所有 `eligible === true` 的候选计算总分：

```text
totalScore =
    costTierScore
  + headroomScore
  + resetUrgencyBonus
  + taskAffinityScore
  - inFlightPenalty
  - softBudgetOverrunPenalty
  - healthPenalty
  - uncertaintyPenalty
```

各项口径（已消除并发重复扣分）：

1. **`costTierScore`**：`free` `+30` / `subscription` `+20` / `credits` `+5`。
2. **`headroomScore`（0–35 分）**：
   - `window`（有实时窗口）：`35 * (1 - max(primaryUsed, secondaryUsed) / 100)`；
   - `credits`（有本地软预算）：`35 * max(0, 1 - localBudgetUsedPercent / 100)`；
   - `rate_limit_only`：固定基础可用分 `25`（并发拥挤统一由下方 `inFlightPenalty` 扣减，**不再重复扣分**）；
   - 无容量数据（`cooldown_only` / `unknown`）：保守中位 `15`（绝不当作满分 `35`）。
3. **`resetUrgencyBonus`（0–15 分，仅 `window` 池）**：
   - 初版按 `15 * remaining * elapsedRatio` 线性计算；针对 `5h` / `1d` / `7d` 周期差异、消费滞后度、双窗口瓶颈约束与摘要错位问题的改造方案见 [reset-urgency-redesign.md](./reset-urgency-redesign.md)。
4. **`taskAffinityScore`（0–25 分）**：`25 * ((candidate.taskAffinity[taskTier] ?? 50) / 100)`。
5. **`inFlightPenalty`（0–25 分，全池统一扣并发）**：`25 * (activeInFlight / maxConcurrency)`。
6. **`softBudgetOverrunPenalty`（0–30 分）**：当 `localBudgetUsedPercent >= 100` 时施加 `-30` 强降权并在 `summary` 中标出“已达本地软预算”，但不硬封死。
7. **`healthPenalty`（0–20 分）**：`min(20, recentErrorCount * 5)`。
8. **`uncertaintyPenalty`（0–12 分）**：
   - `live_quota` 新鲜 `0` / stale `4`；
   - `local_budget` `3`；
   - `cooldown_only` `6`；
   - `unknown` `12`。

### 4.3 可传递的确定性排序

先计算 `quantizedScore = Math.round(totalScore)`，严格按以下元组排序（保证完全满足传递性与确定性）：
1. `quantizedScore` 降序；
2. `activeInFlight` 升序；
3. 观测可信度降序（`live_quota > local_budget > cooldown_only > unknown`）；
4. `candidateId` 字典序升序。

---

## 5. 分阶段开发计划（纵切 MVP 优先）

### Phase 0：数据契约与共享池配置（0.5 天）

- **交付物**：
  - `orca/src/shared/agent-quota-routing-types.ts`；
  - `orca/src/main/quota-routing/routing-config.ts`（读取用户数据目录下的路由配置 JSON 并做静态校验，不重复定义启动参数）；
  - `orca/src/main/quota-routing/default-routing-config.example.json`（脱敏示例，展示共享频控池、订阅窗口池、积分池）。
- **测试**：`routing-config.test.ts`（合法共享池、悬空 `poolId` 拒绝、非法并发上限拒绝）。

### Phase 1：纵切 Advisory MVP（现有配额缓存 + 轻量并发 + Ranker + CLI，1.5 天）

- **目标**：最快拿到真实可用的推荐结果。
- **交付物**：
  - `orca/src/shared/agent-quota-ranker.ts`（纯函数实现 §4 全部规则与人读摘要）；
  - `orca/src/main/quota-routing/pool-state-aggregator.ts`：
    - 只读消费现有 `RateLimitService` 内存缓存（不触发同步远程请求）；
    - 按现有活跃终端列表统计各 `poolId` 并发 + 10 秒内存 TTL 预占计数；
    - 维护内存级 `cooldownUntil` 表（支持手动设置/清除冷却）。
  - 只读 IPC / CLI：`orca agent recommend [--task-tier light|standard|heavy] [--json]`，输出推荐排序、池状态与一行理由。
- **测试**：
  - `agent-quota-ranker.test.ts`（免费池优先于积分池、共享池冷却联动、`heavy` 过滤弱模型、快重置窗口优先、并发不重复扣分、量化排序传递性、未知不记 0）；
  - `pool-state-aggregator.test.ts`（共享池并发累加、10 秒预占过期、手动冷却/清除）。

### Phase 2：Orca 单个新建 Agent UI 入口 + Pi 本地软预算（1.5–2 天）

- **目标**：在日常操作入口看到推荐，并补齐可信的 `pi` 本地软预算。
- **交付物**：
  - 在 Orca 新开 Agent/终端选择器顶部展示推荐候选与一行原因（悬停展开池状态/冷却倒计时），冷却或满并发项灰显但不阻止手动强选；打开选择器延迟 `< 50ms` 且 fail-open。
  - 接入 `pi-usage-provider.ts` 缓存为 `pi` 积分池提供 `localBudgetUsedPercent`（保留 `provider` / `estimated` / `unknown` 来源，无数据时返回 `null`）。
  - 设置页提供轻量配置入口与一键清除冷却按钮。

### Phase 3：受控自动选定（Opt-in Auto）与增量信号升级（按需推进）

- **交付物**：
  1. 显式开启 `--agent auto` / UI 开关：仅在非 `unknown` 的合格池中选定，写入 10 秒预占并落盘 `RoutingDecisionSnapshot`；无合格项时退回提示用户手选。
  2. **结构化错误冷却**：仅对能归池、可去重的结构化 429/限流事件写入 `cooldownUntil`（优先 `Retry-After`，缺失时 120s 指数退避至 600s）；不做裸 PTY 文本硬封池。
  3. **Swarm 侧集成（最后）**：在 `swarm/coordinator_launch.py` 提供只读推荐或派发前固化为标准 `worker-request.json` + SHA256 pin，运行期绝不热切。
  4. **上游探针增量升级（独立子任务）**：若后续确认 `devin` / `codebuddy` / `antigravity` 有稳定的官方配额查询接口，直接挂到 `RateLimitService` 并绑定对应 `poolId` 即可。

---

## 6. 测试与验收

- **Orca（vitest，分批 `--maxWorkers=2`）**：
  ```bash
  cd orca && node node_modules/vitest/vitest.mjs run --config config/vitest.config.ts \
    src/shared/agent-quota-ranker.test.ts \
    src/main/quota-routing/
  ```
- **Swarm（仅 P3 触及 `swarm/` 时）**：`tests/run_blast.sh --range main`。
- **体感验收**：Phase 1–2 上线后在 5 Agent 日常工作流中以纯 `advisory` 跑 3–5 天，核对 Top-1 推荐与人工选择的吻合度，微调 `allowedTaskTiers` 与 `taskAffinity` 后再开启 `auto`。
