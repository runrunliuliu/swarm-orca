import type { PoolWindowObservation } from '../../shared/agent-quota-routing-types'

export type DevinObservedWindows = {
  primaryWindow?: PoolWindowObservation
  secondaryWindow?: PoolWindowObservation
}

const DAILY_WINDOW_MINUTES = 1_440
const WEEKLY_WINDOW_MINUTES = 10_080

const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
// Strips ANSI CSI/OSC escape sequences from PTY chunks before matching structured usage lines.
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
  'g'
)

export function stripPtyAnsiEscapes(text: string): string {
  return text.includes(ESC) ? text.replaceAll(ANSI_ESCAPE_RE, '') : text
}

// Matches Devin TUI startup banner, e.g. "Pro · 96% remaining (resets in 1d 23h)"
const DEVIN_BANNER_RE =
  /\b(?:Pro|Team|Enterprise|Core)\s*[·•-]\s*(\d{1,3})%\s+remaining\s*\(resets in ([^)]+)\)/i

/** True once the startup banner has painted — the prober's "TUI is ready" signal. */
export function devinUsageBannerSeen(cleanText: string): boolean {
  return DEVIN_BANNER_RE.test(cleanText)
}

// Matches Devin TUI /usage panel rows, e.g. "Daily ■■■ 1% used · resets in 23h 6m"
const DEVIN_DAILY_ROW_RE =
  /\bDaily\b[^\n\r]{0,60}?(\d{1,3})%\s+used\s*[·•-]\s*resets in ([0-9dhm\s]+)/i
const DEVIN_WEEKLY_ROW_RE =
  /\bWeekly\b[^\n\r]{0,60}?(\d{1,3})%\s+used\s*[·•-]\s*resets in ([0-9dhm\s]+)/i

const DURATION_TOKEN_RE = /(\d+)\s*([dhm])/gi

export function parseRelativeResetDurationMs(raw: string): number | null {
  let totalMs = 0
  let matched = false
  for (const match of raw.matchAll(DURATION_TOKEN_RE)) {
    const value = Number(match[1])
    const unit = match[2].toLowerCase()
    if (!Number.isFinite(value) || value < 0) {
      continue
    }
    matched = true
    if (unit === 'd') {
      totalMs += value * 24 * 60 * 60 * 1000
    } else if (unit === 'h') {
      totalMs += value * 60 * 60 * 1000
    } else if (unit === 'm') {
      totalMs += value * 60 * 1000
    }
  }
  return matched && totalMs > 0 ? totalMs : null
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)))
}

export function parseDevinUsageOutput(
  chunk: string,
  now = Date.now()
): DevinObservedWindows | null {
  if (!chunk.includes('resets in')) {
    return null
  }
  const clean = stripPtyAnsiEscapes(chunk)
  const result: DevinObservedWindows = {}

  const dailyMatch = DEVIN_DAILY_ROW_RE.exec(clean)
  if (dailyMatch) {
    const used = clampPercent(Number(dailyMatch[1]))
    const durationMs = parseRelativeResetDurationMs(dailyMatch[2])
    if (durationMs !== null) {
      result.primaryWindow = {
        usedPercent: used,
        windowMinutes: DAILY_WINDOW_MINUTES,
        resetsAt: now + durationMs,
        provenance: 'explicit'
      }
    }
  }

  const weeklyMatch = DEVIN_WEEKLY_ROW_RE.exec(clean)
  if (weeklyMatch) {
    const used = clampPercent(Number(weeklyMatch[1]))
    const durationMs = parseRelativeResetDurationMs(weeklyMatch[2])
    if (durationMs !== null) {
      result.secondaryWindow = {
        usedPercent: used,
        windowMinutes: WEEKLY_WINDOW_MINUTES,
        resetsAt: now + durationMs,
        provenance: 'explicit'
      }
    }
  }

  if (!result.secondaryWindow) {
    const bannerMatch = DEVIN_BANNER_RE.exec(clean)
    if (bannerMatch) {
      const remaining = clampPercent(Number(bannerMatch[1]))
      const durationMs = parseRelativeResetDurationMs(bannerMatch[2])
      if (durationMs !== null) {
        result.secondaryWindow = {
          usedPercent: clampPercent(100 - remaining),
          windowMinutes: WEEKLY_WINDOW_MINUTES,
          resetsAt: now + durationMs,
          // No period label: the weekly slot is a guess, so this can inform
          // scoring but must never pass as the labelled weekly window.
          provenance: 'summary'
        }
      }
    }
  }

  return result.primaryWindow || result.secondaryWindow ? result : null
}
