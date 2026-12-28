# Peer Swarm 多机水平扩展方案设计（路线 A：面向 256–512 并发）

> **状态**：架构设计方案（2026-12-28）。
> 本文遵循公共仓库边界：不含私有主机名、账号、凭证、真实 Run/Task ID 或实机验收结论；所有路径均为本仓库源码/控制平面相对路径。本文档不构成部署、服务重启、Agent 启动或迁移既有 Run 的授权。
> 配套单机基线方案见 [README.md](README.md)。

---

## 1. 背景、定位与零单机回归不变量

### 1.1 为什么 512 并发无法在单机落地

[README.md](README.md) 解决了单执行主机上 **3–8 个并发 Agent** 长程协同退化的问题（代际换代、低噪 Board、串行确定性合入、静默与预算治理）。当并发规模扩大到 **256–512 个 Agent** 时，单机即使堆高配硬件也会先后撞上 5 道硬墙：

1. **内存与子进程开销**：`swarm-orca` 的每个 Worker 是真实的隔离 CLI/TUI Agent 进程（Claude / Codex / Pi / CodeBuddy）+ shell + 构建/测试子进程；按单槽位 1–2 GB 估算，512 并发需要 500 GB–1 TB 内存。
2. **OS PTY 与单进程事件循环瓶颈**：`orca` 为每个 Worker 分配真实 PTY（`node-pty`）；macOS 默认 `ptmx_max` 仅约 511，Linux 即使调大内核上限，512 路 PTY 流 + watcher + RPC 长连接压在单个 `orcad` Node 进程内也会引发事件循环抖动。
3. **Git Worktree 磁盘与 I/O 争用**：512 份并发 checkout 叠加依赖/构建产物与共享 `.git` 对象库锁竞争，单盘随机 I/O 极易打满。
4. **单机 SQLite 信箱锁竞争与串行合入队列雪崩**：单 SQLite 承载 512 并发读写会出现锁等待；更重要的是，**串行 `integrator.py` 每次跑 `verifyCommand` 哪怕仅需 2 分钟，1 小时最多合入 30 个分支**，512 个 Agent 产出的分支会瞬间把队列堵死并引发雪崩式 rebase 冲突。
5. **上游模型配额与计量失真**：单机本地日志解析无法做跨机 RPM/TPM 池化限流与实时全局预算熔断。

### 1.2 为什么选择“路线 A”（保留 `orca` 做单机计算节点）

多机扩展有两条技术路线：
- **路线 A（本方案）**：保留 `swarm-orca` 现有的异构 Provider 适配、固定 worktree 复用、代际换代与本地审计能力，把每台 Linux 主机变成一个 **16–32 并发的标准计算节点（Node Runner）**；仅把跨机共享的 **Board、Git + Merge Train、Model Proxy、轻量控制面** 抽成中心服务，通过 16–32 台节点横向堆到 256–512 并发。
- **路线 B（彻底容器化）**：放弃 `orcad`/PTY，重写为无头容器沙箱池（对齐微软 Agensh 原版栈），适合未来更高弹性或纯无头 API 场景，但改造成本等同重写执行层。

路线 A 的核心价值在于：**用最小改动复用现有单机投资，同时保证单机模式零回归**。

### 1.3 零单机回归不变量（硬约束）

本方案的所有实现必须遵守以下 5 条红线，确保单机用户完全无感：

1. **单机零外部依赖**：未显式开启多机配置时，不要求安装或启动 Postgres、远端 Board、Model Proxy 或 Node Agent；单机继续开箱即跑。
2. **`orca` 原生 SQLite Board 与 `start_grant` 强约束不降级**：远端 Board 作为独立后端实现，绝不为了迁就远端而削弱本地 SQLite 事务、配额校验或 `boardConfigHashOf` 绑定。
3. **默认配置向后兼容**：`schemaVersion: 1`（`fixed_roster_v1`）与单机 `schemaVersion: 2`（`rolling_generation_v1` + 本地 bare repo）保持行为完全等价。
4. **保持 pull-only 与审计边界**：无论单机还是多机，Board 均不向运行中 Worker 终端主动推送注入文本；新信息仅通过 Worker 主动拉取或下一代冷启动快照进入上下文。
5. **配额决策单点归属**：单机直连模式由 Orca 本地 `quota-routing` 负责；多机接入中心 `Model Proxy` 后由中心负责，节点本地关闭重复限流，避免双层决策打架。

