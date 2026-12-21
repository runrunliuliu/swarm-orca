import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot,
  AutoEvolveDecisionScope,
  AutoEvolveGoal,
  AutoEvolveTickLog
} from '../../../../shared/auto-evolve-center-types'
import { refreshAutoEvolveGoalsIndex } from './auto-evolve-goals-index'
import {
  centerAttention,
  type CenterAttention
} from './auto-evolve-attention-model'

const CLOCK_TICK_MS = 5_000

export type AutoEvolveCenterStatus = 'loading' | 'ready' | 'unconfigured' | 'error'

export type AutoEvolveCenterModel = {
  available: boolean
  status: AutoEvolveCenterStatus
  snapshot: AutoEvolveCenterSnapshot | null
  error: string | null
  /** True when a snapshot exists but the latest refresh failed: it is kept
   *  for display with its last success time and must never back a confirm. */
  stale: boolean
  /** Epoch ms of the last successful snapshot; null before the first. */
  fetchedAt: number | null
  /** Shared attention summary (#392) — the same result every entry reads. */
  attention: CenterAttention | null
  now: number
  pending: ReadonlySet<string>
  refresh: () => Promise<void>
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

function feedStatus(status: AutoEvolveCenterFeedMessage['status']): AutoEvolveCenterStatus {
  return status === 'ok' ? 'ready' : status
}

/**
 * Consumer of the app-resident snapshot feed (#392): the main process owns
 * the polling loop and shares one in-flight read across every window, so
 * this hook only subscribes, re-reads on visibility return, and folds
 * operation results through the same channel. Late or foreign-config
 * pushes are dropped by version; a runtime switch clears the old data.
 */
export function useAutoEvolveCenter(): AutoEvolveCenterModel {
  const [status, setStatus] = useState<AutoEvolveCenterStatus>('loading')
  const [snapshot, setSnapshot] = useState<AutoEvolveCenterSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const [fetchedAt, setFetchedAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const pendingRef = useRef<Set<string>>(new Set())
  const lastVersionRef = useRef(0)
  const staleRef = useRef(false)

  useEffect(() => {
    const api = centerApi()
    if (!api?.subscribeFeed) {
      setStatus('unconfigured')
      return
    }
    const unsubscribe = api.subscribeFeed((message) => {
      // Monotonic version + config fingerprint: anything not newer than the
      // last applied push — including a read that outlived its config — is
      // dropped here as a second line of defence behind the feed's own.
      if (message.version <= lastVersionRef.current) {
        return
      }
      lastVersionRef.current = message.version
      setStatus(feedStatus(message.status))
      setSnapshot(message.snapshot)
      setError(message.error)
      setStale(message.stale)
      setFetchedAt(message.fetchedAt)
      staleRef.current = message.stale
    })
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void api.refreshFeed()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  const configured = status !== 'unconfigured'
  useEffect(() => {
    if (!configured) {
      return
    }
    const tick = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => window.clearInterval(tick)
  }, [configured])

  const refresh = useCallback(async () => {
    const api = centerApi()
    if (api?.refreshFeed) {
      await api.refreshFeed()
    }
  }, [])

  const runAction = useCallback(
    async (key: string, request: AutoEvolveCenterRequest): Promise<boolean> => {
      // Duplicate clicks and overlapping actions on the same target are dropped
      // here; the backend additionally re-verifies every item before mutating.
      if (pendingRef.current.has(key) || centerApi() === undefined) {
        return false
      }
      // A stale snapshot is display-only: confirming against data whose last
      // refresh failed is refused until a good read lands.
      if (staleRef.current) {
        toast.error(
          translate(
            'auto.components.auto-evolve-center.staleData',
            'Center data is stale — wait for a successful refresh before confirming.'
          )
        )
        return false
      }
      // Update the ref synchronously: two clicks inside one frame must not both
      // pass the check before React flushes the state update.
      pendingRef.current.add(key)
      setPending(new Set(pendingRef.current))
      try {
        const result = await callCenter(request)
        const ok = result !== null && result.status === 'ok' && 'snapshot' in result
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
    const result = await callCenter(
      lines === undefined ? { action: 'tick-log' } : { action: 'tick-log', lines }
    )
    if (result && result.status === 'ok' && 'tickLog' in result) {
      return result.tickLog
    }
    return null
  }, [])

  const attention = useMemo(
    () => (snapshot ? centerAttention(snapshot, now) : null),
    [snapshot, now]
  )

  return useMemo(
    () => ({
      available: configured,
      status,
      snapshot,
      error,
      stale,
      fetchedAt,
      attention,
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
      stale,
      fetchedAt,
      attention,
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
