import React from 'react'
import {
  describeTaskWorkbenchDeliverAgentField,
  enrichTaskWorkbenchDeliverAgentField,
  type TaskWorkbenchDeliverAgentField
} from '@/lib/task-workbench/task-workbench-deliver-launch'

/**
 * The delivery panel's agent field (issues #244, #250): the synchronous
 * description at open, then the executing host's configured models when that
 * read lands.
 *
 * Why a hook and not component state: the two hosts (fact row, sidebar menu)
 * need the same open/refresh/close lifecycle, and the read is a data edge —
 * it belongs with the other hooks rather than inside the store-free shell.
 * The token drops a read that resolves after the panel closed or reopened, so
 * a stale host answer never replaces a newer one.
 */
export function useTaskWorkbenchDeliverAgentField(): {
  agentField: TaskWorkbenchDeliverAgentField | null
  refresh: (worktreeId: string | undefined) => void
  close: () => void
} {
  const [agentField, setAgentField] =
    React.useState<TaskWorkbenchDeliverAgentField | null>(null)
  const tokenRef = React.useRef(0)

  const refresh = React.useCallback((worktreeId: string | undefined): void => {
    const token = ++tokenRef.current
    const field =
      worktreeId === undefined ? null : describeTaskWorkbenchDeliverAgentField(worktreeId)
    setAgentField(field)
    if (field === null || worktreeId === undefined) {
      return
    }
    void enrichTaskWorkbenchDeliverAgentField(worktreeId, field).then((enriched) => {
      if (tokenRef.current === token) {
        setAgentField(enriched)
      }
    })
  }, [])

  const close = React.useCallback((): void => {
    tokenRef.current += 1
  }, [])

  return { agentField, refresh, close }
}