### 1.4 明确非目标

- 不使用 `orca --on <env>` 或 SSH 从单一主控跨网遥控 512 个远程 PTY（链路脆弱且主控仍是单点瓶颈）；
- 不强绑定 Kubernetes（中心服务与 Node Agent 均以标准进程/容器形态交付，兼容裸金属、VM 与 K8s）；
- 不引入中心 Coordinator LLM 做任务拆解或主观合入审批；
- 不改变单机 `peer_controller.py` 薄生命周期 RPC 的职责定位。

---

## 2. 总体架构（16–32 Nodes × 16–32 Slots = 256–512 并发）

### 2.1 运行时拓扑

```text
                        +--------------------------------------------------------+
                        |              Central Services (共享基础设施)             |
                        |                                                        |
                        |  +----------------------+   +-----------------------+  |
                        |  | Global Control Plane |   |  Central Model Proxy  |  |
                        |  | - Plan/Stop 分发     |   |  - 全口径 Token 计量   |  |
                        |  | - 节点注册与心跳     |   |  - 跨机 RPM/TPM 限流   |  |
                        |  | - 全局预算汇总/熔断  |   |  - 出网域名白名单      |  |
                        |  +----------+-----------+   +-----------+-----------+  |
                        |             |                           |              |
                        |  +----------+-----------+   +-----------+-----------+  |
                        |  | Remote Board Service |   | Shared Git + Merge    |  |
                        |  | (HTTP/gRPC+Postgres) |   | Train Integrator Pool |  |
                        |  | - claim/fact/fail    |   | - Forgejo/Gitea main  |  |
                        |  | - patch_summary      |   | - 批量预合并 + 二分    |  |
                        |  | - 分区检索与快照     |   | - 独立验证机并行测试   |  |
                        |  +----------+-----------+   +-----------+-----------+  |
                        +-------------|---------------------------|--------------+
                                      | (HTTPS / Git / Proxy)     |
        +-----------------------------+---------------------------+-----------------------------+
        |                                     |                                                 |
        v                                     v                                                 v
+-------------------------------+   +-------------------------------+                 +-------------------------------+
| Worker Node #1 (16–32 slots)  |   | Worker Node #2 (16–32 slots)  |      ...        | Worker Node #N (16–32 slots)  |
| - node_agent.py (薄外壳)      |   | - node_agent.py (薄外壳)      |                 | - node_agent.py (薄外壳)      |
| - 本地 orcad + peer_runner.py |   | - 本地 orcad + peer_runner.py |                 | - 本地 orcad + peer_runner.py |
| - 本地固定 worktree 复用      |   | - 本地固定 worktree 复用      |                 | - 本地固定 worktree 复用      |
| - 本地代际换代 / 静默回收     |   | - 本地代际换代 / 静默回收     |                 | - 本地代际换代 / 静默回收     |
| - 不运行本地 integrator       |   | - 不运行本地 integrator       |                 | - 不运行本地 integrator       |
+-------------------------------+   +-------------------------------+                 +-------------------------------+
```

### 2.2 组件职责边界矩阵

| 组件 | 部署形态 | 是否调用 LLM | 持有状态 / 权限 | 单机模式对应物 | 故障半径 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Global Control Plane** | 中心单活（可主备） | 否 | Trial 元数据、节点租约、全局 `stop` 广播、汇总归档 | 本地 `plan.json` + `stop.v1.json` | 仅影响新指令下发与全局停止；已运行节点按本地 deadline 继续执行 |
| **Remote Board Service** | 中心无状态 API + Postgres | 否 | 持久化 Board 帖子、TTL 索引、审计访问日志 | `orca` 本地 SQLite Native Board | 节点写/读退避重试；不导致运行中 Worker 崩溃 |
| **Shared Git + Merge Train** | 中心 Git 服务 + 独立验证机池 | 否 | `main` 唯一写权限、合入队列、`integrator.jsonl` | 本地 bare repo + 本地 `integrator.py` | 仅暂停主干推进；Worker 仍可继续本地开发与推特性分支 |
| **Central Model Proxy** | 中心无状态代理集群 | 否 | 上游 API 凭据、全口径计量、限流与预算状态 | Worker 直连 + Orca 本地 `quota-routing` | 多副本负载均衡；单实例故障自动切换 |
| **Node Agent + 本地 `orcad`** | 每台 Worker 宿主机 1 套 | 否（控制面） | 本机 16–32 个固定 worktree、本地 `journal.v1.jsonl` | 现有单机 `peer_runner.py` + `peer_controller.py` | **严格隔离在单台机器**（损失 1/N 槽位，不牵连其他节点） |
| **Builder / Tester Worker** | 运行在 Node 固定 worktree 内 | 是 | 自身 worktree + 短生命周期 Board Token | 同单机 | 单槽位隔离，异常仅冻结该槽位 |

