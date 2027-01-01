/**
 * China statutory public-holiday dates (放假日) keyed by 'YYYY-MM-DD' in the
 * configured `timeZone`'s local calendar. Sourced from the State Council
 * scheduling notices (国办发明电〔2025〕7号 for 2026, 〔2026〕10号 for 2027).
 * Only the announced leave ranges are listed: makeup workdays on weekends are
 * deliberately NOT subtracted — providers such as DeepSeek keep weekends
 * off-peak even on 调休上班 days. Append each year's ranges here as the
 * notices are published; dates are matched as whole local days.
 */
const CN_HOLIDAY_RANGES_2026: readonly (readonly [string, string])[] = [
  ['2026-01-01', '2026-01-03'], // 元旦
  ['2026-02-15', '2026-02-23'], // 春节
  ['2026-04-04', '2026-04-06'], // 清明节
  ['2026-05-01', '2026-05-05'], // 劳动节
  ['2026-06-19', '2026-06-21'], // 端午节
  ['2026-09-25', '2026-09-27'], // 中秋节
  ['2026-10-01', '2026-10-07'] // 国庆节
]

const CN_HOLIDAY_RANGES_2027: readonly (readonly [string, string])[] = [
  ['2027-01-01', '2027-01-03'], // 元旦
  ['2027-02-05', '2027-02-13'], // 春节
  ['2027-04-03', '2027-04-05'], // 清明节
  ['2027-05-01', '2027-05-05'], // 劳动节
  ['2027-06-09', '2027-06-09'], // 端午节
  ['2027-09-15', '2027-09-15'], // 中秋节
  ['2027-10-01', '2027-10-07'] // 国庆节
]

function expandRange(start: string, end: string): string[] {
  const dates: string[] = []
  const cursor = new Date(`${start}T00:00:00Z`)
  const last = new Date(`${end}T00:00:00Z`)
  while (cursor.getTime() <= last.getTime()) {
    dates.push(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return dates
}

export const CN_PUBLIC_HOLIDAY_DATES: ReadonlySet<string> = new Set(
  [...CN_HOLIDAY_RANGES_2026, ...CN_HOLIDAY_RANGES_2027].flatMap(([start, end]) =>
    expandRange(start, end)
  )
)
