import { useAppStore } from '@/store'
import {
  getMentoredPair,
  patchMentoredPair,
  upsertMentoredPair,
  type MentoredPairFailure,
  type MentoredPairRecord
} from '@/lib/mentor-pair-state'
import { trackMentoredPair } from './mentor-pair-telemetry'
import type { WorktreeCreationRequest } from '@/lib/pending-worktree-creation'
import {
  mentoredTerminalIdentity,
  resolveWorkerTab,
  retryContextFrom,
  runtimeTargetForWorktree,
  waitForTerminal,
  WORKER_TERMINAL_WAIT_MS
} from '@/lib/mentor-pair-runtime'
import { ensureMentorPaneAndWorkerPrompt } from './mentor-pair-mentor-pane'

// Re-exported so existing callers (mentor-pair-lifecycle, mentor-pair-activity) keep one import site.
export { runtimeTargetForWorktree }
export { notifyWorkerMentoredReenabled } from './mentor-pair-worker-notification'

/**
 * Last-resort convergence (issue #502): an escaped exception must never leave
 * a pair record parked in 'launching' — the collaboration bar would show
 * "Mentor starting…" forever and the deliver gate would keep refusing with
 * mentor-release-failed. Only a still-launching record is downgraded; a pair
 * that already reached 'active' keeps its state.
 */
export function failLaunchingMentoredPair(worktreeId: string): void {
  const record = getMentoredPair(worktreeId)
  if (record?.status !== 'launching') {
    return
  }
  try {
    patchMentoredPair(worktreeId, { status: 'mentor-failed', failure: 'launch-error' })
    trackMentoredPair(record, 'launch', 'mentor-failed', 'launch-error')
  } catch (error) {
    console.warn('Mentored launch: could not record the failure state', error)
  }
}

async function finishMentoredLaunch(
  record: MentoredPairRecord,
  action: 'launch' | 'retry'
): Promise<void> {
  const fail = (reason: MentoredPairFailure): void => {
    patchMentoredPair(record.worktreeId, { status: 'mentor-failed', failure: reason })
    trackMentoredPair(record, action, 'mentor-failed', reason)
  }
  try {
    await ensureMentorPaneAndWorkerPrompt(record, fail, action)
  } catch {
    fail('launch-error')
  }
}

/** Bind the Worker to a lightweight Run after workspace creation so prompts can name both panes. */
export async function launchMentoredPairAfterCreate(args: {
  request: WorktreeCreationRequest
  worktreeId: string
  primaryTabId: string | null
  startupTerminalTabId?: string
  backendSpawned: boolean
}): Promise<void> {
  const { request, worktreeId } = args
  const workerAgent = request.agent
  const mentored = request.mentoredLaunch
  if (!workerAgent || !mentored) {
    return
  }
  const pairDescription = {
    workerAgent,
    mentorAgent: mentored.mentorAgent,
    layout: mentored.layout
  }
  trackMentoredPair(pairDescription, 'launch', 'launching')
  const state = useAppStore.getState()
  const target = runtimeTargetForWorktree(state, worktreeId)
  const retry = retryContextFrom(request, args)

  const workerTabArgs = {
    agent: workerAgent,
    worktreeId,
    primaryTabId: args.primaryTabId,
    startupTerminalTabId: args.startupTerminalTabId,
    backendSpawned: args.backendSpawned
  }
  let workerTab = resolveWorkerTab(state, workerTabArgs)
  const workerTerminal = await waitForTerminal({
    target,
    worktreeId,
    agent: workerAgent,
    hostTabId: workerTab.hostTabId,
    timeoutMs: WORKER_TERMINAL_WAIT_MS
  })

  // Issue #502: a Worker pane that never appeared is a failed pair, not a
  // silent skip — the record gives the collaboration bar its error state and
  // the degrade/retry entries instead of vanishing without a trace.
  const workerReady = Boolean(workerTerminal?.handle && workerTerminal.ptyId)
  const record: MentoredPairRecord = {
    ...pairDescription,
    worktreeId,
    runtimeTarget: target,
    runId: null,
    workerHandle: workerTerminal?.handle ?? null,
    mentorHandle: null,
    workerPtyId: workerTerminal?.ptyId ?? null,
    ...(workerReady && workerTerminal?.ptyId
      ? { workerIdentity: mentoredTerminalIdentity(workerTerminal, workerTerminal.ptyId) }
      : {}),
    workerTabId: workerTab.tabId,
    mentorTabId: null,
    mentorSurfaceRemote: false,
    ...(mentored.mentorModel ? { mentorModel: mentored.mentorModel } : {}),
    status: workerReady ? 'launching' : 'mentor-failed',
    ...(workerReady ? {} : { failure: 'worker-terminal' as const }),
    workerPromptDelivered: false,
    retry,
    createdAt: Date.now()
  }
  upsertMentoredPair(record)
  if (!workerReady) {
    console.warn('Mentored launch: Worker terminal never appeared; pair recorded as failed')
    trackMentoredPair(record, 'launch', 'mentor-failed', 'worker-terminal')
    return
  }

  // Why a fresh snapshot: the worker-terminal wait can span seconds and the
  // Worker tab/group may only be stamped into the store meanwhile. Everything
  // past the upsert is wrapped so an escaped exception converges the record
  // to mentor-failed instead of stranding it in 'launching' (issue #502).
  try {
    workerTab = resolveWorkerTab(useAppStore.getState(), workerTabArgs)
    const ready = patchMentoredPair(worktreeId, { workerTabId: workerTab.tabId })
    if (ready) {
      await finishMentoredLaunch(ready, 'launch')
    }
  } catch (error) {
    console.warn('Mentored launch: unexpected failure during pair setup', error)
    failLaunchingMentoredPair(worktreeId)
  }
}

/**
 * Retry only the missing half of a pair (issue #389): re-creates the Run when
 * the first attempt never got one, relaunches the Mentor pane, and delivers
 * the Worker prompt only if it is still outstanding. Returns false when no
 * recorded pair exists to retry.
 */
export async function retryMentoredPairLaunch(worktreeId: string): Promise<boolean> {
  const record = getMentoredPair(worktreeId)
  if (!record?.retry || record.status !== 'mentor-failed') {
    return false
  }
  patchMentoredPair(worktreeId, { status: 'launching', failure: undefined })
  trackMentoredPair(record, 'retry', 'launching')
  await finishMentoredLaunch(record, 'retry')
  return true
}