---

## 3. 四大核心拆分模块详细设计

### 3.1 Board 后端抽象与远端 Board 服务（`board.backend`）

#### 3.1.1 统一 `BoardClient` 抽象（零单机改动）
在 `swarm/peer_swarm/` 新增 `board_client.py` 抽象层，向下屏蔽两种后端，向上为 `board_protocol.py`、`integrator.py` 与冷启动快照提供完全一致的接口：

- **`local_orca`（默认）**：直接调用 `orca orchestration board-inspect`（保持现有单机路径零变更）。
- **`remote_http`（多机启用）**：通过标准库 `urllib.request` 调用中心 Board HTTP API（JSON over HTTPS + Bearer Token）。

Worker 侧通过 `board-usage-v2-collab` preamble 拿到的发帖/查帖命令：
- 单机仍为 `orca orchestration board-post|list|read`；
- 多机为注入到 Worker 环境的轻量只读/读写 CLI（例如 `swarm-board post|list|read|search`），**不向 Worker 暴露控制平面内部路径或数据库凭据**。

#### 3.1.2 远端 Board API 最小契约
中心 Board 服务仅需暴露 6 个幂等/只读端点（底层 Postgres 表结构与现有 `orchestration_boards` / `board_posts` 语义对齐）：

| 端点 | 权限主体 | 语义 |
| :--- | :--- | :--- |
| `POST /v1/trials/{trialId}/posts` | Worker（短生命周期 Token） | 发帖（带 `Idempotency-Key` 防网络重试重复）；服务端直接执行 `bodyMaxBytes` / `titleMaxBytes` 与 `evidence=` 基础校验 |
| `GET /v1/trials/{trialId}/posts` | Worker / Observer | 支持 `tag`、`scope_prefix`、`since_seq`、`active_only`、`limit` 游标分页（避免 512 并发全表拉取） |
| `GET /v1/trials/{trialId}/posts/{postId}` | Worker / Observer | 读取单帖正文（记录审计访问行） |
| `GET /v1/trials/{trialId}/search` | Worker / Observer | 基于 Postgres 全文/三元组索引的按关键词与锚点检索 |
| `GET /v1/trials/{trialId}/snapshot` | Node Runner / Integrator | 返回服务端预编译的紧凑冷启动快照（支持 `module` 过滤参数与 `maxBytes` 硬截断） |
| `POST /v1/trials/{trialId}/claims/expire` | 后台定时任务（非 Worker） | 周期性标记超 TTL、已 `retire` 或已 `merge_ok` 的 `claim` 为失效 |

#### 3.1.3 512 并发下的 Board 抗噪与分级快照
单机 4–8 并发下可以把全量活跃信息塞进 16 KB 冷启动快照；512 并发下活跃 `claim` 本身就可能超过数百条，直接全量注入会淹没 Worker 上下文。因此远端 Board 必须引入**两级快照裁剪**：
1. **全局摘要区（固定 ≤ 4 KB）**：当前 `main` HEAD、最近 10 条合入/冲突状态、全局高频 `fail` 锚点（按 `(xN)` 折叠）。
2. **模块相关性区（固定 ≤ 12 KB）**：若 `plan` 为节点或槽位指定了 `focusScopes`（目录/模块前缀），优先展示同模块与邻接模块的活跃 `claim`、待回应 `suggestion` 和折叠 `fact`；未指定时按最近活跃度截断并提示 Worker 用 `search --scope` 按需检索。

---

