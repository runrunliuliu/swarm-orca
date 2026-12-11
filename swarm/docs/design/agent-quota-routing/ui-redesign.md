# Quota Routing 页面改版设计方案

关联 Issue：[#263](https://github.com/runrunliuliu/swarm-orca/issues/263)

## 1. 背景与现状问题

当前 `QuotaRoutingPage`（`orca/src/renderer/src/components/quota-routing/QuotaRoutingPage.tsx`）是从 Settings → Agents 拆出来的极简状态列表，升级为独立页面（#254）后存在三个问题：

1. **核心配额数据未渲染**：后端 `PoolRuntimeSnapshot`（`orca/src/shared/agent-quota-routing-types.ts`）已经返回 `primaryWindow`、`secondaryWindow`、`localBudgetUsedPercent`、`localBudgetCostSource`、`isStale`、`recentErrorCount`，配置中也有 `offPeakDiscount` 与 `softBudget`，但页面目前只显示 `Source xxx · x/y launches in flight`。
2. **Agent / Candidate 不可见**：页面顶部统计了 `N pools · M candidates configured`，但下方看不到这 M 个 candidate 分别是谁、属于哪个 pool、支持哪些任务档位、当前是否可用或为何被跳过。
3. **视觉与信息层级失衡**：长配置文件路径占满最显眼位置，所有 pool 挤在单列扁平列表里，无法一眼区分健康/预警/冷却状态。

---

## 2. 信息架构与 UI 设计

核心原则：**以 Pool 为配额容器、Agent（Candidate）归属在 Pool 下、顶部提供按任务档位的实时路由决策预览**。避免同一 Pool 下多个 Agent 重复绘制相同进度条，同时把配额水位与具体 Agent 的推荐排序直接关联。

### 2.1 UI 效果图

![Quota Routing 页面改版效果图](./ui/quota-routing-page-mockup.jpg)

### 2.2 模块拆解

#### A. 顶部 Header
- 左侧保持与 `StatsPage` 一致的关闭按钮（支持 `Esc`）与标题结构，内容区最大宽度适度放宽至 `max-w-5xl`。
- 右侧收拢页面级操作：配置文件路径芯片（截断显示 `agent-quota-routing.json`，tooltip 展示完整路径，点击复制）+ `Reload` 按钮。

#### B. Live Routing Preview（实时路由推荐面板）
- 右上角提供 3 档任务切换器：`Light` / `Standard`（默认）/ `Heavy`，切换时调用 `window.api.quotaRouting.recommend({ taskTier })`。
- **首选推荐行**：展示 `selectedCandidateId` 对应的 Agent / Profile / Model、所属 Pool、总分 `quantizedScore`，以及非 0 打分项拆解（`costTier`、`headroom`、`affinity`、`urgency` 及各项扣分）。
- **可展开的全量候选排名表**：默认收起，点击 `All N candidates ▾` 展开全部 `rankedCandidates`，包含排名、Candidate、所属 Pool、状态（`Eligible` 或具体 `skipReasons`）与 `summary`。

#### C. 总览条与状态筛选
- 左侧聚合指标：`{poolCount} pools · {candidateCount} candidates · {totalInFlight}/{totalMaxConcurrency} launches in flight`（存在冷却 pool 时追加冷却计数）。
- 右侧快捷筛选：`All` / `Healthy` / `Cooling down`。

#### D. 双列 Pool 卡片网格（`grid-cols-1 md:grid-cols-2 gap-4`）
每张卡片分为三段：

1. **卡片头部**
   - 健康状态圆点（可用 / 冷却或高水位预警 / 耗尽或满载）、Pool 名称、`costTier` 语义标签（`free` / `subscription` / `credits`）、命中的 `offPeakDiscount` 标签、并发占用与 `Cool down` / `Clear cooldown` 操作。
2. **配额水位区（遵循“未知不渲染为 `0%`”原则）**
   - `live_quota`：分别展示 `primaryWindow` / `secondaryWindow` 进度条（`<70%` 正常、`70–89%` 预警、`≥90%` 危险）、已用百分比与重置倒计时；窗口全为 `null` 时显示未知提示；`isStale` 时标示过期标签。
   - `local_budget`：展示预算进度条（支持 `>100%` 超额提示）与 `localBudgetCostSource`（`provider` / `estimated` / `mixed`）；无数据时显示未知提示。
   - `cooldown_only` / `unknown`：不画虚假进度条，明确标注模式与 `recentErrorCount`；冷却中展示醒目倒计时横幅与原因。
3. **归属 Agent 列表区**
   - 列出绑定到该 Pool 的所有 candidates：`agent` / `profile` / `modelId`、支持的任务档位（`L` / `S` / `H`，当前预览档位高亮）、在当前预览档位下的状态（`Recommended` / `Ready` / `Disabled` / 具体 `skipReasons`）。

### 2.3 Agent 下拉选择器推荐行布局（`AgentComboboxItem`）

#### 问题
当前 [AgentComboboxItem.tsx](../../../../orca/src/renderer/src/components/agent/AgentComboboxItem.tsx) 将推荐行塞在同一行 flex 中：左侧 `<AgentIconLabel>` 为 `min-w-0 flex-1`（`flex-basis: 0%`），右侧推荐区块（`Recommended` 标签 + `appliedModel` + `summary`）为 `flex-basis: auto`。下拉框宽度有限时，右侧内容优先占位，会把 Agent 名称挤压到 `0px`（仅剩图标），同时标签、模型名与推荐原因全部挤在同一行截断。

#### UI 效果图（方案 A：第二行与 Agent 名称对齐）

![Agent 下拉推荐行两行布局效果图](./ui/agent-combobox-recommended-mockup.jpg)

#### 布局规范
- **仅推荐行改为两行**，普通行和冷却/满载提示行保持单行结构不变。
- **勾选列对齐**：推荐行容器使用 `items-start`，左侧 `Check` 图标用 `mt-0.5` 与第一行对齐。
- **第一行（主信息）**：左侧 `[Agent 图标] [Agent 名称]`（`min-w-0 flex-1`，不再被右侧挤没），右侧 `[Recommended]` 标签（`shrink-0`）。
- **第二行（模型与推荐原因）**：
  - 左缩进 `pl-5`（`20px` = 图标 `14px` + 间距 `6px`），与所有 Agent 名称文字的左边缘严格对齐；
  - 单行次要文字（`text-[11px]` 或 `text-[10px]`，`text-muted-foreground`，`truncate`），有 `appliedModel` 时渲染 `{appliedModel} · {summary}`（模型名保留 `font-mono` 及 `data-testid="agent-combobox-recommended-model"`），无 `appliedModel` 时仅渲染 `{summary}`；
  - 完整信息仍保留在整行 `title={tooltip}` 中。

---

## 3. 最小数据契约与代码改动范围

- `orca/src/shared/agent-quota-routing-types.ts`：`QuotaRoutingStatus` 增加向后兼容的可选字段 `candidates?: AgentCandidateConfig[]`。
- `orca/src/main/quota-routing/service.ts` & `orca/src/main/ipc/quota-routing.ts`：`getStatus()` 返回 `candidates`。
- `orca/src/shared/agent-quota-ranker.ts`：导出 `isOffPeakDiscountActive` 供前端复用，避免错峰判断逻辑分叉。
- `orca/src/renderer/src/components/quota-routing/`：重构 `QuotaRoutingPage.tsx`，拆出 `LiveRoutingPreview.tsx`、`PoolCard.tsx` 与纯函数格式化工具，并补充对应 i18n 文案。
- `orca/src/renderer/src/components/agent/AgentComboboxItem.tsx`：推荐行改为两行布局（见 §2.3）。

---

## 4. 验收与测试计划

- 更新并扩充 `orca/src/renderer/src/components/quota-routing/QuotaRoutingPage.test.tsx`，覆盖：
  - `live_quota` 双窗口进度条 / 重置倒计时 / `isStale` / `null` 窗口不误报 `0%`；
  - `local_budget` 进度条、来源标签与 `offPeakDiscount` 生效态；
  - `cooldown_only` 模式与冷却/解除冷却交互；
  - `Light` / `Standard` / `Heavy` 切换联动 `recommend()`、展开全量候选排名、Pool 下归属 Agent 状态显示；
  - 既有配置缺失/报错、paired web client、`Esc` 关闭行为不回归。
- 更新 `orca/src/renderer/src/components/agent/AgentCombobox.test.tsx`，验证推荐行保留 `Recommended` 标签、`appliedModel` 与 `summary` 展示且 Agent 名称不被挤压，普通行与冷却态行保持原有单行结构。
- 运行定向 vitest 验证（`--maxWorkers=2`），覆盖前端组件及相关后端/共享单测。
