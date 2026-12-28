import path from 'node:path'
import { z } from 'zod'
import { getGiteaRepoRef } from '../gitea/repository-ref'
import { runProcess } from '../../shared/child-process/run-process'
import { AutoEvolveGoalsIndexEntrySchema, AutoEvolveGoalsProjectSchema } from './goals-schemas'
import {
  AUTO_EVOLVE_CENTER_CONFIG_FILENAME,
  AUTO_EVOLVE_HOST_CONFIG_FILENAME,
  resolveAutoEvolveCenterConfig,
  type AutoEvolveCenterConfig
} from './config'
import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot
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
  z
    .object({
      action: z.literal('tick-log'),
      lines: z.number().int().min(1).max(500).optional()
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
      maxStarts: z.number().int().min(1).max(5).optional(),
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
  title: z.string(),
  state: z.string(),
  occupancy: z
    .object({ issueClaim: z.string(), executionSlot: z.string(), reservation: z.string() })
    .optional(),
  kind: z.enum(['decision', 'review', 'delivery', 'notification']),
  reason: z.string(),
  head: z.string(),
  verificationCommand: z.string().optional(),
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
  taskFlow: AutoEvolveTaskFlowSchema.optional()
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

const AutoEvolveCenterReportSchema = z.object({
  generatedAt: z.number(),
  reports: z.array(z.object({ repo: z.string(), project: z.string(), markdown: z.string() }))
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

const AutoEvolveDecisionResultSchema = z.object({
  ids: z.array(z.string()),
  choice: z.string(),
  scope: z.enum(['once', 'project', 'all', 'deny']),
  applied: z.array(z.string()),
  outcomes: z.record(z.string(), z.string())
})

const AutoEvolveCenterSnapshotSchema = z.object({
  runs: z.array(AutoEvolveRunSchema),
  stops: z.array(AutoEvolveStopSchema).optional(),
  items: z.array(AutoEvolveItemSchema),
  policies: z.array(AutoEvolvePolicySchema),
  report: AutoEvolveCenterReportSchema.optional(),
  goals: z.array(AutoEvolveGoalsProjectSchema).optional(),
  ticks: z.array(AutoEvolveTickEventSchema).optional(),
  decisionRecords: z.array(AutoEvolveDecisionRecordSchema).optional(),
  health: AutoEvolveCenterHealthSchema.optional(),
  decisionResult: AutoEvolveDecisionResultSchema.optional()
})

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

async function invokeCenter(
  config: AutoEvolveCenterConfig,
  request: AutoEvolveCenterRequest,
  trustedArgs?: TrustedCenterArgs,
  hostConfigPath?: string
): Promise<AutoEvolveCenterResult> {
  const requestJson = JSON.stringify(request)
  if (Buffer.byteLength(requestJson, 'utf8') > MAX_REQUEST_BYTES) {
    throw new Error('auto_evolve_center: request too large')
  }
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
  if (hostConfigPath) {
    args.push('--host-config', hostConfigPath)
  }
  if (trustedArgs) {
    args.push('--runtime-id', trustedArgs.runtimeId)
    if (trustedArgs.expectedProviderIdentity) {
      args.push(
        '--expected-provider-identity',
        JSON.stringify(trustedArgs.expectedProviderIdentity)
      )
    }
  }
  args.push('--request', requestJson)
  const result = await runProcess({
    program: 'python3',
    args,
    timeoutMs: CENTER_TIMEOUT_MS
  })
  if (result.timedOut) {
    throw new Error('auto_evolve_center: request timed out')
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim().slice(0, MAX_STDERR_CHARS)
    throw new Error(
      `auto_evolve_center failed (exit ${result.code ?? result.signal ?? 'unknown'})${detail ? `: ${detail}` : ''}`
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(result.stdout)
  } catch {
    throw new Error('auto_evolve_center: malformed snapshot output')
  }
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
}

// Serialize every call: concurrent decide/revoke invocations must not race the
// shared append-only history or interleave stale rechecks.
let queue: Promise<unknown> = Promise.resolve()

export function executeAutoEvolveCenterRequest(
  request: AutoEvolveCenterRequest,
  env: NodeJS.ProcessEnv = process.env,
  userDataDir?: string,
  runtimeContext?: AutoEvolveCenterRuntimeContext
): Promise<AutoEvolveCenterResult> {
  const run = queue.then(async () => {
    const config = resolveAutoEvolveCenterConfig(env, userDataDir)
    if (!config) {
      return { status: 'unconfigured' } as const
    }
    const trustedArgs: TrustedCenterArgs | undefined =
      request.action === 'rebind-runtime'
        ? await resolveTrustedRebindArgs(request.repo, runtimeContext)
        : request.action === 'renew-authorization'
          ? { runtimeId: resolveTrustedRuntimeId(requireRuntimeContext(runtimeContext)) }
          : request.action === 'snapshot' && runtimeContext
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
    const hostConfigPath =
      request.action === 'renew-authorization' && userDataDir
        ? path.join(userDataDir, AUTO_EVOLVE_HOST_CONFIG_FILENAME)
        : undefined
    return invokeCenter(config, request, trustedArgs, hostConfigPath)
  })
  queue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}
