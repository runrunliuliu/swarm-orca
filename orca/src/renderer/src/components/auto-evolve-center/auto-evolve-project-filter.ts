import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveItem,
  AutoEvolvePolicy
} from '../../../../shared/auto-evolve-center-types'
import { groupDecisionItems } from './auto-evolve-center-model'

export const AUTO_EVOLVE_ALL_PROJECTS = 'all'

export type AutoEvolveProjectSummary = {
  /** Canonical repo identity (`id:` prefix stripped); stable across representations. */
  key: string
  /** First repo spelling seen in the snapshot, for action calls that need it. */
  repo: string
  label: string
  itemCount: number
  decisionCount: number
  reviewCount: number
  runCount: number
  running: boolean
  paused: boolean
  stopped: boolean
  /** Pending Goals evolution proposals awaiting a decision (#770). */
  goalProposalCount: number
  needsYou: number
}

type MutableProjectSummary = AutoEvolveProjectSummary & { hasProjectLabel: boolean }

export function autoEvolveProjectKey(repo: string): string {
  return repo.replace(/^id:/, '')
}

export function sameAutoEvolveProjectRepo(a: string, b: string): boolean {
  return autoEvolveProjectKey(a) === autoEvolveProjectKey(b)
}

/** Empty repo ids are host-global rows; they stay visible under every project. */
export function autoEvolveProjectMatches(repo: string | null | undefined, key: string): boolean {
  return !repo || autoEvolveProjectKey(repo) === key
}

export function autoEvolveProjectLabel(repo: string, project?: string | null): string {
  const label = project?.trim()
  return label || autoEvolveProjectKey(repo)
}

function projectEntry(
  projects: Map<string, MutableProjectSummary>,
  repo: string,
  project?: string | null
): MutableProjectSummary | null {
  if (!repo) {
    return null
  }
  const key = autoEvolveProjectKey(repo)
  let entry = projects.get(key)
  if (!entry) {
    entry = {
      key,
      repo,
      label: autoEvolveProjectKey(repo),
      itemCount: 0,
      decisionCount: 0,
      reviewCount: 0,
      runCount: 0,
      running: false,
      paused: false,
      stopped: false,
      goalProposalCount: 0,
      needsYou: 0,
      hasProjectLabel: false
    }
    projects.set(key, entry)
  }
  if (project?.trim() && !entry.hasProjectLabel) {
    entry.label = project.trim()
    entry.hasProjectLabel = true
  }
  return entry
}

function touchProject(
  projects: Map<string, MutableProjectSummary>,
  repo: string | null | undefined,
  project?: string | null
): MutableProjectSummary | null {
  return repo ? projectEntry(projects, repo, project) : null
}

/** Every project identity present anywhere in the snapshot, with the small
 *  counts the global switcher needs. `now` only separates live decisions. */
