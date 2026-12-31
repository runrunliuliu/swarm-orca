import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AGENT_QUOTA_RESET_FIT_MAX_POINTS,
  type AgentCandidateConfig,
  type AgentQuotaRoutingConfig,
  type PoolManualActivityPolicy,
  type QuotaCostTier,
  type QuotaPoolConfig,
  type QuotaPoolKind,
  type TaskTier
} from '../../shared/agent-quota-routing-types'
import {
  isRecord,
  isNonEmptyString,
  validateRateLimitSource,
  validateSoftBudget,
  validateOffPeakDiscount,
  validateAdmission,
  validateActivitySchedule
} from './pool-config-validation'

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
export type RoutingConfigValidationResult =
  | { ok: true; config: AgentQuotaRoutingConfig }
  | { ok: false; errors: string[] }

export type RoutingConfigLoadResult =
  | { status: 'loaded'; configPath: string; config: AgentQuotaRoutingConfig; error: null }
  | { status: 'missing'; configPath: string; config: null; error: null }
  | { status: 'invalid'; configPath: string; config: null; error: string }

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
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

function getErrnoCode(error: unknown): string | null {
  if (isRecord(error) && typeof error.code === 'string') {
    return error.code
  }
  return null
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

  const activitySchedule = validateActivitySchedule(
    raw.activitySchedule,
    'activitySchedule',
    errors
  )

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
    const admission = validateAdmission(
      entry.admission,
      prefix,
      errors,
      entry.softBudget !== undefined
    )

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
        ...(offPeakDiscount ? { offPeakDiscount } : {}),
        ...(admission ? { admission } : {})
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

    const resetFitBonus: Partial<Record<TaskTier, number>> = {}
    if (entry.resetFitBonus !== undefined) {
      if (!isRecord(entry.resetFitBonus)) {
        errors.push(`${prefix}.resetFitBonus must be an object`)
      } else {
        for (const [tier, score] of Object.entries(entry.resetFitBonus)) {
          if (!isTaskTier(tier)) {
            errors.push(`${prefix}.resetFitBonus contains invalid tier "${tier}"`)
            continue
          }
          if (
            typeof score !== 'number' ||
            !Number.isFinite(score) ||
            score < 0 ||
            score > AGENT_QUOTA_RESET_FIT_MAX_POINTS
          ) {
            errors.push(
              `${prefix}.resetFitBonus.${tier} must be a number in [0, ${AGENT_QUOTA_RESET_FIT_MAX_POINTS}]`
            )
            continue
          }
          resetFitBonus[tier] = score
        }
      }
    }

    let paceSensitivity: number | undefined
    if (entry.paceSensitivity !== undefined) {
      if (
        typeof entry.paceSensitivity !== 'number' ||
        !Number.isFinite(entry.paceSensitivity) ||
        entry.paceSensitivity < 0 ||
        entry.paceSensitivity > 5
      ) {
        errors.push(`${prefix}.paceSensitivity must be a number in [0, 5]`)
      } else {
        paceSensitivity = entry.paceSensitivity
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
        ...(Object.keys(resetFitBonus).length > 0 ? { resetFitBonus } : {}),
        ...(paceSensitivity !== undefined ? { paceSensitivity } : {}),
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
      candidates,
      ...(activitySchedule ? { activitySchedule } : {})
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

/** Mutate one pool's raw JSON object in place, then re-validate the whole
 *  document and write back via tmp+rename. Returns false — writing nothing —
 *  for a missing/invalid file, an unknown pool, or a `mutate` that refuses. */
function updatePoolConfig(
  userDataDir: string,
  poolId: string,
  mutate: (pool: Record<string, unknown>) => boolean
): boolean {
  const configPath = resolveAgentQuotaRoutingConfigPath(userDataDir)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch {
    return false
  }
  if (!isRecord(raw) || !Array.isArray(raw.pools)) {
    return false
  }
  const pool = raw.pools.find(
    (entry): entry is Record<string, unknown> => isRecord(entry) && entry.poolId === poolId
  )
  if (!pool || !mutate(pool)) {
    return false
  }
  if (!validateAgentQuotaRoutingConfig(raw).ok) {
    return false
  }
  const tmpPath = `${configPath}.tmp.${process.pid}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf-8')
    renameSync(tmpPath, configPath)
  } catch {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Best-effort cleanup; the original config file is untouched either way.
    }
    return false
  }
  return true
}

/** Update one pool's `admission.manualActivityPolicy` in place (issue #596).
 *  Reads the raw JSON object so unrelated fields and key order survive, then
 *  re-validates the whole document and writes back via tmp+rename. Returns
 *  false — writing nothing — for a missing/invalid file, an unknown pool, a
 *  pool without `admission`, or an invalid policy value. */
export function updatePoolManualActivityPolicy(
  userDataDir: string,
  poolId: string,
  policy: PoolManualActivityPolicy
): boolean {
  if (policy !== 'hold' && policy !== 'allow_parallel') {
    return false
  }
  return updatePoolConfig(userDataDir, poolId, (pool) => {
    if (!isRecord(pool.admission)) {
      return false
    }
    pool.admission.manualActivityPolicy = policy
    return true
  })
}

/** Update one pool's `offPeakDiscount.onlyDuringOffPeak` in place (issue #766).
 *  Same raw-JSON preserve-and-revalidate contract as the admission policy
 *  update; refuses pools without an `offPeakDiscount` block. */
export function updatePoolOffPeakOnly(
  userDataDir: string,
  poolId: string,
  onlyDuringOffPeak: boolean
): boolean {
  return updatePoolConfig(userDataDir, poolId, (pool) => {
    if (!isRecord(pool.offPeakDiscount)) {
      return false
    }
    pool.offPeakDiscount.onlyDuringOffPeak = onlyDuringOffPeak
    return true
  })
}
