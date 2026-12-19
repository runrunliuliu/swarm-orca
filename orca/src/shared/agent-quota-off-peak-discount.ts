import type { QuotaPoolOffPeakDiscount } from './agent-quota-routing-types'

function parseUtcMinutes(hhmm: string): number {
  const [hours, minutes] = hhmm.split(':').map(Number)
  return hours * 60 + minutes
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
  const startMin = parseUtcMinutes(discount.startUtc)
  const endMin = parseUtcMinutes(discount.endUtc)
  if (startMin === endMin) {
    return false
  }
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin
  }
  // Wraps past UTC midnight (e.g. 16:30 -> 00:30).
  return currentMin >= startMin || currentMin < endMin
}
