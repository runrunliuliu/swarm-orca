import { useAppStore } from '@/store'
import { callRuntimeRpc, type RuntimeClientTarget } from '@/runtime/runtime-rpc-client'
import { resolveWorktreeOperationRoute } from './worktree-operation-route'
import { getMentoredPair, upsertMentoredPair } from './mentor-pair-state'
import { MENTORED_RUN_OBJECTIVE_PREFIX } from './mentor-pair-runtime'
import { trackMentoredPair } from './mentor-pair-telemetry'
import {
  readSavedMentoredPairs,
  saveMentoredPair,
  type SavedMentoredPair
} from './mentor-pair-persistence'
import type {
  RuntimeTerminalListResult,
  RuntimeTerminalSummary
} from '../../../shared/runtime-terminal-contracts'

const inFlight = new Map<string, Promise<boolean>>()

function matchingTerminal(
  terminals: readonly RuntimeTerminalSummary[],
  pair: SavedMentoredPair,
  saved: SavedMentoredPair['worker']
): RuntimeTerminalSummary | undefined {
  return terminals.find(
    (terminal) =>
      terminal.worktreeId === pair.worktreeId &&
      terminal.connected &&
      terminal.ptyId === saved.ptyId &&
      (saved.executionHostId === null || terminal.executionHostId === saved.executionHostId) &&
      // A runtime restart can remint the handle for the same live PTY.
      (saved.incarnationId === null
        ? terminal.handle === saved.handle
        : terminal.incarnationId === saved.incarnationId)
  )
}

function inventoriedTerminal(
  list: RuntimeTerminalListResult,
  saved: SavedMentoredPair['worker']
): boolean {
  const host = saved.executionHostId
  return (
    !list.truncated &&
    host !== null &&
    list.hostScope?.hostIds.some((id) => id === host) === true &&
    !list.hostScope.omittedHostIds.some((id) => id === host)
  )
}

function restoreAsReleased(
  saved: SavedMentoredPair,
  target: RuntimeClientTarget,
  releasedAt: number | null
): void {
  upsertMentoredPair({
    worktreeId: saved.worktreeId,
    runtimeTarget: target,
    runId: saved.runId,
    workerHandle: saved.worker.handle,
    mentorHandle: saved.mentor.handle,
    workerPtyId: saved.worker.ptyId,
    workerIdentity: saved.worker,
    workerTabId: null,
    mentorPtyId: saved.mentor.ptyId,
    mentorIdentity: saved.mentor,
    mentorTabId: null,
    mentorSurfaceRemote: target.kind === 'environment',
    mentorSurfaceClosed: true,
    workerAgent: saved.workerAgent,
    mentorAgent: saved.mentorAgent,
    ...(saved.mentorModel !== undefined ? { mentorModel: saved.mentorModel } : {}),
    layout: saved.layout,
    status: 'released',
    releasedAt,
    lastTurnCount: saved.lastTurnCount ?? null,
    barDismissed: saved.barDismissed ?? false,
    workerPromptDelivered: true,
    retry: null,
    createdAt: saved.createdAt
  })
  trackMentoredPair(saved, 'restore', 'released')
}

