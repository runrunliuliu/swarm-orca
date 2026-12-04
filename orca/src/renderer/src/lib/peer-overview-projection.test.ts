import { describe, expect, it } from 'vitest'
import type {
  PeerTrialEvaluation,
  PeerTrialMemberRow,
  PeerTrialSubmission
} from '../../../shared/peer-trial'
import en from '@/i18n/locales/en.json'
import type { WorkerListRowWire } from './runs-wire-types'
import {
  activityLabel,
  bestCandidateLabel,
  diffFileLines,
  diffTotals,
  formatScore,
  memberState,
  scoreSeries,
  submissionOutcomeLabel,
  usageLabel,
  workerForMember
} from './peer-overview-projection'

/**
 * D-level coverage of the Overview's display projections (D7).
 *
 * The rules under test are the ones the design repeats: the join is by dispatch identity, an absent
 * counter is not `0`, a single score is not a trend, and a member the Runner has not reached is
 * described as unknown rather than guessed.
 */

const EMPTY_MEMBER: PeerTrialMemberRow = {
  memberId: 'peer-1',
  group: 'team-a',
  order: 0,
  slotId: null,
  runId: null,
  dispatchId: null,
  dispatchState: null,
  launch: null,
  controllerTerminal: null,
  controllerPhase: null,
  worktree: null,
  worktreeSelector: null,
  head: null,
  diffSha256: null,
  diff: null,
  usage: null,
  release: null,
  gaps: []
}

function member(overrides: Partial<PeerTrialMemberRow> = {}): PeerTrialMemberRow {
  return { ...EMPTY_MEMBER, ...overrides }
}

function worker(overrides: Partial<WorkerListRowWire> = {}): WorkerListRowWire {
  return {
    dispatchId: 'dispatch-1',
    taskId: 'task-1',
    runId: 'run-1',
    workerState: 'running',
    dispatchStatus: 'dispatched',
    agentTerminalHandle: 'term-1',
    terminalState: 'active',
    resource: null,
    projection: {
      id: 'dispatch-1',
      dispatchId: 'dispatch-1',
      taskId: 'task-1',
      runId: 'run-1',
      role: 'worker',
      parent: null,
      provider: null,
      host: { kind: 'local', id: 'local' },
      workspace: null,
      stage: { worker: 'running', dispatch: 'dispatched', detail: null, activity: 'working' },
      outcome: 'in_progress',
      liveness: { verdict: 'live', observedAt: 1, source: 'agent_status' },
      evidence: { durable: true, liveStatus: 'fresh', lastObservedAt: 1 },
      resource: { state: 'absent', reason: 'not_materialized' },
      nextAction: { kind: 'none', argv: [] },
      attention: { categories: [], requiresAction: false }
    },
    ...overrides
  }
}

function submission(overrides: Partial<PeerTrialSubmission> = {}): PeerTrialSubmission {
  return {
    submissionId: 'sub-1',
    memberId: 'peer-1',
    requestId: 'req-1',
    state: 'finished',
    acceptedAt: '2026-01-01T00:10:00.000Z',
    finishedAt: '2026-01-01T00:11:00.000Z',
    outcome: 'valid',
    score: 1.5,
    reason: null,
    candidateSha256: 'a'.repeat(64),
    eligible: true,
    late: false,
    ...overrides
  }
}

