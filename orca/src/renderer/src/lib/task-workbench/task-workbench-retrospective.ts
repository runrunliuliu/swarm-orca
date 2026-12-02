import type {
  RetrospectiveJson,
  RetrospectiveReportRow,
  TaskWorkbenchRetrospectiveAnswer
} from '../../../../shared/task-workbench-retrospective-types'
import type {
  TaskWorkbenchRetrospectiveFinding,
  TaskWorkbenchRetrospectiveRow,
  TaskWorkbenchRetrospectiveState,
  TaskWorkbenchRetrospectiveView,
  TaskWorkbenchRetrospectiveWaste
} from '@/components/task-workbench/task-workbench-view'

/**
 * The retrospective face's projection (README §7.14.1, §7.14.3–§7.14.4, issue
 * #124).
 *
 * Pure: no store, no RPC, no filesystem and no digest work — the main process
 * already verified both files and answered the six states (#123). What is left
 * here is the question the renderer owns: which parts of one verified
 * `report.json` are printable, and which absences must stay absences.
 *
 * Two rules decide every branch:
 * - An unknown figure is not `0`. A missing `measured_waste`, a report with no
 *   `completeness.gaps` list and an `unreadable` row all project to `null`, and
 *   the face prints a word instead of a number.
 * - An untimed cost (`kind: coverage` / `authority`) carries `impact` + `basis`
 *   and **no** seconds. Printing `0 s` there would claim a measurement nobody
 *   made, which is the false-zero §7.14.3 forbids.
 */

/** Enough of the digest to tell two sessions apart, and no more: the pointer is
 *  read-only text, not a lookup key (§7.14.7). */
const DIGEST_PREFIX_LENGTH = 12

/** The report's closed severity set, ranked for the row's highest-severity badge. */
const SEVERITY_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 }

type JsonRecord = Record<string, RetrospectiveJson>

/** The closed shape every `report.json` object in this file is read through. A
 *  type predicate rather than an assertion: the check and the narrowing are the
 *  same statement, so a later edit cannot widen one without the other. */
function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): JsonRecord | null {
  return isJsonRecord(value) ? value : null
}

/** Non-empty text only: `''` is how a missing field usually arrives, and it is
 *  not a stated value. */
function textValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

/** Finite numbers only: `NaN` / `Infinity` pass `typeof === 'number'`. */
function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function digestPrefix(pointer: JsonRecord): string | null {
  // Why `prefix_sha256` first: it is the digest of the cited range, which is what
  // the pointer is about; `sha256` covers the whole recording session.
  const digest = textValue(pointer.prefix_sha256) ?? textValue(pointer.sha256)
  return digest === null ? null : digest.slice(0, DIGEST_PREFIX_LENGTH)
}

/** `agent · session_id · line_start–line_end · sha256 前缀` (§7.14.4). A pointer
 *  that cannot state its own fields is dropped instead of printed half-empty. */
function pointerText(pointer: JsonRecord): string | null {
  const agent = textValue(pointer.agent)
  const session = textValue(pointer.session_id)
  const start = finiteNumber(pointer.line_start)
  const end = finiteNumber(pointer.line_end)
  if (agent === null || session === null || start === null || end === null) {
    return null
  }
  const range = `${String(start)}–${String(end)}`
  const digest = digestPrefix(pointer)
  return digest === null
    ? `${agent} · ${session} · ${range}`
    : `${agent} · ${session} · ${range} · ${digest}`
}

function projectPointers(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const pointers: string[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    const text = record === null ? null : pointerText(record)
    if (text !== null) {
      pointers.push(text)
    }
  }
  return pointers
}

/** `coverage` / `authority` are the untimed kinds: they state `impact` + `basis`
 *  and never a figure. Everything else is the timed form, whose absent figure
 *  stays `null`. */
function projectWaste(value: unknown): TaskWorkbenchRetrospectiveWaste | null {
  const waste = asRecord(value)
  if (waste === null) {
    return null
  }
  const kind = textValue(waste.kind)
  if (kind === 'coverage' || kind === 'authority') {
    return {
      kind: 'impact',
      impact: textValue(waste.impact) ?? '',
      basis: textValue(waste.basis) ?? ''
    }
  }
  return {
    kind: 'time',
    turns: finiteNumber(waste.turns),
    wallSeconds: finiteNumber(waste.wall_seconds)
  }
}

function projectProposal(value: unknown): TaskWorkbenchRetrospectiveFinding['proposal'] {
  const proposal = asRecord(value)
  if (proposal === null) {
    return null
  }
  return {
    targetPath: textValue(proposal.target_path) ?? '',
    changeSummary: textValue(proposal.change_summary) ?? '',
    verificationMetric: textValue(proposal.verification_metric) ?? ''
  }
}

function projectFinding(value: unknown): TaskWorkbenchRetrospectiveFinding | null {
  const finding = asRecord(value)
  if (finding === null) {
    return null
  }
  return {
    severity: textValue(finding.severity) ?? '',
    dimension: textValue(finding.dimension) ?? '',
    category: textValue(finding.category) ?? '',
    title: textValue(finding.title) ?? '',
    rootCause: textValue(finding.root_cause) ?? '',
    waste: projectWaste(finding.measured_waste),
    proposal: projectProposal(finding.proposal),
    evidencePointers: projectPointers(finding.evidence_pointers)
  }
}

/** `findings[]` of the verified document. A report whose `findings` is not a list
 *  yields no rows (and a `null` count below), which is not "no findings". */
