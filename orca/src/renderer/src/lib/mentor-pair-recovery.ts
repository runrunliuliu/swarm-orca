import { useAppStore } from '@/store'
import type { RuntimeClientTarget } from '@/runtime/runtime-rpc-client'
import { resolveWorktreeOperationRoute } from './worktree-operation-route'
import {
  getMentoredPair,
  getMentoredPairsSnapshot,
  removeMentoredPair
} from './mentor-pair-state'
import {
  forgetSavedMentoredPairs,
  listRuntimeMentoredPairs,
  readSavedMentoredPairs,
  savedToMentoredPairUpsert,
  upsertRuntimeMentoredPair,
  type RuntimeMentoredPair,
  type SavedMentoredPair
} from './mentor-pair-persistence'
import {
  reconcileMentoredPair,
  runtimeStamp,
  savedFromRuntime
} from './mentor-pair-reconcile'

// Authoritative reconciles only: the delivery gate and runtime-row sweeps.
// A saved-row fallback result is best-effort and must never satisfy the gate,
// so it dedups on savedInFlight instead (issue #599 pre-delivery review).
const inFlight = new Map<string, Promise<boolean>>()
const savedInFlight = new Map<string, Promise<boolean>>()
// Last reconciled runtime stamp per target+worktree: a sweep refreshes a cached
// record only when the row actually changed (release, re-enable, dismiss).
const reconciledStamps = new Map<string, string>()

function targetKey(target: RuntimeClientTarget): string {
  return target.kind === 'environment' ? `env:${target.environmentId}` : 'local'
}

function targetForEnvironmentId(environmentId: string | null): RuntimeClientTarget {
  return environmentId ? { kind: 'environment', environmentId } : { kind: 'local' }
}

/** Reconcile one runtime row; cached records refresh only when the row changed. */
async function reconcileRuntimeRow(
  pair: RuntimeMentoredPair,
  target: RuntimeClientTarget
): Promise<void> {
  const existing = getMentoredPair(pair.worktreeId)
  // A UI launch/retry in flight owns the record until it settles.
  if (existing && (existing.status === 'launching' || existing.status === 'mentor-failed')) {
    return
  }
  if (inFlight.has(pair.worktreeId) || savedInFlight.has(pair.worktreeId)) {
    return
  }
  const stamp = runtimeStamp(pair)
  if (existing && reconciledStamps.get(`${targetKey(target)}|${pair.worktreeId}`) === stamp) {
    return
  }
  const recovery = reconcileMentoredPair(savedFromRuntime(pair, target), target, {
    kind: 'runtime',
    pair
  }).finally(() => inFlight.delete(pair.worktreeId))
  inFlight.set(pair.worktreeId, recovery)
  if (await recovery) {
    reconciledStamps.set(`${targetKey(target)}|${pair.worktreeId}`, stamp)
  }
}

/** Legacy localStorage reconcile for hosts without the mentoredPair RPCs. */
async function reconcileSavedRow(
  saved: SavedMentoredPair,
  target: RuntimeClientTarget
): Promise<boolean> {
  if (getMentoredPair(saved.worktreeId)) {
    return true
  }
  // Non-authoritative: the delivery gate must run its own runtime probe
  // rather than adopt this saved-fallback result, so it dedups separately.
  if (inFlight.has(saved.worktreeId) || savedInFlight.has(saved.worktreeId)) {
    return true
  }
  const recovery = reconcileMentoredPair(saved, target, { kind: 'saved' }).finally(() =>
    savedInFlight.delete(saved.worktreeId)
  )
  savedInFlight.set(saved.worktreeId, recovery)
  return recovery
}

async function recoverSavedPairsForTarget(target: RuntimeClientTarget): Promise<void> {
  const environmentId = target.kind === 'environment' ? target.environmentId : null
  for (const saved of readSavedMentoredPairs()) {
    if (saved.runtimeEnvironmentId === environmentId) {
      await reconcileSavedRow(saved, target)
    }
  }
}

