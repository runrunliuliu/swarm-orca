import type {
  PeerTrialActivityRecord,
  PeerTrialDiffSummary,
  PeerTrialEvaluation,
  PeerTrialMemberRow,
  PeerTrialSubmission,
  PeerTrialUsage
} from '../../../shared/peer-trial'
import type { WorkerListRowWire } from './runs-wire-types'
import { translate } from '@/i18n/i18n'

/**
 * Display-only projections for the full Overview (D7, design §3.5C).
 *
 * Every value shown here is read off the Runner's projection or the native fleet row it belongs to.
 * This module chooses words, joins by identity (`dispatchId`) and computes plot coordinates; it never
 * turns an absent fact into `0`, never rates a Worker, and never derives a candidate from a score.
 *
 * The words it chooses are resolved through the localization catalog (`components.runs.overview.*`)
 * at call time, so the same English fallback also carries the translator's target text.
 */

export type MemberTone = 'live' | 'pending' | 'stopped' | 'failed' | 'unknown'

export type MemberStateCode =
  | 'dispatched'
  | 'stopped'
  | 'start-failed'
  | 'unverifiable'
  | 'controller-running'
  | 'controller-prepared'
  | 'controller-quiescent'
  | 'controller-failed'
  | 'owner-unavailable'
  | 'not-started'
  | 'controller-phase'

/**
 * The member's state as the controller/dispatch reports it — never inferred from quiet output.
 *
 * The code is what the panel translates; the module's own display copy is resolved through the
 * localization catalog too, so no English sentence escapes the catalog.
 */
export function memberState(member: PeerTrialMemberRow): {
  tone: MemberTone
  code: MemberStateCode
  phase: string | null
} {
  const dispatch = member.dispatchState
  const phase = member.controllerPhase ?? null
  if (dispatch === 'started') {
    return { tone: 'live', code: 'dispatched', phase }
  }
  if (dispatch === 'stopped') {
    return { tone: 'stopped', code: 'stopped', phase }
  }
  if (dispatch === 'failed') {
    return { tone: 'failed', code: 'start-failed', phase }
  }
  if (dispatch === 'unverifiable' || dispatch === 'unknown') {
    return { tone: 'unknown', code: 'unverifiable', phase }
  }
  switch (phase) {
    case 'running':
      return { tone: 'live', code: 'controller-running', phase }
    case 'prepared':
      return { tone: 'pending', code: 'controller-prepared', phase }
    case 'quiescent':
      return { tone: 'pending', code: 'controller-quiescent', phase }
    case 'failed':
      return { tone: 'failed', code: 'controller-failed', phase }
    case 'owner_unavailable':
      return { tone: 'unknown', code: 'owner-unavailable', phase }
    case null:
      return { tone: 'unknown', code: 'not-started', phase }
    default:
      return { tone: 'pending', code: 'controller-phase', phase }
  }
}

/** The native fleet row for a member, joined on the dispatch id the projection recorded. */
export function workerForMember(
  member: PeerTrialMemberRow,
  workers: WorkerListRowWire[]
): WorkerListRowWire | null {
  if (!member.dispatchId) {
    return null
  }
  return workers.find((worker) => worker.dispatchId === member.dispatchId) ?? null
}

/** `+12 −3` style totals, with untracked files named separately rather than folded in. */
export function diffTotals(diff: PeerTrialDiffSummary): string {
  const fileCount =
    diff.filesChanged === 1
      ? translate('components.runs.overview.diffFileSingular', '{{value0}} file', {
          value0: diff.filesChanged
        })
      : translate('components.runs.overview.diffFilePlural', '{{value0}} files', {
          value0: diff.filesChanged
        })
  const parts = [fileCount, `+${diff.insertions}`, `−${diff.deletions}`]
  if (diff.untrackedFiles > 0) {
    parts.push(
      translate('components.runs.overview.diffUntracked', '{{value0}} untracked', {
        value0: diff.untrackedFiles
      })
    )
  }
  if (diff.binaryFiles > 0) {
    parts.push(
      translate('components.runs.overview.diffBinary', '{{value0}} binary', {
        value0: diff.binaryFiles
      })
    )
  }
  return parts.join(' · ')
}

export function diffFileLines(diff: PeerTrialDiffSummary, limit = 3): string[] {
  return diff.files.slice(0, limit).map((file) => {
    if (file.insertions === null || file.deletions === null) {
      return translate('components.runs.overview.diffFileBinary', '{{value0}} · binary', {
        value0: file.path
      })
    }
    return `${file.path} · +${file.insertions} −${file.deletions}`
  })
}

/**
 * Usage, as the capture recorded it. A pre-release snapshot is not final and a counter the record
 * did not carry is `unknown` — the Overview never prints `0` tokens for a missing reader.
 */
