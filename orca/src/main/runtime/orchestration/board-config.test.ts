import { describe, expect, it } from 'vitest'
import { hashCanonical } from '../rpc/orchestration-mutation-receipt'
import {
  assertBoardConfigPair,
  BOARD_CONFIG_QUOTAS,
  BOARD_CONFIG_QUOTAS_V2,
  boardConfigHashOf,
  boardConfigPairProblem,
  boardConfigMembershipPolicyReadSchema,
  boardConfigQuotasSchema,
  boardConfigQuotasV2Schema,
  boardConfigSchema,
  boardConfigV2Schema,
  requireGrantBoardConfig,
  type BoardConfig,
  type BoardConfigV1,
  type BoardConfigV2
} from './board-config'

const GRANT = '2f6f2b0e-3a4c-4b6f-9a9f-1f0f9c3f5d21'

function config(overrides: Partial<BoardConfigV1> = {}): BoardConfig {
  const base: BoardConfigV1 = {
    schemaVersion: 1,
    boardEnabled: true,
    membershipPolicy: 'fixed_roster_v1',
    quotas: { ...BOARD_CONFIG_QUOTAS }
  }
  return { ...base, ...overrides }
}

function configV2(overrides: Partial<BoardConfigV2> = {}): BoardConfig {
  const base: BoardConfigV2 = {
    schemaVersion: 2,
    boardEnabled: true,
    membershipPolicy: 'rolling_generation_v1',
    quotas: { ...BOARD_CONFIG_QUOTAS_V2 }
  }
  return { ...base, ...overrides }
}

function issuePaths(input: unknown): string[] {
  const parsed = boardConfigSchema.safeParse(input)
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join('.'))
}

/** Whether the record is refused at (or inside) `field`, without pinning zod's exact leaf path. */
function rejectedAt(input: unknown, field: string): boolean {
  return issuePaths(input).some((path) => path === field || path.startsWith(`${field}.`))
}

function expectRefusal(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    expect(error).toMatchObject({ code })
    return
  }
  throw new Error(`expected a ${code} refusal`)
}

