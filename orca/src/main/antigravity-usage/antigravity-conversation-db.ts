/**
 * Read-only access to Antigravity's per-conversation SQLite databases
 * (`~/.gemini/antigravity-cli/conversations/<conversationId>.db`).
 *
 * This module owns every SQL statement the source runs; the provider above it owns accounting
 * and attribution. Four decisions belong here:
 *
 * - **Read-only, never a long-lived handle.** The CLI keeps these files open and appends to
 *   them, so each read opens with `readonly` + `query_only`, closes in `finally`, and never
 *   writes, checkpoints or vacuums. A missing file, a file that is not a conversation database,
 *   or a locked/broken file yields `null` — "could not read this one" — instead of throwing,
 *   because one unreadable conversation must not fail the whole scan.
 * - **The write-ahead log is part of the file.** While the CLI is running, new rows land in
 *   `<id>.db-wal` and the database file's own mtime/size do not move; they only catch up at the
 *   next checkpoint. So `getConversationDatabaseInfo` folds `-wal` into the change signature —
 *   otherwise a scan decides "unchanged" and the running agent's usage stays invisible until the
 *   CLI exits (the review's 22.5 MB un-checkpointed WAL). The read path needs no special mode:
 *   SQLite's read-only connection sees committed WAL frames as long as the CLI's `-shm` index is
 *   present, which it is while the CLI runs. If the CLI crashed and left a WAL with no `-shm`,
 *   a read-only open cannot recover it — that read returns `null` and the provider keeps the
 *   previous projection instead of reporting zero.
 * - **Generation rows are the unit.** One `gen_metadata` row is one model call
 *   (`CortexStepGeneratorMetadata`); its `chat_model.usage` is that call's `ModelUsageStats`.
 *   `steps` is read for two things only: the wall clock to attribute the call to, and a count
 *   that cross-checks nothing else — the row count is the generation count.
 * - **The workspace is in the same file.** `trajectory_metadata_blob` (`id = 'main'`) carries
 *   `workspace_uris`; `conversation_summaries.db` carries the same list and is used only as a
 *   fallback when a conversation has no trajectory blob.
 * - **Why not `ai-vault/session-scanner-antigravity-history.ts`:** that resolver reads
 *   `history.jsonl`, matches a conversation's *title text* plus a ±2s window and gives up when
 *   the text is ambiguous — it exists because the AI Vault's session list has no conversation
 *   id in `history.jsonl` rows. Here the id is the file name and the workspace is a column
 *   inside the same database, so text matching would only add a failure mode. Nothing from it
 *   is reused; the two read different evidence for different questions.
 */
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import Database from '../sqlite/sync-database'
import { isMissingPathError } from '../usage/usage-file-errors'
import {
  decodeGeneratorMetadata,
  decodeStepTimestamp,
  decodeTrajectoryWorkspaceUris,
  resolveAntigravityModelIdentity
} from './antigravity-usage-proto'

/** `~/.gemini/antigravity-cli` — the CLI's data root (`app_data_dir` in its own summary rows). */
export function resolveAntigravityDataRootDir(): string {
  const override = process.env.ANTIGRAVITY_DATA_DIR?.trim()
  return override && override.length > 0 ? override : join(homedir(), '.gemini', 'antigravity-cli')
}

export function resolveAntigravityConversationsDir(rootDir = resolveAntigravityDataRootDir()): string {
  return join(rootDir, 'conversations')
}

export function resolveAntigravityConversationSummariesPath(
  rootDir = resolveAntigravityDataRootDir()
): string {
  return join(rootDir, 'conversation_summaries.db')
}

const CONVERSATION_ID_PATTERN = /^[0-9a-zA-Z-]+$/

/** Conversation ids are the file stems; anything else in the directory is not one of ours. */
export function parseConversationDatabaseFileName(fileName: string): string | null {
  if (!fileName.endsWith('.db')) {
    return null
  }
  const stem = fileName.slice(0, -3)
  return stem.length > 0 && CONVERSATION_ID_PATTERN.test(stem) ? stem : null
}

