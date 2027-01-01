# ORIENTATION（生成文件，不要手改）

由 `swarm/generate_orientation.py --write` 生成；`--check` 与代码不一致即 `exit 2`。
只放**位置**（路径 + 行区间），不放代码：代码只有一份，索引可以验证。

## 最短必读顺序

1. 本文件「目录布局」与「入口 argv」——先知道文件在哪、这一步跑什么。
2. `docs/design/start-grant.md`：现行启动凭据设计；实现状态只见该文 §4。
3. 旧握手的阶段/槽位正文已移出本仓：`strict-bootstrap-protocol.md` 与 `coordinator-strict-start.md` 只保留归档提示，`operator-runbook.md` 已删除，不再是必读入口。
4. 需要看实现时，用下面「符号索引」里的行区间直接读，**不要先 grep 名字**。

## 目录布局（文件在哪）

本目录是产物的 `code/`，也是源码仓库的 `swarm-orca/swarm/`：同一份文件、同一套相对路径，
两处都成立。下面的路径都相对本目录，**不要到主机别处或全盘 `find` 里找**。

| 要查什么 | 位置 |
| --- | --- |
| 入口选择、测试与验收、设计、度量 | `docs/`（`entry-paths.md`、`testing/`、`design/`、`measurement/`） |
| 协议与历史入口 | 现行启动授权是 `docs/design/start-grant.md`；本目录顶层的 `strict-bootstrap-protocol.md`、`coordinator-strict-start.md` 只保留归档提示，`operator-runbook.md` 已删除 |
| 启动器与工具 | 本目录顶层 `*.py`（平铺同级，按裸模块名 import） |
| 运行时输入（模型、runtime、白名单） | 同级的 `*.json`（`worker-model-profiles.json`、`coordinator-model.json`） |
| 角色技能 | 项目技能在 `skills/`（`swarm-orchestration`、`software-development`、`worktree-delivery`）；`orca-cli`、`orchestration` 由所选 `orca` 可执行文件通过 `orca skills get ...` 提供，本仓不复制正文 |
| 安装、发布、下位服务 | `deploy/`（`install.sh`、`publish_control_plane.py`）；`supervisor/`、`swarm_ledger/`、`release_radar/`、`field-guide/` |
| 符号在哪一行 | 本文件「符号索引」 |

不在本目录的：上游 `orca/` 快照、`tests/`（只在源码检出里，产物不带）、私有政策 `swarm/`
（产物里是同级 `../private/`）。产物根还有 `../overlay/`、`../workspace/`、`../MANIFEST.sha256`、
`../.swarm-build.json`，由部署方读取。

## 入口 argv

```bash
python3 -B <swarm>/coordinator_launch.py start-grant-mint --record-file <path> --from <handle> --json
python3 -B <swarm>/coordinator_launch.py start-grant-state --grant <grant_id> --json
```

## 动作 → 入口命令路由（16 项：`--check` 核验目标脚本与子命令存在）

| 动作 | 入口命令（相对本目录） | 目标脚本 |
| --- | --- | --- |
| 核验地图与 field-guide 指针（只读） | `python3 -B generate_orientation.py --check` | `generate_orientation.py` |
| 按 diff 跑最小影响面离线测试 | `tests/run_blast.sh --range <base_sha>` | `tests/run_blast.sh` |
| 按点名模块跑离线单测 | `tests/run_offline.sh --modules <area.test_mod>` | `tests/run_offline.sh` |
| 签发 / 查询 start-grant 凭据 | `python3 -B coordinator_launch.py start-grant-mint ... --json` / `start-grant-state ... --json` | `coordinator_launch.py` |
| 运行原生启动前置检查 | `python3 -B native_preflight.py --contract <path>` | `native_preflight.py` |
| worktree 内有界搜索（带耗时） | `python3 -B fast_search.py <pattern> --path <dir>` | `fast_search.py` |
| 解释 search_guard 拦截原因 | `python3 -B search_guard.py --explain --command '<cmd>'` | `search_guard.py` |
| 解释 sleep_guard 拦截原因 / sleep 轮询改写 | `python3 -B sleep_guard.py --explain --command '<cmd>'` | `sleep_guard.py` |
| 创建 / 反查交付证据归档 | `python3 -B delivery_archive.py create / lookup / none --root <archive_root> ...` | `delivery_archive.py` |
| 交付前置核验 / 收尾回执（只读） | `python3 -B delivery_closeout.py preflight --repo <worktree>` / `receipt --root <archive_root> --issue <n> ...` | `delivery_closeout.py` |
| 提取事后复盘事实 / 校验报告对 | `python3 -B session_retrospective.py --worktree <dir>` / `issue_retrospective_report.py --facts <f> --report <r> --markdown <m>` | `issue_retrospective_report.py` |
| 新主机只读体检（不加 --apply） | `bash deploy/install.sh --source-root <workspace>` | `deploy/install.sh` |
| 反事实评测尺证据锚点预检 | `python3 -B evals/score_counterfactual.py --preflight --repo-dir ..` | `evals/score_counterfactual.py` |
| Auto Evolve tick 只读快照与计划预演 | `python3 -B auto_evolve_tick.py --state-dir <dir> --metadata <file> --runtime-id <id> --authorization-file <file> --dry-run` | `auto_evolve_tick.py` |
| Auto Evolve 状态查询与晨报（只读） | `python3 -B auto_evolve_cli.py status --state-dir <dir>` / `auto_evolve_cli.py report --state-dir <dir>` | `auto_evolve_cli.py` |
| Auto Evolve live 只读发现与运行摘要 | `python3 -B auto_evolve_live.py run --dry-run ...` / `auto_evolve_live.py summary --host-config <path>` | `auto_evolve_live.py` |

