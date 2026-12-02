import { z } from 'zod'
import { hashCanonical } from '../rpc/orchestration-mutation-receipt'
import { OrchestrationError } from './orchestration-error'

/**
 * The fourteen numbers the M0 record freezes for an approved Board configuration
 * (`peer-swarm-m0-decisions.md` §4.1). Exported once so the schema, the Run store and the tests read
 * the same set: a second copy of a quota is how the enforced number and the documented one drift.
 */
export const BOARD_CONFIG_QUOTAS = {
  titleMaxBytes: 200,
  bodyMaxBytes: 32_768,
  maxTags: 8,
  tagMaxBytes: 32,
  maxPosts: 4_096,
  maxBodyBytesTotal: 134_217_728,
  maxAccessRows: 100_000,
  maxAccessBytes: 67_108_864,
  maxAccessRowBytes: 16_384,
  maxPostsPerWorkerPerWindow: 10,
  maxAccessesPerWorkerPerWindow: 120,
  rateWindowSeconds: 60,
  listDefaultLimit: 50,
  listMaxLimit: 200
} as const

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

/**
 * The approved Board configuration a start grant carries. `schemaVersion` is part of the record
 * (§4.1), not an envelope: a configuration written under another version is a different record.
 */
export const boardConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    boardEnabled: z.boolean(),
    membershipPolicy: z.literal('fixed_roster_v1'),
    quotas: boardConfigQuotasSchema
  })
  .strict()

export type BoardConfig = z.infer<typeof boardConfigSchema>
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
