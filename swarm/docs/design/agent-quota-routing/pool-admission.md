# Pool Admission 配置说明（`agent-quota-routing.json`）

> 面向操作者的配置说明：auto-evolve 自动放行（`mode: "auto"`）要求每个
> QuotaPool 显式声明 admission 规则；未配置的 pool 对 auto 请求 fail-closed。
> 本文说明规则形态、加载时机与常见坑。代码依据：
> `orca/src/main/quota-routing/pool-admission.ts`（判定）、
> `pool-config-validation.ts`（schema 校验）、
> `pool-state-aggregator.ts`（快照装配）、
> `orca/src/shared/agent-quota-routing-types.ts`（类型契约）。

## 1. 配置文件与生效范围

- 位置：Orca **userData 目录**下的 `agent-quota-routing.json`
  （macOS 为 `~/Library/Application Support/orca/`）。该文件是操作者手维护的
  私有配置，不进公开仓库；仓库内只有脱敏样例
  `orca/src/main/quota-routing/default-routing-config.example.json`。
- 读取方：主进程 `AgentQuotaRoutingService`。admission 只影响
  **auto 模式**（auto-evolve 补位、`agent.quota.recommend` 的 `mode:"auto"`）；
  advisory 排序不受 admission 约束。
- 加载时机：服务启动时读一次；之后只有三条路径会重读——
  Quota Routing 页面的 **Reload** 按钮（IPC `quotaRouting:reloadConfig`）、
  `agent.quota.launchOutcome` RPC、以及 auto-evolve claim 路径
  （`takeAutoEvolveRecommendation`）。**普通 `agent.quota.recommend` 轮询
  不重读文件**，改完 JSON 后要主动触发一次 reload 或等下一次 launch/重启，
  否则 host 仍按旧 cached config 出 verdict。

## 2. 语义：为什么不配就是阻塞

- host 只在 `pool.admission` 存在时才给该 pool 的快照写 `admission` verdict
  （`pool-state-aggregator.ts`：`if (pool.admission) snapshot.admission = ...`）。
- swarm 侧 `auto_evolve_plan._candidate_reasons` / `auto_evolve_scheduler._window_reasons`
  对缺 verdict 的 pool 一律记 `admission_unverified` → 候选不可准入，
  stop 挂 pool 级。这是刻意的 fail-closed：auto launch 无法在无规则的池上
  证明配额安全。
- 反向地，配置再生（rediscovery）由 `preservePoolAdmission` 保护：
  重新生成池列表时**保留**已有 `admission`/`softBudget`，已配置 pool 丢
  admission 会直接拒绝；但生成器本身只为它创建的 pool 写默认 admission，
  其余 pool 的规则只能手工补。

## 3. 两种规则（互斥，config 层校验）

一个 pool 只能带一种规则；两者同配会被校验拒绝（快照要么 live-quota
窗口、要么 local-budget，不可能同时满足）。

### 3.1 `admission.windows` —— live_quota 窗口池

适用于 `kind: "window"`、信号源为 `live_quota` 的池（codex、antigravity、
devin_code_plan 等订阅窗口）。每条规则按 **`windowMinutes` 精确匹配**观测
窗口（不是 primary/secondary 槽位）：

```json
"admission": {
  "windows": [
    { "windowMinutes": 300,  "userReservePercent": 20, "taskBufferPercent": 10, "inFlightTaskPercent": 5 },
    { "windowMinutes": 10080, "userReservePercent": 20, "taskBufferPercent": 10, "inFlightTaskPercent": 5 }
  ]
}
```

判定：对**每一条**规则，`remaining >= userReservePercent + taskBufferPercent
+ activeInFlight × inFlightTaskPercent`；任一不满足 → `held`。

- `windowMinutes` 必须与 provider 实际上报的窗口分钟数一致，否则该条规则
  记 `window_missing` → held。**不要凭猜测多写规则**：写了观测不到的
  windowMinutes 等于永久阻塞；只覆盖确认过的窗口即可（未覆盖的观测窗口
  不参与 admission）。
- 常见窗口：codex/antigravity 为 300（5h）+ 10080（7d）；devin_code_plan
  为 1440（1d）+ 10080。以 `agent-quota-window-cache.json` 或 ledger
  snapshot 事件里的实测值为准。
- `inFlightTaskPercent` 缺省回落到 `taskBufferPercent`。

