// Opaque pagination snapshot reference for Board export (issue #137 / D2, §5.5).
//
// A snapshot is a *value*, not a server-side cursor row: one read transaction takes the post/access
// high-water marks, the closed state and the revocation high-water at once, and every later page
// re-presents that same descriptor. Consequently nothing needs to be stored or cleaned up, and a page
// can never silently mix generations — appends, revocations and close that commit after the snapshot
// are excluded by `seq <= highWater` / the recorded `maxRevokedAt`.
//
// Integrity is a hash over the descriptor, not a signature: the record says explicitly that this is
// not a security boundary (§5.5 and §5.4's same-UID note). Its job is to make a truncated, edited or
// cross-Run reference fail loudly (`board_snapshot_stale`) instead of paging through the wrong rows.
import { hashCanonical } from '../../../rpc/orchestration-mutation-receipt'
import { boardRefusal, type BoardDatabase, type BoardSnapshotDescriptor } from './board-types'

const REF_PREFIX = 'bsnap1'
const REF_PATTERN = /^bsnap1\.([0-9a-f]{64})\.([A-Za-z0-9_-]+)$/

/** `${REF_PREFIX}.<sha256 of the descriptor>.<base64url of the descriptor JSON>`. */
export function createBoardSnapshotRef(descriptor: BoardSnapshotDescriptor): string {
  const normalized = normalizeBoardSnapshotDescriptor(descriptor)
  const payload = Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64url')
  return `${REF_PREFIX}.${hashCanonical(normalized)}.${payload}`
}

/**
 * Decode and verify a snapshot reference.
 *
 * Any failure — malformed text, unknown version, a hash that no longer matches, a field of the wrong
 * type — is `board_snapshot_stale`. A caller that wants a different traversal must start a new one.
 */
export function readBoardSnapshotRef(ref: string): BoardSnapshotDescriptor {
  const match = REF_PATTERN.exec(ref)
  if (!match) {
    throw staleRef('the reference is not a Board snapshot reference')
  }
  const [, expectedHash, payload] = match
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    throw staleRef('the reference payload is not readable JSON')
  }
  const descriptor = normalizeBoardSnapshotDescriptor(parsed)
  if (hashCanonical(descriptor) !== expectedHash) {
    throw staleRef('the reference does not match its own descriptor')
  }
  return descriptor
}

/**
 * The database generation a snapshot binds to: the DDL generation (`PRAGMA schema_version`).
 *
 * It deliberately does *not* move on data writes — a snapshot must survive concurrent appends, which
 * are bounded by its high-water marks instead. It moves when the schema is migrated, which is exactly
 * the case where paging a snapshot across the change is no longer meaningful.
 */
export function boardDatabaseGeneration(db: BoardDatabase): string {
  const raw = db.db.pragma('schema_version', { simple: true }) as
    | number
    | { schema_version?: number }
    | undefined
  const version = typeof raw === 'number' ? raw : (raw?.schema_version ?? 0)
  return `schema_version:${version}`
}

/**
 * Rebuild the descriptor field by field. This is what makes the hash meaningful: the hash is taken
 * over the normalized object, so unknown extra fields and key order in the encoded payload cannot
 * change the identity of a snapshot.
 */
function normalizeBoardSnapshotDescriptor(value: unknown): BoardSnapshotDescriptor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw staleRef('the descriptor is not an object')
  }
  const source = value as Record<string, unknown>
  if (source.schemaVersion !== 1) {
    throw staleRef(`unknown snapshot schema version ${String(source.schemaVersion)}`)
  }
  const filters = source.filters
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) {
    throw staleRef('the descriptor has no filters')
  }
  const filterRecord = filters as Record<string, unknown>
  return {
    schemaVersion: 1,
    runId: nonEmptyString(source.runId, 'runId'),
    databaseGeneration: nonEmptyString(source.databaseGeneration, 'databaseGeneration'),
    filters: {
      tag: nullableString(filterRecord.tag, 'filters.tag'),
      author: nullableString(filterRecord.author, 'filters.author'),
      reader: nullableString(filterRecord.reader, 'filters.reader')
    },
    postHighWater: counter(source.postHighWater, 'postHighWater'),
    accessHighWater: counter(source.accessHighWater, 'accessHighWater'),
    closedAt: nullableString(source.closedAt, 'closedAt'),
    maxRevokedAt: nullableString(source.maxRevokedAt, 'maxRevokedAt')
  }
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw staleRef(`the descriptor field ${field} is not a non-empty string`)
  }
  return value
}

function nullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value !== 'string') {
    throw staleRef(`the descriptor field ${field} is not a string or null`)
  }
  return value
}

function counter(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw staleRef(`the descriptor field ${field} is not a non-negative integer`)
  }
  return value
}

function staleRef(reason: string): Error {
  return boardRefusal(
    'board_snapshot_stale',
    `The Board snapshot reference is not usable: ${reason}. Start a new export traversal.`,
    { reason }
  )
}
