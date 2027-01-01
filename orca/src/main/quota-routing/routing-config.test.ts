import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PoolManualActivityPolicy } from '../../shared/agent-quota-routing-types'
import {
  AGENT_QUOTA_ROUTING_CONFIG_FILENAME,
  loadAgentQuotaRoutingConfig,
  updatePoolManualActivityPolicy,
  updatePoolOffPeakOnly,
  validateAgentQuotaRoutingConfig
} from './routing-config'

const EXAMPLE_CONFIG_PATH = join(__dirname, 'default-routing-config.example.json')

describe('routing-config', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('accepts the bundled sanitized example config with shared pools', () => {
    const raw: unknown = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf-8'))
    const result = validateAgentQuotaRoutingConfig(raw)
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const sharedCandidates = result.config.candidates.filter(
      (candidate) => candidate.poolId === 'codebuddy_cn'
    )
    expect(sharedCandidates.map((candidate) => candidate.candidateId)).toEqual([
      'codebuddy:deepseek-v4.1-flash',
      'codebuddy:hy4.1-flash',
      'pi:proxy-deepseek-v4.1-flash'
    ])
  })

  it('rejects candidates referencing a missing poolId', () => {
    const result = validateAgentQuotaRoutingConfig({
      schemaVersion: 1,
      pools: [
        {
          poolId: 'pool_a',
          label: 'Pool A',
          kind: 'window',
          costTier: 'subscription',
          maxConcurrency: 2,
          defaultCooldownSec: 120
        }
      ],
      candidates: [
        {
          candidateId: 'codex:default',
          agent: 'codex',
          profile: 'default',
          poolId: 'dangling_pool',
          enabled: true,
          allowedTaskTiers: ['standard'],
          taskAffinity: { standard: 80 }
        }
      ]
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.some((error) => error.includes('dangling_pool'))).toBe(true)
    }
  })

  it('rejects invalid maxConcurrency and empty softBudget bounds', () => {
    const result = validateAgentQuotaRoutingConfig({
      schemaVersion: 1,
      pools: [
        {
          poolId: 'pool_bad',
          label: 'Bad Pool',
          kind: 'credits',
          costTier: 'credits',
          maxConcurrency: 0,
          defaultCooldownSec: -1,
          softBudget: {
            window: 'daily',
            usageProvider: 'pi'
          }
        }
      ],
      candidates: []
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.some((error) => error.includes('maxConcurrency'))).toBe(true)
      expect(result.errors.some((error) => error.includes('defaultCooldownSec'))).toBe(true)
      expect(result.errors.some((error) => error.includes('maxTokens or maxCostUsd'))).toBe(true)
    }
  })

  it('validates the optional top-level activitySchedule (issue #350)', () => {
    const base = {
      schemaVersion: 1,
      pools: [],
      candidates: []
    }
    const valid = validateAgentQuotaRoutingConfig({
      ...base,
      activitySchedule: {
        timeZone: 'Asia/Singapore',
        weekdayActiveStart: '09:00',
        weekdayActiveEnd: '23:00',
        weekendWeight: 0.45,
        offHoursWeight: 0.2
      }
    })
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.config.activitySchedule).toEqual({
        timeZone: 'Asia/Singapore',
        weekdayActiveStart: '09:00',
        weekdayActiveEnd: '23:00',
        weekendWeight: 0.45,
        offHoursWeight: 0.2
      })
    }

    const badSchedule = (activitySchedule: unknown) =>
      validateAgentQuotaRoutingConfig({ ...base, activitySchedule })

    for (const activitySchedule of [
      {
        timeZone: 'Not/AZone',
        weekdayActiveStart: '09:00',
        weekdayActiveEnd: '23:00',
        weekendWeight: 0.45,
        offHoursWeight: 0.2
      },
      {
        timeZone: 'Asia/Singapore',
        weekdayActiveStart: '9:00',
        weekdayActiveEnd: '23:00',
        weekendWeight: 0.45,
        offHoursWeight: 0.2
      },
      {
        timeZone: 'Asia/Singapore',
        weekdayActiveStart: '09:00',
        weekdayActiveEnd: '09:00',
        weekendWeight: 0.45,
        offHoursWeight: 0.2
      },
      {
        timeZone: 'Asia/Singapore',
        weekdayActiveStart: '23:00',
        weekdayActiveEnd: '09:00',
        weekendWeight: 0.45,
        offHoursWeight: 0.2
      },
      {
        timeZone: 'Asia/Singapore',
        weekdayActiveStart: '09:00',
        weekdayActiveEnd: '23:00',
        weekendWeight: 0,
        offHoursWeight: 0.2
      },
      {
        timeZone: 'Asia/Singapore',
        weekdayActiveStart: '09:00',
        weekdayActiveEnd: '23:00',
        weekendWeight: 0.45,
        offHoursWeight: -0.1
      },
      {
        timeZone: 'Asia/Singapore',
        weekdayActiveStart: '09:00',
        weekdayActiveEnd: '23:00',
        weekendWeight: 1.5,
        offHoursWeight: 0.2
      },
      'Asia/Singapore'
    ]) {
      const result = badSchedule(activitySchedule)
      expect(result.ok).toBe(false)
    }

    // Boundary weights of exactly 1 are allowed.
    const edgeWeights = badSchedule({
      timeZone: 'UTC',
      weekdayActiveStart: '00:00',
      weekdayActiveEnd: '23:59',
      weekendWeight: 1,
      offHoursWeight: 1
    })
    expect(edgeWeights.ok).toBe(true)
  })

  it('returns missing when userData config file does not exist, and loaded when valid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-routing-config-'))
    tempDirs.push(dir)

    const missing = loadAgentQuotaRoutingConfig(dir)
    expect(missing.status).toBe('missing')
    expect(missing.config).toBeNull()

    writeFileSync(
      join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME),
      readFileSync(EXAMPLE_CONFIG_PATH, 'utf-8')
    )
    const loaded = loadAgentQuotaRoutingConfig(dir)
    expect(loaded.status).toBe('loaded')
    expect(loaded.config?.pools.length).toBeGreaterThan(0)
  })

  it('accepts optional candidate modelId and rejects empty modelId values', () => {
    const basePool = {
      poolId: 'codex_primary',
      label: 'Codex Primary',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 120
    }
    const valid = validateAgentQuotaRoutingConfig({
      schemaVersion: 1,
      pools: [basePool],
      candidates: [
        {
          candidateId: 'codex:deep',
          agent: 'codex',
          profile: 'deep',
          modelId: ' gpt-6.2-sol ',
          poolId: 'codex_primary',
          enabled: true,
          allowedTaskTiers: ['standard'],
          taskAffinity: { standard: 90 }
        }
      ]
    })
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.config.candidates[0].modelId).toBe('gpt-6.2-sol')
    }

    const invalid = validateAgentQuotaRoutingConfig({
      schemaVersion: 1,
      pools: [basePool],
      candidates: [
        {
          candidateId: 'codex:deep',
          agent: 'codex',
          profile: 'deep',
          modelId: '   ',
          poolId: 'codex_primary',
          enabled: true,
          allowedTaskTiers: ['standard'],
          taskAffinity: { standard: 90 }
        }
      ]
    })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.errors.some((error) => error.includes('modelId'))).toBe(true)
    }
  })

  it('validates admission softBudget ceilings and requires a pool softBudget', () => {
    const softPool = {
      poolId: 'pi_credits',
      label: 'Pi Credits',
      kind: 'credits',
      costTier: 'credits',
      maxConcurrency: 2,
      defaultCooldownSec: 120,
      softBudget: { window: 'daily', usageProvider: 'pi', maxCostUsd: 5 }
    }
    const ok = validateAgentQuotaRoutingConfig({
      schemaVersion: 1,
      pools: [
        {
          ...softPool,
          admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
        }
      ],
      candidates: []
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.config.pools[0].admission?.softBudget).toEqual({
        maxUsedPercent: 90,
        inFlightTaskPercent: 5
      })
    }

    // admission.softBudget without a pool softBudget is rejected.
    const noPoolBudget = validateAgentQuotaRoutingConfig({
      schemaVersion: 1,
      pools: [
        {
          poolId: 'pi_credits',
          label: 'Pi Credits',
          kind: 'credits',
          costTier: 'credits',
          maxConcurrency: 2,
          defaultCooldownSec: 120,
          admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
        }
      ],
      candidates: []
    })
    expect(noPoolBudget.ok).toBe(false)
    if (!noPoolBudget.ok) {
      expect(
        noPoolBudget.errors.some((error) => error.includes('requires the pool to configure'))
      ).toBe(true)
    }

    // A present-but-empty windows array is an error even with softBudget set.
    const badWindows = validateAgentQuotaRoutingConfig({
      schemaVersion: 1,
      pools: [
        {
          ...softPool,
          admission: {
            windows: [],
            softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 }
          }
        }
      ],
      candidates: []
    })
    expect(badWindows.ok).toBe(false)
    if (!badWindows.ok) {
      expect(badWindows.errors.some((error) => error.includes('windows'))).toBe(true)
    }

    // Out-of-range ceilings and a missing in-flight estimate are rejected.
    const badCeiling = validateAgentQuotaRoutingConfig({
      schemaVersion: 1,
      pools: [
        {
          ...softPool,
          admission: { softBudget: { maxUsedPercent: 120, inFlightTaskPercent: 5 } }
        }
      ],
      candidates: []
    })
    expect(badCeiling.ok).toBe(false)

    // A snapshot is either live-quota or local-budget, so mixing both rules
    // could never be admitted: validation rejects the combination.
    const bothRules = validateAgentQuotaRoutingConfig({
      schemaVersion: 1,
      pools: [
        {
          ...softPool,
          admission: {
            windows: [{ windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 }],
            softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 }
          }
        }
      ],
      candidates: []
    })
    expect(bothRules.ok).toBe(false)
    if (!bothRules.ok) {
      expect(bothRules.errors.some((error) => error.includes('not both'))).toBe(true)
    }
  })

  it('validates admission.manualActivityPolicy on both rule branches (issue #596)', () => {
    const windowPool = {
      poolId: 'pool_a',
      label: 'Pool A',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 120
    }
    const softPool = {
      poolId: 'pool_b',
      label: 'Pool B',
      kind: 'credits',
      costTier: 'credits',
      maxConcurrency: 2,
      defaultCooldownSec: 120,
      softBudget: { window: 'daily', usageProvider: 'pi', maxCostUsd: 5 }
    }
    const config = (admission: Record<string, unknown>) => ({
      schemaVersion: 1,
      pools: [
        {
          ...windowPool,
          admission: {
            windows: [{ windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 }],
            ...admission
          }
        },
        {
          ...softPool,
          admission: {
            softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 },
            ...admission
          }
        }
      ],
      candidates: []
    })

    for (const policy of ['hold', 'allow_parallel']) {
      const result = validateAgentQuotaRoutingConfig(config({ manualActivityPolicy: policy }))
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.config.pools[0].admission?.manualActivityPolicy).toBe(policy)
        expect(result.config.pools[1].admission?.manualActivityPolicy).toBe(policy)
      }
    }

    // Absent stays legal and means 'hold'.
    const absent = validateAgentQuotaRoutingConfig(config({ manualActivityPolicy: undefined }))
    expect(absent.ok).toBe(true)
    if (absent.ok) {
      expect(absent.config.pools[0].admission).not.toHaveProperty('manualActivityPolicy')
    }

    for (const bad of ['parallel', 'ALLOW_PARALLEL', 1, true]) {
      const result = validateAgentQuotaRoutingConfig(config({ manualActivityPolicy: bad }))
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.errors.some((error) => error.includes('manualActivityPolicy'))).toBe(true)
      }
    }
  })

  it('updatePoolManualActivityPolicy writes atomically and preserves unrelated fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-routing-config-'))
    tempDirs.push(dir)
    const document = {
      schemaVersion: 1,
      customTopLevel: { keep: 'me' },
      pools: [
        {
          poolId: 'pool_a',
          label: 'Pool A',
          kind: 'window',
          costTier: 'subscription',
          maxConcurrency: 2,
          defaultCooldownSec: 120,
          admission: {
            windows: [{ windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 }]
          }
        },
        {
          poolId: 'pool_b',
          label: 'Pool B',
          kind: 'credits',
          costTier: 'credits',
          maxConcurrency: 2,
          defaultCooldownSec: 120
        }
      ],
      candidates: []
    }
    writeFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), JSON.stringify(document))

    expect(updatePoolManualActivityPolicy(dir, 'pool_a', 'allow_parallel')).toBe(true)
    const written: {
      customTopLevel: unknown
      pools: { admission?: Record<string, unknown> }[]
    } = JSON.parse(readFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), 'utf-8'))
    expect(written.pools[0].admission?.manualActivityPolicy).toBe('allow_parallel')
    expect(written.customTopLevel).toEqual({ keep: 'me' })
    expect(written.pools[1]).not.toHaveProperty('admission')
    // Reload sees the new policy.
    const loaded = loadAgentQuotaRoutingConfig(dir)
    expect(loaded.status).toBe('loaded')
    if (loaded.status === 'loaded') {
      expect(loaded.config.pools[0].admission?.manualActivityPolicy).toBe('allow_parallel')
    }

    // Switching back writes 'hold' explicitly.
    expect(updatePoolManualActivityPolicy(dir, 'pool_a', 'hold')).toBe(true)
    const held: { pools: { admission?: Record<string, unknown> }[] } = JSON.parse(
      readFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), 'utf-8')
    )
    expect(held.pools[0].admission?.manualActivityPolicy).toBe('hold')

    // Refusals write nothing.
    const before = readFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), 'utf-8')
    expect(updatePoolManualActivityPolicy(dir, 'pool_b', 'allow_parallel')).toBe(false)
    expect(updatePoolManualActivityPolicy(dir, 'missing', 'allow_parallel')).toBe(false)
    expect(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: exercising the runtime fail-closed path for values the IPC boundary could still deliver.
      updatePoolManualActivityPolicy(dir, 'pool_a', 'bogus' as PoolManualActivityPolicy)
    ).toBe(false)
    expect(readFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), 'utf-8')).toBe(before)
  })

  it('updatePoolManualActivityPolicy fails closed on a missing or invalid file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-routing-config-'))
    tempDirs.push(dir)
    expect(updatePoolManualActivityPolicy(dir, 'pool_a', 'allow_parallel')).toBe(false)
    writeFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), 'not json')
    expect(updatePoolManualActivityPolicy(dir, 'pool_a', 'allow_parallel')).toBe(false)
  })

  it('validates optional candidate resetFitBonus bounds and tiers (issue #260)', () => {
    const basePool = {
      poolId: 'devin_plan',
      label: 'Devin Plan',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 120
    }
    const candidate = (resetFitBonus: unknown) => ({
      candidateId: 'devin:default',
      agent: 'devin',
      profile: 'default',
      poolId: 'devin_plan',
      enabled: true,
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: { heavy: 85 },
      ...(resetFitBonus !== undefined ? { resetFitBonus } : {})
    })
    const config = (bonus: unknown) => ({
      schemaVersion: 1,
      pools: [basePool],
      candidates: [candidate(bonus)]
    })

    const valid = validateAgentQuotaRoutingConfig(config({ heavy: 8, light: 4 }))
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.config.candidates[0].resetFitBonus).toEqual({ heavy: 8, light: 4 })
    }

    for (const bad of [{ heavy: 11 }, { extreme: 5 }, 'heavy', { heavy: -1 }]) {
      const result = validateAgentQuotaRoutingConfig(config(bad))
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.errors.some((error) => error.includes('resetFitBonus'))).toBe(true)
      }
    }
  })

  it('validates optional candidate paceSensitivity in [0, 5] and passes it through (issue #434)', () => {
    const basePool = {
      poolId: 'codex_plan',
      label: 'Codex Plan',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 120
    }
    const candidate = (paceSensitivity: unknown) => ({
      candidateId: 'codex:default',
      agent: 'codex',
      profile: 'default',
      poolId: 'codex_plan',
      enabled: true,
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: { heavy: 85 },
      ...(paceSensitivity !== undefined ? { paceSensitivity } : {})
    })
    const config = (paceSensitivity: unknown) => ({
      schemaVersion: 1,
      pools: [basePool],
      candidates: [candidate(paceSensitivity)]
    })

    const valid = validateAgentQuotaRoutingConfig(config(2))
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.config.candidates[0].paceSensitivity).toBe(2)
    }

    const absent = validateAgentQuotaRoutingConfig(config(undefined))
    expect(absent.ok).toBe(true)
    if (absent.ok) {
      expect(absent.config.candidates[0]).not.toHaveProperty('paceSensitivity')
    }

    for (const bad of [-0.1, 5.1, '2', Number.NaN]) {
      const result = validateAgentQuotaRoutingConfig(config(bad))
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.errors.some((error) => error.includes('paceSensitivity'))).toBe(true)
      }
    }
  })

  it('validates the extended offPeakDiscount shape and keeps legacy configs valid (issue #766)', () => {
    const pool = (offPeakDiscount: unknown) => ({
      schemaVersion: 1,
      pools: [
        {
          poolId: 'api_pool',
          label: 'API Pool',
          kind: 'credits',
          costTier: 'credits',
          maxConcurrency: 2,
          defaultCooldownSec: 120,
          offPeakDiscount
        }
      ],
      candidates: []
    })

    // Legacy single window still validates unchanged.
    const legacy = validateAgentQuotaRoutingConfig(
      pool({ startUtc: '16:30', endUtc: '00:30', discountMultiplier: 0.5 })
    )
    expect(legacy.ok).toBe(true)
    if (legacy.ok) {
      expect(legacy.config.pools[0].offPeakDiscount).toEqual({
        startUtc: '16:30',
        endUtc: '00:30',
        discountMultiplier: 0.5
      })
    }

    const extended = validateAgentQuotaRoutingConfig(
      pool({
        discountMultiplier: 0.5,
        offPeakWindowsUtc: [
          { startUtc: '04:00', endUtc: '06:00' },
          { startUtc: '10:00', endUtc: '01:00' }
        ],
        weekendsAllDay: true,
        timeZone: 'Asia/Shanghai',
        onlyDuringOffPeak: true
      })
    )
    expect(extended.ok).toBe(true)
    if (extended.ok) {
      expect(extended.config.pools[0].offPeakDiscount).toEqual({
        discountMultiplier: 0.5,
        offPeakWindowsUtc: [
          { startUtc: '04:00', endUtc: '06:00' },
          { startUtc: '10:00', endUtc: '01:00' }
        ],
        weekendsAllDay: true,
        timeZone: 'Asia/Shanghai',
        onlyDuringOffPeak: true
      })
    }

    for (const bad of [
      // No window source at all.
      { discountMultiplier: 0.5 },
      // Legacy pair split.
      { startUtc: '16:30', discountMultiplier: 0.5 },
      { endUtc: '00:30', discountMultiplier: 0.5 },
      // Bad window entries.
      { discountMultiplier: 0.5, offPeakWindowsUtc: [] },
      { discountMultiplier: 0.5, offPeakWindowsUtc: [{ startUtc: '25:00', endUtc: '01:00' }] },
      { discountMultiplier: 0.5, offPeakWindowsUtc: '04:00-06:00' },
      // Bad optional fields.
      {
        startUtc: '16:30',
        endUtc: '00:30',
        discountMultiplier: 0.5,
        weekendsAllDay: 'yes'
      },
      {
        startUtc: '16:30',
        endUtc: '00:30',
        discountMultiplier: 0.5,
        timeZone: 'Not/AZone'
      },
      {
        startUtc: '16:30',
        endUtc: '00:30',
        discountMultiplier: 0.5,
        onlyDuringOffPeak: 'true'
      },
      { startUtc: '16:30', endUtc: '00:30', discountMultiplier: 1 }
    ]) {
      const result = validateAgentQuotaRoutingConfig(pool(bad))
      expect(result.ok).toBe(false)
    }
  })

  it('validates holidayCalendar and offPeakDates as off-peak sources (issue #829)', () => {
    const pool = (offPeakDiscount: unknown) => ({
      schemaVersion: 1,
      pools: [
        {
          poolId: 'api_pool',
          label: 'API Pool',
          kind: 'credits',
          costTier: 'credits',
          maxConcurrency: 2,
          defaultCooldownSec: 120,
          offPeakDiscount
        }
      ],
      candidates: []
    })

    // Listed dates alone are a valid off-peak source — no windows required.
    const holidayOnly = validateAgentQuotaRoutingConfig(
      pool({ discountMultiplier: 0.5, holidayCalendar: 'CN', timeZone: 'Asia/Shanghai' })
    )
    expect(holidayOnly.ok).toBe(true)
    if (holidayOnly.ok) {
      expect(holidayOnly.config.pools[0].offPeakDiscount).toEqual({
        discountMultiplier: 0.5,
        holidayCalendar: 'CN',
        timeZone: 'Asia/Shanghai'
      })
      expect(holidayOnly.config.pools[0].offPeakDiscount?.offPeakDates).toBeUndefined()
    }

    const customDates = validateAgentQuotaRoutingConfig(
      pool({
        discountMultiplier: 0.5,
        offPeakDates: ['2027-01-01', '2026-12-31'],
        timeZone: 'Asia/Shanghai'
      })
    )
    expect(customDates.ok).toBe(true)
    if (customDates.ok) {
      expect(customDates.config.pools[0].offPeakDiscount?.offPeakDates).toEqual([
        '2027-01-01',
        '2026-12-31'
      ])
    }

    for (const bad of [
      { discountMultiplier: 0.5, holidayCalendar: 'US' },
      { discountMultiplier: 0.5, holidayCalendar: 1 },
      { discountMultiplier: 0.5, offPeakDates: '2027-01-01' },
      { discountMultiplier: 0.5, offPeakDates: [] },
      { discountMultiplier: 0.5, offPeakDates: ['2027-02-30'] },
      { discountMultiplier: 0.5, offPeakDates: ['2027-1-1'] },
      { discountMultiplier: 0.5, offPeakDates: ['not-a-date'] },
      { discountMultiplier: 0.5, offPeakDates: [20270101] },
      // One bad entry fails the whole list even beside a valid window.
      {
        startUtc: '16:30',
        endUtc: '00:30',
        discountMultiplier: 0.5,
        offPeakDates: ['2027-01-01', '2027-02-30']
      }
    ]) {
      const result = validateAgentQuotaRoutingConfig(pool(bad))
      expect(result.ok).toBe(false)
    }
  })

  it('updatePoolOffPeakOnly writes onlyDuringOffPeak atomically and preserves unrelated fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-routing-config-'))
    tempDirs.push(dir)
    const document = {
      schemaVersion: 1,
      customTopLevel: { keep: 'me' },
      pools: [
        {
          poolId: 'api_pool',
          label: 'API Pool',
          kind: 'credits',
          costTier: 'credits',
          maxConcurrency: 2,
          defaultCooldownSec: 120,
          offPeakDiscount: {
            discountMultiplier: 0.5,
            offPeakWindowsUtc: [{ startUtc: '10:00', endUtc: '01:00' }],
            weekendsAllDay: true,
            timeZone: 'Asia/Shanghai'
          }
        },
        {
          poolId: 'plain_pool',
          label: 'Plain Pool',
          kind: 'window',
          costTier: 'subscription',
          maxConcurrency: 2,
          defaultCooldownSec: 120
        }
      ],
      candidates: []
    }
    writeFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), JSON.stringify(document))

    expect(updatePoolOffPeakOnly(dir, 'api_pool', true)).toBe(true)
    const written: {
      customTopLevel: unknown
      pools: { offPeakDiscount?: Record<string, unknown> }[]
    } = JSON.parse(readFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), 'utf-8'))
    expect(written.pools[0].offPeakDiscount?.onlyDuringOffPeak).toBe(true)
    expect(written.pools[0].offPeakDiscount?.timeZone).toBe('Asia/Shanghai')
    expect(written.customTopLevel).toEqual({ keep: 'me' })
    expect(written.pools[1]).not.toHaveProperty('offPeakDiscount')

    const loaded = loadAgentQuotaRoutingConfig(dir)
    expect(loaded.status).toBe('loaded')
    if (loaded.status === 'loaded') {
      expect(loaded.config.pools[0].offPeakDiscount?.onlyDuringOffPeak).toBe(true)
    }

    // Switching back writes false explicitly.
    expect(updatePoolOffPeakOnly(dir, 'api_pool', false)).toBe(true)
    const disabled: { pools: { offPeakDiscount?: Record<string, unknown> }[] } = JSON.parse(
      readFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), 'utf-8')
    )
    expect(disabled.pools[0].offPeakDiscount?.onlyDuringOffPeak).toBe(false)

    // Refusals write nothing.
    const before = readFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), 'utf-8')
    expect(updatePoolOffPeakOnly(dir, 'plain_pool', true)).toBe(false)
    expect(updatePoolOffPeakOnly(dir, 'missing', true)).toBe(false)
    expect(readFileSync(join(dir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME), 'utf-8')).toBe(before)
  })
})
