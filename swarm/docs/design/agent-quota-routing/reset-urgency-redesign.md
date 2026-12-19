# Reset Urgency Bonus 算法改造设计方案

## Advisory 优先级与已有配置（#270）

先执行原准入规则，再按池决策。仅 advisory 模式把 P0 Rescue 排到原评分之前；
多个 P0 先比触发窗口的重置时间，越早越优先，时间相同才按原排序。P1 Accelerate
表示原紧迫度加分为正，P2 Normal 表示其余情况，两者之间仍只按原规则比较。
不会额外加分、创建任务或自动切换 Agent。

P0 只接受新鲜的 `live_quota`：各窗口都须有独立可证、距今不到 30 分钟的观测时间和未来重置时间。
有效余量为各窗口剩余百分比的最小值。1d、7d 窗口分别在最后 240（4h）、1440（24h）分钟内且
有效余量至少为 25%、20% 时触发（#285 将 1d/7d 从 60/120 分钟放宽，消除长周期临期夹心盲区；
各档 `minutes/windowMinutes` 均严格小于对应最低余量，自动满足正滞后度）。5h 等短周期窗口不触发
P0，只参与常规评分：短窗限制的是突发吞吐，抢救它仍会消耗长周期总额度，且按最早重置排序会结构性压过
1d/7d。Devin 必须同时有日、周窗口；只有周 banner、缺少逐窗时间的旧缓存和本地预算仍按原规则评分。
重置或过期后重新判断，不继承 P0。

已知缺口（follow-up）：Claude 的 statusline 可能只带一个窗口，合并时另一个沿用旧值却刷新
`updatedAt`，而 `RateLimitWindow` 至今没有逐窗口观测时间。因此一次只有 5h 的更新可能把
40 分钟前的 7d 观测当作新鲜并触发 P0。修法是在合并点保留被沿用窗口自己的观测时间
（`RateLimitWindow.observedAt`），并在读取时优先使用它；这需要改 rate-limits 合并路径，
不在本 issue 范围内。

### 终端观测暂不触发 P0（follow-up）

Devin 的日/周窗口目前来自被动解析终端输出（`ingestTerminalOutput`）。这条路径不携带
PTY 归属，同一段译文里的两行可以来自不同终端，因此快照被标记为
`observationIsAttributed: false`，只能参与常规评分，不会升为 P0。

也就是说：**当前版本 Devin 终端观测不可能产生 P0**，P0 只能来自带归属的 provider 快照。
这是刻意的保守取舍，不是遗漏。要放开，需要先做 PTY 归属：

1. 在 `main/ipc/pty/delivery/payload.ts` 把 `ptyId` 传入 `ingestTerminalOutput`，
   由主进程把 PTY 解析到 `agentIdentity`；
2. 只把匹配到的 Devin 池写进缓存，不再向所有启用 Devin 池 fan-out；
3. 归属成立时不再写 `observationIsAttributed: false`。

新生成的配置按独立的 Flash、Mini、Lite 标记设置偏好，不再因 Gemini 名字中含有 `mini`
而将其适配分设为与 Flash 相同。此调整不扩展 Heavy 或 Review 准入。已有配置不会自动改写。
如两个候选同分，在 Quota Routing 页查看 `agent-quota-routing.json` 的路径，找到
`candidates` 下相应的 `candidateId`，仅修改各自的 `taskAffinity`，例如：

| candidateId | taskAffinity |
| --- | --- |
| `devin:gemini-4-neon` | `{"light":75,"standard":85}` |
| `devin:deepseek-v4.1-flash` | `{"light":82,"standard":78}` |

保留 `poolId`、`allowedTaskTiers` 和 `capabilities`。保存后在该页点 **Reload**，
切换 Standard / Light，在候选列表中比较同池顺序。这里的数值是可调偏好，不是能力实测；
改动适配分会影响所有读取此配置的评分模式，P0 优先级本身不影响 auto。

## 1. 背景与现状问题

当前 Agent 推荐排序中的重置紧迫加分（`resetUrgencyBonus`）实现在 `orca/src/shared/agent-quota-pool-score.ts`
（#270 起从 `agent-quota-ranker.ts` 按体积预算拆出）：

```ts
// 单窗口：只要 remaining > 0.1，按已过比例线性给 0~15 分
const elapsedRatio = clamp(1 - timeLeftMs / windowMs, 0, 1)
return 15 * remaining * elapsedRatio

// 双窗口：直接取两者最大值
const resetUrgencyBonus = Math.max(
  computeWindowResetUrgencyBonus(snapshot.primaryWindow, now),
  computeWindowResetUrgencyBonus(snapshot.secondaryWindow, now)
)
```

