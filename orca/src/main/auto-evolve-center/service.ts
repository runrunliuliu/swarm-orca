import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import { getGiteaRepoRef } from '../gitea/repository-ref'
import { runProcess } from '../../shared/child-process/run-process'
import { startSpan } from '../observability/tracer'
import {
  appendAutoEvolveCenterDiagnostic,
  autoEvolveCenterSidecarPath,
  ingestAutoEvolveCenterSidecar,
  parseAutoEvolveCenterDiagnosticsContext,
  removeAutoEvolveCenterSidecar
} from './diagnostics'
import {
  AutoEvolveCenterPythonWorker,
  autoEvolveCenterWorkerEnvKey,
  isAutoEvolveCenterWorkerUnsupported
} from './python-worker'
import {
  AutoEvolveGoalSchema,
  AutoEvolveGoalsDirectionSchema,
  AutoEvolveGoalsIndexEntrySchema,
  AutoEvolveGoalsProjectSchema,
  AutoEvolveGoalsProposalEntrySchema
} from './goals-schemas'
import {
  AUTO_EVOLVE_CENTER_CONFIG_FILENAME,
  AUTO_EVOLVE_HOST_CONFIG_FILENAME,
  resolveAutoEvolveCenterConfig,
  type AutoEvolveCenterConfig
} from './config'
import {
  AUTO_EVOLVE_AUTHORIZATION_MAX_STARTS,
  type AutoEvolveCenterDiagnosticsContext,
  type AutoEvolveCenterRequest,
  type AutoEvolveCenterResult,
  type AutoEvolveCenterSnapshot,
  type AutoEvolveDeliveryClaimResult
} from '../../shared/auto-evolve-center-types'

export { AUTO_EVOLVE_CENTER_CONFIG_FILENAME, resolveAutoEvolveCenterConfig }
export type { AutoEvolveCenterConfig }

/**
 * Trusted main-process runtime identity & repository resolver (#373).
 * Only the desktop main process supplies runtimeId and expectedProviderIdentity
 * when rebinding an authorization; the renderer can never forge them.
 */
export type AutoEvolveCenterRuntimeContext = {
  getRuntimeId: () => string
  showRepo: (
    repoSelector: string
  ) => Promise<{ id: string; path?: string; connectionId?: string | null }>
  getRepoSlug: (
    repoSelector: string
  ) => Promise<{ owner: string; repo: string; host?: string } | null>
}

const CENTER_TIMEOUT_MS = 60_000
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_STDERR_CHARS = 500
const MAX_IDS = 500
const MAX_TEXT_CHARS = 500
const AUTO_EVOLVE_CENTER_SLOW_MS = 500
const ROUTINE_POLL_SAMPLE_MODULUS = 10

type CenterDiagnostics = {
  context: AutoEvolveCenterDiagnosticsContext
  sampled: boolean
  userDataDir?: string
  sidecarPath?: string
}

type CenterMetrics = {
  queueDepth?: number
  precedingAction?: string | null
  queueWaitMs?: number
  dispatchMs?: number
  configResolveMs?: number
  trustedResolveMs?: number
  subprocessMs?: number
  parseMs?: number
  sidecarIngestMs?: number
  pythonRecords?: number
  responseBytes?: number
  transport?: 'worker' | 'one-shot'
  outcome?: 'ok' | 'error' | 'unconfigured'
  errorName?: string
}

type QueuedCenterRequest = {
  action: string
  requestId?: string
  trigger?: AutoEvolveCenterDiagnosticsContext['trigger']
  enqueuedAt: number
  waitingAhead: number
  sampled: boolean
}

const queueEntries: QueuedCenterRequest[] = []
let lastCompletedAction: string | null = null
let centerQueueActive = false
let routinePollCounter = 0

function shouldRecordCenterSpan(
  record: { durationMs: number; exit: { _tag: string }; attributes: Record<string, unknown> },
  sampled: boolean
): boolean {
  if (record.exit._tag !== 'Success') {
    return true
  }
  if (
    record.attributes['autoEvolve.trigger'] !== 'feed-poll' ||
    record.attributes['autoEvolve.action'] !== 'snapshot'
  ) {
    return true
  }
  return sampled || record.durationMs >= AUTO_EVOLVE_CENTER_SLOW_MS
}

function shouldPersistCenterDiagnostics(
  entry: QueuedCenterRequest,
  metrics: CenterMetrics
): boolean {
  if (!entry.requestId) {
    return false
  }
  if (entry.trigger !== 'feed-poll' || entry.action !== 'snapshot') {
    return true
  }
  return (
    entry.sampled ||
    metrics.outcome !== 'ok' ||
    (metrics.subprocessMs ?? 0) >= AUTO_EVOLVE_CENTER_SLOW_MS ||
    (metrics.queueWaitMs ?? 0) >= AUTO_EVOLVE_CENTER_SLOW_MS
  )
}

