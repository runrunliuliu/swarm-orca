# Auto Evolve Center · 概览与通知页面可读性重设计

> **目标**：针对 Auto Evolve Center 的**概览（Overview）**与**通知（Notifications）**两个高频只读/轻交互页面，解决信息密度失衡、列不对齐、原始 Markdown 裸露、异常状态不突出、缺少时间戳以及底层机器字段噪音过重等问题，使操作者在 3 秒内扫清“当前正在跑什么、哪里出了问题、最近交付了什么”。

---

## 1. 现状诊断

### 1.1 概览页（`CenterOverview.tsx` / `CenterOverviewRows.tsx`）
1. **`CenterRunRow` 信息过载且列不对齐**
   - 单行同时塞入 `#issue`、标题、`Merged`、状态点与文案、长 `reason`、项目名、相对时间、`agent:modelId`、`poolId`、耗时与右侧操作按钮。
   - 副行采用无分隔的 `flex-wrap` 混排，长 `reason` 极易把项目名与时间挤到下一行；模型列无固定宽度，导致右侧耗时与按钮左右参差不齐。
   - **进行中任务（In-flight）**与**已完成/失败历史**混在同一个 8 条列表内，无法一眼分辨当前活任务。
2. **晨报（Morning report）以 `<pre>` 渲染原始 Markdown**
   - 展开后直接展示未解析的 `#`、`**`、`-` 与表格竖线，可读性差。

### 1.2 通知页（`ItemStreams.tsx` · `NotificationStream`）
1. **无筛选、无分组、无时间戳**
   - 失败、阻塞、可重试与大量已合并历史全部平铺在一条 `<ul>` 中，既没有状态过滤，也没有按日期分组，甚至未显示每条通知的相对/绝对时间。
2. **严重程度无视觉区分 + 原因被单行硬截断**
   - 整条通知使用统一的 `text-xs text-muted-foreground`，状态点仅有绿/灰两色——`Failed` / `Blocked` 与普通历史信息一样是灰色小点。
   - `reason` 使用 `block truncate` 硬截断，完整报错无法展开阅读。
3. **底层调试噪音直接内联**
   - 已合并记录下方仍强行拼接 `Historical attempt: Failed · ...`，视觉上易被误判为仍在失败。
   - `item.occupancy` 直接暴露 `Claim ... · Slot ... · Reservation ...` 等底层并发锁字段，干扰核心结论阅读。

---

## 2. 概览页重设计（`design-14`）

- 效果图：`./ui/design-14-overview-readability.png`
- HTML 原型：`./ui/src/14-overview-readability.html`

![Auto Evolve Center 概览页可读性重设计](./ui/design-14-overview-readability.png)

### 核心改动
1. **近期运行与交付：分层 + 快捷筛选**
   - 卡片头部新增轻量筛选胶囊：`全部 / 进行中 / 已交付 / 异常`（仅前端对当前快照条目过滤，不新增后端 RPC）。
   - 列表内部显式拆分为两个分区：
     - **正在进行（In-flight）**：`Running` / `Validating` / `Queued` 置顶展示，带轻微蓝色底色区分。
     - **近期历史**：按最近活动倒序，继续排除已在上方「待你处理（Needs you）」中展示的条目避免重复。
2. **`CenterRunRow` 固定 4 列栅格对齐（宽屏）**
   - **左列（`88px` 固定）**：独立状态列（色点 + 状态文案：`运行中` / `验证中` / `排队中` / `已合并` / `失败`），整列垂直对齐。
   - **主列（`minmax(0, 1fr)`）**：
     - 第一行：`#issue`（等宽字体）+ 加粗标题（单行截断）。
     - 第二行：单行精简摘要 + `·` + 项目名；失败行摘要高亮危险色，点击可展开/查看完整原因。
   - **模型列（`172px` 固定）**：第一行 `agent:modelId`，第二行弱化显示 `poolId`，消除行间错位。
   - **右列（`86px` 固定，右对齐 `tabular-nums`）**：时间 + 耗时；已交付项优先展示 `PR #xxx ↗` 或共享的 `AutoEvolveDeliverEntry`。
   - **窄屏降级（`< 768px`）**：自动折为两行（状态 + 主内容在第一行，模型 + 耗时/操作在第二行），不出现横向滚动条。