/**
 * Every `<conversationId>.db` under the conversations directory, sorted so two scans of the
 * same host claim duplicated conversation ids in the same order.
 *
 * A missing directory is "the CLI never ran here": no conversations, not an error. Any other
 * listing failure (`EACCES`, `EIO`, `ENOTDIR` on a half-mounted home) means the scan could not
 * look, so it is reported through `onUnreadable` and the caller keeps what it already had —
 * folding that into an empty list reported a history as gone.
 */
export async function listAntigravityConversationDatabases(
  conversationsDir = resolveAntigravityConversationsDir(),
  onUnreadable?: (error: unknown) => void
): Promise<string[]> {
  let entries
  try {
    entries = await readdir(conversationsDir, { withFileTypes: true })
  } catch (error) {
    if (!isMissingPathError(error)) {
      onUnreadable?.(error)
    }
    return []
  }
  const names = entries
    .filter((entry) => entry.isFile() && parseConversationDatabaseFileName(entry.name) !== null)
    .map((entry) => join(conversationsDir, entry.name))
  return names.sort()
}

export type AntigravityConversationFileInfo = {
  path: string
  /**
   * The change signature, kept as four numbers instead of a sum and a maximum: adding sizes
   * loses "which file moved", and one mtime hides a same-size `-wal` update whose clock is at
   * or below the pages file's. A conversation is reused only when all four still match.
   *
   * The WAL is in the signature because an append while the CLI runs only grows `-wal`; the
   * pages file's own mtime and size do not move until the next checkpoint.
   */
  databaseSize: number
  databaseMtimeMs: number
  walSize: number
  walMtimeMs: number
}

const statOrNull = async (path: string): Promise<{ size: number; mtimeMs: number } | null> => {
  try {
    return await stat(path)
  } catch (error) {
    // A missing `-wal` is the normal checkpointed state; any other failure means this
    // conversation's bytes could not be inspected, and calling that "no WAL" would let an
    // unreadable file look unchanged.
    if (isMissingPathError(error)) {
      return null
    }
    throw error
  }
}

/**
 * `-shm` is deliberately **not** in the change signature: SQLite rewrites that index from the
 * WAL on every reader attach, so its mtime is not evidence of new rows (it would make every
 * scan look dirty). The WAL itself is the data, and it is what moves when the CLI appends.
 */
export async function getConversationDatabaseInfo(
  dbPath: string
): Promise<AntigravityConversationFileInfo> {
  // A missing database still throws here, exactly as it did before: the provider's per-file
  // guard treats that as "keep the cached projection and say so".
  const database = await stat(dbPath)
  const wal = await statOrNull(`${dbPath}-wal`)
  return {
    path: dbPath,
    databaseSize: database.size,
    databaseMtimeMs: database.mtimeMs,
    walSize: wal?.size ?? 0,
    walMtimeMs: wal?.mtimeMs ?? 0
  }
}

/** One counted model call. `index` is the `gen_metadata.idx`, the row's own identity. */
export type AntigravityGeneration = {
  index: number
  timestamp: string | null
  /** Stable key for the model row: `response_model`, then the placeholder enum name. */
  modelKey: string | null
  modelLabel: string | null
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  thinkingOutputTokens: number
  totalTokens: number
  /** The CLI's own `model_cost` when it recorded one; `null` is "no price", not `$0`. */
  costUsd: number | null
}

export type AntigravityConversationDatabase = {
  path: string
  conversationId: string
  /** Raw `file://…` URIs as the CLI stored them, in its order. */
  workspaceUris: string[]
  generations: AntigravityGeneration[]
  /** `count(*) from steps`; used as a cross-check input, never as a token figure. */
  stepCount: number
  /** Highest `gen_metadata.idx` seen, `-1` when the database has no rows. Informational. */
  lastGenerationIndex: number
}

type ConversationRow = { index: number; data: Uint8Array }

/**
 * Narrowing instead of `as` for every row read below. The SQLite binding's row type is
 * `Record<string, SqlValue>`, but a column that is missing, NULL or of another storage class is a
 * real case after a schema change on the CLI side; asserting the shape would turn that into a
 * `NaN` token count or a crash, and this module's contract is "no usable row, no event".
 */
function isSqlRow(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** `.get()` returns one row (or `undefined`); a driver that answers with an array still works. */
function rowOf(result: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(result)) {
    return rowsOf(result)[0]
  }
  return isSqlRow(result) ? result : undefined
}

