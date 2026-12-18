import type {
  AutoEvolveGoal,
  AutoEvolveGoalPriority,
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

/** Editor seed: a fresh goal id unique within the draft. */
export function nextGoalDraftId(goals: readonly AutoEvolveGoal[]): string {
  const used = new Set(goals.map((goal) => goal.id))
  let index = goals.length + 1
  while (used.has(`goal-${index}`)) {
    index += 1
  }
  return `goal-${index}`
}
