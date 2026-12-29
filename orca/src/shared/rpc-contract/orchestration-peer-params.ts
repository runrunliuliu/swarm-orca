import { z } from 'zod'
import { isRuntimePathAbsolute } from '../cross-platform-path'
import {
  PEER_TRIAL_LIST_MAX_LIMIT,
  PEER_TRIAL_MEMBER_ROLES,
  PEER_TRIAL_PLAN_V2_SCHEMA_VERSION,
  PEER_TRIAL_SCHEMA_VERSION
} from '../peer-trial'
import { PeerTrialRuntimeSchema } from '../peer-trial-runtime-schema'

/**
 * The `orchestration.peerLaunch` / `peerList` / `peerStatus` / `peerStop` request envelopes (M0 §8.1).
 *
 * Both objects are strict: an unknown member is not stripped and ignored, because a caller that
 * sent `token` or a terminal handle must learn that the bridge has no such field rather than have it
 * silently dropped. `peerLaunch` carries no credential by construction — there is nowhere to put
 * one.
 */
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase sha256 hex digest')

const GitSha = z.string().regex(/^[0-9a-f]{40}$/, 'expected a full 40-character git commit sha')

const AbsolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => isRuntimePathAbsolute(value),
    'expected an absolute path on the execution host'
  )

export const PeerTrialRefSchema = z.object({ path: AbsolutePath, sha256: Sha256Hex }).strict()

const IsoInstant = z.iso.datetime({ offset: true })

export const PeerTrialPlanMemberSchema = z
  .object({
    memberId: z.string().min(1).max(128),
    group: z.string().min(1).max(128),
    order: z.number().int().min(0).max(63),
    grantRef: PeerTrialRefSchema
  })
  .strict()

/** Plan v2 member: `role` is optional and never defaulted into the hashed document. */
export const PeerTrialPlanMemberV2Schema = z
  .object({
    memberId: z.string().min(1).max(128),
    group: z.string().min(1).max(128),
    order: z.number().int().min(0).max(63),
    grantRef: PeerTrialRefSchema,
    role: z.enum(PEER_TRIAL_MEMBER_ROLES).optional()
  })
  .strict()

const PeerTrialPlanBudgetV1Schema = z
  .object({
    maxSubmissions: z.number().int().min(1).max(100_000),
    maxCostUnits: z.number().int().min(0).max(1_000_000_000).optional()
  })
  .strict()

/**
 * `maxTokens` is the cumulative token cap for long-horizon generations; `maxCostUnits` remains the
 * provider-agnostic cost-unit cap. They are deliberately distinct names with distinct semantics.
 */
const PeerTrialPlanBudgetV2Schema = z
  .object({
    maxSubmissions: z.number().int().min(1).max(100_000),
    maxCostUnits: z.number().int().min(0).max(1_000_000_000).optional(),
    maxTokens: z.number().int().min(0).max(1_000_000_000).optional()
  })
  .strict()

const PeerTrialLifecycleSchema = z
  .object({
    mode: z.literal('rolling_generation'),
    perGenerationDurationMs: z.number().int().min(1_000).max(604_800_000),
    maxGenerationsPerSlot: z.number().int().min(1).max(1_000),
    retireGraceMs: z.number().int().min(0).max(3_600_000),
    respawnCooldownMs: z.number().int().min(0).max(600_000),
    silenceTimeoutMs: z.number().int().min(1_000).max(604_800_000),
    coldStartContextMaxBytes: z.number().int().min(1_024).max(1_048_576)
  })
  .strict()

const PeerTrialIntegrationDisabledSchema = z.object({ enabled: z.literal(false) }).strict()

const PeerTrialIntegrationForgejoSchema = z
  .object({
    apiUrl: z.url(),
    repository: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/)
  })
  .strict()

const PeerTrialIntegrationEnabledSchema = z
  .object({
    enabled: z.literal(true),
    remoteUrl: z.string().min(1).max(4096),
    mainBranch: z.string().min(1).max(256),
    branchPrefix: z.string().min(1).max(256),
    verifyCommand: z.array(z.string().min(1).max(4096)).min(1).max(64),
    verifyTimeoutMs: z.number().int().min(1).max(3_600_000),
    verifyLimits: z
      .object({
        cpuSeconds: z.number().int().min(0).max(86_400),
        memoryBytes: z.number().int().min(0).max(1_099_511_627_776)
      })
      .strict(),
    mergeStrategy: z.literal('rebase_ff_only'),
    maxQueueDepth: z.number().int().min(1).max(1024),
    forgejo: PeerTrialIntegrationForgejoSchema.optional()
  })
  .strict()

