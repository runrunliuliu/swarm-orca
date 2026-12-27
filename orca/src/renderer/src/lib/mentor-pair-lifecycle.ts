import { useAppStore } from '@/store'
import { deliverSubmittedLaunchPromptWhenReady } from '@/lib/swarm-launch-prompt-delivery'
import { buildMentoredSingleAgentPrompt } from '@/lib/mentor-launch-prompt'
import { fetchMentoredPairTurnCount } from '@/lib/mentor-pair-activity'
import {
  deleteRuntimeMentoredPair,
  patchRuntimeMentoredPair,
  readSavedMentoredPairs,
  saveMentoredPair,
  updateSavedMentoredPair
} from '@/lib/mentor-pair-persistence'
import {
  getMentoredPair,
  patchMentoredPair,
  removeMentoredPair,
  type MentoredPairRecord
} from '@/lib/mentor-pair-state'
import { retryMentoredPairLaunch, runtimeTargetForWorktree } from '@/lib/mentor-pair-launch'
import {
  closeMentorSurface,
  notifyWorkerViaMailbox,
  unbindMentoredRun
} from './mentor-pair-mentor-surface'
import { trackMentoredPair } from './mentor-pair-telemetry'

/**
 * Shared teardown for the Mentored pair's Mentor half (issue #389): the
 * collaboration bar's release button, the degrade-to-single-agent path and the
 * deliver gate's pre-delivery auto-release all run this one sequence, so a
 * Mentor pane can never be closed by two different code paths with two
 * different ideas of "clean".
 *
 * Order matters: the surface closes, then the mailbox notices go out while the Worker is still
 * bound to the Run (the Worker learns at its next checkpoint that the reviewer is gone and the
 * checkpoints are waived, and the Run's own mailbox gets the closing record), then the binding is
 * cleared, then the frontend record drops. A failed or cancelled close keeps the record so the
 * bar can offer the release again instead of pretending the Mentor is gone.
 */
export type MentoredReleaseOutcome =
  | { ok: true }
  | { ok: false; reason: 'close-failed' | 'unbind-failed' | 'launching' }

async function closeMentoredPair(
  record: MentoredPairRecord,
  action: 'release' | 'deliver' | 'degrade',
  subject: string,
  body: string
): Promise<MentoredReleaseOutcome> {
  if (record.status === 'launching') {
    trackMentoredPair(record, action, record.status, 'launch-in-progress')
    return { ok: false, reason: 'launching' }
  }
  if (!record.mentorSurfaceClosed) {
    const surfaceMode = action === 'degrade' ? 'destroy' : 'preserve-local'
    if (!(await closeMentorSurface(record, surfaceMode))) {
      trackMentoredPair(record, action, record.status, 'close-failed')
      return { ok: false, reason: 'close-failed' }
    }
    // A retry after a refused unbind must not close an already retired handle.
    patchMentoredPair(record.worktreeId, { mentorSurfaceClosed: true })
    await notifyWorkerViaMailbox(record, action, subject, body)
  }
  if (!(await unbindMentoredRun(record))) {
    trackMentoredPair(record, action, record.status, 'unbind-failed')
    return { ok: false, reason: 'unbind-failed' }
  }
  return { ok: true }
}

function persistReleasedPair(
  record: MentoredPairRecord,
  releasedAt: number,
  lastTurnCount: number | null
): void {
  const existing = readSavedMentoredPairs().some((saved) => saved.worktreeId === record.worktreeId)
  if (existing) {
    updateSavedMentoredPair(record.worktreeId, {
      status: 'released',
      releasedAt,
      lastTurnCount,
      barDismissed: false
    })
    return
  }
  if (record.runId && record.workerIdentity && record.mentorIdentity) {
    saveMentoredPair({
      worktreeId: record.worktreeId,
      runtimeEnvironmentId:
        record.runtimeTarget?.kind === 'environment' ? record.runtimeTarget.environmentId : null,
      runId: record.runId,
      worker: record.workerIdentity,
      mentor: record.mentorIdentity,
      workerAgent: record.workerAgent,
      mentorAgent: record.mentorAgent,
      mentorModel: record.mentorModel ?? null,
      layout: record.layout,
      status: 'released',
      releasedAt,
      lastTurnCount,
      barDismissed: false,
      createdAt: record.createdAt
    })
  }
}

/**
 * Release the Mentor half of a pair. `notice` selects the mailbox sentence the
 * Worker reads at its next checkpoint: a user release and a pre-delivery
 * auto-release read differently to the agent than a degrade.
 */
