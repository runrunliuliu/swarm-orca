/**
 * Does one index row still read back? (`retrospective_index._verify`, issue #123.)
 *
 * A row states what it recorded; this module re-reads the two files and hashes them again. The
 * recorded digest is compared, never trusted, and a row that no longer matches publishes **no**
 * document — reporting fields out of bytes that changed under the digest would launder whatever
 * they now say.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { isRecord } from '../../shared/unknown-record'
import type {
  RetrospectiveCompletenessView,
  RetrospectiveFindingsSummary,
  RetrospectiveJson,
  RetrospectiveRowState
} from '../../shared/task-workbench-retrospective-types'

export const RETROSPECTIVE_REPORT_FILE = 'report.json'
export const RETROSPECTIVE_FACTS_FILE = 'issue-facts.json'

export type RetrospectiveRowVerification = {
  state: RetrospectiveRowState
  reasons: string[]
  document: RetrospectiveJson | null
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isJsonValue(value: unknown, depth = 0): value is RetrospectiveJson {
  if (depth > 64) {
    return false
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
  }
  if (Array.isArray(value)) {
    return value.every((item) => isJsonValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    return Object.values(value).every((item: unknown) => isJsonValue(item, depth + 1))
  }
  return false
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function insideRoot(archiveRoot: string, directory: string): boolean {
  const path = relative(resolve(archiveRoot), directory)
  return path === '' || (!path.startsWith('..') && !isAbsolute(path))
}

/** The file one row's `{name, sha256, bytes}` block points at; a name may never escape its dir. */
function fileTarget(
  archiveRoot: string,
  row: Record<string, unknown>,
  block: string
): { target: string | null; problem: string | null } {
  const entry = asRecord(row[block])
  if (entry === null) {
    return { target: null, problem: 'not_an_object' }
  }
  const name = entry.name
  if (
    typeof name !== 'string' ||
    name.trim().length === 0 ||
    name.includes('/') ||
    name.includes('\\') ||
    name === '.' ||
    name === '..'
  ) {
    return { target: null, problem: 'name_invalid' }
  }
  const recordedPath = row.path
  if (typeof recordedPath !== 'string' || recordedPath.length === 0 || !isAbsolute(recordedPath)) {
    return { target: null, problem: 'path_invalid' }
  }
  const directory = resolve(recordedPath)
  // Why: `record` refuses a directory outside the archive root, so such a row was not written by
  // this pipeline. Reading it anyway would turn a corrupted index line into an arbitrary file read.
  if (!insideRoot(archiveRoot, directory)) {
    return { target: null, problem: 'path_outside_root' }
  }
  return { target: join(directory, name), problem: null }
}

export function verifyRetrospectiveRow(
  archiveRoot: string,
  row: Record<string, unknown>
): RetrospectiveRowVerification {
  const reasons: string[] = []
  const states: RetrospectiveRowState[] = []
  let reportRaw: Buffer | null = null
  for (const block of ['report', 'facts']) {
    const { target, problem } = fileTarget(archiveRoot, row, block)
    if (target === null) {
      states.push('unreadable')
      reasons.push(`${block}_${problem}`)
      continue
    }
    let raw: Buffer
    try {
      raw = readFileSync(target)
    } catch (error) {
      states.push('unreadable')
      const missing = isRecord(error) && error.code === 'ENOENT'
      reasons.push(`${block}_${missing ? 'missing' : 'unreadable'}`)
      continue
    }
    const recorded = asRecord(row[block])?.sha256
    if (sha256Hex(raw) !== recorded) {
      states.push('mismatch')
      reasons.push(`${block}_sha256_mismatch`)
      continue
    }
    if (block === 'report') {
      reportRaw = raw
    }
  }
  let document: RetrospectiveJson | null = null
  if (reportRaw !== null) {
    let parsed: unknown
    try {
      parsed = JSON.parse(reportRaw.toString('utf8'))
    } catch {
      parsed = undefined
    }
    if (isJsonValue(parsed)) {
      document = parsed
    } else {
      states.push('unreadable')
      reasons.push('report_unparsable')
    }
  }
  if (states.includes('mismatch')) {
    return { state: 'mismatch', reasons, document: null }
  }
  if (states.length > 0) {
    return { state: 'unreadable', reasons, document: null }
  }
  return { state: 'ok', reasons, document }
}

/** Count plus severity histogram of the verified document; a missing list is `null`, never 0. */
export function summarizeFindings(value: unknown): RetrospectiveFindingsSummary | null {
  const findings = asRecord(value)?.findings
  if (!Array.isArray(findings)) {
    return null
  }
  const bySeverity: Record<string, number> = {}
  for (const finding of findings) {
    const severity = asRecord(finding)?.severity
    if (typeof severity === 'string' && severity.length > 0) {
      bySeverity[severity] = (bySeverity[severity] ?? 0) + 1
    }
  }
  return { count: findings.length, bySeverity }
}

/** `completeness` of the verified document; `gaps` is passed through so its count is measurable. */
export function readCompleteness(value: unknown): RetrospectiveCompletenessView | null {
  const stated = asRecord(asRecord(value)?.completeness)
  const verdict = stated?.verdict
  if (typeof verdict !== 'string' || verdict.trim().length === 0) {
    return null
  }
  const gaps = stated?.gaps
  return { verdict, gaps: Array.isArray(gaps) ? gaps : null }
}
