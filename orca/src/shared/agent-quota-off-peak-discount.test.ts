import { describe, expect, it } from 'vitest'
import { isOffPeakDiscountActive, nextOffPeakActivationMs } from './agent-quota-off-peak-discount'
import type { QuotaPoolOffPeakDiscount } from './agent-quota-routing-types'

// Current DeepSeek valley pricing: full price only on weekday
// 01:00-04:00 and 06:00-10:00 UTC (Beijing 09:00-12:00, 14:00-18:00);
// every other hour plus all of Sat/Sun in Asia/Shanghai is half price.
const DEEPSEEK: QuotaPoolOffPeakDiscount = {
  discountMultiplier: 0.5,
  offPeakWindowsUtc: [
    { startUtc: '04:00', endUtc: '06:00' },
    { startUtc: '10:00', endUtc: '01:00' }
  ],
  weekendsAllDay: true,
  timeZone: 'Asia/Shanghai'
}

function utc(year: number, month: number, day: number, hour: number, minute = 0): number {
  return Date.UTC(year, month - 1, day, hour, minute)
}

describe('isOffPeakDiscountActive', () => {
  it('keeps the legacy single startUtc/endUtc window working', () => {
    const legacy: QuotaPoolOffPeakDiscount = {
      startUtc: '16:30',
      endUtc: '00:30',
      discountMultiplier: 0.5
    }
    expect(isOffPeakDiscountActive(legacy, utc(2026, 1, 5, 18, 0))).toBe(true)
    expect(isOffPeakDiscountActive(legacy, utc(2026, 1, 5, 10, 0))).toBe(false)
    // Wrap-around boundary: 00:30 UTC is the exclusive end.
    expect(isOffPeakDiscountActive(legacy, utc(2026, 1, 5, 0, 29))).toBe(true)
    expect(isOffPeakDiscountActive(legacy, utc(2026, 1, 5, 0, 30))).toBe(false)
    expect(isOffPeakDiscountActive(undefined, utc(2026, 1, 5, 18, 0))).toBe(false)
  })

  it('unions the legacy window with offPeakWindowsUtc', () => {
    const mixed: QuotaPoolOffPeakDiscount = {
      startUtc: '20:00',
      endUtc: '21:00',
      discountMultiplier: 0.5,
      offPeakWindowsUtc: [{ startUtc: '02:00', endUtc: '03:00' }]
    }
    expect(isOffPeakDiscountActive(mixed, utc(2026, 1, 5, 20, 30))).toBe(true)
    expect(isOffPeakDiscountActive(mixed, utc(2026, 1, 5, 2, 30))).toBe(true)
    expect(isOffPeakDiscountActive(mixed, utc(2026, 1, 5, 12, 0))).toBe(false)
  })

  it('marks DeepSeek weekday peak hours inactive and valley hours active', () => {
    // Monday 2026-01-05. UTC+8 = Asia/Shanghai.
    const cases: [string, number, boolean][] = [
      // Beijing Mon 09:30 (UTC 01:30) — first peak window.
      ['beijing 09:30 peak', utc(2026, 1, 5, 1, 30), false],
      // Beijing Mon 12:00 (UTC 04:00) — valley window opens.
      ['beijing 12:00 valley', utc(2026, 1, 5, 4, 0), true],
      // Beijing Mon 13:00 (UTC 05:00) — still valley until 14:00.
      ['beijing 13:00 valley', utc(2026, 1, 5, 5, 0), true],
      // Beijing Mon 14:00 (UTC 06:00) — second peak window opens.
      ['beijing 14:00 peak', utc(2026, 1, 5, 6, 0), false],
      // Beijing Mon 17:59 (UTC 09:59) — still peak.
      ['beijing 17:59 peak', utc(2026, 1, 5, 9, 59), false],
      // Beijing Mon 18:00 (UTC 10:00) — valley window opens.
      ['beijing 18:00 valley', utc(2026, 1, 5, 10, 0), true],
      // Beijing Tue 08:30 (UTC Mon 00:30) — valley via wrap-around window.
      ['beijing 08:30 next-day valley', utc(2026, 1, 5, 0, 30), true],
      // Beijing Tue 09:30 (UTC Mon 01:30) — peak resumes across the UTC day edge.
      ['beijing 09:30 next-day peak', utc(2026, 1, 5, 1, 30), false]
    ]
    for (const [label, now, expected] of cases) {
      expect(isOffPeakDiscountActive(DEEPSEEK, now), label).toBe(expected)
    }
  })

  it('keeps Saturday and Sunday fully off-peak in the configured zone', () => {
    // Beijing Sat 2026-01-10 10:00 = UTC 02:00 — outside every window but weekend.
    expect(isOffPeakDiscountActive(DEEPSEEK, utc(2026, 1, 10, 2, 0))).toBe(true)
    // Beijing Sun 2026-01-11 15:00 = UTC 07:00 — peak-clock hour, still weekend.
    expect(isOffPeakDiscountActive(DEEPSEEK, utc(2026, 1, 11, 7, 0))).toBe(true)
    // Beijing Mon 2026-01-12 10:30 = UTC 02:30 — weekday peak again.
    expect(isOffPeakDiscountActive(DEEPSEEK, utc(2026, 1, 12, 2, 30))).toBe(false)
  })

  it('honours weekendsAllDay in UTC when no timeZone is configured', () => {
    const utcWeekend: QuotaPoolOffPeakDiscount = {
      discountMultiplier: 0.5,
      weekendsAllDay: true
    }
    // 2026-01-10 is a Saturday.
    expect(isOffPeakDiscountActive(utcWeekend, utc(2026, 1, 10, 12, 0))).toBe(true)
    expect(isOffPeakDiscountActive(utcWeekend, utc(2026, 1, 5, 12, 0))).toBe(false)
  })

  it('returns false for an invalid timeZone instead of throwing', () => {
    const badZone: QuotaPoolOffPeakDiscount = {
      discountMultiplier: 0.5,
      weekendsAllDay: true,
      timeZone: 'Not/AZone'
    }
    expect(isOffPeakDiscountActive(badZone, utc(2026, 1, 10, 12, 0))).toBe(false)
  })

  it('ignores onlyDuringOffPeak — it gates ranking, not the window check', () => {
    const gated: QuotaPoolOffPeakDiscount = { ...DEEPSEEK, onlyDuringOffPeak: true }
    expect(isOffPeakDiscountActive(gated, utc(2026, 1, 5, 2, 0))).toBe(false)
    expect(isOffPeakDiscountActive(gated, utc(2026, 1, 5, 5, 0))).toBe(true)
  })
})

