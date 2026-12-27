import { toHostSessionTabId } from '@/runtime/web-terminal-surface-id'
import { useAppStore } from '@/store'
import { adoptAgentSessionLaunchVerdict } from '@/lib/agent-session-launch-plan'
import { reportAgentPromptDeliveryFailure } from '@/lib/agent-prompt-delivery-failure'
import { launchAgentInNewTab } from '@/lib/launch-agent-in-new-tab'
import { buildMentoredReenablePrompt } from '@/lib/mentor-launch-prompt'
import { notifyWorkerMentoredReenabled } from '@/lib/mentor-pair-launch'
import {
  saveMentoredPair,
  toMentoredPairUpsert,
  upsertRuntimeMentoredPair
} from '@/lib/mentor-pair-persistence'
import {
  createMentoredRun,
  MENTOR_TERMINAL_WAIT_MS,
  MENTORED_RUN_OBJECTIVE_PREFIX,
  mentoredTerminalIdentity,
  runtimeTargetForWorktree,
  waitForTerminal
} from '@/lib/mentor-pair-runtime'
import {
  getMentoredPair,
  patchMentoredPair,
  type MentoredPairFailure
} from '@/lib/mentor-pair-state'
import { trackMentoredPair } from '@/lib/mentor-pair-telemetry'
import type { MentoredLaunchLayout } from '@/lib/swarm-launch-prompt'
import type { TuiAgent } from '../../../shared/tui-agent'

const REENABLE_WORKER_WAIT_MS = 2_000

export type MentoredReenableOptions = {
  mentorAgent?: TuiAgent
  mentorModel?: string | null
  layout?: MentoredLaunchLayout
}

export type MentoredReenableOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-released' | 'worker-missing' | 'run-create' | 'mentor-failed' }

function resolveWorkerGroupId(
  worktreeId: string,
  workerTabId: string | null
): string | undefined {
  const state = useAppStore.getState()
  const unifiedTabs = state.unifiedTabsByWorktree?.[worktreeId] ?? []
  const workerUnified = workerTabId
    ? unifiedTabs.find(
        (tab) =>
          tab.id === workerTabId ||
          tab.entityId === workerTabId ||
          toHostSessionTabId(tab.id) === toHostSessionTabId(workerTabId)
      )
    : undefined
  return workerUnified?.groupId ?? state.activeGroupIdByWorktree?.[worktreeId]
}

/**
 * Re-enable a read-only Mentor on an existing worktree after release (issue #552):
 * reuses the active Worker in the workspace, opens a fresh lightweight Run,
 * launches a new Mentor pane with a continuation prompt, and transitions the
 * pair record back to `active`.
 */
