import { z } from 'zod'
import { hashCanonical } from '../rpc/orchestration-mutation-receipt'
import { OrchestrationError } from './orchestration-error'
import { BOARD_CONFIG_QUOTAS, BOARD_CONFIG_QUOTAS_V2 } from '../../../shared/orchestration-board-quotas'
import { openEnum } from '../../../shared/zod-salvage'

export { BOARD_CONFIG_QUOTAS, BOARD_CONFIG_QUOTAS_V2 }

/**
 * The fourteen frozen numbers live in `src/shared/orchestration-board-quotas.ts` because the CLI's
 * local `--body-file` pre-read needs the same value; this module keeps re-exporting them so the schema,
 * the Run store and the tests still read one source (`peer-swarm-m0-decisions.md` §4.1).
 */

/**
 * Every quota is a literal rather than a bounded number the server could complete: §4.1 freezes both
 * the field set and its values, and says a missing field makes the record invalid instead of taking a
 * default. A literal refuses a different number instead of replacing it, and `.strict()` refuses an
 * unknown key, so the hash can only ever cover exactly this field set — `hashCanonical` sorts keys
 * but never drops one a client invented.
 */
export const boardConfigQuotasSchema = z
  .object({
    titleMaxBytes: z.literal(BOARD_CONFIG_QUOTAS.titleMaxBytes),
    bodyMaxBytes: z.literal(BOARD_CONFIG_QUOTAS.bodyMaxBytes),
    maxTags: z.literal(BOARD_CONFIG_QUOTAS.maxTags),
    tagMaxBytes: z.literal(BOARD_CONFIG_QUOTAS.tagMaxBytes),
    maxPosts: z.literal(BOARD_CONFIG_QUOTAS.maxPosts),
    maxBodyBytesTotal: z.literal(BOARD_CONFIG_QUOTAS.maxBodyBytesTotal),
    maxAccessRows: z.literal(BOARD_CONFIG_QUOTAS.maxAccessRows),
    maxAccessBytes: z.literal(BOARD_CONFIG_QUOTAS.maxAccessBytes),
    maxAccessRowBytes: z.literal(BOARD_CONFIG_QUOTAS.maxAccessRowBytes),
    maxPostsPerWorkerPerWindow: z.literal(BOARD_CONFIG_QUOTAS.maxPostsPerWorkerPerWindow),
    maxAccessesPerWorkerPerWindow: z.literal(BOARD_CONFIG_QUOTAS.maxAccessesPerWorkerPerWindow),
    rateWindowSeconds: z.literal(BOARD_CONFIG_QUOTAS.rateWindowSeconds),
    listDefaultLimit: z.literal(BOARD_CONFIG_QUOTAS.listDefaultLimit),
    listMaxLimit: z.literal(BOARD_CONFIG_QUOTAS.listMaxLimit)
  })
  .strict()

/** V2 keeps the same fourteen keys and the same per-post/window/list bounds; only cumulative totals move. */
export const boardConfigQuotasV2Schema = z
  .object({
    titleMaxBytes: z.literal(BOARD_CONFIG_QUOTAS_V2.titleMaxBytes),
    bodyMaxBytes: z.literal(BOARD_CONFIG_QUOTAS_V2.bodyMaxBytes),
    maxTags: z.literal(BOARD_CONFIG_QUOTAS_V2.maxTags),
    tagMaxBytes: z.literal(BOARD_CONFIG_QUOTAS_V2.tagMaxBytes),
    maxPosts: z.literal(BOARD_CONFIG_QUOTAS_V2.maxPosts),
    maxBodyBytesTotal: z.literal(BOARD_CONFIG_QUOTAS_V2.maxBodyBytesTotal),
    maxAccessRows: z.literal(BOARD_CONFIG_QUOTAS_V2.maxAccessRows),
    maxAccessBytes: z.literal(BOARD_CONFIG_QUOTAS_V2.maxAccessBytes),
    maxAccessRowBytes: z.literal(BOARD_CONFIG_QUOTAS_V2.maxAccessRowBytes),
    maxPostsPerWorkerPerWindow: z.literal(BOARD_CONFIG_QUOTAS_V2.maxPostsPerWorkerPerWindow),
    maxAccessesPerWorkerPerWindow: z.literal(BOARD_CONFIG_QUOTAS_V2.maxAccessesPerWorkerPerWindow),
    rateWindowSeconds: z.literal(BOARD_CONFIG_QUOTAS_V2.rateWindowSeconds),
    listDefaultLimit: z.literal(BOARD_CONFIG_QUOTAS_V2.listDefaultLimit),
    listMaxLimit: z.literal(BOARD_CONFIG_QUOTAS_V2.listMaxLimit)
  })
  .strict()

export const BOARD_CONFIG_MEMBERSHIP_POLICIES = [
  'fixed_roster_v1',
  'rolling_generation_v1'
] as const

/**
 * The approved Board configuration a start grant carries. `schemaVersion` is part of the record
 * (§4.1), not an envelope: a configuration written under another version is a different record.
 * V1 stays byte-frozen; V2 admits the rolling membership policy and the raised cumulative quotas.
 * Once a `schemaVersion: 2` record is written to SQLite the store is one-way: an older Orca that
 * only knows V1 must refuse the record rather than read it as a different configuration.
 */
