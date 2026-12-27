import { useAppStore } from '@/store'
import { callRuntimeRpc, type RuntimeClientTarget } from '@/runtime/runtime-rpc-client'
import { resolveWorktreeOperationRoute } from './worktree-operation-route'
import { getMentoredPair, upsertMentoredPair } from './mentor-pair-state'
import { MENTORED_RUN_OBJECTIVE_PREFIX } from './mentor-pair-runtime'
import { trackMentoredPair } from './mentor-pair-telemetry'
import {
  listRuntimeMentoredPairs,
  patchRuntimeMentoredPair,
  readSavedMentoredPairs,
  saveMentoredPair,
  updateSavedMentoredPair,
  type RuntimeMentoredPair,
  type SavedMentoredPair
} from './mentor-pair-persistence'
import type {
  RuntimeTerminalListResult,
  RuntimeTerminalSummary
} from '../../../shared/runtime-terminal-contracts'

/** Runtime rows and legacy localStorage rows share one liveness reconcile. */
export type MentoredPairReconcileSource =
  | { kind: 'saved' }
  | { kind: 'runtime'; pair: RuntimeMentoredPair }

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

export function savedFromRuntime(
  pair: RuntimeMentoredPair,
  target: RuntimeClientTarget
): SavedMentoredPair {
  return {
    worktreeId: pair.worktreeId,
    runtimeEnvironmentId: target.kind === 'environment' ? target.environmentId : null,
    runId: pair.runId,
    worker: pair.worker,
    mentor: pair.mentor,
    workerAgent: pair.workerAgent,
    mentorAgent: pair.mentorAgent,
    mentorModel: pair.mentorModel,
    layout: pair.layout,
    status: pair.status,
    releasedAt: pair.releasedAt,
    lastTurnCount: pair.lastTurnCount,
    barDismissed: pair.barDismissed,
    createdAt: pair.createdAt
  }
}

export function runtimeStamp(pair: RuntimeMentoredPair): string {
  return `${pair.runId}|${pair.status}|${pair.updatedAt}`
}

export async function reconcileMentoredPair(
  saved: SavedMentoredPair,
  target: RuntimeClientTarget,
  source: MentoredPairReconcileSource
): Promise<boolean> {
  const { worktreeId, runtimeEnvironmentId } = saved
  const prior = getMentoredPair(worktreeId)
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
  if (saved.status === 'released') {
    restoreAsReleased(saved, target, saved.releasedAt ?? null)
    return true
  }
  const options = { timeoutMs: 10_000 }
  const stillCurrent = async (): Promise<boolean> => {
    const currentRoute = resolveWorktreeOperationRoute(useAppStore.getState(), worktreeId)
    if (
      currentRoute?.executionHostId !== route.executionHostId ||
      currentRoute.runtimeEnvironmentId !== runtimeEnvironmentId
    ) {
      return false
    }
    if (source.kind === 'saved') {
      return readSavedMentoredPairs().some(
        (pair) => JSON.stringify(pair) === JSON.stringify(saved)
      )
    }
    // The runtime row is the source of truth: unchanged runId/status/updatedAt
    // means nothing released, re-enabled or purged the pair mid-read. A list
    // that cannot be verified aborts the reconcile rather than guessing.
    const fresh = await listRuntimeMentoredPairs(target, worktreeId)
    if (fresh.kind !== 'ok') {
      return false
    }
    const row = fresh.pairs.find((pair) => pair.worktreeId === worktreeId)
    return (
      row !== undefined &&
      row.runId === source.pair.runId &&
      row.status === source.pair.status &&
      row.updatedAt === source.pair.updatedAt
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
    // A launch, retry or workspace purge can land while the read is in flight.
    // Only a record that appeared mid-read or moved into a launch-owned state
    // aborts the reconcile: a pre-existing cached record (e.g. `released` while
    // the runtime row shows a re-enabled Run) must not mask the row's verdict.
    const cachedNow = getMentoredPair(worktreeId)
    if (
      cachedNow !== prior &&
      (prior === undefined ||
        cachedNow?.status === 'launching' ||
        cachedNow?.status === 'mentor-failed')
    ) {
      return true
    }
    if (!(await stillCurrent())) {
      if (source.kind === 'saved') {
        return !readSavedMentoredPairs().some((pair) => pair.worktreeId === worktreeId)
      }
      const fresh = await listRuntimeMentoredPairs(target, worktreeId)
      if (fresh.kind !== 'ok') {
        return false
      }
      return !fresh.pairs.some((pair) => pair.worktreeId === worktreeId)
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
      if (source.kind === 'runtime') {
        // The runtime row is authoritative: mark it released too so every
        // other client and auto-evolve's recycle see the same verdict. The
        // runId guard refuses the write if the pair was re-enabled mid-read.
        await patchRuntimeMentoredPair(target, worktreeId, saved.runId, {
          status: 'released',
          releasedAt,
          barDismissed: saved.barDismissed ?? false
        })
        updateSavedMentoredPair(worktreeId, {
          status: 'released',
          releasedAt,
          barDismissed: saved.barDismissed ?? false
        })
      } else {
        saveMentoredPair({
          ...saved,
          status: 'released',
          releasedAt,
          barDismissed: saved.barDismissed ?? false
        })
      }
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
