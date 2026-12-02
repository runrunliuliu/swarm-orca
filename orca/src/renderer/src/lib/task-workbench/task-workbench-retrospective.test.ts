import { describe, expect, it } from 'vitest'
import { projectTaskWorkbenchRetrospective } from './task-workbench-retrospective'
import type {
  RetrospectiveJson,
  RetrospectiveReportRow,
  TaskWorkbenchRetrospectiveAnswer
} from '../../../../shared/task-workbench-retrospective-types'

/**
 * The retrospective face's projection (README §7.14.3–§7.14.4, issue #124).
 *
 * Every fixture here is synthetic and every expectation is a literal: no host
 * names, no real archive paths. What this file pins is the *absence* rules the
 * design keeps repeating — an unknown figure is not `0`, an unverified row keeps
 * its recorded identity but publishes no document, and a `coverage` / `authority`
 * cost has `impact` + `basis` and no seconds at all.
 */

const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const PREFIX_A = '0123456789ab0123456789ab0123456789ab0123456789ab0123456789ab0123'

function finding(overrides: Record<string, RetrospectiveJson> = {}): RetrospectiveJson {
  return {
    id: 'F-01',
    dimension: 'system_defect',
    category: 'observability_gap',
    severity: 'high',
    title: 'bare sync stalls the read-back check',
    root_cause: 'the brief asked for a read-back without forbidding a global sync',
    measured_waste: { turns: 3, wall_seconds: 240, source: 'facts' },
    proposal: {
      target_path: 'swarm/AGENTS.md',
      change_summary: 'say read-back is read-only',
      verification_metric: 'bare sync calls: 0'
    },
    evidence_pointers: [
      {
        agent: 'pi',
        session_id: 'S-1',
        path: '/fixtures/transcripts/s-1.jsonl',
        sha256: DIGEST_A,
        line_start: 2,
        line_end: 4,
        prefix_sha256: PREFIX_A
      }
    ],
    ...overrides
  }
}

function document(overrides: Record<string, RetrospectiveJson> = {}): RetrospectiveJson {
  return {
    schema_version: 1,
    issue: '#124',
    generated_at: '2026-12-01T06:00:00Z',
    completeness: { verdict: 'partial', gaps: [{ gap: 'a' }, { gap: 'b' }] },
    findings: [],
    not_applied: true,
    ...overrides
  }
}

/** A report that carried no `findings` key at all: the count is unknown, not 0. */
const DOCUMENT_WITHOUT_FINDINGS: RetrospectiveJson = {
  schema_version: 1,
  issue: '#124',
  generated_at: '2026-12-01T06:00:00Z',
  completeness: { verdict: 'partial', gaps: [{ gap: 'a' }] },
  not_applied: true
}

function okRow(overrides: Partial<RetrospectiveReportRow> = {}): RetrospectiveReportRow {
  return {
    line: 1,
    path: '/fixtures/archive/retrospective/issue-124',
    attempt: 'attempt-1',
    issue: 124,
    worktree: 'repo::/fixtures/wt',
    generatedAt: '2026-12-01T06:00:00Z',
    recordedAt: '2026-12-01T06:01:00Z',
    recordedCompleteness: 'partial',
    recordedFindings: { count: 0, bySeverity: {} },
    report: { name: 'report.json', sha256: DIGEST_A, bytes: 10 },
    facts: { name: 'issue-facts.json', sha256: DIGEST_B, bytes: 5 },
    state: 'ok',
    reasons: [],
    completeness: { verdict: 'partial', gaps: [{ gap: 'a' }, { gap: 'b' }] },
    findings: { count: 0, bySeverity: {} },
    document: document(),
    ...overrides
  }
}

function answer(
  overrides: Partial<TaskWorkbenchRetrospectiveAnswer> = {}
): TaskWorkbenchRetrospectiveAnswer {
  return {
    state: 'unknown',
    answer: 'unknown (no retrospective report registered for issue #124)',
    reports: [],
    unverified: [],
    none: [],
    skipped: [],
    tailIncomplete: false,
    ...overrides
  }
}

