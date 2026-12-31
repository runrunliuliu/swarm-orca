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
  /** Issue #728: the operator's commit decision, present only when the
   *  confirmation offered the dirty-tree tick. `true` scopes the launch to an
   *  authorized commit+push+PR; `false` states "commit NOT authorized"
   *  explicitly; absent keeps the unrestricted manual semantics (a clean or
   *  unread tree never produces this key). */
  commitAuthorized?: boolean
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

export const DELIVERY_TERMINAL_MISSING_NOTICE = {
  key: 'auto.components.TaskWorkbenchDeliver.terminalMissing',
  fallback: 'Delivery could not start and no existing delivery terminal was found. Check the delivery queue.'
}

export const MENTOR_RELEASE_FAILED_NOTICE = {
  key: 'auto.components.TaskWorkbenchDeliver.mentorReleaseFailed',
  fallback: 'The read-only Mentor could not be released; delivery was not started.'
}

/** AD4 (issue #699): the queue claim coordinates a `delivery-claim` granted. */
type TaskWorkbenchDeliveryQueueClaim = {
  taskKey: string
  generation: number
  opKey: string
  archiveDir?: string
}

/**
 * Take the delivery queue's claim for a manual launch (issue #699 AD4). The
 * center mints a per-click holder server-side, so a live background claim
 * refuses here instead of producing a second delivery session. `null` means
 * "proceed unqueued" — no center bridge, an unconfigured center, or no queue
 * request (disabled policy / no acceptance fact). `'refused'` means a queue
 * request exists and the claim was denied; the caller must not launch.
 */
async function claimTaskWorkbenchDelivery(
  itemId: string
): Promise<TaskWorkbenchDeliveryQueueClaim | null | 'refused'> {
  const api = window.api?.autoEvolveCenter
  if (api === undefined) {
    return null
  }
  let result: Awaited<ReturnType<typeof api.request>>
  try {
    result = await api.request({ action: 'delivery-claim', id: itemId })
  } catch {
    return 'refused'
  }
  if (result.status !== 'ok' || !('snapshot' in result)) {
    return result.status === 'unconfigured' ? null : 'refused'
  }
  const claim = result.snapshot.deliveryClaimResult
  if (claim === undefined) {
    return 'refused'
  }
  if (claim.claimed !== true) {
    return null
  }
  if (
    typeof claim.taskKey !== 'string' ||
    claim.taskKey === '' ||
    typeof claim.generation !== 'number' ||
    typeof claim.opKey !== 'string' ||
    claim.opKey === ''
  ) {
    return 'refused'
  }
  return {
    taskKey: claim.taskKey,
    generation: claim.generation,
    opKey: claim.opKey,
    ...(typeof claim.archiveDir === 'string' && claim.archiveDir !== ''
      ? { archiveDir: claim.archiveDir }
      : {})
  }
}

/** Fire-and-forget settlement write-back; a lost report only delays the
 *  queue's reconcile, it never authorizes a second launch. */
function reportTaskWorkbenchDelivery(
  claim: TaskWorkbenchDeliveryQueueClaim,
  outcome: { state: 'launched' | 'uncertain' | 'failed'; reason?: string }
): void {
  void window.api?.autoEvolveCenter
    ?.request({
      action: 'delivery-report',
      taskKey: claim.taskKey,
      generation: claim.generation,
      opKey: claim.opKey,
      outcome
    })
    .catch(() => {})
}

