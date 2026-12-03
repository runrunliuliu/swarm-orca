import type {
  PeerTrialActivityRecord,
  PeerTrialDiffSummary,
  PeerTrialEvaluation,
  PeerTrialMemberRow,
  PeerTrialSubmission,
  PeerTrialUsage
} from '../../../shared/peer-trial'
import type { WorkerListRowWire } from './runs-wire-types'

/**
 * Display-only projections for the full Overview (D7, design §3.5C).
 *
 * Every value shown here is read off the Runner's projection or the native fleet row it belongs to.
 * This module chooses words, joins by identity (`dispatchId`) and computes plot coordinates; it never
 * turns an absent fact into `0`, never rates a Worker, and never derives a candidate from a score.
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
 * The code is what the panel translates; this module holds no user-facing copy, so every sentence
 * the Overview shows goes through the localization catalog at its call site.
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
  const parts = [
    `${diff.filesChanged} file${diff.filesChanged === 1 ? '' : 's'}`,
    `+${diff.insertions}`,
    `−${diff.deletions}`
  ]
  if (diff.untrackedFiles > 0) {
    parts.push(`${diff.untrackedFiles} untracked`)
  }
  if (diff.binaryFiles > 0) {
    parts.push(`${diff.binaryFiles} binary`)
  }
  return parts.join(' · ')
}

export function diffFileLines(diff: PeerTrialDiffSummary, limit = 3): string[] {
  return diff.files.slice(0, limit).map((file) => {
    if (file.insertions === null || file.deletions === null) {
      return `${file.path} · binary`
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
    return 'usage not captured yet'
  }
  const coverage = usage.coverage === 'unknown' ? 'coverage unknown' : `coverage ${usage.coverage}`
  const tokens = usage.tokens === null ? 'tokens not reported' : `${usage.tokens} tokens`
  return `${tokens} · ${coverage} · pre-release`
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
    return 'unknown'
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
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
    return 'No eligible result yet'
  }
  const source = best.source === 'frozen_selection' ? 'frozen selection' : 'declared rule'
  return `${best.submissionId} · ${best.memberId} · ${formatScore(best.score)} · ${source}`
}

export function submissionOutcomeLabel(row: PeerTrialSubmission): string {
  if (row.late) {
    return `${row.outcome ?? row.state} · after cutoff`
  }
  if (!row.eligible) {
    return `${row.outcome ?? row.state} · ineligible`
  }
  return row.outcome ?? row.state
}