describe('archived: verified attempts', () => {
  it('projects one row per index line, in line order, not in answer order', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        answer: 'archived: 2 report(s) for issue #124',
        reports: [
          okRow({ line: 7, attempt: 'attempt-2', generatedAt: '2026-12-02T06:00:00Z' }),
          okRow({ line: 3, attempt: 'attempt-1' })
        ]
      })
    )

    expect(view.state).toBe('archived')
    expect(view.answer).toBe('archived: 2 report(s) for issue #124')
    expect(view.rows.map((row) => row.key)).toEqual(['line:3', 'line:7'])
    expect(view.rows.map((row) => row.attempt)).toEqual(['attempt-1', 'attempt-2'])
    expect(view.rows.every((row) => row.state === 'ok')).toBe(true)
  })

  it('carries verdict, finding count and the partial gap count as measured values', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        reports: [
          okRow({
            findings: { count: 2, bySeverity: { high: 1, medium: 1 } },
            document: document({
              findings: [
                finding(),
                finding({
                  severity: 'medium',
                  measured_waste: {
                    kind: 'coverage',
                    impact: 'exit codes are absent',
                    basis: 'method §4'
                  }
                })
              ]
            })
          })
        ]
      })
    )

    const [row] = view.rows
    expect(row.verdict).toBe('partial')
    expect(row.findingsCount).toBe(2)
    expect(row.gapsCount).toBe(2)
    expect(row.generatedAt).toBe('2026-12-01T06:00:00Z')
    expect(row.recordedAt).toBe('2026-12-01T06:01:00Z')
  })

  it('keeps the highest severity by rank, not by declaration order', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        reports: [
          okRow({
            document: document({
              findings: [
                finding({ severity: 'low' }),
                finding({ severity: 'critical' }),
                finding({ severity: 'high' })
              ]
            })
          })
        ]
      })
    )

    expect(view.rows[0].highestSeverity).toBe('critical')
  })

  it('reports no highest severity when no finding exists (which is not a severity)', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({ state: 'archived', reports: [okRow({ document: document({ findings: [] }) })] })
    )

    expect(view.rows[0].highestSeverity).toBeNull()
    expect(view.rows[0].findingsCount).toBe(0)
    expect(view.rows[0].findings).toEqual([])
  })

  it('keeps a missing gaps list as null instead of 0 gaps', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        reports: [
          okRow({ completeness: { verdict: 'complete', gaps: null }, document: document() })
        ]
      })
    )

    expect(view.rows[0].verdict).toBe('complete')
    expect(view.rows[0].gapsCount).toBeNull()
    // No list is not "an empty list": there is no gap text to print either.
    expect(view.rows[0].gaps).toEqual([])
  })

  it('prints each gap verbatim: kind, detail and the scalar fields beside them', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        reports: [
          okRow({
            completeness: {
              verdict: 'partial',
              gaps: [
                { kind: 'git_activity_outside_sessions', detail: 'two commits outside a session' },
                { kind: 'malformed_line', line: 12 },
                { detail: 'detail only' },
                { unexpected: { nested: true } },
                'a bare string gap'
              ]
            },
            document: document()
          })
        ]
      })
    )

    // An entry that states nothing print-able is dropped instead of rendered
    // blank; the count above it still reports the list's measured length.
    expect(view.rows[0].gaps).toEqual([
      'git_activity_outside_sessions · two commits outside a session',
      'malformed_line · line=12',
      'detail only',
      'a bare string gap'
    ])
    expect(view.rows[0].gapsCount).toBe(5)
  })

  it('keeps a missing finding count as null', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        reports: [okRow({ findings: null, document: DOCUMENT_WITHOUT_FINDINGS })]
      })
    )

    expect(view.rows[0].findingsCount).toBeNull()
    expect(view.rows[0].findings).toEqual([])
  })
})

