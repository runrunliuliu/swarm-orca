import type {
  PoolManualActivityPolicy,
  QuotaActivityScheduleConfig,
  QuotaPoolAdmissionConfig,
  QuotaPoolAdmissionWindow,
  QuotaPoolOffPeakDiscount,
  QuotaPoolRateLimitSource,
  QuotaPoolSoftBudgetConfig,
  QuotaRateLimitProvider,
  SoftBudgetUsageProvider
} from '../../shared/agent-quota-routing-types'
import { parseActivityScheduleHHMM } from '../../shared/agent-quota-activity-schedule'
import { parseOffPeakLocalDate } from '../../shared/agent-quota-off-peak-discount'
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
const VALID_MANUAL_ACTIVITY_POLICIES: ReadonlySet<string> = new Set<PoolManualActivityPolicy>([
  'hold',
  'allow_parallel'
])
const VALID_SOFT_BUDGET_PROVIDERS: ReadonlySet<string> = new Set<SoftBudgetUsageProvider>([
  'pi',
  'devin',
  'codebuddy',
  'trae'
])
const UTC_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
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

function isManualActivityPolicy(value: unknown): value is PoolManualActivityPolicy {
  return typeof value === 'string' && VALID_MANUAL_ACTIVITY_POLICIES.has(value)
}

function isUtcTimeString(value: unknown): value is string {
  return typeof value === 'string' && UTC_TIME_RE.test(value)
}

export function validateRateLimitSource(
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

export function validateSoftBudget(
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
    errors.push(`${prefix}.softBudget.usageProvider must be "pi", "devin", "codebuddy", or "trae"`)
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
    ...(isNonEmptyString(raw.providerFilter) ? { providerFilter: raw.providerFilter.trim() } : {}),
    ...(isPositiveFiniteNumber(raw.maxTokens) ? { maxTokens: raw.maxTokens } : {}),
    ...(isPositiveFiniteNumber(raw.maxCostUsd) ? { maxCostUsd: raw.maxCostUsd } : {})
  }
}

