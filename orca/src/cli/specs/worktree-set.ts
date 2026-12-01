import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

/**
 * `worktree set` lives here because `core.ts` sits at its `max-lines` budget.
 *
 * The archive declaration (issue #109) is a metadata write like the comment: it is recorded on the
 * workspace and mirrored into the task record, so `worktree archive` (which only hides the row)
 * never stands in for it.
 */
export const WORKTREE_SET_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['worktree', 'set'],
    summary: 'Update Orca metadata for a worktree',
    usage:
      'orca worktree set --worktree <selector> [--display-name <name>] [--issue <number|null>] [--linear-issue <identifier-or-url|null>] [--comment <text>] [--archive-directory <absolute-path|none:<reason>|null>] [--workspace-status <id>] [--parent-worktree <selector>|--no-parent] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'worktree',
      'display-name',
      'issue',
      'linear-issue',
      'comment',
      'archive-directory',
      'workspace-status',
      'parent-worktree',
      'no-parent'
    ],
    notes: [
      'Workspace status ids match the board columns (defaults: todo, in-progress, in-review, completed); custom statuses use their configured id.',
      'Pass --linear-issue null to clear the Linear issue link. --archive-directory records the delivery evidence archive (absolute directory, "none:<reason>", or null to clear); it is separate from worktree archive, which only hides the workspace row.'
    ],
    examples: [
      'orca worktree set --worktree active --linear-issue STA-335 --json',
      'orca worktree set --worktree active --archive-directory /archive/issue-42-fix --json'
    ]
  },
]
