/**
 * Read-only retrospective report channel (task-workbench README §7.14, issue #123).
 *
 * `issue-retrospective` writes `<archive root>/retrospective-index.jsonl` plus one `report.json` /
 * `issue-facts.json` per attempt; nothing in the client could read them. This contract carries what
 * the main process read back, with the same four states `retrospective_index.reports` answers:
 * `archived` / `unverified` / `none` / `unknown`, and `disabled` when no archive root is configured.
 * "Not configured" and "nobody ever declared" must stay two different tokens (§7.14.3).
 */

export const TASK_WORKBENCH_RETROSPECTIVE_CHANNEL = 'taskWorkbench:retrospective'

/** JSON-safe value. The verified `report.json` is passed through verbatim, not re-typed here. */
export type RetrospectiveJson =
  | string
  | number
  | boolean
  | null
  | RetrospectiveJson[]
  | { [key: string]: RetrospectiveJson }

/**
 * `disabled` — no archive root configured (§7.14.2): 未启用, never `unknown`.
 * `invalid` — the request named nothing to look up; not an archive state either.
 */
export type RetrospectiveLookupState =
  | 'disabled'
  | 'invalid'
  | 'archived'
  | 'unverified'
  | 'none'
  | 'unknown'

/** A single index row: `ok` only when both files still read back at their recorded digests. */
export type RetrospectiveRowState = 'ok' | 'unreadable' | 'mismatch'

/** The `{name, sha256, bytes}` block an index row records for one file. */
export type RetrospectiveFileBlock = { name: string; sha256: string; bytes: number }

/** Recomputed from the verified document; a severity with no finding is absent, not 0. */
export type RetrospectiveFindingsSummary = { count: number; bySeverity: Record<string, number> }

/** `completeness` out of the verified document. `gaps: null` means the report carried no list. */
export type RetrospectiveCompletenessView = {
  verdict: string
  /** Copied verbatim: the entries are the facts' gap objects, so their count is the honest detail. */
  gaps: RetrospectiveJson[] | null
}

/**
 * What one append-only index row answers.
 *
 * `recorded*` fields repeat what the line claimed at registration time; they are the only facts an
 * `unreadable` / `mismatch` row can still show (the design keeps its recorded identity and time).
 * They are never used as evidence: `report` / `facts` digests are recomputed on every read, and the
 * `missing`-tolerant shape of `document` is why a mismatch publishes no report body at all.
 */
export type RetrospectiveReportRow = {
  /** 1-based line number in `retrospective-index.jsonl`; a corrupt line is named, never dropped. */
  line: number
  /** The report directory the row points at (absolute, deployment-private). */
  path: string | null
  attempt: string | null
  issue: number | null
  worktree: string | null
  generatedAt: string | null
  recordedAt: string | null
  recordedCompleteness: string | null
  recordedFindings: RetrospectiveFindingsSummary | null
  report: RetrospectiveFileBlock | null
  facts: RetrospectiveFileBlock | null
  state: RetrospectiveRowState
  /** Why this row is not `ok`: `report_missing`, `facts_sha256_mismatch`, ... */
  reasons: string[]
  /** Only on `ok` rows, read out of the verified document (so `gaps.length` is a measurement). */
  completeness: RetrospectiveCompletenessView | null
  /** Only on `ok` rows: counts recomputed from the verified document, not from the index line. */
  findings: RetrospectiveFindingsSummary | null
  /** Only on `ok` rows: the verified `report.json`, unmodified. */
  document: RetrospectiveJson | null
}

/** A `retrospective-none` declaration; the reason is echoed verbatim, never rewritten. */
export type RetrospectiveNoneDeclaration = {
  reason: string | null
  recordedAt: string | null
  line: number
}

/** An index line that could not be used, kept with its line number. */
export type RetrospectiveSkippedLine = { line: number; reason: string }

/**
 * The caller names an issue number and/or a worktree selector. The index stores no owner/repo for
 * the issue, so the number alone is the issue key — the same rule `retrospective_index._matches`
 * applies (a bare worktree path matches the stored `<repoId>::<path>` form).
 */
export type RetrospectiveQuery = { issue?: number; worktree?: string }

export type TaskWorkbenchRetrospectiveAnswer = {
  state: RetrospectiveLookupState
  /** Mirrors `retrospective_index.reports`' `answer` sentence, including its reason. */
  answer: string
  reports: RetrospectiveReportRow[]
  unverified: RetrospectiveReportRow[]
  none: RetrospectiveNoneDeclaration[]
  skipped: RetrospectiveSkippedLine[]
  tailIncomplete: boolean
}