/**
 * Plan v2 multi-host extensions (multi-host-scaling §4, #662 / C0). Every field is optional
 * and absent means single-machine; the cross-field rules mirror `swarm/peer_swarm/plan.py`
 * fail-closed, including the literal-authority URL check (`https:///path` must not normalize
 * into a host the way `new URL` would on its own).
 */
const LiteralAuthorityUrl = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s]/

function urlWithSchemes(value: string, schemes: readonly string[]): boolean {
  if (!LiteralAuthorityUrl.test(value) || /\s/.test(value)) {
    return false
  }
  try {
    const url = new URL(value)
    return schemes.includes(url.protocol.slice(0, -1)) && url.hostname.length > 0
  } catch {
    return false
  }
}

const HttpUrl = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => urlWithSchemes(value, ['https', 'http']), 'expected an http(s) URL')

const PeerTrialBoardRemoteSchema = z
  .object({
    endpoint: HttpUrl,
    tokenFile: AbsolutePath,
    focusScopes: z.array(z.string().min(1).max(4096)).max(64).optional(),
    snapshotMaxBytes: z.number().int().min(1024).max(1_048_576).optional()
  })
  .strict()

const PeerTrialBoardV2Schema = z
  .object({
    enabled: z.boolean(),
    backend: z.enum(['local_orca', 'remote_http']).optional(),
    remote: PeerTrialBoardRemoteSchema.optional()
  })
  .strict()
  .superRefine((board, ctx) => {
    const backend = board.backend ?? 'local_orca'
    if (backend !== 'remote_http' && board.remote !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'board.remote requires board.backend "remote_http"',
        path: ['remote']
      })
    }
    if (backend === 'remote_http' && board.remote === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'board.backend "remote_http" requires board.remote',
        path: ['remote']
      })
    }
  })

const PeerTrialMergeTrainSchema = z
  .object({
    batchSize: z.number().int().min(1).max(64),
    maxSpeculativeBatches: z.number().int().min(0).max(16),
    verifierConcurrency: z.number().int().min(1).max(64)
  })
  .strict()

const PeerTrialIntegrationV2EnabledSchema = PeerTrialIntegrationEnabledSchema.extend({
  mode: z.enum(['local', 'external']).optional(),
  mergeTrain: PeerTrialMergeTrainSchema.optional()
}).strict()

const PeerTrialIntegrationV2Schema = z
  .discriminatedUnion('enabled', [
    PeerTrialIntegrationDisabledSchema,
    PeerTrialIntegrationV2EnabledSchema
  ])
  .superRefine((integration, ctx) => {
    if (
      integration.enabled === true &&
      integration.mode === 'external' &&
      !urlWithSchemes(integration.remoteUrl, ['https', 'http', 'ssh', 'git'])
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'integration.mode "external" requires a git remote URL',
        path: ['remoteUrl']
      })
    }
  })

const PeerTrialClusterSchema = z
  .object({
    enabled: z.boolean(),
    controlPlaneUrl: HttpUrl.optional(),
    nodeId: z.string().min(1).max(128).optional(),
    nodeTokenFile: AbsolutePath.optional(),
    modelProxyUrl: HttpUrl.optional(),
    disableLocalQuotaRouting: z.boolean().optional()
  })
  .strict()
  .superRefine((cluster, ctx) => {
    if (
      cluster.enabled === true &&
      cluster.modelProxyUrl !== undefined &&
      cluster.disableLocalQuotaRouting !== true
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'cluster.modelProxyUrl requires disableLocalQuotaRouting: true',
        path: ['disableLocalQuotaRouting']
      })
    }
  })

/**
 * `peer-trial-v1`: the fixed plan the scheduler receives and the only thing the plan hash covers.
 * Every field is explicit because a default invented here would be budget or deadline nobody
 * approved.
 */
