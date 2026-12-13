/**
 * pi usage scanner: turns the per-turn `usage` records in `~/.pi/agent/sessions/**\/*.jsonl`
 * into the shared event rollups.
 *
 * Token accounting is pi's own, not Claude's and not Codex's. Pinned by
 * `pi-usage-provider.test.ts` ("token accounting" fixture group):
 *
 * - `totalTokens = input + cacheRead + cacheWrite + output`. `cacheRead` is a **peer**
 *   bucket, not part of `input` (Codex nests `cached_input_tokens` inside `input`).
 * - `reasoning` is **inside** `output`. The log's `totalTokens` excludes it, and every
 *   sampled real turn had `reasoning <= output`, so it is reported as a subset rather
 *   than added on top.
 * - `cost.total` is the sum of the four priced buckets; `cost.totalFromProvider` says
 *   whether the provider reported it or pi priced it locally from its model store.
 *
 * Prices are never invented here: a turn without `cost.total` is counted (tokens) and
 * flagged unpriced, and no model price list is consulted.
 */
import { stat } from 'node:fs/promises'
import { attributeUsageEvent } from '../usage/usage-event-attribution'
import { createUsageEventAggregation } from '../usage/usage-event-aggregation'
import { readJsonlLinesFromOffset } from '../usage/jsonl-line-offsets'
import type {
  UsageProvider,
  UsageScanWorktreeRef
} from '../usage/usage-provider-contract'
import { ensureNumber, extractString } from '../usage/usage-record-coercion'
import {
  createUsageWorktreeResolver,
  type UsageWorktreeResolver
} from '../usage/usage-worktree-resolver'
import type {
  UsageDailyAggregate,
  UsageSession
} from '../usage/usage-rollup-records'
import { listPiSessionFiles, type PiSessionFileRef } from './pi-session-discovery'
import {
  buildPiResumeState,
  resolvePiResume,
  type PiUsageParseResumeState
} from './pi-resume-state'
import { isMissingPathError } from '../usage/usage-file-errors'

export const PI_USAGE_SCHEMA_VERSION = 2

const YIELD_EVERY_FILES = 10

export type PiUsageCostKind = 'provider' | 'estimated' | 'unknown'

/** The extra metric the shared rollups carry for pi: cache writes and money. */
export type PiUsageMetric = {
  cacheWriteTokens: number
  costUsd: number
  providerPricedTurns: number
  estimatedPricedTurns: number
  unpricedTurns: number
}

export type PiUsageSession = UsageSession<PiUsageMetric>
export type PiUsageDailyAggregate = UsageDailyAggregate<PiUsageMetric>

export type PiUsageParsedTurn = {
  sessionId: string
  timestamp: string
  /** Record id (`message.id`) qualified by session; copied turns keep their id. */
  turnKey: string
  /**
   * True when `turnKey` came from the record id. An id-less record falls back to its timestamp,
   * which two distinct messages can share, so only id-derived keys may be treated as durable
   * identity for de-duplication.
   */
  turnKeyFromRecordId: boolean
  model: string | null
  /** Provider the turn's own record (or the tracked `model_change`) named; null = not recorded. */
  provider: string | null
  /** Thinking level in effect for the turn, from `thinking_level_change`; null = not recorded. */
  reasoningEffort: string | null
  cwd: string | null
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
  costUsd: number | null
  costKind: PiUsageCostKind
}

export type PiUsageAttributedTurn = PiUsageParsedTurn & {
  day: string
  projectKey: string
  projectLabel: string
  repoId: string | null
  worktreeId: string | null
}

export type PiUsageParseContext = {
  sessionId: string
  sessionCwd: string | null
  currentModel: string | null
  currentProvider: string | null
  currentThinkingLevel: string | null
}

export type PiUsageProcessedFile = {
  path: string
  mtimeMs: number
  size: number
}

