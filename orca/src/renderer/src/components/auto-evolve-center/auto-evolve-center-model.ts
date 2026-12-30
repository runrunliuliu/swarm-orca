import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveDecisionScope,
  AutoEvolveItem,
  AutoEvolvePolicy,
  AutoEvolveRun,
  AutoEvolveStop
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
  /** Accepted items awaiting (or recording) delivery — never counted as
   *  pending review. */
  deliveries: AutoEvolveItem[]
  notifications: AutoEvolveItem[]
}

export function itemReady(item: AutoEvolveItem): boolean {
  return item.baselineOk && item.authorizationOk && item.budgetOk
}

/** A task is delivered when either the attempt-level merge flag or the derived
 *  task flow reports a proven merge (#623). A historical Failed attempt with a
 *  merged task flow is delivered, not an active failure. */
export function itemTaskFlowMerged(
  item: Pick<AutoEvolveItem, 'merged' | 'taskFlow'>
): boolean {
  return item.merged === true || item.taskFlow?.state === 'merged'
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
    // Merged items have left the delivery queue: the column is "accepted and
    // still owed a delivery", and a merged card belongs to the recent list
    // with its PR link, not here a second time.
    deliveries: snapshot.items.filter(
      (item) => item.kind === 'delivery' && !itemTaskFlowMerged(item)
    ),
    notifications: snapshot.items
      .filter((item) => item.kind === 'notification')
      .sort(
        (a, b) => (b.activityAt ?? b.startedAt ?? 0) - (a.activityAt ?? a.startedAt ?? 0)
      )
  }
}

/** Permission decisions need terminal intervention and carry per-attempt context. */
export function isPermissionDecision(decision: Pick<AutoEvolveDecision, 'type'>): boolean {
  return decision.type === 'permission'
}

/** `keep_waiting` on a permission card is informational only: backend `decide()`
 *  resumes on any valid choice, so it must stay out of the radiogroup and never submit. */
export function isDecisionOptionSubmittable(
  decision: Pick<AutoEvolveDecision, 'type'>,
  option: string
): boolean {
  return !(isPermissionDecision(decision) && option === 'keep_waiting')
}

/** Permission decision keys embed per-attempt context, so persisted policies would
 *  never match future cards; scope is locked to `once`. */
export function isDecisionScopeLockedToOnce(decision: Pick<AutoEvolveDecision, 'type'>): boolean {
  return isPermissionDecision(decision)
}

/** Stable version fingerprint for a decision group so a deep link can detect
 *  drift between the click and the re-read snapshot (#394). */
export function decisionGroupSignature(group: DecisionGroup): string {
  const ids = group.items.map((item) => item.id).sort().join(',')
  const options = group.decision.options.join('\u0000')
  const parts = [
    group.key,
    ids,
    String(group.validUntil),
    group.decision.question,
    options,
    group.decision.recommended,
    group.decision.consequence
  ]
  if (group.decision.context) {
    parts.push(
      group.decision.context.worktreeId ?? '',
      group.decision.context.terminalHandle ?? ''
    )
  }
  return parts.join('|')
}

export type RequestedDecisionEvaluation =
  | { status: 'missing' }
  | { status: 'expired'; group: DecisionGroup }
  | { status: 'changed'; group: DecisionGroup }
  | { status: 'matched'; group: DecisionGroup }

/** Evaluate a deep-linked decision request against freshly grouped items.
 *  Never falls back to another group when the target is gone or stale. */
export function evaluateRequestedDecision(
  groups: readonly DecisionGroup[],
  request: { key: string; signature?: string },
  now: number
): RequestedDecisionEvaluation {
  const group = groups.find((candidate) => candidate.key === request.key)
  if (!group) {
    return { status: 'missing' }
  }
  if (group.validUntil <= now) {
    return { status: 'expired', group }
  }
  if (request.signature && decisionGroupSignature(group) !== request.signature) {
    return { status: 'changed', group }
  }
  return { status: 'matched', group }
}

/** A group is answerable only while unexpired and at least one member passes
 *  the pre-resume recheck; the backend re-verifies each item regardless. */
export function decisionGroupActionable(group: DecisionGroup, now: number): boolean {
  return group.validUntil > now && group.readyCount > 0
}

/** Runs eligible to carry a persisted policy. Older hosts fold all stops into paused. */
export function eligibleRuns(runs: readonly AutoEvolveRun[], now: number): AutoEvolveRun[] {
  return runs.filter((run) => !run.paused && !run.policyBlocked && run.deadlineAt > now)
}

export type ScopeAvailability = Record<
  AutoEvolveDecisionScope,
  { available: boolean; projects: string[] }
>

/** Which of the four scopes the backend could honor for this group right now.
 *  `project` needs a single repo *and* a live authorization for it; `all`/`deny`
 *  need at least one unexpired run without active stops. */
export function scopeAvailability(
  group: DecisionGroup,
  runs: readonly AutoEvolveRun[],
  now: number
): ScopeAvailability {
  if (isDecisionScopeLockedToOnce(group.decision)) {
    return {
      once: { available: true, projects: [] },
      project: { available: false, projects: [] },
      all: { available: false, projects: [] },
      deny: { available: false, projects: [] }
    }
  }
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

/** "just now" / "5m ago" / "3h ago" / "2d ago" for the overview's activity column. */
export function formatCenterAge(at: number, now: number): string {
  const elapsed = Math.max(0, now - at)
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) {
    return 'just now'
  }
  if (minutes < 60) {
    return `${minutes}m ago`
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return `${hours}h ago`
  }
  return `${Math.floor(hours / 24)}d ago`
}