export const boardConfigV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    boardEnabled: z.boolean(),
    membershipPolicy: z.literal('fixed_roster_v1'),
    quotas: boardConfigQuotasSchema
  })
  .strict()

export const boardConfigV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    boardEnabled: z.boolean(),
    membershipPolicy: z.enum(BOARD_CONFIG_MEMBERSHIP_POLICIES),
    quotas: boardConfigQuotasV2Schema
  })
  .strict()

export const boardConfigSchema = z.discriminatedUnion('schemaVersion', [
  boardConfigV1Schema,
  boardConfigV2Schema
])

/** RPC read projection only: an unknown future policy degrades to `unknown` instead of rejecting the reply. */
export const boardConfigMembershipPolicyReadSchema = openEnum(
  [...BOARD_CONFIG_MEMBERSHIP_POLICIES, 'unknown'] as const,
  'unknown'
)

export type BoardConfigV1 = z.infer<typeof boardConfigV1Schema>
export type BoardConfigV2 = z.infer<typeof boardConfigV2Schema>
export type BoardConfig = BoardConfigV1 | BoardConfigV2
export type BoardConfigQuotas = BoardConfig['quotas']

/**
 * The one hash definition for a configuration. §4.1 forbids a second canonicalizer, so this is
 * `hashCanonical` and nothing else: key order in the submitted JSON cannot change the hash, and an
 * unknown key cannot survive to be hashed because the schema is strict.
 */
export function boardConfigHashOf(config: BoardConfig): string {
  return hashCanonical(config)
}

/** The two grant fields as the record carries them: both absent, or both present and consistent. */
export type BoardConfigRecordFields = {
  boardConfig?: BoardConfig | null
  boardConfigHash?: string | null
}

export type BoardConfigPair = { config: BoardConfig; configHash: string }

export type BoardConfigPairProblem = {
  /** The field a reader should look at: the absent half, or the hash when the two disagree. */
  field: 'boardConfig' | 'boardConfigHash'
  message: string
}

function present<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined
}

/**
 * Why this pair is unusable, or `undefined` when it is absent-or-consistent.
 *
 * Separate from the throwing form because `startGrantSchema.superRefine` must report the same rule as
 * a zod issue (a submitted record is refused field-by-field), while a record already read from the
 * database needs the record-level refusal below.
 */
export function boardConfigPairProblem(
  record: BoardConfigRecordFields
): BoardConfigPairProblem | undefined {
  const hasConfig = present(record.boardConfig)
  const hasHash = present(record.boardConfigHash)
  if (!hasConfig && !hasHash) {
    return undefined
  }
  if (!hasConfig) {
    return { field: 'boardConfig', message: 'boardConfigHash is present without boardConfig' }
  }
  if (!hasHash) {
    return { field: 'boardConfigHash', message: 'boardConfig is present without boardConfigHash' }
  }
  const parsed = boardConfigSchema.safeParse(record.boardConfig)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return {
      field: 'boardConfigHash',
      message: `boardConfig does not match the approved shape (${
        issue?.path.join('.') || 'root'
      }: ${issue?.message ?? 'shape'})`
    }
  }
  if (boardConfigHashOf(parsed.data) !== record.boardConfigHash) {
    return { field: 'boardConfigHash', message: 'boardConfigHash is not the hash of boardConfig' }
  }
  return undefined
}

/** A grant's Board fields that no reader may treat as "no configuration". */
export function invalidBoardConfigRecord(grantId: string, reason: string): never {
  throw new OrchestrationError(
    'start_grant_board_config_invalid',
    `Start grant ${grantId} has an unreadable Board configuration (${reason}); it cannot be read as "no Board configuration".`,
    { grantId }
  )
}

/**
 * Read the pair as a unit: absent means "not a peer grant", anything else must be self-consistent.
 *
 * A one-sided pair, an unparseable configuration and a hash that is not the hash of its own
 * configuration are all `start_grant_board_config_invalid` — the same record-level refusal as
 * `start_grant_invalid_record`, never a silent downgrade to Board OFF.
 */
export function assertBoardConfigPair(
  record: BoardConfigRecordFields,
  grantId: string
): BoardConfigPair | undefined {
  const problem = boardConfigPairProblem(record)
  if (problem) {
    return invalidBoardConfigRecord(grantId, problem.message)
  }
  if (!present(record.boardConfig) || !present(record.boardConfigHash)) {
    return undefined
  }
  return { config: record.boardConfig, configHash: record.boardConfigHash }
}

/**
 * The refusal a Board-ON peer request must raise for a grant that carries no configuration (§4.3).
 *
 * Reachable from nothing today: `runCreateGranted` takes no client Board parameter — the server
 * derives the configuration from the grant (§4.2) — so a historical grant simply yields an ordinary,
 * Board-off Run. It becomes reachable when a peer launch path accepts an explicit "this Run needs a
 * Board" intent, and that path must call this instead of defaulting a configuration into existence.
 */
export function requireGrantBoardConfig(grantId: string): never {
  throw new OrchestrationError(
    'start_grant_board_config_required',
    `Start grant ${grantId} carries no Board configuration; a Board-enabled Run needs one approved with the grant.`,
    { grantId }
  )
}