export type PiUsagePersistedFile = PiUsageProcessedFile & {
  sessions: PiUsageSession[]
  dailyAggregates: PiUsageDailyAggregate[]
  /** Turn keys counted by this file, so a turn copied into a second file counts once. */
  ownedTurnKeys: string[]
  /** True when this file skipped turns another file owned. */
  hasDeferredClaims: boolean
  /** Offset just past the last newline-terminated line — never the raw file size. */
  parsedBytes: number
  /**
   * Proof that the bytes below `parsedBytes` are still the ones this projection was built
   * from. A size increase is not evidence of an append, so the scan resumes only when these
   * digests still match; a missing or unverifiable state means a full re-read.
   */
  parseResumeState?: PiUsageParseResumeState | null
  /** Parse context as of `parsedBytes`, so an appended file resumes mid-conversation. */
  sessionId: string
  sessionCwd: string | null
  currentModel: string | null
  currentProvider: string | null
  currentThinkingLevel: string | null
  /**
   * Marker for caches written after provider/effort dimensions shipped
   * (issue #290). Files persisted before it lack the field entirely — distinct
   * from an explicit `null`, which means "the log recorded none" — so the scan
   * rebuilds those projections once instead of reusing provider-less rows.
   */
  identityDimensions?: 1
}

export type PiUsagePersistedState = {
  schemaVersion: number
  worktreeFingerprint: string | null
  processedFiles: PiUsagePersistedFile[]
  sessions: PiUsageSession[]
  dailyAggregates: PiUsageDailyAggregate[]
  scanState: {
    enabled: boolean
    lastScanStartedAt: number | null
    lastScanCompletedAt: number | null
    lastScanError: string | null
  }
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export const piUsageAggregation = createUsageEventAggregation<
  PiUsageAttributedTurn,
  PiUsageMetric
>({
  metric: {
    empty: () => ({
      cacheWriteTokens: 0,
      costUsd: 0,
      providerPricedTurns: 0,
      estimatedPricedTurns: 0,
      unpricedTurns: 0
    }),
    fromEvent: (turn) => ({
      cacheWriteTokens: turn.cacheWriteTokens,
      costUsd: turn.costUsd ?? 0,
      providerPricedTurns: turn.costKind === 'provider' ? 1 : 0,
      estimatedPricedTurns: turn.costKind === 'estimated' ? 1 : 0,
      unpricedTurns: turn.costKind === 'unknown' ? 1 : 0
    }),
    fold: (target, source) => {
      target.cacheWriteTokens += source.cacheWriteTokens
      target.costUsd += source.costUsd
      target.providerPricedTurns += source.providerPricedTurns
      target.estimatedPricedTurns += source.estimatedPricedTurns
      target.unpricedTurns += source.unpricedTurns
    }
  },
  cloneSessionForMerge: (session) => ({
    ...session,
    locationBreakdown: session.locationBreakdown.map((entry) => ({ ...entry })),
    modelBreakdown: session.modelBreakdown.map((entry) => ({ ...entry })),
    locationModelBreakdown: session.locationModelBreakdown.map((entry) => ({ ...entry }))
  })
})

/**
 * One JSONL line → one counted turn, or `null` for every other record type
 * (`session`, `model_change`, `thinking_level_change`, `context_edit`, a message without
 * `usage`). Mutates the context so later lines see the session's cwd and current model.
 */
export function parsePiUsageTurn(
  line: string,
  context: PiUsageParseContext
): PiUsageParsedTurn | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!isJsonRecord(parsed)) {
    return null
  }
  if (parsed.type === 'session') {
    context.sessionId = extractString(parsed.id) ?? context.sessionId
    context.sessionCwd = extractString(parsed.cwd) ?? context.sessionCwd
    return null
  }
  if (parsed.type === 'model_change') {
    context.currentModel = extractString(parsed.modelId) ?? context.currentModel
    // A model switch re-anchors the provider too: carrying the previous model's
    // provider over would attribute this model's turns to the wrong supplier.
    context.currentProvider = extractString(parsed.provider) ?? null
    return null
  }
  if (parsed.type === 'thinking_level_change') {
    context.currentThinkingLevel =
      extractString(parsed.thinkingLevel) ?? context.currentThinkingLevel
    return null
  }
  if (parsed.type !== 'message' || !isJsonRecord(parsed.message)) {
    return null
  }
  const message = parsed.message
  const usage = message.usage
  if (!isJsonRecord(usage)) {
    return null
  }
  const timestamp = extractString(parsed.timestamp) ?? extractString(message.timestamp)
  if (!timestamp) {
    return null
  }

  const inputTokens = ensureNumber(usage.input)
  const cachedInputTokens = ensureNumber(usage.cacheRead)
  const cacheWriteTokens = ensureNumber(usage.cacheWrite)
  const outputTokens = ensureNumber(usage.output)
  const reasoningOutputTokens = ensureNumber(usage.reasoning)
  const reportedTotal = usage.totalTokens
  const summedTotal = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens
  // Why prefer the logged total: it is the number every other pi surface shows, and the
  // accounting fixture pins it equal to the four buckets, so this cannot drift silently.
  const totalTokens =
    typeof reportedTotal === 'number' && Number.isFinite(reportedTotal) ? reportedTotal : summedTotal
  if (totalTokens === 0 && summedTotal === 0) {
    return null
  }

  const cost = isJsonRecord(usage.cost) ? usage.cost : null
  const loggedCost = cost?.total
  const costUsd =
    typeof loggedCost === 'number' && Number.isFinite(loggedCost) && loggedCost >= 0
      ? loggedCost
      : null
  const costKind: PiUsageCostKind =
    costUsd === null ? 'unknown' : cost?.totalFromProvider === true ? 'provider' : 'estimated'

  const recordId = extractString(parsed.id)
  const model = extractString(message.model) ?? context.currentModel
  const provider =
    extractString(message.provider) ??
    // The tracked provider belongs to `currentModel` only: a message naming a
    // different model must not inherit the previous model's supplier.
    (model !== null && model === context.currentModel ? context.currentProvider : null)
  return {
    sessionId: context.sessionId,
    timestamp,
    // Why the source is part of the key: a record id and a timestamp fallback must never collide,
    // or a cached id-less turn could suppress a later turn whose id happens to read like one.
    turnKey: recordId
      ? `${context.sessionId}:id:${recordId}`
      : `${context.sessionId}:ts:${timestamp}`,
    turnKeyFromRecordId: recordId !== null,
    // Why the message's own model before the tracked one: one file can switch models
    // mid-session (`model_change`), and each turn must be priced under the model that
    // produced it instead of the last model the session ever used.
    model,
    provider,
    reasoningEffort: context.currentThinkingLevel,
    cwd: context.sessionCwd,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    costUsd,
    costKind
  }
}

