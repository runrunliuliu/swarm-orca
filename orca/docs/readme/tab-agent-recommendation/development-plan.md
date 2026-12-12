# 新建 Tab 接入 Agent 推荐的开发方案

[交互说明和 PNG 设计图](README.md) · 状态为待实现。以下路径相对 [renderer 源码](../../../src/renderer/src/)。

## 1. 接入点

空查询和搜索分别渲染、分别启动。只修改搜索行会漏掉用户点开「+」看到的第一屏。

| 路径 | 当前职责 | 拟改动 |
| --- | --- | --- |
| `components/tab-bar/tab-bar-surface.tsx` | 控制下拉菜单，并组合两个入口 | 按菜单打开周期获取一份推荐，传给两个入口 |
| `components/tab-bar/QuickLaunchButton.tsx` | 空查询时的 `QuickLaunchAgentMenuItems`，通过 `runLaunch` 启动 | 接受可选推荐数据，保留其他调用方、焦点恢复和启动超时检查 |
| `components/tab-bar/TabBarCreateEntry.tsx`、`TabBarCreateEntryRow.tsx` | 构造搜索结果，处理点击和 Enter | 仅装饰已有 Agent 行，两个操作共用 `submitOption` |
| `components/tab-bar/tab-create-entry-props.ts`、`use-tab-bar-create-menu-controller.ts` | 搜索启动回调目前只传 Agent | 增加可选模型参数，保留工作区、分组、来源与错误处理 |
| `lib/launch-agent-in-new-tab.ts` | 已支持本次启动的 `model` | 复用已有参数，验证终端和结构化会话实际收到的值 |

本次范围限于 Tab 栏「+」。不调整推荐算法、全局快捷键行为、Workspace 表单或其他复用快速启动菜单的入口。

## 2. 实施顺序

### 先确定推荐数据的生命周期

在菜单共同父层调用 `useQuotaRoutingRecommendation({ enabled: newTabMenuOpen })`，沿用默认的 standard 任务级别与 advisory 模式。无 Agent 入口时关闭请求。不要在每行、每次搜索或两个子组件内分别请求。沿用 hook 的取消、过期和刷新逻辑，关闭后丢弃快照。工作区或执行目标变化时重置菜单会话，避免沿用上一个目标的推荐。

现有 hook 不接收工作区参数。先核对配额决策来源与实际执行宿主是否一致。SSH 或配对运行时无法确认对应关系时，隐藏推荐并保留原启动路径。文件夹工作区不依赖 Git 分支信息。

### 再统一展示和提交

1. 保留现有检测、禁用过滤、默认排序、搜索评分和选中项 ID。调用 `components/agent/agent-row-recommendation.ts` 中的 `resolveAgentRowRecommendation`，仅用有效的 `topCandidate` 和对应 `topPool` 生成推荐。不能用 `byAgent` 中同名 Agent 的另一候选替代。
2. 从 `components/agent/AgentComboboxItem.tsx` 复用徽标、摘要和提示的展示逻辑。只抽取非交互内容，外层保留原菜单项与 listbox option 语义。普通行用 `byAgent` 提示冷却或并发已满。键盘搜索通过当前活动项关联描述，同时保持焦点在输入框。
3. 依据实际启动路径设置 `canApplyModel`。只有非空的 `appliedModel` 才能同时用于展示和传参。沿用解析器对 Codex profile 的处理，缺少模型 ID 时不能用别名代替。空值或 default 省略 model 字段，避免覆盖已有参数。
4. 两个入口都从当前可见行取得同一份解析结果。提交时检查该推荐是否仍有效，已过期则撤销模型覆盖，按原配置启动。不能在点击时另取一个尚未展示的新模型。保持结构化启动期间的防重复提交和原有焦点恢复。

### 最后验证交互与回退

| 验收场景 | 通过条件 |
| --- | --- |
| 默认 Agent 与推荐不同，响应晚到 | 默认快捷键、焦点和 Enter 目标不变。输入、清空、再输入不触发额外请求 |
| 同一 Agent 有多个配额池 | 徽标、摘要、提示和启动模型均来自实际选中的候选 |
| 空查询点击、搜索点击、搜索 Enter | 相同候选传入相同模型，每次仅启动一次。普通行无模型覆盖 |
| 禁用、未检测到、接口失败、关闭后迟到、推荐过期 | 不显示无效推荐，不传旧模型，普通菜单仍可操作 |
| 本地终端、结构化会话、SSH、文件夹工作区 | 核实最终会话或命令使用展示的模型。不能确认时只沿用可验证的能力 |
| 窄窗口、中英文、深浅主题与键盘导航 | 快捷键和名称可辨，提示不抢焦点，Esc 关闭和启动后焦点行为不变 |

## 3. 验证安排

在现有 QuickLaunchButton 和 TabBarCreateEntry 测试旁补齐两个入口的行为覆盖。复用现有推荐解析器和 hook 测试，不重复测试排序表、文案或透传。用受控的异步响应覆盖刷新与关闭竞态。以下为实现后的定向测试计划，尚未执行。

从 `orca/` 使用已准备好的依赖运行，分两批，每批最多两个 worker。

```bash
ORCA_BACKGROUND_LAUNCH=1 node node_modules/vitest/vitest.mjs run --config config/vitest.config.ts --maxWorkers=2 \
  src/renderer/src/components/tab-bar/QuickLaunchButton \
  src/renderer/src/components/tab-bar/TabBarCreateEntry

ORCA_BACKGROUND_LAUNCH=1 node node_modules/vitest/vitest.mjs run --config config/vitest.config.ts --maxWorkers=2 \
  src/renderer/src/components/agent/agent-row-recommendation.test.ts \
  src/renderer/src/hooks/useQuotaRoutingRecommendation.test.ts \
  src/renderer/src/lib/launch-agent-in-new-tab.test.ts
```

再运行 Web 类型检查，并通过隐藏渲染器验证三种设计状态和键盘路径。分别记录实际验证的执行环境和未覆盖项。设计图仅表达目标交互，不能作为运行验收证据。
