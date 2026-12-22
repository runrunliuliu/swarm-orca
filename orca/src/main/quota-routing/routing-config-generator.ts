import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentCandidateConfig,
  AgentQuotaRoutingConfig,
  QuotaActivityScheduleConfig,
  QuotaPoolConfig
} from '../../shared/agent-quota-routing-types'
import { codexRoutingCandidates } from './codex-routing-profiles'
import { validateAgentQuotaRoutingConfig } from './routing-config'

export { preservePoolAdmission } from './pool-admission-refresh'
export { mergeCodexRoutingConfig } from './codex-routing-profiles'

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
): Pick<
  AgentCandidateConfig,
  'allowedTaskTiers' | 'taskAffinity' | 'resetFitBonus' | 'capabilities'
> {
  const lower = model.toLowerCase()
  // Preserve existing admission; "mini" inside "gemini" is not a light-model preference.
  const lightOnly = lower.includes('flash') || lower.includes('mini') || lower.includes('lite')
  const preferLight = /(?:^|[^a-z0-9])(?:flash|mini|lite)(?:$|[^a-z0-9])/.test(lower)
  // Issue #260: while the Devin quota windows near reset, the model that fits
  // the task tier best earns a bounded bonus. Light-preferring models (e.g.
  // DeepSeek V4.1 Flash) score on light; full-tier models (e.g. Gemini 4
  // Neon) score on heavy.
  const resetFitBonus = preferLight
    ? { light: 8, standard: 4 }
    : lightOnly
      ? { light: 6, standard: 3 }
      : { standard: 4, heavy: 8 }
  return {
    allowedTaskTiers: lightOnly ? ['light', 'standard'] : ['light', 'standard', 'heavy'],
    taskAffinity: preferLight
      ? { light: 82, standard: 78 }
      : { light: 75, standard: 85, ...(lightOnly ? {} : { heavy: 88 }) },
    resetFitBonus,
    capabilities: lightOnly ? ['code'] : ['code', 'review']
  }
}

function isDevinFreeModel(model: string): boolean {
  const lower = model.toLowerCase()
  return lower.startsWith('swe-2')
}

/** Flagship models burn quota faster and usually deserve a steeper pace
 *  penalty, so a pool running ahead of schedule sheds them first (issue #434).
 *  Pools that are not live window quota never compute the penalty. */
function paceSensitivityForModel(model: string): number | undefined {
  return /neon|astra/i.test(model) ? 2 : undefined
}

/** Devin family→variant map from `~/.config/devin/config.json`. The launch
 *  spec pins the variant UID (`--model <variant>`), so a candidate is only
 *  verifiable when its family has a configured preferred variant. */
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

/** Proxy-style model ids prefix the international edition with `intl:`
 *  (e.g. RapidProxy's WorkBuddy group); bare ids are the CN edition. */
function isIntlPrefixedModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith('intl:')
}

const DEFAULT_MONTHLY_SOFT_BUDGET_TOKENS = 3_000_000_000

const CODEBUDDY_INTL_FREE_POOL: QuotaPoolConfig = {
  poolId: 'codebuddy_intl_free',
  label: 'CodeBuddy Intl Free (Shared Rate-Limit Pool)',
  kind: 'rate_limit_only',
  costTier: 'free',
  maxConcurrency: 2,
  defaultCooldownSec: 120
}

const CODEBUDDY_CN_POOL: QuotaPoolConfig = {
  poolId: 'codebuddy_cn',
  label: 'CodeBuddy CN (Credits Pool)',
  kind: 'rate_limit_only',
  costTier: 'credits',
  maxConcurrency: 2,
  defaultCooldownSec: 120
}

