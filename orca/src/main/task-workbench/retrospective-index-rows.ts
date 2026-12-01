/**
 * One read of `<archive root>/retrospective-index.jsonl`, tolerant where the writer is not.
 *
 * `retrospective_index.reports` is the definition being mirrored (issue #123, README §7.14.3): a
 * line that cannot be parsed is kept with its **1-based line number** and counted, never dropped,
 * because "no report for this issue" must not be the rendering of a line that might be the report.
 * A torn tail (crash fragment) is reported separately. A missing or empty file is `unknown`, which
 * is a real answer; a file that exists but cannot be read is not.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord } from '../../shared/unknown-record'

export const RETROSPECTIVE_INDEX_FILE = 'retrospective-index.jsonl'
export const RETROSPECTIVE_ROW_KIND = 'retrospective'
export const RETROSPECTIVE_NONE_KIND = 'retrospective-none'
export const RETROSPECTIVE_SCHEMA_VERSION = 1

export type RetrospectiveIndexLine = { line: number; value: Record<string, unknown> }

export type RetrospectiveSkippedIndexLine = { line: number; reason: string }

export type RetrospectiveIndexRead = {
  lines: RetrospectiveIndexLine[]
  skipped: RetrospectiveSkippedIndexLine[]
  tailIncomplete: boolean
  /** The file exists but could not be read (`EACCES`, a directory, ...): not "nothing declared". */
  unreadable: boolean
}

function lineProblem(value: unknown): string | null {
  if (!isRecord(value)) {
    return 'not_an_object'
  }
  if (value.kind !== RETROSPECTIVE_ROW_KIND && value.kind !== RETROSPECTIVE_NONE_KIND) {
    // A delivery-archive row appended into this file is a wrong-file append; naming it is what makes
    // it findable instead of looking like an empty index.
    return 'not_a_retrospective_row'
  }
  return value.schema_version === RETROSPECTIVE_SCHEMA_VERSION ? null : 'schema_version'
}

export function readRetrospectiveIndexRows(archiveRoot: string): RetrospectiveIndexRead {
  const empty: RetrospectiveIndexRead = {
    lines: [],
    skipped: [],
    tailIncomplete: false,
    unreadable: false
  }
  let raw: Buffer
  try {
    raw = readFileSync(join(archiveRoot, RETROSPECTIVE_INDEX_FILE))
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      return empty
    }
    return { ...empty, unreadable: true }
  }
  if (raw.length === 0) {
    return empty
  }
  // Byte-wise, like the writer: a UTF-8 continuation byte is never `0x0a`, so splitting the buffer
  // cannot cut a multi-byte character. `endsWith('\n')` is the writer's "the last append landed".
  const terminated = raw.at(-1) === 0x0a
  const body: Buffer[] = []
  let start = 0
  for (let index = 0; index < raw.length; index += 1) {
    if (raw.at(index) === 0x0a) {
      body.push(raw.subarray(start, index))
      start = index + 1
    }
  }
  if (!terminated) {
    body.push(raw.subarray(start))
  }
  const lines: RetrospectiveIndexLine[] = []
  const skipped: RetrospectiveSkippedIndexLine[] = []
  body.forEach((bytes, index) => {
    const text = bytes.toString('utf8')
    if (text.trim().length === 0) {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      skipped.push({ line: index + 1, reason: 'unparsable' })
      return
    }
    const problem = lineProblem(parsed)
    if (problem !== null || !isRecord(parsed)) {
      skipped.push({ line: index + 1, reason: problem ?? 'not_an_object' })
      return
    }
    lines.push({ line: index + 1, value: parsed })
  })
  return { lines, skipped, tailIncomplete: !terminated, unreadable: false }
}

/**
 * The one key-matching rule (`retrospective_index._matches`). The index records the issue **number**
 * only, and a reader may hold either the full `<repoId>::<path>` selector or a bare absolute path.
 */
export function matchesRetrospectiveKey(
  line: RetrospectiveIndexLine,
  issue: number | undefined,
  worktree: string | undefined
): boolean {
  if (issue !== undefined && line.value.issue !== issue) {
    return false
  }
  if (worktree !== undefined) {
    const recorded = line.value.worktree
    if (typeof recorded !== 'string') {
      return false
    }
    if (
      recorded !== worktree &&
      !(worktree.startsWith('/') && recorded.endsWith(`::${worktree}`))
    ) {
      return false
    }
  }
  return true
}

/** `issue 123 / worktree <selector>`, the phrase the shared answer sentence uses. */
export function retrospectiveKeyText(
  issue: number | undefined,
  worktree: string | undefined
): string {
  const parts: string[] = []
  if (issue !== undefined) {
    parts.push(`issue ${issue}`)
  }
  if (worktree !== undefined) {
    parts.push(`worktree ${worktree}`)
  }
  return parts.join(' / ')
}
