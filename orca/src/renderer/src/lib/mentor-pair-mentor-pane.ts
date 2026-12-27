import { useAppStore } from '@/store'
import { toHostSessionTabId } from '@/runtime/web-terminal-surface-id'
import { launchAgentInNewTab } from '@/lib/launch-agent-in-new-tab'
import { deliverSubmittedLaunchPromptWhenReady } from '@/lib/swarm-launch-prompt-delivery'
import { reportAgentPromptDeliveryFailure } from '@/lib/agent-prompt-delivery-failure'
import { buildMentoredLaunchPrompt, buildMentoredReenablePrompt } from '@/lib/mentor-launch-prompt'
import {
  getMentoredPair,
  patchMentoredPair,
  type MentoredPairFailure,
  type MentoredPairRecord
} from '@/lib/mentor-pair-state'
import {
  saveMentoredPair,
  toMentoredPairUpsert,
  upsertRuntimeMentoredPair
} from './mentor-pair-persistence'
import { trackMentoredPair } from './mentor-pair-telemetry'
import { adoptAgentSessionLaunchVerdict } from '@/lib/agent-session-launch-plan'
import {
  createMentoredRun,
  MENTOR_TERMINAL_WAIT_MS,
  mentoredTerminalIdentity,
  resolveWorkerTab,
  runtimeTargetForWorktree,
  waitForTerminal
} from '@/lib/mentor-pair-runtime'
import { notifyWorkerMentoredReenabled } from './mentor-pair-worker-notification'

/** A retry reuses the bound Worker and skips any prompt already handed to it. */
export async function ensureMentorPaneAndWorkerPrompt(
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

  const mentorPrompt = retry.reenable
    ? buildMentoredReenablePrompt({
        runId,
        peerHandle: record.workerHandle ?? '',
        previousRunId: retry.previousRunId ?? null,
        issueUrl: retry.issueUrl,
        repoPath: retry.repoPath,
        baseRef: retry.baseRef,
        note: retry.note
      })
    : buildMentoredLaunchPrompt({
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
  const mentorIdentity = mentoredTerminalIdentity(mentorTerminal, mentorTerminal.ptyId)
  patchMentoredPair(worktreeId, {
    mentorHandle: mentorTerminal.handle,
    mentorPtyId: mentorTerminal.ptyId,
    mentorIdentity
  })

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
      mentor: mentorIdentity,
      workerAgent: record.workerAgent,
      mentorAgent: record.mentorAgent,
      mentorModel: record.mentorModel ?? null,
      layout: record.layout,
      status: 'active',
      releasedAt: null,
      barDismissed: false,
      createdAt: record.createdAt
    })
  }
  const active = patchMentoredPair(worktreeId, {
    status: 'active',
    failure: undefined,
    releasedAt: null,
    barDismissed: false,
    workerPromptDelivered: true
  })
  // The runtime row is the durable copy every client and auto-evolve reads (#599).
  // Prompts are already delivered here, so a sync failure only warns — it must
  // never trigger a second prompt or fail the launch.
  if (active?.runId && active.workerIdentity && active.mentorIdentity && active.runtimeTarget) {
    void upsertRuntimeMentoredPair(
      active.runtimeTarget,
      toMentoredPairUpsert({
        worktreeId,
        runId: active.runId,
        worker: active.workerIdentity,
        mentor: active.mentorIdentity,
        workerAgent: active.workerAgent,
        mentorAgent: active.mentorAgent,
        mentorModel: active.mentorModel ?? null,
        layout: active.layout,
        status: 'active',
        source: 'ui',
        createdAt: active.createdAt
      })
    )
  }
  if (active && retry.reenable && active.workerHandle) {
    await notifyWorkerMentoredReenabled(
      active,
      runId,
      active.workerHandle,
      mentorTerminal.handle,
      'retry'
    )
  }
  trackMentoredPair(
    record,
    action,
    'active',
    workerPromptUnsubmitted ? 'worker-prompt-unsubmitted' : undefined
  )
}
