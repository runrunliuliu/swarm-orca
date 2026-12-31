# Agent 平台基线能力矩阵

状态：**已实现（轨道 B）**。本表是各 Agent CLI 平台基线能力的单一真源：全局 skills 目录、
用户级全局规则文件、`SessionStart`（或等价启动钩子）上下文注入协议、项目级根目录
`AGENTS.md` 原生读取支持。轨道 B 由 [`deploy/sync_skills.py`](../../deploy/sync_skills.py)
的 `AGENTS` 注册表落地；轨道 A（Orca 托管 Hook 注入）由 `orca/` 侧各 hook service 落地，
本文只记录契约结论，供 #751 脚手架与 `doctor` 复用。

## 轨道 B：静态同步（`sync_skills.py`）

规则：仅当宿主上该 Agent 的配置根目录（或 `detect` 列出的任一目录）已存在时才同步
`skills/` 软链与 `ORCA-PLATFORM-POLICY` 受控区块；`skills`/`rules` 为 `None` 表示该 CLI
没有此表面（skills 仍经 `~/.agents/skills` 扇出覆盖）。共享规则路径按 `resolve()` 去重，
事务回滚沿用 journal。环境变量覆盖按各 CLI 自身契约。

| Agent | 全局 skills 目录 | 全局规则文件 | 环境变量覆盖 | 项目级 `AGENTS.md` |
| --- | --- | --- | --- | --- |
| trae | `~/.trae/skills` | `~/.trae/AGENTS.md` | `TRAE_HOME` | 读 |
| codex | `~/.codex/skills` | `~/.codex/AGENTS.md`（已有 `AGENTS.override.md` 优先） | `CODEX_HOME` | 读 |
| claude | `~/.claude/skills` | `~/.claude/CLAUDE.md` | `CLAUDE_CONFIG_DIR` | 否，读 `CLAUDE.md`（可 `@AGENTS.md` 桥接） |
| openclaude | `~/.openclaude/skills` | 无（`None`） | — | 否，读 `CLAUDE.md`（Claude 兼容） |
| qoder | `~/.qoder/skills` | `~/.qoder/AGENTS.md` | `QODER_CONFIG_DIR` | 读（`AGENTS.md` 为默认 context 文件） |
| codebuddy | `~/.codebuddy/skills` | `~/.codebuddy/CODEBUDDY.md` | — | 兼容回退：原生 `CODEBUDDY.md`，缺失时自动读 `AGENTS.md` |
| gemini | `~/.gemini/skills` | `~/.gemini/GEMINI.md` | — | 否，默认 `GEMINI.md`；`AGENTS.md` 需 `context.fileName` 配置 |
| antigravity | `~/.gemini/config/skills` | `~/.gemini/config/AGENTS.md` | — | 读 |
| pi | `~/.pi/agent/skills` | `~/.pi/agent/AGENTS.md` | `PI_CODING_AGENT_DIR` | 读 |
| omp | `~/.omp/agent/skills` | `~/.omp/agent/AGENTS.md` | `OMP_CODING_AGENT_DIR` | 读（Pi 兼容） |
| prime-agent | `~/.prime/agent/skills` | `~/.prime/agent/AGENTS.md` | `PRIME_AGENT_CODING_AGENT_DIR` | 读（Pi 兼容） |
| opencode | `$XDG_CONFIG_HOME/opencode/skills` | `$XDG_CONFIG_HOME/opencode/AGENTS.md` | `XDG_CONFIG_HOME` | 读 |
| muse | `$XDG_CONFIG_HOME/muse/skills` | 无（`None`） | `XDG_CONFIG_HOME` | 未核实 |
| amp | 无（`None`，经 `~/.agents/skills`） | `$XDG_CONFIG_HOME/amp/AGENTS.md` | `XDG_CONFIG_HOME` | 读 |
| copilot | `~/.copilot/skills` | `~/.copilot/copilot-instructions.md` | `COPILOT_HOME` | 读 |
| grok | `~/.grok/skills` | 无（`None`） | `GROK_HOME` | 未核实 |
| cursor | `~/.cursor/skills` | 无（`None`） | — | 未核实 |
| droid | `~/.factory/skills` | 无（`None`，全局文件名未文档化） | — | 读 |
| continue | `~/.continue/skills` | 无（`None`，规则内嵌 `config.yaml`） | — | 未核实 |
| aug | `~/.augment/skills` | 无（`None`，规则为 `~/.augment/rules/*.md` 目录） | — | 读 |
| zcode | `~/.zcode/skills` | 无（`None`） | — | 未核实 |
| hermes | `$HERMES_HOME/skills` | 无（`None`） | `HERMES_HOME` | 未核实 |