## 高频故障 → 最小排查命令（12 项：仅收录已确认特征，`--check` 核验锚点存在）

| 故障特征（confirmed） | 最小只读排查命令 | 规范锚点 |
| --- | --- | --- |
| 单测报错 `worker_profiles_pin_source_mismatch`（继承宿主环境变量） | `printenv SWARM_WORKER_PROFILES RSI_CHECKER_TEST_ROOT`（改用 `tests/run_blast.sh` / `tests/run_offline.sh`） | `coordinator_worker_profiles.py`、`field-guide/index.md` |
| 触发 `search_guard`/`sleep_guard` 命令护栏拒绝（越界递归搜索 / sleep 轮询等待） | `python3 -B search_guard.py --explain --command '<cmd>'` 或 `python3 -B sleep_guard.py --explain --command '<cmd>'`（搜索改用 `git grep`/`fast_search.py`；sleep 改用 `check --wait`/`wait_for_file.py`/`wait_pane.py`） | `search_guard.py`、`sleep_guard.py`、`docs/design/search-discipline.md`、`docs/design/sleep-guard.md` |
| 未引号 glob 管道空输出且 `exit 0`（如 `grep --include=*.py` 接 `head`） | `git grep -n '<pattern>' -- '*.py'`（空输出+0 不等于无匹配，先核验命令实际执行） | `AGENTS.md`、`docs/design/search-discipline.md` |
| 归档 SHA256 读回校验 / 禁止全局 `sync`（NFS4 卡 `iterate_supers`） | `python3 -B delivery_archive.py lookup --root <archive_root> --issue <n>`（读回重算 SHA256；落盘仅单文件+父目录 `fsync`） | `delivery_archive.py`、`skills/worktree-delivery/SKILL.md` |
| 索引漂移 `ORIENTATION.md is stale`（`--check` 返回 `exit 2`） | `python3 -B generate_orientation.py --check`（确认漂移后用 `--write` 重生，不手改） | `generate_orientation.py`、`docs/measurement/orientation-pointer.md` |
| 发布检查报 `source-layout-link`（文档相对链接指向源码根） | `python3 -B deploy/publish_control_plane.py --help`（相对链接必须落于产物 `code/` 布局） | `deploy/publish_control_plane.py`、`AGENTS.md` |
| 安装体检 `install.sh` 返回退出码 `3`（有待应用变更） | `bash deploy/install.sh --source-root <workspace>`（报告待应用变更，未经授权不加 `--apply`） | `deploy/install.sh`、`AGENTS.md` |
| Worker pane 静默或 `stop_unverified`（无法证明进程死亡） | `orca orchestration worker-show --dispatch <id>`（记 `unknown` 不判失败，不自动重派） | `docs/design/issue-sedimentation.md`、`field-guide/index.md` |
| 验收判 `failed: archive_missing`（归档目录不存在或缺 `verification.json`） | `ls <archive_dir>/verification.json` 并核对 JSON 可解析（归档根反查 `python3 -B delivery_archive.py lookup --root <archive_root> --issue <n>`） | `auto_evolve_completion.py`、`delivery_archive.py` |
| 计划排除原因 `dependency_unverified`（依赖 issue 无可信状态观测） | `cat <state_dir>/dependency-states.json`（`observedAt` 超 TTL 或 `source` 不受信即按 unverified） | `auto_evolve_scheduler.py`、`auto_evolve_plan.py` |
| judge 返回 `UNKNOWN: agent_unavailable`（`live.goals.judge` 的 agent CLI 不在 `PATH`） | `command -v <agent>`（host config `goals.judge.agent`，`codex`/`agy` 须在 PATH；judge 由 `auto_evolve_goal_judge.py` 以只读沙箱子进程调用） | `auto_evolve_goal_judge.py`、`auto_evolve_live_config.py` |
| 调度停 `reconcile_blocked` / `runtime_identity_mismatch`（重启后 runtimeId 对账未通过） | `python3 -B auto_evolve_cli.py status --state-dir <dir>` 看 stops/occupancy 与 runtimeId；对账入口 `auto_evolve_tick.py --reconcile-only`，换绑 `rebind-runtime` 属写操作须单独授权 | `auto_evolve_scheduler.py`、`auto_evolve_tick.py` |

