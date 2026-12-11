import { stat } from 'node:fs/promises'
import { attributeUsageEvent } from '../usage/usage-event-attribution'
import { createUsageEventAggregation } from '../usage/usage-event-aggregation'
import { readJsonlLinesFromOffset } from '../usage/jsonl-line-offsets'
import type { UsageScanWorktreeRef } from '../usage/usage-provider-contract'
import {
  createUsageWorktreeResolver,
  type UsageWorktreeResolver
} from '../usage/usage-worktree-resolver'
import {
  listCodebuddySessionLogs,
  type CodebuddySessionLogRef
} from './codebuddy-session-discovery'
import {
  codebuddyLineMayMatter,
  parseCodebuddyUsageLine,
  type CodebuddyUsageParseContext
} from './codebuddy-usage-parser'
import type {
  CodebuddyUsageAttributedEvent,
  CodebuddyUsageDailyAggregate,
  CodebuddyUsageMetric,
  CodebuddyUsagePersistedFile,
  CodebuddyUsageProcessedFile,
  CodebuddyUsageSession
} from './types'

const YIELD_EVERY_FILES = 10

export const codebuddyUsageAggregation = createUsageEventAggregation<
  CodebuddyUsageAttributedEvent,
  CodebuddyUsageMetric
>({
  metric: { empty: () => ({}), fromEvent: () => ({}), fold: () => {} },
  cloneSessionForMerge: (session) => ({
    ...session,
    locationBreakdown: session.locationBreakdown.map((entry) => ({ ...entry })),
    modelBreakdown: session.modelBreakdown.map((entry) => ({ ...entry })),
    locationModelBreakdown: session.locationModelBreakdown.map((entry) => ({ ...entry }))
  })
})

type CodebuddySessionLogInfo = CodebuddySessionLogRef & CodebuddyUsageProcessedFile

async function yieldToEventLoop(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

async function statSessionLog(
  ref: CodebuddySessionLogRef
): Promise<CodebuddySessionLogInfo | null> {
  try {
    const fileStat = await stat(ref.path)
    return fileStat.isFile() ? { ...ref, mtimeMs: fileStat.mtimeMs, size: fileStat.size } : null
  } catch {
    return null
  }
}

export async function parseCodebuddyUsageFile(
  info: CodebuddySessionLogInfo,
  resolveWorktree: UsageWorktreeResolver,
  claimEventKey: (eventKey: string) => boolean
): Promise<CodebuddyUsagePersistedFile> {
  const context: CodebuddyUsageParseContext = {
    sessionId: info.sessionId,
    cwd: null,
    occurrences: new Map()
  }
  const events: CodebuddyUsageAttributedEvent[] = []
  const ownedEventKeys = new Set<string>()
  let hasDeferredClaims = false
  // A partial tail line fails JSON.parse; the size change makes the next scan reparse it.
  for await (const { line } of readJsonlLinesFromOffset(info.path, 0)) {
    if (!codebuddyLineMayMatter(line)) {
      continue
    }
    for (const parsed of parseCodebuddyUsageLine(line, context)) {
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
    ...codebuddyUsageAggregation.aggregate(events),
    ownedEventKeys: [...ownedEventKeys],
    hasDeferredClaims
  }
}

export type CodebuddyUsageScanOptions = {
  /** Projects root (`~/.codebuddy/projects`) instead of the host default. */
  projectsDir?: string
  onFilesScanned?: (count: number) => void
}

/**
 * Same idempotency contract as the Muse scanner: an unchanged
 * `mtimeMs`/`size` reuses the cached projection, a changed file reparses from
 * byte 0, and `claimEventKey` drops records a second file also contains.
 */
export async function scanCodebuddyUsageFiles(
  worktrees: UsageScanWorktreeRef[],
  previousProcessedFiles: CodebuddyUsagePersistedFile[],
  options: CodebuddyUsageScanOptions = {}
): Promise<{
  processedFiles: CodebuddyUsagePersistedFile[]
  sessions: CodebuddyUsageSession[]
  dailyAggregates: CodebuddyUsageDailyAggregate[]
}> {
  const refs = await listCodebuddySessionLogs(options.projectsDir)
  const previousByPath = new Map(previousProcessedFiles.map((file) => [file.path, file]))
  const resolveWorktree = await createUsageWorktreeResolver(worktrees)

  const logs: CodebuddySessionLogInfo[] = []
  for (const [index, ref] of refs.entries()) {
    const info = await statSessionLog(ref)
    if (info) {
      logs.push(info)
    }
    if ((index + 1) % YIELD_EVERY_FILES === 0) {
      await yieldToEventLoop()
    }
  }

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

  const isStatUnchanged = (log: CodebuddySessionLogInfo): boolean => {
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

  const processedByPath = new Map<string, CodebuddyUsagePersistedFile>()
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
        await parseCodebuddyUsageFile(log, resolveWorktree, claimFor(log.path))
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

  const processedFiles: CodebuddyUsagePersistedFile[] = []
  const sessionsById = new Map<string, CodebuddyUsageSession>()
  const dailyByKey = new Map<string, CodebuddyUsageDailyAggregate>()
  for (const log of logs) {
    const processed = processedByPath.get(log.path)
    if (!processed) {
      continue
    }
    processedFiles.push(processed)
    codebuddyUsageAggregation.mergeSessions(sessionsById, processed.sessions)
    codebuddyUsageAggregation.mergeDailyAggregates(dailyByKey, processed.dailyAggregates)
  }

  return {
    processedFiles,
    sessions: codebuddyUsageAggregation.finalizeSessions(sessionsById),
    dailyAggregates: codebuddyUsageAggregation.sortDailyAggregates(dailyByKey)
  }
}
