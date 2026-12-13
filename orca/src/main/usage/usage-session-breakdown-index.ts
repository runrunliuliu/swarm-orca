import {
  usageModelBreakdownKey,
  type UsageSession,
  type UsageLocationBreakdown,
  type UsageModelBreakdown,
  type UsageLocationModelBreakdown
} from './usage-rollup-records'

export function usageLocationModelKey(locationKey: string, modelIdentity: string): string {
  return JSON.stringify([locationKey, modelIdentity])
}

export function indexUsageSessionBreakdowns<TMetric>(session: UsageSession<TMetric>) {
  const locations = new Map<string, UsageLocationBreakdown<TMetric>>()
  const models = new Map<string, UsageModelBreakdown<TMetric>>()
  const locationModels = new Map<string, UsageLocationModelBreakdown<TMetric>>()
  for (const entry of session.locationBreakdown) {
    if (!locations.has(entry.locationKey)) {
      locations.set(entry.locationKey, entry)
    }
  }
  for (const entry of session.modelBreakdown) {
    const key = usageModelBreakdownKey(entry)
    if (!models.has(key)) {
      models.set(key, entry)
    }
  }
  for (const entry of session.locationModelBreakdown) {
    const key = usageLocationModelKey(entry.locationKey, usageModelBreakdownKey(entry))
    if (!locationModels.has(key)) {
      locationModels.set(key, entry)
    }
  }
  return { locations, models, locationModels }
}

export type UsageSessionBreakdownIndex<TMetric> = ReturnType<
  typeof indexUsageSessionBreakdowns<TMetric>
>
