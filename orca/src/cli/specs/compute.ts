import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

const PROVIDER_FLAG = 'provider'

export const COMPUTE_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['compute', 'mcp'],
    summary: 'Serve compute_* tools to MCP clients over stdio',
    usage: 'orca compute mcp',
    allowedFlags: [...GLOBAL_FLAGS],
    notes: [
      'Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout; point an MCP client stdio server at this command.',
      'Providers are discovered from ~/.orca/compute/providers/<id>/provider.json and ORCA_COMPUTE_PROVIDER_DIRS.'
    ],
    examples: ['orca compute mcp']
  },
  {
    path: ['compute', 'provider'],
    summary: 'List installed compute providers',
    usage: 'orca compute provider [--json]',
    allowedFlags: [...GLOBAL_FLAGS],
    examples: ['orca compute provider', 'orca compute provider --json']
  },
  {
    path: ['compute', 'doctor'],
    summary: 'Check a compute provider is ready (auth, upstream API)',
    usage: 'orca compute doctor [--provider <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, PROVIDER_FLAG],
    examples: ['orca compute doctor', 'orca compute doctor --provider colab --json']
  },
  {
    path: ['compute', 'auth'],
    summary: 'Provider auth status/login/logout',
    usage:
      'orca compute auth [--provider <id>] [--action <status|login|logout|list|switch>] [--account <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, PROVIDER_FLAG, 'action', 'account'],
    examples: [
      'orca compute auth --action status',
      'orca compute auth --provider colab --action login --json'
    ]
  },
  {
    path: ['compute', 'up'],
    summary: 'Allocate a remote compute session',
    usage:
      'orca compute up [--provider <id>] --tier <tier> [--name <name>] [--workdir <path>] [--owner-worktree <id>] [--owner-run <id>] [--owner-task <id>] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      PROVIDER_FLAG,
      'tier',
      'name',
      'workdir',
      'owner-worktree',
      'owner-run',
      'owner-task'
    ],
    examples: [
      'orca compute up --tier T4 --name train-a',
      'orca compute up --provider colab --tier L4 --json'
    ],
    notes: [
      'Guardrails (allowedTiers, maxConcurrentSessions, budgetLimit) are enforced before allocation.',
      'Owner defaults to the caller context: ORCA_WORKTREE_ID, the Run bound to this terminal (orchestration.runCurrent), and ORCA_TASK_ID/ORCA_RUN_ID when set; --owner-worktree/--owner-run/--owner-task override per field.'
    ]
  },
  {
    path: ['compute', 'list'],
    summary: 'List compute sessions known to the platform',
    usage: 'orca compute list [--provider <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, PROVIDER_FLAG],
    examples: ['orca compute list', 'orca compute list --provider colab --json']
  },
  {
    path: ['compute', 'down'],
    summary: 'Release a compute session',
    usage: 'orca compute down [--provider <id>] --session <id> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, PROVIDER_FLAG, 'session'],
    examples: ['orca compute down --session colab:my-run', 'orca compute down --session my-run --json']
  },
  {
    path: ['compute', 'sync'],
    summary: 'Sync local files to a compute session',
    usage:
      'orca compute sync [--provider <id>] --session <id> --local-path <path> [--remote-path <path>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, PROVIDER_FLAG, 'session', 'local-path', 'remote-path'],
    examples: ['orca compute sync --session colab:job --local-path ./src --remote-path /content/src']
  },
  {
    path: ['compute', 'run'],
    summary: 'Run a command inside a compute session',
    usage:
      'orca compute run [--provider <id>] --session <id> --command <cmd> [--cwd <path>] [--timeout <seconds>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, PROVIDER_FLAG, 'session', 'command', 'cwd', 'timeout'],
    examples: ['orca compute run --session colab:job --command "nvidia-smi" --json']
  },
  {
    path: ['compute', 'job'],
    summary: 'Submit/list/watch/stop a job on a compute session',
    usage:
      'orca compute job [--provider <id>] --op <submit|list|logs|wait|stop> [--session <id>] [--command <cmd>] [--job <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, PROVIDER_FLAG, 'op', 'session', 'command', 'job'],
    examples: [
      'orca compute job --op list --session colab:job',
      'orca compute job --op submit --session colab:job --command "python train.py" --json'
    ]
  },
  {
    path: ['compute', 'pull'],
    summary: 'Pull results from a compute session to local disk',
    usage:
      'orca compute pull [--provider <id>] --session <id> --remote-path <path> --local-path <path> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, PROVIDER_FLAG, 'session', 'remote-path', 'local-path'],
    examples: ['orca compute pull --session colab:job --remote-path /content/out --local-path ./out']
  },
  {
    path: ['compute', 'quota'],
    summary: 'Show provider quota/credits',
    usage: 'orca compute quota [--provider <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, PROVIDER_FLAG],
    examples: ['orca compute quota', 'orca compute quota --provider colab --json']
  }
]