function mergePiProjections(
  previous: PiUsagePersistedFile,
  appended: { sessions: PiUsageSession[]; dailyAggregates: PiUsageDailyAggregate[] }
): { sessions: PiUsageSession[]; dailyAggregates: PiUsageDailyAggregate[] } {
  const sessionsById = new Map<string, PiUsageSession>()
  piUsageAggregation.mergeSessions(sessionsById, previous.sessions)
  piUsageAggregation.mergeSessions(sessionsById, appended.sessions)
  const dailyByKey = new Map<string, PiUsageDailyAggregate>()
  piUsageAggregation.mergeDailyAggregates(dailyByKey, previous.dailyAggregates)
  piUsageAggregation.mergeDailyAggregates(dailyByKey, appended.dailyAggregates)
  return {
    sessions: piUsageAggregation.finalizeSessions(sessionsById),
    dailyAggregates: piUsageAggregation.sortDailyAggregates(dailyByKey)
  }
}

export type PiUsageFileParseOptions = {
  /** Verified resume point (offset + parse context) plus the projection to extend. */
  resume?: Pick<
    PiUsagePersistedFile,
    | 'parsedBytes'
    | 'sessionId'
    | 'sessionCwd'
    | 'currentModel'
    | 'currentProvider'
    | 'currentThinkingLevel'
  > & {
    previous: PiUsagePersistedFile
  }
  claimTurnKey?: (turnKey: string) => boolean
}

