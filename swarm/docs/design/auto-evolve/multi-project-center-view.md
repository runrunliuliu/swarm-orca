# Auto Evolve Center · 多项目区分与全局项目筛选设计

> **目标**：当用户同时在多个仓库上运行 Auto Evolve 时，决策中心（Auto Evolve Center）需要提供**顶层全局项目切换器**与**全视图一致的项目视觉标识**，避免跨项目任务、审查、决策与护栏停止混排在一起无法辨认归属。

---

## 1. 现状诊断

当前后端快照 `AutoEvolveCenterSnapshot`（`orca/src/shared/auto-evolve-center-types.ts`）中，`items`、`runs`、`stops`、`goals`、`health.projects`、`report.reports`、`policies` 均已携带 `repo` 与人类可读的 `project` 字段，但前端展示存在以下断层：

1. **缺少顶层全局项目切换/筛选器**（`AutoEvolveCenterPage.tsx`）
   - 概览、决策、审查、通知、运行记录全部跨项目混排，仅 `GoalsView`、`DeliverySettingsView` 与 `AutonomousDecisionRecordsSection` 各自带有局部项目选择器，切换 Tab 后上下文割裂。
2. **「全部项目」下项目归属识别度低，甚至缺失**
   - `CenterOverview.tsx` 的「待你处理（Needs you）」中，Review 行只要存在 `item.issue` 就仅显示 `#123` 而省略项目名（`item.issue ? '#${item.issue}' : itemProject(item)`）。
   - `CenterOverviewRows.tsx` 中项目名仅放在第二行末尾 `.ae-overview-repo-tag` 的浅灰小字里，在多项目混排时极难扫读。
   - `DecisionGroupCard.tsx` 项目名藏在底部 `Blocked:` 的 `10px` 标签里；`ItemStreams.tsx` 项目名同样只是标题后的 `10px` 灰字。
   - `CenterRail.tsx` 的 `Guardrail stops` 只展示 `scope · code`，多项目时无法直接看出是哪一个仓库触发了护栏停止。

---

## 2. UI 设计稿

### 2.1 概览页 · 全部项目视角（`design-16`）

- 效果图：`./ui/design-16-multi-project-overview-all.png`
- HTML 原型：`./ui/src/16-multi-project-overview-all.html`

![Auto Evolve Center 概览页 · 全部项目视角](./ui/design-16-multi-project-overview-all.png)

### 2.2 概览页 · 单项目聚焦视角（`design-17`）

- 效果图：`./ui/design-17-multi-project-overview-single.png`
- HTML 原型：`./ui/src/17-multi-project-overview-single.html`

![Auto Evolve Center 概览页 · 单项目聚焦视角](./ui/design-17-multi-project-overview-single.png)

### 2.3 决策流 · 单项目卡片与跨项目聚合卡片（`design-18`）

- 效果图：`./ui/design-18-multi-project-decisions.png`
- HTML 原型：`./ui/src/18-multi-project-decisions.html`

![Auto Evolve Center 决策流 · 多项目与跨项目聚合](./ui/design-18-multi-project-decisions.png)

---

## 3. 核心设计方案

### 3.1 顶栏全局项目切换器
- **位置**：位于 `AutoEvolveRunStrip` 标题旁（见 `design-16` / `design-17`）。
- **选项来源**：聚合当前快照内出现的所有唯一项目（`runs`、`items`、`stops`、`goals`、`health.projects`、`report.reports`），通过 `sameAutoEvolveRepo` 去重，展示人类可读的 `project` 名称。
- **下拉菜单内容**：
  - 首项为「全部项目」，附带项目总数与总待处理计数。
  - 下方逐项列出每个项目：稳定色点（按 `repo` 哈希映射到固定调色板，保证跨视图同项目同色）+ 项目名 + 待审/待决 badge 或运行/暂停态。
- **单项目聚焦态（`design-17`）**：
  - 触发器高亮为当前项目主题色，并附带 `×` 按钮一键切回「全部项目」。
  - 选中单项目后，**Tab 栏角标计数、Metrics 指标带、Overview、Decisions、Reviews、Notifications、Tick Activity、右侧 Rail** 全部基于按该项目收敛后的视图数据渲染；切换至 `Goals` / `Delivery` 时默认同步选中同一项目。
  - 单项目模式下，行内可省略重复的项目 badge，减少视觉噪音。
- **深链（Deep-link）与自动降级**：
  - 从侧边栏或快捷浮层深链到某条具体 Decision、某个 `goalsFocusRepoId` 或 `activityStop` 时，若当前项目筛选排除了目标项目，自动切回「全部项目」或切换至目标项目，绝不静默丢弃跳转目标。
  - 若当前选中的项目从快照中消失，自动回退到「全部项目」。

