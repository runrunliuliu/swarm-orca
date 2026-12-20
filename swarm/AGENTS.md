# AGENTS.md — 控制平面 code/

本目录是控制平面产物的 `code/`，也是源码仓库里的 `swarm-orca/swarm/`：**同一份文件、同一套相对路径**。
下面是**按本目录书写**的路径，两种情况都成立，不要先到主机别处搜索。

## 先读什么

| 要解决什么 | 读哪 |
| --- | --- |
| 任务身份、工作区隔离、何时不召集 Agent、两条互斥执行路径 | [entry paths](docs/entry-paths.md) |
| strict 启动授权、阶段与 owner、槽位 | [start grant](docs/design/start-grant.md)：现行授权是一次 mint，`run-create --grant` 与每次 `worker-start` 在服务端事务内校验（实现状态只见该文 §4）；[operator prepare](operator-prepare.md) 只负责材料、Operator 身份与 native plan。旧握手的 [protocol](strict-bootstrap-protocol.md) 与 [strict start](coordinator-strict-start.md) 已归档、工具已删除；`operator-runbook.md` 已删除 |
| 符号在哪一行 | [ORIENTATION.md](ORIENTATION.md)：符号 → 文件 + 行区间，`generate_orientation.py --check` 与代码不一致即失败 |
| 能力与入口总表、边界 | [README.md](README.md) |
| 测试与验收口径 | [reliability](docs/testing/reliability.md)、[strategy](docs/testing/strategy.md)；E2E 交什么证据按 [e2e evidence](docs/testing/e2e-evidence.md)，验收 Agent 与多 Agent 场景见[开发计划](docs/testing/agent-e2e-development-plan.md)（待实施） |

## 目录

- 本目录顶层 `*.py` 平铺同级，按裸模块名 import；相邻的 `*.json`（`worker-model-profiles.json`、
  `coordinator-model.json` 等）是运行时输入，不是示例。
- `docs/` 文档（`entry-paths.md`、`testing/`、`design/`、`measurement/`）；`skills/` 角色技能；
  `deploy/` 安装与发布；`supervisor/`、`swarm_ledger/`、`release_radar/` 是带 `__init__.py` 的子包，
  `field-guide/` 只有 `index.md`（模板，不含代码）。`evals/` 是 M0 只读反事实考题库与纯标准库
  判分器（`counterfactual_questions.json` + `score_counterfactual.py`），不调用任何在线模型。
- 两个位置不一样的地方，按你现在在哪读：
  - **源码检出**（`swarm-orca/swarm/`）：`tests/` 就在本目录下；上游 `orca/` 在上一级；私有政策在同级 `swarm/`。
  - **产物**（`code/`）：**没有** `tests/`、没有 `orca/`；私有政策是同级 `../private/`。
  **找不到就是没有**，不要用 `find /` 兜底。
- 产物根还有 `../private/`、`../overlay/`、`../workspace/`、`../MANIFEST.sha256`、`../.swarm-build.json`，
  由部署方读取；源码检出里没有同名目录。

## 私有政策入口

启动或续接交接必须给出**可读、版本固定**的私有政策入口（由当前部署产物解析出的那份），
并由接收方核验它能解析到正文；缺失时向交接方索取，不要从 cwd、父目录、同名目录或另一个
checkout 推导。具体路径属于部署或私有政策，不写进本文件。

## 技能

| 任务 | 入口 |
| --- | --- |
| Orca worktree、终端、repo、handoff | `orca skills get orca-cli` |
| 授权范围内自主选 GitHub issue，经 RPC 启动一个关联开发工作区 | [auto-evolve](skills/auto-evolve/SKILL.md)（明确要求开工即执行，否则预览；仍须核验授权与政策） |
| 原生消息、Task、Dispatch、生命周期 | `orca skills get orchestration` |
| 受监督 Swarm 准备、Coordinator 循环、恢复与记账 | [swarm-orchestration](skills/swarm-orchestration/SKILL.md) |
| strict software-development-v1 范围、进度与证据 | [software-development](skills/software-development/SKILL.md) |
| 单写者执行 + 只读辅导者双角色协议（4 固定检查点、2 轮止损） | [mentor-mode](skills/mentor-mode/SKILL.md)：角色细则见 [mentor](skills/mentor-mode/references/mentor.md) / [worker](skills/mentor-mode/references/worker.md) |
| 审查、合并、可选部署与 worktree 清理 | [worktree-delivery](skills/worktree-delivery/SKILL.md) |
| 高信噪比测试设计与评审（负向清单、单层不变量、共享契约测试、Reviewer 删减准则） | [test-discipline](skills/test-discipline/SKILL.md) |
| 已结束任务的事后 trace 复盘（只读，产出校验过的报告） | [issue-retrospective](skills/issue-retrospective/SKILL.md)：方法见 [method.md](skills/issue-retrospective/method.md)，报告由 `issue_retrospective_report.py` 校验 |
| 本地重建 Orca 客户端并重启（build → /Applications → restart） | [orca-local-redeploy](skills/orca-local-redeploy/SKILL.md) |

前两项由所选可执行文件按版本输出，本目录不复制其命令手册。访问被拒或连接失败就停止相关操作并报告原始错误：
不自动提权、不切换 runtime、不重启服务。

