import React from 'react'
import {
  describeTaskWorkbenchDeliverAgentField,
  type TaskWorkbenchDeliverAgentField
} from '@/lib/task-workbench/task-workbench-deliver-model-field'
import { enrichTaskWorkbenchDeliverAgentField } from '@/lib/task-workbench/task-workbench-deliver-model-read'

/**
 * The delivery panel's agent field (issues #244, #250, #289): the synchronous
 * description at open — every model row in `loading`, no static catalog or
 * unverified history — then the executing host's quota-routing candidates
 * (or its #250 fallback) when that read lands.
 *
 * Why a hook and not component state: the two hosts (fact row, sidebar menu)
 * need the same open/refresh/retry/close lifecycle, and the read is a data
 * edge — it belongs with the other hooks rather than inside the store-free
 * shell. The token drops a read that resolves after the panel closed,
 * reopened, or retried, so a stale host answer never replaces a newer one.
 * `retry` re-runs the whole read for the workspace the panel is open on.
 */
export function useTaskWorkbenchDeliverAgentField(): {
  agentField: TaskWorkbenchDeliverAgentField | null
  refresh: (worktreeId: string | undefined) => void
  retry: () => void
  close: () => void
} {
  const [agentField, setAgentField] =
    React.useState<TaskWorkbenchDeliverAgentField | null>(null)
  const tokenRef = React.useRef(0)
  const worktreeRef = React.useRef<string | undefined>(undefined)

  const refresh = React.useCallback((worktreeId: string | undefined): void => {
    const token = ++tokenRef.current
    worktreeRef.current = worktreeId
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

  const retry = React.useCallback((): void => {
    refresh(worktreeRef.current)
  }, [refresh])

  const close = React.useCallback((): void => {
    tokenRef.current += 1
    worktreeRef.current = undefined
  }, [])

  return { agentField, refresh, retry, close }
}