export function usageLabel(usage: PeerTrialUsage | null): string {
  if (!usage) {
    return translate('components.runs.overview.usageNotCaptured', 'usage not captured yet')
  }
  const coverage =
    usage.coverage === 'unknown'
      ? translate('components.runs.overview.usageCoverageUnknown', 'coverage unknown')
      : translate('components.runs.overview.usageCoverage', 'coverage {{value0}}', {
          value0: usage.coverage
        })
  const tokens =
    usage.tokens === null
      ? translate('components.runs.overview.usageTokensNotReported', 'tokens not reported')
      : translate('components.runs.overview.usageTokens', '{{value0}} tokens', {
          value0: usage.tokens
        })
  return `${tokens} · ${coverage} · ${translate('components.runs.overview.usagePreRelease', 'pre-release')}`
}

/** One activity line: the Runner's own event, with the member/slot it names. */
export function activitySubject(record: PeerTrialActivityRecord): string | null {
  if (record.memberId) {
    return record.memberId
  }
  return record.slotId
}

export function activityLabel(record: PeerTrialActivityRecord): string {
  const subject = activitySubject(record)
  const reason = record.reason ? ` · ${record.reason}` : ''
  return subject ? `${record.event} · ${subject}${reason}` : `${record.event}${reason}`
}

export function formatScore(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return translate('components.runs.overview.scoreUnknown', 'unknown')
  }
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
}

/** The submissions that can be plotted: a finished, finite public score at a known time. */
export type ScorePoint = {
  submissionId: string
  memberId: string
  score: number
  at: number
  x: number
  y: number
  eligible: boolean
}

export type ScoreSeries = {
  points: ScorePoint[]
  direction: 'minimize' | 'maximize'
  best: number | null
  worst: number | null
}

/**
 * Score over time, in the evaluator's own units. Points are ordered by finish time; the y axis is
 * normalised over the plotted range only, so a flat series is drawn as a line in the middle instead
 * of pretending to be a slope. `direction` says which end is *better*; the plot does not invert it.
 */
export function scoreSeries(evaluation: PeerTrialEvaluation | null): ScoreSeries {
  const direction = evaluation?.rule?.direction === 'minimize' ? 'minimize' : 'maximize'
  const timed: { row: PeerTrialSubmission & { score: number }; at: number }[] = []
  for (const row of evaluation?.submissions ?? []) {
    if (row.score === null || !Number.isFinite(row.score) || row.finishedAt === null) {
      continue
    }
    const at = Date.parse(row.finishedAt)
    if (Number.isFinite(at)) {
      timed.push({ row: { ...row, score: row.score }, at })
    }
  }
  timed.sort((left, right) => left.at - right.at)
  if (timed.length === 0) {
    return { points: [], direction, best: null, worst: null }
  }
  const scores = timed.map((entry) => entry.row.score)
  const best = direction === 'maximize' ? Math.max(...scores) : Math.min(...scores)
  const worst = direction === 'maximize' ? Math.min(...scores) : Math.max(...scores)
  const first = timed[0].at
  const span = timed.at(-1)!.at - first
  const high = Math.max(...scores)
  const low = Math.min(...scores)
  const points = timed.map((entry) => ({
    submissionId: entry.row.submissionId,
    memberId: entry.row.memberId,
    score: entry.row.score,
    at: entry.at,
    x: span === 0 ? 0.5 : (entry.at - first) / span,
    y: high === low ? 0.5 : (entry.row.score - low) / (high - low),
    eligible: entry.row.eligible
  }))
  return { points, direction, best, worst }
}

/** The frozen preselection, phrased as the fact it is. */
export function bestCandidateLabel(evaluation: PeerTrialEvaluation | null): string {
  const best = evaluation?.best
  if (!best) {
    return translate('components.runs.overview.bestNone', 'No eligible result yet')
  }
  const source =
    best.source === 'frozen_selection'
      ? translate('components.runs.overview.bestSourceFrozen', 'frozen selection')
      : translate('components.runs.overview.bestSourceRule', 'declared rule')
  return `${best.submissionId} · ${best.memberId} · ${formatScore(best.score)} · ${source}`
}

export function submissionOutcomeLabel(row: PeerTrialSubmission): string {
  if (row.late) {
    return `${row.outcome ?? row.state} · ${translate(
      'components.runs.overview.outcomeAfterCutoff',
      'after cutoff'
    )}`
  }
  if (!row.eligible) {
    return `${row.outcome ?? row.state} · ${translate(
      'components.runs.overview.outcomeIneligible',
      'ineligible'
    )}`
  }
  return row.outcome ?? row.state
}