export async function submitTaskWorkbenchDeliver(args: {
  worktreeId: string
  value: TaskWorkbenchDeliverSubmitValue
  issueNumber?: number | undefined
  source: TaskWorkbenchDeliverSource
  /** Auto Evolve ledger coordinates (issue #332); forwarded untouched into the
   *  instruction's writeback step. */
  deliveryReceipt?: TaskWorkbenchDeliverInput['deliveryReceipt']
  /** AD4 (issue #699): the center item this delivery belongs to. When set,
   *  the submit takes the queue's shared claim before the mentor release and
   *  reports the launch settlement afterwards; a refused claim aborts the
   *  submit so a live background delivery is never raced. */
  deliveryClaimItemId?: string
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
  // AD4: the queue claim precedes the mentor release — a refused claim must
  // not tear down the pair, and every post-claim exit reports `failed` so the
  // lease never strands a request that never launched.
  let queueClaim: TaskWorkbenchDeliveryQueueClaim | null = null
  if (args.deliveryClaimItemId !== undefined) {
    const claim = await claimTaskWorkbenchDelivery(args.deliveryClaimItemId)
    if (claim === 'refused') {
      return { ok: false, reason: 'already-delivering' }
    }
    queueClaim = claim
  }
  const failClaimed = (reason: TaskWorkbenchDeliverSubmitResult): TaskWorkbenchDeliverSubmitResult => {
    if (queueClaim !== null && !reason.ok) {
      reportTaskWorkbenchDelivery(queueClaim, {
        state: 'failed',
        reason: reason.reason
      })
    }
    return reason
  }
  // Issue #389: an idle read-only Mentor never blocks delivery — the pair's
  // shared release runs first (mailbox notice, surface close, Run unbind) so
  // no reviewer state survives into the delivery agent's workspace. A pair
  // still `launching` cannot be released safely (its Mentor pane may appear
  // after the record is gone), and a failed release must not let delivery
  // proceed as if the Mentor were already gone.
  const { recoverMentoredPair } = await import('@/lib/mentor-pair-recovery')
  if (!(await recoverMentoredPair(args.worktreeId))) {
    return failClaimed({ ok: false, reason: 'mentor-release-failed' })
  }
  const pair = getMentoredPair(args.worktreeId)
  if (pair && pair.status !== 'released' && pair.status !== 'degraded') {
    if (pair.status === 'launching') {
      return failClaimed({ ok: false, reason: 'mentor-release-failed' })
    }
    const { releaseMentoredMentor } = await import('@/lib/mentor-pair-lifecycle')
    const released = await releaseMentoredMentor(args.worktreeId, 'deliver')
    if (!released.ok) {
      return failClaimed({ ok: false, reason: 'mentor-release-failed' })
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
    // Issue #728: only the dirty-tree tick produces a grant. Push and PR
    // creation stay authorized either way — the tick scopes the commit step
    // alone, so an unticked dirty tree gets an explicit "commit NOT
    // authorized" instead of the unrestricted silence a missing grant would
    // leave the delivery agent to interpret.
    ...(value.commitAuthorized === undefined
      ? {}
      : {
          grant: {
            commit: value.commitAuthorized,
            pushSource: true,
            createPr: true,
            // Issue #728: provenance marker — only the manual tick sets it,
            // so the instruction can tell this authorization apart from an
            // automatic launch's identical `commit: true` grant.
            ...(value.commitAuthorized ? { operatorCommitOptIn: true } : {})
          }
        }),
    ...(args.deliveryReceipt === undefined
      ? {}
      : {
          deliveryReceipt: {
            ...args.deliveryReceipt,
            // AD4: the claim's archiveDir gives the manual instruction the
            // same stale-verification clause the background launch carries.
            ...(queueClaim?.archiveDir === undefined
              ? {}
              : { archiveDir: queueClaim.archiveDir })
          }
        }),
    source: args.source
  }
  const result = launchTaskWorkbenchDeliver(input)
  if (!result.ok) {
    return failClaimed({ ok: false, reason: result.reason })
  }
  const claimed = queueClaim
  if (claimed !== null) {
    // The settlement decides the write-back without inflating certainty:
    // only `submitted` claims a turn began (`launched`); `not-delivered`
    // blocks for retry (`failed`); everything else — written, unconfirmed,
    // unreported, or a rejected settlement — stays `uncertain` so the
    // queue reconciles by observation instead of trusting a fabricated turn.
    void result.settlement.then(
      (settled) =>
        reportTaskWorkbenchDelivery(claimed, {
          state:
            settled.state === 'submitted'
              ? 'launched'
              : settled.state === 'not-delivered'
                ? 'failed'
                : 'uncertain',
          ...(settled.state === 'not-delivered'
            ? { reason: settled.reason.reason }
            : {})
        }),
      () => reportTaskWorkbenchDelivery(claimed, { state: 'uncertain' })
    )
  }
  return { ok: true }
}