export const PeerTrialPlanV1Schema = z
  .object({
    schemaVersion: z.literal(PEER_TRIAL_SCHEMA_VERSION),
    trialId: z.string().min(1).max(128),
    task: z.object({ prompt: z.string().min(1).max(65_536), promptSha256: Sha256Hex }).strict(),
    runtime: PeerTrialRuntimeSchema,
    baseline: z.object({ repo: AbsolutePath, baseSha: GitSha, scaffoldSha: GitSha }).strict(),
    members: z.array(PeerTrialPlanMemberSchema).min(1).max(64),
    limits: z
      .object({
        maxWorkers: z.number().int().min(1).max(64),
        controllerLimit: z.number().int().min(1).max(64),
        launchSkewMs: z.number().int().min(0).max(86_400_000),
        startupTimeoutMs: z.number().int().min(1_000).max(3_600_000),
        perWorkerDurationMs: z.number().int().min(1_000).max(604_800_000),
        trialDeadlineAt: IsoInstant,
        stopGraceMs: z.number().int().min(0).max(600_000),
        evaluatorDrainMs: z.number().int().min(0).max(600_000)
      })
      .strict(),
    budget: PeerTrialPlanBudgetV1Schema,
    board: z.object({ enabled: z.boolean() }).strict(),
    evaluator: z
      .object({
        adapter: z.string().min(1).max(64),
        version: z.number().int().min(1).max(1000),
        configSha256: Sha256Hex
      })
      .strict()
      .nullable(),
    // The tie-break order is frozen by M0; a plan that declares another one declares another rule.
    selection: z
      .object({
        direction: z.enum(['minimize', 'maximize']),
        tieBreak: z.tuple([z.literal('earliestAccepted'), z.literal('candidateSha256')])
      })
      .strict()
  })
  .strict()

/** `peer-trial-v2`: same frozen fields plus `lifecycle`, `integration`, roles, `maxTokens`,
 * and the optional multi-host sections `board.backend`/`board.remote`, `integration.mode`/
 * `mergeTrain`, `cluster` (#662 / C0 — absent means single-machine). */
export const PeerTrialPlanV2Schema = PeerTrialPlanV1Schema.extend({
  schemaVersion: z.literal(PEER_TRIAL_PLAN_V2_SCHEMA_VERSION),
  members: z.array(PeerTrialPlanMemberV2Schema).min(1).max(64),
  budget: PeerTrialPlanBudgetV2Schema,
  board: PeerTrialBoardV2Schema,
  lifecycle: PeerTrialLifecycleSchema,
  integration: PeerTrialIntegrationV2Schema.optional(),
  cluster: PeerTrialClusterSchema.optional()
})

export const PeerTrialPlanSchema = z.discriminatedUnion('schemaVersion', [
  PeerTrialPlanV1Schema,
  PeerTrialPlanV2Schema
])

/**
 * The dispatcher must hand the raw params through untouched: these handlers read their own envelope
 * so an unknown schema version or unknown member is refused with `peer_schema_unsupported` instead
 * of the dispatcher's generic parse error. `params: null` would discard the request entirely.
 */
export const PeerBridgeRawParams = z.unknown()

export const PeerLaunchParams = z
  .object({
    schemaVersion: z.literal(PEER_TRIAL_SCHEMA_VERSION),
    plan: PeerTrialPlanSchema,
    planSha256: Sha256Hex,
    workingDir: AbsolutePath,
    archiveDir: AbsolutePath,
    authorization: z.object({ refs: z.array(PeerTrialRefSchema).min(1).max(16) }).strict(),
    idempotencyKey: z.string().min(8).max(200)
  })
  .strict()

export const PeerStatusParams = z
  .object({
    schemaVersion: z.literal(PEER_TRIAL_SCHEMA_VERSION),
    launchId: z.string().min(1).max(64)
  })
  .strict()

export const PeerListParams = z
  .object({
    schemaVersion: z.literal(PEER_TRIAL_SCHEMA_VERSION),
    limit: z.number().int().min(1).max(PEER_TRIAL_LIST_MAX_LIMIT).optional(),
    cursor: z.string().min(1).max(512).optional()
  })
  .strict()

export const PeerStopParams = z
  .object({
    schemaVersion: z.literal(PEER_TRIAL_SCHEMA_VERSION),
    launchId: z.string().min(1).max(64),
    reason: z.string().min(1).max(4000),
    idempotencyKey: z.string().min(8).max(200)
  })
  .strict()

export const PEER_LAUNCH_KEYS = [
  'schemaVersion',
  'plan',
  'planSha256',
  'workingDir',
  'archiveDir',
  'authorization',
  'idempotencyKey'
] as const

export const PEER_STATUS_KEYS = ['schemaVersion', 'launchId'] as const

export const PEER_LIST_KEYS = ['schemaVersion', 'limit', 'cursor'] as const

export const PEER_STOP_KEYS = ['schemaVersion', 'launchId', 'reason', 'idempotencyKey'] as const
