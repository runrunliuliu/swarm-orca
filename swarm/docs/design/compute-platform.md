# `swarm-orca` 远程算力平台能力（Compute Provider）设计方案

> **目标**：在 `swarm-orca` 中沉淀一层通用的**远程算力 / 训练后端（Compute）**平台能力，通过**轻量外部 Provider 插件机制**（`~/.orca/compute/providers/<id>/`）接入各训练平台，并将 `vzxxbacq/orca-colab` 作为第一个官方 Provider 插件（`colab`）封装接入；上层 CLI、MCP、UI 面板、预算护栏与 Swarm 生命周期回收均面向统一契约构建，未来接入第二个训练平台（如 Modal、RunPod、AutoDL、内部 Slurm/K8s 或自有 SSH GPU 集群）只需安装一个独立 Provider 插件，无需改动主仓库。

---

## 0. 当前进展与已验证结论（2026-12-30）

已完成首个 Provider（`colab`）底层链路的安全清理与真机冒烟验证，确认技术路线完全可行：

1. **安全审计与第三方中转清理（已完成）**
   - 锁定 `vzxxbacq/orca-colab`（commit `3541fa107396a44d0a4252cdab0d6e322aeb3626`）部署到本地插件目录 `~/.orca/compute/providers/colab/upstream/`。
   - 审计全量 `bin/` 外连地址，移除唯一的第三方中转（`DEFAULT_TOKEN_RELAY` / `DEFAULT_DESKTOP_CLIENT_ID`），改为 **fail-closed 直连 Google 官方 OAuth 端点**：必须由用户自有 Google Cloud Desktop OAuth Client 提供 `clientId` / `clientSecret`（环境变量或 `~/.orca-colab/google-oauth.json` 的 `clientConfig`），全链路零第三方服务器中转。
2. **直连 Google OAuth + 真机 T4 冒烟验证（已通过）**
   - 在自有 GCP 项目启用 **Colab API (`colaboratory.googleapis.com`)** 后，直连 Google OAuth 登录与 `credits` 余额查询通过（`mode: "direct-api"`，支持自动识别系统/环境代理）。
   - 端到端冒烟验证通过：`up --gpu T4`（约 10s 分配 `Tesla T4`, 15360 MiB）→ `run nvidia-smi`（通过 `/colab/tty` WSS 正常返回）→ `down` 彻底释放（`status` 确认 `sessions: []`，无孤儿实例残留）。
3. **关键实现约束（写入后续 Adapter 规范）**
   - `orca-colab up --name <x>` 会自动给会话名加上 `orca-colab-` 前缀（如 `smoke-test` → `orca-colab-smoke-test`）；因此 `colab` adapter **必须**以 `up --json` 返回的 `.name` 作为权威 `providerSessionId`，不得假设输入名与实际会话名一致。
   - 用户自有 GCP 项目首次使用直连模式时，必须启用 `colaboratory.googleapis.com`，否则 `POST /v1beta/runtimes` 返回 `403 SERVICE_DISABLED`；`colab` adapter 应在错误映射中识别 `SERVICE_DISABLED` 并输出明确的启用指引。

---

## 1. 设计原则与边界

1. **边界按多平台定，实现按单平台（Colab）做最简**
   - 统一命名空间：`compute`（CLI `orca compute ...`、MCP `compute_*`、状态模型带 `provider` 字段）。
   - 不补齐复杂的 Orca 通用 Plugin v2 沙箱宿主，也不提前做跨平台自动比价调度器；只做极简的 Compute Provider 插件发现与管理（本地目录 `~/.orca/compute/providers/` + `provider.json`）。
2. **主仓库零污染，外部插件复用 `orca-colab` 源码**
   - `swarm-orca` 仓库**不 vendor、不 submodule** `orca-colab` 源码；`colab` 作为外部 Provider 插件按需安装到宿主机 `~/.orca/compute/providers/colab/`（锁定 `orca-colab` commit SHA + 薄 adapter）。
   - 未来接入公司内部/私有训练平台时，同样作为私有 Provider 插件安装在宿主机，**零私有代码进入公开库**。
3. **双运行模式兼顾“开发极简”与“运行高效”**
   - 支持 `oneshot`（单次命令，适合快速接入简单脚本平台）与 `stdio-rpc`（按需懒启动的常驻 JSON-RPC 2.0 进程，0.5~2ms 延迟、复用长连接、支持流式日志推送、空闲自动退出回收内存）。