export function validateAdmission(
  raw: unknown,
  prefix: string,
  errors: string[],
  poolHasSoftBudget = false
): QuotaPoolAdmissionConfig | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!isRecord(raw)) {
    errors.push(`${prefix}.admission must be an object`)
    return undefined
  }
  let manualActivityPolicy: PoolManualActivityPolicy | undefined
  if (raw.manualActivityPolicy !== undefined) {
    if (!isManualActivityPolicy(raw.manualActivityPolicy)) {
      errors.push(`${prefix}.admission.manualActivityPolicy must be "hold" or "allow_parallel"`)
    } else {
      manualActivityPolicy = raw.manualActivityPolicy
    }
  }
  const policyFields = manualActivityPolicy ? { manualActivityPolicy } : {}
  let softBudget: QuotaPoolAdmissionConfig['softBudget']
  if (raw.softBudget !== undefined) {
    if (!poolHasSoftBudget) {
      errors.push(`${prefix}.admission.softBudget requires the pool to configure softBudget`)
    }
    const sb = raw.softBudget
    const sp = `${prefix}.admission.softBudget`
    if (!isRecord(sb)) {
      errors.push(`${sp} must be an object`)
    } else {
      const maxUsed = sb.maxUsedPercent
      const inFlight = sb.inFlightTaskPercent
      let valid = true
      if (
        typeof maxUsed !== 'number' ||
        !Number.isFinite(maxUsed) ||
        maxUsed <= 0 ||
        maxUsed > 100
      ) {
        errors.push(`${sp}.maxUsedPercent must be a number in (0, 100]`)
        valid = false
      }
      if (
        typeof inFlight !== 'number' ||
        !Number.isFinite(inFlight) ||
        inFlight < 0 ||
        inFlight > 100
      ) {
        errors.push(`${sp}.inFlightTaskPercent must be a number in [0, 100]`)
        valid = false
      }
      if (valid && typeof maxUsed === 'number' && typeof inFlight === 'number') {
        softBudget = { maxUsedPercent: maxUsed, inFlightTaskPercent: inFlight }
      }
    }
  }
  // A present-but-invalid windows value is an error even when softBudget
  // alone would satisfy the admission contract.
  const windowsRaw = Array.isArray(raw.windows) ? raw.windows : []
  const hasWindows = windowsRaw.length > 0
  if (raw.windows !== undefined && !hasWindows) {
    errors.push(`${prefix}.admission.windows must be a non-empty array when present`)
  }
  // A snapshot is either live-quota or local-budget, never both, so a pool
  // carrying both rules could never be admitted. Reject the combination.
  if (hasWindows && softBudget) {
    errors.push(`${prefix}.admission must specify either windows or softBudget, not both`)
  }
  if (!hasWindows && !softBudget) {
    errors.push(`${prefix}.admission must specify a non-empty windows array and/or softBudget`)
    return undefined
  }
  if (!hasWindows) {
    return softBudget ? { softBudget, ...policyFields } : undefined
  }
  const seen = new Set<number>()
  const windows: QuotaPoolAdmissionWindow[] = []
  for (let i = 0; i < windowsRaw.length; i += 1) {
    const entry = windowsRaw[i]
    const wp = `${prefix}.admission.windows[${i}]`
    if (!isRecord(entry)) {
      errors.push(`${wp} must be an object`)
      continue
    }
    if (entry.windowMinutes === undefined) {
      errors.push(`${wp}.windowMinutes is required`)
      continue
    }
    const windowMinutes = entry.windowMinutes
    if (
      typeof windowMinutes !== 'number' ||
      !Number.isFinite(windowMinutes) ||
      windowMinutes <= 0
    ) {
      errors.push(`${wp}.windowMinutes must be a positive number`)
      continue
    }
    if (seen.has(windowMinutes)) {
      errors.push(`${wp}.windowMinutes ${windowMinutes} is duplicated`)
      continue
    }
    let userReservePercent: number | undefined
    let taskBufferPercent: number | undefined
    let inFlightTaskPercent: number | undefined
    let valid = true
    for (const key of ['userReservePercent', 'taskBufferPercent', 'inFlightTaskPercent'] as const) {
      const value = entry[key]
      if (value === undefined) {
        continue
      }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
        errors.push(`${wp}.${key} must be a number in [0, 100]`)
        valid = false
        continue
      }
      if (key === 'userReservePercent') {
        userReservePercent = value
      } else if (key === 'taskBufferPercent') {
        taskBufferPercent = value
      } else {
        inFlightTaskPercent = value
      }
    }
    if (userReservePercent === undefined || taskBufferPercent === undefined) {
      errors.push(`${wp} requires userReservePercent and taskBufferPercent`)
      continue
    }
    if (!valid) {
      continue
    }
    seen.add(windowMinutes)
    windows.push({
      windowMinutes,
      userReservePercent,
      taskBufferPercent,
      ...(inFlightTaskPercent !== undefined ? { inFlightTaskPercent } : {})
    })
  }
  if (windows.length === 0) {
    return softBudget ? { softBudget, ...policyFields } : undefined
  }
  return { windows, ...policyFields }
}

