import { useAppStore } from '@/store'
import { toHostSessionTabId } from '@/runtime/web-terminal-surface-id'
import { launchAgentInNewTab } from '@/lib/launch-agent-in-new-tab'
import { deliverSubmittedLaunchPromptWhenReady } from '@/lib/swarm-launch-prompt-delivery'
import { reportAgentPromptDeliveryFailure } from '@/lib/agent-prompt-delivery-failure'
import { buildMentoredLaunchPrompt } from '@/lib/mentor-launch-prompt'
import {
  getMentoredPair,
  patchMentoredPair,
  upsertMentoredPair,
  type MentoredPairRecord
} from '@/lib/mentor-pair-state'
import { adoptAgentSessionLaunchVerdict } from '@/lib/agent-session-launch-plan'
import type { WorktreeCreationRequest } from '@/lib/pending-worktree-creation'
import {
  createMentoredRun,
  MENTOR_TERMINAL_WAIT_MS,
  resolveWorkerTab,
  retryContextFrom,
  runtimeTargetForWorktree,
  waitForTerminal,
  WORKER_TERMINAL_WAIT_MS
} from '@/lib/mentor-pair-runtime'

// Re-exported so existing callers (mentor-pair-lifecycle) keep one import site.
export { runtimeTargetForWorktree }

/**
 * Last-resort convergence (issue #502): an escaped exception must never leave
 * a pair record parked in 'launching' — the collaboration bar would show
 * "Mentor starting…" forever and the deliver gate would keep refusing with
 * mentor-release-failed. Only a still-launching record is downgraded; a pair
 * that already reached 'active' keeps its state.
 */
export function failLaunchingMentoredPair(worktreeId: string): void {
  if (getMentoredPair(worktreeId)?.status !== 'launching') {
    return
  }
  try {
    patchMentoredPair(worktreeId, { status: 'mentor-failed', failure: 'launch-error' })
  } catch (error) {
    console.warn('Mentored launch: could not record the failure state', error)
  }
}

/**
 * Launch (or relaunch) the Mentor pane for a recorded pair and, once the Mentor
 * terminal is confirmed, deliver the Worker prompt if it never went out.
 *
 * Shared by the post-create flow and the collaboration bar's retry: it never
 * re-waits for the Worker terminal (the record already holds its handle/pty)
 * and it never re-delivers a Worker prompt (`workerPromptDelivered`), so a
 * retry only tops up the missing Mentor.
 */
