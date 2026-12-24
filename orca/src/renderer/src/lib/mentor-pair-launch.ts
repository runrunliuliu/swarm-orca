import { useAppStore } from '@/store'
import { toHostSessionTabId } from '@/runtime/web-terminal-surface-id'
import { launchAgentInNewTab } from '@/lib/launch-agent-in-new-tab'
import { deliverSubmittedLaunchPromptWhenReady } from '@/lib/swarm-launch-prompt-delivery'
import { reportAgentPromptDeliveryFailure } from '@/lib/agent-prompt-delivery-failure'
import { buildMentoredLaunchPrompt } from '@/lib/mentor-launch-prompt'
import {
  getMentoredPair,
  patchMentoredPair,
  removeMentoredPair,
  upsertMentoredPair,
  type MentoredPairFailure,
  type MentoredPairRecord
} from '@/lib/mentor-pair-state'
import { saveMentoredPair } from './mentor-pair-persistence'
import { trackMentoredPair } from './mentor-pair-telemetry'
import { adoptAgentSessionLaunchVerdict } from '@/lib/agent-session-launch-plan'
import type { WorktreeCreationRequest } from '@/lib/pending-worktree-creation'
import {
  createMentoredRun,
  MENTOR_TERMINAL_WAIT_MS,
  mentoredTerminalIdentity,
  resolveWorkerTab,
  retryContextFrom,
  runtimeTargetForWorktree,
  waitForTerminal,
  WORKER_TERMINAL_WAIT_MS
} from '@/lib/mentor-pair-runtime'

// Re-exported so existing callers (mentor-pair-lifecycle) keep one import site.
export { runtimeTargetForWorktree }

