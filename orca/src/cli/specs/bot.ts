import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

export const BOT_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['bot', 'task', 'dispatch'],
    summary: 'Create an isolated Git worktree and launch a worker',
    usage:
      'orca bot task dispatch --repo <name|path> --brief <text> [--issue <#number|url>] [--branch <name>] [--agent <agent-id>] [--model <id>] [--no-link] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'repo',
      'brief',
      'issue',
      'branch',
      'agent',
      'model',
      'no-link'
    ],
    notes: [
      'Runs inside a BOT tab. Defaults to Codex and links the current task or creates one. --no-link omits task context and linking.',
      'Existing ~/.orca/bot/AGENTS.md is preserved. To enable cards, add a rule to propose a single-line JSON bot-proposal fence only on explicit dispatch requests: {"kind":"dispatch-worktree","repo":"project","brief":"Fix login"}.'
    ],
    examples: ['orca bot task dispatch --repo project --brief "Fix login" --issue "#42"']
  },
  {
    path: ['bot', 'task', 'link'],
    summary: 'Link or unlink a worktree or issue on the current BOT task',
    usage:
      'orca bot task link [--worktree <id:repoId::path>] [--issue <#number|url>] [--remove] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'worktree', 'issue', 'remove'],
    examples: ['orca bot task link --issue "#42"']
  },
  {
    path: ['bot', 'task', 'status'],
    summary: 'Show the BOT task bound to this tab',
    usage: 'orca bot task status [--json]',
    allowedFlags: [...GLOBAL_FLAGS],
    notes: [
      'Resolves the tab from ORCA_TAB_ID, so it must run inside a BOT terminal tab.',
      'Prints `unbound` or the bound task id, title and last snapshot time.'
    ],
    examples: ['orca bot task status', 'orca bot task status --json']
  },
  {
    path: ['bot', 'task', 'list'],
    summary: 'List active and paused BOT tasks',
    usage: 'orca bot task list [--json]',
    allowedFlags: [...GLOBAL_FLAGS],
    notes: [
      'Prints each non-done task id, title, status and last update time, newest first.',
      'Runs inside a BOT terminal tab like the other bot commands.'
    ],
    examples: ['orca bot task list', 'orca bot task list --json']
  },
  {
    path: ['bot', 'task', 'create'],
    summary: 'Create a BOT task from this tab and bind it',
    usage:
      'orca bot task create --title <title> [--goal <text>] [--context-file <path>] [--allow-duplicate] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'title', 'goal', 'context-file', 'allow-duplicate'],
    notes: [
      'Creates tasks/<taskId>/ (task.json, GOAL.md, CONTEXT.md), rebuilds SCOREBOARD.md and binds this tab in one serialized write.',
      'A normalized title matching an existing active/paused task returns duplicateCandidates instead of creating; pass --allow-duplicate to force a new task or bind the existing one.',
      '--context-file attaches the file tail (up to 64 KiB) as an untrusted terminal excerpt in CONTEXT.md.'
    ],
    examples: [
      'orca bot task create --title "Rewrite billing docs" --goal "Refresh the billing guide"',
      'orca bot task create --title "Incident review" --context-file ./notes.md --json'
    ]
  },
  {
    path: ['bot', 'task', 'bind'],
    summary: 'Bind this BOT tab to an existing task',
    usage: 'orca bot task bind --task <taskId> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'task'],
    examples: ['orca bot task bind --task 20261230-billing-docs-a1b2c3d4e5f6']
  },
  {
    path: ['bot', 'memory', 'show'],
    summary: 'Show a BOT memory document',
    usage: 'orca bot memory show [--doc goal|context|profile] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'doc'],
    notes: [
      '--doc selects GOAL.md (goal), CONTEXT.md (context, the default) or the global PROFILE.md (profile).',
      'goal and context require this tab to be bound to a task; profile is global and works unbound.'
    ],
    examples: [
      'orca bot memory show',
      'orca bot memory show --doc profile --json',
      'orca bot memory show --doc goal'
    ]
  },
  {
    path: ['bot', 'tab', 'create'],
    summary: 'Open a new clean BOT tab, optionally seeded with a prompt',
    usage: 'orca bot tab create [--prompt <text>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'prompt'],
    notes: [
      'The new tab starts unbound; the source tab keeps its own task binding.',
      'Use it to move a large new topic out of a bound conversation instead of retagging it.'
    ],
    examples: [
      'orca bot tab create',
      'orca bot tab create --prompt "Continue the migration plan" --json'
    ]
  }
]