describe('findings: the closed field set', () => {
  it('maps the printable fields and formats one evidence pointer line', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        reports: [okRow({ document: document({ findings: [finding()] }) })]
      })
    )

    expect(view.rows[0].findings).toEqual([
      {
        severity: 'high',
        dimension: 'system_defect',
        category: 'observability_gap',
        title: 'bare sync stalls the read-back check',
        rootCause: 'the brief asked for a read-back without forbidding a global sync',
        waste: { kind: 'time', turns: 3, wallSeconds: 240 },
        proposal: {
          targetPath: 'swarm/AGENTS.md',
          changeSummary: 'say read-back is read-only',
          verificationMetric: 'bare sync calls: 0'
        },
        evidencePointers: ['pi · S-1 · 2–4 · 0123456789ab']
      }
    ])
  })

  it('keeps an absent timed figure null rather than 0 seconds', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        reports: [
          okRow({ document: document({ findings: [finding({ measured_waste: { turns: 2 } })] }) })
        ]
      })
    )

    expect(view.rows[0].findings[0].waste).toEqual({ kind: 'time', turns: 2, wallSeconds: null })
  })

  it('turns coverage and authority costs into impact + basis with no seconds at all', () => {
    for (const kind of ['coverage', 'authority']) {
      const view = projectTaskWorkbenchRetrospective(
        answer({
          state: 'archived',
          reports: [
            okRow({
              document: document({
                findings: [
                  finding({
                    measured_waste: { kind, impact: `${kind} impact`, basis: 'method.md §4' }
                  })
                ]
              })
            })
          ]
        })
      )

      const waste = view.rows[0].findings[0].waste
      expect(waste).toEqual({ kind: 'impact', impact: `${kind} impact`, basis: 'method.md §4' })
      expect(waste).not.toHaveProperty('turns')
      expect(waste).not.toHaveProperty('wallSeconds')
    }
  })

  it('keeps no measured_waste as null instead of a fabricated zero cost', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        reports: [
          okRow({
            document: document({
              findings: [finding({ measured_waste: null, proposal: null })]
            })
          })
        ]
      })
    )

    expect(view.rows[0].findings[0].waste).toBeNull()
    expect(view.rows[0].findings[0].proposal).toBeNull()
  })

  it('drops a pointer that cannot state its own agent, session or range', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'archived',
        reports: [
          okRow({
            document: document({
              findings: [
                finding({
                  evidence_pointers: [
                    { agent: 'pi', session_id: 'S-2', line_start: 1, line_end: 2 },
                    { agent: 'pi', session_id: '', line_start: 1, line_end: 2 }
                  ]
                })
              ]
            })
          })
        ]
      })
    )

    expect(view.rows[0].findings[0].evidencePointers).toEqual(['pi · S-2 · 1–2'])
  })
})

