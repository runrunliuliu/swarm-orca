/**
 * Antigravity (`agy`) usage scanner: turns the CLI's per-conversation SQLite databases into the
 * shared event rollups.
 *
 * **Accounting** (pinned by `antigravity-usage-provider.test.ts`, and verified against every
 * conversation on this host before the code was written — see the header of
 * `antigravity-usage-proto.ts` for the cross-checks):
 *
 * - one `gen_metadata` row = one model call = one counted event;
 * - `totalTokens = input + cacheRead + cacheWrite + output` (cache reads are a **peer** bucket,
 *   not a subset of the prompt: the CLI's own context estimate equals the sum, not the input);
 * - `thinking` is inside `output`, so it is reported as a subset and never added on top;
 * - cost is whatever the CLI recorded (`model_cost`), which on every sampled generation was
 *   nothing: tokens are counted and the money is `null`, flagged `hasUnpricedModels`. No model
 *   price list is consulted, and a placeholder model id is never replaced by a "closest" name.
 *
 * **Workspace attribution** comes from the conversation's own `workspace_uris`
 * (`trajectory_metadata_blob`, falling back to `conversation_summaries.db`), converted from
 * `file://` URIs to paths and resolved against the known worktrees by path containment:
 *
 * - exactly one URI, resolves to a worktree → attributed to that worktree;
 * - one URI that resolves nowhere → counted, but unattributed (`scope: 'orca'` excludes it,
 *   `scope: 'all'` includes it);
 * - several URIs that disagree about the worktree → unattributed. A conversation can span
 *   workspaces, and picking one of them would attribute tokens to the wrong project. There is
 *   no text-and-time-window fallback here: `ai-vault/session-scanner-antigravity-history.ts`
 *   exists because `history.jsonl` rows carry no conversation id; our id is the file name and
 *   the workspace is a column in the same file, so that matcher has nothing to add.
 *
 * **Idempotency**:
 *
 * - an unchanged `mtimeMs`/`size` reuses the cached projection and does not open the database;
 * - any change re-reads the whole database from row 0, and the read replaces the cached rows by
 *   `gen_metadata.idx`. A resumed read from `lastGenerationIndex` was abandoned: SQLite grows
 *   the `-wal` for updates to rows it already holds, not only for appends, so "the pages file
 *   did not shrink" is not proof that the rows under a cached prefix still say what they said.
 *   A generation rewritten in place (a retry that rescored an earlier call) could keep its old
 *   tokens forever. Re-reading is cheap here — one conversation holds a few hundred rows and
 *   every read already walks the whole `steps` table to place generations on the wall clock —
 *   so the saving did not buy enough to risk a wrong total.
 * - a rewrite that keeps the same byte length (SQLite pages make that common) or a shrink is
 *   therefore covered by the same rule: the cached rows never survive a change signature.
 *   The timestamp is never invented from the scan time.
 *
 * `battle_id`/fork conversations are separately stored databases with their own conversation
 * id, so they are counted once each; the `conversationId:generationIndex` claim additionally
 * stops a copied database (a backup of the same id) from counting the same call twice.
 */
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { yieldToEventLoop } from '../../shared/event-loop-yield'
import { attributeUsageEvent } from '../usage/usage-event-attribution'
import { createUsageEventAggregation } from '../usage/usage-event-aggregation'
import { isMissingPathError } from '../usage/usage-file-errors'
import type {
  UsageProvider,
  UsageScanWorktreeRef
} from '../usage/usage-provider-contract'
import {
  createUsageWorktreeResolver,
  type UsageWorktreeResolver
} from '../usage/usage-worktree-resolver'
import type { UsageDailyAggregate, UsageSession } from '../usage/usage-rollup-records'
import {
  getConversationDatabaseInfo,
  type AntigravityConversationFileInfo,
  listAntigravityConversationDatabases,
  parseConversationDatabaseFileName,
  readAntigravityConversationDatabase,
  readAntigravityWorkspaceUriFallbacks,
  resolveAntigravityConversationsDir,
  resolveAntigravityConversationSummariesPath,
  type AntigravityGeneration
} from './antigravity-conversation-db'

export const ANTIGRAVITY_USAGE_SCHEMA_VERSION = 2

const YIELD_EVERY_DATABASES = 2

/** The one metric this source adds to the shared token counters: cache writes and money. */
export type AntigravityUsageMetric = {
  cacheWriteTokens: number
  costUsd: number
  pricedGenerations: number
  unpricedGenerations: number
}