describe('board configuration record', () => {
  it('accepts exactly the frozen §4.1 configuration', () => {
    const parsed = boardConfigSchema.parse(config())
    expect(parsed).toEqual(config())
    expect(parsed.quotas).toEqual(BOARD_CONFIG_QUOTAS)
    // The record's fourteen numbers, spelled out: a value that moves here is a §4.1 change.
    expect(parsed.quotas).toEqual({
      titleMaxBytes: 200,
      bodyMaxBytes: 32768,
      maxTags: 8,
      tagMaxBytes: 32,
      maxPosts: 4096,
      maxBodyBytesTotal: 134217728,
      maxAccessRows: 100000,
      maxAccessBytes: 67108864,
      maxAccessRowBytes: 16384,
      maxPostsPerWorkerPerWindow: 10,
      maxAccessesPerWorkerPerWindow: 120,
      rateWindowSeconds: 60,
      listDefaultLimit: 50,
      listMaxLimit: 200
    })
  })

  it('keeps the constant set and the schema in one place', () => {
    const keys = Object.keys(BOARD_CONFIG_QUOTAS)
    expect(keys).toHaveLength(14)
    expect(Object.keys(boardConfigQuotasSchema.parse({ ...BOARD_CONFIG_QUOTAS })).sort()).toEqual(
      [...keys].sort()
    )
  })

  it('requires every quota: a missing field is invalid, never defaulted', () => {
    for (const key of Object.keys(BOARD_CONFIG_QUOTAS)) {
      const quotas: Record<string, number> = { ...BOARD_CONFIG_QUOTAS }
      delete quotas[key]
      expect(rejectedAt(config({ quotas: quotas as BoardConfigV1['quotas'] }), 'quotas'), key).toBe(
        true
      )
    }
    expect(rejectedAt(config({ quotas: {} as BoardConfigV1['quotas'] }), 'quotas')).toBe(true)
  })

  it('refuses a different number instead of filling in a standard one', () => {
    for (const key of Object.keys(BOARD_CONFIG_QUOTAS) as (keyof typeof BOARD_CONFIG_QUOTAS)[]) {
      const quotas = { ...BOARD_CONFIG_QUOTAS, [key]: BOARD_CONFIG_QUOTAS[key] + 1 }
      expect(rejectedAt(config({ quotas }), `quotas.${key}`), key).toBe(true)
    }
  })

  it('refuses an unknown key at both levels, so the hash can only cover the frozen field set', () => {
    expect(issuePaths({ ...config(), extra: true })).toContain('')
    expect(
      rejectedAt(config({ quotas: { ...BOARD_CONFIG_QUOTAS, extra: 1 } as never }), 'quotas')
    ).toBe(true)
  })

  it('pins the version and the membership policy to their frozen literals', () => {
    expect(boardConfigV2Schema.parse(configV2())).toEqual(configV2())
    // V2 admits both frozen policies; V1 still refuses the rolling one.
    expect(boardConfigV2Schema.safeParse({ ...configV2(), membershipPolicy: 'fixed_roster_v1' }).success).toBe(true)
    expect(boardConfigV2Schema.safeParse({ ...configV2(), membershipPolicy: 'dynamic_v1' as never }).success).toBe(false)
    expect(boardConfigSchema.safeParse({ ...config(), membershipPolicy: 'rolling_generation_v1' as never }).success).toBe(false)
    // A v1 record cannot be relabelled v2 (its quotas are the v1 literals), and an unknown
    // version matches no arm at all.
    expect(boardConfigSchema.safeParse(config({ schemaVersion: 2 as never })).success).toBe(false)
    expect(boardConfigSchema.safeParse(config({ schemaVersion: 0 as never })).success).toBe(false)
    expect(
      rejectedAt(config({ membershipPolicy: 'dynamic_v1' as never }), 'membershipPolicy')
    ).toBe(true)
    expect(rejectedAt(config({ boardEnabled: 'yes' as never }), 'boardEnabled')).toBe(true)
  })

  it('accepts v2 cumulative quotas above the v1 frozen envelope', () => {
    const v2 = boardConfigV2Schema.parse(configV2())
    expect(v2.quotas.maxPosts).toBe(BOARD_CONFIG_QUOTAS_V2.maxPosts)
    expect(v2.quotas.maxPosts).toBeGreaterThan(BOARD_CONFIG_QUOTAS.maxPosts)
    expect(v2.quotas.maxAccessRows).toBeGreaterThan(BOARD_CONFIG_QUOTAS.maxAccessRows)
    expect(v2.quotas.maxAccessBytes).toBeGreaterThan(BOARD_CONFIG_QUOTAS.maxAccessBytes)
    // Only the Run-cumulative totals move; the ten per-post/window/list bounds stay v1 literals.
    for (const field of [
      'titleMaxBytes',
      'bodyMaxBytes',
      'maxTags',
      'tagMaxBytes',
      'maxAccessRowBytes',
      'maxPostsPerWorkerPerWindow',
      'maxAccessesPerWorkerPerWindow',
      'rateWindowSeconds',
      'listDefaultLimit',
      'listMaxLimit'
    ] as const) {
      expect(v2.quotas[field]).toBe(BOARD_CONFIG_QUOTAS[field])
    }
    expect(v2.quotas.maxBodyBytesTotal).toBe(BOARD_CONFIG_QUOTAS_V2.maxBodyBytesTotal)
    expect(v2.quotas.maxBodyBytesTotal).toBeGreaterThan(BOARD_CONFIG_QUOTAS.maxBodyBytesTotal)
    expect(boardConfigQuotasV2Schema.parse(v2.quotas)).toEqual(v2.quotas)
  })

  it('degrades an unknown membership policy to "unknown" only on the read projection', () => {
    expect(boardConfigMembershipPolicyReadSchema.parse('fixed_roster_v1')).toBe('fixed_roster_v1')
    expect(boardConfigMembershipPolicyReadSchema.parse('rolling_generation_v1')).toBe(
      'rolling_generation_v1'
    )
    expect(boardConfigMembershipPolicyReadSchema.parse('policy_from_the_future')).toBe('unknown')
    // The write/approval schema is still closed: the same value is refused there.
    expect(
      boardConfigV2Schema.safeParse({ ...configV2(), membershipPolicy: 'policy_from_the_future' as never })
        .success
    ).toBe(false)
  })

  it('keeps v1 and v2 member boards distinguishable without mutating submitted bytes', () => {
    const v1 = config()
    const v2 = configV2()
    expect(boardConfigSchema.parse(v1)).toEqual(v1)
    expect(boardConfigV2Schema.parse(v2)).toEqual(v2)
    expect(hashCanonical(v1)).not.toBe(hashCanonical(v2))
  })

  it('accepts a Board-OFF peer configuration: "off" is a configuration, not a missing field', () => {
    expect(boardConfigSchema.parse(config({ boardEnabled: false })).boardEnabled).toBe(false)
  })

  it('hashes with hashCanonical and nothing else', () => {
    const record = config()
    expect(boardConfigHashOf(record)).toBe(hashCanonical(record))
    // Key order is canonicalised, so a resubmission in another order is the same approval.
    const reordered = {
      quotas: { ...BOARD_CONFIG_QUOTAS },
      membershipPolicy: 'fixed_roster_v1' as const,
      boardEnabled: true,
      schemaVersion: 1 as const
    }
    expect(boardConfigHashOf(reordered)).toBe(boardConfigHashOf(record))
    expect(boardConfigHashOf(config({ boardEnabled: false }))).not.toBe(boardConfigHashOf(record))
  })
})