function projectFindings(document: RetrospectiveJson | null): TaskWorkbenchRetrospectiveFinding[] {
  const findings = asRecord(document)?.findings
  if (!Array.isArray(findings)) {
    return []
  }
  const projected: TaskWorkbenchRetrospectiveFinding[] = []
  for (const entry of findings) {
    const finding = projectFinding(entry)
    if (finding !== null) {
      projected.push(finding)
    }
  }
  return projected
}

/** `critical > high > medium > low`; `null` when no finding stated a ranked
 *  severity (the four-word set is closed, so an unranked token is not promoted). */
function highestSeverity(findings: TaskWorkbenchRetrospectiveFinding[]): string | null {
  let highest: string | null = null
  let rank = -1
  for (const finding of findings) {
    const candidate = SEVERITY_RANK[finding.severity]
    if (candidate !== undefined && candidate > rank) {
      highest = finding.severity
      rank = candidate
    }
  }
  return highest
}

function gapsCount(row: RetrospectiveReportRow): number | null {
  if (row.completeness === null) {
    return null
  }
  return row.completeness.gaps === null ? null : row.completeness.gaps.length
}

/** One `completeness.gaps` entry, printed as the report copied it: its own
 *  `kind`, then its `detail`, then any other scalar field as `key=value` (the
 *  facts record a `line` or a `version` on a gap, and dropping those would print
 *  less than the report stated). An entry that states nothing print-able is
 *  dropped; the count above it still reports the list's measured length, so the
 *  figure never shrinks to match what this formatter understood. */
function gapText(value: RetrospectiveJson): string | null {
  const gap = asRecord(value)
  if (gap === null) {
    return textValue(value)
  }
  const parts: string[] = []
  const kind = textValue(gap.kind)
  const detail = textValue(gap.detail)
  if (kind !== null) {
    parts.push(kind)
  }
  if (detail !== null) {
    parts.push(detail)
  }
  for (const [key, entry] of Object.entries(gap)) {
    if (key === 'kind' || key === 'detail') {
      continue
    }
    const text = typeof entry === 'string' ? textValue(entry) : null
    if (text !== null) {
      parts.push(`${key}=${text}`)
    } else if (typeof entry === 'number' || typeof entry === 'boolean') {
      parts.push(`${key}=${String(entry)}`)
    }
  }
  return parts.length === 0 ? null : parts.join(' · ')
}

/** `completeness.gaps` verbatim (§7.14.3, §7.14.5): the detail lists each gap the
 *  report stated instead of only how many there were. No list -> no entries,
 *  which is not the same claim as an empty list. */
function projectGaps(row: RetrospectiveReportRow): string[] {
  const gaps = row.completeness === null ? null : row.completeness.gaps
  if (gaps === null) {
    return []
  }
  const projected: string[] = []
  for (const gap of gaps) {
    const text = gapText(gap)
    if (text !== null) {
      projected.push(text)
    }
  }
  return projected
}

function projectRow(row: RetrospectiveReportRow): TaskWorkbenchRetrospectiveRow {
  const verified = row.state === 'ok'
  const findings = verified ? projectFindings(row.document) : []
  return {
    key: `line:${String(row.line)}`,
    state: row.state,
    generatedAt: row.generatedAt,
    recordedAt: row.recordedAt,
    attempt: row.attempt,
    // Why null on an unverified row: its document was not verified, so no verdict
    // and no count may be read out of it (#123 keeps `document` null there too).
    verdict: verified ? (row.completeness?.verdict ?? null) : null,
    findingsCount: verified ? (row.findings?.count ?? null) : null,
    highestSeverity: verified ? highestSeverity(findings) : null,
    gapsCount: verified ? gapsCount(row) : null,
    gaps: verified ? projectGaps(row) : [],
    reasons: row.reasons,
    findings
  }
}

function projectState(
  answer: TaskWorkbenchRetrospectiveAnswer,
  rows: TaskWorkbenchRetrospectiveRow[]
): TaskWorkbenchRetrospectiveState {
  switch (answer.state) {
    case 'archived':
      return 'archived'
    case 'unverified':
      return 'unverified'
    case 'none':
      return 'none'
    case 'disabled':
      return 'disabled'
    case 'unknown':
    case 'invalid':
      // Data wins over the sentence only when the two disagree: a row that
      // verified is an archive, not "nobody declared one". `invalid` (the caller
      // named no key) has no answer of its own in the view's vocabulary, so it
      // reads as the never-run state with the main process' reason sentence.
      if (rows.some((row) => row.state === 'ok')) {
        return 'archived'
      }
      return rows.length > 0 ? 'unverified' : 'unknown'
  }
}

/**
 * One verified answer -> the face's model. `ok` rows are the attempts; an
 * `unverified` row is one too, and keeps the identity and time it recorded.
 * Line order is the index's own (both lists are merged and sorted), so a retry
 * never appears above the attempt it followed.
 */
export function projectTaskWorkbenchRetrospective(
  answer: TaskWorkbenchRetrospectiveAnswer
): TaskWorkbenchRetrospectiveView {
  const rows = [...answer.reports, ...answer.unverified]
    .sort((left, right) => left.line - right.line)
    .map(projectRow)
  return {
    state: projectState(answer, rows),
    answer: answer.answer,
    rows,
    // Why `'null'`: the declaration exists but carried no reason text, and
    // dropping it would hide a declaration. The sentence matches the main
    // process' own `none (null)` rendering.
    noneReasons: answer.none.map((declaration) => declaration.reason ?? 'null'),
    skippedLines: answer.skipped.map((item) => item.line),
    tailIncomplete: answer.tailIncomplete
  }
}
