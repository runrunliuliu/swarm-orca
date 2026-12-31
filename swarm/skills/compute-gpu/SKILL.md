---
name: compute-gpu
description: >-
  通过 Orca compute 平台在远程 Provider（当前为 colab）上申请 GPU 会话、同步代码、
  提交并等待 job、拉回产物、归档证据并释放实例。用于“用远程 GPU 跑这个任务”“colab 训练/
  推理”“compute up/run/pull/down”；不负责 Provider 插件的安装、OAuth 配置或主仓库改动。
---

# compute-gpu：远程算力使用规范

统一入口是 `compute_*` MCP 工具（`orca compute mcp` stdio 服务）或 ComputeService。
Provider 是外部插件（`~/.orca/compute/providers/<id>/`），平台只认统一契约；
本文以 `colab` 为例，其他 Provider 动作集相同、参数以 `capabilities`/`doctor` 返回为准。

## 铁律

1. **先 doctor，再 up**。`compute_doctor` 返回 `ready:false` 或 `AUTH_REQUIRED` /
   `SERVICE_DISABLED` 时停下来按 `remediation` 处理，不要盲目重试 `up`。
2. **会话即费用**。`up` 成功后立刻记录返回的 `id`（统一格式 `<provider>:<providerSessionId>`，
   例如 `colab:orca-colab-abc123`）。`id` 是平台侧寻址；`providerSessionId` 是上游裸名，
   传给 `compute_*` 工具时两者都接受（自动去前缀），但**归属记录与审计只认 `id`**。
   **任务结束必须 `compute_down`**，包括失败路径。
3. **产物先 pull 再 down，pull 失败也要 down**。训练日志、指标、权重摘要必须拉回本地并归档；
   `compute_pull` 失败时先重试一次，仍失败则**照样 `compute_down` 释放实例**（远端产物可再生，
   空转计费不可逆），并在报告中注明产物缺失。
4. **不在远端留密钥**。OAuth 凭据、token、`.env` 只在本机；`sync` 前检查排除规则
   （colab 不支持 `excludes` 参数，用 `.colabignore`），不把凭据文件推到远端。
   `localPath`/`pull` 的本地路径按**调用方 cwd** 解析，相对路径安全但建议传绝对路径。
5. **归属要写**。`compute_up` 的 `owner` 填当前 `worktreeId`/`runId`/`taskId`，
   供生命周期回收与审计。

## 标准流程

```text
compute_doctor            → ready? authStatus? checks?
compute_quota             → remaining CCU 是否够本次任务（可选但建议）
compute_up {tier, name?, owner}   → 记下 id = "<provider>:<providerSessionId>"
compute_sync {providerSessionId: id, localPath, remotePath?}
compute_job_submit {providerSessionId: id, command}   → jobId
compute_job_wait  {providerSessionId: id, jobId, timeoutSec}  → 终态
   （短命令可用 compute_run 一步拿 stdout/stderr/exitCode）
compute_job_logs / compute_pull   → 取回日志与产物
归档：产物 + 日志复制到任务 archive 目录，写 SHA256 清单（见 worktree-delivery §5）
compute_down {providerSessionId: id}  → 确认 released
```

## 失败处理

- `AUTH_REQUIRED` → 按 `remediation` 走 Provider 的登录流程（colab: `orca-colab auth login`），
  由人完成浏览器授权；Agent 不代填凭据。
- `SERVICE_DISABLED` → Provider 上游 API 未启用；把 `remediation` 链接交给用户，
  不要尝试其他绕过路径。
- `TIMEOUT` / `UPSTREAM_ERROR`（retryable）→ 最多重试一次；仍失败就 `compute_down` 释放
  可能已分配的实例，再上报。
- **重试前先对账**。`up`、`job_submit` 等非幂等调用超时或返回不明错误时，先 `compute_list`
  （colab: 上游 `status`）核对是否已有会话/job 落账，再决定重试——否则可能重复计费或
  重复提交。`down` 已确认 `released:true` 才算释放；`released:false` 或无确认字段时
  所有权记录保持 active。
- `GUARDRAIL_VIOLATION` → 护栏拦截（卡型/并发/预算），不要绕过；向用户说明哪条护栏。
- 任何情况下：**不确定实例是否存活时，先 `compute_list` 核对，再决定 `down`**。

## colab 特有注意

- `providerSessionId` 是 `up` 返回的 `.name`（自动带 `orca-colab-` 前缀），不要用入参 `name` 或上游 `id` 推断。
- colab `compute_sync` 不支持 `excludes` 参数（上游只认 `.gitignore`/`.colabignore`）；
  需要排除时在 `localPath` 里放 `.colabignore`，不要传 `excludes`（会被显式拒绝）。
- `compute_run` 的 `command` 在远端按 shell 执行；长任务一律走 `job submit/wait`。
- `quota` 返回的是**估算值**（`estimated: true`），余额以 `remaining` 为准但要注明 approximate。
- Colab 会话可能被平台回收（`state: zombie`）；`job_wait` 超时先 `compute_list` 看状态。