随着接入的 Provider 覆盖多种窗口周期——短周期（`1h` / `5h`，如 Codex、Claude、Antigravity、Gemini）、日周期（`1d`，如 Devin daily）与长周期（`7d` / `30d`，如 Codex、Claude、Devin、Antigravity、Grok、Cursor），该公式暴露出四个明显问题：

1. **抹平了 `5h` / `1d` / `7d`（及 `30d`）的绝对时间与额度价值差异**
   - `7d` 窗口还剩 `1.4 天`（`elapsedRatio = 0.8`）与 `5h` 窗口还剩 `1 小时`（`elapsedRatio = 0.8`）在相同余量下得分完全一致。
   - `7d` 窗口还剩 `12 小时`（剩 80% → `+11.1` 分）反而远高于 `5h` 窗口还剩 `2.5 小时`（剩 80% → `+6.0` 分）。
   - 从订阅浪费成本看，`5h` 单次体量小、每天多次重置，适合用于打破平局；`7d` 单周期体量大，临近重置大量闲置时才值得强倾斜。
2. **全程线性给分，缺乏尾段紧迫感，且不看消费节奏**
   - `7d` 窗口才过 `2 天`（还剩 `5 天`），空池即可白拿 `15 * 1.0 * (2/7) = +4.29` 分；过 `3.5 天` 拿 `+7.5` 分，长期压过刚刷新的短周期池。
   - 即便消费速度已快于时间进度（例如 `7d` 过半但已用 70%），仍会拿到正加分，反而在催促消耗本就偏紧的池子。
3. **`Math.max(primary, secondary)` 忽略双窗口瓶颈约束**
   - 当 `5h` 剩 90% 且 30 分钟后重置、但 `7d` 已用 90%（只剩 10%）时，实际可用余量已被 `7d` 卡死，却仍按 `5h` 给出 `+12.15` 分。
   - 当 `5h` 已用 95%（几乎跑不动）、`7d` 剩 70% 且快重置时，也会按 `7d` 虚高加分。
4. **摘要展示与实际触发加分的窗口错位**
   - `buildEligibleSummary` 仅读取 `snapshot.primaryWindow.resetsAt`。当加分实际来自 `secondaryWindow`（如 `7d`）时，摘要要么缺失 `resets in ...`，要么错误显示 `primaryWindow`（`5h`）的倒计时。

---

## 2. 新算法设计：滞后度 × 尾段紧迫曲线 × 周期权重 + 瓶颈封顶

目标：保留纯函数、零硬编码悬崖跳变、总分仍落在 `0–15` 区间（不破坏现有 `costTier 30 / headroom 35 / resetUrgency 15 / taskAffinity 25` 权重平衡），同时准确区分 `5h` / `1d` / `7d` 与双窗口约束。

### 2.1 有效可用余量（瓶颈封顶）

首先收集当前未过期的活跃窗口（`w !== null && (w.resetsAt === null || w.resetsAt > now)`）：

```ts
const effectiveRemaining = activeWindows.length > 0
  ? Math.min(...activeWindows.map((w) => clamp(1 - w.usedPercent / 100, 0, 1)))
  : 0
```

若 `effectiveRemaining <= 0.1`，说明池子已逼近任一窗口的上限，直接返回 `0`（不给重置紧迫加分）。

### 2.2 按窗口周期分档的权重上限

根据 `windowMinutes` 划分三档上限 `maxWindowBonus(windowMinutes)`：

| 周期档位 | `windowMinutes` 范围 | 典型窗口 | 分值上限 | 语义定位 |
| --- | --- | --- | --- | --- |
| 短周期 | `<= 360`（≤ 6h） | `1h`、`5h` | **6 分** | 临近重置时顺手消耗、打破平局，不压过快浪费的周额度 |
| 日周期 | `361 – 2160`（6h – 36h） | `1d`（`1440m`） | **10 分** | 当天尾段大量闲置时明显倾斜 |
| 长周期 | `> 2160`（> 36h） | `7d`（`10080m`）、`30d` | **15 分** | 订阅费大头，周期末大量闲置时强力倾斜 |

### 2.3 单窗口打分公式

对单个活跃且具备有效重置时间（`resetsAt !== null && resetsAt > now && windowMinutes > 0`）的窗口：