### 3.2 `admission.softBudget` —— rate_limit_only / credits 池

适用于没有真实百分比窗口、信号源为 `local_budget` 的池（积分、软预算、
免费频控）。**前提是该 pool 已配置 `softBudget`**（`window` /
`usageProvider` / `maxTokens` 或 `maxCostUsd`）；没有 pool 预算时 verdict
恒为 `quota_unobserved` → 永不 admit。

```json
"softBudget": { "window": "monthly", "usageProvider": "devin", "maxTokens": 200000000 },
"admission": { "softBudget": { "maxUsedPercent": 90, "inFlightTaskPercent": 5 } }
```

判定：`localBudgetUsedPercent + 在途估算 >= maxUsedPercent` → `held`；
用量读数缺失或非有限值同样 held（"未知用量绝不记为 0"）。

### 3.3 `admission.manualActivityPolicy` —— 人工活动策略（issue #596）

两个规则分支都可携带的可选字段，取值 `'hold' | 'allow_parallel'`，
**缺省等价于 `'hold'`**，旧配置无需改动：

```json
"admission": {
  "windows": [ ... ],
  "manualActivityPolicy": "allow_parallel"
}
```

- `'hold'`（默认）：维持原有行为——`manual_activity` /
  `manual_cooldown` / `activity_unverified` 三类 hold 照常生效，
  适合夜间无人值守。
- `'allow_parallel'`（人机并行）：跳过**仅**人工活动与活动证据两类
  hold；配额新鲜度、归因校验、`windows` 预留线
  （`userReservePercent + taskBufferPercent + activeInFlight ×
  inFlightTaskPercent`）、`softBudget` 上限与 `maxConcurrency`
  并发门**保持不变**，继续作为并行时的真实配额护栏。

该字段随 `admission` 整体被 `preservePoolAdmission` 在配置再生时保留。

**UI 开关**：Quota Routing 页面上，凡配置了 `admission` 的 PoolCard
在 Cool down 按钮旁显示「Human + auto parallel」开关；点击经
`quotaRouting:setPoolManualActivityPolicy` IPC 把
`manualActivityPolicy` 原子写回 `agent-quota-routing.json`
（tmp+rename，校验失败不写盘）并立即 `reloadConfig()` 生效、跨重启
持久化。未配置 `admission` 的池不显示开关；服务端同样拒绝对这类池
写入，避免制造半配置状态。卡片同时渲染 `snapshot.admission` 的 held
原因（`Auto admission held · <reason>`），切到 `allow_parallel` 后
人工相关 hold 立即消失。

## 4. 与 activity evidence 的关系

admission 只是配额门之一。同一 verdict 还要求**人工活动证据**
（`activity_unverified` / `manual_activity` held）：pool 必须能把在途终端
归因到候选模型（`observationIsAttributed`），且操作者标记的 manual
activity 会 hold 到解除——除非该池声明
`admission.manualActivityPolicy: "allow_parallel"`（§3.3），此时人工
活动与冷却不再锁池，但配额与并发门依旧。窗口池还要求 `live_quota`
观测新鲜（`AUTO_LIVE_QUOTA_MAX_SNAPSHOT_AGE_MS` = 4min）且已归因。

## 5. 运维速查

| 现象（snapshot/stops 里的 code） | 含义 | 处理 |
| --- | --- | --- |
| `admission_unverified` | pool 无 `admission` 配置，或 verdict 非 admitted/held 之外状态 | 按本文补规则 |
| `window_missing` | `admission.windows` 的 windowMinutes 与观测不符 | 按实测窗口修正 |
| `quota_unobserved` | softBudget 池缺 `pool.softBudget` 或用量读数缺失 | 补 softBudget / 查 usage provider |
| `activity_unverified` / `manual_activity` | 缺人工活动证据或被手动 hold | 查归因与 manual cooldown；白天人机并行可在 Quota Routing 页把该池切到 `allow_parallel`（§3.3） |
| `window_insufficient` / softBudget 超限 | 配额真实不足 | 属正常节流，等窗口重置 |

排错入口：Center snapshot 的 `health.projects[].pools[poolId].admission`
直接给出每池 verdict（`admitted` / `held` + reason + detail）；ledger 里
quota-blocked attempt 的 `snapshot` 事件保存了当时的归一化快照。
