import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentCandidateConfig,
  AgentQuotaRoutingConfig,
  QuotaPoolConfig,
  TaskTier
} from '../../shared/agent-quota-routing-types'
import { validateAgentQuotaRoutingConfig } from './routing-config'

export type GenerateRoutingConfigOptions = {
  homeDir?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJsonFile(filePath: string): unknown {
  if (!existsSync(filePath)) {
    return null
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'))
  } catch {
    return null
  }
}

function extractModelIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const ids: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      ids.push(item.trim())
    } else if (isRecord(item)) {
      const candidate =
        typeof item.id === 'string'
          ? item.id
          : typeof item.name === 'string'
            ? item.name
            : typeof item.model === 'string'
              ? item.model
              : null
      if (candidate && candidate.trim()) {
        ids.push(candidate.trim())
      }
    }
  }
  return [...new Set(ids)]
}

function slugifyProfile(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
}

function devinModelDefaults(
  model: string
): Pick<AgentCandidateConfig, 'allowedTaskTiers' | 'taskAffinity' | 'capabilities'> {
  const lower = model.toLowerCase()
  // Preserve existing admission; "mini" inside "gemini" is not a light-model preference.
  const lightOnly = lower.includes('flash') || lower.includes('mini') || lower.includes('lite')
  const preferLight = /(?:^|[^a-z0-9])(?:flash|mini|lite)(?:$|[^a-z0-9])/.test(lower)
  return {
    allowedTaskTiers: lightOnly ? ['light', 'standard'] : ['light', 'standard', 'heavy'],
    taskAffinity: preferLight
      ? { light: 82, standard: 78 }
      : { light: 75, standard: 85, ...(lightOnly ? {} : { heavy: 88 }) },
    capabilities: lightOnly ? ['code'] : ['code', 'review']
  }
}

function isDevinFreeModel(model: string): boolean {
  const lower = model.toLowerCase()
  return lower.startsWith('swe-2')
}

function parseCodexConfigToml(filePath: string): {
  defaultModel: string | null
  profiles: { name: string; model: string | null; effort: string | null }[]
} {
  if (!existsSync(filePath)) {
    return { defaultModel: null, profiles: [] }
  }
  let text: string
  try {
    text = readFileSync(filePath, 'utf-8')
  } catch {
    return { defaultModel: null, profiles: [] }
  }

  let defaultModel: string | null = null
  let currentProfile: { name: string; model: string | null; effort: string | null } | null = null
  const profiles: { name: string; model: string | null; effort: string | null }[] = []

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line)
    if (sectionMatch) {
      const section = sectionMatch[1].trim()
      if (section.startsWith('profiles.')) {
        const name = section.slice('profiles.'.length).replaceAll(/^"|"$/g, '').trim()
        currentProfile = { name, model: null, effort: null }
        profiles.push(currentProfile)
      } else {
        currentProfile = null
      }
      continue
    }
    const modelMatch = /^model\s*=\s*"([^"]+)"/.exec(line)
    if (modelMatch) {
      if (currentProfile) {
        currentProfile.model = modelMatch[1].trim()
      } else if (defaultModel === null) {
        defaultModel = modelMatch[1].trim()
      }
      continue
    }
    const effortMatch = /^model_reasoning_effort\s*=\s*"([^"]+)"/.exec(line)
    if (effortMatch && currentProfile) {
      currentProfile.effort = effortMatch[1].trim()
    }
  }

  return { defaultModel, profiles }
}

function pushPoolOnce(pools: QuotaPoolConfig[], pool: QuotaPoolConfig): void {
  if (!pools.some((entry) => entry.poolId === pool.poolId)) {
    pools.push(pool)
  }
}

function pushCandidateOnce(
  candidates: AgentCandidateConfig[],
  candidate: AgentCandidateConfig
): void {
  if (!candidates.some((entry) => entry.candidateId === candidate.candidateId)) {
    candidates.push(candidate)
  }
}

/**
 * Generates an `AgentQuotaRoutingConfig` from local agent model/settings files.
 * Reads only model identifiers and provider keys — never reads or copies secrets or URLs.
 */