function evaluation(overrides: Partial<PeerTrialEvaluation> = {}): PeerTrialEvaluation {
  return {
    configured: true,
    source: 'runner_projection',
    observedAt: '2026-01-01T00:12:00.000Z',
    adapter: { adapter: 'mls-bench', version: 1, configSha256: 'b'.repeat(64) },
    rule: { direction: 'maximize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
    submissions: [submission()],
    counts: { submissions: 1, finished: 1, eligible: 1 },
    best: {
      submissionId: 'sub-1',
      memberId: 'peer-1',
      score: 1.5,
      source: 'declared_rule'
    },
    perMember: [
      {
        memberId: 'peer-1',
        submissionId: 'sub-1',
        score: 1.5,
        acceptedAt: '2026-01-01T00:10:00.000Z',
        finishedAt: '2026-01-01T00:11:00.000Z'
      }
    ],
    selection: null,
    hidden: { recorded: false },
    gaps: [],
    ...overrides
  }
}

describe('memberState', () => {
  it('reports the dispatch fact the controller recorded', () => {
    expect(memberState(member({ dispatchState: 'started' })).tone).toBe('live')
    expect(memberState(member({ dispatchState: 'stopped' })).tone).toBe('stopped')
    expect(memberState(member({ dispatchState: 'failed' })).tone).toBe('failed')
    expect(memberState(member({ dispatchState: 'unverifiable' })).tone).toBe('unknown')
  })

  it('never calls an unreached member done', () => {
    expect(memberState(member())).toEqual({ tone: 'unknown', code: 'not-started', phase: null })
  })

  it('falls back to the controller phase when the dispatch is not reported', () => {
    expect(memberState(member({ controllerPhase: 'running' }))).toEqual({
      tone: 'live',
      code: 'controller-running',
      phase: 'running'
    })
    expect(memberState(member({ controllerPhase: 'owner_unavailable' })).code).toBe(
      'owner-unavailable'
    )
    expect(memberState(member({ controllerPhase: 'failed' })).code).toBe('controller-failed')
    expect(memberState(member({ controllerPhase: 'draining' }))).toEqual({
      tone: 'pending',
      code: 'controller-phase',
      phase: 'draining'
    })
  })
})

describe('workerForMember', () => {
  it('joins on the dispatch id, not on order or timing', () => {
    expect(workerForMember(member({ dispatchId: 'dispatch-1' }), [worker()])?.dispatchId).toBe(
      'dispatch-1'
    )
    expect(workerForMember(member({ dispatchId: 'dispatch-9' }), [worker()])).toBeNull()
    // No dispatch on the row means no join at all — a member is not matched by position.
    expect(workerForMember(member(), [worker()])).toBeNull()
  })
})

describe('diff and usage copy', () => {
  it('names totals, untracked and binary files apart', () => {
    const diff = {
      source: 'git' as const,
      observedAt: null,
      filesChanged: 3,
      trackedFiles: 2,
      untrackedFiles: 1,
      insertions: 12,
      deletions: 3,
      binaryFiles: 1,
      files: [
        { path: 'src/kernel.py', insertions: 12, deletions: 3 },
        { path: 'assets/blob.bin', insertions: null, deletions: null }
      ],
      truncated: false
    }
    expect(diffTotals(diff)).toBe('3 files · +12 · −3 · 1 untracked · 1 binary')
    expect(diffFileLines(diff)).toEqual(['src/kernel.py · +12 −3', 'assets/blob.bin · binary'])
  })

  it('never turns a missing usage counter into zero', () => {
    expect(usageLabel(null)).toBe('usage not captured yet')
    expect(
      usageLabel({
        final: false,
        coverage: 'unknown',
        state: 'unavailable',
        tokens: null,
        source: 'worker_usage_preserve',
        observedAt: null,
        gaps: ['usage_source_unavailable']
      })
    ).toBe('tokens not reported · coverage unknown · pre-release')
    expect(
      usageLabel({
        final: false,
        coverage: 'partial',
        state: 'preserved_partial',
        tokens: 1200,
        source: 'worker_usage_preserve',
        observedAt: null,
        gaps: []
      })
    ).toBe('1200 tokens · coverage partial · pre-release')
  })

  it('declares every display phrase it builds in the English catalog', () => {
    // The module resolves its own words through `translate('components.runs.overview.*', fallback)`.
    // Pin the catalog entries so a phrase cannot silently revert to hard-coded English that no
    // translator ever sees.
    const overview = (en as { components: { runs: { overview: Record<string, unknown> } } })
      .components.runs.overview
    const expected: Record<string, string> = {
      bestNone: 'No eligible result yet',
      bestSourceFrozen: 'frozen selection',
      bestSourceRule: 'declared rule',
      diffBinary: '{{value0}} binary',
      diffFileBinary: '{{value0}} · binary',
      diffFilePlural: '{{value0}} files',
      diffFileSingular: '{{value0}} file',
      diffUntracked: '{{value0}} untracked',
      outcomeAfterCutoff: 'after cutoff',
      outcomeIneligible: 'ineligible',
      scoreUnknown: 'unknown',
      usageCoverage: 'coverage {{value0}}',
      usageCoverageUnknown: 'coverage unknown',
      usageNotCaptured: 'usage not captured yet',
      usagePreRelease: 'pre-release',
      usageTokens: '{{value0}} tokens',
      usageTokensNotReported: 'tokens not reported'
    }
    for (const [key, value] of Object.entries(expected)) {
      expect(overview[key], key).toBe(value)
    }
  })
})

describe('scoreSeries', () => {
  it('orders points by finish time and marks eligibility', () => {
    const series = scoreSeries(
      evaluation({
        submissions: [
          submission({ submissionId: 'sub-2', score: 3, finishedAt: '2026-01-01T00:20:00.000Z' }),
          submission({ submissionId: 'sub-1', score: 1, finishedAt: '2026-01-01T00:10:00.000Z' }),
          submission({
            submissionId: 'sub-3',
            score: 5,
            eligible: false,
            finishedAt: '2026-01-01T00:30:00.000Z'
          })
        ]
      })
    )
    expect(series.points.map((point) => point.submissionId)).toEqual(['sub-1', 'sub-2', 'sub-3'])
    expect(series.points[0]).toMatchObject({ x: 0, y: 0, eligible: true })
    expect(series.best).toBe(5)
    expect(series.worst).toBe(1)
  })

  it('draws a flat series in the middle instead of inventing a slope', () => {
    const series = scoreSeries(
      evaluation({
        submissions: [
          submission({ submissionId: 'sub-1', score: 2, finishedAt: '2026-01-01T00:10:00.000Z' }),
          submission({ submissionId: 'sub-2', score: 2, finishedAt: '2026-01-01T00:20:00.000Z' })
        ]
      })
    )
    expect(series.points.map((point) => point.y)).toEqual([0.5, 0.5])
  })

  it('drops rows without a finite public score or a finish time', () => {
    const series = scoreSeries(
      evaluation({
        submissions: [
          submission({ submissionId: 'sub-1', score: null, outcome: 'invalid', eligible: false }),
          submission({ submissionId: 'sub-2', finishedAt: null }),
          submission({ submissionId: 'sub-3', score: 1 })
        ]
      })
    )
    expect(series.points.map((point) => point.submissionId)).toEqual(['sub-3'])
  })

  it('reads the evaluator direction and reports no series for an absent projection', () => {
    expect(scoreSeries(null).points).toEqual([])
    expect(
      scoreSeries(evaluation({ rule: { direction: 'minimize', tieBreak: [] } })).direction
    ).toBe('minimize')
  })
})

describe('labels', () => {
  it('phrases the preselection as the fact it is', () => {
    expect(bestCandidateLabel(null)).toBe('No eligible result yet')
    expect(bestCandidateLabel(evaluation())).toBe('sub-1 · peer-1 · 1.5 · declared rule')
    expect(
      bestCandidateLabel(
        evaluation({
          best: {
            submissionId: 'sub-1',
            memberId: 'peer-1',
            score: 1.5,
            source: 'frozen_selection'
          }
        })
      )
    ).toContain('frozen selection')
  })

  it('says why a result is not eligible', () => {
    expect(submissionOutcomeLabel(submission())).toBe('valid')
    expect(submissionOutcomeLabel(submission({ late: true }))).toBe('valid · after cutoff')
    expect(submissionOutcomeLabel(submission({ eligible: false, outcome: 'invalid' }))).toBe(
      'invalid · ineligible'
    )
  })

  it('formats scores without inventing precision or hiding an unknown', () => {
    expect(formatScore(null)).toBe('unknown')
    expect(formatScore(2)).toBe('2')
    expect(formatScore(1.23456)).toBe('1.235')
    expect(formatScore(0.5)).toBe('0.5')
  })

  it('describes an activity record by its own subject', () => {
    expect(
      activityLabel({
        seq: 4,
        observedAt: null,
        state: 'running',
        event: 'worker_started',
        memberId: 'peer-2',
        slotId: 'slot-00',
        reason: null
      })
    ).toBe('worker_started · peer-2')
    expect(
      activityLabel({
        seq: 5,
        observedAt: null,
        state: 'running',
        event: 'group_skipped',
        memberId: null,
        slotId: 'slot-01',
        reason: 'grant_unavailable'
      })
    ).toBe('group_skipped · slot-01 · grant_unavailable')
  })
})
