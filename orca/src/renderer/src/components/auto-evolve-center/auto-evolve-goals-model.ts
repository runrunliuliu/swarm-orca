import type {
  AutoEvolveGoal,
  AutoEvolveGoalPriority,
  AutoEvolveGoalRankRow,
  AutoEvolveGoalsComparison,
  AutoEvolveGoalsProject,
  AutoEvolveGoalsStats
} from '../../../../shared/auto-evolve-center-types'
import { formatCenterDuration } from './auto-evolve-center-model'

/** How many admitted candidates each configured goal matched in the latest
 *  comparison — drives the "命中 N 候选" column of the goals panel. */
export function goalHitCounts(
  comparison: AutoEvolveGoalsComparison | null
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of comparison?.ranking ?? []) {
    if (!row.admitted) {
      continue
    }
    for (const goal of row.matchedGoals) {
      counts.set(goal.id, (counts.get(goal.id) ?? 0) + 1)
    }
  }
  return counts
}

export function goalPriorityPillClass(priority: AutoEvolveGoalPriority): string {
  if (priority === 'P0' || priority === 'P1') {
    return 'ae-pill--success'
  }
  if (priority === 'P2') {
    return 'ae-pill--info'
  }
  return 'ae-pill--neutral'
}

/** `goals.v3`; a missing version (pre-goals ledger bucket) renders as a dash. */
export function goalVersionLabel(version: number | null | undefined): string {
  return version === null || version === undefined ? '—' : `goals.v${version}`
}

/** Project display name: the resolved `owner/repo` label, else a short repo id. */
export function goalsProjectLabel(project: AutoEvolveGoalsProject): string {
  if (project.project) {
    return project.project
  }
  const repo = project.repo.replace(/^id:/, '')
  return repo.length > 24 ? `${repo.slice(0, 12)}…` : repo
}

/** Percent with one decimal; `null` means the backend recorded it as unknown
 *  and must render as unknown, never as 0%. */
export function formatGoalRate(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`
}

export function formatGoalDurationMs(ms: number | null): string {
  return ms === null ? '—' : formatCenterDuration(ms)
}

/** The stats row for the currently configured version, if any. */
export function statsForCurrentVersion(
  stats: AutoEvolveGoalsStats | null,
  version: number | null | undefined
): AutoEvolveGoalsStats['stats'][number] | null {
  if (!stats || version === null || version === undefined) {
    return null
  }
  return stats.stats.find((row) => row.version === version) ?? null
}

/** AE-G4 goals lifecycle mode for one project. `authoritative-fallback` is
 *  the authoritative version whose latest round did not use the agent order:
 *  `rankingSource: 'baseline_fallback'`, or a pre-invocation skip to the
 *  baseline (`rankingSource: 'baseline'` with a named reason such as
 *  `too_many_active_goals`). A missing comparison or ranking fields on an
 *  older snapshot never crashes the derivation. */
export type AutoEvolveGoalsMode =
  | 'unconfigured'
  | 'invalid'
  | 'observe'
  | 'authoritative'
  | 'authoritative-fallback'

/** Whether an authoritative round fell back to the rule baseline. A plain
 *  `baseline` source without a reason is the normal deterministic order (old
 *  snapshots, judge unconfigured) and stays the plain authoritative mode. */
export function authoritativeFallback(
  comparison: AutoEvolveGoalsComparison | null | undefined
): boolean {
  if (!comparison) {
    return false
  }
  if (comparison.rankingSource === 'baseline_fallback') {
    return true
  }
  return comparison.rankingSource === 'baseline' && Boolean(comparison.rankingReason)
}

export function goalsMode(project: AutoEvolveGoalsProject): AutoEvolveGoalsMode {
  const status = project.comparison?.status ?? project.status
  if (status === 'invalid') {
    return 'invalid'
  }
  if (status === 'unconfigured' || status === 'empty' || !project.current) {
    return 'unconfigured'
  }
  if (project.current.authoritative !== true) {
    return 'observe'
  }
  if (authoritativeFallback(project.comparison)) {
    return 'authoritative-fallback'
  }
  return 'authoritative'
}

export function goalsModePillClass(mode: AutoEvolveGoalsMode): string {
  switch (mode) {
    case 'invalid':
      return 'ae-pill--danger'
    case 'authoritative-fallback':
      return 'ae-pill--warning'
    case 'authoritative':
      return 'ae-pill--success'
    case 'observe':
      return 'ae-pill--info'
    default:
      return 'ae-pill--neutral'
  }
}

/** Human-readable degradation reason for a non-agent ranking source; the raw
 *  rank-stage code is kept as the fallback so nothing is silently dropped. */
export function rankingFallbackReason(reason: string | null | undefined): string {
  const code = (reason ?? '').toLowerCase()
  if (!code) {
    return 'no ranking annotation'
  }
  if (code.includes('timeout')) {
    return 'judge timed out'
  }
  if (code.includes('snapshot_invalid')) {
    return 'snapshot invalid for ranking'
  }
  if (code.includes('goals_version_invalid')) {
    return 'goals version invalid'
  }
  if (code.includes('invalid_output') || code.includes('invalid')) {
    return 'judge returned invalid output'
  }
  if (code.includes('unconfigured')) {
    return 'judge/goals not configured'
  }
  if (code.includes('budget_exhausted')) {
    return 'judge round budget exhausted'
  }
  if (code.includes('too_many_active_goals')) {
    return 'too many active goals'
  }
  if (code.includes('no_eligible')) {
    return 'no eligible candidates'
  }
  if (
    code.includes('unavailable') ||
    code.includes('exit_failed') ||
    code.includes('command_invalid') ||
    code.includes('judge_failed')
  ) {
    return 'judge unavailable'
  }
  return reason ?? ''
}

/** Goals versions stamped on the agent relevance judgements behind a row's
 *  `agent:*` matches; null entries are legacy annotations with no version. */
export function agentJudgementVersions(row: AutoEvolveGoalRankRow): (number | null)[] {
  const versions: (number | null)[] = []
  for (const goal of row.matchedGoals) {
    if (goal.via.some((term) => term.startsWith('agent:'))) {
      versions.push(goal.judgementVersion ?? null)
    }
  }
  return versions
}

/** Editor seed: a fresh goal id unique within the draft. */
export function nextGoalDraftId(goals: readonly AutoEvolveGoal[]): string {
  const used = new Set(goals.map((goal) => goal.id))
  let index = goals.length + 1
  while (used.has(`goal-${index}`)) {
    index += 1
  }
  return `goal-${index}`
}