4. **遵守 `swarm-orca` 双层架构与公开库边界**
   - `orca/` 承载客户端主进程服务、RPC/IPC、CLI 与 UI 面板；`swarm/` 承载 Agent Skill、Swarm 编排生命周期联动与证据归档。
   - 任何 Google OAuth `client_secret`、账号凭据（`~/.orca-colab/google-oauth.json`）或私有配置绝不提交入库，也不向远程训练机同步本地密钥。

---

## 2. 总体架构

```mermaid
flowchart TB
  subgraph Agents["Agents & Users"]
    A1["Claude / Codex / Antigravity / Bot"]
    A2["Orca Desktop UI (Right Sidebar + Status Bar)"]
    A3["User / Swarm Scripts (orca compute CLI)"]
  end

  subgraph Platform["swarm-orca Compute Platform Layer"]
    MCP["Compute MCP Server (compute_* tools)"]
    CLI["orca/src/cli/handlers/compute.ts"]
    SVC["orca/src/main/compute/ (Service, Registry, Watchdog, Ownership, Guardrails)"]
    SWARM["swarm/ (compute-gpu Skill, Run 回收, delivery_archive 联动)"]
  end

  subgraph Providers["External Provider Plugins (~/.orca/compute/providers/<id>/)"]
    P1["colab/provider.json (薄封装 orca-colab, oneshot / stdio-rpc)"]
    P2["<future>/provider.json (Python/Node/Shell 任意语言 / 私有平台)"]
  end

  subgraph Backends["External Compute Backends"]
    B1["Google Colab Direct API + WSS"]
    B2["Future GPU / Training Platform"]
  end

  A1 --> MCP --> SVC
  A2 --> SVC
  A3 --> CLI --> SVC
  A1 --> SWARM
  SWARM --> CLI
  SVC --> P1 --> B1
  SVC --> P2 --> B2
```

### 为什么采用“外部 Provider 插件 + 双 Transport（`oneshot` / `stdio-rpc`）”？
- **语言无关 & 打包隔离**：`orca-colab` 是 Node ESM，而未来第二个训练平台很可能是 Python SDK（Modal / 火山 / 阿里云 PAI / Ray）或 CLI（Slurm / SSH）。独立进程边界完全不污染 `orca/node_modules`，也避开 Electron/Vite/asar 打包兼容问题。
- **运行效率无损耗**：
  - **`oneshot` 模式**：单次 `spawn` 约 40~80ms，相对远端 `up/sync/pull`（秒~分钟级）占比 `< 1%`，适合简单脚本型平台和初期快速调试。
  - **`stdio-rpc` 模式**：Orca 主进程在首次调用时懒启动 **1 个**常驻子进程走 stdin/stdout JSON-RPC 2.0，单次 RPC 仅 **0.5~2ms**，直接复用 OAuth token、HTTPS/WSS 长连接并支持实时日志流式推送；无活跃 GPU 实例且空闲超时后自动关闭进程，平时 **0 CPU / 0 内存**。
- **故障隔离**：单个 Provider 崩溃或网络卡死，不会拖垮 Orca 主进程（主进程可按需重启该 worker）。

---

## 3. 核心数据模型与 Provider 契约

统一类型定义落地在 `orca/src/shared/compute-types.ts`：

### 3.1 统一数据结构

```ts
export type ComputeProviderId = string // 如 'colab'，未来扩展 'modal' | 'slurm' | ...

export interface ComputeProviderCapabilities {
  id: ComputeProviderId
  displayName: string
  tiers: Array<{ id: string; label: string; accelerator?: string }>
  storageMode: 'copy' | 'shared_fs'
  supports: {
    jobs: boolean
    shell: boolean
    portForward: boolean
    quota: boolean
  }
}

export interface ComputeSession {
  id: string                    // 平台统一 ID: `${provider}:${providerSessionId}`
  provider: ComputeProviderId
  providerSessionId: string     // 如 Colab 权威 session 名（orca-colab-<name>）
  tier: string                  // 如 'T4' | 'L4' | 'A100'
  state: 'starting' | 'running' | 'stopping' | 'stopped' | 'zombie' | 'error'
  createdAt: string
  lastActivityAt?: string
  keepAlive?: boolean
  // 平台层附加归属（Provider 无需关心）
  owner?: {
    worktreeId?: string
    runId?: string
    taskId?: string
    hostId?: string
  }
  providerMeta?: Record<string, unknown> // 透传平台专有字段（如 Colab endpoint）
}

export interface ComputeJob {
  id: string
  sessionId: string
  provider: ComputeProviderId
  command: string
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'stopped'
  exitCode?: number | null
  startedAt?: string
  finishedAt?: string
  logPath?: string
}

export interface ComputeQuota {
  provider: ComputeProviderId
  unit: string                  // 如 'CCU' | 'USD' | 'gpu-hours'
  remaining?: number | null
  used?: number | null
  limit?: number | null
  updatedAt: string
}

export interface ComputeGuardrails {
  allowedTiers?: string[]
  maxConcurrentSessions?: number
  autoStopIdleMinutes?: number
  budgetLimit?: { unit: string; maxAmount: number }
}
```