## 符号索引（35 个：现行规范与角色技能点名的顶层定义与方法）

| 符号 | 位置 | 锚点 |
| --- | --- | --- |
| `Evidence` | `provider_capability.py:48-54` | `def Evidence` / `class Evidence` |
| `Round` | `auto_evolve_tick.py:308-1201` | `def Round` / `class Round` |
| `SchedulerStore` | `auto_evolve_scheduler.py:156-158` | `def SchedulerStore` / `class SchedulerStore` |
| `_baseline_check` | `native_preflight.py:436-482` | `def _baseline_check` / `class _baseline_check` |
| `anomaly_pointers` | `session_retrospective.py:555-659` | `def anomaly_pointers` / `class anomaly_pointers` |
| `build_plan` | `auto_evolve_plan.py:1026-1433` | `def build_plan` / `class build_plan` |
| `build_plan` | `coordinator_launch.py:88-210` | `def build_plan` / `class build_plan` |
| `build_plan` | `coordinator_worker_plan.py:94-200` | `def build_plan` / `class build_plan` |
| `build_trae_plan` | `trae_coordinator.py:114-236` | `def build_trae_plan` / `class build_trae_plan` |
| `caller_result` | `coordinator_strict.py:65-83` | `def caller_result` / `class caller_result` |
| `can_send` | `startup_execution.py:59-72` | `def can_send` / `class can_send` |
| `directory_lock` | `coordinator_io.py:301-356` | `def directory_lock` / `class directory_lock` |
| `file_ref` | `coordinator_io.py:236-237` | `def file_ref` / `class file_ref` |
| `file_sha256` | `issue_retrospective_report.py:467-472` | `def file_sha256` / `class file_sha256` |
| `file_sha256` | `session_records.py:29-34` | `def file_sha256` / `class file_sha256` |
| `fsync_dir` | `coordinator_io.py:250-256` | `def fsync_dir` / `class fsync_dir` |
| `git_coverage` | `session_retrospective.py:1141-1189` | `def git_coverage` / `class git_coverage` |
| `hand` | `start_grant.py:171-185` | `def hand` / `class hand` |
| `issue_brief_text` | `auto_evolve_prompts.py:125-175` | 冻结 Issue 简报 |
| `launch_mentor_pair` | `auto_evolve_mentor.py:303-394` | Mentor 启动失败与降级 |
| `mint` | `start_grant.py:152-168` | `def mint` / `class mint` |
| `native_plan` | `coordinator_strict.py:322-388` | `def native_plan` / `class native_plan` |
| `observe_completion` | `auto_evolve_settlement.py:307-380` | 完成证据采集 |
| `parse_comment` | `delivery_archive.py:274-290` | `def parse_comment` / `class parse_comment` |
| `prefix_sha256` | `session_records.py:37-44` | `def prefix_sha256` / `class prefix_sha256` |
| `publish_new` | `coordinator_io.py:267-279` | `def publish_new` / `class publish_new` |
| `root_cause` | `auto_evolve_issue_registry.py:127-135` | `def root_cause` / `class root_cause` |
| `run_preflight` | `native_preflight.py:566-766` | `def run_preflight` / `class run_preflight` |
| `send_degraded_worker` | `auto_evolve_mentor.py:701-713` | 降级后向 Worker 补发任务 |
| `session_id` | `pi_transcript.py:31-34` | `def session_id` / `class session_id` |
| `settle_completion` | `auto_evolve_settlement.py:428-549` | 完成结算条件 |
| `startup_gate` | `startup_execution.py:172-178` | `def startup_gate` / `class startup_gate` |
| `state` | `start_grant.py:188-217` | `def state` / `class state` |
| `strict_plan` | `coordinator_strict.py:195-295` | `def strict_plan` / `class strict_plan` |
| `sync_directory` | `trae_turn_recovery_hook.py:85-90` | `def sync_directory` / `class sync_directory` |
| `unique_refs` | `coordinator_task_source.py:16-28` | `def unique_refs` / `class unique_refs` |
| `unique_refs` | `operator_materials.py:63-69` | `def unique_refs` / `class unique_refs` |
| `validate_inputs` | `coordinator_tui_prepare.py:25-68` | `def validate_inputs` / `class validate_inputs` |
| `validate_inputs` | `operator_startup.py:67-104` | `def validate_inputs` / `class validate_inputs` |
| `verify_prepared` | `operator_prepare.py:247-291` | `def verify_prepared` / `class verify_prepared` |

## 不要这样做

- 先 grep 名字再逐回合找：本表就是那次搜索的结果。
- 复制本表的行区间到别处：`--check` 会因区间漂移拒绝，说明代码变了，重读对应区间。
