/**
 * The evidence archive a delivered task declares for itself (issue #109).
 *
 * Why this type exists: "archive" names two unrelated things in this product. `worktree archive`
 * flips `isArchived` and records no path, no time and no file; the **evidence archive directory**
 * holds the delivery report and the files it cites. A delivery could therefore finish, archive the
 * workspace and create no directory at all while every step reported success — nothing recorded
 * which directory was intended.
 *
 * Three states, never collapsed into two:
 * - absent: nobody declared anything, which is **unknown**, not "there is none";
 * - `{ state: 'none', reason }`: declared absent on purpose, with the reason;
 * - `{ state: 'directory', path }`: the declared directory.
 *
 * `verifiedAt` is separate from `declaredAt` for the same reason `lastVerifiedAt` is: a writer
 * records what a caller declared, not what it saw on disk. Nothing here parses a directory name,
 * derives a path from a worktree, or turns a missing directory into `none`; a reader that wants to
 * claim the directory exists checks it then and records that separately.
 */
import { isWindowsAbsolutePathLike } from './cross-platform-path'

export const EVIDENCE_ARCHIVE_NONE_PREFIX = 'none:'
export const EVIDENCE_ARCHIVE_MAX_REASON = 200

export type EvidenceArchive =
  | {
      state: 'directory'
      /** Absolute path as declared. Never normalized into a repo-relative one. */
      path: string
      declaredAt: number
      /** Set only by a reader that checked the directory/its manifest; a writer stores null. */
      verifiedAt: number | null
    }
  | { state: 'none'; reason: string; declaredAt: number }

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Absolute on either platform family: a POSIX root or a Windows drive/UNC path. A
 *  worktree-relative string is not a locator, and an Orca host can be Windows.
 *  A bare root (`/`, `//`, `C:\`, `\\host`) names no directory to hold evidence. */
export function isAbsoluteArchivePath(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false
  }
  if (value.startsWith('/')) {
    return value.length > 1 && value !== '//'
  }
  if (!isWindowsAbsolutePathLike(value)) {
    return false
  }
  return /^[A-Za-z]:[\\/]./.test(value) || /^\\\\[^\\]+[\\/][^\\/]/.test(value)
}

/** The one rule both the CLI flag and the RPC schema apply: one non-empty line. */
export function isArchiveReason(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= EVIDENCE_ARCHIVE_MAX_REASON &&
    !/[\r\n]/.test(value)
  )
}

/**
 * The load-boundary projection: a declaration this build can read, or `null` when it cannot.
 *
 * `null` is deliberate rather than a permissive default: the caller drops the field and counts it,
 * because guessing would turn an unreadable declaration into an `unknown` the writer never stated.
 */
export function normalizeEvidenceArchive(value: unknown): EvidenceArchive | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const entry = value as Record<string, unknown>
  if (!isFiniteNumber(entry.declaredAt)) {
    return null
  }
  if (entry.state === 'none') {
    return isArchiveReason(entry.reason)
      ? { state: 'none', reason: entry.reason, declaredAt: entry.declaredAt }
      : null
  }
  if (entry.state === 'directory') {
    if (!isAbsoluteArchivePath(entry.path)) {
      return null
    }
    const verifiedAt = entry.verifiedAt === undefined ? null : entry.verifiedAt
    if (verifiedAt !== null && !isFiniteNumber(verifiedAt)) {
      return null
    }
    return { state: 'directory', path: entry.path, declaredAt: entry.declaredAt, verifiedAt }
  }
  return null
}

/** The CLI/`worktree set` spelling: an absolute directory, or `none:<reason>`.
 *
 * Why one string instead of two flags: the two states are one decision ("where is it, or why is
 * there none"), and a single flag makes "neither given" distinguishable from "declared none".
 */
export function parseEvidenceArchiveFlag(text: string, declaredAt: number): EvidenceArchive {
  if (text.startsWith(EVIDENCE_ARCHIVE_NONE_PREFIX)) {
    const reason = text.slice(EVIDENCE_ARCHIVE_NONE_PREFIX.length)
    if (!isArchiveReason(reason)) {
      throw new Error(
        `evidence archive reason must be 1-${EVIDENCE_ARCHIVE_MAX_REASON} characters on one line: none:<reason>`
      )
    }
    return { state: 'none', reason, declaredAt }
  }
  if (!isAbsoluteArchivePath(text)) {
    throw new Error('evidence archive path must be absolute, or "none:<reason>"')
  }
  return { state: 'directory', path: text, declaredAt, verifiedAt: null }
}

/** Whether two declarations say the same thing. `declaredAt` is deliberately excluded: a replayed
 *  `worktree set` re-states the same decision with a new timestamp, and that must stay a no-op so a
 *  repeated metadata write cannot rewrite the record. */
export function sameEvidenceArchive(
  previous: EvidenceArchive | undefined,
  next: EvidenceArchive | null
): boolean {
  if (previous === undefined || next === null) {
    return previous === undefined && next === null
  }
  if (previous.state !== next.state) {
    return false
  }
  if (previous.state === 'directory' && next.state === 'directory') {
    return previous.path === next.path
  }
  return previous.state === 'none' && next.state === 'none' && previous.reason === next.reason
}

/** The same spelling `parseEvidenceArchiveFlag` accepts, for display. */
export function formatEvidenceArchive(value: EvidenceArchive): string {
  return value.state === 'none' ? `${EVIDENCE_ARCHIVE_NONE_PREFIX}${value.reason}` : value.path
}