const PI_CUSTOM_PROXY_POOL: QuotaPoolConfig = {
  poolId: 'pi_custom_proxy',
  label: 'Pi Custom Proxy Pool',
  kind: 'rate_limit_only',
  costTier: 'free',
  maxConcurrency: 2,
  defaultCooldownSec: 120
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

  // 1. Codex (base config, legacy tables and standalone profiles)
  const codex = codexRoutingCandidates(join(home, '.codex'), slugifyProfile)
  if (codex.length) {
    pushPoolOnce(pools, {
      poolId: 'codex_code_plan',
      label: 'Codex Code Plan (Resetting Window)',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 3,
      defaultCooldownSec: 120,
      rateLimitSource: { provider: 'codex', runtime: 'host' }
    })
    candidates.push(...codex)
  }

  if (options.codexOnly) {
    return validateGeneratedConfig(pools, candidates)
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
    const paceSensitivity = paceSensitivityForModel(rawModel)
    pushCandidateOnce(candidates, {
      candidateId: `antigravity:${profileSlug}`,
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

  // 3. Devin (~/.config/devin/models.json) — isolated from proxy pools
  const devinModelsRaw = readJsonFile(join(home, '.config', 'devin', 'models.json'))
  const devinModels = isRecord(devinModelsRaw) ? extractModelIds(devinModelsRaw.models) : []
  const devinVariants = readDevinPreferredVariants(home)
  for (const model of devinModels) {
    // The variant UID is the verifiable modelId; a family without a
    // configured preferred variant stays advisory-only (gate fails closed).
    const variant = devinVariants.get(model)
    const modelIdField = variant ? { modelId: variant } : {}
    if (isDevinFreeModel(model)) {
      pushPoolOnce(pools, {
        poolId: 'devin_free_models',
        label: 'Devin Free Models (SWE-2)',
        kind: 'rate_limit_only',
        costTier: 'free',
        maxConcurrency: 2,
        defaultCooldownSec: 120,
        softBudget: {
          window: 'monthly',
          usageProvider: 'devin',
          modelFilter: 'swe-2',
          maxTokens: DEFAULT_MONTHLY_SOFT_BUDGET_TOKENS
        }
      })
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
          maxTokens: DEFAULT_MONTHLY_SOFT_BUDGET_TOKENS
        }
      })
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

  // 4. CodeBuddy (~/.codebuddy/models.json) — `intl:`-prefixed ids are the
  // international edition's free pool; bare ids are the CN edition's credits.
  const cbModelsRaw = readJsonFile(join(home, '.codebuddy', 'models.json'))
  const cbModels = isRecord(cbModelsRaw) ? extractModelIds(cbModelsRaw.models) : []
  if (cbModels.some(isIntlPrefixedModel)) {
    pushPoolOnce(pools, CODEBUDDY_INTL_FREE_POOL)
  }
  if (cbModels.some((model) => !isIntlPrefixedModel(model))) {
    pushPoolOnce(pools, CODEBUDDY_CN_POOL)
  }
  for (const model of cbModels) {
    pushCandidateOnce(candidates, {
      candidateId: `codebuddy:${slugifyProfile(model)}`,
      agent: 'codebuddy',
      profile: model,
      modelId: model,
      poolId: isIntlPrefixedModel(model) ? CODEBUDDY_INTL_FREE_POOL.poolId : CODEBUDDY_CN_POOL.poolId,
      enabled: true,
      allowedTaskTiers: ['light', 'standard'],
      taskAffinity: { light: 85, standard: 75 },
      capabilities: ['code']
    })
  }

  // 5. Trae CLI (~/.trae/cli/models_cache.json) — membership subscription with no
  // observable quota windows, so the pool is a token soft budget like Devin's.
  // Only DeepSeek-V4.1-Flash is emitted for now; widen TRAE_ROUTED_SLUGS once
  // the other catalog slugs are confirmed to launch through `traecli --model`.
  const TRAE_ROUTED_SLUGS = ['DeepSeek-V4.1-Flash'] as const
  const traeModelsRaw = readJsonFile(join(home, '.trae', 'cli', 'models_cache.json'))
  const traeSlugs = new Set<string>()
  if (isRecord(traeModelsRaw) && Array.isArray(traeModelsRaw.models)) {
    for (const entry of traeModelsRaw.models) {
      if (
        isRecord(entry) &&
        entry.supported_in_api === true &&
        entry.visibility === 'list' &&
        typeof entry.slug === 'string' &&
        entry.slug.trim()
      ) {
        traeSlugs.add(entry.slug.trim())
      }
    }
  }
  const traeRouted = TRAE_ROUTED_SLUGS.filter((slug) => traeSlugs.has(slug))
  if (traeRouted.length > 0) {
    pushPoolOnce(pools, {
      poolId: 'trae_code_plan',
      label: 'Trae Code Plan (Membership Soft-Budget Pool)',
      kind: 'rate_limit_only',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 120,
      softBudget: {
        window: 'monthly',
        usageProvider: 'trae',
        maxTokens: DEFAULT_MONTHLY_SOFT_BUDGET_TOKENS
      }
    })
    for (const slug of traeRouted) {
      pushCandidateOnce(candidates, {
        candidateId: `trae:${slugifyProfile(slug)}`,
        agent: 'trae',
        profile: slug,
        modelId: slug,
        poolId: 'trae_code_plan',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: { light: 75, standard: 85, heavy: 85 },
        capabilities: ['code', 'review']
      })
    }
  }

  // 6. Pi (~/.pi/agent/models.json for custom proxies + auth.json/settings.json for official API)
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
      for (const model of models) {
        // Same edition split as CodeBuddy: `intl:` ids ride the intl free
        // pool, bare ids follow the CN pool when present, else the legacy
        // intl/custom-proxy fallback.
        const pool = isIntlPrefixedModel(model)
          ? CODEBUDDY_INTL_FREE_POOL
          : pools.some((p) => p.poolId === CODEBUDDY_CN_POOL.poolId)
            ? CODEBUDDY_CN_POOL
            : pools.some((p) => p.poolId === CODEBUDDY_INTL_FREE_POOL.poolId)
              ? CODEBUDDY_INTL_FREE_POOL
              : PI_CUSTOM_PROXY_POOL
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
      },
      // Soft-budget ceiling admission (issue #324): auto launches hold once
      // projected usage reaches 90% of the configured budget.
      admission: {
        softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 }
      }
    })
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

// Advisory-only activity weighting (issue #350); `auto` mode ignores it.
const DEFAULT_ACTIVITY_SCHEDULE: QuotaActivityScheduleConfig = {
  timeZone: 'Asia/Singapore',
  weekdayActiveStart: '09:00',
  weekdayActiveEnd: '23:00',
  weekendWeight: 0.45,
  offHoursWeight: 0.2
}

function validateGeneratedConfig(
  pools: QuotaPoolConfig[],
  candidates: AgentCandidateConfig[]
): AgentQuotaRoutingConfig {
  const draft: AgentQuotaRoutingConfig = {
    schemaVersion: 1,
    pools,
    candidates,
    activitySchedule: { ...DEFAULT_ACTIVITY_SCHEDULE }
  }
  const validated = validateAgentQuotaRoutingConfig(draft)
  if (!validated.ok) {
    throw new Error(`Generated routing config failed validation: ${validated.errors.join('; ')}`)
  }
  return validated.config
}

/**
 * Merge only the Trae slice into an existing config: refresh trae candidates'
 * `profile`/`modelId` from a fresh generation, add the `trae_code_plan` pool
 * when candidates reference it, and leave every other pool, candidate and
 * hand-tuned field (admission, softBudget, taskAffinity, activitySchedule)
 * untouched. Same contract as `mergeCodexRoutingConfig`, scoped to `agent:
 * 'trae'`.
 */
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
