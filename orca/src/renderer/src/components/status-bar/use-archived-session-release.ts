import { useCallback, useState } from 'react'
import { runSleepWorktrees } from '../sidebar/sleep-worktree-flow'
import type { ArchivedSessionRelease } from './resource-usage-archived-sessions'

/**
 * Confirm-then-release flow for the sessions archived workspaces still hold (#208).
 *
 * Why the shared sleep flow and not `terminal close --worktree --all`: sleep releases the PTY
 * processes and keeps tab records, layouts, identifiers and scrollback, so an archived workspace
 * can still be woken with the layout it had. `close` deletes those records for good
 * (`worktree-delivery` §5), which is not a thing an "archived, finished" label may imply.
 */
export function useArchivedSessionRelease({ refresh }: { refresh: () => Promise<void> }) {
  const [releaseConfirm, setReleaseConfirm] = useState<ArchivedSessionRelease | null>(null)
  const [releasing, setReleasing] = useState(false)

  // Why a confirmation rather than running on click: this stops processes in workspaces the
  // operator already finished with, so the count and the memory it frees are shown before anything
  // is stopped. Opening the section never stops anything.
  const requestRelease = useCallback((request: ArchivedSessionRelease): void => {
    setReleaseConfirm(request)
  }, [])

  const runReleaseConfirmed = useCallback(async (): Promise<void> => {
    const target = releaseConfirm
    if (!target) {
      return
    }
    setReleasing(true)
    try {
      // Why await: `runSleepWorktrees` reports per-workspace failures itself (toast + retryable
      // state), so the caller only has to settle the dialog afterwards.
      await runSleepWorktrees(target.worktreeIds)
    } finally {
      setReleasing(false)
      setReleaseConfirm(null)
      // Why refresh both sources: the rows come from the memory snapshot first, so re-reading only
      // the daemon inventory leaves stopped sessions and their RSS on screen until the next poll —
      // the panel would report memory the action just released. `refresh` covers both.
      void refresh()
    }
  }, [refresh, releaseConfirm])

  return { releaseConfirm, setReleaseConfirm, releasing, requestRelease, runReleaseConfirmed }
}