export function autoEvolveProjectSummaries(
  snapshot: AutoEvolveCenterSnapshot,
  now = Date.now()
): AutoEvolveProjectSummary[] {
  const projects = new Map<string, MutableProjectSummary>()

  for (const item of snapshot.items) {
    const entry = touchProject(projects, item.repo, item.project)
    if (!entry) {
      continue
    }
    entry.itemCount += 1
    if (item.kind === 'decision' && (item.decision?.validUntil ?? 0) > now) {
      entry.decisionCount += 1
    } else if (item.kind === 'review') {
      entry.reviewCount += 1
    }
  }
  for (const run of snapshot.runs) {
    const entry = touchProject(projects, run.repo, run.project)
    if (!entry) {
      continue
    }
    entry.runCount += 1
    entry.paused ||= run.paused
    entry.running ||= !run.paused && run.deadlineAt > now
  }
  for (const stop of snapshot.stops ?? []) {
    const entry = touchProject(projects, stop.repo, stop.project)
    if (entry) {
      entry.stopped = true
    }
  }
  for (const goal of snapshot.goals ?? []) {
    touchProject(projects, goal.repo, goal.project)
  }
  for (const entry of snapshot.goalProposals ?? []) {
    const project = touchProject(projects, entry.repo, entry.project)
    if (project && entry.pending) {
      project.goalProposalCount += 1
    }
  }
  for (const entry of snapshot.goalDirections ?? []) {
    touchProject(projects, entry.repo, entry.project)
  }
  for (const entry of snapshot.delivery ?? []) {
    touchProject(projects, entry.repo, entry.project)
  }
  for (const project of snapshot.health?.projects ?? []) {
    touchProject(projects, project.repo, project.project)
  }
  for (const report of snapshot.report?.reports ?? []) {
    touchProject(projects, report.repo, report.project)
  }
  for (const tick of snapshot.ticks ?? []) {
    touchProject(projects, tick.repo, tick.project)
  }
  for (const record of snapshot.decisionRecords ?? []) {
    touchProject(projects, record.repo, record.project)
  }
  for (const train of snapshot.mergeTrain ?? []) {
    if (train.repo) {
      touchProject(projects, train.repo)
    }
  }
  for (const policy of snapshot.policies) {
    for (const repo of policy.projects) {
      touchProject(projects, repo)
    }
  }

  return [...projects.values()]
    .map(({ hasProjectLabel: _hasProjectLabel, ...summary }) => ({
      ...summary,
      needsYou: summary.decisionCount + summary.reviewCount + summary.goalProposalCount
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key))
}

function policyMatchesProject(policy: AutoEvolvePolicy, key: string): boolean {
  return policy.projects.length === 0 || policy.projects.some((repo) => autoEvolveProjectKey(repo) === key)
}

function filterOptional<T>(value: T[] | undefined, keep: (entry: T) => boolean): T[] | undefined {
  return value === undefined ? undefined : value.filter(keep)
}

/**
 * Project-scoped snapshot projection. Non-decision rows are narrowed to the
 * selected repo; decision items stay whole whenever their group touches the
 * selection so a cross-project card keeps every affected project and task.
 */
export function filterAutoEvolveCenterSnapshot(
  snapshot: AutoEvolveCenterSnapshot,
  selection: string
): AutoEvolveCenterSnapshot {
  if (!selection || selection === AUTO_EVOLVE_ALL_PROJECTS) {
    return snapshot
  }
  const key = autoEvolveProjectKey(selection)
  const matches = (repo: string | null | undefined): boolean => autoEvolveProjectMatches(repo, key)

  const decisionGroups = groupDecisionItems(
    snapshot.items.filter((item: AutoEvolveItem) => item.kind === 'decision')
  )
  const retainedDecisionKeys = new Set(
    decisionGroups
      .filter((group) => group.repos.some((repo) => matches(repo)))
      .map((group) => group.key)
  )
  const items = snapshot.items.filter(
    (item) =>
      matches(item.repo) ||
      (item.kind === 'decision' &&
        item.decision !== undefined &&
        retainedDecisionKeys.has(item.decision.key))
  )

  const reportReports = snapshot.report?.reports.filter((report) => matches(report.repo)) ?? []
  const healthProjects = snapshot.health?.projects.filter((project) => matches(project.repo)) ?? []

  return {
    ...snapshot,
    runs: snapshot.runs.filter((run) => matches(run.repo)),
    stops: filterOptional(snapshot.stops, (stop) => matches(stop.repo)),
    items,
    policies: snapshot.policies.filter((policy) => policyMatchesProject(policy, key)),
    report:
      snapshot.report === undefined
        ? undefined
        : reportReports.length > 0
          ? { ...snapshot.report, reports: reportReports }
          : undefined,
    goals: filterOptional(snapshot.goals, (goal) => matches(goal.repo)),
    goalProposals: filterOptional(snapshot.goalProposals, (entry) => matches(entry.repo)),
    goalDirections: filterOptional(snapshot.goalDirections, (entry) => matches(entry.repo)),
    delivery: filterOptional(snapshot.delivery, (entry) => matches(entry.repo)),
    mergeTrain: filterOptional(
      snapshot.mergeTrain,
      (train) => train.repo === null || train.repo === undefined || matches(train.repo)
    ),
    ticks: filterOptional(snapshot.ticks, (tick) => matches(tick.repo)),
    decisionRecords: filterOptional(snapshot.decisionRecords, (record) => matches(record.repo)),
    health:
      snapshot.health === undefined
        ? undefined
        : { ...snapshot.health, projects: healthProjects }
  }
}

export type AutoEvolveDeepLinkTarget = {
  goalsRepoId?: string
  activityStopRepo?: string
  decisionKey?: string
}

/** Project selection implied by a deep link. A missing decision returns null
 *  so a still-refreshing request never forces a premature switch. */
export function autoEvolveDeepLinkProjectSelection(
  snapshot: AutoEvolveCenterSnapshot,
  target: AutoEvolveDeepLinkTarget
): string | null {
  if (target.decisionKey) {
    const group = groupDecisionItems(
      snapshot.items.filter((item) => item.kind === 'decision')
    ).find((candidate) => candidate.key === target.decisionKey)
    if (!group) {
      return null
    }
    const keys = [...new Set(group.repos.map(autoEvolveProjectKey))]
    return keys.length === 1 ? keys[0] : AUTO_EVOLVE_ALL_PROJECTS
  }
  if (target.goalsRepoId) {
    return autoEvolveProjectKey(target.goalsRepoId)
  }
  if (target.activityStopRepo) {
    return autoEvolveProjectKey(target.activityStopRepo)
  }
  return null
}

export function initialAutoEvolveProjectSelection(
  snapshot: AutoEvolveCenterSnapshot,
  target: AutoEvolveDeepLinkTarget
): string {
  return autoEvolveDeepLinkProjectSelection(snapshot, target) ?? AUTO_EVOLVE_ALL_PROJECTS
}
