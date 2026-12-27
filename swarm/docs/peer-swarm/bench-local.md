# 本地免 Docker Bench 操作手册（Wave 1 脚手架）

对应 `swarm/docs/design/peer-long-horizon/README.md` §6 与 Issue #605。本文只覆盖
**脚手架与离线重放**两块；真实 Agent 试跑（I/L 级）需单独授权，不在本文范围。
所有命令均为纯标准库 Python + git，无 Docker 依赖。

## 1. 建立 bench 目标仓库

```bash
# 把首个标的骨架提交为 repo.git 的初始 main
cp -R swarm/peer_bench/targets/commonmark-gfm /tmp/bench-work
cd /tmp/bench-work
git init -b main && git add -A && git commit -m "scaffold: mdparse commonmark+gfm subset"
git init --bare /path/to/bench-repo.git
git push /path/to/bench-repo.git main
```

骨架内容：`mdparse/` 多模块包（lexer/parser/ast/renderer/cli）、`SPEC.md`
接口契约、`tests/test_smoke.py` 公开 smoke tests（约 15 条）。骨架里**没有**
`hidden_eval/`——隐藏集由部署方按 `peer_bench/ANTI_CHEAT.md` 物理隔离保管。

## 2. 跑对照实验（授权后）

三组对照与 plan 形态见设计 §6.3 与 `peer_bench/README.md`。运行期间控制面只
负责合入；`integrator.jsonl` 每条 `merge_ok` 必须带
`(observedAt, newMainSha, cumulativeUsageSnapshot)`——这是离线重放的唯一输入。

## 3. 事后离线重放判分

Run 结束后、对运行态零干扰地逐点回放：

```bash
cd swarm
python3 -m peer_bench.replay \
  --repo /path/to/bench-repo.git \
  --integrator-jsonl <stateDir>/integrator.jsonl \
  --hidden-eval /secure/path/hidden_eval \
  --arm A1 \
  --plan <frozen plan.json> \
  --baseline-sha <scaffoldSha> \
  --out <fresh evidence dir>
python3 -m peer_bench.replay --verify <evidence dir>
```

- `--baseline-sha` 额外评一次冻结基线（单代/起点对照），其 `tokens` 为
  `null`、`coverage` 为 `unknown`。
- 产出：`replay-report.json`（时间-通过率与 Token-通过率阶梯、`planSha256`、
  冻结 SHA 序列、逐 outcome 统计）、`evals/NNNN.json`（每点 argv、退出码、
  超时标记、截断输出与解析结果）、`manifest.json`（逐文件 SHA256）。
- `--verify` 只读回副本重算哈希并比对 manifest；报告 `unlisted`/`missing`/
  `mismatches` 任一非空即失败。校验全程不调用全局 `sync`。

## 4. 归档证据清单（单次 Bench 报告必须包含）

按设计 §6.3.4 与 AGENTS.md 证据归档规则：

- `plan` 哈希（报告内 `planSha256` 字段即冻结 plan 文件的 SHA256）；
- 冻结 `main` commit SHA 序列（报告 `points[].newMainSha`）；
- 各代 `usage` 回执（`points[].usageSnapshot` 原样保留）；
- 外部判分 JSON（`evals/`）与 SHA256 读回校验（`manifest.json` + `--verify`）；
- Board 完整导出与 `generations.v1.json`（Wave 3 后可用，当前可缺省声明）。

把 `replay-report.json` + `evals/` + `manifest.json` 复制进证据归档目录后，
按归档规则读回副本重算逐文件 SHA256 并写索引；本目录的 `manifest.json`
即那份索引的机器可读底稿。

## 5. D 级验收对应关系

| 验收项 | 覆盖 |
| --- | --- |
| 本地临时 bare repo + stub `integrator.jsonl` + stub `hidden_eval` 跑通离线重放 | `tests/core/test_peer_bench_replay.py`（真实 git bare repo 夹具，16 例） |
| 时间/用量阶梯曲线 | `test_pass_rate_ladder_and_token_ladder`：passRate 与 tokens/coverage 逐点断言 |
| 异常退出处理 | `test_abnormal_outcomes_*`：harness_error / output_invalid / timeout / archive_failed / 缓存重复 |
| SHA256 读回校验 | `test_verify_archive_*`：篡改、缺失、未登记文件三类负例 |
| 骨架完整性 | `tests/core/test_peer_bench_target.py` |

未覆盖（需单独授权）：真实 Agent 三组对照试跑（L 级）、`integrator.py` 本体
产出真实 `integrator.jsonl`（M3）、plan v2 `lifecycle`/`integration` 字段（M0/M1）。