### 3.2 单机 Node Runner 下沉（`node_agent.py`）

#### 3.2.1 为什么采用“薄外壳”而不是改造 `peer_runner.py` 内核
`swarm/peer_swarm/scheduler.py` 与 `controller.py` 已经具备完善的 `flock`、append-only `journal.v1.jsonl`、崩溃恢复、固定 worktree 复用与单槽位故障隔离。如果把跨机网络逻辑直接写进 `scheduler.py`，会同时污染单机稳定性与可测试性。

因此多机模式下，每台 Worker 宿主机运行一个极薄的 **`swarm/peer_swarm/node_agent.py`**（纯 Python 标准库）：
1. **启动与注册**：读取节点配置（`controlPlaneUrl`、`nodeId`、`capacitySlots`、`tokenFile`），向 Global Control Plane 注册并领取属于本节点的 `node-plan.v2.json`（仅包含分配给本机的 16–32 个槽位定义，其余字段与单机 `plan.v2.json` 完全一致）。
2. **托管本地 `peer_runner.py`**：把领到的计划落盘，按单机完全相同的方式拉起本机 `orcad`（若未就绪则 fail-closed 报错，不自动隐式提权）与 `peer_runner.py`。
3. **心跳与全局停止透传**：每 15–30 秒向控制面上报本机 `overview` 摘要（活跃槽位数、累计代数、故障冻结槽位、磁盘/内存水位）；若控制面下发 `stop` 指令（如全局预算耗尽或人工中止），`node_agent.py` 直接在本地写入标准 `stop.v1.json`，触发本机 `peer_runner.py` 执行平滑 `cutoff → drain → archive`。
4. **产物回收**：本机归档完成后，将 `trial-summary.json`、`generations.v1.json` 与 SHA256 清单上传至中心归档存储（对象存储或共享只读归档目录）。

#### 3.2.2 单机槽位上限建议
- 单台 64 vCPU / 128–256 GB RAM / NVMe SSD 的 Linux 宿主机，建议承载 **16–32 个并发槽位**（留足并行编译与测试突发内存余量）；
- 512 并发 = **16 台 × 32 槽位** 或 **32 台 × 16 槽位**；
- 节点内继续复用单机的固定 worktree 与 `git clean -ffdx` 策略，避免频繁 `git worktree add` 引发的磁盘与扫描抖动。

---

### 3.3 共享 Git 主干与 Merge Train 合入引擎

这是 512 并发场景下**最容易被低估、但决定成败的核心模块**。

#### 3.3.1 吞吐量瓶颈测算
- 假设每个 Worker 平均每 30–60 分钟产出一个可合入分支，512 个并发 Worker 每小时将产生 **500–1,000 个候选分支**（即每分钟 8–16 个）。
- 单机串行 `integrator.py` 每次 `rebase + verifyCommand` 耗时 2 分钟时，吞吐上限仅为 **30 分支/小时**，供需相差 20–30 倍。

#### 3.3.2 两级合入架构：模块分区 + Merge Train
将 `integrator.py` 拆为**独立部署的 Merge Train 服务**（前端调度器 + 一组无状态编译验证机 Verifier Pool）：

1. **前置快筛（无编译开销）**：
   - 从 Remote Board 消费 `patch_summary`，先做确定性规则校验（`branch=`、`head_sha=`、`evidence=` 非空且非占位符）；
   - 通过 `git diff --name-only origin/main...<head_sha>` 检查改动路径：若超出该槽位声明的写范围或触碰受保护文件，直接拒收并写 `rejected_scope_violation`。
2. **冲突预检与批量打包（Batching）**：
   - 按 FIFO/优先级从队列取出最多 `K` 个（默认 `K = 8–16`）**文件变更集互不相交**的候选分支，组成一个 Batch；
   - 在隔离 worktree 上基于当前 `origin/main` 依次试合（写入 `Peer-Source-Sha` trailer）；遇到冲突的单个分支当场摘出记 `merge_conflict`，不阻塞整批。