async function ensureMentorPaneAndWorkerPrompt(
  record: MentoredPairRecord
): Promise<void> {
  const { worktreeId } = record
  const state = useAppStore.getState()
  const target = runtimeTargetForWorktree(state, worktreeId)
  const retry = record.retry

  let runId = record.runId
  if (!runId) {
    runId = await createMentoredRun(target, retry.objective, record.workerHandle ?? '')
    if (!runId) {
      patchMentoredPair(worktreeId, { status: 'mentor-failed', failure: 'run-create' })
      return
    }
    patchMentoredPair(worktreeId, { runId })
  }

  const mentorPrompt = buildMentoredLaunchPrompt({
    role: 'mentor',
    runId,
    peerHandle: record.workerHandle ?? '',
    issueUrl: retry.issueUrl,
    repoPath: retry.repoPath,
    baseRef: retry.baseRef,
    note: retry.note
  })

  // Why a forced verdict: the pair contract is two TUI terminals, but the
  // user's chat-by-default settings would otherwise open the Mentor as a
  // structured session with no pane to paste into.
  const mentorSessionPlan = adoptAgentSessionLaunchVerdict({
    route: 'terminal-tui',
    agent: record.mentorAgent,
    worktreeId,
    prompt: mentorPrompt,
    promptDelivery: 'submit-after-ready'
  })

  // Why a fresh snapshot: tab/group stamps can land while the Run create and
  // terminal waits run; reading the pre-await snapshot would drop the split.
  const freshState = useAppStore.getState()
  const workerTab = resolveWorkerTab(freshState, {
    agent: retry.workerAgent,
    worktreeId,
    primaryTabId: retry.primaryTabId,
    startupTerminalTabId: retry.startupTerminalTabId,
    backendSpawned: retry.backendSpawned
  })

  const workerUnifiedTab = workerTab.tabId
    ? (freshState.unifiedTabsByWorktree?.[worktreeId] ?? []).find(
        (tab) =>
          tab.id === workerTab.tabId ||
          (workerTab.hostTabId !== null && toHostSessionTabId(tab.id) === workerTab.hostTabId)
      )
    : undefined
  const workerUnifiedGroupId =
    workerUnifiedTab?.groupId ?? freshState.activeGroupIdByWorktree[worktreeId]

  let mentorGroupId: string | undefined = workerUnifiedGroupId
  if (record.layout === 'split' && workerUnifiedGroupId) {
    mentorGroupId =
      freshState.createEmptySplitGroup(worktreeId, workerUnifiedGroupId, 'right') ??
      workerUnifiedGroupId
  }

  const mentorLaunch = launchAgentInNewTab({
    agent: record.mentorAgent,
    worktreeId,
    ...(mentorGroupId ? { groupId: mentorGroupId } : {}),
    ...(record.mentorModel ? { model: record.mentorModel } : {}),
    prompt: mentorPrompt,
    promptDelivery: 'submit-after-ready',
    launchSource: 'new_workspace_composer',
    agentSessionLaunchPlan: mentorSessionPlan
  })
  if (!mentorLaunch) {
    console.warn('Mentored launch: Mentor agent launch returned no surface')
    patchMentoredPair(worktreeId, { status: 'mentor-failed', failure: 'mentor-launch' })
    return
  }
  const mentorDeliveryResult = mentorLaunch.promptDeliveryResult
  if (mentorDeliveryResult) {
    void mentorDeliveryResult
      .then((delivery) => {
        if (!delivery.delivered && !delivery.failureNotified) {
          reportAgentPromptDeliveryFailure(record.mentorAgent)
        }
      })
      .catch((error: unknown) => {
        console.warn('Mentored launch: Mentor prompt delivery failed', error)
        reportAgentPromptDeliveryFailure(record.mentorAgent)
      })
  }

  const mentorHostTabId =
    mentorLaunch.surface.kind === 'local-terminal'
      ? toHostSessionTabId(mentorLaunch.surface.tabId)
      : null
  const mentorTerminal = await waitForTerminal({
    target,
    worktreeId,
    agent: record.mentorAgent,
    hostTabId: mentorHostTabId,
    excludeHandles: new Set(record.workerHandle ? [record.workerHandle] : []),
    timeoutMs: MENTOR_TERMINAL_WAIT_MS
  })
  const mentorTabId =
    mentorLaunch.surface.kind === 'local-terminal' ? mentorLaunch.surface.tabId : null
  if (!mentorTerminal?.handle || !mentorTerminal.ptyId || !record.workerPtyId) {
    console.warn('Mentored launch: Mentor terminal never appeared')
    patchMentoredPair(worktreeId, {
      status: 'mentor-failed',
      failure: 'mentor-terminal',
      mentorHandle: mentorTerminal?.handle ?? null,
      mentorTabId,
      mentorSurfaceRemote: mentorLaunch.surface.kind !== 'local-terminal'
    })
    return
  }

  // Issue #389: a Mentor pane whose prompt never landed is a failed Mentor,
  // not an active one — the Worker must not receive its pairing prompt (it
  // would block on checkpoint replies that can never arrive) until the user
  // retries or degrades.
  if (mentorDeliveryResult) {
    const delivery = await mentorDeliveryResult.catch(() => null)
    if (!delivery?.delivered) {
      patchMentoredPair(worktreeId, {
        status: 'mentor-failed',
        failure: 'mentor-prompt',
        mentorHandle: mentorTerminal.handle,
        mentorTabId,
        mentorSurfaceRemote: mentorLaunch.surface.kind !== 'local-terminal'
      })
      return
    }
  }

  patchMentoredPair(worktreeId, {
    status: 'active',
    failure: undefined,
    runId,
    mentorHandle: mentorTerminal.handle,
    mentorTabId,
    mentorSurfaceRemote: mentorLaunch.surface.kind !== 'local-terminal'
  })

  if (record.workerPromptDelivered) {
    return
  }
  const current = getMentoredPair(worktreeId)
  if (!current || current.workerPromptDelivered) {
    return
  }
  const currentWorkerTab = workerTab.tabId
    ? workerTab
    : resolveWorkerTab(useAppStore.getState(), {
        agent: retry.workerAgent,
        worktreeId,
        primaryTabId: retry.primaryTabId,
        startupTerminalTabId: retry.startupTerminalTabId,
        backendSpawned: retry.backendSpawned
      })
  if (!currentWorkerTab.tabId || !record.workerPtyId) {
    console.warn('Mentored launch: no renderer tab for the Worker pane; prompt skipped')
    return
  }
  const workerPrompt = buildMentoredLaunchPrompt({
    role: 'worker',
    runId,
    peerHandle: mentorTerminal.handle,
    issueUrl: retry.issueUrl,
    repoPath: retry.repoPath,
    baseRef: retry.baseRef,
    note: retry.note
  })
  await deliverSubmittedLaunchPromptWhenReady({
    tabId: currentWorkerTab.tabId,
    ptyId: record.workerPtyId,
    agent: retry.workerAgent,
    content: workerPrompt
  })
    .then(() => {
      patchMentoredPair(worktreeId, { workerPromptDelivered: true })
    })
    .catch((error: unknown) => {
      console.warn('Mentored launch: Worker prompt delivery failed', error)
      reportAgentPromptDeliveryFailure(retry.workerAgent)
    })
}