export async function reenableMentoredMentor(
  worktreeId: string,
  options?: MentoredReenableOptions
): Promise<MentoredReenableOutcome> {
  const record = getMentoredPair(worktreeId)
  if (!record || record.status !== 'released') {
    return { ok: false, reason: 'not-released' }
  }
  const state = useAppStore.getState()
  const target = record.runtimeTarget ?? runtimeTargetForWorktree(state, worktreeId)
  const mentorAgent = options?.mentorAgent ?? record.mentorAgent
  const mentorModel =
    options?.mentorModel !== undefined ? options.mentorModel : (record.mentorModel ?? null)
  const layout = options?.layout ?? record.layout

  const localTabs = state.tabsByWorktree?.[worktreeId] ?? []
  let resolvedWorkerTabId: string | null = record.workerTabId
  if (!resolvedWorkerTabId && record.workerPtyId) {
    resolvedWorkerTabId = localTabs.find((tab) => tab.ptyId === record.workerPtyId)?.id ?? null
  }
  if (!resolvedWorkerTabId) {
    resolvedWorkerTabId =
      localTabs.find(
        (tab) => tab.id !== record.mentorTabId && tab.launchAgent === record.workerAgent
      )?.id ?? null
  }

  const workerTerminal = await waitForTerminal({
    target,
    worktreeId,
    agent: record.workerAgent,
    hostTabId: resolvedWorkerTabId ? toHostSessionTabId(resolvedWorkerTabId) : null,
    excludeHandles: new Set(record.mentorHandle ? [record.mentorHandle] : []),
    timeoutMs: REENABLE_WORKER_WAIT_MS
  })
  if (!workerTerminal?.handle || !workerTerminal.ptyId) {
    trackMentoredPair(
      { workerAgent: record.workerAgent, mentorAgent, layout },
      'reenable',
      'released',
      'worker-terminal'
    )
    return { ok: false, reason: 'worker-missing' }
  }

  const objective =
    record.retry?.objective ?? `${MENTORED_RUN_OBJECTIVE_PREFIX}${worktreeId.split('::').at(-1) ?? worktreeId}`
  const newRunId = await createMentoredRun(target, objective, workerTerminal.handle)
  if (!newRunId) {
    trackMentoredPair(
      { workerAgent: record.workerAgent, mentorAgent, layout },
      'reenable',
      'released',
      'run-create'
    )
    return { ok: false, reason: 'run-create' }
  }

  const previousRunId = record.runId
  const workerIdentity = mentoredTerminalIdentity(workerTerminal, workerTerminal.ptyId)
  const nextRetry = {
    ...(record.retry ?? {
      objective,
      workerAgent: record.workerAgent,
      primaryTabId: resolvedWorkerTabId,
      backendSpawned: false,
      issueUrl: null,
      repoPath: null,
      baseRef: null,
      note: ''
    }),
    primaryTabId: resolvedWorkerTabId,
    reenable: true,
    previousRunId
  }

  const launching = patchMentoredPair(worktreeId, {
    runtimeTarget: target,
    runId: newRunId,
    workerHandle: workerTerminal.handle,
    workerPtyId: workerTerminal.ptyId,
    workerIdentity,
    workerTabId: resolvedWorkerTabId,
    mentorHandle: null,
    mentorPtyId: null,
    mentorIdentity: undefined,
    mentorTabId: null,
    mentorSurfaceRemote: false,
    mentorSurfaceClosed: false,
    mentorAgent,
    mentorModel,
    layout,
    status: 'launching',
    failure: undefined,
    releasedAt: null,
    lastTurnCount: null,
    barDismissed: false,
    workerPromptDelivered: true,
    retry: nextRetry
  })
  if (!launching) {
    return { ok: false, reason: 'mentor-failed' }
  }
  trackMentoredPair(launching, 'reenable', 'launching')

  const fail = (reason: MentoredPairFailure): MentoredReenableOutcome => {
    patchMentoredPair(worktreeId, { status: 'mentor-failed', failure: reason })
    trackMentoredPair(launching, 'reenable', 'mentor-failed', reason)
    return { ok: false, reason: 'mentor-failed' }
  }

  try {
    const mentorPrompt = buildMentoredReenablePrompt({
      runId: newRunId,
      peerHandle: workerTerminal.handle,
      previousRunId,
      issueUrl: nextRetry.issueUrl,
      repoPath: nextRetry.repoPath,
      baseRef: nextRetry.baseRef,
      note: nextRetry.note
    })
    const mentorSessionPlan = adoptAgentSessionLaunchVerdict({
      route: 'terminal-tui',
      agent: mentorAgent,
      worktreeId,
      prompt: mentorPrompt,
      promptDelivery: 'submit-after-ready'
    })

    const freshState = useAppStore.getState()
    const workerGroupId = resolveWorkerGroupId(worktreeId, resolvedWorkerTabId)
    const mentorGroupId =
      layout === 'split' && workerGroupId
        ? (freshState.createEmptySplitGroup?.(worktreeId, workerGroupId, 'right') ?? workerGroupId)
        : workerGroupId

    const mentorLaunch = launchAgentInNewTab({
      agent: mentorAgent,
      worktreeId,
      ...(mentorGroupId ? { groupId: mentorGroupId } : {}),
      ...(mentorModel ? { model: mentorModel } : {}),
      prompt: mentorPrompt,
      promptDelivery: 'submit-after-ready',
      launchSource: 'new_workspace_composer',
      agentSessionLaunchPlan: mentorSessionPlan
    })
    if (!mentorLaunch) {
      return fail('mentor-launch')
    }
    const mentorDeliveryResult = mentorLaunch.promptDeliveryResult
      ?.catch(() => ({ delivered: false, failureNotified: false }))
      .then((delivery) => {
        if (!delivery.delivered && !delivery.failureNotified) {
          reportAgentPromptDeliveryFailure(mentorAgent)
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
      agent: mentorAgent,
      hostTabId: mentorTabId ? toHostSessionTabId(mentorTabId) : null,
      excludeHandles: new Set([workerTerminal.handle]),
      timeoutMs: MENTOR_TERMINAL_WAIT_MS
    })
    if (!getMentoredPair(worktreeId)) {
      return { ok: false, reason: 'mentor-failed' }
    }
    if (!mentorTerminal?.handle || !mentorTerminal.ptyId) {
      return fail('mentor-terminal')
    }

    const mentorIdentity = mentoredTerminalIdentity(mentorTerminal, mentorTerminal.ptyId)
    patchMentoredPair(worktreeId, {
      mentorHandle: mentorTerminal.handle,
      mentorPtyId: mentorTerminal.ptyId,
      mentorIdentity
    })

    if (mentorDeliveryResult) {
      const delivery = await mentorDeliveryResult
      if (!delivery.delivered) {
        return fail('mentor-prompt')
      }
    }

    if (!getMentoredPair(worktreeId)) {
      return { ok: false, reason: 'mentor-failed' }
    }

    saveMentoredPair({
      worktreeId,
      runtimeEnvironmentId: target.kind === 'environment' ? target.environmentId : null,
      runId: newRunId,
      worker: workerIdentity,
      mentor: mentorIdentity,
      workerAgent: record.workerAgent,
      mentorAgent,
      mentorModel,
      layout,
      status: 'active',
      releasedAt: null,
      barDismissed: false,
      createdAt: record.createdAt
    })

    const active = patchMentoredPair(worktreeId, {
      status: 'active',
      failure: undefined,
      releasedAt: null,
      barDismissed: false,
      workerPromptDelivered: true
    })
    // Re-enable writes a fresh Run id over the released runtime row (#599);
    // failure here only warns — prompts are already delivered.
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
    if (active) {
      await notifyWorkerMentoredReenabled(
        active,
        newRunId,
        workerTerminal.handle,
        mentorTerminal.handle,
        'reenable'
      )
      trackMentoredPair(active, 'reenable', 'active')
    }
    return { ok: true }
  } catch {
    return fail('launch-error')
  }
}