// The scheduler's `recheck` action is deliberately absent: it is a
// dispatch-internal recheck, never a client operation.
const AutoEvolveCenterRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('snapshot') }),
  z.object({ action: z.literal('pause') }),
  z.object({
    action: z.literal('decide'),
    ids: z.array(z.string().min(1).max(MAX_TEXT_CHARS)).min(1).max(MAX_IDS),
    choice: z.string().min(1).max(MAX_TEXT_CHARS),
    scope: z.enum(['once', 'project', 'all', 'deny']),
    confirmed: z.literal(true)
  }),
  z.object({
    action: z.literal('review'),
    id: z.string().min(1).max(MAX_TEXT_CHARS),
    verdict: z.enum(['accepted', 'rejected'])
  }),
  z.object({
    action: z.literal('revoke'),
    id: z.string().min(1).max(MAX_TEXT_CHARS)
  }),
  z.object({ action: z.literal('goals-index') }),
  z.object({
    action: z.literal('goals-save'),
    repo: z.string().min(1).max(MAX_TEXT_CHARS),
    goals: z.array(z.record(z.string(), z.unknown())).max(50),
    authoritative: z.boolean().optional()
  }),
  // Issue #770: Goals evolution proposal decide + direction save. The backend
  // owns version/conflict semantics; the wire only bounds shape and size.
  z
    .object({
      action: z.literal('goals-proposal-decide'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      proposalId: z.string().min(1).max(MAX_TEXT_CHARS),
      baseVersion: z.number().int().nonnegative(),
      mode: z.enum(['authoritative', 'observe', 'dismiss']),
      editedGoals: z.array(AutoEvolveGoalSchema).max(50).optional()
    })
    .strict(),
  z
    .object({
      action: z.literal('goals-direction-save'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      docPaths: z.array(z.string().min(1).max(MAX_TEXT_CHARS)).max(10),
      // Backend MAX_SUMMARY_CHARS is 4000 (goals-planner); keep the wire in step.
      summary: z.string().max(4000)
    })
    .strict(),
  // Issue #784: non-blocking manual Goals re-evaluation; the backend owns
  // lock/run-state semantics and refuses duplicates itself.
  z
    .object({
      action: z.literal('goals-proposal-evaluate'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS)
    })
    .strict(),
  // AD2 (issue #697): the policy body is validated by the Python contract;
  // the wire schema only bounds shape/size. `revision`/`source` are
  // server-owned, so they are not accepted here.
  z
    .object({
      action: z.literal('delivery-save'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      policy: z
        .object({
          schemaVersion: z.literal(1),
          enabled: z.boolean(),
          agent: z.string().max(MAX_TEXT_CHARS).nullable(),
          model: z.string().max(MAX_TEXT_CHARS).nullable(),
          target: z
            .object({
              repo: z.string().min(1).max(MAX_TEXT_CHARS),
              remote: z.string().min(1).max(MAX_TEXT_CHARS),
              branch: z.string().min(1).max(MAX_TEXT_CHARS)
            })
            .nullable(),
          integration: z.enum(['pr', 'local-merge', 'squash']),
          allow: z.record(z.string(), z.boolean()),
          maxConcurrent: z.number().int().min(1),
          maxRetries: z.number().int().min(0)
        })
        .strict()
    })
    .strict(),
  z
    .object({
      action: z.literal('tick-log'),
      lines: z.number().int().min(1).max(500).optional()
    })
    .strict(),
  // AD9 (issue #717): server-validated Merge Train control. targetBranch is
  // required; generation fences row writes, policyRevision fences pause/resume.
  z
    .object({
      action: z.literal('merge-train'),
      op: z.enum(['reconcile', 'pause', 'resume', 'rerun', 'remove']),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      targetBranch: z.string().min(1).max(MAX_TEXT_CHARS),
      generation: z.number().int().nonnegative().optional(),
      policyRevision: z.number().int().nonnegative().optional(),
      taskKey: z.string().min(1).max(MAX_TEXT_CHARS).optional(),
      requestKey: z.string().min(1).max(MAX_TEXT_CHARS).optional(),
      confirmed: z.literal(true).optional()
    })
    .strict(),
  z
    .object({
      action: z.literal('resume-pool'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      poolId: z.string().min(1).max(MAX_TEXT_CHARS),
      reason: z.string().min(1).max(MAX_TEXT_CHARS),
      confirmed: z.literal(true)
    })
    .strict(),
  z
    .object({
      action: z.literal('resume-global'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      target: z.string().max(MAX_TEXT_CHARS).optional(),
      reason: z.string().min(1).max(MAX_TEXT_CHARS),
      confirmed: z.literal(true)
    })
    .strict(),
  z
    .object({
      action: z.literal('rebind-runtime'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      reason: z.string().min(1).max(MAX_TEXT_CHARS),
      confirmed: z.literal(true)
    })
    .strict(),
  z
    .object({
      action: z.literal('renew-authorization'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      maxStarts: z.number().int().min(1).max(AUTO_EVOLVE_AUTHORIZATION_MAX_STARTS).optional(),
      durationHours: z.number().int().min(1).max(12).optional(),
      confirmed: z.literal(true)
    })
    .strict(),
  z
    .object({
      action: z.literal('takeover'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      attemptId: z.string().min(1).max(MAX_TEXT_CHARS),
      taskKey: z.string().min(1).max(MAX_TEXT_CHARS).optional(),
      process: z.enum(['running', 'exited', 'unknown']),
      reason: z.string().min(1).max(MAX_TEXT_CHARS),
      confirmed: z.literal(true)
    })
    .strict(),
  z
    .object({
      action: z.literal('authorize-retry'),
      repo: z.string().min(1).max(MAX_TEXT_CHARS),
      taskKey: z.string().min(1).max(MAX_TEXT_CHARS),
      attemptId: z.string().min(1).max(MAX_TEXT_CHARS),
      reason: z.string().min(1).max(MAX_TEXT_CHARS),
      confirmed: z.literal(true)
    })
    .strict(),
  // Task-level recovery/delivery actions (#629/#623). The reviewed head, the
  // merge SHA and merged-PR evidence are never accepted from the renderer: the
  // backend derives them from its own flow and validates any operator evidence,
  // so only the item id and the flow's branch are forwarded.
  z
    .object({
      action: z.literal('task-reverify'),
      id: z.string().min(1).max(MAX_TEXT_CHARS)
    })
    .strict(),
  z
    .object({
      action: z.literal('task-review'),
      id: z.string().min(1).max(MAX_TEXT_CHARS),
      verdict: z.enum(['accepted', 'rejected']),
      targetBranch: z.string().min(1).max(MAX_TEXT_CHARS).optional()
    })
    .strict(),
  z
    .object({
      action: z.literal('task-sync-delivery'),
      id: z.string().min(1).max(MAX_TEXT_CHARS),
      targetBranch: z.string().min(1).max(MAX_TEXT_CHARS).optional()
    })
    .strict(),
  // Issue #830: mentor-fix authorization. `confirmed` is the repair grant;
  // worktree/head/agent coordinates are never accepted from the renderer —
  // the backend re-derives them from its own task flow.
  z
    .object({
      action: z.literal('task-mentor-fix'),
      id: z.string().min(1).max(MAX_TEXT_CHARS),
      confirmed: z.literal(true),
      reason: z.string().max(MAX_TEXT_CHARS).optional()
    })
    .strict(),
  // AD4 (issue #699): manual delivery shares the queue claim. The holder is
  // minted server-side per request; the renderer only names the item and
  // writes back the settlement under the returned coordinates.
  z
    .object({
      action: z.literal('delivery-claim'),
      id: z.string().min(1).max(MAX_TEXT_CHARS)
    })
    .strict(),
  z
    .object({
      action: z.literal('delivery-report'),
      taskKey: z.string().min(1).max(MAX_TEXT_CHARS),
      generation: z.number().int().positive(),
      opKey: z.string().min(1).max(MAX_TEXT_CHARS),
      outcome: z
        .object({
          state: z.enum(['launched', 'uncertain', 'failed']),
          reason: z.string().max(MAX_TEXT_CHARS).optional(),
          terminalHandle: z.string().max(MAX_TEXT_CHARS).optional()
        })
        .strict()
    })
    .strict(),
  // AD6 (issue #701): operator queue ops. `requestKey` fences the op to the
  // request the snapshot displayed; stage/budget re-validation stays
  // server-side under the task lock.
  z
    .object({
      action: z.literal('delivery-promote'),
      id: z.string().min(1).max(MAX_TEXT_CHARS),
      requestKey: z.string().min(1).max(MAX_TEXT_CHARS)
    })
    .strict(),
  z
    .object({
      action: z.literal('delivery-retry'),
      id: z.string().min(1).max(MAX_TEXT_CHARS),
      requestKey: z.string().min(1).max(MAX_TEXT_CHARS)
    })
    .strict()
])

export function parseAutoEvolveCenterRequest(value: unknown): AutoEvolveCenterRequest {
  const parsed = AutoEvolveCenterRequestSchema.safeParse(value)
  if (!parsed.success) {
    throw new Error('auto_evolve_center: invalid request')
  }
  return parsed.data
}

const AutoEvolveComparisonSchema = z.object({
  benefit: z.string(),
  cost: z.string(),
  risk: z.string()
})

const AutoEvolveDecisionContextSchema = z.object({
  worktreeId: z.string().optional(),
  terminalHandle: z.string().optional(),
  agentStatus: z.record(z.string(), z.unknown()).optional()
})

const AutoEvolveDecisionSchema = z.object({
  key: z.string(),
  question: z.string(),
  options: z.array(z.string()),
  validUntil: z.number(),
  type: z.string(),
  impact: z.string(),
  recommended: z.string(),
  comparison: z.record(z.string(), AutoEvolveComparisonSchema),
  consequence: z.string(),
  evidence: z.string(),
  rollback: z.string(),
  reversibility: z.string(),
  context: AutoEvolveDecisionContextSchema.optional()
})

// Task-level recovery/delivery state (#623). `passthrough` keeps any field a
// newer backend adds to `taskFlow` instead of silently dropping it, and every
// known field is optional/nullable because real flows emit nulls.
const AutoEvolveTaskFlowSchema = z
  .object({
    state: z.enum(['failed', 'pending_reverify', 'pending_review', 'pending_merge', 'merged']),
    reason: z.string().nullable().optional(),
    headSha: z.string().nullable().optional(),
    review: z.enum(['accepted', 'rejected', 'unknown']).optional(),
    verification: z.enum(['passed', 'failed', 'unknown']).optional(),
    recordCount: z.number().optional(),
    sourceAttemptId: z.string().nullable().optional(),
    reverifyEligible: z.boolean().nullable().optional(),
    liveHead: z.string().nullable().optional(),
    targetBranch: z.string().nullable().optional(),
    commit: z.string().nullable().optional(),
    prUrl: z.string().nullable().optional(),
    repo: z.string().nullable().optional(),
    basis: z.record(z.string(), z.unknown()).nullable().optional(),
    mergedAt: z.number().nullable().optional()
  })
  .passthrough()

// AD6 (issue #701): the sanitized delivery-queue projection. `passthrough`
// keeps fields a newer backend adds; the view never carries the worktree
// path, so nothing host-private reaches the renderer here.
const AutoEvolveDeliveryQueueSchema = z
  .object({
    requestKey: z.string().nullable().optional(),
    stage: z.string().nullable().optional(),
    bucket: z.string().nullable().optional(),
    origin: z.string().nullable().optional(),
    acceptedAt: z.number().nullable().optional(),
    attemptId: z.string().nullable().optional(),
    reviewedHead: z.string().nullable().optional(),
    repo: z.string().nullable().optional(),
    agent: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    actions: z.array(z.string()).optional(),
    target: z
      .object({
        remote: z.string().nullable().optional(),
        branch: z.string().nullable().optional()
      })
      .nullable()
      .optional(),
    claims: z.number().optional(),
    lease: z
      .object({
        holder: z.string().nullable().optional(),
        claimedAt: z.number().nullable().optional(),
        expiresAt: z.number().nullable().optional(),
        live: z.boolean().optional()
      })
      .nullable()
      .optional(),
    nextCheckAt: z.number().nullable().optional(),
    lastError: z
      .object({
        code: z.string().nullable().optional(),
        at: z.number().nullable().optional()
      })
      .nullable()
      .optional(),
    lastStage: z.string().nullable().optional(),
    stageAt: z.number().nullable().optional(),
    launch: z
      .object({
        phase: z.string().nullable().optional(),
        manual: z.boolean().optional(),
        existingPullRequest: z
          .object({
            number: z.number().nullable().optional(),
            url: z.string().nullable().optional()
          })
          .nullable()
          .optional()
      })
      .nullable()
      .optional(),
    resolved: z
      .object({
        state: z.string().nullable().optional(),
        reason: z.string().nullable().optional(),
        headSha: z.string().nullable().optional(),
        commit: z.string().nullable().optional(),
        prUrl: z.string().nullable().optional(),
        at: z.number().nullable().optional()
      })
      .nullable()
      .optional(),
    operations: z.array(z.string()).optional(),
    humanNeeded: z.boolean().optional(),
    attention: z.string().nullable().optional()
  })
  .passthrough()

// AD9 (issue #717): read-only Merge Train projection. `passthrough` keeps
// additive backend fields; the projection never carries host paths.
const AutoEvolveMergeTrainQueueSchema = z
  .object({
    taskKey: z.string().nullable().optional(),
    requestKey: z.string().nullable().optional(),
    attemptId: z.string().nullable().optional(),
    generation: z.number().nullable().optional(),
    prIndex: z.number().nullable().optional(),
    prUrl: z.string().nullable().optional(),
    sourceSha: z.string().nullable().optional(),
    sourceBranch: z.string().nullable().optional(),
    baseRef: z.string().nullable().optional(),
    reviewedHead: z.string().nullable().optional(),
    via: z.string().nullable().optional()
  })
  .passthrough()

const AutoEvolveMergeTrainIsolatedSchema = z
  .object({
    taskKey: z.string().nullable().optional(),
    requestKey: z.string().nullable().optional(),
    generation: z.number().nullable().optional(),
    code: z.string().nullable().optional(),
    reviewedHead: z.string().nullable().optional(),
    targetBranch: z.string().nullable().optional(),
    prIndex: z.number().nullable().optional(),
    sourceSha: z.string().nullable().optional(),
    conflicts: z.array(z.string()).optional()
  })
  .passthrough()

const AutoEvolveMergeTrainCarSchema = z
  .object({
    postId: z.string().nullable().optional(),
    prIndex: z.number().nullable().optional(),
    prUrl: z.string().nullable().optional(),
    sourceSha: z.string().nullable().optional(),
    sourceBranch: z.string().nullable().optional(),
    taskKey: z.string().nullable().optional(),
    via: z.string().nullable().optional(),
    commitSha: z.string().nullable().optional()
  })
  .passthrough()

const AutoEvolveMergeTrainBatchSchema = z
  .object({
    batchIndex: z.number().optional(),
    speculative: z.boolean().optional(),
    baseSha: z.string().nullable().optional(),
    tipSha: z.string().nullable().optional(),
    candidates: z.array(AutoEvolveMergeTrainCarSchema).optional(),
    conflictFiles: z.array(z.string()).optional()
  })
  .passthrough()

const AutoEvolveMergeTrainVerifierSchema = z
  .object({
    verifierId: z.string().nullable().optional(),
    healthy: z.boolean().optional(),
    inUse: z.boolean().optional()
  })
  .passthrough()

const AutoEvolveMergeTrainSchema = z
  .object({
    enabled: z.boolean().optional(),
    repo: z.string().nullable().optional(),
    targetBranch: z.string().nullable().optional(),
    state: z.string().optional(),
    paused: z.boolean().optional(),
    policyRevision: z.number().nullable().optional(),
    observedAt: z.number().nullable().optional(),
    phase: z.string().nullable().optional(),
    mainSha: z.string().nullable().optional(),
    guardrails: z
      .object({
        integration: z.string().nullable().optional(),
        allowMerge: z.boolean().optional(),
        allowCreatePr: z.boolean().optional(),
        batchSize: z.number().nullable().optional(),
        maxSpeculativeBatches: z.number().nullable().optional(),
        verifierConcurrency: z.number().nullable().optional()
      })
      .passthrough()
      .optional(),
    metrics: z
      .object({
        pending: z.number().nullable().optional(),
        queue: z.number().nullable().optional(),
        journalRecords: z.number().nullable().optional(),
        merged: z.number().nullable().optional(),
        conflicts: z.number().nullable().optional(),
        failed: z.number().nullable().optional(),
        speculativePromoted: z.number().nullable().optional(),
        speculativeDiscarded: z.number().nullable().optional()
      })
      .passthrough()
      .optional(),
    sources: z.array(z.string()).optional(),
    queue: z.array(AutoEvolveMergeTrainQueueSchema).optional(),
    isolated: z.array(AutoEvolveMergeTrainIsolatedSchema).optional(),
    batches: z.array(AutoEvolveMergeTrainBatchSchema).optional(),
    inFlightBatches: z.array(AutoEvolveMergeTrainBatchSchema).optional(),
    verifierPool: z.array(AutoEvolveMergeTrainVerifierSchema).nullable().optional(),
    ledger: z.array(z.record(z.string(), z.unknown())).optional(),
    operations: z.array(z.string()).optional(),
    error: z.string().nullable().optional()
  })
  .passthrough()

const deliveryFields = {
  restartScope: z.string().optional(),
  deliveryHint: z
    .object({
      restartScope: z.string(),
      restartScopes: z.array(z.string()),
      restartLevel: z.string(),
      e2eLevel: z.string(),
      afterMerge: z.boolean(),
      targets: z.array(z.string()),
      hint: z.string(),
      checklist: z.array(z.string()),
      ruleIds: z.array(z.string()),
      offlineOnly: z.boolean()
    })
    .optional()
}

const AutoEvolveItemSchema = z.object({
  ...deliveryFields,
  id: z.string(),
  repo: z.string(),
  issue: z.number(),
  taskKey: z.string().optional(),
  attemptId: z.string().optional(),
  requiresTakeover: z.boolean().optional(),
  title: z.string(),
  state: z.string(),
  occupancy: z
    .object({ issueClaim: z.string(), executionSlot: z.string(), reservation: z.string() })
    .optional(),
  kind: z.enum(['decision', 'review', 'delivery', 'notification']),
  reason: z.string(),
  head: z.string(),
  verificationCommand: z.string().optional(),
  risk: z.string().optional(),
  project: z.string().optional(),
  issueUrl: z.string().optional(),
  poolId: z.string().optional(),
  agent: z.string().optional(),
  modelId: z.string().optional(),
  startedAt: z.number().nullable().optional(),
  activityAt: z.number().nullable().optional(),
  durationMs: z.number().nullable().optional(),
  merged: z.boolean().nullable().optional(),
  mergeCommit: z.string().optional(),
  mergePrUrl: z.string().optional(),
  interventions: z.number().nullable().optional(),
  baselineOk: z.boolean(),
  authorizationOk: z.boolean(),
  decisionBlockers: z.array(z.string()).optional(),
  budgetOk: z.boolean(),
  decision: AutoEvolveDecisionSchema.optional(),
  retry: z
    .object({
      attemptId: z.string(),
      eligible: z.boolean(),
      authorized: z.boolean(),
      reason: z.string().nullable()
    })
    .optional(),
  delivery: z
    .object({
      taskKey: z.string(),
      attemptId: z.string(),
      worktreeId: z.string(),
      ...deliveryFields,
      reviewedHead: z.string()
    })
    .optional(),
  taskFlow: AutoEvolveTaskFlowSchema.optional(),
  deliveryQueue: AutoEvolveDeliveryQueueSchema.optional()
})

const AutoEvolveCandidateSupplySchema = z.object({
  planAt: z.number(),
  authorized: z.number().int().nonnegative(),
  launchable: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  excluded: z.number().int().nonnegative(),
  reasons: z.array(
    z.object({
      code: z.string(),
      count: z.number().int().positive(),
      issues: z.array(z.object({ issue: z.number(), title: z.string(), url: z.string() }))
    })
  )
})

const AutoEvolveRunSchema = z.object({
  repo: z.string(),
  project: z.string().optional(),
  startsUsed: z.number(),
  maxStarts: z.number(),
  deadlineAt: z.number(),
  paused: z.boolean(),
  policyBlocked: z.boolean().optional(),
  grantedAt: z.number().optional(),
  availablePoolCount: z.number().int().nonnegative().optional(),
  heldSlots: z.number().int().nonnegative().optional(),
  candidateSupply: AutoEvolveCandidateSupplySchema.optional(),
  planExpiresAt: z.number().optional()
})

const AutoEvolvePolicySchema = z.object({
  id: z.string(),
  version: z.number(),
  at: z.number(),
  ids: z.array(z.string()),
  key: z.string(),
  question: z.string(),
  scope: z.enum(['project', 'all', 'deny']),
  choice: z.string(),
  grants: z.array(z.string()),
  projects: z.array(z.string()),
  expiresAt: z.number(),
  revoked: z.boolean()
})

const AutoEvolveStopSchema = z.object({
  repo: z.string(),
  project: z.string().optional(),
  code: z.string(),
  scope: z.string().optional(),
  target: z.string().optional(),
  reason: z.string().optional(),
  triggeredAt: z.number().nullable().optional(),
  poolAdmitted: z.boolean().optional(),
  poolObservedAt: z.number().nullable().optional(),
  rebindable: z.boolean().optional(),
  resumable: z.boolean().optional()
})

const AutoEvolveTickEventSchema = z.object({
  id: z.string(),
  repo: z.string(),
  project: z.string().optional(),
  at: z.number(),
  mode: z.string(),
  action: z.enum(['launched', 'reconciled', 'paused', 'no_launch', 'resumed', 'failed', 'event']),
  kind: z.string(),
  reason: z.string(),
  issue: z.number().nullable().optional(),
  poolId: z.string().optional(),
  attemptId: z.string().optional(),
  reconcileSummary: z.string().optional(),
  candidateSupply: AutoEvolveCandidateSupplySchema.optional(),
  detail: z.record(z.string(), z.unknown()).optional()
})

const AutoEvolveDecisionRecordSchema = z.object({
  id: z.string(),
  source: z.enum(['plan', 'scheduler']),
  at: z.number(),
  repo: z.string(),
  project: z.string().optional(),
  issue: z.number().nullable().optional(),
  title: z.string().optional(),
  attemptId: z.string().optional(),
  action: z.enum([
    'plan_recommended',
    'skipped',
    'waiting',
    'launched',
    'paused',
    'resumed',
    'no_launch',
    'failed',
    'reconciled',
    'unknown'
  ]),
  reasonCode: z.string(),
  summary: z.string().optional(),
  evidenceRef: z.object({
    kind: z.enum(['plan', 'tick']),
    id: z.string(),
    at: z.number(),
    snapshotName: z.string().optional(),
    planDigest: z.string().optional(),
    planStatus: z.string().optional(),
    tickEventId: z.string().optional()
  })
})

const AutoEvolveTickLogSchema = z.object({
  configured: z.boolean(),
  available: z.boolean(),
  truncated: z.boolean(),
  updatedAt: z.number().nullable().optional(),
  error: z.string().nullable().optional(),
  entries: z.array(
    z.object({
      lineNumber: z.number(),
      raw: z.string(),
      parsed: z.record(z.string(), z.unknown()).nullable().optional()
    })
  )
})

const AutoEvolveCockpitWindowSchema = z.object({
  delivered: z.number(),
  merged: z.number(),
  ended: z.number(),
  failed: z.number(),
  cancelled: z.number(),
  takeover: z.number(),
  zeroTouch: z.number(),
  assisted: z.number(),
  unknownTouch: z.number(),
  leadTimes: z.array(z.number())
})

const AutoEvolveCockpitLeadSchema = z.object({
  p50Ms: z.number().nullable(),
  meanMs: z.number().nullable(),
  p90Ms: z.number().nullable(),
  n: z.number()
})

const AutoEvolveCockpitStatsSchema = z.object({
  generatedAt: z.number(),
  day: AutoEvolveCockpitWindowSchema,
  week: AutoEvolveCockpitWindowSchema,
  daily: z.array(
    z.object({
      delivered: z.number(),
      ended: z.number(),
      failed: z.number(),
      zeroTouch: z.number(),
      lead: AutoEvolveCockpitLeadSchema
    })
  ),
  topFailures: z.array(
    z.object({
      code: z.string(),
      count: z.number(),
      issue: z.number().nullable(),
      taskKey: z.string().nullable()
    })
  ),
  attention: z.object({
    count: z.number(),
    longestWaitMs: z.number().nullable(),
    overdueCount: z.number(),
    overdue: z.array(
      z.object({
        taskKey: z.string().nullable(),
        issue: z.number().nullable(),
        waitedMs: z.number()
      })
    )
  })
})

const AutoEvolveCenterReportSchema = z.object({
  generatedAt: z.number(),
  reports: z.array(
    z.object({
      repo: z.string(),
      project: z.string(),
      markdown: z.string(),
      cockpit: AutoEvolveCockpitStatsSchema.optional()
    })
  )
})

const AutoEvolveHealthProjectSchema = z.object({
  repo: z.string(),
  project: z.string().optional(),
  schedulerPresent: z.boolean(),
  lastTickAt: z.number().nullable().optional(),
  lastTickAction: z.string().nullable().optional(),
  lastTickReason: z.string().nullable().optional(),
  heldSlots: z.number(),
  activeClaims: z.number(),
  heldReservations: z.number().optional(),
  maxActive: z.number().nullable().optional(),
  concurrency: z
    .object({
      poolId: z.string().nullable(),
      currentActive: z.number(),
      maxActive: z.number(),
      reason: z.string().nullable()
    })
    .optional(),
  authorization: z
    .object({
      startsUsed: z.number().nullable().optional(),
      maxStarts: z.number().nullable().optional(),
      deadlineAt: z.number().nullable().optional(),
      status: z.string().nullable().optional()
    })
    .nullable()
    .optional(),
  runtimeAligned: z.boolean().nullable().optional(),
  pools: z
    .record(
      z.string(),
      z.object({ admitted: z.boolean(), observedAt: z.number().nullable().optional() })
    )
    .optional(),
  running: z
    .array(
      z.object({
        attemptId: z.string(),
        repo: z.string(),
        taskKey: z.string().optional(),
        issue: z.number().nullable().optional(),
        state: z.string(),
        claim: z.string().optional(),
        lastReason: z.string().optional(),
        updatedAt: z.number().nullable().optional(),
        everStarted: z.boolean().optional()
      })
    )
    .optional(),
  reconcileErrors: z
    .array(
      z.object({
        attemptId: z.string(),
        issue: z.number().nullable().optional(),
        taskKey: z.string().optional(),
        error: z.string(),
        lastAt: z.number().optional(),
        rounds: z.number().optional()
      })
    )
    .optional(),
  stops: z.number().optional(),
  worktrees: z
    .object({
      active: z.number().nullable().optional(),
      total: z.number().nullable().optional(),
      truncated: z.boolean().nullable().optional(),
      snapshotAt: z.number().nullable().optional()
    })
    .nullable()
    .optional()
})

const AutoEvolveCenterHealthSchema = z.object({
  generatedAt: z.number(),
  projects: z.array(AutoEvolveHealthProjectSchema),
  launch: z
    .object({
      configured: z.boolean(),
      allowedAgents: z.array(z.string()).nullable().optional(),
      startupAgent: z.string().nullable().optional(),
      error: z.string().nullable().optional()
    })
    .nullable()
    .optional()
})

const AutoEvolveDeliveryPolicySchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().min(0),
  enabled: z.boolean(),
  agent: z.string().nullable(),
  model: z.string().nullable(),
  target: z
    .object({
      repo: z.string(),
      remote: z.string(),
      branch: z.string()
    })
    .nullable(),
  integration: z.enum(['pr', 'local-merge', 'squash']),
  allow: z.record(z.string(), z.boolean()),
  maxConcurrent: z.number().int(),
  maxRetries: z.number().int(),
  source: z.string()
})

const AutoEvolveDeliveryEntrySchema = z.object({
  repo: z.string(),
  project: z.string().optional(),
  configured: z.boolean(),
  policy: AutoEvolveDeliveryPolicySchema.nullable(),
  error: z.string().nullable().optional(),
  maxActive: z.number().nullable().optional()
})

const AutoEvolveDecisionResultSchema = z.object({
  ids: z.array(z.string()),
  choice: z.string(),
  scope: z.enum(['once', 'project', 'all', 'deny']),
  applied: z.array(z.string()),
  outcomes: z.record(z.string(), z.string())
})

// AD4 (issue #699) claim receipt and AD6 (issue #701) queue-op receipt; both
// are server-minted per request and stripped fields would silently refuse
// the manual path, so they are named explicitly.
const AutoEvolveDeliveryClaimResultSchema = z.object({
  claimed: z.boolean(),
  taskKey: z.string().optional(),
  generation: z.number().int().positive().optional(),
  opKey: z.string().optional(),
  stage: z.string().optional(),
  reason: z.string().optional(),
  archiveDir: z.string().optional()
} satisfies Record<keyof AutoEvolveDeliveryClaimResult, z.ZodType>)

const AutoEvolveDeliveryQueueResultSchema = z.object({
  action: z.string().optional(),
  taskKey: z.string().optional(),
  stage: z.string().optional(),
  requestKey: z.string().optional(),
  promoted: z.boolean().optional(),
  retried: z.boolean().optional()
})

const AutoEvolveCenterSnapshotSchema = z.object({
  runs: z.array(AutoEvolveRunSchema),
  stops: z.array(AutoEvolveStopSchema).optional(),
  items: z.array(AutoEvolveItemSchema),
  policies: z.array(AutoEvolvePolicySchema),
  report: AutoEvolveCenterReportSchema.optional(),
  goals: z.array(AutoEvolveGoalsProjectSchema).optional(),
  goalProposals: z.array(AutoEvolveGoalsProposalEntrySchema).optional(),
  goalDirections: z.array(AutoEvolveGoalsDirectionSchema).optional(),
  delivery: z.array(AutoEvolveDeliveryEntrySchema).optional(),
  mergeTrain: z.array(AutoEvolveMergeTrainSchema).optional(),
  ticks: z.array(AutoEvolveTickEventSchema).optional(),
  decisionRecords: z.array(AutoEvolveDecisionRecordSchema).optional(),
  health: AutoEvolveCenterHealthSchema.optional(),
  decisionResult: AutoEvolveDecisionResultSchema.optional(),
  deliveryClaimResult: AutoEvolveDeliveryClaimResultSchema.optional(),
  deliveryQueueResult: AutoEvolveDeliveryQueueResultSchema.optional()
} satisfies Record<keyof AutoEvolveCenterSnapshot, z.ZodType>)

function parseSnapshot(value: unknown): AutoEvolveCenterSnapshot | null {
  const parsed = AutoEvolveCenterSnapshotSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

type TrustedRebindArgs = {
  runtimeId: string
  expectedProviderIdentity: {
    provider: 'github' | 'gitea'
    host: string
    owner: string
    repo: string
  }
}

type TrustedCenterArgs = {
  runtimeId: string
  expectedProviderIdentity?: TrustedRebindArgs['expectedProviderIdentity']
}

function requireRuntimeContext(
  runtimeContext?: AutoEvolveCenterRuntimeContext
): AutoEvolveCenterRuntimeContext {
  if (!runtimeContext) {
    throw new Error('auto_evolve_center: runtime context unavailable')
  }
  return runtimeContext
}

function resolveTrustedRuntimeId(runtimeContext: AutoEvolveCenterRuntimeContext): string {
  const runtimeId = runtimeContext.getRuntimeId()?.trim()
  if (!runtimeId) {
    throw new Error('auto_evolve_center: runtime identity unavailable')
  }
  return runtimeId
}

async function resolveTrustedRebindArgs(
  repoSelector: string,
  runtimeContext?: AutoEvolveCenterRuntimeContext
): Promise<TrustedRebindArgs> {
  const context = requireRuntimeContext(runtimeContext)
  const runtimeId = resolveTrustedRuntimeId(context)
  if (!repoSelector.startsWith('id:') || repoSelector.length <= 3) {
    throw new Error('auto_evolve_center: explicit repo id required')
  }
  const repo = await context.showRepo(repoSelector)
  if (!repo || repo.id !== repoSelector.slice(3) || repo.connectionId) {
    throw new Error('auto_evolve_center: repo identity mismatch')
  }
  const slug = await context.getRepoSlug(repoSelector)
  const owner = slug?.owner?.trim()
  const name = slug?.repo?.trim()
  const host = (slug?.host || 'github.com').trim()
  if (owner && name && host) {
    return {
      runtimeId,
      expectedProviderIdentity: {
        provider: 'github',
        host,
        owner,
        repo: name
      }
    }
  }
  const giteaRef = repo.path ? await getGiteaRepoRef(repo.path, repo.connectionId ?? null) : null
  if (giteaRef) {
    return {
      runtimeId,
      expectedProviderIdentity: {
        provider: 'gitea',
        host: giteaRef.host,
        owner: giteaRef.owner,
        repo: giteaRef.repo
      }
    }
  }
  throw new Error('auto_evolve_center: provider identity unavailable')
}

const unsupportedWorkerScripts = new Set<string>()
let sharedCenterWorker: { key: string; worker: AutoEvolveCenterPythonWorker } | null = null

/** Kill the cached stdio worker (app quit, tests, env/scriptPath change). */
export function disposeAutoEvolveCenterWorker(): void {
  sharedCenterWorker?.worker.dispose()
  sharedCenterWorker = null
}

function centerWorkerFor(
  scriptPath: string,
  env: NodeJS.ProcessEnv
): AutoEvolveCenterPythonWorker {
  const key = `${scriptPath}\n${autoEvolveCenterWorkerEnvKey(env)}`
  if (sharedCenterWorker?.key !== key) {
    sharedCenterWorker?.worker.dispose()
    sharedCenterWorker = {
      key,
      worker: new AutoEvolveCenterPythonWorker({
        scriptPath,
        env,
        timeoutMs: CENTER_TIMEOUT_MS
      })
    }
  }
  return sharedCenterWorker.worker
}

type CenterEnvelope = {
  stateDirs: string[]
  request: AutoEvolveCenterRequest
  tickLogPath: string | null
  launchFilePath: string | null
  hostConfigPath: string | null
  runtimeId: string | null
  expectedProviderIdentity: unknown
  requestId: string | null
  trigger: string | null
  diagnosticsFile: string | null
}

async function invokePythonCenter(
  config: AutoEvolveCenterConfig,
  envelope: CenterEnvelope,
  env: NodeJS.ProcessEnv,
  diagnostics: CenterDiagnostics | undefined,
  metrics: CenterMetrics
): Promise<unknown> {
  // ORCA_AUTO_EVOLVE_CENTER_WORKER=0/false pins the legacy one-shot path —
  // the escape hatch for a deployed script whose --serve-stdio misbehaves.
  const workerDisabled =
    env.ORCA_AUTO_EVOLVE_CENTER_WORKER === '0' || env.ORCA_AUTO_EVOLVE_CENTER_WORKER === 'false'
  if (!workerDisabled && !unsupportedWorkerScripts.has(config.scriptPath)) {
    try {
      const workerStarted = performance.now()
      metrics.transport = 'worker'
      let response: unknown
      try {
        response = await centerWorkerFor(config.scriptPath, env).request(envelope)
      } finally {
        metrics.subprocessMs = performance.now() - workerStarted
      }
      metrics.responseBytes = Buffer.byteLength(JSON.stringify(response ?? null), 'utf8')
      const body = response !== null && typeof response === 'object' ? response : null
      const ok = body && 'ok' in body ? body.ok : undefined
      const result = body && 'result' in body ? body.result : undefined
      const detail =
        body && 'error' in body && typeof body.error === 'string'
          ? body.error.slice(0, MAX_STDERR_CHARS)
          : ''
      if (ok === true) {
        return result
      }
      if (ok === false) {
        throw new Error(`auto_evolve_center failed: ${detail || 'worker error'}`)
      }
      throw new Error('auto_evolve_center: malformed worker response')
    } catch (error) {
      if (isAutoEvolveCenterWorkerUnsupported(error)) {
        // The deployed script predates --serve-stdio: the request never ran,
        // so falling back to one-shot cannot double-apply a write.
        unsupportedWorkerScripts.add(config.scriptPath)
        disposeAutoEvolveCenterWorker()
      } else {
        throw error
      }
    }
  }
  metrics.transport = 'one-shot'
  return invokePythonOneShot(config, envelope, env, diagnostics, metrics)
}

async function invokePythonOneShot(
  config: AutoEvolveCenterConfig,
  envelope: CenterEnvelope,
  env: NodeJS.ProcessEnv,
  diagnostics: CenterDiagnostics | undefined,
  metrics: CenterMetrics
): Promise<unknown> {
  const args = ['-B', config.scriptPath]
  for (const dir of config.stateDirs) {
    args.push('--state-dir', dir)
  }
  if (config.tickLogPath) {
    args.push('--tick-log', config.tickLogPath)
  }
  if (config.launchFile) {
    args.push('--launch-file', config.launchFile)
  }
  if (envelope.hostConfigPath) {
    args.push('--host-config', envelope.hostConfigPath)
  }
  if (envelope.runtimeId) {
    args.push('--runtime-id', envelope.runtimeId)
    if (envelope.expectedProviderIdentity) {
      args.push(
        '--expected-provider-identity',
        JSON.stringify(envelope.expectedProviderIdentity)
      )
    }
  }
  args.push('--request', JSON.stringify(envelope.request))
  const childEnv =
    diagnostics?.sidecarPath && diagnostics.userDataDir
      ? {
          ...env,
          AUTO_EVOLVE_CENTER_REQUEST_ID: diagnostics.context.requestId,
          AUTO_EVOLVE_CENTER_TRIGGER: diagnostics.context.trigger,
          AUTO_EVOLVE_CENTER_DIAGNOSTICS_FILE: diagnostics.sidecarPath
        }
      : env
  const subprocessStarted = performance.now()
  let result: Awaited<ReturnType<typeof runProcess>> | undefined
  try {
    result = await runProcess({
      program: 'python3',
      args,
      env: childEnv,
      timeoutMs: CENTER_TIMEOUT_MS
    })
  } finally {
    metrics.subprocessMs = performance.now() - subprocessStarted
  }
  if (!result) {
    throw new Error('auto_evolve_center: subprocess failed')
  }
  metrics.responseBytes = Buffer.byteLength(result.stdout, 'utf8')
  if (result.timedOut) {
    throw new Error('auto_evolve_center: request timed out')
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim().slice(0, MAX_STDERR_CHARS)
    throw new Error(
      `auto_evolve_center failed (exit ${result.code ?? result.signal ?? 'unknown'})${detail ? `: ${detail}` : ''}`
    )
  }
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error('auto_evolve_center: malformed snapshot output')
  }
}

async function invokeCenter(
  config: AutoEvolveCenterConfig,
  request: AutoEvolveCenterRequest,
  trustedArgs: TrustedCenterArgs | undefined,
  hostConfigPath: string | undefined,
  env: NodeJS.ProcessEnv,
  diagnostics: CenterDiagnostics | undefined,
  metrics: CenterMetrics
): Promise<AutoEvolveCenterResult> {
  const requestJson = JSON.stringify(request)
  if (Buffer.byteLength(requestJson, 'utf8') > MAX_REQUEST_BYTES) {
    throw new Error('auto_evolve_center: request too large')
  }
  const envelope: CenterEnvelope = {
    stateDirs: config.stateDirs,
    request,
    tickLogPath: config.tickLogPath ?? null,
    launchFilePath: config.launchFile ?? null,
    hostConfigPath: hostConfigPath ?? null,
    runtimeId: trustedArgs?.runtimeId ?? null,
    expectedProviderIdentity: trustedArgs?.expectedProviderIdentity ?? null,
    requestId: diagnostics?.context.requestId ?? null,
    trigger: diagnostics?.context.trigger ?? null,
    diagnosticsFile: diagnostics?.sidecarPath ?? null
  }
  const subprocessStarted = performance.now()
  let raw: unknown
  let pythonFailed = false
  try {
    raw = await invokePythonCenter(config, envelope, env, diagnostics, metrics)
  } catch (error) {
    pythonFailed = true
    throw error
  } finally {
    if (metrics.subprocessMs === undefined) {
      metrics.subprocessMs = performance.now() - subprocessStarted
    }
    const ingestStarted = performance.now()
    if (diagnostics?.sidecarPath && diagnostics.userDataDir) {
      const routinePoll =
        diagnostics.context.trigger === 'feed-poll' && request.action === 'snapshot'
      const slow = (metrics.subprocessMs ?? 0) >= AUTO_EVOLVE_CENTER_SLOW_MS
      if (!routinePoll || diagnostics.sampled || pythonFailed || slow) {
        metrics.pythonRecords = ingestAutoEvolveCenterSidecar(
          diagnostics.userDataDir,
          diagnostics.sidecarPath
        )
      }
      removeAutoEvolveCenterSidecar(diagnostics.sidecarPath)
    }
    metrics.sidecarIngestMs = performance.now() - ingestStarted
  }
  const parseStarted = performance.now()
  try {
    if (request.action === 'goals-index') {
      const goalsIndex = z.array(AutoEvolveGoalsIndexEntrySchema).safeParse(raw)
      if (!goalsIndex.success) {
        throw new Error('auto_evolve_center: malformed goals index output')
      }
      return { status: 'ok', goalsIndex: goalsIndex.data }
    }
    if (request.action === 'tick-log') {
      const tickLog = AutoEvolveTickLogSchema.safeParse(raw)
      if (!tickLog.success) {
        throw new Error('auto_evolve_center: malformed tick log output')
      }
      return { status: 'ok', tickLog: tickLog.data }
    }
    const snapshot = parseSnapshot(raw)
    if (!snapshot) {
      throw new Error('auto_evolve_center: malformed snapshot output')
    }
    return { status: 'ok', snapshot }
  } finally {
    metrics.parseMs = performance.now() - parseStarted
  }
}

// Serialize every call: concurrent decide/revoke invocations must not race the
// shared append-only history or interleave stale rechecks.
let queue: Promise<unknown> = Promise.resolve()

export function executeAutoEvolveCenterRequest(
  request: AutoEvolveCenterRequest,
  env: NodeJS.ProcessEnv = process.env,
  userDataDir?: string,
  runtimeContext?: AutoEvolveCenterRuntimeContext,
  diagnosticsContext?: unknown
): Promise<AutoEvolveCenterResult> {
  const context = parseAutoEvolveCenterDiagnosticsContext(diagnosticsContext)
  const routinePoll = context?.trigger === 'feed-poll' && request.action === 'snapshot'
  const sampled = !routinePoll || ++routinePollCounter % ROUTINE_POLL_SAMPLE_MODULUS === 0
  const entry: QueuedCenterRequest = {
    action: request.action,
    requestId: context?.requestId,
    trigger: context?.trigger,
    enqueuedAt: performance.now(),
    waitingAhead: queueEntries.length + (centerQueueActive ? 1 : 0),
    sampled
  }
  queueEntries.push(entry)
  const metrics: CenterMetrics = {
    queueDepth: entry.waitingAhead,
    precedingAction: lastCompletedAction
  }
  const span = startSpan('auto-evolve-center.request', {
    attributes: {
      'autoEvolve.action': request.action,
      'autoEvolve.trigger': context?.trigger ?? 'unknown',
      'autoEvolve.requestId': context?.requestId ?? 'none',
      'autoEvolve.queueDepth': entry.waitingAhead,
      'autoEvolve.precedingAction': lastCompletedAction ?? 'none',
      'autoEvolve.sampled': sampled
    },
    shouldRecord: (record) => shouldRecordCenterSpan(record, sampled)
  })
  const diagnostics: CenterDiagnostics | undefined =
    context && userDataDir
      ? {
          context,
          sampled,
          userDataDir,
          sidecarPath: autoEvolveCenterSidecarPath(userDataDir, context.requestId)
        }
      : undefined
  const run = queue.then(async () => {
    queueEntries.shift()
    centerQueueActive = true
    metrics.precedingAction = lastCompletedAction
    metrics.queueWaitMs = performance.now() - entry.enqueuedAt
    const dispatchStarted = performance.now()
    try {
      const configStarted = performance.now()
      const config = resolveAutoEvolveCenterConfig(env, userDataDir)
      metrics.configResolveMs = performance.now() - configStarted
      if (!config) {
        metrics.outcome = 'unconfigured'
        return { status: 'unconfigured' } as const
      }
      const trustedStarted = performance.now()
      const trustedArgs: TrustedCenterArgs | undefined =
        request.action === 'rebind-runtime'
          ? await resolveTrustedRebindArgs(request.repo, runtimeContext)
          : request.action === 'renew-authorization'
            ? { runtimeId: resolveTrustedRuntimeId(requireRuntimeContext(runtimeContext)) }
            : (request.action === 'snapshot' || request.action === 'decide') && runtimeContext
              ? (() => {
                  // Best-effort runtime id for the health section's alignment
                  // check; a missing runtime identity must not break snapshots.
                  try {
                    const runtimeId = runtimeContext.getRuntimeId()?.trim()
                    return runtimeId ? { runtimeId } : undefined
                  } catch {
                    return undefined
                  }
                })()
              : undefined
      metrics.trustedResolveMs = performance.now() - trustedStarted
      const hostConfigPath =
        request.action === 'renew-authorization' && userDataDir
          ? path.join(userDataDir, AUTO_EVOLVE_HOST_CONFIG_FILENAME)
          : undefined
      return await invokeCenter(
        config,
        request,
        trustedArgs,
        hostConfigPath,
        env,
        diagnostics,
        metrics
      )
    } finally {
      metrics.dispatchMs = performance.now() - dispatchStarted
      centerQueueActive = false
      lastCompletedAction = request.action
    }
  })
  queue = run.then(
    () => undefined,
    () => undefined
  )
  const roundMs = (value: number | undefined): number | undefined =>
    value === undefined ? undefined : Math.round(value * 100) / 100
  const finish = (outcome: 'ok' | 'error', cause?: unknown): void => {
    for (const [key, value] of Object.entries(metrics)) {
      if (value !== undefined) {
        span.setAttribute(`autoEvolve.${key}`, value)
      }
    }
    if (userDataDir && context && shouldPersistCenterDiagnostics(entry, metrics)) {
      appendAutoEvolveCenterDiagnostic(userDataDir, {
        type: 'auto-evolve-center.request',
        requestId: context.requestId,
        trigger: context.trigger,
        action: request.action,
        sampled: entry.sampled,
        queueDepth: metrics.queueDepth,
        precedingAction: metrics.precedingAction,
        queueWaitMs: roundMs(metrics.queueWaitMs),
        dispatchMs: roundMs(metrics.dispatchMs),
        configResolveMs: roundMs(metrics.configResolveMs),
        trustedResolveMs: roundMs(metrics.trustedResolveMs),
        subprocessMs: roundMs(metrics.subprocessMs),
        parseMs: roundMs(metrics.parseMs),
        sidecarIngestMs: roundMs(metrics.sidecarIngestMs),
        pythonRecords: metrics.pythonRecords,
        responseBytes: metrics.responseBytes,
        transport: metrics.transport,
        outcome: metrics.outcome,
        errorName: metrics.errorName
      })
    }
    if (outcome === 'error') {
      span.fail(cause instanceof Error ? cause : String(cause ?? 'auto_evolve_center failed'))
    } else {
      span.end()
    }
  }
  return run.then(
    (result) => {
      metrics.outcome ??= result.status === 'unconfigured' ? 'unconfigured' : 'ok'
      finish('ok')
      return result
    },
    (error) => {
      metrics.outcome = 'error'
      metrics.errorName = error instanceof Error ? error.name : typeof error
      finish('error', error)
      throw error
    }
  )
}
