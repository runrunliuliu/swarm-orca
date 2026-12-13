import { describe, expect, it } from 'vitest'
import {
  parseDevinUsageOutput,
  parseRelativeResetDurationMs
} from './devin-usage-banner-parser'

const NOW = 1_800_000_000_000

describe('devin-usage-banner-parser', () => {
  it('parses relative duration strings like 1d 23h and 23h 6m', () => {
    expect(parseRelativeResetDurationMs('1d 23h')).toBe((24 + 23) * 60 * 60 * 1000)
    expect(parseRelativeResetDurationMs('23h 6m')).toBe((23 * 60 + 6) * 60 * 1000)
    expect(parseRelativeResetDurationMs('unknown')).toBeNull()
  })

  it('parses Devin startup banner remaining percentage and reset duration', () => {
    const chunk = '\u001B[32m Pro · 96% remaining (resets in 1d 23h)\u001B[0m\n'
    const parsed = parseDevinUsageOutput(chunk, NOW)
    // The banner carries no period label, so it is a summary, never the
    // labelled weekly window.
    expect(parsed?.secondaryWindow).toEqual({
      usedPercent: 4,
      windowMinutes: 10_080,
      resetsAt: NOW + 47 * 60 * 60 * 1000,
      provenance: 'summary'
    })
  })

  it('parses Devin Daily and Weekly usage panel rows', () => {
    const chunk = [
      'Usage',
      'Daily   ■■■■■■■■■■■■■■■■■■■■  1% used · resets in 23h 6m',
      'Weekly  ■■■■■■■■■■■■■■■■■■■■  4% used · resets in 1d 23h'
    ].join('\n')
    const parsed = parseDevinUsageOutput(chunk, NOW)
    expect(parsed?.primaryWindow).toEqual({
      usedPercent: 1,
      windowMinutes: 1_440,
      resetsAt: NOW + (23 * 60 + 6) * 60 * 1000,
      provenance: 'explicit'
    })
    expect(parsed?.secondaryWindow).toEqual({
      usedPercent: 4,
      windowMinutes: 10_080,
      resetsAt: NOW + 47 * 60 * 60 * 1000,
      provenance: 'explicit'
    })
  })

  it('ignores unrelated terminal output', () => {
    expect(parseDevinUsageOutput('regular build output without quota')).toBeNull()
  })
})