## 发布与部署

- `deploy/install.sh` 是新主机唯一该记的命令：默认只读，`3` 表示有待执行的变更，`--apply` 才发布并切指针。
  发布、切指针、重连技能、部署与重启服务各自是单独授权动作。
- `deploy/publish_control_plane.py` 只复制、哈希、记录，从不启动 Agent、Run、monitor 或服务。
- 源根不一定必须是 git 检出：主机把 workspace 当普通目录时，显式传 `--source-superproject none`。
  此时公共代码仍按 `swarm-orca` 的 commit 钉，私有输入按内容摘要钉，产物仍是 pin 来源；`auto` 下
  无法描述的源根仍是 `source-unpinned` 拒绝（“仓库坏了”和“本来就没有仓库”必须分开）。
  对可描述的源根声明 `none` 会被拒（`source-superproject-present`）。
- 本目录的文档按**产物布局**书写。发布时会检查产物里就地阅读的文档（`code/**` 与产物根文件）：
  相对链接必须能落到产物内的路径，不能落空的包括指向 `swarm/` 这类只在源码检出才有的目录；
  指向刻意不随产物发布的 `tests/`、`orca/` 的开发者引用除外（`source-layout-link`）。所以别写
  “到源码仓库根才有”的相对链接。

## 索引与搜索

`ORIENTATION.md` 是生成的（`python3 -B generate_orientation.py --write`，`--check` 拒绝漂移）：先用它回答
“在哪”，表里没有再去 grep，读到行区间后仍要打开源码确认。同一任务上，给了这条指针的会话比没有的少约
四成符号搜索、约四分之一的模型回合（口径见 [measurement](docs/measurement/orientation-pointer.md)）。

再往下是三条硬规则（判定表、实测数字与运行侧 hook 的对应关系见 [search discipline](docs/design/search-discipline.md)）：

- **递归搜索只许在自己 worktree 内**：`grep -r` / `rg` / `find` / `fd` 的目标越过 `cwd` 的 git 顶层就是
  一次空转回合（工作区根上有二十多个 checkout，25 s 都返不回来）；运行侧 hook 会拒绝并给出改写。
- **优先 `git grep`**（只读 tracked、有索引）；用 `rg` 就带 `--max-depth 3 -g '!node_modules' -g '!.git'`，
  或者用 `fast_search.py`（两处边界都替你带上，并把耗时打到 stderr）。
- **shell glob 必须加引号**（`--include='*.py'`、`--exclude='*.map'`），或者直接改用 `git grep`。
  空输出且退出码为 0 不等于“没有匹配”，除非搜索命令本身能证明它执行过：zsh 可能先拒绝未加引号的
  glob；展开先于该命令的重定向建立，命令尾部的 `2>/dev/null` 不会吞掉展开错误，但罩住整条管道或
  整个 `zsh -c` 的外层重定向可能隐藏诊断。管道末段（如 `head`）仍可能以 0 退出，让“搜索失败”
  看起来像“没有匹配”。
- **查 dispatch / task / worker 状态用 `orca orchestration worker-show|task-list`**，不要 grep 文件系统。

## 测试（仅源码检出）

上节的 `tests/` 只在源码检出里，产物不带测试，运行下面的命令要先回到 `swarm-orca/swarm`：

```bash
tests/run_blast.sh --range HEAD~1    # 默认：本 diff 能影响的模块
tests/run_offline.sh --modules a.b   # 点名模块
tests/run_offline.sh                 # 全量（可选的整体信号，不是每次改动都跑）
```

如实报告跑了什么：定向跑是定向结果，只有真正跑完全量才能说 offline PASS。

## Claims

写明验证了什么、用什么命令、得到什么答案。helper 成功、文件存在、离线测试通过都不是实机验收结论；
被跳过、被阻断或未知的步骤要说出来，不要省略。

归档的逐文件 SHA256 索引要**读回副本并重算**，而不是只写一份清单。读回校验只做读与重算，
不要在前面加全局 `sync`（NFS4 工作区上会停在 `D` 状态 `wchan iterate_supers` 不返回）；
需要落盘确认时对具体文件 fsync 后再 fsync 父目录，写法见
[auto-evolve](skills/auto-evolve/SKILL.md) 的 `scripts/rpc.py`。此约束不取消读回校验本身。

证据归档目录与 `worktree archive` 是两件事：前者是 `<archive root>/<name>/` 里的文件，后者只写
`isArchived`，不记路径、时间或文件。名字由 `delivery_archive.py` 机械派生（`issue-<编号>-<slug>`；Peer trial 用
`trial-<id>-<slug>`；重名加 UTC 时间戳）；一次调用追加 `<archive root>/index.jsonl`（append-only）并返回工作区 comment
值 `archived: <目录> at <时间>`，由调用方写入并读回。反查只读索引，按 issue 或 worktree selector
返回 `archived` / `none` / `unverified` / `unknown` 四态；本次没有证据归档必须显式声明
`none (<理由>)`，不能空字段或省略。操作细则见 [worktree-delivery](skills/worktree-delivery/SKILL.md) §5。