### 3.2 统一的项目标识组件（Project Badge）
- 新增共享的轻量项目 Badge 组件（色点 + `owner/repo` 或短仓库名，固定色板由 `repo` 确定性映射），在「全部项目」视角下统一出现在：
  1. **Overview · 待你处理（Needs you）**：Review 行不再因存在 `#issue` 而省略项目名；Decision 与 Review 行均在标题行最前展示项目 Badge（跨项目聚合 Decision 展示涉及的全部项目 Badge）。
  2. **Overview · 最近运行与交付（`CenterRunRow`）**：第一行 `#issue` 前展示项目 Badge，替代原先第二行末尾弱化的 `.ae-overview-repo-tag`。
  3. **Decisions 决策卡片（`DecisionGroupCard`）**：卡片头部 badges 最前展示项目 Badge；当同一 `decision.key` 同时阻塞多个项目时，展示全部受影响项目 Badge 及「跨 N 个项目」提示，并给予轻琥珀描边区分；底部 `Blocked:` 的任务 chip 带对应项目色点。
  4. **Reviews / Deliveries / Notifications 流（`ItemStreams`）**：条目头部统一使用项目 Badge 替代 `10px` 灰字。
  5. **右侧 Rail（`CenterRail`）**：
     - 「授权与护栏」逐项目额度行前缀对应项目色点。
     - 「护栏停止（Guardrail stops）」每条停止卡片头部展示所属项目 Badge，明确指出哪一个仓库触发了熔断/停止。
     - 决策流右侧可展示「各项目待决策分布」汇总（多项目时）。

### 3.3 跨项目聚合决策的筛选语义
- 若一个 `DecisionGroup` 内的 `items` 横跨多个项目：
  - 按其中任一单项目筛选时，该决策卡**仍命中展示**（不漏掉被阻塞的任务）。
  - 卡片与详情抽屉（`DecisionDetailSheet`）中**必须保留该决策实际影响的全部项目与任务列表**，不得伪装成只影响当前筛选项目，防止操作者误判授权范围。

---

## 4. 实现边界与改动文件范围

- **纯前端呈现与状态层改动**（不修改后端快照协议与权限门禁）：
  - `orca/src/renderer/src/components/auto-evolve-center/AutoEvolveCenterPage.tsx`（全局项目筛选状态、快照按项目过滤 projection、与 `Goals` / `Delivery` / 深链联动）
  - `orca/src/renderer/src/components/auto-evolve-center/AutoEvolveRunStrip.tsx`（承载全局项目切换器与多项目汇总态文案）
  - `orca/src/renderer/src/components/auto-evolve-center/CenterMetricsBand.tsx`（全部项目与单项目模式下的副文案适配）
  - `orca/src/renderer/src/components/auto-evolve-center/CenterOverview.tsx`、`CenterOverviewRows.tsx`
  - `orca/src/renderer/src/components/auto-evolve-center/DecisionStream.tsx`、`DecisionGroupCard.tsx`
  - `orca/src/renderer/src/components/auto-evolve-center/ItemStreams.tsx`
  - `orca/src/renderer/src/components/auto-evolve-center/CenterRail.tsx`
  - 新增共享辅助模块：`auto-evolve-project-filter.ts`（快照过滤、项目列表汇总、跨项目决策保留规则）与 `ProjectBadge.tsx`（确定性色点 + 项目标签组件）
  - `orca/src/renderer/src/components/auto-evolve-center/auto-evolve-center.css`
  - `orca/src/renderer/src/i18n/locales/{en,zh}.json`

---

## 5. 验证与验收标准

1. **行为单测（Vitest）**
   - 快照按项目过滤逻辑：单项目筛选同步收敛 metrics / tab 计数 / overview / streams / rail；跨项目聚合决策在单项目筛选下仍命中且保留完整受影响项目列表。
   - 深链跳转：当前筛选排除目标项目时自动切回全部项目或目标项目。
   - Review 行同时存在 `issue` 与 `project` 时仍显示项目 Badge。
2. **UI 实测截图验证（必验，与设计图严格一致）**
   - 必须在真实 Electron / 应用界面中，构造包含至少 3 个项目的快照数据，分别截取以下 3 个视角的实测截图，并与设计稿逐项核对一致：
     - 概览页 · 全部项目视角（含顶栏项目切换器展开态、Needs you / Recent runs / Rail 护栏停止的项目 Badge）↔ `design-16-multi-project-overview-all.png`
     - 概览页 · 单项目聚焦视角（含顶栏选中高亮与 `×` 清除按钮、Tab/指标带/列表/Rail 同步收敛、行内省略重复 Badge）↔ `design-17-multi-project-overview-single.png`
     - 决策流 · 单项目卡片与跨项目聚合卡片（含头部项目 Badge、「跨 N 个项目」标识与受影响任务色点）↔ `design-18-multi-project-decisions.png`
