import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AUTO_CONFIG } from './auto-admission-fixture'
import { rankCandidates } from '../../shared/agent-quota-ranker'
import type { TaskTier } from '../../shared/agent-quota-routing-types'
import {
  generateAgentQuotaRoutingConfig,
  mergeCodexRoutingConfig,
  mergeTraeRoutingConfig,
  preservePoolAdmission
} from './routing-config-generator'
import { devinModelDefaults } from './routing-config-pool-defaults'

describe('routing-config-generator', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('preserves pool admission and softBudget on rediscovery and refuses to orphan a protected pool', () => {
    const home = mkdtempSync(join(tmpdir(), 'orca-routing-gen-'))
    tempDirs.push(home)
    mkdirSync(join(home, '.codex'))
    writeFileSync(join(home, '.codex', 'fast.config.toml'), 'model = "new-model"')
    mkdirSync(join(home, '.config', 'devin'), { recursive: true })
    writeFileSync(
      join(home, '.config', 'devin', 'models.json'),
      JSON.stringify({ models: ['swe-2-flash'] })
    )
    const generated = generateAgentQuotaRoutingConfig({ homeDir: home })
    const previous = structuredClone(generated)
    const codexPool = previous.pools.find((row) => row.poolId === 'codex_code_plan')!
    const customCodexAdmission = {
      windows: [
        { windowMinutes: 300, userReservePercent: 15, taskBufferPercent: 10 },
        { windowMinutes: 10080, userReservePercent: 20, taskBufferPercent: 5 }
      ],
      manualActivityPolicy: 'allow_parallel' as const
    }
    codexPool.admission = customCodexAdmission
    const devinFreePool = previous.pools.find((row) => row.poolId === 'devin_free_models')!
    devinFreePool.softBudget = {
      window: 'monthly',
      usageProvider: 'devin',
      modelFilter: 'swe-2-flash',
      maxTokens: 500_000_000
    }
    devinFreePool.admission = { softBudget: { maxUsedPercent: 80, inFlightTaskPercent: 10 } }

    const refreshed = preservePoolAdmission(previous, generated)
    expect(refreshed.pools.find((row) => row.poolId === 'codex_code_plan')?.admission).toEqual(
      customCodexAdmission
    )
    expect(refreshed.pools.find((row) => row.poolId === 'devin_free_models')).toMatchObject({
      softBudget: {
        window: 'monthly',
        usageProvider: 'devin',
        modelFilter: 'swe-2-flash',
        maxTokens: 500_000_000
      },
      admission: { softBudget: { maxUsedPercent: 80, inFlightTaskPercent: 10 } }
    })
    expect(() => preservePoolAdmission(AUTO_CONFIG, generated)).toThrow('codex_pool')
  })

  it('resolves standalone profiles over legacy entries and inherits only root settings', () => {
    const home = mkdtempSync(join(tmpdir(), 'orca-routing-gen-'))
    tempDirs.push(home)
    const dir = join(home, '.codex')
    mkdirSync(dir)
    writeFileSync(
      join(dir, 'config.toml'),
      `model = "example-b"
model_reasoning_effort = "medium"
[profiles.fast]
model = "stale"
[profiles.fast.tools]
model = "ignored"`
    )
    writeFileSync(join(dir, 'fast.config.toml'), "model = 'example-a' # override")
    writeFileSync(join(dir, 'deep.config.toml'), 'model_reasoning_effort = "high"')
    writeFileSync(join(dir, 'other.config.toml'), '[tools]\nmodel = "ignored"')

    const { candidates } = generateAgentQuotaRoutingConfig({ homeDir: home })
    expect(candidates).toHaveLength(2)
    expect(candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ profile: 'fast', modelId: 'example-a', reasoningEffort: 'medium' }),
        expect.objectContaining({ profile: 'deep', modelId: 'example-b', reasoningEffort: 'high' })
      ])
    )
  })

  it('refreshes Codex identifiers without resetting routing policy or other agents', () => {
    const home = mkdtempSync(join(tmpdir(), 'orca-routing-gen-'))
    tempDirs.push(home)
    const dir = join(home, '.codex')
    mkdirSync(dir)
    const file = join(dir, 'fast.config.toml')
    writeFileSync(file, 'model = "old"')
    const existing = generateAgentQuotaRoutingConfig({ homeDir: home })
    const customCodexAdmission = {
      windows: [
        { windowMinutes: 300, userReservePercent: 18, taskBufferPercent: 12 },
        { windowMinutes: 10080, userReservePercent: 25, taskBufferPercent: 6 }
      ]
    }
    existing.pools[0].admission = customCodexAdmission
    const [fast] = existing.candidates
    fast.enabled = false
    fast.taskAffinity.light = 42
    const other = { ...fast, agent: 'pi', candidateId: 'pi:custom' }
    existing.candidates.push(other)
    writeFileSync(file, 'model = "new"')
    const generated = generateAgentQuotaRoutingConfig({ homeDir: home })
    const merged = mergeCodexRoutingConfig(existing, generated)
    expect(merged.candidates).toEqual([{ ...fast, modelId: 'new' }, other])
    expect(merged.pools.find((p) => p.poolId === 'codex_code_plan')?.admission).toEqual(
      customCodexAdmission
    )
    expect(mergeCodexRoutingConfig(merged, generated)).toEqual(merged)
    expect(() => mergeCodexRoutingConfig(existing, { ...generated, candidates: [] })).toThrow()
  })

  it('routes only the verified Trae slugs and merges without resetting tuning', () => {
    const home = mkdtempSync(join(tmpdir(), 'orca-routing-gen-'))
    tempDirs.push(home)
    const cacheFile = join(home, '.trae', 'cli', 'models_cache.json')
    mkdirSync(join(home, '.trae', 'cli'), { recursive: true })
    writeFileSync(
      cacheFile,
      JSON.stringify({
        models: ['Auto', 'GLM-5.4', 'DeepSeek-V4.1-Flash', 'Seed-2.2-Turbo'].map((slug) => ({
          slug,
          supported_in_api: true,
          visibility: 'list'
        }))
      })
    )

    const existing = generateAgentQuotaRoutingConfig({ homeDir: home })
    const pool = existing.pools.find((row) => row.poolId === 'trae_code_plan')
    expect(pool).toMatchObject({
      softBudget: {
        window: 'monthly',
        usageProvider: 'trae',
        maxTokens: 3_000_000_000
      },
      admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
    })
    const traeCandidates = existing.candidates.filter((row) => row.agent === 'trae')
    expect(traeCandidates.map((row) => row.candidateId)).toEqual([
      'trae:deepseek-v4.1-flash',
      'trae:seed-2.2-turbo'
    ])
    expect(traeCandidates[0]).toMatchObject({
      candidateId: 'trae:deepseek-v4.1-flash'
    })
    expect(traeCandidates[0]).not.toHaveProperty('reasoningEffort')
    expect(traeCandidates[1]).toMatchObject({
      candidateId: 'trae:seed-2.2-turbo',
      modelId: 'Seed-2.2-Turbo',
      reasoningEffort: 'high'
    })
    const flash = traeCandidates[0]
    // Hand-tuned state that a merge must preserve.
    if (pool?.softBudget) {
      pool.softBudget.maxTokens = 42
    }
    flash.enabled = false
    flash.taskAffinity = { light: 1, standard: 2, heavy: 3 }
    const other = { ...flash, agent: 'pi', candidateId: 'pi:custom' }
    existing.candidates.push(other)

    const generated = generateAgentQuotaRoutingConfig({ homeDir: home })
    const merged = mergeTraeRoutingConfig(existing, generated)

    const mergedTrae = merged.candidates.filter((row) => row.agent === 'trae')
    expect(mergedTrae).toHaveLength(2)
    expect(mergedTrae[0]).toMatchObject({
      candidateId: 'trae:deepseek-v4.1-flash',
      enabled: false,
      taskAffinity: { light: 1, standard: 2, heavy: 3 }
    })
    expect(mergedTrae[1]).toMatchObject({
      candidateId: 'trae:seed-2.2-turbo',
      reasoningEffort: 'high'
    })
    expect(merged.candidates.find((row) => row.candidateId === 'pi:custom')).toEqual(other)
    const mergedPool = merged.pools.find((row) => row.poolId === 'trae_code_plan')
    expect(mergedPool?.softBudget?.maxTokens).toBe(42)
    // A second merge is a no-op.
    expect(mergeTraeRoutingConfig(merged, generated)).toEqual(merged)
  })

  it('discovers models across codex, antigravity, devin, codebuddy, and pi while keeping devin isolated from proxy pools', () => {
    const home = mkdtempSync(join(tmpdir(), 'orca-routing-gen-'))
    tempDirs.push(home)

    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      [
        'model = "gpt-6.2-sol"',
        'model_reasoning_effort = "medium"',
        '[profiles.deep]',
        'model = "gpt-6.2-sol"',
        'model_reasoning_effort = "high"'
      ].join('\n')
    )

    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(
      join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({ model: 'Gemini 4 Neon (Medium)' })
    )

    mkdirSync(join(home, '.config', 'devin'), { recursive: true })
    writeFileSync(
      join(home, '.config', 'devin', 'models.json'),
      JSON.stringify({ models: ['swe-2-flash', 'gemini-4-neon', 'deepseek-v4.1-flash'] })
    )

    mkdirSync(join(home, '.codebuddy'), { recursive: true })
    writeFileSync(
      join(home, '.codebuddy', 'models.json'),
      JSON.stringify({ models: ['intl:deepseek-v4.1-flash', 'deepseek-v4.1-flash'] })
    )

    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    writeFileSync(
      join(home, '.pi', 'agent', 'models.json'),
      JSON.stringify({
        providers: {
          customproxy: {
            apiKey: 'secret-never-copied',
            models: [{ id: 'intl:glm-5.3' }, { id: 'deepseek-v4.1-flash' }]
          }
        }
      })
    )
    writeFileSync(
      join(home, '.pi', 'agent', 'auth.json'),
      JSON.stringify({ deepseek: { apiKey: 'secret-never-copied' } })
    )
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ defaultProvider: 'deepseek', defaultModel: 'deepseek-flash' })
    )

    const config = generateAgentQuotaRoutingConfig({ homeDir: home })
    const serialized = JSON.stringify(config)
    expect(serialized).not.toContain('secret-never-copied')
    expect(config.activitySchedule).toEqual({
      timeZone: 'Asia/Singapore',
      weekdayActiveStart: '09:00',
      weekdayActiveEnd: '23:00',
      weekendWeight: 0.45,
      offHoursWeight: 0.2
    })

    const byId = new Map(config.candidates.map((c) => [c.candidateId, c]))
    expect(byId.has('codex:gpt-6.2-sol')).toBe(false)
    expect(byId.get('codex:deep')?.poolId).toBe('codex_code_plan')
    expect(byId.get('codex:deep')?.profile).toBe('deep')
    expect(byId.get('codex:deep')?.modelId).toBe('gpt-6.2-sol')
    expect(byId.get('antigravity:gemini-4-neon-medium')?.poolId).toBe('antigravity_code_plan')
    expect(byId.get('antigravity:gemini-4-neon-medium')?.paceSensitivity).toBe(2)
    expect(byId.get('devin:swe-2-flash')?.poolId).toBe('devin_free_models')
    const devinFreePool = config.pools.find((p) => p.poolId === 'devin_free_models')
    const devinPaidPool = config.pools.find((p) => p.poolId === 'devin_code_plan')
    expect(devinFreePool).toMatchObject({
      softBudget: {
        window: 'monthly',
        usageProvider: 'devin',
        modelFilter: 'swe-2-flash',
        maxTokens: 3_000_000_000
      },
      admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
    })
    expect(devinPaidPool).toMatchObject({
      softBudget: {
        window: 'monthly',
        usageProvider: 'devin',
        maxTokens: 3_000_000_000
      },
      admission: {
        windows: [
          { windowMinutes: 1440, userReservePercent: 30, taskBufferPercent: 15 },
          { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
        ]
      }
    })
    expect(byId.get('devin:gemini-4-neon')?.poolId).toBe('devin_code_plan')
    expect(byId.get('devin:gemini-4-neon')?.paceSensitivity).toBe(2)
    expect(byId.get('devin:deepseek-v4.1-flash')?.poolId).toBe('devin_code_plan')
    expect(byId.get('devin:deepseek-v4.1-flash')?.paceSensitivity).toBeUndefined()
    const candidates = config.candidates.filter((c) => c.poolId === 'devin_code_plan')
    const select = (taskTier: TaskTier) =>
      rankCandidates({ pools: config.pools, candidates, poolSnapshots: {}, taskTier, now: 1_800_000_000_000 })
        .selectedCandidateId
    expect(select('standard')).toBe('devin:gemini-4-neon')
    expect(select('light')).toBe('devin:deepseek-v4.1-flash')
    const [first, second] = candidates
    const original = first.taskAffinity
    first.taskAffinity = second.taskAffinity
    second.taskAffinity = original
    expect(select('standard')).toBe('devin:deepseek-v4.1-flash')
    expect(select('light')).toBe('devin:gemini-4-neon')
    expect(select('heavy')).toBe('devin:gemini-4-neon')
    expect(byId.get('codebuddy:intl-deepseek-v4.1-flash')?.poolId).toBe('codebuddy_intl_free')
    expect(byId.get('codebuddy:deepseek-v4.1-flash')?.poolId).toBe('codebuddy_cn')
    expect(byId.get('pi:proxy-intl-glm-5.3')?.poolId).toBe('codebuddy_intl_free')
    expect(byId.get('pi:proxy-deepseek-v4.1-flash')?.poolId).toBe('codebuddy_cn')
    expect(byId.get('pi:official-deepseek-flash')?.poolId).toBe('deepseek_official_api')

    const poolById = new Map(config.pools.map((p) => [p.poolId, p]))
    expect(poolById.get('codex_code_plan')?.admission).toEqual({
      windows: [
        { windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 },
        { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
      ]
    })
    expect(poolById.get('antigravity_code_plan')?.admission).toEqual({
      windows: [
        { windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 },
        { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
      ]
    })
    expect(poolById.get('codebuddy_intl_free')).toMatchObject({
      softBudget: {
        window: 'monthly',
        usageProvider: 'codebuddy',
        maxTokens: 30_000_000
      },
      admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
    })
    expect(poolById.get('codebuddy_cn')).toMatchObject({
      softBudget: {
        window: 'monthly',
        usageProvider: 'codebuddy',
        maxTokens: 30_000_000
      },
      admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
    })
    expect(poolById.get('deepseek_official_api')).toMatchObject({
      softBudget: {
        window: 'daily',
        usageProvider: 'pi',
        modelFilter: 'deepseek-flash',
        maxCostUsd: 5
      },
      admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
    })
  })

  it('emits conservative softBudget and admission defaults for standalone pi_custom_proxy pools', () => {
    const home = mkdtempSync(join(tmpdir(), 'orca-routing-gen-'))
    tempDirs.push(home)

    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    writeFileSync(
      join(home, '.pi', 'agent', 'models.json'),
      JSON.stringify({
        providers: {
          customproxy: { models: [{ id: 'deepseek-v4.1-flash' }] }
        }
      })
    )

    const config = generateAgentQuotaRoutingConfig({ homeDir: home })
    expect(config.pools.find((p) => p.poolId === 'pi_custom_proxy')).toMatchObject({
      softBudget: {
        window: 'monthly',
        usageProvider: 'pi',
        maxTokens: 200_000_000
      },
      admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
    })
  })

  it('devinModelDefaults matches light tokens on word boundaries only', () => {
    // "mini" inside "gemini" must not mark the model light-only (issue #561).
    expect(devinModelDefaults('gemini-4-neon')).toEqual({
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: { light: 75, standard: 85, heavy: 88 },
      resetFitBonus: { standard: 4, heavy: 8 },
      capabilities: ['code', 'review']
    })
    expect(devinModelDefaults('deepseek-v4.1-flash')).toMatchObject({
      allowedTaskTiers: ['light', 'standard'],
      capabilities: ['code']
    })
  })
})
