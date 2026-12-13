import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AgentCandidateConfig,
  AgentQuotaRoutingConfig,
  QuotaCostTier,
  QuotaPoolConfig,
  QuotaPoolKind,
  QuotaPoolOffPeakDiscount,
  QuotaPoolRateLimitSource,
  QuotaPoolSoftBudgetConfig,
  QuotaRateLimitProvider,
  SoftBudgetUsageProvider,
  TaskTier
} from '../../shared/agent-quota-routing-types'

export const AGENT_QUOTA_ROUTING_CONFIG_FILENAME = 'agent-quota-routing.json'

const VALID_POOL_KINDS: ReadonlySet<string> = new Set<QuotaPoolKind>([
  'window',
  'rate_limit_only',
  'credits'
])
const VALID_COST_TIERS: ReadonlySet<string> = new Set<QuotaCostTier>([
  'free',
  'subscription',
  'credits'
])
const VALID_TASK_TIERS: ReadonlySet<string> = new Set<TaskTier>(['light', 'standard', 'heavy'])
const VALID_RATE_LIMIT_PROVIDERS: ReadonlySet<string> = new Set<QuotaRateLimitProvider>([
  'codex',
  'antigravity',
  'gemini',
  'claude',
  'cursor',
  'grok',
  'kimi',
  'minimax',
  'opencode-go',
  'zcode'
])
const VALID_BUDGET_WINDOWS: ReadonlySet<string> = new Set<QuotaPoolSoftBudgetConfig['window']>([
  'daily',
  'weekly',
  'monthly'
])
const VALID_SOFT_BUDGET_PROVIDERS: ReadonlySet<string> = new Set<SoftBudgetUsageProvider>([
  'pi',
  'devin',
  'codebuddy'
])
const UTC_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export type RoutingConfigValidationResult =
  | { ok: true; config: AgentQuotaRoutingConfig }
  | { ok: false; errors: string[] }

export type RoutingConfigLoadResult =
  | { status: 'loaded'; configPath: string; config: AgentQuotaRoutingConfig; error: null }
  | { status: 'missing'; configPath: string; config: null; error: null }
  | { status: 'invalid'; configPath: string; config: null; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isQuotaPoolKind(value: unknown): value is QuotaPoolKind {
  return typeof value === 'string' && VALID_POOL_KINDS.has(value)
}

function isQuotaCostTier(value: unknown): value is QuotaCostTier {
  return typeof value === 'string' && VALID_COST_TIERS.has(value)
}

function isTaskTier(value: unknown): value is TaskTier {
  return typeof value === 'string' && VALID_TASK_TIERS.has(value)
}

function isQuotaRateLimitProvider(value: unknown): value is QuotaRateLimitProvider {
  return typeof value === 'string' && VALID_RATE_LIMIT_PROVIDERS.has(value)
}

function isBudgetWindow(value: unknown): value is QuotaPoolSoftBudgetConfig['window'] {
  return typeof value === 'string' && VALID_BUDGET_WINDOWS.has(value)
}

function isSoftBudgetUsageProvider(value: unknown): value is SoftBudgetUsageProvider {
  return typeof value === 'string' && VALID_SOFT_BUDGET_PROVIDERS.has(value)
}

function isUtcTimeString(value: unknown): value is string {
  return typeof value === 'string' && UTC_TIME_RE.test(value)
}

function getErrnoCode(error: unknown): string | null {
  if (isRecord(error) && typeof error.code === 'string') {
    return error.code
  }
  return null
}

function validateRateLimitSource(
  raw: unknown,
  prefix: string,
  errors: string[]
): QuotaPoolRateLimitSource | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!isRecord(raw)) {
    errors.push(`${prefix}.rateLimitSource must be an object`)
    return undefined
  }
  if (!isQuotaRateLimitProvider(raw.provider)) {
    errors.push(`${prefix}.rateLimitSource.provider is invalid`)
    return undefined
  }
  const source: QuotaPoolRateLimitSource = {
    provider: raw.provider
  }
  if (raw.runtime !== undefined) {
    if (raw.runtime !== 'host' && raw.runtime !== 'wsl') {
      errors.push(`${prefix}.rateLimitSource.runtime must be "host" or "wsl"`)
    } else {
      source.runtime = raw.runtime
    }
  }
  if (raw.bucket !== undefined) {
    if (!isNonEmptyString(raw.bucket)) {
      errors.push(`${prefix}.rateLimitSource.bucket must be a non-empty string`)
    } else {
      source.bucket = raw.bucket.trim()
    }
  }
  return source
}