3. **并行验证与二分隔离（Bisection）**：
   - 将整个 Batch 的合成提交派发给 Verifier Pool 跑 `verifyCommand`（复用 `runner.py` 沙箱与 `setrlimit` 约束）；
   - **整批通过**：一次 `git push origin HEAD:refs/heads/main`（CAS fast-forward）原子合入全部 `K` 个分支，吞吐直接放大 `K` 倍；
   - **整批失败**：自动将 Batch 二分拆成两半并行复验（`O(log K)` 轮定位），把真正导致回归的坏分支精确摘出记 `merge_fail`，其余健康分支继续合入 `main`。
4. **投机流水线（Speculative Pipeline，可选）**：
   - 当 Batch #1 正在 Verifier #1 上跑测试时，调度器已基于 Batch #1 的预合并 HEAD 组装 Batch #2 并在 Verifier #2 上并行验证；若 Batch #1 失败，则丢弃 Batch #2 的投机结果并基于新 `main` 重建。
5. **幂等对账与防污染**：
   - 保留 [README.md](README.md) 中的 `Peer-Source-Sha` trailer 机制，服务崩溃重启时扫描 `origin/main` 近期提交做幂等对账；
   - 中心 Git（Forgejo/Gitea）对 `main` 开启分支保护，仅允许 Integrator 服务账号推送（凭据通过 `bearerFile` 注入，不进环境变量）；
   - 合入结果写入中心 `integrator.jsonl` 与只读状态接口，供 Remote Board 同步 `claim` 完结状态与冷启动快照，**Integrator 自身不冒充 Worker 发帖**。

---

### 3.4 中心 Model Proxy 与全局配额治理

512 并发下必须将模型流量收口到中心代理层（可参考 Agensh `core/proxy/model_proxy.py` 的无状态设计）：

1. **凭据隔离**：Worker 节点不持有任何真实上游 API Key，只持有绑定 `(trialId, nodeId, slotId)` 的短生命周期 Proxy Token；上游多账号/多供应商 Key 仅保存在中心 Proxy。
2. **全口径实时计量**：直接解析 Anthropic Messages / OpenAI Responses & Chat Completions 的 JSON 与 SSE 流式响应，按 `usage_id` 去重写入中心计量表（含失败/中断流式输出与 `tester` 槽位），彻底解决多后端 CLI 日志格式分裂与 `tokens=None` 问题。
3. **跨机 RPM/TPM 池化调度**：统一管理上游账号池的 `5h / 1d / 7d` 窗口与人类保留配额；某上游通道触发 429 时在代理层平滑退避或切换同等级备用池，避免 512 个 Worker 同时惊群重试。
4. **全局预算硬熔断**：当全 Trial 累计 Token/费用达到 70% / 90% 时更新全局快照预警；达到 100% 时 Proxy 拒绝新请求（返回确定性 `402 budget_exhausted`）并通知 Global Control Plane 向所有 Node Agent 广播 `stop.v1.json`。
5. **出网白名单（尤其用于 Bench）**：在无 Docker 环境下配合节点侧网络策略，仅放行至中心 Proxy、中心 Board 与中心 Git 的连接，阻断 Worker 访问公网搜索答案。

---

## 4. Plan Schema 扩展与向后兼容设计

在 [README.md](README.md) 的 `schemaVersion: 2` 基础上，通过**全部可选且默认指向单机**的扩展字段接入多机能力：

```jsonc
{
  "schemaVersion": 2,
  "board": {
    "enabled": true,
    "backend": "local_orca",            // 缺省 "local_orca"；多机显式设为 "remote_http"
    "remote": {                         // 仅 backend == "remote_http" 时必填
      "endpoint": "https://board.internal/v1",
      "tokenFile": "/run/secrets/board.token",
      "focusScopes": ["src/parser/", "src/lexer/"],
      "snapshotMaxBytes": 16384
    }
  },
  "integration": {
    "enabled": true,
    "mode": "local",                    // 缺省 "local"；多机显式设为 "external"
    "remoteUrl": "https://git.internal/org/repo.git",
    "mainBranch": "main",
    "branchPrefix": "peer/",
    "mergeTrain": {                     // 仅中心 Integrator 读取，节点侧忽略
      "batchSize": 12,
      "maxSpeculativeBatches": 2,
      "verifierConcurrency": 4
    }
  },
  "cluster": {                          // 缺省省略即单机模式
    "enabled": true,
    "controlPlaneUrl": "https://cp.internal/v1",
    "nodeId": "node-01",
    "nodeTokenFile": "/run/secrets/node.token",
    "modelProxyUrl": "https://proxy.internal/v1",
    "disableLocalQuotaRouting": true    // 强制避免与中心 Proxy 双重限流
  }
}
```

