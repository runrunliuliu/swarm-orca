import type {
  QuotaPoolOffPeakDiscount,
  QuotaPoolOffPeakWindowUtc
} from './agent-quota-routing-types'
import { CN_PUBLIC_HOLIDAY_DATES } from './agent-quota-cn-holidays'

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
const LOCAL_DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/** Parse a 'YYYY-MM-DD' local-date key, rejecting malformed strings and
 *  impossible calendar dates (e.g. '2027-02-30'). */
export function parseOffPeakLocalDate(
  value: string
): { year: number; month: number; day: number } | null {
  const match = LOCAL_DATE_KEY_RE.exec(value)
  if (!match) {
    return null
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null
  }
  return { year, month, day }
}

function parseUtcMinutes(hhmm: string): number {
  const [hours, minutes] = hhmm.split(':').map(Number)
  return hours * 60 + minutes
}

type OffPeakWindowMinutes = { startMin: number; endMin: number }

/** Every configured off-peak window: the legacy startUtc/endUtc pair plus each
 *  `offPeakWindowsUtc` entry. Invalid entries are skipped — validation owns
 *  rejecting them at config load. */
function collectWindows(discount: QuotaPoolOffPeakDiscount): OffPeakWindowMinutes[] {
  const windows: OffPeakWindowMinutes[] = []
  const push = (startUtc: string | undefined, endUtc: string | undefined): void => {
    if (startUtc === undefined || endUtc === undefined) {
      return
    }
    windows.push({ startMin: parseUtcMinutes(startUtc), endMin: parseUtcMinutes(endUtc) })
  }
  push(discount.startUtc, discount.endUtc)
  for (const window of discount.offPeakWindowsUtc ?? []) {
    push(window.startUtc, window.endUtc)
  }
  return windows
}

function windowActiveAt(startMin: number, endMin: number, currentMin: number): boolean {
  if (startMin === endMin) {
    return false
  }
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin
  }
  // Wraps past UTC midnight (e.g. 16:30 -> 00:30).
  return currentMin >= startMin || currentMin < endMin
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
}

type ZonedWallParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  weekday: string
}

const zonedFormatterCache = new Map<string, Intl.DateTimeFormat>()

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zonedFormatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23'
    })
    zonedFormatterCache.set(timeZone, formatter)
  }
  return formatter
}

const ZONED_PART_FIELDS: Record<string, keyof Omit<ZonedWallParts, 'weekday'>> = {
  year: 'year',
  month: 'month',
  day: 'day',
  hour: 'hour',
  minute: 'minute'
}

function zonedPartsAt(formatter: Intl.DateTimeFormat, ms: number): ZonedWallParts {
  const parts: ZonedWallParts = {
    year: 0,
    month: 0,
    day: 0,
    hour: 0,
    minute: 0,
    weekday: ''
  }
  for (const part of formatter.formatToParts(ms)) {
    if (part.type === 'weekday') {
      parts.weekday = part.value
    } else {
      const field = ZONED_PART_FIELDS[part.type]
      if (field) {
        parts[field] = Number(part.value)
      }
    }
  }
  return parts
}

function wallUtcMs(parts: Omit<ZonedWallParts, 'weekday'>): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
}

/** UTC instant whose zoned wall time equals `wallMs` (a Date.UTC of the desired
 *  local fields). Same fixed-point iteration as the activity schedule: near a
 *  DST gap/overlap the closest iterate wins. */
