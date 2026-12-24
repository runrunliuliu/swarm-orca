# Trae 网关轮次恢复

普通 Orca Trae CLI 工作终端可用用户级 Hook 观察网关 992/993 终态错误。默认 `observe`。
`action` 使用 `Stop` 的原生阻断反馈继续当前会话。恢复提示要求先核验已发生的副作用，再做剩余工作。
严格 Swarm Coordinator 会话由自身协议恢复；Hook 检测到其提示后只记录 `ignored`，不会阻断或投递消息。

识别只接受 992/993 与对应 `Model response ...` 文案的网关错误，其他错误不处理。

## 安装与信任

在获准的主机上，从稳定、已审查的 swarm 代码目录运行以下命令。Hook 命令会引用脚本的绝对路径，
应保留脚本及其同目录的 `trae_turn_error.py`。

```sh
python3 -B trae_turn_recovery_hook.py --print-config
python3 -B trae_turn_recovery_hook.py --install --mode observe
```

安装器默认读写 `~/.trae/cli/hooks.json`。它保留已有的其他 Hook，只替换命令正好是 `python3 [-B] <绝对路径>/trae_turn_recovery_hook.py` 的两条恢复 Hook，
并以 0600 权限原子写入。操作者可用 `--hooks-path` 指定用户配置路径。项目级配置路径会被拒绝。
在 Trae CLI 的 `/hooks` 中分别审查并信任同步 `Stop`（30 秒）和异步 `PostModelRequest`（10 秒）。
这是用户级配置，对该用户在此主机上的 Trae 会话生效。安装、信任和启用 action 各自需要操作者授权。
改命令、matcher 或其他关键 Hook 配置后，按 `/hooks` 中的状态重新审查并信任。切换恢复模式只改状态配置。

状态目录优先取 `SWARM_TURN_RECOVERY_STATE_DIR`，默认是
`${XDG_STATE_HOME:-$HOME/.local/state}/swarm-trae-turn-recovery`，目录和文件权限分别为 0700 和 0600。
环境变量 `SWARM_TURN_RECOVERY_MODE=off|observe|action` 优先于目录内的 `config.json`，缺省为 `observe`。
会话文件、claim 和事件使用散列标识，只记录允许的诊断字段。日志中的字段形态由存在性和类型描述，
避免收集原始 Hook payload、模型错误文本、助手文本、提示词、工具结果、cwd 或凭据。

## 灰度观察

1. 在 `observe` 等待自然出现的 992/993。检查 `events.jsonl` 中 `Stop` 和 `PostModelRequest` 的事件、
   错误码、字段形态与 `transcript_present`，确认两个 Hook 实际触发的时序，以及终态行写入的时机。
   排障时若需查看原始 payload，在授权范围内本地检查，只保留可公开的脱敏形态。
2. 运行下方离线模拟，核对 block JSON、重复 Stop 的空 JSON、claim 和会话计数。测试使用临时状态目录，
   无需启动 Trae CLI 或诱导网关超时。
3. 确认失败后会触发 Stop 且能绑定终态与当前 turn，再执行
   `python3 -B trae_turn_recovery_hook.py --set-mode action`。观察 `action`、`suppressed`、`capped`。
   同一个 turn 的 claim 在输出 block 或提交 queue 之前持久化，每个 episode 默认最多续跑两次，
   两次动作至少间隔 10 秒。真实成功收尾或距最近错误超过 30 分钟后可开始新 episode。
   `capped` 和 `manual_required` 需要人工核验进度。截断、轮次不匹配或更新的启动会抑制恢复。
   `hook_error` 表示 Hook 让会话正常结束。若会话文件已隔离为 `.corrupt`，先关闭 action，
   保留文件和 claims，人工核对该会话已用次数和副作用，再修复状态。

从代码目录用模拟 Stop 检查 action 输出与重复抑制：

```sh
(
  state_dir=$(mktemp -d) || exit 1
  trap 'rm -r -- "$state_dir"' EXIT
  export SWARM_TURN_RECOVERY_STATE_DIR="$state_dir"
  export SWARM_TURN_RECOVERY_MODE=action
  payload='{"hook_event_name":"Stop","session_id":"demo-session","turn_id":"demo-turn","error":{"message":"Model response timeout, please try again later. (993)"}}'
  printf '%s\n' "$payload" | python3 -B trae_turn_recovery_hook.py
  printf '%s\n' "$payload" | python3 -B trae_turn_recovery_hook.py
  cat "$state_dir/events.jsonl"
)
```

第一次输出 `decision: block`，提示为第 1/2 次续跑。第二次输出 `{}`，日志应出现
`suppressed` 且原因为 `claimed`。

## Queue 与手动续跑

只有观察证据显示终态错误后没有 Stop 时，才评估 queue 备选。先检查该版本
`traecli queue --help` 是否支持 `queue --thread <session_id> --message <reason>`。
在获准使用的独立测试终端，以无副作用的测试消息确认 queue 能投递给存活的
`traecli --no-daemon --yolo` PTY，核对目标 thread、接收回执及重复提交的实际语义。
确认语义后，在停用期间以 0600 权限更新状态目录的 `config.json`，将 `transport` 改为 `queue`，
保留其他字段。配置中的 `queue_bin` 默认是 `traecli`。

显式启用 queue 时，异步 `PostModelRequest` 可提交恢复消息，但该事件必须报告同一轮的同一错误码，
并能在读取时找到已经写入的终态行。如果 Post 早于终态落盘且没有后续匹配事件，应走人工兜底。
Python 的子进程调用有 20 秒超时，作为 Post 运行时还受 Trae 的 10 秒 Hook 时限约束。
拒绝、超时或缺少回执时先检查目标会话，claim 会阻止自动重投。queue 的成功退出只代表提交命令成功，
是否开启新轮次须按会话证据确认。

人工兜底时，先只读核验目标会话与 Git、PR、Issue、评论及 CI 状态，跳过已完成的副作用。
使用固定的恢复提示，说明上一轮因网关 992/993 中断、先只读对账、继续剩余步骤，已完成则结束。
操作者确认目标终端后可发送一次。对同一请求重试时复用同一个 request ID。

```sh
orca terminal send --terminal "$terminal" --text "$recovery_message" --enter --wait-submit --retry-request "$request_id"
```

## 停用与回滚

对带指定环境变量的 Trae 会话设置 `SWARM_TURN_RECOVERY_MODE=off`，或运行
`python3 -B trae_turn_recovery_hook.py --set-mode off` 修改用户状态配置。已启动进程中的环境变量优先。
确认配置位置后，也可只移除 `Stop` 和 `PostModelRequest` 中命令包含
`trae_turn_recovery_hook.py` 的 handler，保留同组及其他事件的条目，并在 `/hooks` 中复核配置。
停用后保留私有事件和 claims，供核对已执行过的恢复动作。