### 4.1 Fail-Closed 校验规则
- `board.backend == "local_orca"` 时若出现 `board.remote` 字段，直接拒绝启动（防止误以为连了远端实际写到本地）。
- `board.backend == "remote_http"` 时必须提供可读的 `tokenFile` 且启动前探活 `/healthz`，失败即退出，不静默降级回本地 SQLite。
- `integration.mode == "external"` 时，节点侧 `scheduler.py` **严禁启动本地 `integrator.py`**；同时要求 `integration.remoteUrl` 为非本地路径 URL。
- `cluster.enabled == true` 且配置了 `modelProxyUrl` 时，必须显式设置 `disableLocalQuotaRouting: true`，否则拒绝启动。

### 4.2 执行器无关的中心协议边界（向路线 B 平滑演进约束）

为保证未来若从路线 A（`orcad` 宿主机节点）演进到路线 B（Docker / K8s / Firecracker 无头容器沙箱）时**4 个中心服务 100% 复用、零重构成本**，从 C0 起必须钉死以下 4 条协议边界：

1. **中心 API 零 `orcad` 概念泄漏**：Global Control Plane、Remote Board、Merge Train 与 Model Proxy 的请求/响应契约及持久化表结构**仅允许使用逻辑标识**（`trialId`、`nodeId`、`slotId`、`generation`、`branch`、`headSha`），**严禁**出现 `terminalHandle`、`worktreeId`、`orcad` RPC 字段或宿主机本地绝对路径。
2. **标准 4 接口入网（支持 A+B 同集群混跑）**：任何执行节点只要实现「Control Plane 注册/领 Plan/心跳/收 `stop`」「Remote Board HTTP Client」「Git 特性分支推送」「Model Proxy 环境变量注入」即可加入集群；路线 A 的 `orcad` 节点与路线 B 的无头容器节点可在同一个 512 并发 Trial 中混跑并灰度替换。
3. **Worker 侧 CLI 契约稳定**：多机模式下 Worker 仅依赖统一薄命令与标准环境变量（`swarm-board`、标准 `git`、Proxy Endpoint），不感知底层执行器是 `orcad` PTY 还是无头容器。
4. **静态契约门禁**：在 C0/C1 的中心服务 Schema 与契约测试中显式禁止非逻辑标识字段进入中心 Wire Contract，防止实现期意外耦合。

---

## 5. 512 并发容量规划与故障恢复矩阵

### 5.1 典型 512 并发资源配比参考

| 角色 | 建议规模 | 单机参考规格 | 核心瓶颈指标 |
| :--- | :--- | :--- | :--- |
| **Worker Nodes** | 16–32 台（每台 16–32 槽位） | 64 vCPU / 128–256 GB RAM / 1 TB NVMe | 内存峰值（并行测试）、磁盘随机写 |
| **Merge Train Verifier Pool** | 4–8 台 | 32–64 vCPU / 64–128 GB RAM / NVMe | 单次 `verifyCommand` 耗时与吞吐 |
| **Remote Board + Postgres** | 2 API + 1 主 1 从 DB | 8–16 vCPU / 32 GB RAM / NVMe | 写 QPS、全文检索延迟 |
| **Shared Git (Forgejo/Gitea)** | 1 高配主机（可配缓存镜像） | 16–32 vCPU / 64 GB RAM / NVMe + 10GbE | 512 并发 `git fetch` 带宽与对象包压缩 CPU |
| **Central Model Proxy + Control Plane** | 2–4 无状态副本 | 8–16 vCPU / 16–32 GB RAM | 长连接并发数与 SSE 转发带宽 |

> **网络与 Git 细节提示**：512 个槽位同时冷启动 `git clone` 会瞬间打满 Git 服务器 CPU/带宽；节点侧应使用**单机只读裸仓库缓存（`git clone --reference` / 本地 mirror 定期 `fetch`）**，各固定 worktree 仅从本机缓存共享对象，再与中心远端同步引用，可将中心 Git 压力降低一个数量级。

### 5.2 故障恢复矩阵

