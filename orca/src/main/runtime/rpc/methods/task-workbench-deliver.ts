import { defineMethod } from '../core'
import {
  TASK_WORKBENCH_DELIVER_ARCHIVE_ROOT_RPC,
  TaskWorkbenchDeliverArchiveRootParams,
  type TaskWorkbenchDeliverArchiveRootResult
} from '../../../../shared/task-workbench-deliver-archive'

/**
 * `taskWorkbench.deliverArchiveRoot` — the executing host's read-only answer
 * for the Task Workbench Deliver launch (issue #328).
 *
 * Why a runtime RPC and not renderer state: the archive root is deployment
 * input that only means something on the host that will run the delivery
 * agent, so the worktree selector resolves that host's own route and only a
 * `local` route may answer. `archiveRoot: null` is the honest "not supplied"
 * the launch instruction reports; it is never a guessed path, and a host that
 * predates the method answers `method_not_found`, which the client maps to the
 * same null.
 */
export const TASK_WORKBENCH_DELIVER_METHODS = [
  defineMethod({
    name: TASK_WORKBENCH_DELIVER_ARCHIVE_ROOT_RPC,
    params: TaskWorkbenchDeliverArchiveRootParams,
    handler: (params, { runtime }): Promise<TaskWorkbenchDeliverArchiveRootResult> =>
      runtime.readRuntimeDeliverArchiveRoot(params.worktree)
  })
]
