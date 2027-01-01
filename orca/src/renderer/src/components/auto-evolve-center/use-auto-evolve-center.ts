import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot,
  AutoEvolveDecisionScope,
  AutoEvolveDeliveryPolicyInput,
  AutoEvolveGoal,
  AutoEvolveMergeTrainOp,
  AutoEvolveTickLog
} from '../../../../shared/auto-evolve-center-types'
import { refreshAutoEvolveGoalsIndex } from './auto-evolve-goals-index'
import {
  refreshAutoEvolveCenterFeed,
  useAutoEvolveCenterFeedMessage
} from './auto-evolve-center-feed'
import { requestAutoEvolveCenterWithDiagnostics } from './auto-evolve-center-diagnostics'
import { centerAttention, type CenterAttention } from './auto-evolve-attention-model'

/** What a `decide` submission came back with (#394). `reported` is false when
 *  the deployed backend predates the per-item receipt; callers then fall back
 *  to the refreshed snapshot instead of claiming per-item results. */
export type AutoEvolveDecisionOutcome = {
  outcomes: Record<string, string>
  applied: string[]
  reported: boolean
}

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
  refresh: () => Promise<boolean>
  pause: () => Promise<boolean>
  decide: (
    ids: string[],
    choice: string,
    scope: AutoEvolveDecisionScope
  ) => Promise<AutoEvolveDecisionOutcome | null>
  review: (id: string, verdict: 'accepted' | 'rejected') => Promise<boolean>
  revoke: (id: string) => Promise<boolean>
  /** AE-14: append a new goals version; goals never widen admission. */
  saveGoals: (repo: string, goals: AutoEvolveGoal[], authoritative?: boolean) => Promise<boolean>
  /** Issue #770: decide one pending Goals proposal (`authoritative` applies
   *  draftGoals as a new version, `observe` applies in observe mode,
   *  `dismiss` archives it). `baseVersion` is the optimistic lock; the
   *  backend re-verifies it and reports `goals_version_conflict` on drift.
   *  Allowed while the project is paused or authorization expired.
   *  Optional so existing model fixtures stay valid; the hook always provides it. */
  decideGoalProposal?: (
    repo: string,
    proposalId: string,
    baseVersion: number,
    mode: 'authoritative' | 'observe' | 'dismiss',
    editedGoals?: AutoEvolveGoal[]
  ) => Promise<boolean>
  /** Issue #770: persist the direction anchor. Never bumps goals.version and
   *  never clears judgement caches. */
  saveGoalDirection?: (repo: string, docPaths: string[], summary: string) => Promise<boolean>
  /** Issue #784: non-blocking manual Goals re-evaluation (`--manual --live`).
   *  Returns true when the backend accepted the spawn; progress and the last
   *  result surface through `goalProposals[].evaluate` on the next snapshot. */
  evaluateGoals?: (repo: string) => Promise<boolean>
  /** AD2 (#697): persist one project's delivery policy; `enabled` never
   *  implies any allow flag — the backend normalizes and bumps revision. */
  saveDelivery: (repo: string, policy: AutoEvolveDeliveryPolicyInput) => Promise<boolean>
  /** Controlled pool-level resume (#365); backend still enforces collect_facts + ops.resume. */
  resumePool: (repo: string, poolId: string, reason: string) => Promise<boolean>
  /** Controlled global-stop resume (#499); backend still enforces collect_facts + ops.resume. */
  resumeGlobal: (repo: string, target: string, reason: string) => Promise<boolean>
  /** Controlled runtime rebind (#373); main process supplies trusted runtimeId + providerIdentity. */
  rebindRuntime: (repo: string, reason: string) => Promise<boolean>
  /** Controlled authorization renewal (#402); main process supplies trusted runtimeId. */
  renewAuthorization: (
    repo: string,
    options?: { maxStarts?: number; durationHours?: number }
  ) => Promise<boolean>
  /** Manual takeover of a slot-holding attempt (#414); backend re-verifies
   *  lifecycle edges and releases the slot without re-dispatching. */
  takeover: (
    repo: string,
    attemptId: string,
    options: { taskKey?: string; process: 'running' | 'exited' | 'unknown'; reason: string }
  ) => Promise<boolean>
  /** Operator-approved single retry for a terminal Failed/Cancelled attempt
   *  (#592); bound to the exact displayed attemptId and re-verified by the
   *  scheduler's retry gate — it never bypasses isolation proofs. */
  authorizeRetry: (
    repo: string,
    taskKey: string,
    attemptId: string,
    reason: string
  ) => Promise<boolean>
  /** Task-level recovery (#623/#629): re-assess a Failed task's bound worktree.
   *  The backend re-derives eligibility from its flow before anything runs. */
  taskReverify: (id: string) => Promise<boolean>
  /** Task-level review bound to the flow's ready head; the backend re-checks
   *  that the item is `pending_review` and reads the head from its own flow. */
  taskReview: (
    id: string,
    verdict: 'accepted' | 'rejected',
    targetBranch?: string
  ) => Promise<boolean>
  /** Confirm (or refuse) the task's delivery fact from verified evidence. */
  taskSyncDelivery: (id: string, targetBranch?: string) => Promise<boolean>
  /** Issue #830: 「让 Mentor 继续修复」— open a bounded fix campaign on a
   *  Failed task's worktree; the backend re-derives eligibility from its
   *  flow and the confirmation is the repair authorization. Optional so
   *  existing model fixtures stay valid; the hook always provides it. */
  taskMentorFix?: (id: string) => Promise<boolean>
  /** AD6 (issue #701): explicit per-item resend `backlog` -> `pending`,
   *  fenced to the requestKey the snapshot displayed. */
  deliveryPromote: (id: string, requestKey: string) => Promise<boolean>
  /** AD6 (issue #701): operator retry requeues the SAME blocked request;
   *  the claims budget is unchanged. */
  deliveryRetry: (id: string, requestKey: string) => Promise<boolean>
  /** AD9 (issue #717): server-validated Merge Train control. Optional so
   *  existing model fixtures stay valid; the hook always provides it. */
  mergeTrain?: (
    op: AutoEvolveMergeTrainOp,
    payload: {
      repo: string
      targetBranch: string
      generation?: number
      policyRevision?: number
      taskKey?: string
      requestKey?: string
    }
  ) => Promise<boolean>
  /** Read-only tail of host-configured tick log (#365); never accepts a path from UI. */
  loadTickLog: (lines?: number) => Promise<AutoEvolveTickLog | null>
}