export async function parsePiUsageFile(
  filePath: string,
  ref: PiSessionFileRef,
  resolveWorktree: UsageWorktreeResolver,
  options: PiUsageFileParseOptions = {}
): Promise<PiUsagePersistedFile> {
  // Why: the scan verified this resume point while walking the directory, and every file
  // parsed since then has run in between. Re-verify against the file about to be read, or a
  // log rewritten in that gap gets the cached prefix stitched onto unrelated records.
  const verifiedResume = options.resume
    ? await resolvePiResume(filePath, options.resume.previous).catch(() => null)
    : null
  if (options.resume && verifiedResume === null) {
    return parsePiUsageFile(filePath, ref, resolveWorktree, { ...options, resume: undefined })
  }
  const fileStat = await stat(filePath)
  const context: PiUsageParseContext = {
    sessionId: options.resume?.sessionId ?? ref.sessionId,
    sessionCwd: options.resume?.sessionCwd ?? ref.cwd,
    currentModel: options.resume?.currentModel ?? null,
    currentProvider: options.resume?.currentProvider ?? null,
    currentThinkingLevel: options.resume?.currentThinkingLevel ?? null
  }
  const startOffset = options.resume?.parsedBytes ?? 0
  // A resumed file keeps its cached prefix, so a record id the prefix already owns must not be
  // aggregated again when the same record is appended a second time (a copied or replayed turn).
  // `claimTurnKey` ignores same-path ownership, which is what lets a re-parsed file keep its own
  // records — that is exactly why the duplicate has to be dropped here. Only id-derived keys are
  // compared: a timestamp fallback key can repeat for two genuinely different id-less messages.
  const prefixTurnKeys = new Set(options.resume?.previous.ownedTurnKeys ?? [])
  const seenRecordKeys = new Set<string>()
  const turns: PiUsageAttributedTurn[] = []
  const ownedTurnKeys = new Set<string>()
  let hasDeferredClaims = false
  let parsedBytes = startOffset

  for await (const { line, endOffset, terminated } of readJsonlLinesFromOffset(
    filePath,
    startOffset
  )) {
    if (!terminated) {
      // Why: the next scan re-reads an unterminated tail from this same offset, so
      // counting it now would count the finished record twice.
      break
    }
    const turn = parsePiUsageTurn(line, context)
    parsedBytes = endOffset
    if (!turn) {
      continue
    }
    if (turn.turnKeyFromRecordId) {
      if (prefixTurnKeys.has(turn.turnKey) || seenRecordKeys.has(turn.turnKey)) {
        continue
      }
      seenRecordKeys.add(turn.turnKey)
    }
    if (options.claimTurnKey && !options.claimTurnKey(turn.turnKey)) {
      hasDeferredClaims = true
      continue
    }
    ownedTurnKeys.add(turn.turnKey)
    const attributed = attributeUsageEvent(turn, resolveWorktree)
    if (attributed) {
      turns.push(attributed)
    }
  }

  const appended = piUsageAggregation.aggregate(turns)
  const projections = options.resume
    ? mergePiProjections(options.resume.previous, appended)
    : appended
  return {
    path: filePath,
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    ...projections,
    // Why the union: an append only parses the new tail, but the prefix's claims are
    // still this file's, and dropping them would let a copied turn be reclaimed here.
    ownedTurnKeys: [...new Set([...(options.resume?.previous.ownedTurnKeys ?? []), ...ownedTurnKeys])],
    hasDeferredClaims: (options.resume?.previous.hasDeferredClaims ?? false) || hasDeferredClaims,
    parsedBytes,
    parseResumeState: await buildPiResumeState(filePath, parsedBytes, context),
    sessionId: context.sessionId,
    sessionCwd: context.sessionCwd,
    currentModel: context.currentModel,
    currentProvider: context.currentProvider,
    currentThinkingLevel: context.currentThinkingLevel,
    identityDimensions: 1
  }
}

export type PiUsageScanOptions = {
  /** Agent directories to scan instead of the host default (tests, and later settings). */
  agentDirs?: readonly string[]
  onFilesScanned?: (count: number) => void
  /**
   * A session file this scan could not read. The file's **previous projection is kept** and the
   * scan continues, so a transient permission/NFS/truncate-rewrite blip cannot make the user's
   * totals fall while `lastScanError` stays null; the store turns these into that field.
   */
  onFileError?: (path: string, error: unknown) => void
}

