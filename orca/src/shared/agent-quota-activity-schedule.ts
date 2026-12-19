import type {
  PoolWindowObservation,
  QuotaActivityScheduleConfig
} from './agent-quota-routing-types'

const DAY_MS = 86_400_000
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

type LocalWallParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    })
    formatterCache.set(timeZone, formatter)
  }
  return formatter
}

/** Parses a strict "HH:MM" 24h string into minutes since local midnight. */
export function parseActivityScheduleHHMM(value: string): number | null {
  if (!HHMM_RE.test(value)) {
    return null
  }
  const [hours, minutes] = value.split(':').map(Number)
  return hours * 60 + minutes
}

const WALL_PART_FIELDS: Record<string, keyof LocalWallParts> = {
  year: 'year',
  month: 'month',
  day: 'day',
  hour: 'hour',
  minute: 'minute'
}

function localPartsAt(formatter: Intl.DateTimeFormat, ms: number): LocalWallParts {
  const parts: LocalWallParts = { year: 0, month: 0, day: 0, hour: 0, minute: 0 }
  for (const part of formatter.formatToParts(ms)) {
    const field = WALL_PART_FIELDS[part.type]
    if (field) {
      parts[field] = Number(part.value)
    }
  }
  return parts
}

function wallUtcMs(parts: LocalWallParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
}

/** UTC instant whose local wall time in `formatter`'s zone equals `wallMs`
 *  (a Date.UTC of the desired local fields). Fixed-point iteration on the
 *  zone offset; near a DST gap/overlap no exact instant exists, so the
 *  iterate with the closest local wall time wins — the boundary then lands
 *  inside the transition hour instead of producing NaN or a runaway loop. */
function zonedWallToUtcMs(formatter: Intl.DateTimeFormat, wallMs: number): number {
  let guess = wallMs - (wallUtcMs(localPartsAt(formatter, wallMs)) - wallMs)
  let best = guess
  let bestDiff = Number.POSITIVE_INFINITY
  for (let i = 0; i < 5; i += 1) {
    const wall = wallUtcMs(localPartsAt(formatter, guess))
    const diff = Math.abs(wall - wallMs)
    if (diff < bestDiff) {
      bestDiff = diff
      best = guess
    }
    if (diff === 0) {
      return guess
    }
    guess += wallMs - wall
  }
  return best
}

function isWeekendLocalDate(dateUtcMs: number): boolean {
  const day = new Date(dateUtcMs).getUTCDay()
  return day === 0 || day === 6
}

function overlapMs(aStart: number, aEnd: number, startMs: number, endMs: number): number {
  return Math.max(0, Math.min(aEnd, endMs) - Math.max(aStart, startMs))
}

/** Integrates the activity schedule over [startMs, endMs): weekday active
 *  hours weigh 1.0, weekend active hours `weekendWeight`, everything else
 *  `offHoursWeight`. Returns weighted milliseconds (fractional). */
export function computeEffectiveDurationMs(
  startMs: number,
  endMs: number,
  schedule: QuotaActivityScheduleConfig
): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return 0
  }
  const activeStartMin = parseActivityScheduleHHMM(schedule.weekdayActiveStart)
  const activeEndMin = parseActivityScheduleHHMM(schedule.weekdayActiveEnd)
  if (activeStartMin === null || activeEndMin === null || activeStartMin >= activeEndMin) {
    return endMs - startMs
  }

  let formatter: Intl.DateTimeFormat
  try {
    formatter = getFormatter(schedule.timeZone)
  } catch {
    // Config validation rejects bad zones; degrade to wall clock if one slips through.
    return endMs - startMs
  }
  const activeStartHour = Math.floor(activeStartMin / 60)
  const activeStartMinute = activeStartMin % 60
  const activeEndHour = Math.floor(activeEndMin / 60)
  const activeEndMinute = activeEndMin % 60

  const startParts = localPartsAt(formatter, startMs)
  let dateUtcMs = Date.UTC(startParts.year, startParts.month - 1, startParts.day)
  let dayStartUtc = zonedWallToUtcMs(formatter, dateUtcMs)
  let total = 0

  while (dayStartUtc < endMs) {
    const nextDateUtcMs = dateUtcMs + DAY_MS
    const nextDayStartUtc = zonedWallToUtcMs(formatter, nextDateUtcMs)
    if (!Number.isFinite(nextDayStartUtc) || nextDayStartUtc <= dayStartUtc) {
      break
    }
    const date = new Date(dateUtcMs)
    const activeWeight = isWeekendLocalDate(dateUtcMs) ? schedule.weekendWeight : 1
    const activeStartUtc = zonedWallToUtcMs(
      formatter,
      Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
        activeStartHour,
        activeStartMinute
      )
    )
    const activeEndUtc = zonedWallToUtcMs(
      formatter,
      Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
        activeEndHour,
        activeEndMinute
      )
    )

    total +=
      overlapMs(dayStartUtc, activeStartUtc, startMs, endMs) * schedule.offHoursWeight +
      (activeEndUtc > activeStartUtc
        ? overlapMs(activeStartUtc, activeEndUtc, startMs, endMs) * activeWeight
        : 0) +
      overlapMs(activeEndUtc, nextDayStartUtc, startMs, endMs) * schedule.offHoursWeight

    dateUtcMs = nextDateUtcMs
    dayStartUtc = nextDayStartUtc
  }
  return total
}

/** Weighted active time inside one quota window, computed once per ranking so
 *  the urgency bonus and the P0 check share the same integration. */
export type EffectiveWindowDuration = { remainingMs: number; totalMs: number }

/** Effective durations for each live window in `windows` (primary/secondary).
 *  Windows without a future reset or a positive window length are skipped. */
export function collectEffectiveWindowDurations(
  windows: readonly (PoolWindowObservation | null)[],
  now: number,
  schedule: QuotaActivityScheduleConfig
): Map<PoolWindowObservation, EffectiveWindowDuration> {
  const durations = new Map<PoolWindowObservation, EffectiveWindowDuration>()
  for (const window of windows) {
    if (
      window === null ||
      window.resetsAt === null ||
      window.resetsAt <= now ||
      window.windowMinutes <= 0
    ) {
      continue
    }
    const windowStart = window.resetsAt - window.windowMinutes * 60_000
    const totalMs = computeEffectiveDurationMs(windowStart, window.resetsAt, schedule)
    if (!(totalMs > 0)) {
      continue
    }
    durations.set(window, {
      remainingMs: computeEffectiveDurationMs(
        Math.max(now, windowStart),
        window.resetsAt,
        schedule
      ),
      totalMs
    })
  }
  return durations
}