function isScheduleWeight(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1
}

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** Top-level `activitySchedule` (issue #350): advisory-only effective-active-time
 *  weighting. Every field is required when the block is present. */
export function validateActivitySchedule(
  raw: unknown,
  prefix: string,
  errors: string[]
): QuotaActivityScheduleConfig | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!isRecord(raw)) {
    errors.push(`${prefix} must be an object`)
    return undefined
  }
  let timeZone: string | undefined
  if (!isNonEmptyString(raw.timeZone)) {
    errors.push(`${prefix}.timeZone must be a non-empty IANA time zone string`)
  } else {
    const candidate = raw.timeZone.trim()
    if (!isValidTimeZone(candidate)) {
      errors.push(`${prefix}.timeZone "${candidate}" is not a valid IANA time zone`)
    } else {
      timeZone = candidate
    }
  }
  const startMin = isUtcTimeString(raw.weekdayActiveStart)
    ? parseActivityScheduleHHMM(raw.weekdayActiveStart)
    : null
  const endMin = isUtcTimeString(raw.weekdayActiveEnd)
    ? parseActivityScheduleHHMM(raw.weekdayActiveEnd)
    : null
  if (startMin === null) {
    errors.push(`${prefix}.weekdayActiveStart must be "HH:MM" in 24h local time`)
  }
  if (endMin === null) {
    errors.push(`${prefix}.weekdayActiveEnd must be "HH:MM" in 24h local time`)
  }
  if (startMin !== null && endMin !== null && startMin >= endMin) {
    errors.push(`${prefix}.weekdayActiveStart must be earlier than weekdayActiveEnd`)
  }
  if (!isScheduleWeight(raw.weekendWeight)) {
    errors.push(`${prefix}.weekendWeight must be a number in (0, 1]`)
  }
  if (!isScheduleWeight(raw.offHoursWeight)) {
    errors.push(`${prefix}.offHoursWeight must be a number in (0, 1]`)
  }
  if (
    timeZone === undefined ||
    startMin === null ||
    endMin === null ||
    startMin >= endMin ||
    !isScheduleWeight(raw.weekendWeight) ||
    !isScheduleWeight(raw.offHoursWeight) ||
    !isUtcTimeString(raw.weekdayActiveStart) ||
    !isUtcTimeString(raw.weekdayActiveEnd)
  ) {
    return undefined
  }
  return {
    timeZone,
    weekdayActiveStart: raw.weekdayActiveStart,
    weekdayActiveEnd: raw.weekdayActiveEnd,
    weekendWeight: raw.weekendWeight,
    offHoursWeight: raw.offHoursWeight
  }
}