### 3.2 Provider 插件清单（`provider.json`）与最小协议

每个外部 Provider 插件安装在 `~/.orca/compute/providers/<id>/`（也支持通过环境变量 `ORCA_COMPUTE_PROVIDER_DIRS` 附加私有/团队目录），根目录包含极简清单 `provider.json`：

```json
{
  "schemaVersion": 1,
  "id": "colab",
  "displayName": "Google Colab GPU",
  "version": "0.4.5",
  "transport": "oneshot",
  "command": ["node", "./adapter.mjs"],
  "serveCommand": ["node", "./adapter.mjs", "--serve"],
  "idleShutdownSeconds": 300
}
```

- `transport`: `"oneshot"`（Phase 1 默认）或 `"stdio-rpc"`（Phase 2/3 启用常驻进程，若配置了 `serveCommand` 则优先用常驻模式，异常退出可回退或重启）。
- **请求/响应格式**：
  - `oneshot`：`command <action> --json`（复杂参数走 stdin JSON），stdout 返回 `{ "ok": true, "data": ... }` 或 `{ "ok": false, "error": { "code", "message", "retryable?", "authRequired?" } }`。
  - `stdio-rpc`：换行分隔的 JSON-RPC 2.0（NDJSON），除标准 request/response 外，支持 `event` 通知帧（如 `job.log`、`session.changed`）实现 UI 实时流式推送。

**标准动作集**：

| Action | 输入要点 | 输出要点 | 对应 `orca-colab` 命令 |
|---|---|---|---|
| `capabilities` | `{}` | `ComputeProviderCapabilities` | 静态声明（T4/L4/A100/G4/H100、`copy`） |
| `doctor` | `{}` | `{ ready, authStatus, checks[] }` | `orca-colab doctor --json` + `auth status --json` |
| `auth` | `{ action: 'status'\|'login'\|'logout'\|'list'\|'switch', account? }` | `{ authStatus, account?, loginUrl? }` | `orca-colab auth <subcmd> --json` |
| `up` | `{ tier, name?, workdir?, providerOptions? }` | `ComputeSession` | `orca-colab up --gpu <tier> --json` |
| `list` | `{}` | `ComputeSession[]` | `orca-colab status --json` / `ls --json` |
| `down` | `{ providerSessionId }` | `{ released: boolean, state }` | `orca-colab down --session <id> --json` |
| `sync` | `{ providerSessionId, localPath, remotePath?, excludes? }` | `{ filesSynced, bytes }` | `orca-colab sync --session <id> --json` |
| `run` | `{ providerSessionId, command, cwd?, timeoutSec? }` | `{ exitCode, stdout, stderr }` | `orca-colab run --session <id> -- <cmd>` |
| `job` | `{ op: 'submit'\|'list'\|'logs'\|'wait'\|'stop', ... }` | `ComputeJob` / logs | `orca-colab job <op> --json` |
| `pull` | `{ providerSessionId, remotePath, localPath }` | `{ filesPulled, bytes, localPath }` | `orca-colab pull --session <id> --json` |
| `quota` | `{}` | `ComputeQuota` | `orca-colab credits --json` |

> **扩展兜底**：`up` / `job.submit` 均保留 `providerOptions?: Record<string, unknown>`，新平台特有的参数（如镜像名、队列名、挂载卷）直接透传，避免过早破坏通用 Schema。

---

## 4. `colab` 外部 Provider 插件与 OAuth 方案

### 4.1 安装与目录结构（不污染 `swarm-orca` 主仓库）
- 提供标准安装命令：`orca compute provider install colab`（或通用 `orca compute provider install <git-url|local-path>`），自动安装到 `~/.orca/compute/providers/colab/`：
  ```text
  ~/.orca/compute/providers/colab/
  ├── provider.json          # 清单（指向 adapter.mjs）
  ├── adapter.mjs            # 薄适配层（支持 oneshot 与 --serve stdio-rpc）
  └── upstream/              # 锁定 commit SHA 的 vzxxbacq/orca-colab（已移除第三方 token-relay）
  ```
