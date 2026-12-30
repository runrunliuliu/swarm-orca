import type { TuiAgent } from '../../../../shared/tui-agent'
import { readTaskWorkbenchDeliverArchiveRoot } from '@/runtime/runtime-deliver-archive-root-client'
import { validateTaskWorkbenchDeliverModel } from './task-workbench-deliver-model-read'
import { getMentoredPair } from '@/lib/mentor-pair-state'
import type {
  TaskWorkbenchDeliverIntegrationMode,
  TaskWorkbenchDeliverInput,
  TaskWorkbenchDeliverSource
} from '../../../../shared/task-workbench-deliver-instruction'

/**
 * The shared submit path behind both delivery confirmations (issues #244,
 * #250, #289): re-validate an explicit model against the executing host's
 * current candidate set, then hand everything to the one launcher.
 *
 * Why its own module: the launch module is the heavy agent-startup graph —
 * the task page already imports it, but the sidebar row must not, so this
 * file reaches it through a dynamic import and stays light enough for both
 * hosts to share. `model-unavailable` is a pre-launch refusal: the picked
 * model was disabled or the config Reloaded while the panel was open, and
 * the host must ask for a fresh pick instead of silently launching another
 * model or falling back to the default. `''` ("Agent default") skips
 * validation — there is nothing to re-check — and reaches the launcher as
 * the explicit clear it already is.
 */

export type TaskWorkbenchDeliverSubmitValue = {
  targetBranch: string
  integrationMode: TaskWorkbenchDeliverIntegrationMode
  mergePullRequest: boolean
  closeIssue: boolean
  archiveAfter: boolean
  agent?: TuiAgent
  model?: string
  modelAgent?: TuiAgent
}

export type TaskWorkbenchDeliverSubmitResult =
  | { ok: true }
  | {
      ok: false
      reason:
        | 'no-agent'
        | 'already-delivering'
        | 'agent-unavailable'
        | 'model-unavailable'
        | 'mentor-release-failed'
    }

export async function submitTaskWorkbenchDeliver(args: {
  worktreeId: string
  value: TaskWorkbenchDeliverSubmitValue
  issueNumber?: number | undefined
  source: TaskWorkbenchDeliverSource
  /** Auto Evolve ledger coordinates (issue #332); forwarded untouched into the
   *  instruction's writeback step. */
  deliveryReceipt?: TaskWorkbenchDeliverInput['deliveryReceipt']
}): Promise<TaskWorkbenchDeliverSubmitResult> {
  const { value } = args
  const explicitModel = value.model?.trim()
  const modelAgent = value.modelAgent ?? value.agent
  if (explicitModel && modelAgent !== undefined) {
    const valid = await validateTaskWorkbenchDeliverModel(
      args.worktreeId,
      modelAgent,
      explicitModel
    )
    if (!valid) {
      return { ok: false, reason: 'model-unavailable' }
    }
  }
  // Issue #389: an idle read-only Mentor never blocks delivery — the pair's
  // shared release runs first (mailbox notice, surface close, Run unbind) so
  // no reviewer state survives into the delivery agent's workspace. A pair
  // still `launching` cannot be released safely (its Mentor pane may appear
  // after the record is gone), and a failed release must not let delivery
  // proceed as if the Mentor were already gone.
  const { recoverMentoredPair } = await import('@/lib/mentor-pair-recovery')
  if (!(await recoverMentoredPair(args.worktreeId))) {
    return { ok: false, reason: 'mentor-release-failed' }
  }
  const pair = getMentoredPair(args.worktreeId)
  if (pair && pair.status !== 'released' && pair.status !== 'degraded') {
    if (pair.status === 'launching') {
      return { ok: false, reason: 'mentor-release-failed' }
    }
    const { releaseMentoredMentor } = await import('@/lib/mentor-pair-lifecycle')
    const released = await releaseMentoredMentor(args.worktreeId, 'deliver')
    if (!released.ok) {
      return { ok: false, reason: 'mentor-release-failed' }
    }
  }
  // Issue #328: the executing host's read-only archiveRoot answer, injected
  // only when it returns a path; null/unsupported/error omits the key so the
  // instruction keeps its fail-closed "no archive root supplied" branch.
  const archiveRoot = await readTaskWorkbenchDeliverArchiveRoot(args.worktreeId)
  const { launchTaskWorkbenchDeliver } = await import('./task-workbench-deliver-launch')
  const input: TaskWorkbenchDeliverInput = {
    worktreeId: args.worktreeId,
    targetBranch: value.targetBranch,
    integrationMode: value.integrationMode,
    mergePullRequest: value.mergePullRequest,
    closeIssue: value.closeIssue,
    archiveAfter: value.archiveAfter,
    ...(args.issueNumber === undefined ? {} : { issueNumber: args.issueNumber }),
    ...(archiveRoot === null ? {} : { archiveRoot }),
    ...(value.agent === undefined ? {} : { agent: value.agent }),
    ...(value.model === undefined ? {} : { model: value.model }),
    ...(value.modelAgent === undefined ? {} : { modelAgent: value.modelAgent }),
    ...(args.deliveryReceipt === undefined ? {} : { deliveryReceipt: args.deliveryReceipt }),
    source: args.source
  }
  const result = launchTaskWorkbenchDeliver(input)
  return result.ok ? { ok: true } : { ok: false, reason: result.reason }
}
