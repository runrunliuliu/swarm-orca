import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveDecisionScope,
  AutoEvolveItem,
  AutoEvolvePolicy,
  AutoEvolveRun
} from '../../../../shared/auto-evolve-center-types'

export type DecisionGroup = {
  key: string
  decision: AutoEvolveDecision
  items: AutoEvolveItem[]
  /** Distinct repos across the aggregated items, sorted. */
  repos: string[]
  /** Earliest decision validity across the group (epoch ms). */
  validUntil: number
  /** Items whose pre-resume checks all hold right now. */
  readyCount: number
}

export type CenterStreams = {
  decisionGroups: DecisionGroup[]
  reviews: AutoEvolveItem[]
  notifications: AutoEvolveItem[]
}

export function itemReady(item: AutoEvolveItem): boolean {
  return item.baselineOk && item.authorizationOk && item.budgetOk
}

/** Aggregate same-design decisions by `decision.key`; the backend decides each
 *  affected task independently after one user choice. */
export function groupDecisionItems(items: readonly AutoEvolveItem[]): DecisionGroup[] {
  const groups = new Map<string, DecisionGroup>()
  for (const item of items) {
    const decision = item.decision
    if (item.kind !== 'decision' || !decision) {
      continue
    }
    const existing = groups.get(decision.key)
    if (existing) {
      existing.items.push(item)
      continue
    }
    groups.set(decision.key, {
      key: decision.key,
      decision,
      items: [item],
      repos: [],
      validUntil: decision.validUntil,
      readyCount: 0
    })
  }
  for (const group of groups.values()) {
    group.repos = [...new Set(group.items.map((item) => item.repo))].sort()
    group.validUntil = Math.min(...group.items.map((item) => item.decision?.validUntil ?? 0))
    group.readyCount = group.items.filter(itemReady).length
  }
  return [...groups.values()].sort(
    (a, b) => b.items.length - a.items.length || a.validUntil - b.validUntil
  )
}

export function partitionCenterItems(snapshot: AutoEvolveCenterSnapshot): CenterStreams {
  const decisionItems = snapshot.items.filter((item) => item.kind === 'decision')
  return {
    decisionGroups: groupDecisionItems(decisionItems),
    reviews: snapshot.items.filter((item) => item.kind === 'review'),
    notifications: snapshot.items.filter((item) => item.kind === 'notification')
  }
}

/** A group is answerable only while unexpired and at least one member passes
 *  the pre-resume recheck; the backend re-verifies each item regardless. */
export function decisionGroupActionable(group: DecisionGroup, now: number): boolean {
  return group.validUntil > now && group.readyCount > 0
}

/** Runs eligible to carry a persisted policy: unpaused and unexpired. */
export function eligibleRuns(runs: readonly AutoEvolveRun[], now: number): AutoEvolveRun[] {
  return runs.filter((run) => !run.paused && run.deadlineAt > now)
}

export type ScopeAvailability = Record<
  AutoEvolveDecisionScope,
  { available: boolean; projects: string[] }
>

/** Which of the four scopes the backend could honor for this group right now.
 *  `project` needs a single repo *and* a live authorization for it; `all`/`deny`
 *  need at least one eligible run (the backend narrows to !paused, unexpired). */
export function scopeAvailability(
  group: DecisionGroup,
  runs: readonly AutoEvolveRun[],
  now: number
): ScopeAvailability {
  const eligible = eligibleRuns(runs, now)
  const eligibleRepos = [...new Set(eligible.map((run) => run.repo))].sort()
  const projectRepo = group.repos.length === 1 ? group.repos[0] : null
  const projectEligible = projectRepo !== null && eligible.some((run) => run.repo === projectRepo)
  return {
    once: { available: true, projects: [] },
    project: {
      available: projectEligible,
      projects: projectEligible && projectRepo !== null ? [projectRepo] : []
    },
    all: { available: eligible.length > 0, projects: eligibleRepos },
    deny: { available: eligible.length > 0, projects: eligibleRepos }
  }
}

export type PolicyPreview = {
  /** Repos the persisted policy would cover (empty for `once`). */
  projects: string[]
  /** Matches the backend: min(decision validity, in-scope authorization deadlines). */
  expiresAt: number | null
}

export function policyPreview(
  group: DecisionGroup,
  scope: AutoEvolveDecisionScope,
  runs: readonly AutoEvolveRun[],
  now: number
): PolicyPreview {
  if (scope === 'once') {
    return { projects: [], expiresAt: null }
  }
  const availability = scopeAvailability(group, runs, now)
  const inScope = eligibleRuns(runs, now).filter((run) =>
    scope === 'project' ? availability.project.projects.includes(run.repo) : true
  )
  const projects = [...new Set(inScope.map((run) => run.repo))].sort()
  const deadlines = [group.validUntil, ...inScope.map((run) => run.deadlineAt)]
  return { projects, expiresAt: deadlines.length > 0 ? Math.min(...deadlines) : null }
}

/** Active (non-revoked) deny policies that could collide with an option choice.
 *  Advisory only — grant-level matching happens in the backend. */
export function deniedChoices(
  group: DecisionGroup,
  policies: readonly AutoEvolvePolicy[],
  now: number
): Set<string> {
  const denied = new Set<string>()
  for (const policy of policies) {
    if (
      policy.revoked ||
      policy.expiresAt <= now ||
      policy.scope !== 'deny' ||
      policy.key !== group.key
    ) {
      continue
    }
    const overlaps =
      policy.projects.length === 0 || policy.projects.some((repo) => group.repos.includes(repo))
    if (overlaps) {
      denied.add(policy.choice)
    }
  }
  return denied
}

export function activePolicies(
  policies: readonly AutoEvolvePolicy[],
  now: number
): { active: AutoEvolvePolicy[]; expired: AutoEvolvePolicy[] } {
  const live = policies.filter((policy) => !policy.revoked)
  return {
    active: live.filter((policy) => policy.expiresAt > now),
    expired: live.filter((policy) => policy.expiresAt <= now)
  }
}

/** Compact "6h 20m" remaining-time label shared by the run strip and cards. */
export function formatCenterRemaining(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000))
  if (sec < 60) {
    return `${sec}s`
  }
  const minutes = Math.ceil(sec / 60)
  if (minutes < 60) {
    return `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) {
    return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`
  }
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

export function formatCenterTimestamp(epochMs: number): string {
  return new Date(epochMs).toLocaleString()
}

/** Aggregate guardrail numbers for the run strip: authorization progress is
 *  startsUsed/maxStarts summed over reported runs; remaining time is the
 *  earliest live deadline. */
export function runSummary(
  runs: readonly AutoEvolveRun[],
  now: number
): {
  used: number
  max: number
  remainingMs: number | null
  pausedCount: number
  liveCount: number
} {
  const live = eligibleRuns(runs, now)
  return {
    used: runs.reduce((sum, run) => sum + run.startsUsed, 0),
    max: runs.reduce((sum, run) => sum + run.maxStarts, 0),
    remainingMs: live.length > 0 ? Math.min(...live.map((run) => run.deadlineAt)) - now : null,
    pausedCount: runs.filter((run) => run.paused).length,
    liveCount: live.length
  }
}