3. **晨报（Morning report）真正渲染 Markdown**
   - 替换原有的 `<pre>{report.markdown}</pre>`，使用安全 Markdown 渲染器（禁用原始 HTML 注入，仅开放标题、列表、行内代码、表格、安全 `http(s)` 链接）。
   - 折叠条保留核心 KPI 摘要（已交付、待审查、平均耗时、零干预率、生成时间）。

---

## 3. 通知页重设计（`design-15`）

- 效果图：`./ui/design-15-notifications-readability.png`
- HTML 原型：`./ui/src/15-notifications-readability.html`

![Auto Evolve Center 通知页可读性重设计](./ui/design-15-notifications-readability.png)

### 核心改动
1. **顶部筛选栏 + 搜索**
   - 提供筛选胶囊：`全部 / 需关注（失败·阻塞）/ 可重试 / 已合并`，其中「需关注」有项时以红色数字提示。
   - 附带轻量本地搜索框（按 `#issue`、标题、仓库名过滤）。
   - 当存在需关注异常时，顶部 Tab 栏「通知」角标优先展示异常计数或语义色（不再与普通历史条数混淆）。
2. **按日期分组 + 显式时间**
   - 按 `activityAt ?? startedAt` 分为「今天 / 昨天 / 更早（YYYY-MM-DD）」分区头。
   - 每条通知右上角固定展示相对时间（当日，如 `18 分钟前`）或简短日期时间（跨日，如 `昨天 19:26`）。
3. **严重度视觉分级 + 可读的多行原因**
   - 左侧 `3px` 状态色条 + 胶囊标签：
     - `Failed`：红色色条 + 轻红底色 + 红色「失败」胶囊。
     - `Blocked` / `Rejected`：琥珀色色条 + 轻琥珀底色 + 「已阻塞」胶囊。
     - `Merged` / `Accepted`：绿色色条 + 绿色「已合并」胶囊。
   - **取消 `reason` 单行截断**：异常原因允许完整折行阅读（超过 3 行时提供「展开全文 / 收起」）。
4. **底层技术信息默认折叠（Progressive Disclosure）**
   - 默认视图只展示人话结论、仓库/模型、PR 链接、`commit` 短 SHA 以及「授权重试 / 重新验证 / 同步交付状态」操作按钮。
   - 将 `Historical attempt`、`Claim / Slot / Reservation` 占槽信息、`headSha / targetBranch`、重试门槛原始码收进右下角「`技术详情 ▸` / `历史尝试 (N) ▸`」折叠块，点击按需展开。
5. **右侧通知摘要栏**
   - 展示近 7 天「需关注 / 可授权重试 / 已合并」汇总计数，帮助操作者快速判断是否需要人工介入。

---

## 4. 实现边界与改动文件范围

- **仅改动前端呈现层**（`orca/src/renderer/src/components/auto-evolve-center/` + `i18n/locales/{en,zh}.json`），**不改动**后端快照协议与写操作权限门禁：
  - `CenterOverview.tsx`、`CenterOverviewRows.tsx`、`auto-evolve-center.css`
  - `ItemStreams.tsx`（或拆出独立 `NotificationStream.tsx`）
  - `AutoEvolveCenterPage.tsx`（通知页挂载右侧摘要栏或保持公共右栏布局一致）
  - `en.json` / `zh.json` 补齐筛选、日期分组、技术详情折叠等 i18n 文案
- **安全边界**：
  - 晨报 Markdown 渲染必须禁止原始 HTML（防止 XSS），链接仍走 `safeWebUrl` 校验。
  - 所有操作按钮（`Authorize retry`、`Re-verify`、`Sync delivery`、`Review`、`Decide`）严格复用现有后端校验逻辑，不新增绕过门禁的写操作。

---

## 5. 验证与 UI 实测要求

1. **行为单测（Vitest）**
   - 概览页：进行中与近期历史分区、筛选胶囊过滤、晨报 Markdown 渲染（含禁止原始 HTML 注入）与展开/收起。
   - 通知页：筛选胶囊（需关注/可重试/已合并）、搜索过滤、日期分组、时间展示、失败原因多行显示、技术详情/历史尝试折叠展开。
2. **Electron 实测截图（必验）**
   - 在真实 Electron 构建中提供宽窄窗口、明暗主题下的概览页与通知页实测截图，核对与 `design-14` / `design-15` 的一致性。
