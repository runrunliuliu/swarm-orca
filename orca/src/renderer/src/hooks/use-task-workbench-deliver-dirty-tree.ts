import React from 'react'
import {
  readTaskWorkbenchDeliverDirtyTree,
  type TaskWorkbenchDeliverDirtyTree
} from '@/lib/task-workbench/task-workbench-deliver-dirty-tree'

/**
 * The delivery panel's dirty-tree read (issue #728), with the same lifecycle
 * as `use-task-workbench-deliver-agent-field`: `refresh` starts the read when
 * the panel opens, `close` retires it, and a token drops any answer that
 * lands after close, reopen or a target switch — a stale "clean" or "dirty"
 * must never reach a panel that is showing a different workspace.
 *
 * `undefined` covers pending, clean, failed and non-git reads alike: none of
 * them may offer the commit authorization, so the panel treats them
 * identically (no notice, no checkbox, no grant).
 */
export function useTaskWorkbenchDeliverDirtyTree(): {
  dirtyTree: TaskWorkbenchDeliverDirtyTree | undefined
  refresh: (worktreeId: string | undefined) => void
  close: () => void
} {
  const [dirtyTree, setDirtyTree] = React.useState<TaskWorkbenchDeliverDirtyTree | undefined>(
    undefined
  )
  const tokenRef = React.useRef(0)

  const refresh = React.useCallback((worktreeId: string | undefined): void => {
    const token = ++tokenRef.current
    setDirtyTree(undefined)
    if (worktreeId === undefined) {
      return
    }
    void readTaskWorkbenchDeliverDirtyTree(worktreeId).then((tree) => {
      if (tokenRef.current === token) {
        setDirtyTree(tree)
      }
    })
  }, [])

  const close = React.useCallback((): void => {
    tokenRef.current += 1
    setDirtyTree(undefined)
  }, [])

  return { dirtyTree, refresh, close }
}
