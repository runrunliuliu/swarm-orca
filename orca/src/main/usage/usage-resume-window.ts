/**
 * The bounded, fail-closed evidence that decides whether a grown usage log can be
 * parsed from where the last scan stopped instead of re-read from byte 0.
 *
 * A wrong answer here silently corrupts usage totals, so every check fails closed:
 * anything unproven means "reparse the whole file". Two windows are hashed — the
 * head of the parsed prefix and the bytes just before the resume offset — because
 * either one alone leaves a rewrite undetected: the boundary window cannot speak
 * for the leading records, and the head window cannot speak for a rewrite that kept
 * the first 4 KiB.
 *
 * Bounded by design, so for a prefix larger than the two windows together this
 * cannot prove every byte between them is intact. It is a cheap proof that a
 * same-length rewrite, a rotation or a truncation is *not* happening on the paths
 * that matter, not a content diff.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'

/** Bytes hashed immediately before the resume offset. Large enough to span a
 *  whole usage record, small enough that verifying it is free next to re-reading
 *  a multi-megabyte log. */
export const BOUNDARY_WINDOW_BYTES = 4096

/** Bytes hashed at the very start of the parsed prefix. The boundary window can
 *  only speak for the bytes next to the resume offset, so without this a
 *  same-length rewrite that leaves the tail intact resumes over changed history.
 *  Every realistic rotation or rewrite replaces the leading record (a rollout's
 *  `session_meta` line, a pi session's header), which lands in this window. */
export const HEAD_WINDOW_BYTES = 4096

/**
 * Shortest prefix worth resuming over. A resumed scan verifies the prefix twice —
 * once when the scanner plans the resume, once against the file it is about to
 * read — and then records the moved boundary, so it pays five windows whatever
 * the file size. A cold reparse pays the prefix itself plus the two windows it
 * records. Below this length reading the whole file is cheaper, and for a prefix
 * short enough that the two windows overlap it is far cheaper, because each
 * verification then rehashes the entire prefix.
 *
 * Measured on the byte oracle for a codex rollout: a 12,191 B prefix costs
 * 21,234 B resumed against 21,137 B cold; at 13,699 B it is 21,234 B against
 * 22,645 B.
 */
export const MIN_RESUMABLE_PREFIX_BYTES = 3 * BOUNDARY_WINDOW_BYTES

/** Below the floor the two windows could also overlap, so every offset that
 *  reaches the digest reads is guaranteed to give them a disjoint layout. */
export function isResumablePrefixLength(parsedBytes: number): boolean {
  return parsedBytes > MIN_RESUMABLE_PREFIX_BYTES
}

export type PrefixWindowDigests = { headDigest: string; boundaryDigest: string }

/** `<expectedBytes>:<sha256>` so a truncated read is distinguishable from a match. */
export async function readWindowDigest(
  filePath: string,
  start: number,
  endExclusive: number
): Promise<string | null> {
  const expectedBytes = endExclusive - start
  const hash = createHash('sha256')
  let readBytes = 0
  const stream = createReadStream(filePath, { start, end: endExclusive - 1 })
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    hash.update(buffer)
    readBytes += buffer.length
  }
  // A short read means the file no longer reaches the offset we recorded.
  return readBytes === expectedBytes ? `${expectedBytes}:${hash.digest('hex')}` : null
}

/**
 * Both window digests for a prefix of `parsedBytes`, or null if the file no longer
 * reaches that offset. The window layout is a pure function of `parsedBytes`, so a
 * later verification hashes exactly the same ranges. Only called for a prefix past
 * `MIN_RESUMABLE_PREFIX_BYTES`, so the two windows are always disjoint and always
 * their full size.
 *
 * `carriedHeadDigest` lets a caller that already verified the head window this scan
 * skip re-reading those bytes. Deferring to it is self-correcting: if the head did
 * change after that read, the next scan compares against the carried value and
 * falls back to a full reparse.
 */
export async function readPrefixWindowDigests(
  filePath: string,
  parsedBytes: number,
  carriedHeadDigest: string | null = null
): Promise<PrefixWindowDigests | null> {
  const headDigest = carriedHeadDigest?.startsWith(`${HEAD_WINDOW_BYTES}:`)
    ? carriedHeadDigest
    : await readWindowDigest(filePath, 0, HEAD_WINDOW_BYTES)
  if (headDigest === null) {
    return null
  }
  const boundaryDigest = await readWindowDigest(
    filePath,
    parsedBytes - BOUNDARY_WINDOW_BYTES,
    parsedBytes
  )
  return boundaryDigest === null ? null : { headDigest, boundaryDigest }
}

/** `dev:ino`, or null where the platform does not report an inode. Not a rotation
 *  check on its own: ext4 and overlayfs reuse the inode of a recreated path. */
export async function readPhysicalFileId(filePath: string): Promise<string | null> {
  try {
    const fileStat = await stat(filePath)
    return fileStat.ino === 0 ? null : `${fileStat.dev}:${fileStat.ino}`
  } catch {
    return null
  }
}
