import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { useAppStore } from '@/store'
import { deliverSubmittedLaunchPromptWhenReady } from '@/lib/swarm-launch-prompt-delivery'
import { buildMentoredSingleAgentPrompt } from '@/lib/mentor-launch-prompt'
import {
  getMentoredPair,
  patchMentoredPair,
  removeMentoredPair,
  type MentoredPairRecord
} from '@/lib/mentor-pair-state'
import { retryMentoredPairLaunch, runtimeTargetForWorktree } from '@/lib/mentor-pair-launch'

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

async function notifyWorkerViaMailbox(
  record: MentoredPairRecord,
  subject: string,
  body: string
): Promise<void> {
  const { workerHandle, mentorHandle, runId } = record
  if (!workerHandle || !mentorHandle || !runId) {
    return
  }
  try {
    const state = useAppStore.getState()
    const target = runtimeTargetForWorktree(state, record.worktreeId)
    await callRuntimeRpc(
      target,
      'orchestration.send',
      {
        to: workerHandle,
        from: mentorHandle,
        type: 'status',
        subject,
        body,
        run: runId
      },
      { timeoutMs: 10_000 }
    )
  } catch (error) {
    console.warn('Mentored release: worker notification failed', error)
  }
}

/**
 * The lightweight Run was created with the Worker as its coordinator, so it
 * keeps answering `runCurrent` after the Mentor is gone. `orchestration.runUnbind`
 * is the narrow closeout: the runtime verifies the caller is that Run's current
 * coordinator, that the Run carries no Task/Dispatch work and no strict policy,
 * then clears the binding while keeping the Run row and its mailbox history.
 * Called only after the Mentor surface closed — a cancelled close must not
 * strand the Worker on a Run whose reviewer already left.
 */
async function unbindMentoredRun(record: MentoredPairRecord): Promise<boolean> {
  const { workerHandle, runId, worktreeId } = record
  if (!workerHandle || !runId) {
    return true
  }
  try {
    const state = useAppStore.getState()
    const target = runtimeTargetForWorktree(state, worktreeId)
    await callRuntimeRpc(
      target,
      'orchestration.runUnbind',
      { run: runId, from: workerHandle },
      { timeoutMs: 10_000 }
    )
    return true
  } catch (error) {
    console.warn('Mentored release: run unbind failed', error)
    return false
  }
}

/** `closeTerminalTab` is fire-and-forget with two outcomes: `onClosed` after
 * the close commits, `onCancel` when a guard refused (unroutable worktree,
 * rejected pin). `force` skips the pin prompt because releasing the Mentor is
 * itself the user's explicit decision; the running-process prompt stays
 * skipped for the same reason — the pane is an agent TUI being retired, not
 * user work being destroyed. */
function closeLocalMentorTab(mentorTabId: string): Promise<boolean> {
  return new Promise((resolve) => {
    void import('@/components/terminal/terminal-tab-actions')
      .then(({ closeTerminalTab }) => {
        closeTerminalTab(mentorTabId, {
          force: true,
          skipRunningProcessConfirm: true,
          reason: 'user',
          onClosed: () => resolve(true),
          onCancel: () => resolve(false)
        })
      })
      .catch((error: unknown) => {
        console.warn('Mentored release: closeTerminalTab import failed', error)
        resolve(false)
      })
  })
}

async function closeMentorSurface(record: MentoredPairRecord): Promise<boolean> {
  const { worktreeId, mentorTabId, mentorHandle, mentorSurfaceRemote } = record
  if (mentorTabId && !mentorSurfaceRemote) {
    const closed = await closeLocalMentorTab(mentorTabId)
    if (!closed) {
      console.warn('Mentored release: Mentor tab close was cancelled')
    }
    return closed
  }
  if (mentorHandle) {
    try {
      const state = useAppStore.getState()
      const target = runtimeTargetForWorktree(state, worktreeId)
      await callRuntimeRpc(
        target,
        'terminal.close',
        { terminal: mentorHandle },
        { timeoutMs: 10_000 }
      )
      return true
    } catch (error) {
      console.warn('Mentored release: terminal.close failed', error)
      return false
    }
  }
  // No live Mentor surface was ever confirmed (mentor-failed before the pane
  // appeared): there is nothing left to close, which is a clean release.
  return true
}

export type MentoredReleaseOutcome =
  | { ok: true }
  | { ok: false; reason: 'close-failed' | 'unbind-failed' | 'launching' }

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
  // Why: a launching pair's surface and Run are still being created; releasing it now would let
  // the in-flight launch finish without a record, stranding an untracked Mentor and bound Run.
  if (record.status === 'launching') {
    return { ok: false, reason: 'launching' }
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
  const closed = await closeMentorSurface(record)
  if (!closed) {
    return { ok: false, reason: 'close-failed' }
  }
  // Why before unbind: the Worker's next checkpoint reads its current Run mailbox; once unbound,
  // neither `check` nor its current binding can reach the notice, so it would wait forever.
  await notifyWorkerViaMailbox(record, subject, body)
  if (!(await unbindMentoredRun(record))) {
    return { ok: false, reason: 'unbind-failed' }
  }
  removeMentoredPair(worktreeId)
  return { ok: true }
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
  if (record.status === 'launching') {
    return { ok: false, reason: 'launching' }
  }
  const closed = await closeMentorSurface(record)
  if (!closed) {
    return { ok: false, reason: 'close-failed' }
  }
  // Why before unbind: same reason as release — the Worker must still be bound to its Run when the
  // degrade notice arrives at its next checkpoint.
  await notifyWorkerViaMailbox(
    record,
    'Mentor unavailable',
    'The Mentor could not be started and the pair is degraded to single-agent mode. Continue the task as the only writer; no checkpoint replies will arrive.'
  )
  if (!(await unbindMentoredRun(record))) {
    return { ok: false, reason: 'unbind-failed' }
  }
  if (!record.workerPromptDelivered && record.workerTabId && record.workerPtyId) {
    const prompt = buildMentoredSingleAgentPrompt({
      issueUrl: record.retry.issueUrl,
      repoPath: record.retry.repoPath,
      baseRef: record.retry.baseRef,
      note: record.retry.note
    })
    await deliverSubmittedLaunchPromptWhenReady({
      tabId: record.workerTabId,
      ptyId: record.workerPtyId,
      agent: record.workerAgent,
      content: prompt
    }).catch((error: unknown) => {
      console.warn('Mentored degrade: Worker fallback prompt failed', error)
    })
  }
  // Why last: the record is the only handle a second degrade/retry needs, so
  // it survives until the fallback prompt has been handed to the Worker.
  removeMentoredPair(worktreeId)
  return { ok: true }
}

/** Bar action: retry only the missing Mentor half, never the Worker prompt. */
export async function retryMentoredMentor(worktreeId: string): Promise<void> {
  // A failed first attempt can leave a half-open Mentor tab behind; close it
  // before relaunching so the retry does not stack a second pane.
  const record = getMentoredPair(worktreeId)
  if (record?.mentorTabId && record.status === 'mentor-failed') {
    // A cancelled close leaves the half-open pane (and its handles) in place;
    // relaunching now would stack a second Mentor on top of it.
    const closed = await closeLocalMentorTab(record.mentorTabId)
    if (!closed) {
      return
    }
    patchMentoredPair(worktreeId, { mentorTabId: null, mentorHandle: null })
  }
  await retryMentoredPairLaunch(worktreeId)
}
