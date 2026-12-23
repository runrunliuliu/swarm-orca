import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentCandidateConfig,
  AgentQuotaRoutingConfig,
  QuotaPoolConfig
} from '../../shared/agent-quota-routing-types'
import { codexRoutingCandidates } from './codex-routing-profiles'
import { validateAgentQuotaRoutingConfig } from './routing-config'
import {
  DEFAULT_ACTIVITY_SCHEDULE,
  defaultAntigravityPool,
  defaultCodebuddyCnPool,
  defaultCodebuddyIntlFreePool,
  defaultCodexPool,
  defaultDeepseekOfficialPool,
  defaultDevinCodePlanPool,
  defaultDevinFreePool,
  defaultPiCustomProxyPool,
  defaultTraeCodePlanPool,
  devinModelDefaults,
  paceSensitivityForModel
} from './routing-config-pool-defaults'
import { readTraeRoutedSlugs, traeRoutingEffort } from './trae-routing-profiles'

export { preservePoolAdmission } from './pool-admission-refresh'
export { mergeCodexRoutingConfig } from './codex-routing-profiles'
export { mergeTraeRoutingConfig } from './trae-routing-profiles'

export type GenerateRoutingConfigOptions = {
  codexOnly?: boolean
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
    const candidate =
      typeof item === 'string'
        ? item
        : isRecord(item)
          ? typeof item.id === 'string'
            ? item.id
            : typeof item.name === 'string'
              ? item.name
              : typeof item.model === 'string'
                ? item.model
                : null
          : null
    if (candidate && candidate.trim()) {
      ids.push(candidate.trim())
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

function isDevinFreeModel(model: string): boolean {
  return model.toLowerCase().startsWith('swe-2')
}

function readDevinPreferredVariants(home: string): ReadonlyMap<string, string> {
  const config = readJsonFile(join(home, '.config', 'devin', 'config.json'))
  const preferred = new Map<string, string>()
  if (
    isRecord(config) &&
    isRecord(config.agent) &&
    isRecord(config.agent.preferred_family_models)
  ) {
    for (const [family, variant] of Object.entries(config.agent.preferred_family_models)) {
      if (typeof family === 'string' && typeof variant === 'string' && variant.trim()) {
        preferred.set(family, variant.trim())
      }
    }
  }
  return preferred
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

function isIntlPrefixedModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith('intl:')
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

  // 1. Codex
  const codex = codexRoutingCandidates(join(home, '.codex'), slugifyProfile)
  if (codex.length) {
    pushPoolOnce(pools, defaultCodexPool())
    candidates.push(...codex)
  }
  if (options.codexOnly) {
    return validateGeneratedConfig(pools, candidates)
  }

  // 2. Antigravity
  const agySettings = readJsonFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'))
  if (isRecord(agySettings)) {
    pushPoolOnce(pools, defaultAntigravityPool())
    const rawModel = typeof agySettings.model === 'string' ? agySettings.model.trim() : 'default'
    const paceSensitivity = paceSensitivityForModel(rawModel)
    pushCandidateOnce(candidates, {
      candidateId: `antigravity:${slugifyProfile(rawModel) || 'default'}`,
      agent: 'antigravity',
      profile: rawModel || 'default',
      poolId: 'antigravity_code_plan',
      enabled: true,
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: { light: 80, standard: 85, heavy: 85 },
      ...(paceSensitivity !== undefined ? { paceSensitivity } : {}),
      capabilities: ['code', 'review']
    })
  }

  // 3. Devin — isolated from proxy pools
  const devinModelsRaw = readJsonFile(join(home, '.config', 'devin', 'models.json'))
  const devinModels = isRecord(devinModelsRaw) ? extractModelIds(devinModelsRaw.models) : []
  const devinVariants = readDevinPreferredVariants(home)
  for (const model of devinModels) {
    const variant = devinVariants.get(model)
    const modelIdField = variant ? { modelId: variant } : {}
    if (isDevinFreeModel(model)) {
      pushPoolOnce(pools, defaultDevinFreePool())
      pushCandidateOnce(candidates, {
        candidateId: `devin:${slugifyProfile(model)}`,
        agent: 'devin',
        profile: model,
        ...modelIdField,
        poolId: 'devin_free_models',
        enabled: true,
        allowedTaskTiers: ['light', 'standard'],
        taskAffinity: { light: 85, standard: 80 },
        capabilities: ['code']
      })
    } else {
      pushPoolOnce(pools, defaultDevinCodePlanPool())
      const paceSensitivity = paceSensitivityForModel(model)
      pushCandidateOnce(candidates, {
        candidateId: `devin:${slugifyProfile(model)}`,
        agent: 'devin',
        profile: model,
        ...modelIdField,
        poolId: 'devin_code_plan',
        enabled: true,
        ...devinModelDefaults(model),
        ...(paceSensitivity !== undefined ? { paceSensitivity } : {})
      })
    }
  }

  // 4. CodeBuddy — `intl:`-prefixed ids route to intl free; bare ids route to CN credits.
  const cbModelsRaw = readJsonFile(join(home, '.codebuddy', 'models.json'))
  const cbModels = isRecord(cbModelsRaw) ? extractModelIds(cbModelsRaw.models) : []
  if (cbModels.some(isIntlPrefixedModel)) {
    pushPoolOnce(pools, defaultCodebuddyIntlFreePool())
  }
  if (cbModels.some((model) => !isIntlPrefixedModel(model))) {
    pushPoolOnce(pools, defaultCodebuddyCnPool())
  }
  for (const model of cbModels) {
    pushCandidateOnce(candidates, {
      candidateId: `codebuddy:${slugifyProfile(model)}`,
      agent: 'codebuddy',
      profile: model,
      modelId: model,
      poolId: isIntlPrefixedModel(model) ? 'codebuddy_intl_free' : 'codebuddy_cn',
      enabled: true,
      allowedTaskTiers: ['light', 'standard'],
      taskAffinity: { light: 85, standard: 75 },
      capabilities: ['code']
    })
  }

  // 5. Trae CLI
  const traeRouted = readTraeRoutedSlugs(home)
  if (traeRouted.length > 0) {
    pushPoolOnce(pools, defaultTraeCodePlanPool())
    for (const slug of traeRouted) {
      const reasoningEffort = traeRoutingEffort(slug)
      pushCandidateOnce(candidates, {
        candidateId: `trae:${slugifyProfile(slug)}`,
        agent: 'trae',
        profile: slug,
        modelId: slug,
        poolId: 'trae_code_plan',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: { light: 75, standard: 85, heavy: 85 },
        capabilities: ['code', 'review'],
        ...(reasoningEffort ? { reasoningEffort } : {})
      })
    }
  }

  // 6. Pi (custom proxies + official API)
  const piModelsRaw = readJsonFile(join(home, '.pi', 'agent', 'models.json'))
  if (isRecord(piModelsRaw) && isRecord(piModelsRaw.providers)) {
    for (const [providerKey, providerCfg] of Object.entries(piModelsRaw.providers)) {
      const models = isRecord(providerCfg) ? extractModelIds(providerCfg.models) : []
      for (const model of models) {
        const pool = isIntlPrefixedModel(model)
          ? defaultCodebuddyIntlFreePool()
          : pools.some((p) => p.poolId === 'codebuddy_cn')
            ? defaultCodebuddyCnPool()
            : pools.some((p) => p.poolId === 'codebuddy_intl_free')
              ? defaultCodebuddyIntlFreePool()
              : defaultPiCustomProxyPool()
        pushPoolOnce(pools, pool)
        const selector = `${providerKey}/${model}`
        pushCandidateOnce(candidates, {
          candidateId: `pi:proxy-${slugifyProfile(model)}`,
          agent: 'pi',
          profile: selector,
          modelId: selector,
          poolId: pool.poolId,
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
  if (isRecord(piAuthRaw) && Object.keys(piAuthRaw).includes('deepseek')) {
    const defaultModel =
      isRecord(piSettingsRaw) && typeof piSettingsRaw.defaultModel === 'string'
        ? piSettingsRaw.defaultModel.trim()
        : 'deepseek-chat'
    pushPoolOnce(pools, defaultDeepseekOfficialPool(defaultModel))
    const officialSelector = `deepseek/${defaultModel}`
    pushCandidateOnce(candidates, {
      candidateId: `pi:official-${slugifyProfile(defaultModel)}`,
      agent: 'pi',
      profile: officialSelector,
      modelId: officialSelector,
      poolId: 'deepseek_official_api',
      enabled: true,
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: { light: 75, standard: 80, heavy: 80 },
      capabilities: ['code', 'review']
    })
  }

  return validateGeneratedConfig(pools, candidates)
}

function validateGeneratedConfig(
  pools: QuotaPoolConfig[],
  candidates: AgentCandidateConfig[]
): AgentQuotaRoutingConfig {
  const validated = validateAgentQuotaRoutingConfig({
    schemaVersion: 1,
    pools,
    candidates,
    activitySchedule: { ...DEFAULT_ACTIVITY_SCHEDULE }
  })
  if (!validated.ok) {
    throw new Error(`Generated routing config failed validation: ${validated.errors.join('; ')}`)
  }
  return validated.config
}