/** A retry reuses the bound Worker and skips any prompt already handed to it. */
async function ensureMentorPaneAndWorkerPrompt(
  record: MentoredPairRecord,
  fail: (reason: MentoredPairFailure) => void,
  action: 'launch' | 'retry'
): Promise<void> {
  const { worktreeId } = record
  const target =
    record.runtimeTarget ?? runtimeTargetForWorktree(useAppStore.getState(), worktreeId)
  const retry = record.retry
  if (!retry) {
    return
  }

  let runId = record.runId
  if (!runId) {
    runId = await createMentoredRun(target, retry.objective, record.workerHandle ?? '')
    if (!runId) {
      fail('run-create')
      return
    }
    if (!patchMentoredPair(worktreeId, { runId })) {
      return
    }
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
  const workerTabArgs = {
    agent: retry.workerAgent,
    worktreeId,
    primaryTabId: retry.primaryTabId,
    startupTerminalTabId: retry.startupTerminalTabId,
    backendSpawned: retry.backendSpawned
  }
  const workerTab = resolveWorkerTab(freshState, workerTabArgs)

  const workerUnifiedTab = workerTab.tabId
    ? (freshState.unifiedTabsByWorktree?.[worktreeId] ?? []).find(
        (tab) =>
          tab.id === workerTab.tabId ||
          (workerTab.hostTabId !== null && toHostSessionTabId(tab.id) === workerTab.hostTabId)
      )
    : undefined
  const workerUnifiedGroupId =
    workerUnifiedTab?.groupId ?? freshState.activeGroupIdByWorktree[worktreeId]

  const mentorGroupId =
    record.layout === 'split' && workerUnifiedGroupId
      ? (freshState.createEmptySplitGroup(worktreeId, workerUnifiedGroupId, 'right') ??
        workerUnifiedGroupId)
      : workerUnifiedGroupId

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
    fail('mentor-launch')
    return
  }
  const mentorDeliveryResult = mentorLaunch.promptDeliveryResult
    ?.catch(() => ({ delivered: false, failureNotified: false }))
    .then((delivery) => {
      if (!delivery.delivered && !delivery.failureNotified) {
        reportAgentPromptDeliveryFailure(record.mentorAgent)
      }
      return delivery
    })

  const mentorTabId =
    mentorLaunch.surface.kind === 'local-terminal' ? mentorLaunch.surface.tabId : null
  patchMentoredPair(worktreeId, {
    mentorTabId,
    mentorSurfaceRemote: mentorLaunch.surface.kind !== 'local-terminal'
  })
  const mentorTerminal = await waitForTerminal({
    target,
    worktreeId,
    agent: record.mentorAgent,
    hostTabId: mentorTabId ? toHostSessionTabId(mentorTabId) : null,
    excludeHandles: new Set(record.workerHandle ? [record.workerHandle] : []),
    timeoutMs: MENTOR_TERMINAL_WAIT_MS
  })
  if (!getMentoredPair(worktreeId)) {
    return
  }
  if (!mentorTerminal?.handle || !mentorTerminal.ptyId) {
    fail('mentor-terminal')
    return
  }
  patchMentoredPair(worktreeId, { mentorHandle: mentorTerminal.handle })

  // The Worker would block on checkpoints if the Mentor did not receive its prompt.
  if (mentorDeliveryResult) {
    const delivery = await mentorDeliveryResult
    if (!delivery.delivered) {
      fail('mentor-prompt')
      return
    }
  }

  const current = getMentoredPair(worktreeId)
  if (!current) {
    return
  }
  let workerPromptUnsubmitted = false
  if (!current.workerPromptDelivered) {
    const currentWorkerTab = workerTab.tabId
      ? workerTab
      : resolveWorkerTab(useAppStore.getState(), workerTabArgs)
    if (!currentWorkerTab.tabId || !current.workerPtyId) {
      fail('worker-prompt')
      return
    }
    const delivery = await deliverSubmittedLaunchPromptWhenReady({
      tabId: currentWorkerTab.tabId,
      ptyId: current.workerPtyId,
      agent: retry.workerAgent,
      content: buildMentoredLaunchPrompt({
        role: 'worker',
        runId,
        peerHandle: mentorTerminal.handle,
        issueUrl: retry.issueUrl,
        repoPath: retry.repoPath,
        baseRef: retry.baseRef,
        note: retry.note
      })
    }).catch(() => 'failed' as const)
    if (delivery === 'failed') {
      fail('worker-prompt')
      return
    }
    workerPromptUnsubmitted = delivery === 'draft'
  }
  if (!getMentoredPair(worktreeId)) {
    return
  }
  if (current.workerIdentity) {
    saveMentoredPair({
      worktreeId,
      runtimeEnvironmentId: target.kind === 'environment' ? target.environmentId : null,
      runId,
      worker: current.workerIdentity,
      mentor: mentoredTerminalIdentity(mentorTerminal, mentorTerminal.ptyId),
      workerAgent: record.workerAgent,
      mentorAgent: record.mentorAgent,
      layout: record.layout,
      createdAt: record.createdAt
    })
  }
  patchMentoredPair(worktreeId, {
    status: 'active',
    failure: undefined,
    workerPromptDelivered: true
  })
  trackMentoredPair(
    record,
    action,
    'active',
    workerPromptUnsubmitted ? 'worker-prompt-unsubmitted' : undefined
  )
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
    fail('unexpected-launch')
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
  const record: MentoredPairRecord = {
    ...pairDescription,
    worktreeId,
    runtimeTarget: target,
    runId: null,
    workerHandle: null,
    mentorHandle: null,
    workerPtyId: null,
    workerTabId: null,
    mentorTabId: null,
    mentorSurfaceRemote: false,
    ...(mentored.mentorModel ? { mentorModel: mentored.mentorModel } : {}),
    status: 'launching',
    workerPromptDelivered: false,
    retry,
    createdAt: Date.now()
  }
  upsertMentoredPair(record)

  const workerTerminal = await waitForTerminal({
    target,
    worktreeId,
    agent: workerAgent,
    hostTabId: resolveWorkerTab(state, workerTabArgs).hostTabId,
    timeoutMs: WORKER_TERMINAL_WAIT_MS
  })
  if (getMentoredPair(worktreeId) !== record) {
    return
  }
  if (!workerTerminal?.handle || !workerTerminal.ptyId) {
    trackMentoredPair(record, 'launch', 'mentor-failed', 'worker-terminal')
    removeMentoredPair(worktreeId)
    return
  }
  // Group stamps can arrive during the Worker terminal wait.
  const workerTab = resolveWorkerTab(useAppStore.getState(), workerTabArgs)
  const ready = patchMentoredPair(worktreeId, {
    workerHandle: workerTerminal.handle,
    workerPtyId: workerTerminal.ptyId,
    workerIdentity: mentoredTerminalIdentity(workerTerminal, workerTerminal.ptyId),
    workerTabId: workerTab.tabId
  })
  if (ready) {
    await finishMentoredLaunch(ready, 'launch')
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