export type AntigravityUsageSession = UsageSession<AntigravityUsageMetric>
export type AntigravityUsageDailyAggregate = UsageDailyAggregate<AntigravityUsageMetric>

/** One model call after attribution: the shape the shared aggregator folds. */
export type AntigravityUsageEvent = {
  sessionId: string
  timestamp: string
  generationIndex: number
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
  cacheWriteTokens: number
  costUsd: number | null
}

export const antigravityUsageAggregation = createUsageEventAggregation<
  AntigravityUsageEvent,
  AntigravityUsageMetric
>({
  metric: {
    empty: () => ({ cacheWriteTokens: 0, costUsd: 0, pricedGenerations: 0, unpricedGenerations: 0 }),
    fromEvent: (event) => ({
      cacheWriteTokens: event.cacheWriteTokens,
      costUsd: event.costUsd ?? 0,
      pricedGenerations: event.costUsd === null ? 0 : 1,
      unpricedGenerations: event.costUsd === null ? 1 : 0
    }),
    fold: (target, source) => {
      target.cacheWriteTokens += source.cacheWriteTokens
      target.costUsd += source.costUsd
      target.pricedGenerations += source.pricedGenerations
      target.unpricedGenerations += source.unpricedGenerations
    }
  },
  cloneSessionForMerge: (session) => ({
    ...session,
    locationBreakdown: session.locationBreakdown.map((entry) => ({ ...entry })),
    modelBreakdown: session.modelBreakdown.map((entry) => ({ ...entry })),
    locationModelBreakdown: session.locationModelBreakdown.map((entry) => ({ ...entry }))
  })
})

export type AntigravityUsagePersistedDatabase = {
  path: string
  conversationId: string
  /**
   * The change signature of the bytes this projection was built from: the pages file and its
   * `-wal`, both size and mtime. All four must still match for a conversation to be reused.
   */
  databaseSize: number
  databaseMtimeMs: number
  walSize: number
  walMtimeMs: number
  workspaceUris: string[]
  /** Highest `gen_metadata.idx` this projection covers, recorded for diagnostics only. */
  lastGenerationIndex: number
  generations: AntigravityGeneration[]
}

export type AntigravityUsagePersistedState = {
  schemaVersion: number
  worktreeFingerprint: string | null
  processedDatabases: AntigravityUsagePersistedDatabase[]
  sessions: AntigravityUsageSession[]
  dailyAggregates: AntigravityUsageDailyAggregate[]
  scanState: {
    enabled: boolean
    lastScanStartedAt: number | null
    lastScanCompletedAt: number | null
    lastScanError: string | null
  }
}

/** `file:///Users/me/repo` → `/Users/me/repo`; a plain path passes through unchanged. */
export function workspaceUriToPath(uri: string): string | null {
  const trimmed = uri.trim()
  if (!trimmed) {
    return null
  }
  if (!trimmed.startsWith('file://')) {
    return trimmed
  }
  try {
    return fileURLToPath(trimmed)
  } catch {
    // A malformed URI is a conversation whose workspace we cannot name, not a scan failure.
    return null
  }
}

/**
 * The single `cwd` an event is attributed from, or `null` when the conversation's workspace
 * cannot be named confidently. See the module header for the three cases.
 */
export function resolveConversationCwd(
  workspaceUris: readonly string[],
  resolveWorktree: UsageWorktreeResolver
): string | null {
  const paths = workspaceUris.map(workspaceUriToPath).filter((path): path is string => !!path)
  // One owner across every URI (or no URI at all) is a confident answer; several owners is not.
  // Why the first path when they agree: the resolver already found that worktree, and one of the
  // conversation's own paths keeps the event's project key stable.
  const owners = new Set(paths.map((path) => resolveWorktree(path)?.worktreeId ?? `path:${path}`))
  return owners.size === 1 ? (paths.at(0) ?? null) : null
}