function zonedWallToUtcMs(formatter: Intl.DateTimeFormat, wallMs: number): number {
  let guess = wallMs
  let best = guess
  let bestDiff = Number.POSITIVE_INFINITY
  for (let i = 0; i < 5; i += 1) {
    const wall = wallUtcMs(zonedPartsAt(formatter, guess))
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

/** Saturday/Sunday in `timeZone`; null when the zone is invalid. */
function isWeekendInZone(now: number, timeZone: string): boolean | null {
  let formatter: Intl.DateTimeFormat
  try {
    formatter = getZonedFormatter(timeZone)
  } catch {
    return null
  }
  const index = WEEKDAY_INDEX[zonedPartsAt(formatter, now).weekday]
  if (index === undefined) {
    return null
  }
  return index === 0 || index === 6
}

/** UTC instant of the next Saturday 00:00 in `timeZone` strictly after `now`,
 *  or null when the zone is invalid. */
function nextWeekendStartMs(now: number, timeZone: string): number | null {
  let formatter: Intl.DateTimeFormat
  try {
    formatter = getZonedFormatter(timeZone)
  } catch {
    return null
  }
  const parts = zonedPartsAt(formatter, now)
  const weekday = WEEKDAY_INDEX[parts.weekday]
  if (weekday === undefined) {
    return null
  }
  const daysUntilSaturday = (6 - weekday + 7) % 7 || 7
  const wallMs = Date.UTC(parts.year, parts.month - 1, parts.day + daysUntilSaturday, 0, 0)
  return zonedWallToUtcMs(formatter, wallMs)
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 'YYYY-MM-DD' of the instant in the formatter's zone; null on bad parts. */
function zonedDateKeyAt(formatter: Intl.DateTimeFormat, ms: number): string {
  const parts = zonedPartsAt(formatter, ms)
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`
}

/** Whether `now`'s local date in `timeZone` is a configured all-day off-peak
 *  date (built-in holiday calendar or explicit `offPeakDates`). */
function isListedOffPeakDate(now: number, discount: QuotaPoolOffPeakDiscount): boolean {
  const dates = collectOffPeakDates(discount)
  if (dates === null) {
    return false
  }
  let formatter: Intl.DateTimeFormat
  try {
    formatter = getZonedFormatter(discount.timeZone ?? 'UTC')
  } catch {
    return false
  }
  return dates.has(zonedDateKeyAt(formatter, now))
}

function collectOffPeakDates(discount: QuotaPoolOffPeakDiscount): ReadonlySet<string> | null {
  const dates = new Set<string>()
  if (discount.holidayCalendar === 'CN') {
    for (const date of CN_PUBLIC_HOLIDAY_DATES) {
      dates.add(date)
    }
  }
  for (const date of discount.offPeakDates ?? []) {
    if (parseOffPeakLocalDate(date) !== null) {
      dates.add(date)
    }
  }
  return dates.size > 0 ? dates : null
}

export function isOffPeakDiscountActive(
  discount: QuotaPoolOffPeakDiscount | undefined,
  now: number
): boolean {
  if (!discount) {
    return false
  }
  const date = new Date(now)
  const currentMin = date.getUTCHours() * 60 + date.getUTCMinutes()
  for (const window of collectWindows(discount)) {
    if (windowActiveAt(window.startMin, window.endMin, currentMin)) {
      return true
    }
  }
  if (
    discount.weekendsAllDay === true &&
    isWeekendInZone(now, discount.timeZone ?? 'UTC') === true
  ) {
    return true
  }
  return isListedOffPeakDate(now, discount)
}

/** Next instant at or after which the discount turns on, or null when the
 *  config can never activate (no windows, weekend rule or listed off-peak
 *  dates, or only an invalid time zone). Listed holiday/off-peak dates are
 *  scanned over their full range — a holiday-only config can activate well
 *  beyond the 8-day window horizon. */
export function nextOffPeakActivationMs(
  discount: QuotaPoolOffPeakDiscount,
  now: number
): number | null {
  const windows = collectWindows(discount)
  let best: number | null = null
  const consider = (candidate: number | null): void => {
    if (candidate !== null && candidate > now && (best === null || candidate < best)) {
      best = candidate
    }
  }
  if (windows.length > 0) {
    const dayStart = Date.UTC(
      new Date(now).getUTCFullYear(),
      new Date(now).getUTCMonth(),
      new Date(now).getUTCDate()
    )
    for (let day = 0; day <= 8; day += 1) {
      for (const window of windows) {
        consider(dayStart + day * DAY_MS + window.startMin * MINUTE_MS)
      }
    }
  }
  if (discount.weekendsAllDay === true) {
    consider(nextWeekendStartMs(now, discount.timeZone ?? 'UTC'))
  }
  const listedDates = collectOffPeakDates(discount)
  if (listedDates !== null) {
    let formatter: Intl.DateTimeFormat | null = null
    try {
      formatter = getZonedFormatter(discount.timeZone ?? 'UTC')
    } catch {
      formatter = null
    }
    if (formatter !== null) {
      for (const dateKey of listedDates) {
        const parsed = parseOffPeakLocalDate(dateKey)
        if (parsed !== null) {
          consider(
            zonedWallToUtcMs(
              formatter,
              Date.UTC(parsed.year, parsed.month - 1, parsed.day, 0, 0)
            )
          )
        }
      }
    }
  }
  return best
}

export type { QuotaPoolOffPeakWindowUtc }
