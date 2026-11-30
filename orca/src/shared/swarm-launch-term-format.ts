import { MAX_SWARM_TERM_USD } from './swarm-launch-term-limits'
import type { SwarmTermGrant } from './swarm-launch-terms'

/**
 * Value-level formatting and parsing helpers for the launch-terms form.
 *
 * Split out of the model so the model stays a data shape: the settings form edits strings, the
 * brief carries text, and everything that converts between the two lives here. Pure by design,
 * with no i18n — a translated sentence belongs in the renderer's copy module.
 */

const DEADLINE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/

/** Parse a deadline only when it carries an explicit offset; a bare local time is rejected. */
export function parseSwarmTermDeadline(value: string): {
  date: Date
  offsetMinutes: number
} | null {
  const trimmed = value.trim()
  if (!DEADLINE_PATTERN.test(trimmed)) {
    return null
  }
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) {
    return null
  }
  const offset = /([+-])(\d{2}):(\d{2})$/.exec(trimmed)
  if (!offset) {
    return { date: parsed, offsetMinutes: 0 }
  }
  const sign = offset[1] === '-' ? -1 : 1
  return { date: parsed, offsetMinutes: sign * (Number(offset[2]) * 60 + Number(offset[3])) }
}

/**
 * Whether a writable path can be used as written.
 *
 * Absolute, and not the `~` shorthand: the brief is read on another host, where `~/work` is a
 * different directory, and the setting exists precisely so the path that gets written is the one
 * the user meant. `\\server\share` is accepted as an absolute Windows path.
 */
export function isAbsoluteExecutionPath(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) {
    return false
  }
  if (trimmed.startsWith('/')) {
    return true
  }
  return /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')
}

/** `USD` amount typed into the form: plain digits with at most two decimals. */
export function parseUsdAmountInput(value: string): number | null {
  const trimmed = value.trim().replace(/,/g, '')
  if (!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(trimmed)) {
    return null
  }
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_SWARM_TERM_USD ? parsed : null
}

export function formatUsdAmount(usd: number): string {
  return `USD ${usd.toFixed(2)}`
}

/** `2026-12-01T18:00+08:00` -> `2026-12-01 18:00 (UTC+08:00)`. */
export function formatSwarmTermDeadline(value: string): string {
  const parsed = parseSwarmTermDeadline(value)
  if (!parsed) {
    return ''
  }
  const wallClock = value.trim().replace(/T/, ' ').slice(0, 16)
  const minutes = parsed.offsetMinutes
  const sign = minutes < 0 ? '-' : '+'
  const hours = String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0')
  const rest = String(Math.abs(minutes) % 60).padStart(2, '0')
  return `${wallClock} (UTC${sign}${hours}:${rest})`
}

export function formatSwarmTermGrant(grant: SwarmTermGrant): string {
  return grant === 'allow' ? '允许' : grant === 'forbid' ? '禁止' : '未确认'
}

/**
 * `2026-12-01T18:00` typed into the picker plus this device's offset, as ISO 8601.
 *
 * Why the device's own offset: the date picker has no zone control, and a bare wall clock is the
 * one value the executing host reads differently. Recording which zone the user was in is what
 * makes the stored deadline checkable at all.
 */
export function withDeviceOffset(localInput: string, previous: string): string {
  const trimmed = localInput.trim()
  if (!trimmed) {
    return ''
  }
  const offsetMinutes = -new Date(trimmed).getTimezoneOffset()
  if (!Number.isFinite(offsetMinutes)) {
    return previous
  }
  const sign = offsetMinutes < 0 ? '-' : '+'
  const hours = String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, '0')
  const minutes = String(Math.abs(offsetMinutes) % 60).padStart(2, '0')
  const seconds = trimmed.length === 16 ? ':00' : ''
  return `${trimmed}${seconds}${sign}${hours}:${minutes}`
}

/** The picker only understands a wall clock, so the stored offset is dropped for display. */
export function toPickerValue(deadline: string): string {
  return deadline.trim().slice(0, 16)
}