/** Sweep every runtime this client can reach; runtime rows are authoritative. */
export async function recoverMentoredPairs(): Promise<void> {
  const state = useAppStore.getState()
  const targets: RuntimeClientTarget[] = [
    { kind: 'local' },
    ...state.runtimeEnvironments.map((environment) => ({
      kind: 'environment' as const,
      environmentId: environment.id
    }))
  ]
  for (const target of targets) {
    const list = await listRuntimeMentoredPairs(target)
    if (list.kind === 'unsupported') {
      // Explicit old host: localStorage is the only pair store it can have.
      await recoverSavedPairsForTarget(target)
      continue
    }
    if (list.kind !== 'ok') {
      // Unavailable: an absent or unreadable row proves nothing — no
      // authoritative claims and no saved-fallback writes on unverifiable
      // state; cached records simply stay as they are.
      continue
    }
    const pairs = list.pairs
    const runtimeIds = new Set(pairs.map((pair) => pair.worktreeId))
    for (const pair of pairs) {
      await reconcileRuntimeRow(pair, target)
    }
    const environmentId = target.kind === 'environment' ? target.environmentId : null
    const savedPairs = readSavedMentoredPairs().filter(
      (saved) => saved.runtimeEnvironmentId === environmentId
    )
    // One-time backfill: localStorage rows the runtime does not know yet.
    // onlyIfAbsent keeps an existing runtime row authoritative, and every
    // row the runtime does know retires its legacy copy — otherwise a later
    // runtime delete would resurrect the pair from stale localStorage.
    for (const saved of savedPairs) {
      if (runtimeIds.has(saved.worktreeId)) {
        forgetSavedMentoredPairs([saved.worktreeId])
        continue
      }
      const migrated = await upsertRuntimeMentoredPair(
        target,
        savedToMentoredPairUpsert(saved),
        { onlyIfAbsent: true }
      )
      if (migrated) {
        forgetSavedMentoredPairs([saved.worktreeId])
        await reconcileRuntimeRow(migrated, target)
      } else {
        await reconcileSavedRow(saved, target)
      }
    }
    // The runtime answered authoritatively: a cached record it and localStorage
    // no longer know is an orphan (purged or fully migrated away), not a pair.
    // Its stamp goes too — a later row must reconcile against a clean cache.
    const knownIds = new Set([...runtimeIds, ...savedPairs.map((s) => s.worktreeId)])
    for (const record of getMentoredPairsSnapshot().pairs.values()) {
      if (
        record.runtimeTarget &&
        targetKey(record.runtimeTarget) === targetKey(target) &&
        record.status !== 'launching' &&
        record.status !== 'mentor-failed' &&
        !knownIds.has(record.worktreeId)
      ) {
        reconciledStamps.delete(`${targetKey(target)}|${record.worktreeId}`)
        removeMentoredPair(record.worktreeId)
      }
    }
  }
}

/** True once delivery can rely on the renderer's pair lookup for this workspace. */
export function recoverMentoredPair(worktreeId: string): Promise<boolean> {
  const cached = getMentoredPair(worktreeId)
  // Active and launch-owned records are already authoritative for the gate; a
  // `released` (or any terminal) record must re-probe the runtime row — another
  // client or auto-evolve may have re-enabled the pair under a new Run.
  if (cached && cached.status !== 'released' && cached.status !== 'degraded') {
    return Promise.resolve(true)
  }
  const pending = inFlight.get(worktreeId)
  if (pending) {
    return pending
  }
  const route = resolveWorktreeOperationRoute(useAppStore.getState(), worktreeId)
  const target = route ? targetForEnvironmentId(route.runtimeEnvironmentId) : null
  const recovery = (async (): Promise<boolean> => {
    if (!route) {
      // Ambiguous or missing owner: no runtime target can be proven, so
      // neither a runtime row nor a saved row can be verified for this
      // worktree — an unverifiable lookup must not pass the delivery gate.
      return false
    }
    if (target) {
      const list = await listRuntimeMentoredPairs(target, worktreeId)
      if (list.kind === 'ok') {
        const row = list.pairs.find((pair) => pair.worktreeId === worktreeId)
        if (row) {
          // The runtime row is authoritative; retire any legacy localStorage copy.
          forgetSavedMentoredPairs([worktreeId])
          return reconcileMentoredPair(savedFromRuntime(row, target), target, {
            kind: 'runtime',
            pair: row
          })
        }
        // The runtime is authoritative and has no row: backfill a stale
        // localStorage copy once, then reconcile whatever the runtime holds.
        const saved = readSavedMentoredPairs().find((pair) => pair.worktreeId === worktreeId)
        if (saved && saved.runtimeEnvironmentId === route?.runtimeEnvironmentId) {
          const migrated = await upsertRuntimeMentoredPair(
            target,
            savedToMentoredPairUpsert(saved),
            { onlyIfAbsent: true }
          )
          if (migrated) {
            forgetSavedMentoredPairs([worktreeId])
            return reconcileMentoredPair(savedFromRuntime(migrated, target), target, {
              kind: 'runtime',
              pair: migrated
            })
          }
          // A refused backfill still owes the saved row its reconcile; call
          // reconcileMentoredPair directly — this worktree's inFlight slot is
          // the recovery promise itself, so reconcileSavedRow would return it.
          if (getMentoredPair(worktreeId)) {
            return true
          }
          return reconcileMentoredPair(saved, target, { kind: 'saved' })
        }
        return true
      }
      if (list.kind === 'unavailable') {
        // Timeout, transport loss or a malformed answer: an absent row proves
        // nothing and a runtime-only active pair is invisible here. Delivery
        // must not proceed on an unverifiable lookup — it retries later.
        return false
      }
      // 'unsupported': an old host has no runtime rows at all; fall through
      // to the localStorage path, which is the only pair store it can have.
    }
    const saved = readSavedMentoredPairs().find((pair) => pair.worktreeId === worktreeId)
    if (!saved || getMentoredPair(worktreeId)) {
      return true
    }
    // Same in-flight self-reference as above: reconcile directly.
    return reconcileMentoredPair(
      saved,
      target ?? targetForEnvironmentId(saved.runtimeEnvironmentId),
      { kind: 'saved' }
    )
  })().finally(() => inFlight.delete(worktreeId))
  inFlight.set(worktreeId, recovery)
  return recovery
}