```ts
const windowMs = window.windowMinutes * 60_000
const timeLeftRatio = clamp((window.resetsAt - now) / windowMs, 0, 1)
const elapsedRatio = 1 - timeLeftRatio
const windowRemaining = clamp(1 - window.usedPercent / 100, 0, 1)

// 1. 滞后度：仅当“剩余额度比例 > 剩余时间比例”（等价于 elapsedRatio > usedRatio）时存在浪费风险
const lag = Math.max(0, windowRemaining - timeLeftRatio)

// 2. 受真实可用余量封顶，防止被另一窗口卡死时虚高
const actionableLag = Math.min(lag, effectiveRemaining)

// 3. 尾段平滑紧迫曲线（elapsedRatio^2）：前半程近 0，尾段自然抬升、无悬崖跳变
const bonus = maxWindowBonus(window.windowMinutes) * actionableLag * elapsedRatio * elapsedRatio
```

### 2.4 双窗口聚合与胜出窗口记录

分别计算 `primaryWindow` 与 `secondaryWindow` 的加分，取得分更高者作为 `resetUrgencyBonus`，并记录对应的**胜出窗口**（`urgencyWindow`）：

- 若两者得分均为 `0`，则 `urgencyWindow = null`。
- 若得分相同且均大于 `0`，优先取距离重置更近（`resetsAt` 更小）的窗口。

### 2.5 典型场景新旧分数对照

| 场景 | 旧算法 | 新算法 | 预期效果 |
| --- | --- | --- | --- |
| `7d` 刚过 2 天（剩 5 天），`0%` 已用 | `+4.29` | **`+0.35`** | 不再提前 5 天误加高分 |
| `7d` 剩 1 天，`20%` 已用（剩 80%） | `+10.29` | **`+7.24`**（剩 12h 时 **`+9.42`**） | 周期末大量闲置时强力倾斜 |
| `7d` 剩 1 天，`85%` 已用（剩 15%） | `+1.93` | **`+0.08`** | 消费与时间匹配，不误催 |
| `1d` 剩 4 小时，`20%` 已用（剩 80%） | `+10.00` | **`+4.40`** | 优先于满血长周期池，低于快作废的 `7d` |
| `5h` 剩 30 分钟，`20%` 已用（`7d` 充裕） | `+10.80` | **`+3.40`** | 足以打破平局，但不压过快作废的 `7d` |
| `5h` 剩 30 分钟，剩 80%，但 `7d` 只剩 15% | `+10.80` | **`+0.73`** | 被 `7d` 瓶颈有效压住 |
| `5h` 过半（剩 2.5h），`70%` 已用（超前消费） | `+2.25` | **`0.00`** | 超前消费不再倒给紧迫加分 |

> 注：表中分数是未取整的 `resetUrgencyBonus`；总分经 `Math.round` 量化后，小额加分只在双方总分分位接近时影响胜负。典型同分局面（如双方 affinity 80、其余分量相同）下 `7d` 早期的 `+0.35` 与刚重置满血池同入 75 分、由 candidateId 决胜；但当双方分位跨过 `.5` 取整边界时（如 affinity 85：满血池 76.25→76、`7d` 早期池 76.60→77），`+0.35` 仍会翻转排序。因此"早期不压过"的验收口径是**显著减弱**（旧算法 `+4.29` → 新算法 `+0.35`），而非严格不可能翻转；要严格不压过需另设规则（如小额 bonus 不参与排序），不在本方案内。

---

## 3. 摘要与展示对齐

`buildEligibleSummary` 改为读取实际贡献加分的 `urgencyWindow`（而非硬编码 `snapshot.primaryWindow`）：

- 展示门槛：`breakdown.resetUrgencyBonus >= 1.5` 且 `urgencyWindow?.resetsAt` 有效（仍大于 `now`）。
- 展示格式：显式带上窗口周期标签，例如 `5h resets in 30m`、`1d resets in 4h`、`7d resets in 18h`（长于 24h 时可显示如 `1d6h` 或沿用格式化工具）。

---

## 4. 最小代码改动范围与验收测试

- **`orca/src/shared/agent-quota-pool-score.ts`**（#270 前位于 `agent-quota-ranker.ts`）
  - 将 `computeWindowResetUrgencyBonus` 替换为上述 `effectiveRemaining` + `actionableLag` + `elapsedRatio²` + `maxWindowBonus(windowMinutes)` 实现。
  - 返回 `{ bonus, window }` 供 `buildEligibleSummary` 渲染正确的窗口标签与倒计时（该函数现位于 `agent-quota-rank-summary.ts`）。