补充说明：

- **antigravity**：App/CLI/IDE 共享 `~/.gemini/config/`；CLI 另读 `~/.gemini/antigravity-cli/`、
  `~/.gemini/skills/` 与 `~/.agents/skills/`。`detect` 为 `config`、`antigravity-cli`、
  `antigravity` 任一存在；仅装 Gemini CLI（只有 `~/.gemini`）时不产生 antigravity 条目。
  规则文件四个候选（`~/.gemini/{,config/}{AGENTS,GEMINI}.md`）内容累积等价，选
  `config/AGENTS.md` 为受管单点。
- **amp**：`skills=None` 表示 Amp 只读规范根 `~/.agents/skills`（全局与项目级同源），
  `sync_skills.py` 不为其重复扇出 skills 链接，只管理其 `AGENTS.md` 规则文件；
  Orca 侧 `home-amp` 扫描根与之一致。
- **pi 系**：`pi` 无托管 `SessionStart` Hook，轨道 B 是其在非 `swarm-orca` 业务仓库获取
  平台基线规范的唯一通道；`omp`/`prime-agent` 同为 Pi 兼容布局。
- **未纳入矩阵**：`kimi`（`KIMI_CODE_HOME`）、`dsh`（`DSH_HOME`）、`devin`、`command-code`、
  `opencode2` —— Orca hook/技能矩阵中尚无已核实的全局 skills 或单一全局规则文件路径，
  显式排除而非臆造；它们仍可经 `~/.agents/skills` 获得 skills。

## 轨道 A：SessionStart 上下文注入（Orca 托管 Hook）

判定口径：`ORCA_CHECKOUT_KIND=primary` 且存在 `ORCA_PANE_KEY` 时注入主检出只读提醒；
协议按各 CLI 原生 stdout 契约，严禁输出未知字段（protojson 反序列化会整体失败）。

| Agent | SessionStart 事件 | 注入协议 | 状态 |
| --- | --- | --- | --- |
| claude / openclaude / codebuddy / qoder | 已装 | `hookSpecificOutput.additionalContext` | 已接入（共享 `checkout-context.ts`） |
| codex | 已装 | 同上 | 已接入 |
| trae | 已装 | 同上 | 已接入 |
| antigravity | 本 issue 新增 | `{"injectSteps":[{"systemMessage":{"systemMessage":…}}]}`（protojson） | 已接入 |
| copilot | 已装 | 顶层 `{"additionalContext":…}`（Copilot CLI ≥1.0.11 原生 schema） | 已接入（本 issue） |
| droid | 已装 | `hookSpecificOutput.additionalContext`（Factory 文档确认 SessionStart stdout 进上下文） | 已接入（本 issue） |
| devin | 已装 | `hookSpecificOutput.additionalContext`（Devin CLI 官方 hooks 文档确认） | 已接入（本 issue） |
| kimi | 未挂载 | Kimi Code ≥2.9 契约支持 `hookSpecificOutput.additionalContext`，但 Orca 未把 `SessionStart` 注册进 `KIMI_HOOK_EVENTS` | `no-hook-context`（未挂载 SessionStart），完全依赖轨道 B |
| zcode / muse / dsh / grok / opencode(插件) / amp / cursor / continue / aug / hermes / prime-agent / omp / command-code | 已装或插件事件 | 契约未核实或无 stdout 注入通道 | `no-hook-context`，完全依赖轨道 B |

`no-hook-context` 的判定原则：只在官方文档或二进制契约确认 stdout 接受上下文注入字段时才
按原生 schema 接入；否则保持现有 `{}`/`decision` 应答或纯 POST 上报，由轨道 B 的全局规则
文件承载平台基线。后续核实到契约的 Agent 按同一表追加，不改判定口径。
