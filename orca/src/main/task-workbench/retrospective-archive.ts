/**
 * The read-only answer behind `taskWorkbench:retrospective` (issue #123, README §7.14.2–7.14.3).
 *
 * The archive root is deployment input (`ORCA_RETROSPECTIVE_ARCHIVE_ROOT`), never guessed from a
 * parent directory: unset means this client has no archive, answered as `disabled` and not as
 * `unknown`. The four archive states mirror `retrospective_index.reports` — and "the index lists
 * nothing for this issue" (`unknown`) is deliberately not the same as "the row no longer verifies"
 * (`unverified`) or "someone declared none" (`none`). Nothing here writes.
 */

import { resolve } from 'node:path'
import { isRecord } from '../../shared/unknown-record'
import type {
  RetrospectiveFileBlock,
  RetrospectiveFindingsSummary,
  RetrospectiveLookupState,
  RetrospectiveNoneDeclaration,
  RetrospectiveQuery,
  RetrospectiveReportRow,
  TaskWorkbenchRetrospectiveAnswer
} from '../../shared/task-workbench-retrospective-types'
import {
  RETROSPECTIVE_NONE_KIND,
  matchesRetrospectiveKey,
  readRetrospectiveIndexRows,
  retrospectiveKeyText,
  type RetrospectiveIndexLine
} from './retrospective-index-rows'
import {
  readCompleteness,
  summarizeFindings,
  verifyRetrospectiveRow
} from './retrospective-report-verify'

export const RETROSPECTIVE_ARCHIVE_ROOT_ENV = 'ORCA_RETROSPECTIVE_ARCHIVE_ROOT'

export function resolveRetrospectiveArchiveRoot(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const value = env[RETROSPECTIVE_ARCHIVE_ROOT_ENV]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function fileBlock(value: unknown): RetrospectiveFileBlock | null {
  if (!isRecord(value)) {
    return null
  }
  if (
    typeof value.name !== 'string' ||
    typeof value.sha256 !== 'string' ||
    typeof value.bytes !== 'number'
  ) {
    return null
  }
  return { name: value.name, sha256: value.sha256, bytes: value.bytes }
}

/** The index line's own `findings` summary: what was recorded, not a re-measurement. */
function recordedFindings(value: unknown): RetrospectiveFindingsSummary | null {
  if (!isRecord(value) || typeof value.count !== 'number') {
    return null
  }
  const bySeverity: Record<string, number> = {}
  const recorded = value.by_severity
  if (isRecord(recorded)) {
    for (const [severity, count] of Object.entries(recorded)) {
      if (typeof count === 'number') {
        bySeverity[severity] = count
      }
    }
  }
  return { count: value.count, bySeverity }
}

function projectRow(
  line: RetrospectiveIndexLine,
  verification: ReturnType<typeof verifyRetrospectiveRow>
): RetrospectiveReportRow {
  const value = line.value
  const verified = verification.state === 'ok'
  return {
    line: line.line,
    path: text(value.path),
    attempt: text(value.attempt),
    issue: typeof value.issue === 'number' ? value.issue : null,
    worktree: text(value.worktree),
    generatedAt: text(value.generated_at),
    recordedAt: text(value.recorded_at),
    recordedCompleteness: text(value.completeness),
    recordedFindings: recordedFindings(value.findings),
    report: fileBlock(value.report),
    facts: fileBlock(value.facts),
    state: verification.state,
    reasons: verification.reasons,
    // Why: the verified document is the only source here; the index line's own verdict and counts
    // are what it claimed, and a row whose bytes changed must not answer as if they still held.
    completeness: verified ? readCompleteness(verification.document) : null,
    findings: verified ? summarizeFindings(verification.document) : null,
    document: verification.document
  }
}

function emptyAnswer(
  state: RetrospectiveLookupState,
  answer: string
): TaskWorkbenchRetrospectiveAnswer {
  return {
    state,
    answer,
    reports: [],
    unverified: [],
    none: [],
    skipped: [],
    tailIncomplete: false
  }
}

/** No archive root configured: 未启用 with a reason, which is not `unknown`. */
export function disabledRetrospectiveAnswer(): TaskWorkbenchRetrospectiveAnswer {
  return emptyAnswer(
    'disabled',
    `archive root not configured (${RETROSPECTIVE_ARCHIVE_ROOT_ENV}); set it to read retrospective reports`
  )
}

/** The caller named neither an issue nor a worktree: nothing was asked, nothing is answered. */
export function invalidRetrospectiveAnswer(): TaskWorkbenchRetrospectiveAnswer {
  return emptyAnswer(
    'invalid',
    'a retrospective query needs an issue number or a worktree selector'
  )
}

export function readRetrospectiveArchive(
  archiveRoot: string,
  query: RetrospectiveQuery
): TaskWorkbenchRetrospectiveAnswer {
  const root = resolve(archiveRoot)
  const index = readRetrospectiveIndexRows(root)
  if (index.unreadable) {
    // The index exists but cannot be read (EACCES, a directory, ...). "Nobody declared anything" is
    // not proveable from that, so this is `unverified` rather than `unknown`.
    return emptyAnswer('unverified', 'unverified (index_unreadable)')
  }
  const reports: RetrospectiveReportRow[] = []
  const unverified: RetrospectiveReportRow[] = []
  const none: RetrospectiveNoneDeclaration[] = []
  for (const line of index.lines) {
    if (!matchesRetrospectiveKey(line, query.issue, query.worktree)) {
      continue
    }
    if (line.value.kind === RETROSPECTIVE_NONE_KIND) {
      none.push({
        reason: text(line.value.reason),
        recordedAt: text(line.value.recorded_at),
        line: line.line
      })
      continue
    }
    const row = projectRow(line, verifyRetrospectiveRow(root, line.value))
    if (row.state === 'ok') {
      reports.push(row)
    } else {
      unverified.push(row)
    }
  }
  const problems: string[] = []
  const firstBroken = unverified[0]
  if (firstBroken) {
    problems.push(...firstBroken.reasons.slice(0, 1))
  }
  if (index.skipped.length > 0) {
    // Named, never hidden behind a broken row: a corrupt line cannot be attributed to a key, so
    // neither absence nor presence is proveable while one exists.
    const listed = index.skipped.map((item) => `${item.line} (${item.reason})`).join(', ')
    problems.push(`skipped index line(s) ${listed}`)
  }
  if (index.tailIncomplete) {
    problems.push('index tail incomplete')
  }
  const key = retrospectiveKeyText(query.issue, query.worktree)
  let state: RetrospectiveLookupState
  let answer: string
  if (unverified.length > 0 || index.skipped.length > 0 || index.tailIncomplete) {
    state = 'unverified'
    answer = `unverified (${problems.length > 0 ? problems.join('; ') : 'index_unusable'})`
  } else if (reports.length > 0) {
    state = 'archived'
    answer = `archived: ${reports.length} report(s) for ${key}`
  } else if (none.length > 0) {
    // The last declaration is the current one, exactly as `_collect` reads it.
    state = 'none'
    answer = `none (${none.at(-1)?.reason ?? 'null'})`
  } else {
    state = 'unknown'
    answer = `unknown (no retrospective report registered for ${key})`
  }
  return {
    state,
    answer,
    reports,
    unverified,
    none,
    skipped: index.skipped,
    tailIncomplete: index.tailIncomplete
  }
}