function rowsOf(result: unknown): Record<string, unknown>[] {
  return Array.isArray(result) ? result.filter(isSqlRow) : []
}

const numberField = (row: Record<string, unknown> | undefined, key: string): number | null => {
  const value = row?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

const asBytes = (value: unknown): Uint8Array | null =>
  value instanceof Uint8Array
    ? value
    : value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : null

function hasTable(db: Database.Database, name: string): boolean {
  const sql = "select count(*) as count from sqlite_master where type = 'table' and name = ?"
  return (numberField(rowOf(db.prepare(sql).get(name)), 'count') ?? 0) > 0
}

/** `step idx → wall clock`, from `steps.metadata` (see `decodeStepTimestamp`). */
function readStepTimestamps(db: Database.Database): Map<number, string> {
  const timestamps = new Map<number, string>()
  if (!hasTable(db, 'steps')) {
    return timestamps
  }
  for (const row of rowsOf(db.prepare('select idx, metadata from steps').all())) {
    const index = numberField(row, 'idx')
    const timestamp = asBytes(row.metadata)
    if (index === null || !timestamp) {
      continue
    }
    const decoded = decodeStepTimestamp(timestamp)
    if (decoded) {
      timestamps.set(index, decoded)
    }
  }
  return timestamps
}

function readWorkspaceUris(db: Database.Database): string[] {
  if (!hasTable(db, 'trajectory_metadata_blob')) {
    return []
  }
  const row = rowOf(db.prepare("select data from trajectory_metadata_blob where id = 'main'").get())
  const bytes = asBytes(row?.data)
  return bytes ? decodeTrajectoryWorkspaceUris(bytes) : []
}

/**
 * A generation's wall clock: the latest timestamp among the steps it produced. Falls back to
 * the conversation's latest step (a generation whose steps were truncated still belongs to that
 * conversation), and only then to `null` — the timestamp is never invented from the scan time.
 */
/**
 * The model row's key and label. Both come from ids the CLI recorded — `response_model` (a
 * serving id such as `gemini-4-neon`), its display name, or the `MODEL_PLACEHOLDER_M532`
 * placeholder in `custom_metadata` — and never from a "closest" name in a price list. The `#n`
 * form keeps the enum value when nothing more specific was written, so the token row stays
 * identified instead of silently merging into "unknown".
 */
const tokenValue = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.floor(value) : 0

function toGeneration(
  row: ConversationRow,
  stepTimestamps: Map<number, string>,
  conversationLatest: string | null
): AntigravityGeneration | null {
  const decoded = decodeGeneratorMetadata(row.data)
  if (!decoded?.usage) {
    // A row inserted when the model call started has no usage yet; a later scan re-reads the
    // whole database (any signature change does) and counts it then.
    return null
  }
  const inputTokens = tokenValue(decoded.usage.inputTokens)
  const cacheReadTokens = tokenValue(decoded.usage.cacheReadTokens)
  const cacheWriteTokens = tokenValue(decoded.usage.cacheWriteTokens)
  const outputTokens = tokenValue(decoded.usage.outputTokens)
  const thinkingOutputTokens = Math.min(tokenValue(decoded.usage.thinkingOutputTokens), outputTokens)
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  if (totalTokens === 0) {
    return null
  }
  // Why a row with no wall clock is dropped: attributing tokens to a fabricated day (epoch, or
  // the scan time) would put them in the wrong month on the daily chart. Every database the CLI
  // writes has `steps` rows, so this is the "truncated database" case only.
  const stepTimes = decoded.stepIndices.flatMap((index) => stepTimestamps.get(index) ?? [])
  const timestamp = stepTimes.sort().at(-1) ?? conversationLatest
  const identity = timestamp ? resolveAntigravityModelIdentity(decoded) : null
  if (!timestamp || !identity) {
    return null
  }
  return {
    index: row.index,
    timestamp,
    modelKey: identity.modelKey,
    modelLabel: identity.modelLabel,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    thinkingOutputTokens,
    totalTokens,
    costUsd: decoded.modelCostUsd
  }
}

export type ReadConversationOptions = {
  /** `file://` URIs from `conversation_summaries.db`, used when the db has no trajectory blob. */
  fallbackWorkspaceUris?: readonly string[]
}

/**
 * A query-only handle, or `null` when the file cannot be opened or is not the database this
 * source expects (a missing table is "not ours", not "empty").
 */
function openReadOnly(dbPath: string, requiredTable: string): Database.Database | null {
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true })
    db.pragma('query_only = ON')
    if (hasTable(db, requiredTable)) {
      return db
    }
    // Not the database this source expects: close it here, or every skipped file leaks a handle.
    closeQuietly(db)
    return null
  } catch {
    return null
  }
}

