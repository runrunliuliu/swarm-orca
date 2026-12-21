import { useCallback, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterSnapshot,
  AutoEvolveDecisionScope,
  AutoEvolveGoal,
  AutoEvolveTickLog
} from '../../../../shared/auto-evolve-center-types'
import { refreshAutoEvolveGoalsIndex } from './auto-evolve-goals-index'
import {
  applyAutoEvolveCenterError,
  applyAutoEvolveCenterResult,
  callAutoEvolveCenter,
  getAutoEvolveCenterApi,
  refreshAutoEvolveCenterSnapshot,
  useAutoEvolveCenterSnapshot,
  type AutoEvolveCenterStatus
} from './auto-evolve-center-store'

export type { AutoEvolveCenterStatus }

export type AutoEvolveCenterModel = {
  available: boolean
  status: AutoEvolveCenterStatus
  snapshot: AutoEvolveCenterSnapshot | null
  error: string | null
  now: number
  pending: ReadonlySet<string>
  refresh: (options?: { force?: boolean }) => Promise<boolean>
  pause: () => Promise<boolean>
  decide: (ids: string[], choice: string, scope: AutoEvolveDecisionScope) => Promise<boolean>
  review: (id: string, verdict: 'accepted' | 'rejected') => Promise<boolean>
  revoke: (id: string) => Promise<boolean>
  /** AE-14: append a new goals version; goals never widen admission. */
  saveGoals: (repo: string, goals: AutoEvolveGoal[]) => Promise<boolean>
  /** Controlled pool-level resume (#365); backend still enforces collect_facts + ops.resume. */
  resumePool: (repo: string, poolId: string, reason: string) => Promise<boolean>
  /** Controlled runtime rebind (#373); main process supplies trusted runtimeId + providerIdentity. */
  rebindRuntime: (repo: string, reason: string) => Promise<boolean>
  /** Read-only tail of host-configured tick log (#365); never accepts a path from UI. */
  loadTickLog: (lines?: number) => Promise<AutoEvolveTickLog | null>
}

/**
 * Loads and mutates the Auto Evolve decision center through the local preload
 * bridge, backed by the shared snapshot store so sidebar signals and the center
 * stay in sync without duplicating polls. Every mutation returns a fresh
 * snapshot; a failed or stale request still triggers a refresh so the UI never
 * acts on data the backend rejected.
 */
export function useAutoEvolveCenter(): AutoEvolveCenterModel {
  const { status, snapshot, error, now } = useAutoEvolveCenterSnapshot()
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const pendingRef = useRef<Set<string>>(new Set())

  const refresh = useCallback(async (options?: { force?: boolean }) => {
    return (await refreshAutoEvolveCenterSnapshot(options)) !== null
  }, [])

  const configured = status !== 'unconfigured'

  const runAction = useCallback(
    async (key: string, request: AutoEvolveCenterRequest): Promise<boolean> => {
      // Duplicate clicks and overlapping actions on the same target are dropped
      // here; the backend additionally re-verifies every item before mutating.
      if (pendingRef.current.has(key) || getAutoEvolveCenterApi() === undefined) {
        return false
      }
      // Update the ref synchronously: two clicks inside one frame must not both
      // pass the check before React flushes the state update.
      pendingRef.current.add(key)
      setPending(new Set(pendingRef.current))
      try {
        const result = await callAutoEvolveCenter(request)
        const ok = applyAutoEvolveCenterResult(result)
        if (!ok) {
          toast.error(
            translate(
              'auto.components.auto-evolve-center.centerUnavailable',
              'Auto Evolve center is not configured on this host.'
            )
          )
        }
        return ok
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        applyAutoEvolveCenterError(message)
        toast.error(message)
        // The request may have partially applied; re-read before offering retry.
        await refresh()
        return false
      } finally {
        pendingRef.current.delete(key)
        setPending(new Set(pendingRef.current))
      }
    },
    [refresh]
  )

  const pause = useCallback(() => runAction('pause', { action: 'pause' }), [runAction])
  const decide = useCallback(
    (ids: string[], choice: string, scope: AutoEvolveDecisionScope) =>
      // Keyed by the affected set only: a second choice/scope on the same group
      // while one is in flight is a duplicate submission, not a new action.
      runAction(`decide:${[...ids].sort().join(',')}`, {
        action: 'decide',
        ids,
        choice,
        scope,
        confirmed: true
      }),
    [runAction]
  )
  const review = useCallback(
    // Accept and reject share one pending key: a verdict flip mid-flight is a
    // duplicate submission, not a second review.
    async (id: string, verdict: 'accepted' | 'rejected') => {
      const ok = await runAction(`review:${id}`, { action: 'review', id, verdict })
      if (ok && verdict === 'accepted') {
        // Acceptance is not delivery: the item moves to the accepted-pending-
        // delivery column and waits for the operator's Deliver entry.
        toast.success(
          translate(
            'auto.components.auto-evolve-center.review.accepted',
            'Review accepted — the change is queued for delivery, not merged.'
          )
        )
      }
      return ok
    },
    [runAction]
  )
  const revoke = useCallback(
    (id: string) => runAction(`revoke:${id}`, { action: 'revoke', id }),
    [runAction]
  )
  const saveGoals = useCallback(
    async (repo: string, goals: AutoEvolveGoal[]) => {
      const ok = await runAction(`goals-save:${repo}`, {
        action: 'goals-save',
        repo,
        goals
      })
      if (ok) {
        refreshAutoEvolveGoalsIndex()
        toast.success(
          translate(
            'auto.components.auto-evolve-center.goals.saved',
            'Goals saved as a new version.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const resumePool = useCallback(
    async (repo: string, poolId: string, reason: string) => {
      const ok = await runAction(`resume-pool:${repo}:${poolId}`, {
        action: 'resume-pool',
        repo,
        poolId,
        reason,
        confirmed: true
      })
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.activity.poolResumed',
            'Pool {{poolId}} resumed after recheck.',
            { poolId }
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const rebindRuntime = useCallback(
    async (repo: string, reason: string) => {
      const ok = await runAction(`rebind-runtime:${repo}`, {
        action: 'rebind-runtime',
        repo,
        reason,
        confirmed: true
      })
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.activity.runtimeRebound',
            'Rebound active authorization to the current runtime.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const loadTickLog = useCallback(async (lines?: number): Promise<AutoEvolveTickLog | null> => {
    const result = await callAutoEvolveCenter(
      lines === undefined ? { action: 'tick-log' } : { action: 'tick-log', lines }
    )
    if (result && result.status === 'ok' && 'tickLog' in result) {
      return result.tickLog
    }
    return null
  }, [])

  return useMemo(
    () => ({
      available: configured,
      status,
      snapshot,
      error,
      now,
      pending,
      refresh,
      pause,
      decide,
      review,
      revoke,
      saveGoals,
      resumePool,
      rebindRuntime,
      loadTickLog
    }),
    [
      configured,
      status,
      snapshot,
      error,
      now,
      pending,
      refresh,
      pause,
      decide,
      review,
      revoke,
      saveGoals,
      resumePool,
      rebindRuntime,
      loadTickLog
    ]
  )
}
