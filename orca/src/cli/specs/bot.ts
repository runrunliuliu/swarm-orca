import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

export const BOT_COMMAND_SPECS: CommandSpec[] = [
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
    path: ['bot', 'task', 'create'],
    summary: 'Create a BOT task from this tab and bind it',
    usage:
      'orca bot task create --title <title> [--goal <text>] [--context-file <path>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'title', 'goal', 'context-file'],
    notes: [
      'Creates tasks/<taskId>/ (task.json, GOAL.md, CONTEXT.md), rebuilds SCOREBOARD.md and binds this tab in one serialized write.',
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
    path: ['bot', 'tab', 'create'],
    summary: 'Open a new clean BOT tab, optionally seeded with a prompt',
    usage: 'orca bot tab create [--prompt <text>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'prompt'],
    notes: [
      'The new tab starts unbound; the source tab keeps its own task binding.',
      'Use it to move a large new topic out of a bound conversation instead of retagging it.'
    ],
    examples: ['orca bot tab create', 'orca bot tab create --prompt "Continue the migration plan" --json']
  }
]