export function generateAgentQuotaRoutingConfig(
  options: GenerateRoutingConfigOptions = {}
): AgentQuotaRoutingConfig {
  const home = options.homeDir ?? homedir()
  const pools: QuotaPoolConfig[] = []
  const candidates: AgentCandidateConfig[] = []

  // 1. Codex (~/.codex/config.toml)
  const codex = parseCodexConfigToml(join(home, '.codex', 'config.toml'))
  if (codex.defaultModel || codex.profiles.length > 0) {
    pushPoolOnce(pools, {
      poolId: 'codex_code_plan',
      label: 'Codex Code Plan (Resetting Window)',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 3,
      defaultCooldownSec: 120,
      rateLimitSource: { provider: 'codex', runtime: 'host' }
    })
    const primaryProfile = codex.defaultModel ? slugifyProfile(codex.defaultModel) : 'default'
    pushCandidateOnce(candidates, {
      candidateId: `codex:${primaryProfile}`,
      agent: 'codex',
      profile: codex.defaultModel ?? 'default',
      poolId: 'codex_code_plan',
      enabled: true,
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: { light: 70, standard: 90, heavy: 95 },
      capabilities: ['code', 'review']
    })
    for (const prof of codex.profiles) {
      const tiers: TaskTier[] =
        prof.effort === 'high' || prof.effort === 'xhigh'
          ? ['standard', 'heavy']
          : ['light', 'standard', 'heavy']
      const effectiveModelId = prof.model ?? codex.defaultModel ?? undefined
      pushCandidateOnce(candidates, {
        candidateId: `codex:${slugifyProfile(prof.name)}`,
        agent: 'codex',
        profile: prof.name,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        poolId: 'codex_code_plan',
        enabled: true,
        allowedTaskTiers: tiers,
        taskAffinity:
          prof.effort === 'high' || prof.effort === 'xhigh'
            ? { standard: 85, heavy: 98 }
            : { light: 75, standard: 88, heavy: 90 },
        capabilities: ['code', 'review']
      })
    }
  }

  // 2. Antigravity (~/.gemini/antigravity-cli/settings.json)
  const agySettings = readJsonFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'))
  if (isRecord(agySettings)) {
    pushPoolOnce(pools, {
      poolId: 'antigravity_code_plan',
      label: 'Antigravity Code Plan (Live Quota)',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 120,
      rateLimitSource: { provider: 'antigravity' }
    })
    const rawModel = typeof agySettings.model === 'string' ? agySettings.model.trim() : 'default'
    const profileSlug = slugifyProfile(rawModel) || 'default'
    pushCandidateOnce(candidates, {
      candidateId: `antigravity:${profileSlug}`,
      agent: 'antigravity',
      profile: rawModel || 'default',
      poolId: 'antigravity_code_plan',
      enabled: true,
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: { light: 80, standard: 85, heavy: 85 },
      capabilities: ['code', 'review']
    })
  }

  // 3. Devin (~/.config/devin/models.json) — isolated from proxy pools
  const devinModelsRaw = readJsonFile(join(home, '.config', 'devin', 'models.json'))
  const devinModels = isRecord(devinModelsRaw) ? extractModelIds(devinModelsRaw.models) : []
  for (const model of devinModels) {
    if (isDevinFreeModel(model)) {
      pushPoolOnce(pools, {
        poolId: 'devin_free_models',
        label: 'Devin Free Models (SWE-2)',
        kind: 'rate_limit_only',
        costTier: 'free',
        maxConcurrency: 2,
        defaultCooldownSec: 120
      })
      pushCandidateOnce(candidates, {
        candidateId: `devin:${slugifyProfile(model)}`,
        agent: 'devin',
        profile: model,
        poolId: 'devin_free_models',
        enabled: true,
        allowedTaskTiers: ['light', 'standard'],
        taskAffinity: { light: 85, standard: 80 },
        capabilities: ['code']
      })
    } else {
      pushPoolOnce(pools, {
        poolId: 'devin_code_plan',
        label: 'Devin Code Plan (Resetting Quota Window)',
        kind: 'window',
        costTier: 'subscription',
        maxConcurrency: 2,
        defaultCooldownSec: 120,
        softBudget: {
          window: 'monthly',
          usageProvider: 'devin',
          maxTokens: 200_000_000
        }
      })
      pushCandidateOnce(candidates, {
        candidateId: `devin:${slugifyProfile(model)}`,
        agent: 'devin',
        profile: model,
        poolId: 'devin_code_plan',
        enabled: true,
        ...devinModelDefaults(model)
      })
    }
  }

  // 4. CodeBuddy (~/.codebuddy/models.json)
  const cbModelsRaw = readJsonFile(join(home, '.codebuddy', 'models.json'))
  const cbModels = isRecord(cbModelsRaw) ? extractModelIds(cbModelsRaw.models) : []
  if (cbModels.length > 0) {
    pushPoolOnce(pools, {
      poolId: 'codebuddy_intl_free',
      label: 'CodeBuddy Intl Free (Shared Rate-Limit Pool)',
      kind: 'rate_limit_only',
      costTier: 'free',
      maxConcurrency: 2,
      defaultCooldownSec: 120
    })
    for (const model of cbModels) {
      pushCandidateOnce(candidates, {
        candidateId: `codebuddy:${slugifyProfile(model)}`,
        agent: 'codebuddy',
        profile: model,
        poolId: 'codebuddy_intl_free',
        enabled: true,
        allowedTaskTiers: ['light', 'standard'],
        taskAffinity: { light: 85, standard: 75 },
        capabilities: ['code']
      })
    }
  }

  // 5. Pi (~/.pi/agent/models.json for custom proxies + auth.json/settings.json for official API)
  const piModelsRaw = readJsonFile(join(home, '.pi', 'agent', 'models.json'))
  if (isRecord(piModelsRaw) && isRecord(piModelsRaw.providers)) {
    for (const [providerKey, providerCfg] of Object.entries(piModelsRaw.providers)) {
      if (!isRecord(providerCfg)) {
        continue
      }
      const models = extractModelIds(providerCfg.models)
      if (models.length === 0) {
        continue
      }
      // Custom proxy models share the free rate-limit pool when CodeBuddy intl is present.
      const poolId = pools.some((p) => p.poolId === 'codebuddy_intl_free')
        ? 'codebuddy_intl_free'
        : 'pi_custom_proxy'
      pushPoolOnce(pools, {
        poolId,
        label: 'Pi Custom Proxy Pool',
        kind: 'rate_limit_only',
        costTier: 'free',
        maxConcurrency: 2,
        defaultCooldownSec: 120
      })
      for (const model of models) {
        pushCandidateOnce(candidates, {
          candidateId: `pi:proxy-${slugifyProfile(model)}`,
          agent: 'pi',
          profile: `${providerKey}/${model}`,
          poolId,
          enabled: true,
          allowedTaskTiers: ['light', 'standard'],
          taskAffinity: { light: 80, standard: 72 },
          capabilities: ['code']
        })
      }
    }
  }

  const piAuthRaw = readJsonFile(join(home, '.pi', 'agent', 'auth.json'))
  const piSettingsRaw = readJsonFile(join(home, '.pi', 'agent', 'settings.json'))
  const piAuthProviders = isRecord(piAuthRaw) ? Object.keys(piAuthRaw) : []
  if (piAuthProviders.includes('deepseek')) {
    const defaultModel =
      isRecord(piSettingsRaw) && typeof piSettingsRaw.defaultModel === 'string'
        ? piSettingsRaw.defaultModel.trim()
        : 'deepseek-chat'
    pushPoolOnce(pools, {
      poolId: 'deepseek_official_api',
      label: 'DeepSeek Official API (Per-Token + Off-Peak Discount)',
      kind: 'credits',
      costTier: 'credits',
      maxConcurrency: 4,
      defaultCooldownSec: 120,
      offPeakDiscount: {
        startUtc: '16:30',
        endUtc: '00:30',
        discountMultiplier: 0.5
      },
      softBudget: {
        window: 'daily',
        usageProvider: 'pi',
        modelFilter: defaultModel,
        maxCostUsd: 5
      }
    })
    pushCandidateOnce(candidates, {
      candidateId: `pi:official-${slugifyProfile(defaultModel)}`,
      agent: 'pi',
      profile: `deepseek/${defaultModel}`,
      poolId: 'deepseek_official_api',
      enabled: true,
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: { light: 75, standard: 80, heavy: 80 },
      capabilities: ['code', 'review']
    })
  }

  const draft: AgentQuotaRoutingConfig = {
    schemaVersion: 1,
    pools,
    candidates
  }
  const validated = validateAgentQuotaRoutingConfig(draft)
  if (!validated.ok) {
    throw new Error(`Generated routing config failed validation: ${validated.errors.join('; ')}`)
  }
  return validated.config
}
