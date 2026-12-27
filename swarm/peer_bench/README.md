# peer_bench — 免 Docker 本地长程 Bench 工具

对应设计 `swarm/docs/design/peer-long-horizon/README.md` §6。本目录提供 Wave 1
提前落地的两块内容：首个免 Docker 标的骨架（`targets/`）与零干扰事后离线
重放评测工具（`replay.py`）。纯 Python 标准库；不调用在线模型、不启动 Agent。

## 目录

| 路径 | 内容 |
| --- | --- |
| `targets/commonmark-gfm/` | 首个标的骨架：多模块 `mdparse` 包 + 接口契约（SPEC.md）+ 公开 smoke tests。把它作为 bench `repo.git` 的初始 `main` 提交 |
| `hidden_eval_example/` | 外置 `hidden_eval` 示例（manifest + harness + 用例），演示 `{workdir}`/`{hiddenEval}` 契约；真实隐藏集由部署方另备 |
| `replay.py` | 离线重放：读 `integrator.jsonl` 的 `merge_ok` → `git archive` 冻结 SHA → `runner.py` 沙箱跑 hidden_eval → 时间/Token-通过率阶梯 + SHA256 证据归档 |
| `ANTI_CHEAT.md` | 免 Docker 防作弊/防联网操作清单（hidden_eval 隔离、sandbox-exec、工具禁用） |

## 三组对照（§6.3）

- **Arm A1**：`N=1`，`fixed_roster_v1`
- **Arm A2**：`N=1`，`rolling_generation_v1`
- **Arm B**：`N=4`（3 Builder + 1 Tester），`rolling_generation_v1` + integrator + `board-usage-v2-collab`

`replay --arm` 接受 `A1`/`A2`/`B`；同一 Run 结束后三组各自重放自己的
`integrator.jsonl`。

## 离线重放用法

```bash
cd swarm
python3 -m peer_bench.replay \
  --repo <bench repo.git> \
  --integrator-jsonl <stateDir>/integrator.jsonl \
  --hidden-eval <hidden_eval dir> \
  --arm A1 \
  --plan <frozen plan.json> \
  --baseline-sha <scaffoldSha> \
  --out <fresh evidence dir>

python3 -m peer_bench.replay --verify <evidence dir>   # SHA256 读回校验
```

- `--out` 必须是不存在的新目录；产出 `replay-report.json`（阶梯数据 +
  `planSha256` + 冻结 SHA 列表）、`evals/NNNN.json`（每点原始进程证据）、
  `manifest.json`（逐文件 SHA256）。
- `cumulativeUsageSnapshot` 原样保留并归一化为 `tokens`/`coverage`；
  未测到的 token 数保持 `null` + `coverage:"unknown"`，绝不补 0。
- 单点失败（SHA 缺失、archive 失败、harness 非零、超时、输出非法）记为该点
  的 `outcome`，批次继续；相同 `newMainSha` 只实跑一次（`cached: true`）。

操作细节与验收口径见 `docs/peer-swarm/bench-local.md`。