/** Closing a read-only handle the CLI is also holding can fail; there is nothing to undo. */
function closeQuietly(db: Database.Database): void {
  try {
    db.close()
  } catch {
    // See above.
  }
}

/**
 * Reads one conversation database. `null` means "this path is not a readable conversation
 * database", never "zero usage" — the provider keeps the previous projection in that case.
 */
export function readAntigravityConversationDatabase(
  dbPath: string,
  options: ReadConversationOptions = {}
): AntigravityConversationDatabase | null {
  const conversationId = parseConversationDatabaseFileName(basename(dbPath))
  if (!conversationId) {
    return null
  }
  const db = openReadOnly(dbPath, 'gen_metadata')
  if (!db) {
    return null
  }
  try {
    const stepTimestamps = readStepTimestamps(db)
    const conversationLatest = [...stepTimestamps.values()].sort().at(-1) ?? null
    const genSql = 'select idx, data from gen_metadata order by idx'
    const generations: AntigravityGeneration[] = []
    for (const row of rowsOf(db.prepare(genSql).all())) {
      const index = numberField(row, 'idx')
      const bytes = asBytes(row.data)
      // A `gen_metadata` row without an index or payload cannot be attributed to a generation
      // number, so it is skipped instead of being counted under a guessed key.
      if (index === null || !bytes) {
        continue
      }
      const generation = toGeneration({ index, data: bytes }, stepTimestamps, conversationLatest)
      if (generation) {
        generations.push(generation)
      }
    }
    const maxRow = rowOf(db.prepare('select max(idx) as maxIndex from gen_metadata').get())
    const maxIndex = numberField(maxRow, 'maxIndex')
    const stepSql = 'select count(*) as count from steps'
    const stepCount = hasTable(db, 'steps')
      ? numberField(rowOf(db.prepare(stepSql).get()), 'count')
      : null
    const workspaceUris = readWorkspaceUris(db)
    return {
      path: dbPath,
      conversationId,
      workspaceUris:
        workspaceUris.length > 0 ? workspaceUris : [...(options.fallbackWorkspaceUris ?? [])],
      generations,
      stepCount: stepCount ?? 0,
      lastGenerationIndex: maxIndex ?? -1
    }
  } catch {
    return null
  } finally {
    closeQuietly(db)
  }
}

/**
 * `conversation_summaries.db` → `conversationId → workspace_uris`. The column is JSON text
 * (`["file:///Users/…"]`), and this index is only consulted for a conversation whose own
 * database has no trajectory blob. An unreadable or absent summaries database yields an empty
 * map: the fallback is optional evidence, not a precondition.
 */
export async function readAntigravityWorkspaceUriFallbacks(
  summariesPath = resolveAntigravityConversationSummariesPath()
): Promise<Map<string, string[]>> {
  const fallbacks = new Map<string, string[]>()
  const db = openReadOnly(summariesPath, 'conversation_summaries')
  if (!db) {
    return fallbacks
  }
  try {
    const sql = 'select conversation_id, workspace_uris from conversation_summaries'
    for (const row of rowsOf(db.prepare(sql).all())) {
      const conversationId =
        typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
      const uris = parseWorkspaceUrisJson(row.workspace_uris)
      if (conversationId && uris.length > 0) {
        fallbacks.set(conversationId, uris)
      }
    }
    return fallbacks
  } catch {
    return fallbacks
  } finally {
    closeQuietly(db)
  }
}

function parseWorkspaceUrisJson(value: unknown): string[] {
  if (typeof value !== 'string') {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) {
      return []
    }
    return parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  } catch {
    return []
  }
}