function toEvent(
  conversationId: string,
  generation: AntigravityGeneration,
  cwd: string | null,
  resolveWorktree: UsageWorktreeResolver
): AntigravityUsageEvent | null {
  const timestamp = generation.timestamp
  if (!timestamp) {
    return null
  }
  const attributed = attributeUsageEvent({ timestamp, cwd }, resolveWorktree)
  if (!attributed) {
    return null
  }
  return {
    sessionId: conversationId,
    timestamp,
    generationIndex: generation.index,
    model: generation.modelKey,
    day: attributed.day,
    projectKey: attributed.projectKey,
    projectLabel: attributed.projectLabel,
    repoId: attributed.repoId,
    worktreeId: attributed.worktreeId,
    inputTokens: generation.inputTokens,
    cachedInputTokens: generation.cacheReadTokens,
    outputTokens: generation.outputTokens,
    reasoningOutputTokens: generation.thinkingOutputTokens,
    totalTokens: generation.totalTokens,
    cacheWriteTokens: generation.cacheWriteTokens,
    costUsd: generation.costUsd
  }
}

export function generationClaimKey(conversationId: string, generationIndex: number): string {
  return `${conversationId}:${generationIndex}`
}

export type AntigravityUsageScanOptions = {
  /** Conversations directory to scan instead of the host default (tests, and later settings). */
  conversationsDir?: string
  /** `conversation_summaries.db` path to consult for missing trajectory blobs. */
  conversationSummariesPath?: string
  onDatabaseScanned?: (count: number) => void
  /**
   * A conversation database this scan could not read. Its **previous projection is kept** and the
   * scan continues, exactly like `pi-usage/pi-usage-provider.ts`'s `onFileError`: a read failure the
   * user did not cause must not make the totals fall, and it must be visible rather than look like
   * a clean scan. `antigravity-usage/store.ts` turns these into `lastScanError`.
   *
   * Why no `error` argument (pi passes one): the reader's contract is `null` for "not readable",
   * and it deliberately does not surface the SQLite error; widening that signature would mean
   * changing `antigravity-conversation-db.ts`, outside this dispatch's files.
   */
  onDatabaseUnreadable?: (path: string) => void
}

/**
 * What to do with one database this scan: keep the cached projection unchanged, or re-read the
 * whole file.
 *
 * Why a changed signature is never resumed from: SQLite writes updates to rows it already holds
 * into the `-wal`, so a grown signature means "something changed", not "rows were appended". A
 * resumed read would keep the cached prefix and miss a generation that was rewritten in place
 * (a retried or rescored model call), which is exactly the kind of quiet wrong total this
 * scanner must not produce. The signature stays the cheap "not even worth opening" test.
 */
function planDatabase(
  info: AntigravityConversationFileInfo,
  previous: AntigravityUsagePersistedDatabase | undefined
): { previous: AntigravityUsagePersistedDatabase | undefined; reuse: boolean } {
  if (!previous) {
    return { previous, reuse: false }
  }
  // Why all four numbers: summing sizes loses "which file moved", and one maximum mtime hides a
  // same-size `-wal` update whose clock sits at or below the pages file's. While the CLI runs,
  // new rows land in `-wal` and the pages file does not move, so the log has to be compared on
  // its own (the review's 22.5 MB un-checkpointed WAL).
  return {
    previous,
    reuse:
      previous.databaseSize === info.databaseSize &&
      previous.databaseMtimeMs === info.databaseMtimeMs &&
      previous.walSize === info.walSize &&
      previous.walMtimeMs === info.walMtimeMs
  }
}

