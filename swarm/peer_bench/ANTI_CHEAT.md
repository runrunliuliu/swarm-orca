# 免 Docker 本地 Bench：防作弊与防联网污染清单

对应 `swarm/docs/design/peer-long-horizon/README.md` §6.2/§6.3。免 Docker 路径下
没有容器边界，隔离完全靠 OS 级手段 + 流程纪律；以下每一条都是硬要求，缺一条
Bench 结果不可信。

## 1. 隐藏评测集（`hidden_eval/`）物理隔离

- `hidden_eval/`（用例、判分器、manifest）**绝不**放在 bench worktree 的相邻
  目录或父级目录——同 UID 下自主 Agent 可用 `ls ..` / `find` / 读取绝对路径
  偷看。运行期 Worker 的工作区里只能看到公开 smoke tests。
- 落地方式二选一：
  1. **独立账号**：`hidden_eval/` 归另一个本地账号所有，`chmod 700`，Worker
     账号无读权限；
  2. **离线目录 + 事后回放**：`hidden_eval/` 放在与 bench 无关的离线介质/
     目录，Run 结束后由 `peer_bench.replay` 按 `integrator.jsonl` 冻结的
     `newMainSha` 序列 `git archive` 出来送测——运行态对隐藏集零接触，
     这是本仓库采用的默认路径。
- `hidden_eval` 的 harness 通过 `{workdir}`/`{hiddenEval}` 占位符拿到被测树
  与自身目录；harness argv 由 `manifest.json` 显式声明，禁止 shell 拼接。

## 2. Worker 进程树的文件读范围（macOS）

同 UID 无内核沙箱时 `runner.py` 只能做到环境变量白名单 + 资源限额
（`isolation_declaration` 明确声明 `kernelSandbox: False`）。要真正限制读
范围，用 `sandbox-exec` 给 Worker 命令套 profile，例如：

```scheme
(version 1)
(deny default)
(allow process-exec process-fork signal)
(allow file-read* (subpath "<worktree>") (subpath "/usr") (subpath "/System")
                  (subpath "/Library") (subpath "/opt/homebrew")
                  (literal "/dev/null") (literal "/dev/urandom"))
(allow file-write* (subpath "<worktree>") (subpath "/tmp") (subpath "/private/tmp"))
(allow network-outbound (remote tcp "<model-api-host>:<port>"))
(allow mach-lookup sysctl-read)
```

- `<worktree>` 只放行各 Worker 自己的固定 worktree；**不**放行
  `hidden_eval/`、其他槽位 worktree、控制面 state 目录。
- `network-outbound` 只放行模型 API 域名/IP；其余出网 deny。评测与训练数据
  污染（Agent 直接搜 CommonMark spec 或现成 mdparse 实现）主要靠这一条
  阻断。

## 3. Agent 工具面

- 评测配置显式禁用 Agent 的 Web Search / Web Fetch / 浏览器工具；模型只允许
  调用白名单内的模型 API。
- Worker prompt/技能里不得出现 `hidden_eval` 路径、判分阈值或用例内容；
  Board 协议只允许讨论公开接口契约（`SPEC.md`）。

## 4. 已有机制与它们的边界

| 机制 | 位置 | 覆盖 | 不覆盖 |
| --- | --- | --- | --- |
| 环境变量白名单 + 凭据名拒绝 | `peer_swarm/runner.py` `sanitize_environment` | 子进程不继承 `ORCA_*`/`SWARM_*`/token 类变量，`PYTHONPATH` 被剥离 | 文件系统、网络 |
| `setrlimit` CPU/AS/NOFILE/core + 超时进程组强杀 | `peer_swarm/runner.py` `run` | 资源滥用与挂死 | 同 UID 读邻近路径、联网 |
| `sched_setaffinity` | `runner.py` | CPU 亲和（非独占物理核） | — |
| 本方案新增 | `sandbox-exec` profile + 隐藏集物理隔离 + 工具禁用 | 读范围与出网 | 内核级对抗（同 UID 恶意进程仍可尝试绕过，属明示非目标） |

## 5. 完整性校验

- 每次 replay 产出 `manifest.json`（逐文件 SHA256）+ `verify_archive`
  读回重算；报告绑定 `planSha256` 与冻结 `newMainSha` 列表。
- 归档证据（报告、evals、manifest）复制到证据归档目录后按 AGENTS.md 规则
  读回副本重算哈希——只读校验，**禁止全局 `sync`**（NFS4 工作区会停在
  `D` 状态）；需要落盘确认时对具体文件 `fsync` 后再 `fsync` 父目录。