function validateSoftBudget(
  raw: unknown,
  prefix: string,
  errors: string[]
): QuotaPoolSoftBudgetConfig | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!isRecord(raw)) {
    errors.push(`${prefix}.softBudget must be an object`)
    return undefined
  }
  if (!isBudgetWindow(raw.window)) {
    errors.push(`${prefix}.softBudget.window must be "daily", "weekly", or "monthly"`)
  }
  if (!isSoftBudgetUsageProvider(raw.usageProvider)) {
    errors.push(`${prefix}.softBudget.usageProvider must be "pi", "devin", or "codebuddy"`)
  }
  if (raw.modelFilter !== undefined && !isNonEmptyString(raw.modelFilter)) {
    errors.push(`${prefix}.softBudget.modelFilter must be a non-empty string`)
  }
  if (raw.providerFilter !== undefined && !isNonEmptyString(raw.providerFilter)) {
    errors.push(`${prefix}.softBudget.providerFilter must be a non-empty string`)
  }
  if (raw.maxTokens !== undefined && !isPositiveFiniteNumber(raw.maxTokens)) {
    errors.push(`${prefix}.softBudget.maxTokens must be a positive number`)
  }
  if (raw.maxCostUsd !== undefined && !isPositiveFiniteNumber(raw.maxCostUsd)) {
    errors.push(`${prefix}.softBudget.maxCostUsd must be a positive number`)
  }
  if (raw.maxTokens === undefined && raw.maxCostUsd === undefined) {
    errors.push(`${prefix}.softBudget must specify at least one of maxTokens or maxCostUsd`)
  }
  if (
    (raw.usageProvider === 'devin' || raw.usageProvider === 'codebuddy') &&
    raw.maxTokens === undefined
  ) {
    errors.push(`${prefix}.softBudget.maxTokens is required for "${raw.usageProvider}"`)
  }
  if (!isBudgetWindow(raw.window) || !isSoftBudgetUsageProvider(raw.usageProvider)) {
    return undefined
  }
  return {
    window: raw.window,
    usageProvider: raw.usageProvider,
    ...(isNonEmptyString(raw.modelFilter) ? { modelFilter: raw.modelFilter.trim() } : {}),
    ...(isNonEmptyString(raw.providerFilter)
      ? { providerFilter: raw.providerFilter.trim() }
      : {}),
    ...(isPositiveFiniteNumber(raw.maxTokens) ? { maxTokens: raw.maxTokens } : {}),
    ...(isPositiveFiniteNumber(raw.maxCostUsd) ? { maxCostUsd: raw.maxCostUsd } : {})
  }
}

function validateOffPeakDiscount(
  raw: unknown,
  prefix: string,
  errors: string[]
): QuotaPoolOffPeakDiscount | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!isRecord(raw)) {
    errors.push(`${prefix}.offPeakDiscount must be an object`)
    return undefined
  }
  if (!isUtcTimeString(raw.startUtc)) {
    errors.push(`${prefix}.offPeakDiscount.startUtc must be "HH:MM" in 24h UTC`)
  }
  if (!isUtcTimeString(raw.endUtc)) {
    errors.push(`${prefix}.offPeakDiscount.endUtc must be "HH:MM" in 24h UTC`)
  }
  if (
    typeof raw.discountMultiplier !== 'number' ||
    !Number.isFinite(raw.discountMultiplier) ||
    raw.discountMultiplier <= 0 ||
    raw.discountMultiplier >= 1
  ) {
    errors.push(`${prefix}.offPeakDiscount.discountMultiplier must be a number in (0, 1)`)
  }
  if (
    !isUtcTimeString(raw.startUtc) ||
    !isUtcTimeString(raw.endUtc) ||
    typeof raw.discountMultiplier !== 'number' ||
    !Number.isFinite(raw.discountMultiplier) ||
    raw.discountMultiplier <= 0 ||
    raw.discountMultiplier >= 1
  ) {
    return undefined
  }
  return {
    startUtc: raw.startUtc,
    endUtc: raw.endUtc,
    discountMultiplier: raw.discountMultiplier
  }
}