- `adapter.mjs` 直接复用 `upstream/bin/orca-colab.mjs`（`oneshot`）或 `import upstream/bin/lib/*.mjs`（`stdio-rpc` 常驻模式，直接复用 OAuth/WSS 连接与内存态），无需重写任何 Colab API 协议。
- 平台层只在 `~/.orca/compute/ownership.json` 维护 `sessionId <-> (worktreeId, runId, taskId)` 归属映射与全局护栏配置，不侵入 `~/.orca-colab/` 内部文件格式。

### 4.2 OAuth 直连策略（零第三方中转）
- 禁用上游默认第三方 `token-relay`，强制使用用户自有 Google Cloud Desktop OAuth Client（非敏感 scope：`profile`、`email`、`https://www.googleapis.com/auth/colaboratory`），并在对应 GCP 项目启用 `colaboratory.googleapis.com`。
- 凭据通过以下任一方式配置在宿主机（绝不进入公开仓库）：
  - 本机 `~/.orca-colab/google-oauth.json`（`0600`）中的 `clientConfig: { clientId, clientSecret }`
  - 或环境变量 `ORCA_COLAB_CLIENT_ID` + `ORCA_COLAB_CLIENT_SECRET`

---

## 5. 分阶段实施路线与文件清单

### Phase 1：最小闭环（Compute 核心发现层 + `colab` 插件 `oneshot` + MCP + Skill）
目标：不改 Electron UI，先建立 `compute` 平台层 + 外部 Provider 发现机制，用 `oneshot` 模式跑通 `colab` 插件端到端。

- **新增文件（`swarm-orca` 仓库）**
  - `orca/src/shared/compute-types.ts`（统一契约、`provider.json` Schema 与错误码）
  - `orca/src/main/compute/provider-registry.ts`（扫描 `~/.orca/compute/providers/` 与 `ORCA_COMPUTE_PROVIDER_DIRS`，校验 `provider.json`）
  - `orca/src/main/compute/provider-transport.ts`（`oneshot` 子进程执行器，预留 `stdio-rpc` 接口）
  - `orca/src/main/compute/compute-service.ts`（统一门面、归属映射持久化、基础护栏校验）
  - `swarm/skills/compute-gpu/SKILL.md`（通用算力使用规范，指导 Agent 遵循“检查状态 → 同步 → 提交 job → 拉回结果 → 归档 → 释放”）
- **第一个外部 Provider 插件（`colab`）**
  - 落地 `adapter.mjs` 与 `provider.json` 到 `~/.orca/compute/providers/colab/`（复用已验证的 `upstream/`，确保以 `up --json` 返回的 `.name` 为权威 `providerSessionId`）。
- **MCP 接入**
  - 提供薄 `orca compute mcp`（stdio 入口），通过 `ComputeService` 暴露统一 `compute_*` 工具（`compute_doctor`、`compute_up`、`compute_sync`、`compute_run`、`compute_job_submit`、`compute_job_logs`、`compute_job_wait`、`compute_job_stop`、`compute_pull`、`compute_down`、`compute_quota`）。
- **验证标准**
  - 单元测试覆盖 `provider-registry`、`provider-transport` 与 `colab` adapter 的命令拼装、JSON 解析与错误映射（vitest，mock 子进程）。
  - 本机端到端跑通一次真实 Colab 流程：`doctor → up → sync → job submit/wait → pull → down`。

### Phase 2：CLI 统一化、`stdio-rpc` 常驻提速与 Watchdog
目标：进入 `orca` CLI 体系、启用 `stdio-rpc` 常驻进程提速并上线主进程常驻守护，解决孤儿实例与预算失控问题。

