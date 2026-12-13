/**
 * Decides whether a grown pi session log can be parsed from where the last scan
 * stopped. A wrong answer here silently corrupts usage totals (a rewritten log would
 * stitch a stale prefix onto different records), so every check fails closed: anything
 * unproven falls back to a full reparse.
 *
 * Same proof as a Codex rollout (`codex-usage/codex-rollout-resume-state.ts`), through
 * the shared window helper: a strict size increase is *not* evidence of an append, so
 * the head and boundary windows plus the physical file id decide, not mtime and size.
 * `pi-usage-provider.ts` keeps the `mtimeMs`/`size` pair only as the cheap "nothing
 * changed at all" reuse test, which never reads the file.
 *
 * The proof is deliberately **bounded**: an edit confined to the bytes between the two
 * windows is not detectable, and neither is a replacement of the path between this check
 * and the read that follows it. That is the same tradeoff the Codex scanner reviewed and
 * accepted — a full-prefix digest would defeat the point of resuming at all.
 */
import {
  isResumablePrefixLength,
  readPhysicalFileId,
  readPrefixWindowDigests
} from '../usage/usage-resume-window'
import type { PiUsageParseContext, PiUsagePersistedFile } from './pi-usage-provider'

export type PiUsageParseResumeState = {
  /** Offset just past the last line that ended in a newline. Never the raw file size:
   *  a session log can be observed mid-write with a partial trailing line. */
  parsedBytes: number
  /** Digest of the bytes just before `parsedBytes`. A rewrite or rotation that leaves
   *  the file at the same length still changes this, unless it left the tail of the
   *  prefix byte-identical — which is what `headDigest` covers. */
  boundaryDigest: string
  /** Digest of the bytes at the start of the parsed prefix. Catches a rewrite that
   *  replaced the leading records and kept the length and the tail. */
  headDigest: string
  /** `dev:ino`, or null where the platform does not report an inode. Not a rotation
   *  check on its own: ext4 and overlayfs reuse the inode of a recreated path. */
  physicalFileId: string | null
  sessionId: string
  sessionCwd: string | null
  currentModel: string | null
  /** Optional: caches written before provider tracking lack them and resume with null. */
  currentProvider?: string | null
  currentThinkingLevel?: string | null
}

function isUsableResumeState(
  resume: PiUsageParseResumeState | null | undefined
): resume is PiUsageParseResumeState {
  return (
    resume != null &&
    Number.isInteger(resume.parsedBytes) &&
    resume.parsedBytes >= 0 &&
    typeof resume.boundaryDigest === 'string' &&
    typeof resume.headDigest === 'string' &&
    isResumablePrefixLength(resume.parsedBytes) &&
    typeof resume.sessionId === 'string'
  )
}

export async function buildPiResumeState(
  filePath: string,
  parsedBytes: number,
  context: PiUsageParseContext
): Promise<PiUsageParseResumeState | null> {
  if (!isResumablePrefixLength(parsedBytes)) {
    return null
  }
  const digests = await readPrefixWindowDigests(filePath, parsedBytes)
  if (digests === null) {
    return null
  }
  return {
    parsedBytes,
    boundaryDigest: digests.boundaryDigest,
    headDigest: digests.headDigest,
    physicalFileId: await readPhysicalFileId(filePath),
    sessionId: context.sessionId,
    sessionCwd: context.sessionCwd,
    currentModel: context.currentModel,
    currentProvider: context.currentProvider,
    currentThinkingLevel: context.currentThinkingLevel
  }
}

/**
 * Returns the resume point only when the recorded prefix still looks like the file's
 * prefix. Deliberately does not consult any timestamp: a size increase alone (or a
 * same-size rewrite under a coarse mtime) says nothing about whether the prefix the
 * cached projection was built from is still there.
 */
export async function resolvePiResume(
  filePath: string,
  previous: PiUsagePersistedFile | undefined
): Promise<PiUsageParseResumeState | null> {
  const resume = previous?.parseResumeState
  if (!isUsableResumeState(resume)) {
    return null
  }
  const physicalFileId = await readPhysicalFileId(filePath)
  if (
    resume.physicalFileId !== null &&
    physicalFileId !== null &&
    resume.physicalFileId !== physicalFileId
  ) {
    return null
  }
  const digests = await readPrefixWindowDigests(filePath, resume.parsedBytes)
  if (digests === null) {
    return null
  }
  return digests.boundaryDigest === resume.boundaryDigest &&
    digests.headDigest === resume.headDigest
    ? resume
    : null
}
