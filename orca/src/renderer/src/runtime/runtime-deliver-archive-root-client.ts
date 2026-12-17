import {
  TASK_WORKBENCH_DELIVER_ARCHIVE_ROOT_RPC,
  type TaskWorkbenchDeliverArchiveRootResult
} from '../../../shared/task-workbench-deliver-archive'
import { resolveWorktreeOperationRouteResult } from '@/lib/worktree-operation-route'
import { useAppStore } from '@/store'
import { runtimeTargetForExecutionHostId } from './runtime-client-target'
import { callRuntimeRpc } from './runtime-rpc-client'
import { toRuntimeWorktreeSelector } from './runtime-worktree-selector'

/**
 * The executing host's delivery evidence archive root for the Task Workbench
 * Deliver launch (issue #328). The worktree's own route decides the target —
 * workspace ownership wins over the legacy global runtime selection, matching
 * `resolveIncidentRuntimeTarget` — so a sidebar deliver on a remote worktree
 * reads that host, not whichever environment happens to be active.
 *
 * Fail-closed everywhere: an unresolved route, a direct-SSH host (no Orca
 * runtime to ask), an old host without the method, a timeout, or a null
 * answer all return `null`, and the caller then omits `archiveRoot` so the
 * instruction reports "no archive root supplied" instead of a guessed path.
 */
export async function readTaskWorkbenchDeliverArchiveRoot(
  worktreeId: string
): Promise<string | null> {
  const state = useAppStore.getState()
  const resolution = resolveWorktreeOperationRouteResult(state, worktreeId)
  if (resolution.kind !== 'resolved' || resolution.route.executionHostId === null) {
    return null
  }
  const target = runtimeTargetForExecutionHostId(resolution.route.executionHostId)
  if (target === null) {
    return null
  }
  try {
    const result = await callRuntimeRpc<TaskWorkbenchDeliverArchiveRootResult>(
      target,
      TASK_WORKBENCH_DELIVER_ARCHIVE_ROOT_RPC,
      { worktree: toRuntimeWorktreeSelector(worktreeId) },
      { timeoutMs: 15_000 }
    )
    const archiveRoot = result?.archiveRoot
    return typeof archiveRoot === 'string' && archiveRoot.trim() ? archiveRoot : null
  } catch {
    return null
  }
}