- **新增/改动文件**
  - `orca/src/cli/handlers/compute.ts`：实现 `orca compute <provider|doctor|auth|up|list|down|sync|run|job|pull|quota>`（全部支持 `--json` 与 `--provider`）。
  - `orca/src/cli/handler-group-manifest.ts`：注册 `compute` lazy handler group。
  - `orca/src/main/compute/stdio-rpc-worker.ts`：实现按需懒启动、JSON-RPC 2.0 复用、流式事件分发与 `idleShutdownSeconds` 空闲自动回收。
  - 升级 `colab` 插件的 `adapter.mjs --serve`：直接 `import` `upstream/bin/lib/*.mjs` 跑在 `stdio-rpc` 模式下，复用长连接与日志流。
  - `orca/src/main/ipc/compute.ts`：将 `ComputeService` 暴露给 Electron IPC 与 `orca serve` runtime RPC。
  - `orca/src/main/compute/idle-watchdog.ts`：主进程常驻定时器，按 `autoStopIdleMinutes` 检查活跃 session 与 job，无运行中 job 且超时则自动调用 `down` 并记录审计日志。
  - `orca/src/main/compute/guardrails.ts`：在 `up` 前统一拦截超并发数、禁用 GPU 档位、超预算上限的请求。
- **验证标准**
  - `orca/src/cli/handler-group-manifest.test.ts` 与新增 `orca/src/cli/handlers/compute.test.ts` 通过。
  - `stdio-rpc-worker` 单元测试覆盖懒启动、并发请求复用、异常重启与空闲退出。
  - Watchdog 单元测试覆盖“有 running job 不停机 / 空闲超时自动停机 / `keepAlive` 跳过”。

### Phase 3：原生 UI 面板与状态栏
目标：在 Orca 客户端可视化管理所有远程算力实例与实时任务。

- **新增/改动文件**
  - `orca/src/renderer/src/components/right-sidebar/ComputePanel.tsx`：
    - 顶部展示各 Provider 登录态与配额（如 Colab CCU）。
    - 实例列表：按 provider 分组展示卡型、运行时间、归属 worktree/run、一键停止。
    - 任务视图：展示运行中/历史 job、实时日志流、退出码。
    - 护栏设置抽屉：配置允许卡型、最大并发、空闲自动停机分钟数。
  - `orca/src/renderer/src/components/right-sidebar/right-sidebar-panel-content.tsx` 与 `use-right-sidebar-activity-items.ts`：挂载 Compute 面板入口。
  - 状态栏：展示当前存活远程 GPU 数量，点击直接切到 Compute 面板。

### Phase 4：Swarm 编排深度联动
目标：让远程算力成为 Swarm 自动化工作流的一等公民。

- **联动点**
  1. **Run / Worktree 归属自动注入**：`orca compute up` 自动读取当前 `worktree` 与绑定 Run 上下文写入 `owner`。
  2. **清理前自动回收**：在 `worktree-delivery` 收尾或 Run 退休时，调用 `orca compute list --json` 检查归属该 Run/Worktree 的存活实例，未设置 `keepAlive` 的自动释放或阻断提示。
  3. **产物归档**：在 `swarm/skills/compute-gpu/SKILL.md` 及辅助脚本中规范 `pull` 后的训练日志、指标与关键权重摘要，走 `swarm/delivery_archive.py` 写入证据目录与 SHA256 清单。

---

## 6. 未来接入第二个训练平台的路径验证

当未来要接入第二个平台（例如 `modal` 或内部 `slurm` 集群）时，按上述设计只需做 **2 件事**：
1. 写一个独立目录放进 `~/.orca/compute/providers/<name>/`（1 个 `provider.json` + 1 个 Python/Node/Shell 脚本实现 3.2 节的动作集，简单平台直接选 `"transport": "oneshot"` 即可）；
2. 重载或执行 `orca compute provider list` 即可识别生效（无需改动 `swarm-orca` 主仓库任何代码）。

**零改动复用**：`orca compute` CLI、`compute_*` MCP 工具、Right Sidebar 面板、Idle Watchdog、并发/预算护栏、Swarm Run 生命周期回收与证据归档。

---

## 7. 风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| Google Colab 内部 API 变更或风控 | `colab` provider 不可用 | 逻辑完全隔离在外部 `colab` 插件内，可独立升级或快速切换其他 provider |
| 用户未启用 GCP Colab API | `up` 返回 `403 SERVICE_DISABLED` | `colab` adapter 在错误映射中识别该错误并输出对应 GCP 启用链接 |
| Worker 异常退出导致 GPU 持续计费 | 浪费 CCU / 费用 | Phase 2 主进程常驻 `idle-watchdog` + Phase 4 Run 结束自动回收双保险 |
| 常驻子进程内存泄漏或僵死 | 面板无响应 | `stdio-rpc-worker` 配备空闲自动退出（`idleShutdownSeconds`）、请求超时与崩溃自动拉起 |
