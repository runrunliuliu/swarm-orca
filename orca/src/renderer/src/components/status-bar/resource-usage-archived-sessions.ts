/**
 * What the "release archived sessions" action would stop, derived from the rows the panel renders.
 *
 * Why a separate module: the selection is the decision (which workspaces, how many sessions, which
 * memory figure the confirmation quotes), while the panel and the hook only carry it. Keeping it
 * pure means the advertised count and the acted-on set are testable without a React tree — the
 * rule the orphan-kill button learned the hard way (#8459): the button's number and the kill set
 * must come from one function.
 */

import type { UnifiedWorktreeRow } from './resource-usage-merge-types'

export type ArchivedSessionRelease = {
  /** Exactly the workspaces whose sessions this action would release. */
  worktreeIds: string[]
  sessionCount: number
  /** Sampled memory the released rows hold; `null` when none of them has a local sample. */
  memory: number | null
}

/**
 * The live sessions an archived workspace still holds (#208). `worktree archive` is metadata, so a
 * delivered workspace keeps its agent TUI until something stops it; this is the set the operator
 * can stop on purpose.
 *
 * Rows without a session are left out: naming a workspace the action cannot change would make the
 * confirmation lie about what it does. `null` (not an empty request) means "nothing to release",
 * so the caller never renders a button that would do nothing.
 */
export function selectArchivedSessionRelease(
  worktrees: readonly UnifiedWorktreeRow[]
): ArchivedSessionRelease | null {
  const worktreeIds: string[] = []
  let sessionCount = 0
  let memory: number | null = null
  for (const worktree of worktrees) {
    if (!worktree.isArchived || worktree.sessions.length === 0) {
      continue
    }
    worktreeIds.push(worktree.worktreeId)
    sessionCount += worktree.sessions.length
    // Why nullable-not-zero: an SSH row carries no local sample, and reporting 0 would read as
    // "these sessions hold nothing" instead of "this host cannot measure them".
    if (worktree.memory !== null) {
      memory = (memory ?? 0) + worktree.memory
    }
  }
  if (sessionCount === 0) {
    return null
  }
  return { worktreeIds, sessionCount, memory }
}