function centerApi(): NonNullable<Window['api']>['autoEvolveCenter'] | undefined {
  return window.api?.autoEvolveCenter
}

async function callCenter(
  request: AutoEvolveCenterRequest,
  trigger: 'page-action' | 'tick-log' = 'page-action'
): Promise<AutoEvolveCenterResult | null> {
  if (centerApi() === undefined) {
    return null
  }
  return requestAutoEvolveCenterWithDiagnostics(request, trigger)
}

function feedStatus(status: 'loading' | 'ok' | 'unconfigured' | 'error'): AutoEvolveCenterStatus {
  return status === 'ok' ? 'ready' : status
}

/**
 * Consumer of the app-resident snapshot feed (#392): the subscription lives
 * in `auto-evolve-center-feed` at the shell level, so this hook only reads
 * the shared latest message and owns the action surface. Late or
 * foreign-config pushes are already dropped by the store; a runtime switch
 * arrives as a configVersion change with cleared data.
 */
export function useAutoEvolveCenter(): AutoEvolveCenterModel {
  const feed = useAutoEvolveCenterFeedMessage()
  const [now, setNow] = useState(() => Date.now())
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const pendingRef = useRef<Set<string>>(new Set())

  const bridgeReady = centerApi()?.subscribeFeed !== undefined
  const status: AutoEvolveCenterStatus = !bridgeReady
    ? 'unconfigured'
    : feed === null
      ? 'loading'
      : feedStatus(feed.status)
  const snapshot = feed?.snapshot ?? null
  const error = feed?.error ?? null
  const stale = feed?.stale ?? false
  const fetchedAt = feed?.fetchedAt ?? null
  const configured = status !== 'unconfigured'

  useEffect(() => {
    if (!configured) {
      return
    }
    const tick = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => window.clearInterval(tick)
  }, [configured])

  const refresh = refreshAutoEvolveCenterFeed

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
      // A stale snapshot is display-only: confirming against data whose last
      // refresh failed is refused until a good read lands.
      if (stale) {
        toast.error(
          translate(
            'auto.components.auto-evolve-center.staleData',
            'Center data is stale — wait for a successful refresh before confirming.'
          )
        )
        return null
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
          return null
        }
        return result
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        toast.error(message)
        // The request may have partially applied; re-read before offering retry.
        await refresh()
        return null
      } finally {
        pendingRef.current.delete(key)
        setPending(new Set(pendingRef.current))
      }
    },
    [refresh, stale]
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
    async (repo: string, goals: AutoEvolveGoal[], authoritative?: boolean) => {
      const ok =
        (await runAction(`goals-save:${repo}`, {
          action: 'goals-save',
          repo,
          goals,
          ...(authoritative === undefined ? {} : { authoritative })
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

  const decideGoalProposal = useCallback(
    async (
      repo: string,
      proposalId: string,
      baseVersion: number,
      mode: 'authoritative' | 'observe' | 'dismiss',
      editedGoals?: AutoEvolveGoal[]
    ) => {
      const ok =
        (await runAction(`goals-proposal-decide:${repo}:${proposalId}`, {
          action: 'goals-proposal-decide',
          repo,
          proposalId,
          baseVersion,
          mode,
          ...(editedGoals === undefined ? {} : { editedGoals })
        })) !== null
      if (ok) {
        refreshAutoEvolveGoalsIndex()
        toast.success(
          mode === 'dismiss'
            ? translate(
                'auto.components.auto-evolve-center.goals.proposalDismissed',
                'Goals proposal dismissed.'
              )
            : translate(
                'auto.components.auto-evolve-center.goals.proposalDecided',
                'Goals proposal decided; the next collect judge re-checks impact.'
              )
        )
      }
      return ok
    },
    [runAction]
  )

  const evaluateGoals = useCallback(
    async (repo: string) => {
      const ok =
        (await runAction(`goals-proposal-evaluate:${repo}`, {
          action: 'goals-proposal-evaluate',
          repo
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.goals.evaluateStarted',
            'Goals re-evaluation started.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const saveGoalDirection = useCallback(
    async (repo: string, docPaths: string[], summary: string) => {
      const ok =
        (await runAction(`goals-direction-save:${repo}`, {
          action: 'goals-direction-save',
          repo,
          docPaths,
          summary
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.goals.directionSaved',
            'Project direction saved; goals version unchanged.'
          )
        )
        // Issue #784: a direction update permits an immediate re-evaluation;
        // the spawn is non-blocking and deduped by the backend run-state.
        void evaluateGoals(repo)
      }
      return ok
    },
    [runAction, evaluateGoals]
  )

  const saveDelivery = useCallback(
    async (repo: string, policy: AutoEvolveDeliveryPolicyInput) => {
      const ok =
        (await runAction(`delivery-save:${repo}`, {
          action: 'delivery-save',
          repo,
          policy
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.delivery.saved',
            'Delivery policy saved.'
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

  const resumeGlobal = useCallback(
    async (repo: string, target: string, reason: string) => {
      const ok =
        (await runAction(`resume-global:${repo}:${target}`, {
          action: 'resume-global',
          repo,
          target,
          reason,
          confirmed: true
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.activity.globalResumed',
            'Global stop resumed after recheck.'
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

  const renewAuthorization = useCallback(
    async (repo: string, options?: { maxStarts?: number; durationHours?: number }) => {
      const ok =
        (await runAction(`renew-authorization:${repo}`, {
          action: 'renew-authorization',
          repo,
          ...(options?.maxStarts === undefined ? {} : { maxStarts: options.maxStarts }),
          ...(options?.durationHours === undefined ? {} : { durationHours: options.durationHours }),
          confirmed: true
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.authorizationRenew.renewed',
            'Authorization renewed.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const takeover = useCallback(
    async (
      repo: string,
      attemptId: string,
      options: { taskKey?: string; process: 'running' | 'exited' | 'unknown'; reason: string }
    ) => {
      const result = await runAction(`takeover:${repo}:${attemptId}`, {
        action: 'takeover',
        repo,
        attemptId,
        ...(options.taskKey ? { taskKey: options.taskKey } : {}),
        process: options.process,
        reason: options.reason,
        confirmed: true
      })
      const ok = result !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.activity.takenOver',
            'Attempt handed to manual takeover; the slot is released.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const authorizeRetry = useCallback(
    async (repo: string, taskKey: string, attemptId: string, reason: string) => {
      const ok =
        (await runAction(`authorize-retry:${repo}:${attemptId}`, {
          action: 'authorize-retry',
          repo,
          taskKey,
          attemptId,
          reason,
          confirmed: true
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.activity.retryAuthorized',
            'Retry authorized for the next generation only.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const taskReverify = useCallback(
    async (id: string) => {
      const ok = (await runAction(`task-reverify:${id}`, { action: 'task-reverify', id })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.taskFlow.reverified',
            'Re-verification recorded; the refreshed task flow shows the new state.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const taskReview = useCallback(
    async (id: string, verdict: 'accepted' | 'rejected', targetBranch?: string) => {
      const ok =
        (await runAction(`task-review:${id}`, {
          action: 'task-review',
          id,
          verdict,
          ...(targetBranch ? { targetBranch } : {})
        })) !== null
      if (ok) {
        toast.success(
          verdict === 'accepted'
            ? translate(
                'auto.components.auto-evolve-center.taskFlow.reviewAccepted',
                'Task review accepted — delivery still requires a proven merge.'
              )
            : translate(
                'auto.components.auto-evolve-center.taskFlow.reviewRejected',
                'Task review rejected; the task stays visible for recovery.'
              )
        )
      }
      return ok
    },
    [runAction]
  )

  const taskSyncDelivery = useCallback(
    async (id: string, targetBranch?: string) => {
      const ok =
        (await runAction(`task-sync-delivery:${id}`, {
          action: 'task-sync-delivery',
          id,
          ...(targetBranch ? { targetBranch } : {})
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.taskFlow.deliverySynced',
            'Delivery state synced from verified evidence.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const taskMentorFix = useCallback(
    async (id: string) => {
      const ok =
        (await runAction(`task-mentor-fix:${id}`, {
          action: 'task-mentor-fix',
          id,
          confirmed: true
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.taskFlow.mentorFixRequested',
            'Mentor fix campaign opened; the sweep dispatches and re-verifies it.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const deliveryPromote = useCallback(
    async (id: string, requestKey: string) => {
      const ok =
        (await runAction(`delivery-promote:${id}:${requestKey}`, {
          action: 'delivery-promote',
          id,
          requestKey
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.deliveryQueue.promoted',
            'Delivery request promoted to pending.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const deliveryRetry = useCallback(
    async (id: string, requestKey: string) => {
      const ok =
        (await runAction(`delivery-retry:${id}:${requestKey}`, {
          action: 'delivery-retry',
          id,
          requestKey
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.deliveryQueue.retried',
            'Delivery request requeued for retry.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const mergeTrain = useCallback(
    async (
      op: AutoEvolveMergeTrainOp,
      payload: {
        repo: string
        targetBranch: string
        generation?: number
        policyRevision?: number
        taskKey?: string
        requestKey?: string
      }
    ) => {
      const key = `merge-train:${op}:${payload.taskKey ?? payload.repo}:${payload.targetBranch}`
      const ok =
        (await runAction(key, {
          action: 'merge-train',
          op,
          repo: payload.repo,
          targetBranch: payload.targetBranch,
          confirmed: true,
          ...(payload.generation != null ? { generation: payload.generation } : {}),
          ...(payload.policyRevision != null
            ? { policyRevision: payload.policyRevision }
            : {}),
          ...(payload.taskKey ? { taskKey: payload.taskKey } : {}),
          ...(payload.requestKey ? { requestKey: payload.requestKey } : {})
        })) !== null
      if (ok) {
        toast.success(
          translate(
            'auto.components.auto-evolve-center.train.opDone',
            'Merge Train updated.'
          )
        )
      }
      return ok
    },
    [runAction]
  )

  const loadTickLog = useCallback(async (lines?: number): Promise<AutoEvolveTickLog | null> => {
    const result = await callCenter(
      lines === undefined ? { action: 'tick-log' } : { action: 'tick-log', lines },
      'tick-log'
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
      available: status !== 'unconfigured',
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
      decideGoalProposal,
      saveGoalDirection,
      evaluateGoals,
      saveDelivery,
      resumePool,
      resumeGlobal,
      rebindRuntime,
      renewAuthorization,
      takeover,
      authorizeRetry,
      taskReverify,
      taskReview,
      taskSyncDelivery,
      taskMentorFix,
      deliveryPromote,
      deliveryRetry,
      mergeTrain,
      loadTickLog
    }),
    [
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
      decideGoalProposal,
      saveGoalDirection,
      evaluateGoals,
      saveDelivery,
      resumePool,
      resumeGlobal,
      rebindRuntime,
      renewAuthorization,
      takeover,
      authorizeRetry,
      taskReverify,
      taskReview,
      taskSyncDelivery,
      taskMentorFix,
      deliveryPromote,
      deliveryRetry,
      mergeTrain,
      loadTickLog
    ]
  )
}