describe('unverified: rows kept, document refused', () => {
  it('keeps both unreadable and mismatch rows with their recorded identity and no counts', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'unverified',
        answer: 'unverified (report_missing)',
        unverified: [
          okRow({
            line: 2,
            state: 'unreadable',
            reasons: ['report_missing'],
            findings: null,
            completeness: null,
            document: null
          }),
          okRow({
            line: 5,
            state: 'mismatch',
            reasons: ['report_sha256_mismatch'],
            findings: null,
            completeness: null,
            document: null
          })
        ]
      })
    )

    expect(view.state).toBe('unverified')
    expect(view.rows.map((row) => row.state)).toEqual(['unreadable', 'mismatch'])
    expect(view.rows.map((row) => row.reasons)).toEqual([
      ['report_missing'],
      ['report_sha256_mismatch']
    ])
    for (const row of view.rows) {
      expect(row.verdict).toBeNull()
      expect(row.findingsCount).toBeNull()
      expect(row.gapsCount).toBeNull()
      expect(row.gaps).toEqual([])
      expect(row.highestSeverity).toBeNull()
      expect(row.findings).toEqual([])
      expect(row.recordedAt).toBe('2026-12-01T06:01:00Z')
      expect(row.attempt).toBe('attempt-1')
    }
  })

  it('never reads a changed document as the report it used to be', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'unverified',
        unverified: [
          okRow({
            state: 'mismatch',
            reasons: ['report_sha256_mismatch'],
            document: document({ findings: [finding()] }),
            findings: { count: 1, bySeverity: { high: 1 } }
          })
        ]
      })
    )

    expect(view.rows[0].state).toBe('mismatch')
    expect(view.rows[0].findings).toEqual([])
    expect(view.rows[0].findingsCount).toBeNull()
    expect(view.rows[0].verdict).toBeNull()
    // A mismatch row publishes no gap text either: the stored document is not the
    // report's current bytes, so nothing may be read out of it.
    expect(view.rows[0].gaps).toEqual([])
  })

  it('states unverified even when it also has a verified row, and keeps both', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'unverified',
        reports: [okRow({ line: 1 })],
        unverified: [
          okRow({ line: 2, state: 'mismatch', document: null, completeness: null, findings: null })
        ]
      })
    )

    expect(view.state).toBe('unverified')
    expect(view.rows.map((row) => row.key)).toEqual(['line:1', 'line:2'])
  })
})

describe('none, disabled and unknown stay three different tokens', () => {
  it('keeps an explicit none declaration verbatim', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'none',
        answer: 'none (single-mode run: no session windows)',
        none: [
          {
            reason: 'single-mode run: no session windows',
            recordedAt: '2026-12-01T06:02:00Z',
            line: 4
          }
        ]
      })
    )

    expect(view.state).toBe('none')
    expect(view.noneReasons).toEqual(['single-mode run: no session windows'])
    expect(view.answer).toBe('none (single-mode run: no session windows)')
    expect(view.rows).toEqual([])
  })

  it('keeps a declaration that carried no reason instead of dropping it', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({ state: 'none', none: [{ reason: null, recordedAt: null, line: 9 }] })
    )

    expect(view.noneReasons).toEqual(['null'])
  })

  it('answers disabled without inventing rows', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'disabled',
        answer: 'archive root not configured (ORCA_RETROSPECTIVE_ARCHIVE_ROOT)'
      })
    )

    expect(view.state).toBe('disabled')
    expect(view.rows).toEqual([])
    expect(view.noneReasons).toEqual([])
  })

  it('answers unknown when nobody ever declared a report', () => {
    const view = projectTaskWorkbenchRetrospective(answer())

    expect(view.state).toBe('unknown')
    expect(view.rows).toEqual([])
    expect(view.noneReasons).toEqual([])
    expect(view.skippedLines).toEqual([])
    expect(view.tailIncomplete).toBe(false)
  })

  it('reads a query that named nothing as the never-run state, keeping the reason', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'invalid',
        answer: 'a retrospective query needs an issue number or a worktree selector'
      })
    )

    expect(view.state).toBe('unknown')
    expect(view.answer).toBe('a retrospective query needs an issue number or a worktree selector')
  })
})

describe('index damage is named, never dropped', () => {
  it('keeps the line numbers of lines the index could not parse', () => {
    const view = projectTaskWorkbenchRetrospective(
      answer({
        state: 'unverified',
        answer: 'unverified (skipped index line(s) 4 (bad_json), 9 (bad_json))',
        skipped: [
          { line: 4, reason: 'bad_json' },
          { line: 9, reason: 'bad_json' }
        ],
        tailIncomplete: true
      })
    )

    expect(view.skippedLines).toEqual([4, 9])
    expect(view.tailIncomplete).toBe(true)
    expect(view.state).toBe('unverified')
    expect(view.rows).toEqual([])
  })
})
