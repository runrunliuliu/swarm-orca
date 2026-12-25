import path from 'node:path'
import { z } from 'zod'
import { runProcess } from '../../shared/child-process/run-process'
import type {
  AutoEvolveLiveRequest,
  AutoEvolveLiveResult
} from '../../shared/auto-evolve-center-types'
import { resolveAutoEvolveCenterConfig } from './service'
import { AUTO_EVOLVE_HOST_CONFIG_FILENAME } from './config'

// The live config script sits next to the center script in the same deployed
// swarm directory; an explicit absolute override is allowed for tests/local
// diagnostics but never derived from renderer input.
const LIVE_SCRIPT_ENV = 'ORCA_AUTO_EVOLVE_LIVE_CONFIG'
export { AUTO_EVOLVE_HOST_CONFIG_FILENAME }
const LIVE_TIMEOUT_MS = 60_000
const MAX_LIVE_REQUEST_BYTES = 128 * 1024
const MAX_TEXT_CHARS = 4000
const MAX_LIST_ITEMS = 200

const AutoEvolveLiveRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('snapshot') }),
  z.object({ action: z.literal('export') }),
  z.object({
    action: z.literal('save'),
    live: z.record(z.string(), z.unknown())
  }),
  z.object({ action: z.literal('reset') }),
  z.object({
    action: z.literal('renew'),
    days: z.number().int().min(1).max(365).optional()
  }),
  z.object({ action: z.literal('pause') }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('validate') }),
  z.object({
    action: z.literal('run'),
    mode: z.enum(['dry-run', 'execute']),
    confirmed: z.literal(true).optional()
  })
])

export function parseAutoEvolveLiveRequest(value: unknown): AutoEvolveLiveRequest {
  const parsed = AutoEvolveLiveRequestSchema.safeParse(value)
  if (!parsed.success) {
    throw new Error('auto_evolve_live_config: invalid request')
  }
  return parsed.data
}

const AuthorizationSchema = z.object({
  state: z.enum(['disabled', 'paused', 'expired', 'active']),
  effective: z.boolean(),
  remainingDays: z.number(),
  expiresAt: z.number().nullable(),
  authorizedAt: z.number().nullable()
})

const UsageSchema = z.object({
  day: z.string(),
  used: z.number(),
  failure: z.number(),
  efficiency: z.number(),
  cap: z.number(),
  remaining: z.number()
})

const SourceStatusSchema = z.object({
  agent: z.string(),
  configured: z.array(z.string()),
  effective: z.array(z.string()),
  defaultUsed: z.boolean(),
  roots: z.array(z.object({
    path: z.string(),
    exists: z.boolean(),
    default: z.boolean()
  })),
  missing: z.array(z.string()),
  sessionCount: z.number(),
  status: z.enum(['ok', 'partial', 'missing', 'unconfigured'])
})

const NewCostSchema = z.union([
  z.literal('unknown'),
  z.object({
    value: z.number(),
    unit: z.string(),
    basis: z.literal('estimate')
  }).passthrough()
])
const QualityChecksSchema = z.object({
  acceptanceCriteria: z.boolean(),
  relatedRegression: z.boolean(),
  noQualityDecline: z.boolean()
}).passthrough()
const ConfigSchema = z.object({
  schemaVersion: z.literal(1),
  paused: z.boolean(),
  authorization: z.object({
    repo: z.string().max(MAX_TEXT_CHARS),
    enabled: z.boolean(),
    paused: z.boolean(),
    authorizedAt: z.number().nullable(),
    expiresAt: z.number().nullable(),
    dailyCap: z.number(),
    kinds: z.object({
      failure: z.boolean(),
      efficiency: z.boolean()
    }).passthrough()
  }).passthrough(),
  github: z
    .object({
      repo: z.string().max(MAX_TEXT_CHARS)
    })
    .passthrough(),
  gitea: z
    .object({
      repo: z.string().max(MAX_TEXT_CHARS),
      baseUrl: z.string().max(MAX_TEXT_CHARS).optional()
    })
    .passthrough()
    .optional(),
  reviewer: z.object({
    agent: z.string().max(MAX_TEXT_CHARS),
    model: z.string().max(MAX_TEXT_CHARS).nullable(),
    reasoningEffort: z.string().max(MAX_TEXT_CHARS),
    timeoutSeconds: z.number(),
    rounds: z.literal(2),
    maxRevisions: z.number(),
    command: z.array(z.string().max(MAX_TEXT_CHARS)).max(64)
  }).passthrough(),
  efficiency: z.object({
    policy: z.object({
      version: z.string(),
      period: z.string(),
      primaryMetric: z.enum(['time', 'tokens', 'amount']),
      unit: z.string(),
      floor: z.number(),
      conversion: z.unknown().optional()
    }).passthrough(),
    newCosts: z.object({
      development: NewCostSchema,
      analysis: NewCostSchema,
      review: NewCostSchema,
      maintenance: NewCostSchema
    }).passthrough(),
    qualityRisk: z.object({
      verificationPlan: z.array(z.string()),
      checks: QualityChecksSchema
    }).passthrough()
  }).passthrough(),
  triage: z.object({
    labels: z.array(z.string()),
    requireTriaged: z.boolean()
  }).passthrough(),
  sources: z.object({
    sessionRoots: z.record(z.string(), z.array(z.string())),
    discoverSessions: z.boolean(),
    sessionScope: z.enum(['repository', 'ledger']),
    allowedRepos: z.array(z.string())
  }).passthrough()
}).passthrough()

