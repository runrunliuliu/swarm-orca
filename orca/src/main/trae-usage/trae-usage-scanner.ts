import { attributeUsageEvent } from '../usage/usage-event-attribution'
import { createUsageEventAggregation } from '../usage/usage-event-aggregation'
import { readJsonlLinesFromOffset } from '../usage/jsonl-line-offsets'
import type { UsageScanWorktreeRef } from '../usage/usage-provider-contract'
import {
  createUsageWorktreeResolver,
  type UsageWorktreeResolver
} from '../usage/usage-worktree-resolver'
import {
  listTraeSessionLogs,
  resolveTraeSessionsDir,
  type TraeSessionLogRef
} from './trae-session-discovery'
import { parseTraeUsageLine, traeLineKind, type TraeUsageParseContext } from './trae-usage-parser'
import type {
  TraeUsageAttributedEvent,
  TraeUsageDailyAggregate,
  TraeUsageMetric,
  TraeUsagePersistedFile,
  TraeUsageSession
} from './types'

const YIELD_EVERY_FILES = 10

export const traeUsageAggregation = createUsageEventAggregation<
  TraeUsageAttributedEvent,
  TraeUsageMetric
>({
  metric: {
    empty: () => ({ unmeasuredInputTokens: 0, cacheReportedEvents: 0 }),
    fromEvent: (event) => ({
      unmeasuredInputTokens: event.cacheReported ? 0 : event.inputTokens,
      cacheReportedEvents: event.cacheReported ? 1 : 0
    }),
    fold: (target, source) => {
      target.unmeasuredInputTokens += source.unmeasuredInputTokens
      target.cacheReportedEvents += source.cacheReportedEvents
    }
  },
  cloneSessionForMerge: (session) => ({
    ...session,
    locationBreakdown: session.locationBreakdown.map((entry) => ({ ...entry })),
    modelBreakdown: session.modelBreakdown.map((entry) => ({ ...entry })),
    locationModelBreakdown: session.locationModelBreakdown.map((entry) => ({ ...entry }))
  })
})

async function yieldToEventLoop(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

export async function parseTraeUsageFile(
  info: TraeSessionLogRef,
  resolveWorktree: UsageWorktreeResolver,
  claimEventKey: (eventKey: string) => boolean
): Promise<TraeUsagePersistedFile> {
  const context: TraeUsageParseContext = {
    sessionId: info.sessionId,
    cwd: null,
    model: null,
    seenRequests: new Map()
  }
  const events: TraeUsageAttributedEvent[] = []
  const ownedEventKeys = new Set<string>()
  let hasDeferredClaims = false
  // A partial tail line fails JSON.parse; the size change makes the next scan reparse it.
  for await (const { line } of readJsonlLinesFromOffset(info.path, 0)) {
    if (traeLineKind(line) === null) {
      continue
    }
    for (const parsed of parseTraeUsageLine(line, context)) {
      if (!claimEventKey(parsed.eventKey)) {
        hasDeferredClaims = true
        continue
      }
      ownedEventKeys.add(parsed.eventKey)
      const attributed = attributeUsageEvent(parsed, resolveWorktree)
      if (attributed) {
        events.push(attributed)
      }
    }
  }
  return {
    path: info.path,
    mtimeMs: info.mtimeMs,
    size: info.size,
    ...traeUsageAggregation.aggregate(events),
    ownedEventKeys: [...ownedEventKeys],
    hasDeferredClaims
  }
}

export type TraeUsageScanOptions = {
  /** Sessions root (`~/.trae/cli/sessions`) instead of the host default. */
  sessionsDir?: string
  onFilesScanned?: (count: number) => void
}

/**
 * Same idempotency contract as the CodeBuddy scanner: an unchanged
 * `mtimeMs`/`size` reuses the cached projection, a changed file reparses from
 * byte 0, and `claimEventKey` drops records a second file also contains.
 */
export async function scanTraeUsageFiles(
  worktrees: UsageScanWorktreeRef[],
  previousProcessedFiles: TraeUsagePersistedFile[],
  options: TraeUsageScanOptions = {}
): Promise<{
  processedFiles: TraeUsagePersistedFile[]
  sessions: TraeUsageSession[]
  dailyAggregates: TraeUsageDailyAggregate[]
}> {
  const logs = await listTraeSessionLogs(options.sessionsDir ?? resolveTraeSessionsDir())
  const previousByPath = new Map(previousProcessedFiles.map((file) => [file.path, file]))
  const resolveWorktree = await createUsageWorktreeResolver(worktrees)

  const currentPaths = new Set(logs.map((log) => log.path))
  const lostOwnerPath = previousProcessedFiles.some(
    (file) => !currentPaths.has(file.path) && file.ownedEventKeys.length > 0
  )
  const eventOwnerByKey = new Map<string, string>()
  const claimFor =
    (path: string) =>
    (eventKey: string): boolean => {
      const owner = eventOwnerByKey.get(eventKey)
      if (owner !== undefined && owner !== path) {
        return false
      }
      eventOwnerByKey.set(eventKey, path)
      return true
    }

  const isStatUnchanged = (log: TraeSessionLogRef): boolean => {
    const previous = previousByPath.get(log.path)
    return (
      previous !== undefined &&
      !(lostOwnerPath && previous.hasDeferredClaims) &&
      previous.mtimeMs === log.mtimeMs &&
      previous.size === log.size
    )
  }
  for (const log of logs) {
    if (isStatUnchanged(log)) {
      for (const eventKey of previousByPath.get(log.path)?.ownedEventKeys ?? []) {
        if (!eventOwnerByKey.has(eventKey)) {
          eventOwnerByKey.set(eventKey, log.path)
        }
      }
    }
  }

  const processedByPath = new Map<string, TraeUsagePersistedFile>()
  let parsedCount = 0
  for (const log of logs) {
    const previous = previousByPath.get(log.path)
    if (previous && isStatUnchanged(log)) {
      processedByPath.set(log.path, previous)
      continue
    }
    try {
      processedByPath.set(
        log.path,
        await parseTraeUsageFile(log, resolveWorktree, claimFor(log.path))
      )
    } catch {
      // Unreadable or vanished mid-scan; the next scan retries it.
    }
    options.onFilesScanned?.(1)
    parsedCount++
    if (parsedCount % YIELD_EVERY_FILES === 0) {
      await yieldToEventLoop()
    }
  }

  const processedFiles: TraeUsagePersistedFile[] = []
  const sessionsById = new Map<string, TraeUsageSession>()
  const dailyByKey = new Map<string, TraeUsageDailyAggregate>()
  for (const log of logs) {
    const processed = processedByPath.get(log.path)
    if (!processed) {
      continue
    }
    processedFiles.push(processed)
    traeUsageAggregation.mergeSessions(sessionsById, processed.sessions)
    traeUsageAggregation.mergeDailyAggregates(dailyByKey, processed.dailyAggregates)
  }

  return {
    processedFiles,
    sessions: traeUsageAggregation.finalizeSessions(sessionsById),
    dailyAggregates: traeUsageAggregation.sortDailyAggregates(dailyByKey)
  }
}