describe('grant configuration pair', () => {
  const hash = boardConfigHashOf(config())

  it('reads both fields absent as "not a peer grant"', () => {
    expect(boardConfigPairProblem({})).toBeUndefined()
    expect(assertBoardConfigPair({}, GRANT)).toBeUndefined()
  })

  it('reads explicit nulls as absent, so a shown record can be resubmitted', () => {
    expect(boardConfigPairProblem({ boardConfig: null, boardConfigHash: null })).toBeUndefined()
    expect(
      assertBoardConfigPair({ boardConfig: null, boardConfigHash: null }, GRANT)
    ).toBeUndefined()
  })

  it('returns the checked pair when both fields agree', () => {
    expect(assertBoardConfigPair({ boardConfig: config(), boardConfigHash: hash }, GRANT)).toEqual({
      config: config(),
      configHash: hash
    })
  })

  it('refuses a one-sided pair as an invalid record, never as "no configuration"', () => {
    for (const pair of [
      { boardConfig: config() },
      { boardConfigHash: hash },
      { boardConfig: config(), boardConfigHash: null },
      { boardConfig: null, boardConfigHash: hash }
    ]) {
      expectRefusal(() => assertBoardConfigPair(pair, GRANT), 'start_grant_board_config_invalid')
    }
  })

  it('refuses a hash that is not the hash of its own configuration', () => {
    const wrong = boardConfigHashOf(config({ boardEnabled: false }))
    try {
      assertBoardConfigPair({ boardConfig: config(), boardConfigHash: wrong }, GRANT)
      throw new Error('expected a refusal')
    } catch (error) {
      // The data names the grant, so the caller can say which approval is unreadable.
      expect(error).toMatchObject({
        code: 'start_grant_board_config_invalid',
        data: { grantId: GRANT }
      })
    }
  })

  it('refuses a configuration that does not parse even when the hash matches its text', () => {
    const bad = {
      ...config(),
      quotas: { ...BOARD_CONFIG_QUOTAS, bodyMaxBytes: 1 }
    } as unknown as BoardConfig
    expectRefusal(
      () => assertBoardConfigPair({ boardConfig: bad, boardConfigHash: hashCanonical(bad) }, GRANT),
      'start_grant_board_config_invalid'
    )
  })

  it('names the refusal a Board-ON request needs on a grant with no configuration', () => {
    try {
      requireGrantBoardConfig(GRANT)
      throw new Error('expected a refusal')
    } catch (error) {
      expect(error).toMatchObject({
        code: 'start_grant_board_config_required',
        data: { grantId: GRANT }
      })
    }
  })
})