const AgentRunSchema = z.object({
  agent: z.string(),
  sessions: z.number().optional(),
  observedOnly: z.number().optional(),
  ledgerLinked: z.number().optional(),
  hits: z.number().optional(),
  refusals: z.array(z.object({ reason: z.string(), count: z.number() })).optional(),
  status: z.enum(['hits', 'no_hits', 'no_input', 'insufficient_evidence', 'failed']),
  note: z.string().optional()
})

const RunRecordSchema = z.object({
  runId: z.string(),
  at: z.number(),
  mode: z.enum(['dry-run', 'execute']),
  outcome: z.enum(['ok', 'refused', 'failed']),
  targetRepo: z.string(),
  canCreateIssues: z.boolean(),
  failureReason: z.string().nullable().optional(),
  refusalReasons: z.array(z.string()),
  agents: z.array(AgentRunSchema),
  pendingManual: z.number(),
  receiptUnknown: z.number(),
  recovered: z.number(),
  issues: z.array(z.object({ number: z.number(), url: z.string() }))
})

const SnapshotSchema = z.object({
  configured: z.boolean(),
  config: ConfigSchema,
  meta: z.object({
    authorization: AuthorizationSchema,
    usage: UsageSchema,
    repo: z.string(),
    sources: z.array(SourceStatusSchema),
    grossThreshold: z.number().nullable(),
    costsKnown: z.boolean(),
    formula: z.string(),
    hostConfigName: z.string()
  }),
  recent: z.object({
    runs: z.array(RunRecordSchema),
    latest: RunRecordSchema.nullable()
  })
})

const CheckSchema = z.object({
  id: z.string().max(MAX_LIST_ITEMS * 20),
  status: z.enum(['ok', 'warn', 'blocked']),
  title: z.string(),
  detail: z.string()
})

const ValidationSchema = z.object({
  ok: z.boolean(),
  checks: z.array(CheckSchema),
  blockers: z.array(CheckSchema),
  warnings: z.array(CheckSchema),
  checkedAt: z.number()
})

const ResultSchema = z.union([
  z.object({
    status: z.literal('ok'),
    snapshot: SnapshotSchema,
    validation: ValidationSchema.optional(),
    run: RunRecordSchema.optional(),
    readOnly: z.boolean().optional()
  }),
  z.object({ status: z.literal('unconfigured') })
])

export function resolveLiveConfigScript(
  env: NodeJS.ProcessEnv = process.env,
  userDataDir?: string
): string | null {
  const override = env[LIVE_SCRIPT_ENV]
  if (override) {
    if (!path.isAbsolute(override)) {
      throw new Error(`auto_evolve_live_config misconfigured: ${LIVE_SCRIPT_ENV} must be absolute`)
    }
    return override
  }
  const center = resolveAutoEvolveCenterConfig(env, userDataDir)
  if (!center) {
    return null
  }
  return path.join(path.dirname(center.scriptPath), 'auto_evolve_live_config.py')
}

export type AutoEvolveLiveInvocation = {
  scriptPath: string
  hostConfigPath: string
  stateDirs: string[]
}

export function resolveLiveInvocation(
  env: NodeJS.ProcessEnv = process.env,
  userDataDir?: string
): AutoEvolveLiveInvocation | null {
  const center = resolveAutoEvolveCenterConfig(env, userDataDir)
  const scriptPath = resolveLiveConfigScript(env, userDataDir)
  if (!scriptPath || !userDataDir) {
    return null
  }
  return {
    scriptPath,
    hostConfigPath: path.join(userDataDir, AUTO_EVOLVE_HOST_CONFIG_FILENAME),
    stateDirs: center?.stateDirs ?? []
  }
}

async function invokeLive(
  invocation: AutoEvolveLiveInvocation,
  request: AutoEvolveLiveRequest
): Promise<AutoEvolveLiveResult> {
  const requestJson = JSON.stringify(request)
  if (Buffer.byteLength(requestJson, 'utf8') > MAX_LIVE_REQUEST_BYTES) {
    throw new Error('auto_evolve_live_config: request too large')
  }
  const args = ['-B', invocation.scriptPath, '--host-config', invocation.hostConfigPath]
  for (const dir of invocation.stateDirs) {
    args.push('--state-dir', dir)
  }
  args.push('--request', requestJson)
  const result = await runProcess({
    program: 'python3',
    args,
    // Each reviewer and GitHub call has its own timeout inside the runner.
    timeoutMs: request.action === 'run' && request.mode === 'execute' ? null : LIVE_TIMEOUT_MS
  })
  if (result.timedOut) {
    throw new Error('auto_evolve_live_config: request timed out')
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim().slice(0, 500)
    throw new Error(
      `auto_evolve_live_config failed (exit ${result.code ?? result.signal ?? 'unknown'})${detail ? `: ${detail}` : ''}`
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(result.stdout)
  } catch {
    throw new Error('auto_evolve_live_config: malformed output')
  }
  const parsed = ResultSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error('auto_evolve_live_config: malformed output')
  }
  return parsed.data as AutoEvolveLiveResult
}

let queue: Promise<unknown> = Promise.resolve()

export function executeAutoEvolveLiveRequest(
  request: AutoEvolveLiveRequest,
  env: NodeJS.ProcessEnv = process.env,
  userDataDir?: string
): Promise<AutoEvolveLiveResult> {
  const run = queue.then(async () => {
    const invocation = resolveLiveInvocation(env, userDataDir)
    if (!invocation) {
      return { status: 'unconfigured' } as const
    }
    return invokeLive(invocation, request)
  })
  // Wait for prior saves, but allow pause while the runner holds its own lock.
  if (request.action === 'run') {
    return run
  }
  queue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}
