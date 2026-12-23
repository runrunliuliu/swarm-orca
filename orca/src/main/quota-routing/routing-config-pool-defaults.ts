import type {
  AgentCandidateConfig,
  QuotaActivityScheduleConfig,
  QuotaPoolAdmissionSoftBudget,
  QuotaPoolAdmissionWindow,
  QuotaPoolConfig
} from '../../shared/agent-quota-routing-types'

// Conservative admission defaults for newly generated pools.
// Policy-ceiling `maxTokens` defaults are sized to plan tiers (not derived from
// local usage stats, which are for post-hoc calibration only).
const FIVE_HOUR_WEEKLY_ADMISSION_WINDOWS: readonly QuotaPoolAdmissionWindow[] = [
  { windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 },
  { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
]
const DAILY_WEEKLY_ADMISSION_WINDOWS: readonly QuotaPoolAdmissionWindow[] = [
  { windowMinutes: 1440, userReservePercent: 30, taskBufferPercent: 15 },
  { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
]
const DEFAULT_SOFT_BUDGET_ADMISSION: QuotaPoolAdmissionSoftBudget = {
  maxUsedPercent: 90,
  inFlightTaskPercent: 5
}

export const DEFAULT_MONTHLY_SOFT_BUDGET_TOKENS = 3_000_000_000
const DEFAULT_CODEBUDDY_MONTHLY_MAX_TOKENS = 30_000_000
const DEFAULT_PI_PROXY_MONTHLY_MAX_TOKENS = 200_000_000

// Advisory-only activity weighting (issue #350); `auto` mode ignores it.
export const DEFAULT_ACTIVITY_SCHEDULE: QuotaActivityScheduleConfig = {
  timeZone: 'Asia/Singapore',
  weekdayActiveStart: '09:00',
  weekdayActiveEnd: '23:00',
  weekendWeight: 0.45,
  offHoursWeight: 0.2
}

function cloneAdmissionWindows(
  windows: readonly QuotaPoolAdmissionWindow[]
): QuotaPoolAdmissionWindow[] {
  return windows.map((window) => ({ ...window }))
}

export function defaultCodexPool(): QuotaPoolConfig {
  return {
    poolId: 'codex_code_plan',
    label: 'Codex Code Plan (Resetting Window)',
    kind: 'window',
    costTier: 'subscription',
    maxConcurrency: 3,
    defaultCooldownSec: 120,
    rateLimitSource: { provider: 'codex', runtime: 'host' },
    admission: { windows: cloneAdmissionWindows(FIVE_HOUR_WEEKLY_ADMISSION_WINDOWS) }
  }
}

export function defaultAntigravityPool(): QuotaPoolConfig {
  return {
    poolId: 'antigravity_code_plan',
    label: 'Antigravity Code Plan (Live Quota)',
    kind: 'window',
    costTier: 'subscription',
    maxConcurrency: 2,
    defaultCooldownSec: 120,
    rateLimitSource: { provider: 'antigravity' },
    admission: { windows: cloneAdmissionWindows(FIVE_HOUR_WEEKLY_ADMISSION_WINDOWS) }
  }
}

export function defaultDevinFreePool(): QuotaPoolConfig {
  return {
    poolId: 'devin_free_models',
    label: 'Devin Free Models (SWE-2)',
    kind: 'rate_limit_only',
    costTier: 'free',
    maxConcurrency: 2,
    defaultCooldownSec: 120,
    softBudget: {
      window: 'monthly',
      usageProvider: 'devin',
      modelFilter: 'swe-2-flash',
      maxTokens: DEFAULT_MONTHLY_SOFT_BUDGET_TOKENS
    },
    admission: { softBudget: { ...DEFAULT_SOFT_BUDGET_ADMISSION } }
  }
}

export function defaultDevinCodePlanPool(): QuotaPoolConfig {
  return {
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
    },
    admission: { windows: cloneAdmissionWindows(DAILY_WEEKLY_ADMISSION_WINDOWS) }
  }
}

export function defaultCodebuddyIntlFreePool(): QuotaPoolConfig {
  return {
    poolId: 'codebuddy_intl_free',
    label: 'CodeBuddy Intl Free (Shared Rate-Limit Pool)',
    kind: 'rate_limit_only',
    costTier: 'free',
    maxConcurrency: 2,
    defaultCooldownSec: 120,
    softBudget: {
      window: 'monthly',
      usageProvider: 'codebuddy',
      maxTokens: DEFAULT_CODEBUDDY_MONTHLY_MAX_TOKENS
    },
    admission: { softBudget: { ...DEFAULT_SOFT_BUDGET_ADMISSION } }
  }
}

export function defaultCodebuddyCnPool(): QuotaPoolConfig {
  return {
    poolId: 'codebuddy_cn',
    label: 'CodeBuddy CN (Credits Pool)',
    kind: 'rate_limit_only',
    costTier: 'credits',
    maxConcurrency: 2,
    defaultCooldownSec: 120,
    softBudget: {
      window: 'monthly',
      usageProvider: 'codebuddy',
      maxTokens: DEFAULT_CODEBUDDY_MONTHLY_MAX_TOKENS
    },
    admission: { softBudget: { ...DEFAULT_SOFT_BUDGET_ADMISSION } }
  }
}

export function defaultTraeCodePlanPool(): QuotaPoolConfig {
  return {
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
    },
    admission: { softBudget: { ...DEFAULT_SOFT_BUDGET_ADMISSION } }
  }
}

export function defaultPiCustomProxyPool(): QuotaPoolConfig {
  return {
    poolId: 'pi_custom_proxy',
    label: 'Pi Custom Proxy Pool',
    kind: 'rate_limit_only',
    costTier: 'free',
    maxConcurrency: 2,
    defaultCooldownSec: 120,
    softBudget: {
      window: 'monthly',
      usageProvider: 'pi',
      maxTokens: DEFAULT_PI_PROXY_MONTHLY_MAX_TOKENS
    },
    admission: { softBudget: { ...DEFAULT_SOFT_BUDGET_ADMISSION } }
  }
}

export function defaultDeepseekOfficialPool(defaultModel: string): QuotaPoolConfig {
  return {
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
    admission: { softBudget: { ...DEFAULT_SOFT_BUDGET_ADMISSION } }
  }
}

export function devinModelDefaults(
  model: string
): Pick<
  AgentCandidateConfig,
  'allowedTaskTiers' | 'taskAffinity' | 'resetFitBonus' | 'capabilities'
> {
  const lower = model.toLowerCase()
  // Preserve existing admission; "mini" inside "gemini" is not a light-model preference.
  const lightOnly = lower.includes('flash') || lower.includes('mini') || lower.includes('lite')
  const preferLight = /(?:^|[^a-z0-9])(?:flash|mini|lite)(?:$|[^a-z0-9])/.test(lower)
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

export function paceSensitivityForModel(model: string): number | undefined {
  return /neon|astra/i.test(model) ? 2 : undefined
}