/** Compact run duration: "45s", "9m 12s", "1h 4m". */
export function formatCenterDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000))
  if (totalSec < 60) {
    return `${totalSec}s`
  }
  const minutes = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (minutes < 60) {
    return sec > 0 ? `${minutes}m ${sec}s` : `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`
}

/** The label a human recognizes: `owner/repo` when the backend resolved it,
 *  otherwise the raw repo id (already shortened backend-side when it is `id:`). */
export function itemProject(item: Pick<AutoEvolveItem, 'project' | 'repo'>): string {
  return item.project || item.repo
}

export function runProject(run: Pick<AutoEvolveRun, 'project' | 'repo'>): string {
  return run.project || run.repo
}

/** Newest-first slice for the overview's recent runs & deliveries panel. */
export function recentCenterItems(
  items: readonly AutoEvolveItem[],
  limit = 8
): AutoEvolveItem[] {
  return [...items]
    .sort((a, b) => (b.activityAt ?? b.startedAt ?? 0) - (a.activityAt ?? a.startedAt ?? 0))
    .slice(0, limit)
}

export type CenterRunState = {
  kind: 'none' | 'running' | 'paused' | 'exhausted' | 'expired'
  /** First reported stop, when the pause has a recorded cause. */
  stop?: AutoEvolveStop
}

/** The single headline reason for the run strip: no authorization, expired,
 *  paused (with its first stop), round limit reached, or running. `maxStarts`
 *  of 0 is uncapped, matching the rail's "uncapped" display. */
export function centerRunState(
  runs: readonly AutoEvolveRun[],
  stops: readonly AutoEvolveStop[] | undefined,
  now: number
): CenterRunState {
  if (runs.length === 0) {
    return { kind: 'none' }
  }
  const unexpired = runs.filter((run) => run.deadlineAt > now)
  if (unexpired.length === 0) {
    return { kind: 'expired' }
  }
  const live = unexpired.filter((run) => !run.paused)
  if (live.length === 0) {
    return { kind: 'paused', stop: stops?.[0] }
  }
  const hasCapacity = live.some((run) => run.maxStarts === 0 || run.startsUsed < run.maxStarts)
  return { kind: hasCapacity ? 'running' : 'exhausted' }
}

/** Runs the backend will accept for `renew-authorization`: expired, or active
 *  with every start already consumed. Revoked/paused-only states never appear
 *  here because the snapshot only carries active-or-expired authorizations. */
export function renewableCenterRuns(
  runs: readonly AutoEvolveRun[],
  now: number
): AutoEvolveRun[] {
  return runs.filter(
    (run) =>
      run.deadlineAt <= now ||
      (run.maxStarts > 0 && run.startsUsed >= run.maxStarts)
  )
}

/** One row per distinct (scope, target, code): several state dirs can report
 *  the same pool stop and the rail must not show identical duplicate lines.
 *  When duplicates disagree on admission, keep the admitted observation so the
 *  manual resume action stays reachable (#712). */
export function uniqueStops(stops: readonly AutoEvolveStop[] | undefined): AutoEvolveStop[] {
  const indexByKey = new Map<string, number>()
  const unique: AutoEvolveStop[] = []
  for (const stop of stops ?? []) {
    const key = [stop.scope ?? '', stop.target ?? '', stop.code, stop.repo].join('|')
    const existingIndex = indexByKey.get(key)
    if (existingIndex === undefined) {
      indexByKey.set(key, unique.length)
      unique.push(stop)
      continue
    }
    const existing = unique[existingIndex]
    if (existing.poolAdmitted !== true && stop.poolAdmitted === true) {
      unique[existingIndex] = stop
    }
  }
  return unique
}

export type CenterReportKpis = {
  delivered: number
  pendingReview: number
  avgDurationMs: number | null
  /** Share of attempts with a recorded zero human interventions, 0-100. */
  zeroTouchPercent: number | null
}

/** KPI tiles for the morning-report panel, derived from the same snapshot. */
export function reportKpis(snapshot: AutoEvolveCenterSnapshot): CenterReportKpis {
  const items = snapshot.items
  const delivered = items.filter(
    (item) => item.state === 'Accepted' || itemTaskFlowMerged(item)
  ).length
  const pendingReview = items.filter((item) => item.kind === 'review').length
  const durations = items
    .map((item) => item.durationMs)
    .filter((ms): ms is number => typeof ms === 'number' && ms > 0)
  const interventions = items
    .map((item) => item.interventions)
    .filter((count): count is number => typeof count === 'number')
  return {
    delivered,
    pendingReview,
    avgDurationMs: durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : null,
    zeroTouchPercent:
      interventions.length > 0
        ? Math.round((interventions.filter((count) => count === 0).length / interventions.length) * 100)
        : null
  }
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
  const live = runs.filter((run) => !run.paused && run.deadlineAt > now)
  return {
    used: runs.reduce((sum, run) => sum + run.startsUsed, 0),
    max: runs.reduce((sum, run) => sum + run.maxStarts, 0),
    remainingMs: live.length > 0 ? Math.min(...live.map((run) => run.deadlineAt)) - now : null,
    pausedCount: runs.filter((run) => run.paused).length,
    liveCount: live.length
  }
}
