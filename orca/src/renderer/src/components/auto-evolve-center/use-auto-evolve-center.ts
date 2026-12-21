import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot,
  AutoEvolveDecisionScope,
  AutoEvolveGoal,
  AutoEvolveTickLog
} from '../../../../shared/auto-evolve-center-types'
import { refreshAutoEvolveGoalsIndex } from './auto-evolve-goals-index'

/** What a `decide` submission came back with (#394). `reported` is false when
 *  the deployed backend predates the per-item receipt; callers then fall back
 *  to the refreshed snapshot instead of claiming per-item results. */
export type AutoEvolveDecisionOutcome = {
  outcomes: Record<string, string>
  applied: string[]
  reported: boolean
}

const POLL_INTERVAL_MS = 15_000
const CLOCK_TICK_MS = 5_000

export type AutoEvolveCenterStatus = 'loading' | 'ready' | 'unconfigured' | 'error'

export type AutoEvolveCenterModel = {
  available: boolean
  status: AutoEvolveCenterStatus
  snapshot: AutoEvolveCenterSnapshot | null
  error: string | null
  now: number
  pending: ReadonlySet<string>
  refresh: () => Promise<void>
  pause: () => Promise<boolean>
  decide: (
    ids: string[],
    choice: string,
    scope: AutoEvolveDecisionScope
  ) => Promise<AutoEvolveDecisionOutcome | null>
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

function centerApi(): NonNullable<Window['api']>['autoEvolveCenter'] | undefined {
  return window.api?.autoEvolveCenter
}

async function callCenter(
  request: AutoEvolveCenterRequest
): Promise<AutoEvolveCenterResult | null> {
  const api = centerApi()
  if (!api) {
    return null
  }
  return api.request(request)
}

function applyResult(
  result: AutoEvolveCenterResult | null,
  setStatus: (status: AutoEvolveCenterStatus) => void,
  setSnapshot: (snapshot: AutoEvolveCenterSnapshot | null) => void,
  setError: (error: string | null) => void
): boolean {
  if (result === null) {
    setStatus('unconfigured')
    setSnapshot(null)
    return false
  }
  if (result.status === 'unconfigured' || !('snapshot' in result)) {
    setStatus('unconfigured')
    setSnapshot(null)
    return false
  }
  setStatus('ready')
  setSnapshot(result.snapshot)
  setError(null)
  return true
}

/**
 * Loads and mutates the Auto Evolve decision center through the local preload
 * bridge. Every mutation returns a fresh snapshot; a failed or stale request
 * still triggers a refresh so the UI never acts on data the backend rejected.
 */
export function useAutoEvolveCenter(): AutoEvolveCenterModel {
  const [status, setStatus] = useState<AutoEvolveCenterStatus>('loading')
  const [snapshot, setSnapshot] = useState<AutoEvolveCenterSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const pendingRef = useRef<Set<string>>(new Set())

  const refresh = useCallback(async () => {
    try {
      const result = await callCenter({ action: 'snapshot' })
      applyResult(result, setStatus, setSnapshot, setError)
    } catch (cause) {
      setStatus('error')
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  const configured = status !== 'unconfigured'
  useEffect(() => {
    if (!configured) {
      return
    }
    void refresh()
    const poll = window.setInterval(() => void refresh(), POLL_INTERVAL_MS)
    const tick = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void refresh()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(poll)
      window.clearInterval(tick)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [configured, refresh])

  const runAction = useCallback(
    async (
      key: string,
      request: AutoEvolveCenterRequest
    ): Promise<AutoEvolveCenterResult | null> => {
      // Duplicate clicks and overlapping actions on the same target are dropped
      // here; the backend additionally re-verifies every item before mutating.
      if (pendingRef.current.has(key) || centerApi() === undefined) {
        return null
      }
      // Update the ref synchronously: two clicks inside one frame must not both
      // pass the check before React flushes the state update.
      pendingRef.current.add(key)
      setPending(new Set(pendingRef.current))
      try {
        const result = await callCenter(request)
        const ok = applyResult(result, setStatus, setSnapshot, setError)
        if (!ok) {
          toast.error(
            translate(
              'auto.components.auto-evolve-center.centerUnavailable',
              'Auto Evolve center is not configured on this host.'
            )
          )
          return null
        }
        return result
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        setError(message)
        toast.error(message)
        // The request may have partially applied; re-read before offering retry.
        await refresh()
        return null
      } finally {
        pendingRef.current.delete(key)
        setPending(new Set(pendingRef.current))
      }
    },
    [refresh]
  )

  const pause = useCallback(
    async () => (await runAction('pause', { action: 'pause' })) !== null,
    [runAction]
  )
  const decide = useCallback(
    async (
      ids: string[],
      choice: string,
      scope: AutoEvolveDecisionScope
    ): Promise<AutoEvolveDecisionOutcome | null> => {
      // Keyed by the affected set only: a second choice/scope on the same group
      // while one is in flight is a duplicate submission, not a new action.
      const result = await runAction(`decide:${[...ids].sort().join(',')}`, {
        action: 'decide',
        ids,
        choice,
        scope,
        confirmed: true
      })
      if (!result || result.status !== 'ok' || !('snapshot' in result)) {
        return null
      }
      const receipt = result.snapshot.decisionResult
      return receipt
        ? { outcomes: receipt.outcomes, applied: receipt.applied, reported: true }
        : { outcomes: {}, applied: [], reported: false }
    },
    [runAction]
  )
  const review = useCallback(
    // Accept and reject share one pending key: a verdict flip mid-flight is a
    // duplicate submission, not a second review.
    async (id: string, verdict: 'accepted' | 'rejected') => {
      const ok = (await runAction(`review:${id}`, { action: 'review', id, verdict })) !== null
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
    async (id: string) => (await runAction(`revoke:${id}`, { action: 'revoke', id })) !== null,
    [runAction]
  )
  const saveGoals = useCallback(
    async (repo: string, goals: AutoEvolveGoal[]) => {
      const ok =
        (await runAction(`goals-save:${repo}`, {
          action: 'goals-save',
          repo,
          goals
        })) !== null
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
      const ok =
        (await runAction(`resume-pool:${repo}:${poolId}`, {
          action: 'resume-pool',
          repo,
          poolId,
          reason,
          confirmed: true
        })) !== null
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
      const ok =
        (await runAction(`rebind-runtime:${repo}`, {
          action: 'rebind-runtime',
          repo,
          reason,
          confirmed: true
        })) !== null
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
    const result = await callCenter(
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
