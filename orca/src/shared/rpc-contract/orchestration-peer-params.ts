import { z } from 'zod'
import { isRuntimePathAbsolute } from '../cross-platform-path'
import { PEER_TRIAL_LIST_MAX_LIMIT, PEER_TRIAL_SCHEMA_VERSION } from '../peer-trial'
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

/**
 * `peer-trial-v1`: the fixed plan the scheduler receives and the only thing the plan hash covers.
 * Every field is explicit because a default invented here would be budget or deadline nobody
 * approved.
 */
export const PeerTrialPlanSchema = z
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
    budget: z
      .object({
        maxSubmissions: z.number().int().min(1).max(100_000),
        maxCostUnits: z.number().int().min(0).max(1_000_000_000).optional()
      })
      .strict(),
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
