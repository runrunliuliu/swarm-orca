/**
 * Decides whether a grown rollout can be parsed from where the last scan
 * stopped. A wrong answer here silently corrupts usage totals, so every check
 * fails closed: anything unproven falls back to a full reparse.
 */
import {
  isResumablePrefixLength,
  readPhysicalFileId,
  readPrefixWindowDigests
} from '../usage/usage-resume-window'
import type { CodexUsageParseContext } from './codex-usage-record-parser'
import type { CodexUsageParseResumeState, CodexUsagePersistedFile } from './types'

function isUsableResumeState(
  resume: CodexUsageParseResumeState | null | undefined
): resume is CodexUsageParseResumeState {
  return (
    resume != null &&
    Number.isInteger(resume.parsedBytes) &&
    resume.parsedBytes >= 0 &&
    typeof resume.boundaryDigest === 'string' &&
    // State persisted before the head window existed cannot be verified.
    typeof resume.headDigest === 'string' &&
    // Caches written before the floor existed can hold a shorter prefix.
    isResumablePrefixLength(resume.parsedBytes) &&
    typeof resume.sessionId === 'string'
  )
}

export async function buildCodexRolloutResumeState(
  filePath: string,
  parsedBytes: number,
  context: CodexUsageParseContext,
  verifiedHeadDigest: string | null = null
): Promise<CodexUsageParseResumeState | null> {
  if (!isResumablePrefixLength(parsedBytes)) {
    return null
  }
  const digests = await readPrefixWindowDigests(filePath, parsedBytes, verifiedHeadDigest)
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
    currentCwd: context.currentCwd,
    currentModel: context.currentModel,
    previousTotals: context.previousTotals
  }
}

/**
 * Returns the resume point only when the recorded prefix still looks like the
 * file's prefix. Deliberately does not consult any timestamp: filesystems vary
 * in clock granularity, so a rewrite can land under the mtime, ctime or
 * birthtime the cache already holds. `physicalFileId` is a cheap extra catch
 * rather than a rotation check — ext4 and overlayfs hand a recreated path the
 * inode the old file freed, so it only fires on filesystems that allocate a
 * fresh one. Truncation needs no separate check: a file that no longer reaches
 * the offset cannot produce the recorded digests.
 *
 * Bounded by design, so for a prefix larger than the two windows together this
 * cannot prove every byte between them is intact.
 */
export async function resolveCodexRolloutResume(
  filePath: string,
  previous: CodexUsagePersistedFile | undefined
): Promise<CodexUsageParseResumeState | null> {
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
