import { defineMethod } from '../core'
import {
  TASK_WORKBENCH_DELIVER_ARCHIVE_ROOT_RPC,
  TaskWorkbenchDeliverArchiveRootParams,
  type TaskWorkbenchDeliverArchiveRootResult
} from '../../../../shared/task-workbench-deliver-archive'
import {
  TASK_WORKBENCH_DELIVER_INSTRUCTION_RPC,
  TaskWorkbenchDeliverInstructionParams,
  buildTaskWorkbenchDeliverInstruction,
  type TaskWorkbenchDeliverInstructionResult
} from '../../../../shared/task-workbench-deliver-instruction'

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
 *
 * `taskWorkbench.deliverInstruction` (issue #699 AD4) is the same shape for the
 * instruction text itself: the builder lives in `shared/` so the renderer's
 * manual delivery and the auto-evolve tick's background launch produce
 * byte-identical instructions from the same parameters. The host resolves the
 * archive root itself — a caller can never inject a path — and `source` is a
 * launch-telemetry field the instruction never renders, so the RPC fixes it.
 */
export const TASK_WORKBENCH_DELIVER_METHODS = [
  defineMethod({
    name: TASK_WORKBENCH_DELIVER_ARCHIVE_ROOT_RPC,
    params: TaskWorkbenchDeliverArchiveRootParams,
    handler: (params, { runtime }): Promise<TaskWorkbenchDeliverArchiveRootResult> =>
      runtime.readRuntimeDeliverArchiveRoot(params.worktree)
  }),
  defineMethod({
    name: TASK_WORKBENCH_DELIVER_INSTRUCTION_RPC,
    params: TaskWorkbenchDeliverInstructionParams,
    handler: async (params, { runtime }): Promise<TaskWorkbenchDeliverInstructionResult> => {
      const selector = params.worktree.startsWith('id:')
        ? params.worktree
        : `id:${params.worktree}`
      const worktreeId = params.worktree.startsWith('id:')
        ? params.worktree.slice('id:'.length)
        : params.worktree
      const archive = await runtime.readRuntimeDeliverArchiveRoot(selector)
      const instruction = buildTaskWorkbenchDeliverInstruction({
        worktreeId,
        targetBranch: params.targetBranch,
        integrationMode: params.integrationMode,
        mergePullRequest: params.mergePullRequest,
        closeIssue: params.closeIssue,
        ...(params.issueNumber === undefined ? {} : { issueNumber: params.issueNumber }),
        archiveAfter: params.archiveAfter,
        ...(archive.archiveRoot ? { archiveRoot: archive.archiveRoot } : {}),
        ...(params.deliveryReceipt ? { deliveryReceipt: params.deliveryReceipt } : {}),
        grant: params.grant,
        ...(params.existingPullRequest
          ? { existingPullRequest: params.existingPullRequest }
          : {}),
        ...(params.mergeTrain === undefined
          ? {}
          : { mergeTrain: params.mergeTrain }),
        source: 'task_page',
        ...(params.workspaceLabel ? { workspaceLabel: params.workspaceLabel } : {}),
        ...(params.attention ? { attention: params.attention } : {})
      })
      return { instruction }
    }
  })
]