| 故障场景 | 系统行为 | 不变量保障 |
| :--- | :--- | :--- |
| **某台 Worker Node 宕机或失联** | Control Plane 在心跳超时（如 90s）后标该节点 `lost`，仅释放其账面槽位并记录 gap；其余 N-1 台节点无感知继续运行 | 故障严格隔离在单节点；不触发全局中止 |
| **Worker Node 与控制面短暂断网** | 节点内 `peer_runner.py` 继续推进当前代；`node_agent.py` 指数退避重试心跳，超时不自动改写本地 `trialDeadlineAt` | 不因短暂网络抖动误杀健康 Worker |
| **Remote Board 服务短暂不可用** | `board_client.py` 带 `Idempotency-Key` 有限次退避重试；超过窗口后仅阻塞新代冷启动快照，不强杀已运行代次 | 不产生重复帖子、不静默降级到本地 SQLite |
| **Merge Train 调度器崩溃** | 重启后扫描 `origin/main` 近期 `Peer-Source-Sha` trailer 与 `integrator.jsonl` 做幂等对账，未完成的 Batch 重新入队 | 不重复合入、不因空 rebase 误判失败 |
| **某台 Verifier 编译机宕机** | Merge Train 将该 Batch 超时重派到其他健康 Verifier；`main` 状态不受影响 | 不因单验证机故障污染主干 |
| **全局预算达到 100%** | Model Proxy 立即停止放行新上游请求并返回 `402 budget_exhausted`；Control Plane 广播 `stop.v1.json` 到所有 Node Agent 触发平滑排空与归档 | 预算硬上限不击穿，已产出分支可完成归档 |

---

## 6. 分阶段实施路径（C0 → C4）与阶梯验证

**前置依赖**：先完成单机 [README.md](README.md) 的 **M0–M4**，确保单机代际换代、低噪 Board 协议、`integrator.py` 与本地 Bench 闭环跑通。

| 阶段 | 核心交付物 | 涉及代码层 | 验证门槛 |
| :--- | :--- | :--- | :--- |
| **C0：抽象与零回归地基** | 抽出 `board_client.py`（先只实现 `local_orca`）；`plan.py` 接入可选 `board.backend` / `integration.mode` / `cluster` 字段、fail-closed 校验与 §4.2 执行器无关中心契约定义 | `swarm/peer_swarm/` | 单机全部 D 级离线测试 + `tests/run_blast.sh` 全绿，验证零单机行为变化；静态检查中心契约不含 `orcad` 私有字段 |
| **C1：Remote Board 服务** | 实现独立 HTTP + Postgres Board 服务、`remote_http` 客户端、分区冷启动快照与短生命周期 Token 鉴权 | 新增独立服务目录 + `swarm/peer_swarm/board_client.py` | 与 `local_orca` 跑**同一套共享契约测试**，验证词表校验、TTL、锚点折叠、幂等重试及 §4.2 零 `orcad` 字段泄漏 |
| **C2：External Integrator + Merge Train** | 将 `integrator.py` 升级为可独立部署的 Merge Train（支持 Batch 预合并、并行 Verifier、失败二分与 `Peer-Source-Sha` 幂等）；节点支持 `integration.mode: "external"` | `swarm/peer_swarm/integrator.py` + 独立 Verifier Runner | 离线模拟 64 个并发分支（含冲突、单坏提交、中途崩溃）验证吞吐放大与零主干污染 |
| **C3：Node Agent + Model Proxy** | 实现 `node_agent.py`、极薄 Global Control Plane 与中心 Model Proxy（全口径计量 + 限流 + 预算熔断） | `swarm/peer_swarm/node_agent.py` + 中心 Proxy/CP | 2 节点本地/局域网 stub 联调：验证节点注册、断网恢复、单节点宕机隔离与全局 `stop` 广播 |
| **C4：阶梯实机压测与 Pareto 验收** | 按 **2 机 32 并发 → 4 机 128 并发 → 16 机 512 并发** 阶梯放大，沿用 [README.md §6](README.md) 的同栈对照与冻结 `main` 离线重放判分 | 部署与 Bench 验收脚本 | 产出各规模下的合入吞吐、冲突率、Board 噪音比、全口径 Token 成本与时间/成本双 Pareto 曲线 |