/**
 * The Mentored post-create step: bind a lightweight Run to the Worker pane,
 * open the Mentor TUI beside it, then hand each pane its role prompt.
 *
 * Everything here is best-effort on top of an already-created workspace: a
 * missing terminal, a refused Run or a failed paste degrades to "the pair
 * did not fully start" with a warning, never to a rolled-back worktree. Both
 * prompts are composed only after the Run id and both handles exist, which is
 * why they cannot ride the create request itself. Since issue #389 every
 * partial outcome is also written to `mentor-pair-state`, so the collaboration
 * bar can offer retry / degrade instead of leaving a silent half-pair.
 */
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
  const workerReady = Boolean(workerTerminal?.handle)
  const record: MentoredPairRecord = {
    worktreeId,
    runId: null,
    workerHandle: workerTerminal?.handle ?? null,
    mentorHandle: null,
    workerPtyId: workerTerminal?.ptyId ?? null,
    workerTabId: workerTab.tabId,
    mentorTabId: null,
    mentorSurfaceRemote: false,
    workerAgent,
    mentorAgent: mentored.mentorAgent,
    ...(mentored.mentorModel ? { mentorModel: mentored.mentorModel } : {}),
    layout: mentored.layout,
    status: workerReady ? 'launching' : 'mentor-failed',
    ...(workerReady ? {} : { failure: 'worker-terminal' as const }),
    workerPromptDelivered: false,
    retry,
    createdAt: Date.now()
  }
  upsertMentoredPair(record)
  if (!workerReady) {
    console.warn('Mentored launch: Worker terminal never appeared; pair recorded as failed')
    return
  }

  // Why a fresh snapshot: the worker-terminal wait can span seconds and the
  // Worker tab/group may only be stamped into the store meanwhile. Everything
  // past the upsert is wrapped so an escaped exception converges the record
  // to mentor-failed instead of stranding it in 'launching' (issue #502).
  try {
    workerTab = resolveWorkerTab(useAppStore.getState(), workerTabArgs)
    patchMentoredPair(worktreeId, { workerTabId: workerTab.tabId })
    await ensureMentorPaneAndWorkerPrompt({ ...record, workerTabId: workerTab.tabId })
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
  if (!record || record.status === 'released' || record.status === 'degraded') {
    return false
  }
  try {
    patchMentoredPair(worktreeId, { status: 'launching', failure: undefined })
    await ensureMentorPaneAndWorkerPrompt(record)
  } catch (error) {
    console.warn('Mentored launch: retry failed unexpectedly', error)
    failLaunchingMentoredPair(worktreeId)
  }
  return true
}
