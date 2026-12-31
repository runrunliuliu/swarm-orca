import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

export const TERMINAL_CLOSE_COMMAND_SPEC: CommandSpec = {
  path: ['terminal', 'close'],
  destructive: true,
  summary: 'Close one terminal, its whole tab, or every terminal in a workspace',
  usage:
    'orca terminal close ([--terminal <handle>] [--tab] | --worktree <selector> --all [--exclude-self]) [--json]',
  allowedFlags: [...GLOBAL_FLAGS, 'terminal', 'tab', 'worktree', 'all', 'exclude-self'],
  notes: [
    'Without --all, closes one terminal pane/session; add --tab to close its whole tab.',
    'With --worktree <selector> --all, stops every terminal process owned by that workspace and durably removes its terminal tabs, layouts, and resume records.',
    'Add --exclude-self with --all to keep the Orca terminal this command runs in (requires ORCA_TERMINAL_HANDLE); use it when closing the workspace you are working in.',
    'Use workspace Sleep when the terminals and agent sessions should resume later.'
  ],
  examples: [
    'orca terminal close --terminal term_abc123',
    'orca terminal close --terminal term_abc123 --tab --json',
    'orca terminal close --worktree active --all --json',
    'orca terminal close --worktree active --all --exclude-self --json'
  ]
}