describe('nextOffPeakActivationMs', () => {
  it('returns the next UTC window start while inactive', () => {
    // Monday 2026-01-05 02:30 UTC is inside the 01:00-04:00 peak gap; the
    // 04:00-06:00 valley window opens two and a half hours later.
    const now = utc(2026, 1, 5, 2, 30)
    expect(nextOffPeakActivationMs(DEEPSEEK, now)).toBe(utc(2026, 1, 5, 4, 0))
  })

  it('returns the next valley window after a peak gap', () => {
    // Monday 07:30 UTC is inside the 06:00-10:00 peak; valley resumes 10:00.
    const now = utc(2026, 1, 5, 7, 30)
    expect(nextOffPeakActivationMs(DEEPSEEK, now)).toBe(utc(2026, 1, 5, 10, 0))
  })

  it('returns the next Saturday 00:00 local for a weekend-only rule', () => {
    const weekendOnly: QuotaPoolOffPeakDiscount = {
      discountMultiplier: 0.5,
      weekendsAllDay: true,
      timeZone: 'Asia/Shanghai'
    }
    // Wednesday 2026-01-07 12:00 UTC; next Saturday 00:00 Asia/Shanghai
    // (UTC+8, no DST) is Friday 2026-01-09 16:00 UTC.
    const now = utc(2026, 1, 7, 12, 0)
    expect(nextOffPeakActivationMs(weekendOnly, now)).toBe(utc(2026, 1, 9, 16, 0))
  })

  it('returns null when the discount can never activate', () => {
    const never: QuotaPoolOffPeakDiscount = { discountMultiplier: 0.5 }
    expect(nextOffPeakActivationMs(never, utc(2026, 1, 5, 12, 0))).toBeNull()
  })
})