export function validateOffPeakDiscount(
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
  const discountMultiplier =
    typeof raw.discountMultiplier === 'number' &&
    Number.isFinite(raw.discountMultiplier) &&
    raw.discountMultiplier > 0 &&
    raw.discountMultiplier < 1
      ? raw.discountMultiplier
      : undefined
  if (discountMultiplier === undefined) {
    errors.push(`${prefix}.offPeakDiscount.discountMultiplier must be a number in (0, 1)`)
  }

  // Legacy single window: startUtc/endUtc must be specified together.
  const hasStart = raw.startUtc !== undefined
  const hasEnd = raw.endUtc !== undefined
  if (hasStart !== hasEnd) {
    errors.push(`${prefix}.offPeakDiscount.startUtc and endUtc must be specified together`)
  }
  const legacyStart = raw.startUtc
  const legacyEnd = raw.endUtc
  const legacyValid =
    hasStart && hasEnd && isUtcTimeString(legacyStart) && isUtcTimeString(legacyEnd)
  if (hasStart && !isUtcTimeString(legacyStart)) {
    errors.push(`${prefix}.offPeakDiscount.startUtc must be "HH:MM" in 24h UTC`)
  }
  if (hasEnd && !isUtcTimeString(legacyEnd)) {
    errors.push(`${prefix}.offPeakDiscount.endUtc must be "HH:MM" in 24h UTC`)
  }

  let windows: QuotaPoolOffPeakDiscount['offPeakWindowsUtc']
  let windowsValid = false
  if (raw.offPeakWindowsUtc !== undefined) {
    if (!Array.isArray(raw.offPeakWindowsUtc) || raw.offPeakWindowsUtc.length === 0) {
      errors.push(
        `${prefix}.offPeakDiscount.offPeakWindowsUtc must be a non-empty array when present`
      )
    } else {
      windows = []
      windowsValid = true
      for (let i = 0; i < raw.offPeakWindowsUtc.length; i += 1) {
        const entry = raw.offPeakWindowsUtc[i]
        const wp = `${prefix}.offPeakDiscount.offPeakWindowsUtc[${i}]`
        if (!isRecord(entry)) {
          errors.push(`${wp} must be an object`)
          windowsValid = false
          continue
        }
        const windowStart = entry.startUtc
        const windowEnd = entry.endUtc
        if (!isUtcTimeString(windowStart)) {
          errors.push(`${wp}.startUtc must be "HH:MM" in 24h UTC`)
          windowsValid = false
          continue
        }
        if (!isUtcTimeString(windowEnd)) {
          errors.push(`${wp}.endUtc must be "HH:MM" in 24h UTC`)
          windowsValid = false
          continue
        }
        windows.push({ startUtc: windowStart, endUtc: windowEnd })
      }
    }
  }

  let holidayCalendar: QuotaPoolOffPeakDiscount['holidayCalendar']
  if (raw.holidayCalendar !== undefined) {
    if (raw.holidayCalendar !== 'CN') {
      errors.push(`${prefix}.offPeakDiscount.holidayCalendar must be "CN"`)
    } else {
      holidayCalendar = 'CN'
    }
  }

  let offPeakDates: string[] | undefined
  let offPeakDatesValid = false
  if (raw.offPeakDates !== undefined) {
    if (!Array.isArray(raw.offPeakDates) || raw.offPeakDates.length === 0) {
      errors.push(
        `${prefix}.offPeakDiscount.offPeakDates must be a non-empty array when present`
      )
    } else {
      offPeakDates = []
      offPeakDatesValid = true
      for (let i = 0; i < raw.offPeakDates.length; i += 1) {
        const entry = raw.offPeakDates[i]
        if (typeof entry !== 'string' || parseOffPeakLocalDate(entry) === null) {
          errors.push(
            `${prefix}.offPeakDiscount.offPeakDates[${i}] must be a real calendar date "YYYY-MM-DD"`
          )
          offPeakDatesValid = false
          continue
        }
        offPeakDates.push(entry)
      }
    }
  }

  const hasListedDateSource = holidayCalendar !== undefined || offPeakDatesValid
  if (!legacyValid && !windowsValid && !hasListedDateSource) {
    errors.push(
      `${prefix}.offPeakDiscount must specify startUtc/endUtc, a non-empty offPeakWindowsUtc, holidayCalendar and/or offPeakDates`
    )
  }

  let weekendsAllDay: boolean | undefined
  if (raw.weekendsAllDay !== undefined) {
    if (typeof raw.weekendsAllDay !== 'boolean') {
      errors.push(`${prefix}.offPeakDiscount.weekendsAllDay must be a boolean`)
    } else {
      weekendsAllDay = raw.weekendsAllDay
    }
  }

  let timeZone: string | undefined
  if (raw.timeZone !== undefined) {
    if (!isNonEmptyString(raw.timeZone)) {
      errors.push(`${prefix}.offPeakDiscount.timeZone must be a non-empty string`)
    } else {
      const candidate = raw.timeZone.trim()
      if (!isValidTimeZone(candidate)) {
        errors.push(
          `${prefix}.offPeakDiscount.timeZone "${candidate}" is not a valid IANA time zone`
        )
      } else {
        timeZone = candidate
      }
    }
  }

  let onlyDuringOffPeak: boolean | undefined
  if (raw.onlyDuringOffPeak !== undefined) {
    if (typeof raw.onlyDuringOffPeak !== 'boolean') {
      errors.push(`${prefix}.offPeakDiscount.onlyDuringOffPeak must be a boolean`)
    } else {
      onlyDuringOffPeak = raw.onlyDuringOffPeak
    }
  }

  if (discountMultiplier === undefined || (!legacyValid && !windowsValid && !hasListedDateSource)) {
    return undefined
  }
  return {
    ...(legacyValid && isUtcTimeString(legacyStart) && isUtcTimeString(legacyEnd)
      ? { startUtc: legacyStart, endUtc: legacyEnd }
      : {}),
    discountMultiplier,
    ...(windowsValid && windows && windows.length > 0 ? { offPeakWindowsUtc: windows } : {}),
    ...(weekendsAllDay !== undefined ? { weekendsAllDay } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(holidayCalendar !== undefined ? { holidayCalendar } : {}),
    ...(offPeakDatesValid && offPeakDates && offPeakDates.length > 0
      ? { offPeakDates }
      : {}),
    ...(onlyDuringOffPeak !== undefined ? { onlyDuringOffPeak } : {})
  }
}