- **`orca/src/shared/agent-quota-ranker.test.ts`**
  - 保留既有“同周期下更早重置得分更高”的核心不变量。
  - 补充行为回归用例：
    1. `7d` 早期（如剩 5 天）加分 ≈ `+0.35`：典型同分下不改变胜者，跨取整边界时仍可能翻转（口径见 §2.5 注）；
    2. `7d` 尾段高余量（如剩 1 天剩 80%）高于 `5h` 尾段高余量（如剩 30m 剩 80%）；
    3. `1d` 尾段得分介于 `5h` 与 `7d` 之间；
    4. 超前消费（`usedRatio >= elapsedRatio`）时 `resetUrgencyBonus === 0`；
    5. 双窗口瓶颈约束：`5h` 剩 80% 快重置但 `7d` 仅剩 15% 时加分被显著压低，`7d` ≤ 10% 时归零；
    6. `secondaryWindow` 触发加分时，`summary` 展示 `secondaryWindow` 的周期与重置倒计时，而非 `primaryWindow`。

## 5. 有效活跃时间加权（issue #350，advisory 限定）

### 5.1 配置

`agent-quota-routing.json` 顶层新增可选 `activitySchedule`（未配置时全部退回纯墙钟，
既有配置与单测零回归）：

```json
"activitySchedule": {
  "timeZone": "Asia/Singapore",
  "weekdayActiveStart": "09:00",
  "weekdayActiveEnd": "23:00",
  "weekendWeight": 0.45,
  "offHoursWeight": 0.2
}
```

`timeZone` 必须是合法 IANA 时区（`Intl.DateTimeFormat` 验证，新生成配置固定
`Asia/Singapore`，避免远端 UTC 宿主误用本机时区）；起止时间为本地 `HH:MM` 且
`start < end`；两个权重均在 `(0, 1]`（严格大于 0 保证任意时段分母非零、单调性不破）。
校验位于 `pool-config-validation.ts:validateActivitySchedule`，由
`routing-config.ts` 在顶层调用；`routing-config-generator.ts` 与
`default-routing-config.example.json` 均带上述默认值。

### 5.2 积分算法

`orca/src/shared/agent-quota-activity-schedule.ts` 的
`computeEffectiveDurationMs(startMs, endMs, schedule)` 是纯函数：缓存
`Intl.DateTimeFormat`（`hourCycle: 'h23'`），按本地日历日枚举，把每个本地日切成
`[00:00, activeStart)` / `[activeStart, activeEnd)` / `[activeEnd, 次日00:00)` 三段，
工作日活跃段权重 1.0、周末活跃段 `weekendWeight`、其余 `offHoursWeight`，将本地边界
经时区偏移不动点迭代换算回 UTC 后与 `[startMs, endMs)` 求交累计。DST 间隙/重叠时
取局部墙钟最接近的迭代结果，边界最多落在换日过渡小时内，不产生 NaN 或死循环。

对每个活跃窗口（`resetsAt - windowMinutes` 到 `resetsAt`）：

- `totalEffectiveMs` 覆盖整个窗口；`remainingEffectiveMs` 从
  `max(now, windowStart)` 积到 `resetsAt`，两者在 `scorePool` 内各积一次、
  紧迫加分与 P0 共用同一份结果。

### 5.3 生效口径与不变量

仅当 `mode === 'advisory'` 且配置了 `activitySchedule` 时启用；`mode === 'auto'`
在 `scorePool` 入口直接丢弃 schedule，评分与摘要与纯墙钟逐字节一致。

- **P1 紧迫加分**：`timeLeftRatio` 改用
  `clamp(remainingEffectiveMs / totalEffectiveMs, 0, 1)`，`lag`、`elapsedRatio²`
  与 `0–15` 分值区间不变，无悬崖跳变。
- **P0 Rescue**：`RESCUE_LIMITS` 增加 `effectiveMinutes` 档（`1d` ≤ 180、
  `7d` ≤ 840 有效分钟，对应约一个工作日活跃时长），启用 schedule 时按
  `remainingEffectiveMs` 比较；未配置时保持原墙钟 `240m / 1440m`。
- **正滞后度**：P0 额外要求
  `effectiveRemainingPercent / 100 > remainingEffectiveMs / totalEffectiveMs`，
  任意自定义权重下都不会在"剩余活跃时间比例已超过剩余额度比例"时误触发。
- **摘要**：`buildEligibleSummary` 在 `remainingEffectiveMs < 0.7 × (resetsAt - now)`
  时于 `resets in ...` 后追加 `(~Xh active)`，解释"还有 1 天多却被提权"的观感。

典型对照（`Asia/Singapore`，`09:00–23:00`，`weekendWeight 0.45`，`offHoursWeight 0.2`）：
周五 22:00 距周日 12:00 重置剩 1d14h 墙钟，约 759 有效分钟 ≤ 840 → 触发 P0；
同一剩余量在周二 14:00 约 1560 有效分钟 > 840 → 不触发。

---

