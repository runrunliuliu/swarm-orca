import path from 'node:path'
import { z } from 'zod'
import { runProcess } from '../../shared/child-process/run-process'
import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot
} from '../../shared/auto-evolve-center-types'

// The decision center is configured entirely by trusted environment: the main
// process owns the script path and state dirs, so a renderer can never point
// the app at an arbitrary script or ledger.
const SCRIPT_ENV = 'ORCA_AUTO_EVOLVE_CENTER'
const STATE_DIRS_ENV = 'ORCA_AUTO_EVOLVE_STATE_DIRS'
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
  })
])

export type AutoEvolveCenterConfig = {
  scriptPath: string
  stateDirs: string[]
}

function isNonEmptyString(value: unknown, max = MAX_TEXT_CHARS): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

/** Returns null when the feature is not configured; throws on a malformed one. */
export function resolveAutoEvolveCenterConfig(
  env: NodeJS.ProcessEnv = process.env
): AutoEvolveCenterConfig | null {
  const scriptPath = env[SCRIPT_ENV]
  const stateDirsRaw = env[STATE_DIRS_ENV]
  if (!scriptPath && !stateDirsRaw) {
    return null
  }
  const stateDirs = (stateDirsRaw ?? '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0)
  if (
    !isNonEmptyString(scriptPath, 4096) ||
    !path.isAbsolute(scriptPath) ||
    stateDirs.length === 0 ||
    stateDirs.some((dir) => !path.isAbsolute(dir))
  ) {
    throw new Error(
      `auto_evolve_center misconfigured: ${SCRIPT_ENV} must be an absolute script path and ` +
        `${STATE_DIRS_ENV} absolute ${path.delimiter}-separated state directories`
    )
  }
  return { scriptPath, stateDirs: [...new Set(stateDirs)] }
}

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
  reversibility: z.string()
})

const AutoEvolveItemSchema = z.object({
  id: z.string(),
  repo: z.string(),
  issue: z.number(),
  title: z.string(),
  state: z.string(),
  kind: z.enum(['decision', 'review', 'notification']),
  reason: z.string(),
  head: z.string(),
  verificationCommand: z.string().optional(),
  baselineOk: z.boolean(),
  authorizationOk: z.boolean(),
  budgetOk: z.boolean(),
  decision: AutoEvolveDecisionSchema.optional()
})

const AutoEvolveRunSchema = z.object({
  repo: z.string(),
  startsUsed: z.number(),
  maxStarts: z.number(),
  deadlineAt: z.number(),
  paused: z.boolean()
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

const AutoEvolveCenterSnapshotSchema = z.object({
  runs: z.array(AutoEvolveRunSchema),
  items: z.array(AutoEvolveItemSchema),
  policies: z.array(AutoEvolvePolicySchema)
})

function parseSnapshot(value: unknown): AutoEvolveCenterSnapshot | null {
  const parsed = AutoEvolveCenterSnapshotSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

async function invokeCenter(
  config: AutoEvolveCenterConfig,
  request: AutoEvolveCenterRequest
): Promise<AutoEvolveCenterResult> {
  const requestJson = JSON.stringify(request)
  if (Buffer.byteLength(requestJson, 'utf8') > MAX_REQUEST_BYTES) {
    throw new Error('auto_evolve_center: request too large')
  }
  const args = ['-B', config.scriptPath]
  for (const dir of config.stateDirs) {
    args.push('--state-dir', dir)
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
  env: NodeJS.ProcessEnv = process.env
): Promise<AutoEvolveCenterResult> {
  const run = queue.then(async () => {
    const config = resolveAutoEvolveCenterConfig(env)
    if (!config) {
      return { status: 'unconfigured' } as const
    }
    return invokeCenter(config, request)
  })
  queue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}
