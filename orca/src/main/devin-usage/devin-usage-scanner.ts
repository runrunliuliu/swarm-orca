import { readFile, stat } from 'node:fs/promises'
import { attributeUsageEvent } from '../usage/usage-event-attribution'
import { createUsageEventAggregation } from '../usage/usage-event-aggregation'
import type { UsageScanWorktreeRef } from '../usage/usage-provider-contract'
import {
  createUsageWorktreeResolver,
  type UsageWorktreeResolver
} from '../usage/usage-worktree-resolver'
import { listDevinTranscriptFiles, type DevinTranscriptRef } from './devin-transcript-discovery'
import { parseDevinTranscript } from './devin-transcript-parser'
import { readDevinSessionIndex, type DevinSessionIndex } from './devin-session-index'
import { resolveDevinUsageRoots } from './devin-usage-paths'
import type {
  DevinUsageAttributedEvent,
  DevinUsageDailyAggregate,
  DevinUsageMetric,
  DevinUsagePersistedFile,
  DevinUsageProcessedFile,
  DevinUsageSession
} from './types'

const YIELD_EVERY_FILES = 10

export const devinUsageAggregation = createUsageEventAggregation<
  DevinUsageAttributedEvent,
  DevinUsageMetric
>({
  metric: { empty: () => ({}), fromEvent: () => ({}), fold: () => {} },
  cloneSessionForMerge: (session) => ({
    ...session,
    locationBreakdown: session.locationBreakdown.map((entry) => ({ ...entry })),
    modelBreakdown: session.modelBreakdown.map((entry) => ({ ...entry })),
    locationModelBreakdown: session.locationModelBreakdown.map((entry) => ({ ...entry }))
  })
})

type DevinTranscriptInfo = DevinTranscriptRef & DevinUsageProcessedFile

async function yieldToEventLoop(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

async function statTranscript(ref: DevinTranscriptRef): Promise<DevinTranscriptInfo | null> {
  try {
    const fileStat = await stat(ref.path)
    return fileStat.isFile() ? { ...ref, mtimeMs: fileStat.mtimeMs, size: fileStat.size } : null
  } catch {
    return null
  }
}

export async function parseDevinUsageFile(
  info: DevinUsageProcessedFile,
  sessionIndex: DevinSessionIndex,
  resolveWorktree: UsageWorktreeResolver,
  claimEventKey: (eventKey: string) => boolean
): Promise<DevinUsagePersistedFile> {
  const content = await readFile(info.path, 'utf-8')
  const parsed = parseDevinTranscript(content, info.path, { sessionIndex })
  const events: DevinUsageAttributedEvent[] = []
  const ownedEventKeys = new Set<string>()
  let hasDeferredClaims = false
  for (const event of parsed?.events ?? []) {
    if (!claimEventKey(event.eventKey)) {
      hasDeferredClaims = true
      continue
    }
    ownedEventKeys.add(event.eventKey)
    const attributed = attributeUsageEvent(event, resolveWorktree)
    if (attributed) {
      events.push(attributed)
    }
  }
  return {
    path: info.path,
    mtimeMs: info.mtimeMs,
    size: info.size,
    ...devinUsageAggregation.aggregate(events),
    ownedEventKeys: [...ownedEventKeys],
    hasDeferredClaims
  }
}

export type DevinUsageScanOptions = {
  /** Transcript roots (`transcripts/`, `agent_logs/`) instead of the host default. */
  transcriptDirs?: readonly string[]
  /** sessions.db path; `null` disables the cwd/model fallback index. */
  sessionsDbPath?: string | null
  onFilesScanned?: (count: number) => void
}

/**
 * ATIF transcripts are whole-document JSON, rewritten on each export, so a
 * changed `mtimeMs`/`size` means a full re-read — there is no append offset to
 * resume. The claim map still matters: `transcripts/` and `agent_logs/` can
 * hold the same session, and identical steps produce identical event keys.
 */
export async function scanDevinUsageFiles(
  worktrees: UsageScanWorktreeRef[],
  previousProcessedFiles: DevinUsagePersistedFile[],
  options: DevinUsageScanOptions = {}
): Promise<{
  processedFiles: DevinUsagePersistedFile[]
  sessions: DevinUsageSession[]
  dailyAggregates: DevinUsageDailyAggregate[]
}> {
  const roots = resolveDevinUsageRoots()
  const dirs = options.transcriptDirs ?? roots.transcriptDirs
  const refs = await listDevinTranscriptFiles(dirs)
  const previousByPath = new Map(previousProcessedFiles.map((file) => [file.path, file]))
  const resolveWorktree = await createUsageWorktreeResolver(worktrees)

  const transcripts: DevinTranscriptInfo[] = []
  for (const [index, ref] of refs.entries()) {
    const info = await statTranscript(ref)
    if (info) {
      transcripts.push(info)
    }
    if ((index + 1) % YIELD_EVERY_FILES === 0) {
      await yieldToEventLoop()
    }
  }

  const currentPaths = new Set(transcripts.map((file) => file.path))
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

  const isStatUnchanged = (file: DevinTranscriptInfo): boolean => {
    const previous = previousByPath.get(file.path)
    return (
      previous !== undefined &&
      !(lostOwnerPath && previous.hasDeferredClaims) &&
      previous.mtimeMs === file.mtimeMs &&
      previous.size === file.size
    )
  }
  for (const file of transcripts) {
    if (isStatUnchanged(file)) {
      for (const eventKey of previousByPath.get(file.path)?.ownedEventKeys ?? []) {
        if (!eventOwnerByKey.has(eventKey)) {
          eventOwnerByKey.set(eventKey, file.path)
        }
      }
    }
  }

  let sessionIndex: DevinSessionIndex = new Map()
  const sessionsDbPath =
    options.sessionsDbPath === undefined ? roots.sessionsDbPath : options.sessionsDbPath
  if (sessionsDbPath) {
    try {
      sessionIndex = readDevinSessionIndex(sessionsDbPath)
    } catch {
      // A locked or absent db costs attribution, not the scan.
    }
  }

  const processedByPath = new Map<string, DevinUsagePersistedFile>()
  let parsedCount = 0
  for (const file of transcripts) {
    const previous = previousByPath.get(file.path)
    if (previous && isStatUnchanged(file)) {
      processedByPath.set(file.path, previous)
      continue
    }
    try {
      processedByPath.set(
        file.path,
        await parseDevinUsageFile(file, sessionIndex, resolveWorktree, claimFor(file.path))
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

  const processedFiles: DevinUsagePersistedFile[] = []
  const sessionsById = new Map<string, DevinUsageSession>()
  const dailyByKey = new Map<string, DevinUsageDailyAggregate>()
  for (const file of transcripts) {
    const processed = processedByPath.get(file.path)
    if (!processed) {
      continue
    }
    processedFiles.push(processed)
    devinUsageAggregation.mergeSessions(sessionsById, processed.sessions)
    devinUsageAggregation.mergeDailyAggregates(dailyByKey, processed.dailyAggregates)
  }

  return {
    processedFiles,
    sessions: devinUsageAggregation.finalizeSessions(sessionsById),
    dailyAggregates: devinUsageAggregation.sortDailyAggregates(dailyByKey)
  }
}
