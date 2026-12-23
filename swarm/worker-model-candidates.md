# Worker model candidates

This public copy does not ship private provider/model policy. When `SWARM_WORKER_PROFILES`
is unset, worker planning defaults to the bundled `worker-model-profiles.json` in this
repository (currently pinned to `pi` + `deepseek/deepseek-flash`, `codebuddy` +
`deepseek-v4.1-flash` and `trae` + `DeepSeek-V4.1-Flash`); deployments with private
policy override it via `SWARM_WORKER_PROFILES`.

Default bundled entries & other supported shapes:

| Agent | Model | Effort | Backend | Status |
| --- | --- | --- | --- | --- |
| `pi` | `deepseek/deepseek-flash` | `null` | `null` | default bundled entry; Pi takes one provider-qualified selector and rejects effort/backend |
| `codebuddy` | `deepseek-v4.1-flash` | `null` | `null` | second default bundled entry; CodeBuddy takes one opaque model id; the Swarm profile rejects effort/backend (the CodeBuddy catalog itself supports `--effort`) |
| `trae` | `DeepSeek-V4.1-Flash` | `null` | `max` | third default bundled entry; Trae takes `--model` plus `--backend-variant max`, and its catalog offers no effort override for this model so the profile leaves effort `null` |
| `example-agent` | `example-model` | `high` | `standard` | placeholder only; not deployable |
| `codex-ark` | `codex-ark/example-ark-model` | `null` | `null` | placeholder only; the wrapper config owns the model, so the plan passes `--agent codex-ark` only |

The fixed `agent`/`effort`/`backend_variant` values above are illustrative. A `pi`
profile must leave effort and backend `null`; Trae effort/Max values are not
mapped to Pi thinking and are refused before launch. A `codebuddy` profile also
leaves both `null` and passes its opaque model id through `--model`. A `codex-ark` profile must
also leave both `null` and key the entry as `codex-ark/<model-id>`: Orca has no
launch-preference catalog for it, so `--model`/`--effort`/`--backend-variant`
are refused and the wrapper's own config decides the model. That declared model
is not enforced by argv, so the Operator must separately pin the wrapper config
and check `codex-ark --ark-status` before dispatch. Details:
[Worker 参数计划](coordinator-worker-plan.md#codex-ark-worker-固定参数).

When a task does not pin a specific Worker model and the active profile file has multiple
eligible entries (such as the three bundled defaults above), use the read-only picker before
writing the `worker-plan` request so selection is unbiased while `worker-plan` itself stays
deterministic:

```text
python3 -B /absolute/swarm/coordinator_launch.py worker-pick \
  --profiles-sha256 <SHA256> [--seed <run_id:task_id>] [--exclude <model>]
```

See [选型入口](coordinator-worker-plan.md#未指定模型时的选型入口worker-pick).

`orchestration worker-start --agent <id>`
takes its agent id from the running Orca build, not from this profile. Upstream v1.4.219
source registers a `codex-ark` TUI agent, but a deployed build can predate that entry, and
such a build refuses the id as an unknown TUI agent. Check the build you are about to use
before claiming the agent is deployable; listing a profile proves nothing on its own. This
snapshot registers `codebuddy` (`orca/src/shared/agent-session-option-catalog-codebuddy.ts`),
but its supervised TUI lifecycle — launch handshake, model read-back, `worker_done` settlement —
has not been exercised live; verify it at dispatch before relying on the CodeBuddy default.

Launch transport is not a request field either. `coordinator_worker_profiles.AGENT_TRANSPORT`
is a closed table (`trae`: `both`, `pi`/`codex-ark`/`codebuddy`: `tui-only`) and the worker plan only
exists as a TUI launch, so a reviewed agent with no TUI shape is refused before a plan or
a terminal exists. Transport is never inferred from another agent and never downgraded; see
[启动传输](coordinator-worker-plan.md#启动传输tui--exec-由-agent-决定不由请求选择).

