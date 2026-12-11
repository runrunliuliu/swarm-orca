import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AGENT_QUOTA_ROUTING_CONFIG_FILENAME,
  loadAgentQuotaRoutingConfig,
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
      (candidate) => candidate.poolId === 'codebuddy_intl_free_ds'
    )
    expect(sharedCandidates.map((candidate) => candidate.candidateId)).toEqual([
      'codebuddy:intl-free-ds',
      'pi:proxy-codebuddy-intl'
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
})
