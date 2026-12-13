/**
 * Record shapes every event-based usage provider (Codex, OpenCode, future plugin sources)
 * rolls up to. Each provider carries exactly one extra metric alongside the token counters —
 * Codex tracks inferred pricing, OpenCode tracks cost — so that metric stays generic instead
 * of forcing a nullable union onto both.
 */

/**
 * The model dimensions an event can carry beyond the model name itself (issue #290).
 * Optional so providers whose logs record neither keep their existing rows: absent
 * and `null` both mean "the source did not say", never a guessed value.
 */
export type UsageModelDimensionFields = {
  provider?: string | null
  reasoningEffort?: string | null
}

export type UsageAttributedEventFields = UsageModelDimensionFields & {
  sessionId: string
  timestamp: string
  model: string | null
  day: string
  projectKey: string
  projectLabel: string
  repoId: string | null
  worktreeId: string | null
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
}

export type UsageLocationBreakdown<TMetric> = {
  locationKey: string
  projectLabel: string
  repoId: string | null
  worktreeId: string | null
  eventCount: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
} & TMetric

export type UsageModelBreakdown<TMetric> = UsageModelDimensionFields & {
  modelKey: string
  modelLabel: string
  eventCount: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
} & TMetric

export type UsageLocationModelBreakdown<TMetric> = UsageModelDimensionFields & {
  locationKey: string
  modelKey: string
  modelLabel: string
  repoId: string | null
  worktreeId: string | null
  eventCount: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
} & TMetric

export type UsageSession<TMetric> = {
  sessionId: string
  firstTimestamp: string
  lastTimestamp: string
  primaryModel: string | null
  hasMixedModels: boolean
  primaryProjectLabel: string
  hasMixedLocations: boolean
  primaryWorktreeId: string | null
  primaryRepoId: string | null
  eventCount: number
  totalInputTokens: number
  totalCachedInputTokens: number
  totalOutputTokens: number
  totalReasoningOutputTokens: number
  totalTokens: number
  locationBreakdown: UsageLocationBreakdown<TMetric>[]
  modelBreakdown: UsageModelBreakdown<TMetric>[]
  locationModelBreakdown: UsageLocationModelBreakdown<TMetric>[]
} & TMetric

export type UsageDailyAggregate<TMetric> = UsageModelDimensionFields & {
  day: string
  model: string | null
  projectKey: string
  projectLabel: string
  repoId: string | null
  worktreeId: string | null
  eventCount: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
} & TMetric

/** How a provider seeds, reads, and combines its one extra metric. */
export type UsageMetricFold<TEvent, TMetric> = {
  empty(): TMetric
  fromEvent(event: TEvent): TMetric
  fold(target: TMetric, source: TMetric): void
}

/**
 * The identity two model usages share only when provider, model and effort all
 * agree. `null`/`undefined` dimensions mean "not recorded" and group together —
 * they never merge a recorded provider into an unrecorded one.
 */
export function usageModelIdentityKey(parts: {
  model: string | null
  provider?: string | null
  reasoningEffort?: string | null
}): string {
  return JSON.stringify([
    parts.provider ?? null,
    parts.model ?? null,
    parts.reasoningEffort ?? null
  ])
}

export function usageEventModelKey(event: {
  model: string | null
  provider?: string | null
  reasoningEffort?: string | null
}): string {
  return usageModelIdentityKey(event)
}

/** Same identity for a persisted breakdown entry (`modelKey` 'unknown' ≡ null model). */
export function usageModelBreakdownKey(entry: {
  modelKey: string
  provider?: string | null
  reasoningEffort?: string | null
}): string {
  return usageModelIdentityKey({
    model: entry.modelKey === 'unknown' ? null : entry.modelKey,
    provider: entry.provider,
    reasoningEffort: entry.reasoningEffort
  })
}

export function usageDailyAggregateKey(record: {
  day: string
  model: string | null
  projectKey: string
  provider?: string | null
  reasoningEffort?: string | null
}): string {
  return JSON.stringify([
    record.day,
    record.provider ?? null,
    record.model ?? 'unknown',
    record.reasoningEffort ?? null,
    record.projectKey
  ])
}
