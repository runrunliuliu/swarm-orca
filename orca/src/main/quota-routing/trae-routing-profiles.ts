import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentQuotaRoutingConfig } from '../../shared/agent-quota-routing-types'
import { validateAgentQuotaRoutingConfig } from './routing-config'

const TRAE_ROUTED_SLUGS = ['DeepSeek-V4.1-Flash', 'Seed-2.2-Turbo'] as const

// Seed's verified default reasoning level is high; DeepSeek keeps the CLI default.
const TRAE_SLUG_REASONING_EFFORT: Record<string, string> = {
  'Seed-2.2-Turbo': 'high'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function traeRoutingEffort(slug: string): string | undefined {
  return TRAE_SLUG_REASONING_EFFORT[slug]
}

export function readTraeRoutedSlugs(home: string): string[] {
  const filePath = join(home, '.trae', 'cli', 'models_cache.json')
  if (!existsSync(filePath)) {
    return []
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf-8'))
  } catch {
    return []
  }
  const slugs = new Set<string>()
  if (isRecord(raw) && Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      if (
        isRecord(entry) &&
        entry.supported_in_api === true &&
        entry.visibility === 'list' &&
        typeof entry.slug === 'string' &&
        entry.slug.trim()
      ) {
        slugs.add(entry.slug.trim())
      }
    }
  }
  return TRAE_ROUTED_SLUGS.filter((slug) => slugs.has(slug))
}

/** Merge only the Trae slice into an existing config, preserving hand-tuned policy. */
export function mergeTraeRoutingConfig(
  existing: unknown,
  generated: AgentQuotaRoutingConfig
): AgentQuotaRoutingConfig {
  const parsed = validateAgentQuotaRoutingConfig(existing)
  if (!parsed.ok) {
    throw new Error(`Invalid existing routing config: ${parsed.errors.join('; ')}`)
  }
  const previous = parsed.config
  const trae = generated.candidates.filter((row) => row.agent === 'trae')
  const oldById = new Map(
    previous.candidates.filter((row) => row.agent === 'trae').map((row) => [row.candidateId, row])
  )
  const refreshed = trae.map((row) => {
    const old = oldById.get(row.candidateId)
    if (!old) {
      return row
    }
    const updated = { ...old, profile: row.profile }
    if (row.modelId) {
      updated.modelId = row.modelId
    } else {
      delete updated.modelId
    }
    return updated
  })
  const pools = [...previous.pools]
  for (const pool of generated.pools) {
    if (
      refreshed.some((row) => row.poolId === pool.poolId) &&
      !pools.some((item) => item.poolId === pool.poolId)
    ) {
      pools.push(pool)
    }
  }
  const candidates = previous.candidates.filter((row) => row.agent !== 'trae')
  const first = previous.candidates.findIndex((row) => row.agent === 'trae')
  candidates.splice(first === -1 ? candidates.length : first, 0, ...refreshed)
  const result = validateAgentQuotaRoutingConfig({ ...previous, pools, candidates })
  if (!result.ok) {
    throw new Error(`Invalid merged routing config: ${result.errors.join('; ')}`)
  }
  return result.config
}