export async function releaseMentoredMentor(
  worktreeId: string,
  notice: 'released' | 'deliver' = 'released'
): Promise<MentoredReleaseOutcome> {
  const record = getMentoredPair(worktreeId)
  if (!record || record.status === 'released' || record.status === 'degraded') {
    return { ok: true }
  }
  const [subject, body] =
    notice === 'released'
      ? [
          'Mentor released',
          'The Mentor pane was released by the user. Mentor-mode checkpoints are waived; continue as the single writer and deliver through the normal flow.'
        ]
      : [
          'Mentor released for delivery',
          'Delivery started, so the read-only Mentor was released automatically. Stop at the next checkpoint boundary and hand off through the normal delivery flow.'
        ]
  const action = notice === 'deliver' ? 'deliver' : 'release'
  const outcome = await closeMentoredPair(record, action, subject, body)
  if (outcome.ok) {
    const releasedAt = Date.now()
    const lastTurnCount =
      record.lastTurnCount ??
      (record.runId
        ? await fetchMentoredPairTurnCount(worktreeId, { ...record, status: 'released' }).catch(
            () => null
          )
        : null)
    patchMentoredPair(worktreeId, {
      status: 'released',
      failure: undefined,
      releasedAt,
      lastTurnCount,
      barDismissed: false,
      mentorSurfaceClosed: true
    })
    persistReleasedPair(record, releasedAt, lastTurnCount)
    // The runtime row carries the released state to every other client and to
    // auto-evolve's recycle check (#599); the runId guard refuses the write if
    // the pair was re-enabled under a new Run while this release was in flight.
    if (record.runId) {
      const target =
        record.runtimeTarget ??
        runtimeTargetForWorktree(useAppStore.getState(), worktreeId)
      void patchRuntimeMentoredPair(target, worktreeId, record.runId, {
        status: 'released',
        releasedAt,
        lastTurnCount,
        barDismissed: false
      })
    }
    trackMentoredPair(record, action, 'released')
  }
  return outcome
}

/**
 * Degrade a half-started pair to single-agent mode (issue #389): the Worker
 * and its worktree are untouched, the stale Mentor surface is closed, and —
 * only when the Worker prompt never went out — the Worker receives the
 * single-agent fallback prompt so it can continue the original task. The
 * `workerPromptDelivered` flag is what keeps a retry-then-degrade sequence
 * from pasting twice.
 */
export async function degradeMentoredPairToSingleAgent(
  worktreeId: string
): Promise<MentoredReleaseOutcome> {
  const record = getMentoredPair(worktreeId)
  if (!record || record.status === 'released' || record.status === 'degraded') {
    return { ok: true }
  }
  const outcome = await closeMentoredPair(
    record,
    'degrade',
    'Mentor unavailable',
    'The Mentor could not be started and the pair is degraded to single-agent mode. Continue the task as the only writer; no checkpoint replies will arrive.'
  )
  if (!outcome.ok) {
    return outcome
  }
  let fallbackFailed = false
  if (!record.workerPromptDelivered) {
    const { workerTabId, workerPtyId, retry } = record
    fallbackFailed =
      !workerTabId ||
      !workerPtyId ||
      !retry ||
      (await deliverSubmittedLaunchPromptWhenReady({
        tabId: workerTabId,
        ptyId: workerPtyId,
        agent: record.workerAgent,
        content: buildMentoredSingleAgentPrompt(retry)
      }).catch(() => 'failed' as const)) !== 'submitted'
  }
  // Why last: the record is the only handle a second degrade/retry needs, so
  // it survives until the fallback prompt has been handed to the Worker.
  // A degraded pair leaves no runtime row either (#599).
  void deleteRuntimeMentoredPair(
    record.runtimeTarget ??
      runtimeTargetForWorktree(useAppStore.getState(), worktreeId),
    worktreeId
  )
  removeMentoredPair(worktreeId)
  trackMentoredPair(record, 'degrade', 'degraded', fallbackFailed ? 'fallback-prompt' : undefined)
  return { ok: true }
}

/** Bar action: retry only the missing Mentor half, never the Worker prompt. */
export async function retryMentoredMentor(worktreeId: string): Promise<void> {
  // A failed first attempt can leave a half-open Mentor tab behind; close it
  // before relaunching so the retry does not stack a second pane.
  const record = getMentoredPair(worktreeId)
  if (record?.status === 'mentor-failed' && (record.mentorTabId || record.mentorHandle)) {
    // A cancelled close leaves the half-open pane (and its handles) in place;
    // relaunching now would stack a second Mentor on top of it.
    const closed = record.mentorSurfaceClosed || (await closeMentorSurface(record))
    if (!closed) {
      trackMentoredPair(record, 'retry', record.status, 'close-failed')
      return
    }
    patchMentoredPair(worktreeId, {
      mentorTabId: null,
      mentorHandle: null,
      mentorSurfaceClosed: false
    })
  }
  await retryMentoredPairLaunch(worktreeId)
}
