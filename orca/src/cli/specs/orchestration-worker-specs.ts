import { GLOBAL_FLAGS, type CommandSpec } from '../args'

export const ORCHESTRATION_WORKER_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['orchestration', 'worker-start'],
    summary: 'Start one supervised worker on the Run home or a connected Orca server',
    usage:
      'orca orchestration worker-start (--task <task_id> | --spec <text>) [--on <saved-environment>] [--worktree <current|selector|new-child|new-top-level>] (--agent <agent> | --terminal <handle>) [--task-title <text>] [--deps <json_array>] [--parent <task_id>] [--model <id>] [--effort <level>] [--backend-variant <max|standard>] [--writable-roots <json_array>] [--name <name>] [--repo <selector>] [--base-branch <ref>] [--display-name <text>] [--comment <text>] [--setup <run|skip|inherit>] [--sparse-dir <relative_dir>]... [--retry-of <dispatch_id>] [--timeout-ms <n>] [--run <run_id>] [--from <handle>] [--retry-request <id>] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'task',
      'spec',
      'task-title',
      'deps',
      'parent',
      'on',
      'worktree',
      'name',
      'repo',
      'base-branch',
      'display-name',
      'comment',
      'setup',
      'sparse-dir',
      'agent',
      'model',
      'effort',
      'backend-variant',
      'writable-roots',
      'terminal',
      'retry-of',
      'timeout-ms',
      'run',
      'from',
      'retry-request'
    ],
    repeatableFlags: ['sparse-dir'],
    identityFlagRoles: { from: 'caller', terminal: 'target' },
    notes: [
      '--writable-roots <json_array> grants 1–32 existing canonical directories to a fresh local POSIX Trae worker in an existing workspace. It replaces default CLI args with --no-daemon, workspace-write, approval never and network access; shared config is unchanged. SSH, WSL, federation, terminal reuse and new-worktree creation are refused. The launch receipt is not actual-session or file-tool proof.',
      'Current and existing worktrees never rerun setup; a fresh agent terminal is created unless --terminal is explicit.',
      'When reusing --terminal, pass --worktree for that terminal; current means the coordinator worktree.',
      '--agent takes an Orca agent id enabled on the worker server, such as claude, codex, cursor, antigravity, muse, zcode, opencode, or opencode2.',
      '--model supports Claude, Codex, Cursor, Antigravity, Muse, CodeBuddy, Pi, and Trae opaque provider model ids; --effort requires --model. Launch overrides cannot combine with --terminal. Pi needs one provider-qualified selector (provider/model) and rejects --effort and --backend-variant, so a Trae effort or Max setting is never rewritten into Pi thinking. Other agents, including opencode and zcode, launch with the model from their own config.',
      '--backend-variant max enables independent Max for Trae gpt-5.6-sol, gpt-5.6-sol or DeepSeek-V4.1-Flash. Trae gpt-5.4 workers require explicit --backend-variant standard to prevent inheriting Max. Other models retain their existing omission behavior. Backend requires --model and is separate from --effort; overrides never edit shared config.',
      'New worktrees use agent-first creation and default --setup to run. Repository start-immediately runs setup beside the agent; wait-for-setup gates agent readiness and task input.',
      'Creation flags (--name, --repo, --base-branch, --display-name, --comment, --setup) are rejected for current/existing worktrees. Use exact --repo on the selected server; project/host convenience routing remains on worktree create.',
      '--sparse-dir may be repeated only with new-child or new-top-level worktrees. It asks native worktree creation for a sparse checkout rooted at relative directories; out-of-cone files may be absent, ancestors can still appear, and sparse scope is not write permission.',
      '--name names a new worktree, not a Worker or Task. Existing workspace example: worker-start --task <task_id> --worktree id:<workspace_id> --agent <agent>. To title a new Task use --spec <text> --task-title <title>; do not add --name.',
      "How the worker runs follows the user's own setting for new agent tabs; there is no flag for it and no caller needs to ask. A dispatch the setting cannot apply to still starts, so the placement, agent, and launch options passed here are always the ones honoured.",
      'Drive every worker the same way whichever way it was started: the same orchestration verbs, the same handle. Mail, dispatch, worker-show, worker-read and the whole lifecycle behave identically. The start receipt records which one ran, for operators and telemetry.',
      'Not every worker has a terminal. Read output with worker-read --source auto or --source transcript, which always work; --source terminal is refused when there is none, and orca terminal verbs do not accept every worker handle. Nothing above needs you to know which kind you have — the orchestration verbs cover all of them.',
      '--on selects only the worker server; the Run and this command remain on the current Orca server.',
      'Remote current and new-child are invalid; discover an exact remote selector or use new-top-level.',
      '--retry-of needs --task naming the failed Task (--spec creates a new one) and does not inherit placement; repeat the intended --on/worktree and --agent/terminal choices.',
      'The call exits 0 only for ready. Failed or outcome_unknown exits 1 and JSON includes stage/failedStage, setup, effects, residualResources, and recovery commands when needed.'
    ]
  },
  {
    path: ['orchestration', 'worker-show'],
    summary: 'Inspect one supervised worker Dispatch',
    usage: 'orca orchestration worker-show --dispatch <dispatch_id> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'dispatch'],
    notes: [
      'A Dispatch created by orchestration dispatch is shown as unsupervised and reports the exact adopted terminal when its identity is still provable.',
      'observation.agentWait names a worker parked on a prompt only a human can answer, with the evidence that proved it (hook, prompt-text, or title). Null means Orca looked and found no wait. An absent field means it never looked — an older host, an unverifiable worker identity, an unreadable pane, or an agent probe that did not answer in time — and never means the worker is not waiting. A waiting worker is healthy, not failed.'
    ]
  },
  {
    path: ['orchestration', 'worker-read'],
    summary: 'Read bounded output from one supervised worker',
    usage:
      'orca orchestration worker-read --dispatch <dispatch_id> [--source <auto|transcript|terminal>] [--cursor <cursor>] [--limit <n>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'dispatch', 'source', 'cursor', 'limit'],
    notes: [
      'The default auto source uses an exact hook-reported transcript when available and otherwise returns labeled terminal output.',
      'A Dispatch created by orchestration dispatch reads from its adopted terminal with worker status unsupervised.',
      'A returned cursor is pinned to the exact source; start a fresh read if Orca reports source_changed.'
    ]
  },
  {
    path: ['orchestration', 'worker-stop'],
    summary: 'Fence one Dispatch and stop its supervised agent terminal',
    usage:
      'orca orchestration worker-stop --dispatch <dispatch_id> [--retry-request <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'dispatch', 'retry-request'],
    notes: [
      'A Dispatch created by orchestration dispatch is fenced without closing its unsupervised terminal process.',
      'Never deletes the worktree, setup terminal, configured tabs, or unrelated processes.'
    ]
  },
  {
    path: ['orchestration', 'worker-abandon'],
    summary: 'Fence a worker without claiming its process stopped',
    usage:
      'orca orchestration worker-abandon --dispatch <dispatch_id> [--retry-request <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'dispatch', 'retry-request'],
    notes: ['Retains all possibly-live resources and performs no process or filesystem action.']
  },
  {
    path: ['orchestration', 'worker-release'],
    summary: 'Release the terminal of one settled supervised worker',
    usage:
      'orca orchestration worker-release --dispatch <dispatch_id> [--retry-request <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'dispatch', 'retry-request'],
    notes: [
      'Post-completion cleanup for a settled (succeeded or failed) worker; closes only the exact coordinator-owned agent terminal of that worker.',
      'A settled Dispatch created by orchestration dispatch has no owned terminal resource and is reported retained without process action.',
      'An inspectable output archive is preserved before the terminal closes, so worker-read still returns output afterwards.',
      'Never closes setup terminals, configured tabs, reused or pre-existing terminals, or a pane a user has taken over. A terminal the renderer never placed in a tab (background_surface) is not a takeover, so release still closes it; an identity release cannot re-prove is retained instead.',
      'Idempotent: repeating the call reports already_released. Only release_unknown exits 1; retained, release_pending, and already_released exit 0.'
    ]
  },
  {
    path: ['orchestration', 'operator-stop'],
    summary:
      'Stop one Dispatch of a strict Run whose pinned Coordinator is gone (audited fallback)',
    usage:
      'orca orchestration operator-stop --run <run_id> --dispatch <dispatch_id> --actor <name> --reason <text> [--retry-request <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'run', 'dispatch', 'actor', 'reason', 'retry-request'],
    notes: [
      'Capability orchestration.operator-recovery.v1. An older runtime refuses the unknown method; do not retry it as worker-stop with a fabricated identity.',
      'Admitted only while the pinned Coordinator of that granted/strict Run can no longer prove itself. A live owner still refuses with operator_owner_live — drive the Coordinator instead.',
      'Scope is one named Run and one of its Dispatches. It cannot retire the Run, close or revoke a Board, or create/dispatch work; operator_scope_violation names that boundary.',
      'The runtime first records actor, reason, observed coordinator authority and caller class in an append-only audit, then acts, then records the outcome. A request id that replays returns the stored receipt instead of acting twice.',
      'outcome settled needs positive exit evidence from the terminal close. A close that could not be proven leaves the Dispatch unsettled and reports unknown; retained is a release decision that left the surface in place.'
    ]
  },
  {
    path: ['orchestration', 'operator-release'],
    summary: 'Release one settled Dispatch terminal of a strict Run whose Coordinator is gone',
    usage:
      'orca orchestration operator-release --run <run_id> --dispatch <dispatch_id> --actor <name> --reason <text> [--retry-request <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'run', 'dispatch', 'actor', 'reason', 'retry-request'],
    notes: [
      'The release half of the audited operator fallback; same capability, scope, audit record and refusals as operator-stop.',
      'Preserves the owner path semantics: a retained, pending or unknown release is reported as such and never rewritten into released.',
      'Run it after operator-stop has reported settled. It stops no process and archives nothing.'
    ]
  },
  {
    path: ['orchestration', 'worker-retain'],
    summary: 'Keep one supervised worker terminal live for debugging',
    usage:
      'orca orchestration worker-retain --dispatch <dispatch_id> [--retry-request <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'dispatch', 'retry-request'],
    notes: [
      'Records a durable user-requested exception; a later explicit worker-release clears it and releases the terminal.',
      'A settled Dispatch created by orchestration dispatch has no owned terminal resource and is reported retained without process action.',
      'Performs no process or filesystem action.'
    ]
  },
  {
    path: ['orchestration', 'worker-list'],
    summary: 'List supervised worker terminal resource accounting',
    usage:
      'orca orchestration worker-list [--run <run_id>] [--terminal-state <active|reclaimable|retained|release_pending|release_unknown|released>] [--include-remote] [--cursor <cursor>] [--limit <1-100>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'run', 'terminal-state', 'include-remote', 'cursor', 'limit'],
    notes: [
      'Terminal state is process accounting and is reported separately from Task status; a completed Task can still own a live terminal.',
      'Context-only Dispatches created by orchestration dispatch are included as unsupervised with terminal state retained.',
      'Returns at most 100 local rows, newest first, by default; --include-remote adds connected-server observations when the host supports fleet listing. Continue with the opaque page.nextCursor value unchanged.',
      'Without --run the list is scoped to the Run bound to the calling terminal, and to every Run when there is no binding; the receipt reports which in scope.source (flag, bound, or all).'
    ]
  }
]