/** Every file whose cached projection survives this scan, with the path that owns it. */
function retainedProjections(
  reusedByPath: ReadonlyMap<string, PiUsagePersistedFile>,
  resumeByPath: ReadonlyMap<string, PiUsageFileParseOptions['resume']>,
  unreadableByPath: ReadonlyMap<string, PiUsagePersistedFile>
): Map<string, PiUsagePersistedFile> {
  const retained = new Map<string, PiUsagePersistedFile>(reusedByPath)
  for (const [path, plan] of resumeByPath) {
    if (plan) {
      retained.set(path, plan.previous)
    }
  }
  for (const [path, kept] of unreadableByPath) {
    retained.set(path, kept)
  }
  return retained
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Idempotency, all three cases the design asks for:
 *
 * - **Repeat scan**: an unchanged `mtimeMs`/`size` reuses the cached projection — the file
 *   is not read at all.
 * - **Append**: a grown file resumes at `parsedBytes` (the offset just past the last
 *   complete line) and the new projection is merged into the cached one.
 * - **Truncate/rewrite**: `parsedBytes > size`, or a same-size rewrite (mtime moved, size
 *   did not), or any shrink re-parses from byte 0 and replaces the cached projection, so a
 *   rotated log cannot keep a stale prefix.
 *
 * Overlapping roots are resolved twice: the discovery step drops the same physical file
 * seen twice, and `claimTurnKey` drops a turn record that a second file also contains.
 */
export async function scanPiUsageFiles(
  worktrees: UsageScanWorktreeRef[],
  previousProcessedFiles: PiUsagePersistedFile[],
  options: PiUsageScanOptions = {}
): Promise<{
  processedFiles: PiUsagePersistedFile[]
  sessions: PiUsageSession[]
  dailyAggregates: PiUsageDailyAggregate[]
}> {
  const refs = await listPiSessionFiles(options.agentDirs)
  const previousByPath = new Map(previousProcessedFiles.map((file) => [file.path, file]))
  const resolveWorktree = await createUsageWorktreeResolver(worktrees)

  const currentPaths = new Set(refs.map((ref) => ref.path))
  const lostOwner = previousProcessedFiles.some(
    (file) => !currentPaths.has(file.path) && file.ownedTurnKeys.length > 0
  )
  const turnOwnerByKey = new Map<string, string>()
  const claimFor = (path: string) => (turnKey: string): boolean => {
    const owner = turnOwnerByKey.get(turnKey)
    if (owner !== undefined && owner !== path) {
      return false
    }
    turnOwnerByKey.set(turnKey, path)
    return true
  }

  const infos = new Map<string, PiUsageProcessedFile>()
  const unreadableByPath = new Map<string, PiUsagePersistedFile>()
  for (const ref of refs) {
    try {
      const fileStat = await stat(ref.path)
      infos.set(ref.path, { path: ref.path, mtimeMs: fileStat.mtimeMs, size: fileStat.size })
    } catch (error) {
      // Discovery matched this file a moment ago, so a `stat` that fails for any reason other
      // than "it is gone" is a read failure, not an empty file: keep the cached projection and
      // report it, exactly like a parse failure below. Skipping it silently made the totals fall
      // with `lastScanError` left `null`.
      const retained = previousByPath.get(ref.path)
      if (!isMissingPathError(error)) {
        options.onFileError?.(ref.path, error)
      }
      if (retained && !isMissingPathError(error)) {
        unreadableByPath.set(ref.path, retained)
      }
    }
  }

  const reusedByPath = new Map<string, PiUsagePersistedFile>()
  const resumeByPath = new Map<
    string,
    NonNullable<PiUsageFileParseOptions['resume']>
  >()
  for (const [path, info] of infos) {
    const previous = previousByPath.get(path)
    if (!previous) {
      continue
    }
    const mustReclaimDeferred = lostOwner && previous.hasDeferredClaims
    // Caches written before provider/effort dimensions lack the marker: their
    // projections cannot be trusted for identity splits, so they are rebuilt
    // once from the raw file — never resumed, never mtime-reused. A file that
    // fails to re-read keeps its old totals through the usual failure path.
    const needsIdentityRebuild = previous.identityDimensions !== 1
    if (
      !mustReclaimDeferred &&
      !needsIdentityRebuild &&
      previous.mtimeMs === info.mtimeMs &&
      previous.size === info.size
    ) {
      reusedByPath.set(path, previous)
      continue
    }
    const grewInPlace = previous.size < info.size
    // Why the resume point is proved rather than assumed: a strict growth also describes a log
    // replaced by a longer one, and resuming there would stitch a stale prefix onto different
    // records. `resolvePiResume` re-hashes the recorded head and boundary windows (and the
    // physical file id) and fails closed onto a full reparse.
    if (!mustReclaimDeferred && !needsIdentityRebuild && grewInPlace) {
      // A read failure while proving the prefix means "cannot resume", never "cannot scan": the
      // file is re-read instead, and a file that stays unreadable is reported by the parse below.
      const state = await resolvePiResume(path, previous).catch(() => null)
      if (state) {
        resumeByPath.set(path, {
          parsedBytes: state.parsedBytes,
          sessionId: state.sessionId,
          sessionCwd: state.sessionCwd,
          currentModel: state.currentModel,
          currentProvider: state.currentProvider ?? null,
          currentThinkingLevel: state.currentThinkingLevel ?? null,
          previous
        })
      }
    }
  }
  // Retained claims register before any parse, so a re-parsed file cannot steal them. A resumed
  // file keeps its whole cached prefix (only the new tail is parsed), so its claims belong here
  // exactly like a reused file's: registering only the reused half let a newly discovered copy
  // of a turn claim it first while the owner's cached projection still held its own copy, which
  // counted that turn twice.
  for (const [path, retained] of retainedProjections(reusedByPath, resumeByPath, unreadableByPath)) {
    for (const turnKey of retained.ownedTurnKeys) {
      if (!turnOwnerByKey.has(turnKey)) {
        turnOwnerByKey.set(turnKey, path)
      }
    }
  }

  const parsedByPath = new Map<string, PiUsagePersistedFile>()
  const failedByPath = new Map<string, PiUsagePersistedFile>()
  let parsedCount = 0
  for (const ref of refs) {
    if (reusedByPath.has(ref.path) || unreadableByPath.has(ref.path) || !infos.has(ref.path)) {
      continue
    }
    try {
      parsedByPath.set(
        ref.path,
        await parsePiUsageFile(ref.path, ref, resolveWorktree, {
          resume: resumeByPath.get(ref.path),
          claimTurnKey: claimFor(ref.path)
        })
      )
    } catch (error) {
      // Why the cached projection is put back instead of dropped: this file matched a moment ago
      // and was counted then, so omitting it would make the totals *fall* for a read failure the
      // user did not cause — and the design asks for "keep the last result, state the failure"
      // (README §P0), not for a silent shrink. Its turn keys are re-registered before any later
      // file parses, so a duplicate copy of the same turns cannot also claim them this round.
      options.onFileError?.(ref.path, error)
      const retained = previousByPath.get(ref.path)
      if (retained) {
        for (const turnKey of retained.ownedTurnKeys) {
          if (!turnOwnerByKey.has(turnKey)) {
            turnOwnerByKey.set(turnKey, ref.path)
          }
        }
        failedByPath.set(ref.path, retained)
      }
    }
    options.onFilesScanned?.(1)
    parsedCount++
    if (parsedCount % YIELD_EVERY_FILES === 0) {
      await yieldToEventLoop()
    }
  }

  const processedFiles: PiUsagePersistedFile[] = []
  const sessionsById = new Map<string, PiUsageSession>()
  const dailyByKey = new Map<string, PiUsageDailyAggregate>()
  for (const ref of refs) {
    const processed =
      reusedByPath.get(ref.path) ??
      parsedByPath.get(ref.path) ??
      failedByPath.get(ref.path) ??
      unreadableByPath.get(ref.path)
    if (!processed) {
      continue
    }
    processedFiles.push(processed)
    piUsageAggregation.mergeSessions(sessionsById, processed.sessions)
    piUsageAggregation.mergeDailyAggregates(dailyByKey, processed.dailyAggregates)
  }

  return {
    processedFiles,
    sessions: piUsageAggregation.finalizeSessions(sessionsById),
    dailyAggregates: piUsageAggregation.sortDailyAggregates(dailyByKey)
  }
}

export const piUsageProvider = {
  id: 'pi',
  label: 'pi',
  schemaVersion: PI_USAGE_SCHEMA_VERSION,
  scan: scanPiUsageFiles
} satisfies UsageProvider<
  'processedFiles',
  PiUsagePersistedFile,
  PiUsageSession,
  PiUsageDailyAggregate
>