export function validateAgentQuotaRoutingConfig(raw: unknown): RoutingConfigValidationResult {
  const errors: string[] = []
  if (!isRecord(raw)) {
    return { ok: false, errors: ['Config root must be a JSON object'] }
  }
  if (raw.schemaVersion !== 1) {
    errors.push('schemaVersion must be 1')
  }
  if (!Array.isArray(raw.pools)) {
    errors.push('pools must be an array')
  }
  if (!Array.isArray(raw.candidates)) {
    errors.push('candidates must be an array')
  }
  if (errors.length > 0 || !Array.isArray(raw.pools) || !Array.isArray(raw.candidates)) {
    return { ok: false, errors }
  }

  const pools: QuotaPoolConfig[] = []
  const poolIds = new Set<string>()
  for (let i = 0; i < raw.pools.length; i += 1) {
    const entry = raw.pools[i]
    const prefix = `pools[${i}]`
    if (!isRecord(entry)) {
      errors.push(`${prefix} must be an object`)
      continue
    }
    if (!isNonEmptyString(entry.poolId)) {
      errors.push(`${prefix}.poolId must be a non-empty string`)
      continue
    }
    const poolId = entry.poolId.trim()
    if (poolIds.has(poolId)) {
      errors.push(`${prefix}.poolId "${poolId}" is duplicated`)
      continue
    }
    if (!isNonEmptyString(entry.label)) {
      errors.push(`${prefix}.label must be a non-empty string`)
    }
    if (!isQuotaPoolKind(entry.kind)) {
      errors.push(`${prefix}.kind must be "window", "rate_limit_only", or "credits"`)
    }
    if (!isQuotaCostTier(entry.costTier)) {
      errors.push(`${prefix}.costTier must be "free", "subscription", or "credits"`)
    }
    if (!isPositiveInteger(entry.maxConcurrency)) {
      errors.push(`${prefix}.maxConcurrency must be an integer >= 1`)
    }
    if (!isNonNegativeFiniteNumber(entry.defaultCooldownSec)) {
      errors.push(`${prefix}.defaultCooldownSec must be a finite number >= 0`)
    }

    const rateLimitSource = validateRateLimitSource(entry.rateLimitSource, prefix, errors)
    const softBudget = validateSoftBudget(entry.softBudget, prefix, errors)
    const offPeakDiscount = validateOffPeakDiscount(entry.offPeakDiscount, prefix, errors)

    poolIds.add(poolId)
    if (
      isNonEmptyString(entry.label) &&
      isQuotaPoolKind(entry.kind) &&
      isQuotaCostTier(entry.costTier) &&
      isPositiveInteger(entry.maxConcurrency) &&
      isNonNegativeFiniteNumber(entry.defaultCooldownSec)
    ) {
      pools.push({
        poolId,
        label: entry.label.trim(),
        kind: entry.kind,
        costTier: entry.costTier,
        maxConcurrency: entry.maxConcurrency,
        defaultCooldownSec: entry.defaultCooldownSec,
        ...(rateLimitSource ? { rateLimitSource } : {}),
        ...(softBudget ? { softBudget } : {}),
        ...(offPeakDiscount ? { offPeakDiscount } : {})
      })
    }
  }

  const candidates: AgentCandidateConfig[] = []
  const candidateIds = new Set<string>()
  for (let i = 0; i < raw.candidates.length; i += 1) {
    const entry = raw.candidates[i]
    const prefix = `candidates[${i}]`
    if (!isRecord(entry)) {
      errors.push(`${prefix} must be an object`)
      continue
    }
    if (!isNonEmptyString(entry.candidateId)) {
      errors.push(`${prefix}.candidateId must be a non-empty string`)
      continue
    }
    const candidateId = entry.candidateId.trim()
    if (candidateIds.has(candidateId)) {
      errors.push(`${prefix}.candidateId "${candidateId}" is duplicated`)
      continue
    }
    if (!isNonEmptyString(entry.agent)) {
      errors.push(`${prefix}.agent must be a non-empty string`)
    }
    if (!isNonEmptyString(entry.profile)) {
      errors.push(`${prefix}.profile must be a non-empty string`)
    }
    const modelFields: Pick<AgentCandidateConfig, 'modelId' | 'reasoningEffort'> = {}
    for (const key of ['modelId', 'reasoningEffort'] as const) {
      if (isNonEmptyString(entry[key])) {
        modelFields[key] = entry[key].trim()
      } else if (entry[key] !== undefined) {
        errors.push(`${prefix}.${key} must be a non-empty string`)
      }
    }
    if (!isNonEmptyString(entry.poolId)) {
      errors.push(`${prefix}.poolId must be a non-empty string`)
    } else if (!poolIds.has(entry.poolId.trim())) {
      errors.push(`${prefix}.poolId "${entry.poolId.trim()}" does not match any defined pool`)
    }
    if (typeof entry.enabled !== 'boolean') {
      errors.push(`${prefix}.enabled must be a boolean`)
    }

    const allowedTaskTiers: TaskTier[] = []
    if (!Array.isArray(entry.allowedTaskTiers) || entry.allowedTaskTiers.length === 0) {
      errors.push(`${prefix}.allowedTaskTiers must be a non-empty array`)
    } else {
      for (const tier of entry.allowedTaskTiers) {
        if (!isTaskTier(tier)) {
          errors.push(`${prefix}.allowedTaskTiers contains invalid tier "${String(tier)}"`)
        } else if (!allowedTaskTiers.includes(tier)) {
          allowedTaskTiers.push(tier)
        }
      }
    }

    const taskAffinity: Partial<Record<TaskTier, number>> = {}
    if (!isRecord(entry.taskAffinity)) {
      errors.push(`${prefix}.taskAffinity must be an object`)
    } else {
      for (const [tier, score] of Object.entries(entry.taskAffinity)) {
        if (!isTaskTier(tier)) {
          errors.push(`${prefix}.taskAffinity contains invalid tier "${tier}"`)
          continue
        }
        if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) {
          errors.push(`${prefix}.taskAffinity.${tier} must be a number in [0, 100]`)
          continue
        }
        taskAffinity[tier] = score
      }
    }

    let capabilities: string[] | undefined
    if (entry.capabilities !== undefined) {
      if (!Array.isArray(entry.capabilities)) {
        errors.push(`${prefix}.capabilities must be an array of strings`)
      } else {
        capabilities = []
        for (const cap of entry.capabilities) {
          if (!isNonEmptyString(cap)) {
            errors.push(`${prefix}.capabilities entries must be non-empty strings`)
          } else {
            capabilities.push(cap.trim())
          }
        }
      }
    }

    candidateIds.add(candidateId)
    if (
      isNonEmptyString(entry.agent) &&
      isNonEmptyString(entry.profile) &&
      isNonEmptyString(entry.poolId) &&
      poolIds.has(entry.poolId.trim()) &&
      typeof entry.enabled === 'boolean' &&
      allowedTaskTiers.length > 0 &&
      isRecord(entry.taskAffinity)
    ) {
      candidates.push({
        candidateId,
        agent: entry.agent.trim(),
        profile: entry.profile.trim(),
        ...modelFields,
        poolId: entry.poolId.trim(),
        enabled: entry.enabled,
        allowedTaskTiers,
        taskAffinity,
        ...(capabilities ? { capabilities } : {})
      })
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return {
    ok: true,
    config: {
      schemaVersion: 1,
      pools,
      candidates
    }
  }
}

export function resolveAgentQuotaRoutingConfigPath(userDataDir: string): string {
  return join(userDataDir, AGENT_QUOTA_ROUTING_CONFIG_FILENAME)
}

export function loadAgentQuotaRoutingConfig(userDataDir: string): RoutingConfigLoadResult {
  const configPath = resolveAgentQuotaRoutingConfigPath(userDataDir)
  let content: string
  try {
    content = readFileSync(configPath, 'utf-8')
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return { status: 'missing', configPath, config: null, error: null }
    }
    return {
      status: 'invalid',
      configPath,
      config: null,
      error: error instanceof Error ? error.message : String(error)
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (error) {
    return {
      status: 'invalid',
      configPath,
      config: null,
      error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  const validation = validateAgentQuotaRoutingConfig(parsed)
  if (!validation.ok) {
    return {
      status: 'invalid',
      configPath,
      config: null,
      error: validation.errors.join('; ')
    }
  }

  return {
    status: 'loaded',
    configPath,
    config: validation.config,
    error: null
  }
}
