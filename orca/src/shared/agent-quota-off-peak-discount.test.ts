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

  it('activates all day on a weekday CN statutory holiday (issue #829)', () => {
    const withHolidays: QuotaPoolOffPeakDiscount = { ...DEEPSEEK, holidayCalendar: 'CN' }
    // Fri 2027-01-01 (元旦, holiday Jan 1-3): Beijing 10:00 = UTC 02:00 sits in
    // the weekday peak clock but the whole local day is off-peak.
    expect(isOffPeakDiscountActive(withHolidays, utc(2027, 1, 1, 2, 0))).toBe(true)
    // Local-date boundary: Beijing 2027-01-01 00:30 = UTC 2026-12-31 16:30.
    expect(isOffPeakDiscountActive(withHolidays, utc(2026, 12, 31, 16, 30))).toBe(true)
    // Without the calendar the same instants stay peak.
    expect(isOffPeakDiscountActive(DEEPSEEK, utc(2027, 1, 1, 2, 0))).toBe(false)
    // Mon 2027-01-04 is a regular workday: Beijing 09:30 = UTC 01:30 peak.
    expect(isOffPeakDiscountActive(withHolidays, utc(2027, 1, 4, 1, 30))).toBe(false)
    // Sat 2026-02-14 is a 春节调休上班 day — weekendsAllDay keeps it off-peak.
    expect(isOffPeakDiscountActive(withHolidays, utc(2026, 2, 14, 2, 0))).toBe(true)
    // Wed 2026-05-06 follows the Labor Day holiday (May 1-5): peak again.
    expect(isOffPeakDiscountActive(withHolidays, utc(2026, 5, 6, 2, 30))).toBe(false)
  })

  it('honours explicit offPeakDates on the configured zone local day', () => {
    const custom: QuotaPoolOffPeakDiscount = {
      discountMultiplier: 0.5,
      offPeakDates: ['2026-03-10'],
      timeZone: 'Asia/Shanghai'
    }
    // Tue 2026-03-10 Beijing 10:00 = UTC 02:00 — off-peak despite no windows.
    expect(isOffPeakDiscountActive(custom, utc(2026, 3, 10, 2, 0))).toBe(true)
    // Wed 2026-03-11 Beijing 10:00 = UTC 2026-03-11 02:00 — ordinary day, false.
    expect(isOffPeakDiscountActive(custom, utc(2026, 3, 11, 2, 0))).toBe(false)
    // Without a timeZone the same key is read as a UTC local date.
    const utcCustom: QuotaPoolOffPeakDiscount = {
      discountMultiplier: 0.5,
      offPeakDates: ['2026-03-10']
    }
    expect(isOffPeakDiscountActive(utcCustom, utc(2026, 3, 10, 12, 0))).toBe(true)
    expect(isOffPeakDiscountActive(utcCustom, utc(2026, 3, 11, 0, 30))).toBe(false)
    // Unvalidated garbage never matches and never throws.
    const bad: QuotaPoolOffPeakDiscount = {
      discountMultiplier: 0.5,
      offPeakDates: ['bogus', '2027-02-30']
    }
    expect(isOffPeakDiscountActive(bad, utc(2027, 2, 28, 12, 0))).toBe(false)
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

  it('returns the holiday local 00:00 ahead of the next window (issue #829)', () => {
    const withHolidays: QuotaPoolOffPeakDiscount = { ...DEEPSEEK, holidayCalendar: 'CN' }
    // Thu 2026-12-31 18:00 Beijing = UTC 10:00, inside the valley window. The
    // next activation is Fri 2027-01-01 00:00 Asia/Shanghai = UTC 16:00,
    // earlier than the next UTC window start (Jan 1 04:00 UTC).
    const now = utc(2026, 12, 31, 10, 0)
    expect(nextOffPeakActivationMs(withHolidays, now)).toBe(utc(2026, 12, 31, 16, 0))
  })

  it('activates a holiday-only config at the next holiday 00:00 local', () => {
    const holidayOnly: QuotaPoolOffPeakDiscount = {
      discountMultiplier: 0.5,
      holidayCalendar: 'CN',
      timeZone: 'Asia/Shanghai'
    }
    // Wed 2026-12-30 20:00 Beijing = UTC 12:00; with no UTC windows the next
    // listed date is 2027-01-01, whose local 00:00 is UTC 2026-12-31 16:00.
    const now = utc(2026, 12, 30, 12, 0)
    expect(nextOffPeakActivationMs(holidayOnly, now)).toBe(utc(2026, 12, 31, 16, 0))
  })

  it('activates an offPeakDates-only config at the listed local 00:00', () => {
    const custom: QuotaPoolOffPeakDiscount = {
      discountMultiplier: 0.5,
      offPeakDates: ['2027-06-09'],
      timeZone: 'Asia/Shanghai'
    }
    // Wed 2027-06-09 00:00 Asia/Shanghai = UTC 2027-06-08 16:00.
    const now = utc(2027, 6, 1, 0, 0)
    expect(nextOffPeakActivationMs(custom, now)).toBe(utc(2027, 6, 8, 16, 0))
    // Only unparseable dates configured: the config can never activate.
    const bad: QuotaPoolOffPeakDiscount = {
      discountMultiplier: 0.5,
      offPeakDates: ['bogus', '2027-02-30']
    }
    expect(nextOffPeakActivationMs(bad, utc(2027, 1, 1, 0, 0))).toBeNull()
  })

  it('returns null when the discount can never activate', () => {
    const never: QuotaPoolOffPeakDiscount = { discountMultiplier: 0.5 }
    expect(nextOffPeakActivationMs(never, utc(2026, 1, 5, 12, 0))).toBeNull()
  })
})