export async function scanAntigravityUsageDatabases(
  worktrees: UsageScanWorktreeRef[],
  previousDatabases: AntigravityUsagePersistedDatabase[],
  options: AntigravityUsageScanOptions = {}
): Promise<{
  processedDatabases: AntigravityUsagePersistedDatabase[]
  sessions: AntigravityUsageSession[]
  dailyAggregates: AntigravityUsageDailyAggregate[]
}> {
  let listingUnreadable = false
  const dbPaths = await listAntigravityConversationDatabases(options.conversationsDir, () => {
    // The listing itself failed: the directory exists but could not be read, which is not the
    // same fact as "the CLI never created one". Report it and keep every cached projection, so
    // a transient mount/permission failure cannot look like an empty history.
    listingUnreadable = true
  })
  const previousByPath = new Map(previousDatabases.map((database) => [database.path, database]))
  // One resolver for the whole scan so every conversation shares the per-path memo.
  const resolveWorktree = await createUsageWorktreeResolver(worktrees)
  const workspaceUriFallbacks = await readAntigravityWorkspaceUriFallbacks(
    options.conversationSummariesPath ?? resolveAntigravityConversationSummariesPath()
  )

  const infos = new Map<string, AntigravityConversationFileInfo>()
  const unreadableByPath = new Map<string, AntigravityUsagePersistedDatabase>()
  if (listingUnreadable) {
    options.onDatabaseUnreadable?.(options.conversationsDir ?? resolveAntigravityConversationsDir())
    for (const database of previousDatabases) {
      unreadableByPath.set(database.path, database)
    }
  }
  for (const dbPath of dbPaths) {
    try {
      infos.set(dbPath, await getConversationDatabaseInfo(dbPath))
    } catch (error) {
      // A file that vanished between discovery and the stat is simply gone; any other failure
      // (permissions, I/O, a replaced directory) is a read failure, so the cached projection
      // stays and the store names it, exactly like an unreadable database below.
      const retained = previousByPath.get(dbPath)
      if (!isMissingPathError(error)) {
        options.onDatabaseUnreadable?.(dbPath)
        if (retained) {
          unreadableByPath.set(dbPath, retained)
        }
      }
    }
  }

  const plans = [...infos.values()].map((info) => ({
    info,
    ...planDatabase(info, previousByPath.get(info.path))
  }))

  const processedDatabases: AntigravityUsagePersistedDatabase[] = []
  const events: AntigravityUsageEvent[] = []
  const claimed = new Set<string>()
  let scanned = 0
  const unresolved: AntigravityUsagePersistedDatabase[] = [...unreadableByPath.values()]
  for (const plan of plans) {
    const conversationId = parseConversationDatabaseFileName(basename(plan.info.path)) ?? ''
    let database = plan.reuse ? plan.previous : undefined
    if (!database) {
      const parsed = readAntigravityConversationDatabase(plan.info.path, {
        fallbackWorkspaceUris: workspaceUriFallbacks.get(conversationId) ?? []
      })
      options.onDatabaseScanned?.(1)
      scanned++
      if (scanned % YIELD_EVERY_DATABASES === 0) {
        await yieldToEventLoop()
      }
      // Why the previous projection when the read fails: one unreadable conversation must not be
      // reported as zero usage, and the store has to be able to say which one it was (same rule as
      // `pi-usage/pi-usage-provider.ts`, where a failed file keeps its cached projection).
      if (!parsed) {
        options.onDatabaseUnreadable?.(plan.info.path)
      }
      database = parsed
        ? {
            path: plan.info.path,
            conversationId: parsed.conversationId,
            databaseSize: plan.info.databaseSize,
            databaseMtimeMs: plan.info.databaseMtimeMs,
            walSize: plan.info.walSize,
            walMtimeMs: plan.info.walMtimeMs,
            workspaceUris: parsed.workspaceUris,
            lastGenerationIndex: parsed.lastGenerationIndex,
            generations: parsed.generations
          }
        : plan.previous
    }
    if (!database) {
      continue
    }
    if (!processedDatabases.includes(database)) {
      processedDatabases.push(database)
    }
  }
  for (const database of unresolved) {
    if (!processedDatabases.includes(database)) {
      processedDatabases.push(database)
    }
  }
  for (const database of processedDatabases) {
    const cwd = resolveConversationCwd(database.workspaceUris, resolveWorktree)
    for (const generation of database.generations) {
      const claim = generationClaimKey(database.conversationId, generation.index)
      if (claimed.has(claim)) {
        continue
      }
      claimed.add(claim)
      const event = toEvent(database.conversationId, generation, cwd, resolveWorktree)
      if (event) {
        events.push(event)
      }
    }
  }

  // Why aggregate the union instead of summing per-database projections: attribution depends on
  // the current worktree list, so an event's project can change between scans without the
  // database changing at all. Folding from the raw generations each scan keeps the projection
  // and the attribution consistent, and each database holds at most a few hundred rows.
  const aggregated = antigravityUsageAggregation.aggregate(events)
  return {
    processedDatabases: processedDatabases.sort((left, right) => left.path.localeCompare(right.path)),
    sessions: aggregated.sessions,
    dailyAggregates: aggregated.dailyAggregates
  }
}

export const antigravityUsageProvider = {
  id: 'antigravity',
  label: 'Antigravity',
  schemaVersion: ANTIGRAVITY_USAGE_SCHEMA_VERSION,
  scan: scanAntigravityUsageDatabases
} satisfies UsageProvider<
  'processedDatabases',
  AntigravityUsagePersistedDatabase,
  AntigravityUsageSession,
  AntigravityUsageDailyAggregate
>