async function reconcileSavedPair(saved: SavedMentoredPair): Promise<boolean> {
  const { worktreeId, runtimeEnvironmentId } = saved
  const route = resolveWorktreeOperationRoute(useAppStore.getState(), worktreeId)
  if (!route || route.runtimeEnvironmentId !== runtimeEnvironmentId) {
    return false
  }
  if (
    runtimeEnvironmentId === null &&
    saved.worker.executionHostId !== null &&
    route.executionHostId !== saved.worker.executionHostId
  ) {
    return false
  }
  const target: RuntimeClientTarget = runtimeEnvironmentId
    ? { kind: 'environment', environmentId: runtimeEnvironmentId }
    : { kind: 'local' }
  if (saved.status === 'released') {
    restoreAsReleased(saved, target, saved.releasedAt ?? null)
    return true
  }
  const options = { timeoutMs: 10_000 }
  const stillCurrent = (): boolean => {
    const currentRoute = resolveWorktreeOperationRoute(useAppStore.getState(), worktreeId)
    return (
      currentRoute?.executionHostId === route.executionHostId &&
      currentRoute.runtimeEnvironmentId === runtimeEnvironmentId &&
      readSavedMentoredPairs().some((pair) => JSON.stringify(pair) === JSON.stringify(saved))
    )
  }
  try {
    const list = await callRuntimeRpc<RuntimeTerminalListResult>(
      target,
      'terminal.list',
      {
        worktree: `id:${worktreeId}`,
        limit: 100,
        requireFreshPtyLiveness: true,
        includeVisualLayouts: false
      },
      options
    )
    const worker = matchingTerminal(list.terminals, saved, saved.worker)
    const mentor = matchingTerminal(list.terminals, saved, saved.mentor)
    const current = worker
      ? await callRuntimeRpc<{
          run: { id: string; kind: string; objective: string; retired_at: string | null } | null
          coordinatorPolicy: string | null
        }>(target, 'orchestration.runCurrent', { from: worker.handle }, options)
      : null
    // A launch or workspace purge can land while the read is in flight.
    if (getMentoredPair(worktreeId)) {
      return true
    }
    if (!stillCurrent()) {
      return !readSavedMentoredPairs().some((pair) => pair.worktreeId === worktreeId)
    }
    if (
      (current &&
        (current.run?.id !== saved.runId ||
          current.run.retired_at !== null ||
          current.run.kind !== 'manual' ||
          !current.run.objective.startsWith(MENTORED_RUN_OBJECTIVE_PREFIX) ||
          current.coordinatorPolicy !== null)) ||
      (!worker && inventoriedTerminal(list, saved.worker)) ||
      (!mentor && inventoriedTerminal(list, saved.mentor))
    ) {
      // Issue #552: an unbound Run or exited Mentor degrades to `released`
      // instead of silently discarding history and the re-enable entry.
      const releasedAt = saved.releasedAt ?? Date.now()
      saveMentoredPair({
        ...saved,
        status: 'released',
        releasedAt,
        barDismissed: saved.barDismissed ?? false
      })
      restoreAsReleased(saved, target, releasedAt)
      return true
    }
    if (!worker || !mentor || worker.handle === mentor.handle) {
      return false
    }
    const localTabs =
      target.kind === 'local' ? (useAppStore.getState().tabsByWorktree?.[worktreeId] ?? []) : []
    const localWorkerTabId = localTabs.find((tab) => tab.ptyId === worker.ptyId)?.id ?? null
    const localMentorTabId = localTabs.find((tab) => tab.ptyId === mentor.ptyId)?.id ?? null
    upsertMentoredPair({
      worktreeId,
      runtimeTarget: target,
      runId: saved.runId,
      workerHandle: worker.handle,
      mentorHandle: mentor.handle,
      workerPtyId: worker.ptyId,
      workerIdentity: saved.worker,
      workerTabId: localWorkerTabId,
      mentorPtyId: mentor.ptyId,
      mentorIdentity: saved.mentor,
      // Local hydrated tabs can be stopped in place; unhydrated or remote panes fall back to terminal.close by handle.
      mentorTabId: localMentorTabId,
      mentorSurfaceRemote: target.kind === 'environment',
      workerAgent: saved.workerAgent,
      mentorAgent: saved.mentorAgent,
      ...(saved.mentorModel !== undefined ? { mentorModel: saved.mentorModel } : {}),
      layout: saved.layout,
      status: 'active',
      workerPromptDelivered: true,
      retry: null,
      createdAt: saved.createdAt
    })
    trackMentoredPair(saved, 'restore', 'active')
    return true
  } catch {
    // Transport loss and partial inventories leave the saved identity available for another read.
    return false
  }
}

/** True once delivery can rely on the renderer's pair lookup for this workspace. */
export function recoverMentoredPair(worktreeId: string): Promise<boolean> {
  if (getMentoredPair(worktreeId)) {
    return Promise.resolve(true)
  }
  const pending = inFlight.get(worktreeId)
  if (pending) {
    return pending
  }
  const saved = readSavedMentoredPairs().find((pair) => pair.worktreeId === worktreeId)
  if (!saved) {
    return Promise.resolve(true)
  }
  const recovery = reconcileSavedPair(saved).finally(() => inFlight.delete(worktreeId))
  inFlight.set(worktreeId, recovery)
  return recovery
}
