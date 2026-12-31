import { z } from 'zod'

export type ComputeProviderId = string

export type ComputeSessionState =
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'zombie'
  | 'error'

export type ComputeJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'stopped'

export type ComputeProviderCapabilities = {
  id: ComputeProviderId
  displayName: string
  tiers: { id: string; label: string; accelerator?: string }[]
  storageMode: 'copy' | 'shared_fs'
  supports: {
    jobs: boolean
    shell: boolean
    portForward: boolean
    quota: boolean
  }
}

export type ComputeSession = {
  /** Platform-unified id: `${provider}:${providerSessionId}`. */
  id: string
  provider: ComputeProviderId
  /** Provider-authoritative session name (e.g. the `name` field of `up --json`). */
  providerSessionId: string
  tier: string
  state: ComputeSessionState
  createdAt: string
  lastActivityAt?: string
  keepAlive?: boolean
  owner?: {
    worktreeId?: string
    runId?: string
    taskId?: string
    hostId?: string
  }
  providerMeta?: Record<string, unknown>
}

export type ComputeJob = {
  id: string
  sessionId: string
  provider: ComputeProviderId
  command: string
  status: ComputeJobStatus
  exitCode?: number | null
  startedAt?: string
  finishedAt?: string
  logPath?: string
}

export type ComputeQuota = {
  provider: ComputeProviderId
  unit: string
  remaining?: number | null
  used?: number | null
  limit?: number | null
  updatedAt: string
}

export type ComputeGuardrails = {
  allowedTiers?: string[]
  maxConcurrentSessions?: number
  autoStopIdleMinutes?: number
  budgetLimit?: { unit: string; maxAmount: number }
}

export type ComputeProviderTransportKind = 'oneshot' | 'stdio-rpc'

/** `provider.json` manifest at the root of `~/.orca/compute/providers/<id>/`. */
export const computeProviderManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'provider id must be lowercase alphanumeric/dash'),
  displayName: z.string().min(1),
  version: z.string().optional(),
  transport: z.enum(['oneshot', 'stdio-rpc']),
  /** argv prefix for one-shot calls; `{action}` is appended before `--json`. */
  command: z.array(z.string().min(1)).min(1),
  /** argv prefix for the persistent stdio-rpc worker (`--serve` mode). */
  serveCommand: z.array(z.string().min(1)).min(1).optional(),
  idleShutdownSeconds: z.number().int().positive().optional(),
  capabilities: z
    .object({
      tiers: z.array(z.object({ id: z.string(), label: z.string(), accelerator: z.string().optional() })),
      storageMode: z.enum(['copy', 'shared_fs']),
      supports: z.object({
        jobs: z.boolean(),
        shell: z.boolean(),
        portForward: z.boolean(),
        quota: z.boolean()
      })
    })
    .optional()
})

export type ComputeProviderManifest = z.infer<typeof computeProviderManifestSchema>

export type ComputeAction =
  | 'capabilities'
  | 'doctor'
  | 'auth'
  | 'up'
  | 'list'
  | 'down'
  | 'sync'
  | 'run'
  | 'job'
  | 'pull'
  | 'quota'

/**
 * Unified error codes. `authRequired` and `SERVICE_DISABLED` are first-class
 * because agents must branch on them without parsing prose: `authRequired`
 * means run `auth login`; `SERVICE_DISABLED` means the provider's upstream API
 * is not enabled and the message carries the remediation.
 */
export type ComputeErrorCode =
  | 'PROVIDER_NOT_FOUND'
  | 'PROVIDER_INVALID'
  | 'PROVIDER_UNAVAILABLE'
  | 'ACTION_NOT_SUPPORTED'
  | 'AUTH_REQUIRED'
  | 'SERVICE_DISABLED'
  | 'GUARDRAIL_VIOLATION'
  | 'OWNERSHIP_CONFLICT'
  | 'TIMEOUT'
  | 'OUTPUT_TRUNCATED'
  | 'UPSTREAM_ERROR'
  | 'INVALID_RESPONSE'
  | 'INTERNAL'

export type ComputeErrorDetail = {
  code: ComputeErrorCode
  message: string
  retryable?: boolean
  authRequired?: boolean
  /** e.g. the GCP console link or command that clears SERVICE_DISABLED. */
  remediation?: string
}

export type ComputeProviderResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: ComputeErrorDetail }

/** Options every action accepts; `providerOptions` is the per-provider escape hatch. */
export type ComputeActionParams = {
  provider?: ComputeProviderId
  providerOptions?: Record<string, unknown>
  [key: string]: unknown
}

export class ComputeServiceError extends Error {
  constructor(readonly detail: ComputeErrorDetail) {
    super(detail.message)
    this.name = 'ComputeServiceError'
  }
}

/** Renderer-facing `compute:invoke` surface: one channel, explicit method allowlist. */
export const COMPUTE_INVOKE_ACTION_METHODS = [
  'capabilities',
  'doctor',
  'auth',
  'up',
  'list',
  'down',
  'sync',
  'run',
  'job',
  'pull',
  'quota'
] as const

export type ComputeInvokeMethod =
  | (typeof COMPUTE_INVOKE_ACTION_METHODS)[number]
  | 'providers'
  | 'ownership'
  | 'guardrails.get'
  | 'guardrails.set'

export type ComputeInvokeRequest = {
  method: ComputeInvokeMethod
  params?: ComputeActionParams
}

export type ComputeInvokeResponse =
  | { ok: true; result: unknown }
  | {
      ok: false
      error: { code: string; message: string; remediation?: string; authRequired?: boolean }
    }
