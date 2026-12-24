# Session benchmark: 历史 session → 搜索税 A/B 对照

`evals/session_benchmark.py`（纯标准库、仓库无关）把标准化工具调用日志归一化成
`evals/score_counterfactual.py --results` 消费的 run 结构，并对两组 run 做确定性
A/B 对照。评测引擎与题库解耦：题库、repo-dir、日志路径全部由参数传入，任何仓库
放入自己的题库即可复用同一套归一化与对照逻辑。公开仓只放脱敏题库、脚本与契约；
真实 session transcript 与跑分原始档案一律留在私有目录，不进本仓。

## 日志契约

`normalize` 接受 JSONL（每行一条记录）或 JSON 文档（`records`/`events`/`entries`
或 `runs`/`sessions`/`trials` 列表）。记录类型：

| `type` | 含义 |
| --- | --- |
| `tool_call` / `tool` | 工具调用；字段与 `score_counterfactual._norm_call` 的输入形状一致（`tool`/`name`、`input`/`arguments`/`args`、`command`、`file_path`/`path`、`offset`+`limit` 或 `start`/`end`）。无 `type` 但带这些键的裸对象同样按工具调用处理。 |
| `turn` | 一个模型回合；也可由 `meta.turns` 直接给出。 |
| `meta` | run 元数据：`run_id`、`model`、`effort`、`answers`（题库作答）、`started_at`/`finished_at`（epoch s/ms 或 ISO-8601）、`wall_seconds`、`turns` 等。 |

任何记录上的 `ts`/`timestamp`/`time`/`at` 参与墙钟跨度推导（meta 未给
`started_at`/`finished_at` 时取全体时间戳的 min/max）。无法识别的行计入
`_skipped_records`，不猜测、不折算。

缺字段保持 unknown：日志里没有工具调用记录（只有 `meta`/`turn`）时 run 不带
`tool_calls`，其 search/read 成本为 `null`；只有 `meta.tool_calls` 显式给出列表
（含 `[]`）时才按已知成本计算。没有 turn 标记也没有 `meta.turns` 时 turn 数缺省。
空列表 `[]` 是 "真实的 0"，与缺字段语义不同——这与评分器的口径一致。

`--record` 产物里每条指针只还原成它所指向的那一个 run（按 `run_id` 匹配，缺省按
文件内顺序取下一个未消费的 run）；找不到对应 run 时直接报错，不把整个结果文件重复
展开。`compare` 的 `--baseline`/`--treatment` 是 `action="append"`，多个输入要各写
一个 flag。

## 命令

```bash
# 1) 把若干 session 日志归一化成 --results 形状的 run 集
python3 -B swarm/evals/session_benchmark.py normalize \
    --log /private/path/session-a.jsonl --log /private/path/session-b.jsonl \
    --out /private/path/arm-baseline-runs.json

# 也可以先用 score_counterfactual 产出 --record，再直接对比两组 record
python3 -B swarm/evals/score_counterfactual.py --results arm-a.json --record rec-a.json \
    --repo-dir .

# 2) A/B 对照（--baseline/--treatment 各自可重复，每个输入单独一个 flag；
#    每个输入可用 results:|record:|log: 前缀或自动识别）
python3 -B swarm/evals/session_benchmark.py compare \
    --questions swarm/evals/counterfactual_questions.json \
    --repo-dir . \
    --baseline record:/private/path/rec-a.json \
    --baseline log:/private/path/session-c.jsonl \
    --treatment record:/private/path/rec-b.json \
    --baseline-label no-swm --treatment-label swm-map \
    --out /private/path/ab-report.json
```

`--questions`/`--extra-questions`/`--repo-dir` 指向任意题库与检出；对比报告覆盖
pass 率、`fatal_count`、`search_costs` p50/mean、`read`/`duplicate_read` 次数、
turn 数与墙钟时长（treatment − baseline 的 delta）。

## Fail-closed 口径

- 题目漂移（`question_drifted`）、oracle 目标缺失、缺失作答一律不折算为 0：
  对应 cell 为 `drifted`/`oracle_target_missing`/`missing`，从 graded 分母中排除；
- 某组没有 run 或没有任何 graded cell 时整体标 `insufficient_evidence`；
- 单个指标缺输入时为 `null`（表格显示 `unknown`），报告 `unknown_metrics`
  与逐条 `caveats` 说明是哪一臂的哪个指标、多少 run 缺该字段；
- `duplicate_read` 定义：同一 run 内同一 `path` 的 read 调用第 2 次及以后各计 1；
  无 `path` 的 read 不参与重复判定。命令行内的文件读取（`cat`/`sed` 等）不在
  read 口径内——它们既不是 search 也不是定向 read，成本记 0，这是已知口径边界。

## 微任务回放契约（端到端 A/B）

要验证 SWM（`ORIENTATION.md` 指针、Map C/D、脚本压缩等）到底省下多少
`grep/read` 税，按以下步骤做小规模回放：

1. **选题**：从已交付历史小单中挑 5–8 个固定 Base SHA（写进回放记录，
   回放必须钉在该 SHA 的隔离 worktree，不得复用活跃检出）。
2. **双臂**：baseline 臂在无 SWM 指针的环境跑，treatment 臂在有
   `ORIENTATION.md`/地图的同一 SHA 环境跑；其余变量（模型、effort、题库、
   超时）保持一致并写进 record。
3. **取证**：每臂产出 `score_counterfactual.py --record` 指向的 results
   文件与原始 session 导出；`session_benchmark.py compare` 汇总为 A/B 报告。
4. **落盘**：原始 transcript、record、compare 输出与回放参数全部写入
   **私有目录**（部署/私有政策指定的证据根），公开仓只提交脱敏题库、
   脚本与契约文档；归档按 `AGENTS.md` 的证据归档规则做 SHA256 读回校验。
5. **判读**：样本不足、题目漂移或字段缺失一律按上节 fail-closed 口径报告，
   不为凑表填 0。
