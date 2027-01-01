// Wire contract for the Auto Evolve decision center (issue #281, design §8).
// The desktop main process is the only caller of `swarm/auto_evolve_center.py`;
// the renderer never sees state-dir paths or script locations.

import type {
  AutoEvolveDeliveryAction,
  AutoEvolveDeliveryIntegration,
  AutoEvolveDeliveryPolicy,
  AutoEvolveDeliveryTarget
} from './auto-evolve-delivery-contract'

/** Mirrors `swarm/auto_evolve_scheduler_common.py` `MAX_STARTS`; Python stays authoritative. */
export const AUTO_EVOLVE_AUTHORIZATION_MAX_STARTS = 5

export type AutoEvolveDecisionScope = 'once' | 'project' | 'all' | 'deny'

/** Correlation id + coarse trigger for Auto Evolve latency diagnostics (#651).
 *  Diagnostics carry timings and counts only — never request payloads, state
 *  paths, or credentials. */
export type AutoEvolveCenterDiagnosticsTrigger =
  | 'manual-refresh'
  | 'visibility-refresh'
  | 'feed-poll'
  | 'page-action'
  | 'tick-log'
  | 'expand-filter'
  | 'background-poll'

export type AutoEvolveCenterDiagnosticsContext = {
  requestId: string
  trigger: AutoEvolveCenterDiagnosticsTrigger
}

/** Renderer-measured timings reported back to the main-owned diagnostics sink. */
export type AutoEvolveCenterPerfReport = AutoEvolveCenterDiagnosticsContext & {
  action?: string
  /** ms from the UI call to the IPC invoke. */
  clickToIpcMs?: number
  /** ms spent inside the preload/main IPC round trip. */
  ipcMs?: number
  /** ms from call start to first local feedback/state commit. */
  clickToFeedbackMs?: number
  outcome?: 'ok' | 'error' | 'unconfigured' | 'coalesced'
}

export type AutoEvolveDecisionOptionComparison = {
  benefit: string
  cost: string
  risk: string
}

export type AutoEvolveDecisionContext = {
  worktreeId?: string
  terminalHandle?: string
  agentStatus?: Record<string, unknown>
}

export type AutoEvolveDecision = {
  key: string
  question: string
  options: string[]
  /** Epoch ms; the backend refuses decisions past this instant. */
  validUntil: number
  type: string
  impact: string
  recommended: string
  /** Legacy cards may omit per-option rows; treat a missing entry as empty. */
  comparison: Record<string, AutoEvolveDecisionOptionComparison>
  consequence: string
  evidence: string
  rollback: string
  reversibility: string
  /** Optional decision-type-specific context (e.g. permission worktree/terminal coordinates). */
  context?: AutoEvolveDecisionContext
}

export type AutoEvolveItemKind = 'decision' | 'review' | 'delivery' | 'notification'

/** Task-level recovery/delivery state derived by the Center backend (#623).
 *  `merged` is the only delivered state; every other state stays visible with
 *  an honest reason instead of a fabricated success. */
export type AutoEvolveTaskFlowState =
  | 'failed'
  | 'pending_reverify'
  | 'pending_review'
  | 'pending_merge'
  | 'merged'

/** Optional `item.taskFlow` from `auto_evolve_center.py` (#623). Kept optional
 *  and permissive so a backend without task flow (or a newer one with extra
 *  fields) still parses; absent means today's attempt-level display. */
export type AutoEvolveTaskFlow = {
  state: AutoEvolveTaskFlowState
  reason?: string | null
  headSha?: string | null
  review?: 'accepted' | 'rejected' | 'unknown'
  verification?: 'passed' | 'failed' | 'unknown'
  recordCount?: number
  sourceAttemptId?: string | null
  /** True when the backend would accept `task-reverify` right now. */
  reverifyEligible?: boolean | null
  liveHead?: string | null
  targetBranch?: string | null
  /** Present only for a proven merge; an unconfirmed sync stays null. */
  commit?: string | null
  prUrl?: string | null
  repo?: string | null
  basis?: Record<string, unknown> | null
  mergedAt?: number | null
  /** Issue #830: true when `task-mentor-fix` would be accepted — a `failed`
   *  flow with no active mentor-fix campaign. */
  mentorFixEligible?: boolean | null
  /** Latest mentor-fix campaign projection; absent when none was recorded.
   *  Statuses: requested/dispatched/fixing/reverify active, passed/manual
   *  terminal. */
  mentorFix?: {
    requestId?: string | null
    round?: number | null
    maxRounds?: number | null
    status?: string | null
    reason?: string | null
    headSha?: string | null
    at?: number | null
    mentorHandle?: string | null
    runId?: string | null
    mentorAgent?: string | null
    workerHandle?: string | null
  } | null
}

type AutoEvolveDeliveryFields = {
  restartScope?: string
  deliveryHint?: {
    restartScope: string
    restartScopes: string[]
    restartLevel: string
    e2eLevel: string
    afterMerge: boolean
    targets: string[]
    hint: string
    checklist: string[]
    ruleIds: string[]
    offlineOnly: boolean
  }
}

/** Delivery resolves the exact workspace and pins its accepted review. */
export type AutoEvolveDelivery = AutoEvolveDeliveryFields & {
  taskKey: string
  attemptId: string
  worktreeId: string
  reviewedHead: string
}

/** AD6 (issue #701): sanitized projection of the task's delivery-queue fold.
 *  `bucket` groups the raw `stage` into the six display states (queued,
 *  executing, pending_merge, closing, delivered, blocked); `operations`
 *  names only what the server accepts right now; `humanNeeded`/`attention`
 *  mark blocked reasons only a human can fix. */
export type AutoEvolveDeliveryQueue = {
  requestKey?: string | null
  stage?: string | null
  bucket?: string | null
  origin?: string | null
  acceptedAt?: number | null
  attemptId?: string | null
  reviewedHead?: string | null
  repo?: string | null
  agent?: string | null
  model?: string | null
  actions?: string[]
  target?: { remote?: string | null; branch?: string | null } | null
  claims?: number
  lease?: {
    holder?: string | null
    claimedAt?: number | null
    expiresAt?: number | null
    live?: boolean
  } | null
  nextCheckAt?: number | null
  lastError?: { code?: string | null; at?: number | null } | null
  lastStage?: string | null
  stageAt?: number | null
  launch?: {
    phase?: string | null
    manual?: boolean
    existingPullRequest?: { number?: number | null; url?: string | null } | null
  } | null
  resolved?: {
    state?: string | null
    reason?: string | null
    headSha?: string | null
    commit?: string | null
    prUrl?: string | null
    at?: number | null
  } | null
  operations?: string[]
  humanNeeded?: boolean
  attention?: string | null
}

export type AutoEvolveItem = AutoEvolveDeliveryFields & {
  id: string
  repo: string
  issue: number
  /** Stable per-(repo, provider identity, issue) task identity; '' when the
   *  ledger entry did not carry one. Item `id` is per-snapshot, not stable. */
  taskKey?: string
  /** Latest scheduler attempt id; takeover and retry actions bind to it (#719). */
  attemptId?: string
  /** True when no resume path can clear this attempt's blockers (revoked or
   *  widened grant, unaudited runtime lineage): offer manual takeover. */
  requiresTakeover?: boolean
  title: string
  state: string
  occupancy?: { issueClaim: string; executionSlot: string; reservation: string }
  kind: AutoEvolveItemKind
  reason: string
  head: string
  verificationCommand?: string
  /** Change-evidence risk classification ('low' | 'medium' | 'high'); present
   *  on review items so the UI can flag elevated-risk reviews (#673). */
  risk?: string
  /** Human-readable project label (`owner/repo`); falls back to a short repo id. */
  project?: string
  issueUrl?: string
  poolId?: string
  agent?: string
  modelId?: string
  /** Epoch ms. */
  startedAt?: number | null
  /** Latest observed activity, epoch ms — the overview's sort key. */
  activityAt?: number | null
  durationMs?: number | null
  merged?: boolean | null
  mergeCommit?: string
  mergePrUrl?: string
  /** Recorded human-intervention count; null means unknown. */
  interventions?: number | null
  /** Pre-resume recheck flags; a decision is only answerable while all hold. */
  baselineOk: boolean
  authorizationOk: boolean
  decisionBlockers?: string[]
  budgetOk: boolean
  decision?: AutoEvolveDecision
  delivery?: AutoEvolveDelivery
  /** Task-level recovery/delivery state (#623); absent on older backends and
   *  on tasks with no recovery records. */
  taskFlow?: AutoEvolveTaskFlow
  /** AD6 (issue #701): the task's delivery-queue projection; present on any
   *  kind once a delivery request exists, identical across entry points. */
  deliveryQueue?: AutoEvolveDeliveryQueue
  /** Operator retry-approval state (#592); present only on items whose latest
   *  scheduler attempt is a Failed/Cancelled terminal. `reason` names the
   *  first blocking condition while `eligible` is false. */
  retry?: {
    attemptId: string
    eligible: boolean
    authorized: boolean
    reason: string | null
  }
}

export type AutoEvolveCandidateReason = {
  code: string
  count: number
  issues: { issue: number; title: string; url: string }[]
}

export type AutoEvolveCandidateSupply = {
  /** Epoch ms of the plan behind these counts. */
  planAt: number
  authorized: number
  launchable: number
  waiting: number
  excluded: number
  reasons: AutoEvolveCandidateReason[]
}

export type AutoEvolveRun = {
  repo: string
  /** Human-readable project label (`owner/repo`); falls back to a short repo id. */
  project?: string
  startsUsed: number
  maxStarts: number
  /** Epoch ms. */
  deadlineAt: number
  paused: boolean
  /** Persisting a decision policy requires a run with no active stops. */
  policyBlocked?: boolean
  grantedAt?: number
  availablePoolCount?: number
  heldSlots?: number
  candidateSupply?: AutoEvolveCandidateSupply
  planExpiresAt?: number
}

export type AutoEvolveStop = {
  repo: string
  project?: string
  code: string
  /** 'global' | 'pool' | 'repo' | 'path' | 'user' — pool stops carry the poolId in `target`. */
  scope?: string
  target?: string
  reason?: string
  /** Epoch ms the stop was triggered. */
  triggeredAt?: number | null
  /** For pool stops: true when the latest frozen snapshot reports the pool admitted & fresh. */
  poolAdmitted?: boolean
  /** Epoch ms when the pool snapshot was observed. */
  poolObservedAt?: number | null
  /** True for a global config_mismatch stop caused by an Orca restart runtimeId change. */
  rebindable?: boolean
  /** True for a global stop an operator may resume after the backend recheck
   *  (active authorization, no dedicated recovery path, not transient). */
  resumable?: boolean
}

/** Quota-wait and manual-pause stop codes stay in the activity feed and never
 *  count as a guardrail circuit-break alert. Shared by the main-process
 *  attention coordinator and the renderer sidebar summary (#692). */
const NON_ALERT_AUTO_EVOLVE_STOP_CODES = new Set([
  'pool_cooldown',
  'window_below_reserve',
  'quota_skip',
  'pool_held',
  'pool_snapshot_missing',
  'pool_snapshot_stale',
  'pool_snapshot_expired',
  'pool_snapshot_from_future',
  'quota_candidate_ineligible',
  'admission_unverified',
  'window_missing',
  'window_unknown',
  'user_pause'
])

export function isCircuitBreakAutoEvolveStop(stop: Pick<AutoEvolveStop, 'code'>): boolean {
  return Boolean(stop.code) && !NON_ALERT_AUTO_EVOLVE_STOP_CODES.has(stop.code)
}

/** Stable repo+pool identity for manual-resume attention (#712). */
export function autoEvolvePoolResumeKey(
  stop: Pick<AutoEvolveStop, 'repo' | 'scope' | 'target'>
): string | null {
  if (stop.scope !== 'pool' || !stop.target) {
    return null
  }
  return `${stop.repo}|${stop.target}`
}

/** A pool stop the operator can resume by hand once the frozen snapshot reports it admitted. */
export function isManualResumableAutoEvolveStop(
  stop: Pick<AutoEvolveStop, 'repo' | 'scope' | 'target' | 'poolAdmitted'>
): boolean {
  return autoEvolvePoolResumeKey(stop) !== null && stop.poolAdmitted === true
}

export type AutoEvolvePoolResumeCandidate = {
  /** `${repo}|${poolId}` — one attention row per pool even when several stop codes exist. */
  key: string
  repo: string
  poolId: string
  /** Representative stop: prefers the guardrail stop when the pool is also circuit-broken. */
  stop: AutoEvolveStop
  /** True when any stop in the same repo+pool group is a guardrail circuit-break. */
  circuitBreak: boolean
}

/** Groups pool stops by repo+poolId and keeps only pools with at least one admitted stop. */
export function autoEvolvePoolResumeCandidates(
  stops: readonly AutoEvolveStop[] | undefined
): AutoEvolvePoolResumeCandidate[] {
  const groups = new Map<string, AutoEvolveStop[]>()
  for (const stop of stops ?? []) {
    const key = autoEvolvePoolResumeKey(stop)
    if (!key) {
      continue
    }
    const group = groups.get(key)
    if (group) {
      group.push(stop)
    } else {
      groups.set(key, [stop])
    }
  }
  const candidates: AutoEvolvePoolResumeCandidate[] = []
  for (const [key, group] of groups) {
    const resumable = group.filter(isManualResumableAutoEvolveStop)
    if (resumable.length === 0) {
      continue
    }
    const circuitStops = group.filter(isCircuitBreakAutoEvolveStop)
    const chosen =
      circuitStops.find(isManualResumableAutoEvolveStop) ?? circuitStops[0] ?? resumable[0]
    // The pool is admitted when any grouped stop says so; keep the guardrail code
    // but carry the admitted observation onto the representative row (#712).
    const stop = isManualResumableAutoEvolveStop(chosen)
      ? chosen
      : {
          ...chosen,
          poolAdmitted: resumable[0].poolAdmitted,
          poolObservedAt: resumable[0].poolObservedAt ?? chosen.poolObservedAt
        }
    candidates.push({
      key,
      repo: stop.repo,
      poolId: stop.target ?? '',
      stop,
      circuitBreak: circuitStops.length > 0
    })
  }
  return candidates
}

export type AutoEvolveTickAction =
  | 'launched'
  | 'reconciled'
  | 'paused'
  | 'no_launch'
  | 'resumed'
  | 'failed'
  | 'event'

export type AutoEvolveTickEvent = {
  id: string
  repo: string
  project?: string
  /** Epoch ms. */
  at: number
  mode: string
  action: AutoEvolveTickAction
  kind: string
  reason: string
  issue?: number | null
  poolId?: string
  attemptId?: string
  reconcileSummary?: string
  candidateSupply?: AutoEvolveCandidateSupply
  detail?: Record<string, unknown>
}

export type AutoEvolveDecisionRecordAction =
  | 'plan_recommended'
  | 'skipped'
  | 'waiting'
  | 'launched'
  | 'paused'
  | 'resumed'
  | 'no_launch'
  | 'failed'
  | 'reconciled'
  | 'unknown'

export type AutoEvolveDecisionRecordEvidenceRef = {
  kind: 'plan' | 'tick'
  id: string
  at: number
  /** Basename only for plan snapshots; never a host filesystem path. */
  snapshotName?: string
  planDigest?: string
  planStatus?: string
  tickEventId?: string
}

export type AutoEvolveDecisionRecord = {
  id: string
  source: 'plan' | 'scheduler'
  /** Epoch ms. */
  at: number
  repo: string
  project?: string
  issue?: number | null
  title?: string
  attemptId?: string
  action: AutoEvolveDecisionRecordAction
  reasonCode: string
  summary?: string
  evidenceRef: AutoEvolveDecisionRecordEvidenceRef
}

export type AutoEvolveAttentionKind =
  | 'decision_blocked'
  | 'decision_expiring'
  | 'circuit_break'
  | 'pool_resume'
  | 'review_batch'
  | 'delivery_blocked'

export type AutoEvolveAttentionPhase = 'initial' | 'expiring' | 'snooze_due'

export type AutoEvolveAttentionTarget = {
  view: 'decisions' | 'reviews' | 'activity' | 'overview'
  repo?: string
  issue?: number
  itemId?: string
  decisionKey?: string
  /** Pool id for activity deep-links that should focus one resumable pool stop (#712). */
  poolId?: string
}

export type AutoEvolveAttentionAlert = {
  /** Stable cross-window identity: `${source}:${entityId}`. */
  key: string
  source: 'decision' | 'stop' | 'review' | 'delivery'
  entityId: string
  version: string
  phase: AutoEvolveAttentionPhase
  kind: AutoEvolveAttentionKind
  title: string
  summary: string
  repo?: string
  project?: string
  issue?: number
  /** Underlying request deadline (epoch ms); snooze never modifies this. */
  deadlineAt?: number | null
  /** Local reminder time (epoch ms) when snoozed; null when active. */
  snoozedUntil?: number | null
  count?: number
  target: AutoEvolveAttentionTarget
  firstSeenAt: number
}

export type AutoEvolveAttentionState = {
  alerts: AutoEvolveAttentionAlert[]
  snoozed: AutoEvolveAttentionAlert[]
  permissionBlocked: boolean
  updatedAt: number
}

export type AutoEvolveTickLogEntry = {
  lineNumber: number
  raw: string
  parsed?: Record<string, unknown> | null
}

export type AutoEvolveTickLog = {
  configured: boolean
  available: boolean
  truncated: boolean
  updatedAt?: number | null
  error?: string | null
  entries: AutoEvolveTickLogEntry[]
}

// ---------------------------------------------------------------------------
// Scheduler health vitals (#414)
// ---------------------------------------------------------------------------

/** A non-terminal attempt still holding its execution slot. */
export type AutoEvolveHeldAttempt = {
  attemptId: string
  repo: string
  taskKey?: string
  issue?: number | null
  state: string
  claim?: string
  lastReason?: string
  /** Epoch ms. */
  updatedAt?: number | null
  everStarted?: boolean
}

/** Contiguous recent reconciliation errors for one attempt. */
export type AutoEvolveReconcileError = {
  attemptId: string
  issue?: number | null
  taskKey?: string
  error: string
  /** Epoch ms of the newest tick that reported the error. */
  lastAt?: number
  /** Consecutive recent ticks reporting this error. */
  rounds?: number
}

export type AutoEvolveHealthWorktrees = {
  active?: number | null
  total?: number | null
  truncated?: boolean | null
  /** Epoch ms of the frozen snapshot these counts came from. */
  snapshotAt?: number | null
}

export type AutoEvolveHealthProject = {
  repo: string
  project?: string
  schedulerPresent: boolean
  /** Epoch ms of the newest scheduler tick event; null when none recorded. */
  lastTickAt?: number | null
  lastTickAction?: string | null
  lastTickReason?: string | null
  heldSlots: number
  activeClaims: number
  heldReservations?: number
  maxActive?: number | null
  concurrency?: {
    poolId: string | null
    currentActive: number
    maxActive: number
    reason: string | null
  }
  authorization?: {
    startsUsed?: number | null
    maxStarts?: number | null
    /** Epoch ms. */
    deadlineAt?: number | null
    status?: string | null
  } | null
  /** True/false vs the trusted runtime id; null when either side is unknown. */
  runtimeAligned?: boolean | null
  pools?: Record<string, { admitted: boolean; observedAt?: number | null }>
  running?: AutoEvolveHeldAttempt[]
  reconcileErrors?: AutoEvolveReconcileError[]
  stops?: number
  worktrees?: AutoEvolveHealthWorktrees | null
}

export type AutoEvolveHealthLaunch = {
  configured: boolean
  allowedAgents?: string[] | null
  startupAgent?: string | null
  error?: string | null
}

export type AutoEvolveCenterHealth = {
  /** Epoch ms the health section was computed. */
  generatedAt: number
  projects: AutoEvolveHealthProject[]
  launch?: AutoEvolveHealthLaunch | null
}

export type AutoEvolvePolicyScope = 'project' | 'all' | 'deny'

export type AutoEvolvePolicy = {
  id: string
  version: number
  /** Epoch ms the policy event was recorded. */
  at: number
  ids: string[]
  key: string
  question: string
  scope: AutoEvolvePolicyScope
  choice: string
  grants: string[]
  projects: string[]
  /** Epoch ms; equals the earliest applicable authorization/decision deadline. */
  expiresAt: number
  revoked: boolean
}

/** Windowed cockpit counters from `auto_evolve_ops.cockpit_stats` (#783).
 *  Every rate keeps raw counts so the client can aggregate across projects
 *  without re-deriving percentages; `leadTimes` are the raw samples behind
 *  the percentiles. */
export type AutoEvolveCockpitWindow = {
  /** Attempts reaching `Accepted` with a delivery/terminal stamp in window. */
  delivered: number
  /** Delivered attempts whose merge evidence reports `merged: true`. */
  merged: number
  /** Attempts whose terminal transition lands in the window. */
  ended: number
  /** Ended attempts in Failed/Rejected (Cancelled/Takeover counted apart). */
  failed: number
  cancelled: number
  takeover: number
  /** Delivered attempts split by recorded human-intervention count. */
  zeroTouch: number
  assisted: number
  unknownTouch: number
  /** Lead times (startedAt→deliveredAt/endedAt) in ms, one per delivery. */
  leadTimes: number[]
}

export type AutoEvolveCockpitDay = {
  delivered: number
  ended: number
  failed: number
  zeroTouch: number
  lead: { p50Ms: number | null; meanMs: number | null; p90Ms: number | null; n: number }
}

export type AutoEvolveCockpitFailure = {
  code: string
  count: number
  issue: number | null
  taskKey: string | null
}

export type AutoEvolveCockpitAttention = {
  count: number
  longestWaitMs: number | null
  overdueCount: number
  overdue: { taskKey: string | null; issue: number | null; waitedMs: number }[]
}

export type AutoEvolveCockpitStats = {
  generatedAt: number
  /** 24h window ending at generatedAt. */
  day: AutoEvolveCockpitWindow
  /** 7d window ending at generatedAt. */
  week: AutoEvolveCockpitWindow
  /** Seven daily buckets, oldest first — sparkline source. */
  daily: AutoEvolveCockpitDay[]
  /** Top failure codes over the 7d window. */
  topFailures: AutoEvolveCockpitFailure[]
  attention: AutoEvolveCockpitAttention
}

export type AutoEvolveCenterReport = {
  /** Epoch ms the report was generated. */
  generatedAt: number
  reports: {
    repo: string
    project: string
    markdown: string
    /** Structured cockpit metrics (#783); absent on older backends. */
    cockpit?: AutoEvolveCockpitStats
  }[]
}

// AE-14: project goals are read-only ranking hints. They reorder already
// admitted candidates for display and never change admission or the launch.
export type AutoEvolveGoalPriority = 'P0' | 'P1' | 'P2' | 'P3'

export type AutoEvolveGoal = {
  id: string
  title: string
  priority: AutoEvolveGoalPriority
  match: { labels: string[]; keywords: string[] }
  metrics: string[]
  deferred: boolean
  reason?: string | null
}

export type AutoEvolveGoalMatchVia = string

export type AutoEvolveGoalSummary = {
  id: string
  title: string
  priority: AutoEvolveGoalPriority
  deferred: boolean
  reason?: string | null
  via: AutoEvolveGoalMatchVia[]
  /** AE-G4: goals version the agent relevance judgement was stamped with;
   *  present only on `agent:*` matches, null marks a legacy unversioned
   *  annotation. Absent on label-only matches and older backends. */
  judgementVersion?: number | null
}

export type AutoEvolveGoalPrimary = {
  id: string
  title: string
  priority: AutoEvolveGoalPriority
  deferred: boolean
}

export type AutoEvolveGoalRankRow = {
  issue: number
  title?: string
  url?: string
  priority?: string
  /** Plan admission state; only 'eligible' rows are re-ordered. */
  state?: string
  admitted: boolean
  baselineRank: number | null
  goalRank: number | null
  headChange: 'promoted' | 'demoted' | 'same' | null
  goalVersion: number | null
  matchedGoals: AutoEvolveGoalSummary[]
  primaryGoal: AutoEvolveGoalPrimary | null
  deferred: boolean
  deferredReason: string | null
  /** AE-G4: the rank judge's one-line reason for this row's position; null
   *  for baseline-ordered rows and older backends. */
  rankReason?: string | null
  reasons: string[]
}

export type AutoEvolveGoalsComparisonCounts = {
  goals: number
  deferred: number
  admitted: number
  matchedAdmitted: number
  deferredHits: number
  headChanged: number
  notAdmitted: number
}

export type AutoEvolveGoalsComparison = {
  status: 'active' | 'empty' | 'unconfigured' | 'invalid'
  version: number | null
  at: number | null
  updatedBy: string | null
  /** AE-G3: true only when this goals version lets the agent ranking pick
   *  the launch recommendation; false/absent keeps the rule baseline. */
  authoritative: boolean
  error: string | null
  goals: {
    id: string
    title: string
    priority: AutoEvolveGoalPriority
    match: { labels: string[]; keywords: string[] }
    metrics: string[]
    deferred: boolean
    reason?: string | null
  }[]
  counts: AutoEvolveGoalsComparisonCounts
  ranking: AutoEvolveGoalRankRow[] | null
  /** AE-G4: which ordering produced `ranking` — the agent judge ('agent'),
   *  the deterministic class baseline ('baseline'), or the baseline taken
   *  because the rank attempt failed or went stale ('baseline_fallback').
   *  Absent on pre-AE-G2 snapshots. */
  rankingSource?: 'agent' | 'baseline' | 'baseline_fallback' | null
  /** AE-G4: the rank-stage degradation reason (judge timeout/invalid/
   *  unconfigured, stale version, ...); null on a clean agent order. */
  rankingReason?: string | null
  snapshotPath?: string
  snapshotAt?: number | null
  planStatus?: string | null
}

export type AutoEvolveGoalVersionStats = {
  version: number | null
  label: string
  at: number | null
  sampleSize: number
  completed: number
  failed: number
  inProgress: number
  completionRate: number | null
  avgDurationMs: number | null
  durationUnknown: number
  interventionRate: number | null
  interventionUnknown: number
}

export type AutoEvolveGoalsStats = {
  schemaVersion: number
  configured: boolean
  versions: {
    version: number
    at: number
    updatedBy: string | null
    authoritative: boolean
    goals: number
    deferred: number
  }[]
  stats: AutoEvolveGoalVersionStats[]
  methodology: string
}

export type AutoEvolveGoalsProject = {
  repo: string
  project?: string
  status: 'active' | 'empty' | 'unconfigured' | 'invalid'
  error?: string | null
  current: {
    version: number | null
    at: number | null
    updatedBy: string | null
    authoritative: boolean
    goals: AutoEvolveGoal[]
  } | null
  comparison: AutoEvolveGoalsComparison | null
  stats: AutoEvolveGoalsStats | null
}

// Issue #770 (Phase 2): repo-level Goals evolution proposals drafted by the
// background planner and the independent project direction anchor. Both are
// sanitized read-only projections of `goals-proposals.json` /
// `goals-direction.json`; fields stay optional so an older or newer backend
// never breaks snapshot parsing.
export type AutoEvolveGoalProposalChangeEntry = {
  id: string
  reason?: string | null
  evidenceIssues?: number[]
  evidencePoolIds?: string[]
}

export type AutoEvolveGoalProposalChanges = {
  keep?: AutoEvolveGoalProposalChangeEntry[]
  update?: AutoEvolveGoalProposalChangeEntry[]
  defer?: AutoEvolveGoalProposalChangeEntry[]
  add?: AutoEvolveGoalProposalChangeEntry[]
  archive?: AutoEvolveGoalProposalChangeEntry[]
}

export type AutoEvolveGoalProposalExpectedImpactItem = {
  issue: number
  title?: string | null
  baselineRank?: number | null
  goalRank?: number | null
  headChange?: 'promoted' | 'demoted' | 'same' | null
  primaryGoal?: {
    id: string
    title: string
    priority: AutoEvolveGoalPriority
    deferred: boolean
  } | null
  reason?: string | null
}

export type AutoEvolveGoalProposalExpectedImpact = {
  previewMode?: string | null
  disclaimer?: string | null
  counts?: Record<string, number> | null
  topItems?: AutoEvolveGoalProposalExpectedImpactItem[]
}

export type AutoEvolveGoalProposalTrigger = {
  reasons?: string[]
  snapshotName?: string | null
  unmatchedIssues?: number[]
  unmatchedFingerprint?: string | null
  coreCounts?: Record<string, number> | null
}

export type AutoEvolveGoalProposal = {
  id: string
  repo: string
  status: string
  baseVersion?: number | null
  targetVersion?: number | null
  createdAt?: number | null
  decidedAt?: number | null
  decisionMode?: string | null
  appliedVersion?: number | null
  edited?: boolean
  trigger?: AutoEvolveGoalProposalTrigger | null
  summary?: string
  draftGoals?: AutoEvolveGoal[]
  changes?: AutoEvolveGoalProposalChanges
  evidenceIssues?: number[]
  evidencePoolIds?: string[]
  proposedMatches?: { issue: number; goalId: string; reason: string }[]
  expectedImpact?: AutoEvolveGoalProposalExpectedImpact | null
  docWarnings?: unknown[]
}

/** Issue #784: read-only projection of the goals planner run state
 *  (`goals-evaluate.json`). `lastError` is a sanitized code/short message —
 *  never a host path or raw traceback. */
export type AutoEvolveGoalsEvaluateState = {
  running: boolean
  lastRunAt?: number | null
  lastFinishedAt?: number | null
  lastResult?: string | null
  lastError?: string | null
  lastTrigger?: string | null
}

/** Per-repo `goalProposals` snapshot entry: at most one `pending` proposal
 *  plus bounded decided history and suppression fingerprints. */
export type AutoEvolveGoalsProposalEntry = {
  repo: string
  project?: string
  pending: AutoEvolveGoalProposal | null
  history: AutoEvolveGoalProposal[]
  suppressed?: unknown[]
  evaluate?: AutoEvolveGoalsEvaluateState
  error?: string | null
}

/** Per-repo `goalDirections` snapshot entry: the independent direction anchor.
 *  Saving it never bumps `goals.version` and never clears judgement caches. */
export type AutoEvolveGoalsDirection = {
  repo: string
  project?: string
  docPaths: string[]
  summary: string
  updatedAt: number | null
  configured: boolean
  error?: string | null
}

/** Cheap sidebar index entry: which projects have goals configured. */
export type AutoEvolveGoalsIndexEntry = {
  repo: string
  project?: string
  goalsVersion: number | null
  goalCount: number
  deferredCount: number
}

/** Decide receipt (#394): present only on the snapshot returned by a `decide`
 *  call, never on a plain snapshot. `outcomes` maps every submitted id to
 *  'applied' or a stable skip reason so partial application is shown per item. */
export type AutoEvolveDecisionResult = {
  ids: string[]
  choice: string
  scope: AutoEvolveDecisionScope
  applied: string[]
  outcomes: Record<string, string>
}

// AD2 (issue #697): per-project delivery policy, mirroring
// `swarm/auto_evolve_delivery_policy.py` and the AD1 contract module. The
// Center edits `delivery-policy.json` beside the project state dir; `policy`
// is null only when the stored document failed to parse (`error` carries the
// stable code) so the UI can show a fix entry instead of a dead snapshot.
export type AutoEvolveDeliveryPolicyEntry = {
  repo: string
  project?: string
  configured: boolean
  policy: AutoEvolveDeliveryPolicy | null
  error?: string | null
  /** Effective scheduler cap for this project when known (authorization
   *  concurrency limits), shown next to the configured policy limits. */
  maxActive?: number | null
}

/** The editable half of a delivery policy: everything `delivery-save`
 *  accepts. `revision`/`source` are server-owned and never sent. */
export type AutoEvolveDeliveryPolicyInput = {
  schemaVersion: 1
  enabled: boolean
  agent: string | null
  model: string | null
  target: AutoEvolveDeliveryTarget | null
  integration: AutoEvolveDeliveryIntegration
  allow: Partial<Record<AutoEvolveDeliveryAction, boolean>>
  maxConcurrent: number
  maxRetries: number
}

/** AD9 (issue #717): read-only Merge Train projection. One entry per repo /
 *  target branch, surfaced only when the train is enabled or a queue/isolation
 *  list exists. Contains no host paths. `batches`/`verifierPool` are the last
 *  tick's observation at `observedAt`, not a live in-progress read.
 *  `state` is a plain string (like the wire schema) so a newer backend state
 *  never fails snapshot parsing; the view switches on the known values. */
export type AutoEvolveMergeTrainGuardrails = {
  integration?: string | null
  allowMerge?: boolean
  allowCreatePr?: boolean
  batchSize?: number | null
  maxSpeculativeBatches?: number | null
  verifierConcurrency?: number | null
}

export type AutoEvolveMergeTrainMetrics = {
  pending?: number | null
  queue?: number | null
  journalRecords?: number | null
  merged?: number | null
  conflicts?: number | null
  failed?: number | null
  speculativePromoted?: number | null
  speculativeDiscarded?: number | null
}

export type AutoEvolveMergeTrainQueueItem = {
  taskKey?: string | null
  requestKey?: string | null
  attemptId?: string | null
  generation?: number | null
  prIndex?: number | null
  prUrl?: string | null
  sourceSha?: string | null
  sourceBranch?: string | null
  baseRef?: string | null
  reviewedHead?: string | null
  via?: string | null
}

export type AutoEvolveMergeTrainIsolatedItem = {
  taskKey?: string | null
  requestKey?: string | null
  generation?: number | null
  code?: string | null
  reviewedHead?: string | null
  targetBranch?: string | null
  prIndex?: number | null
  sourceSha?: string | null
  conflicts?: string[]
}

export type AutoEvolveMergeTrainBatchCar = {
  postId?: string | null
  prIndex?: number | null
  prUrl?: string | null
  sourceSha?: string | null
  sourceBranch?: string | null
  taskKey?: string | null
  via?: string | null
  commitSha?: string | null
}

/** One assembled board batch from the last tick (historical, never "live"). */
export type AutoEvolveMergeTrainBatch = {
  batchIndex?: number
  speculative?: boolean
  baseSha?: string | null
  tipSha?: string | null
  candidates?: AutoEvolveMergeTrainBatchCar[]
  conflictFiles?: string[]
}

export type AutoEvolveMergeTrainVerifierSlot = {
  verifierId?: string | null
  healthy?: boolean
  inUse?: boolean
}

export type AutoEvolveMergeTrain = {
  enabled?: boolean
  repo?: string | null
  targetBranch?: string | null
  state?: string
  paused?: boolean
  /** Delivery-policy revision the projection was built from; pause/resume fence. */
  policyRevision?: number | null
  /** Epoch ms of the last train status observation; batches/pool are as-of this. */
  observedAt?: number | null
  /** 'verifying' while a tick is mid-verification (live), else 'idle'. */
  phase?: string | null
  mainSha?: string | null
  guardrails?: AutoEvolveMergeTrainGuardrails
  metrics?: AutoEvolveMergeTrainMetrics
  sources?: string[]
  queue?: AutoEvolveMergeTrainQueueItem[]
  isolated?: AutoEvolveMergeTrainIsolatedItem[]
  batches?: AutoEvolveMergeTrainBatch[]
  /** Batches being verified right now (live), newest tick only. */
  inFlightBatches?: AutoEvolveMergeTrainBatch[]
  verifierPool?: AutoEvolveMergeTrainVerifierSlot[] | null
  /** Sanitized recent `integrator.jsonl` records. */
  ledger?: Record<string, unknown>[]
  /** Server-accepted control operations (empty in the read-only slice). */
  operations?: string[]
  error?: string | null
}

export type AutoEvolveMergeTrainOp =
  | 'reconcile'
  | 'pause'
  | 'resume'
  | 'rerun'
  | 'remove'

export type AutoEvolveCenterSnapshot = {
  runs: AutoEvolveRun[]
  stops?: AutoEvolveStop[]
  items: AutoEvolveItem[]
  policies: AutoEvolvePolicy[]
  report?: AutoEvolveCenterReport
  goals?: AutoEvolveGoalsProject[]
  goalProposals?: AutoEvolveGoalsProposalEntry[]
  goalDirections?: AutoEvolveGoalsDirection[]
  delivery?: AutoEvolveDeliveryPolicyEntry[]
  mergeTrain?: AutoEvolveMergeTrain[]
  ticks?: AutoEvolveTickEvent[]
  decisionRecords?: AutoEvolveDecisionRecord[]
  health?: AutoEvolveCenterHealth
  decisionResult?: AutoEvolveDecisionResult
  /** AD4 (issue #699): the `delivery-claim` receipt — claim coordinates for
   *  `delivery-report`, or `claimed: false` when no queue request exists. */
  deliveryClaimResult?: AutoEvolveDeliveryClaimResult
  /** AD6 (issue #701): the `delivery-promote`/`delivery-retry` receipt. */
  deliveryQueueResult?: {
    action?: string
    taskKey?: string
    stage?: string
    requestKey?: string
    promoted?: boolean
    retried?: boolean
  }
}

export type AutoEvolveDeliveryClaimResult = {
  claimed: boolean
  taskKey?: string
  generation?: number
  opKey?: string
  stage?: string
  reason?: string
  /** The attempt's evidence archive — forwarded into the delivery receipt so
   *  the manual instruction carries the same stale-verification clause the
   *  background launch gets (issue #699). */
  archiveDir?: string
}

export type AutoEvolveCenterRequest =
  | { action: 'snapshot' }
  | { action: 'pause' }
  | {
      action: 'decide'
      ids: string[]
      choice: string
      scope: AutoEvolveDecisionScope
      confirmed: true
    }
  | { action: 'review'; id: string; verdict: 'accepted' | 'rejected' }
  | { action: 'revoke'; id: string }
  | { action: 'goals-index' }
  | {
      action: 'goals-save'
      repo: string
      goals: Record<string, unknown>[]
      /** AE-G3 per-version switch; absent keeps the stored default (false). */
      authoritative?: boolean
    }
  | {
      /** Issue #770: decide one pending Goals proposal. Repo-level config —
       *  allowed even while the project is paused or authorization expired.
       *  `baseVersion` is the optimistic lock on the current goals version. */
      action: 'goals-proposal-decide'
      repo: string
      proposalId: string
      baseVersion: number
      mode: 'authoritative' | 'observe' | 'dismiss'
      editedGoals?: AutoEvolveGoal[]
    }
  | {
      /** Issue #770: persist the project direction anchor; never bumps
       *  `goals.version` and never clears judgement caches. */
      action: 'goals-direction-save'
      repo: string
      docPaths: string[]
      summary: string
    }
  | {
      /** Issue #784: non-blocking manual Goals re-evaluation. Spawns the
       *  guarded planner child (`--manual --live`) and returns immediately;
       *  progress surfaces through `goalProposals[].evaluate`. Allowed while
       *  the project is paused or authorization expired; a second trigger
       *  while one runs is refused (`goals_evaluate_running`). */
      action: 'goals-proposal-evaluate'
      repo: string
    }
  | {
      action: 'delivery-save'
      repo: string
      policy: AutoEvolveDeliveryPolicyInput
    }
  | { action: 'tick-log'; lines?: number }
  | {
      action: 'resume-pool'
      repo: string
      poolId: string
      reason: string
      confirmed: true
    }
  | {
      action: 'resume-global'
      repo: string
      /** Stop target for targeted global stops; '' when untargeted. */
      target?: string
      reason: string
      confirmed: true
    }
  | {
      action: 'rebind-runtime'
      repo: string
      reason: string
      confirmed: true
    }
  | {
      action: 'renew-authorization'
      repo: string
      maxStarts?: number
      durationHours?: number
      confirmed: true
    }
  | {
      action: 'takeover'
      repo: string
      attemptId: string
      taskKey?: string
      process: 'running' | 'exited' | 'unknown'
      reason: string
      confirmed: true
    }
  | {
      action: 'authorize-retry'
      repo: string
      taskKey: string
      attemptId: string
      reason: string
      confirmed: true
    }
  | {
      action: 'task-reverify'
      id: string
    }
  | {
      action: 'task-review'
      id: string
      verdict: 'accepted' | 'rejected'
      /** Server-derived branch from the item's task flow; sent back so a review
       *  cannot succeed without one. Never a renderer-invented default. */
      targetBranch?: string
    }
  | {
      action: 'task-sync-delivery'
      id: string
      /** Server-derived branch from the item's task flow. The backend backfills
       *  the head from the flow, so neither head nor merge SHA is accepted here. */
      targetBranch?: string
    }
  | {
      /** Issue #830: 「让 Mentor 继续修复」— the confirmed click is the repair
       *  authorization; the backend re-derives eligibility from its own flow
       *  and accepts no worktree/head/agent fields from the renderer. */
      action: 'task-mentor-fix'
      id: string
      confirmed: true
      reason?: string
    }
  | {
      /** AD4 (issue #699): the manual delivery entry takes the same queue
       *  claim the background launcher uses before it starts its agent. */
      action: 'delivery-claim'
      id: string
    }
  | {
      /** Write the manual launch's settlement back under the claim's
       *  generation/opKey; stale coordinates are refused server-side.
       *  Keyed by taskKey — the claim event shifts snapshot item ids before
       *  the settlement lands. */
      action: 'delivery-report'
      taskKey: string
      generation: number
      opKey: string
      outcome: {
        /** `launched` = turn proven; `uncertain` = session may exist but no
         *  turn observed; `failed` = provably not delivered. */
        state: 'launched' | 'uncertain' | 'failed'
        reason?: string
        terminalHandle?: string
      }
    }
  | {
      /** AD6 (issue #701): explicit per-item resend `backlog` -> `pending`.
       *  `requestKey` fences the op to the request the snapshot displayed. */
      action: 'delivery-promote'
      id: string
      requestKey: string
    }
  | {
      /** AD6 (issue #701): operator retry requeues the SAME blocked request
       *  (`blocked` -> `pending`); the claims budget is unchanged. */
      action: 'delivery-retry'
      id: string
      requestKey: string
    }
  | {
      /** AD9 (issue #717): server-validated Merge Train control. `reconcile`
       *  is a read-only projection refresh (never a publish); pause/resume are
       *  train-scope (independent of the scheduler's global pause); rerun is
       *  verification-only (no delivery relaunch); remove retires the journal
       *  candidate. Every op re-checks policy, target branch and request id. */
      action: 'merge-train'
      op: AutoEvolveMergeTrainOp
      repo: string
      targetBranch: string
      /** Generation displayed for the row; fences rerun/remove under the lock. */
      generation?: number
      /** Policy revision displayed; fences pause/resume against policy drift. */
      policyRevision?: number
      taskKey?: string
      requestKey?: string
      confirmed?: true
    }

export type AutoEvolveCenterResult =
  | { status: 'ok'; snapshot: AutoEvolveCenterSnapshot }
  | { status: 'ok'; goalsIndex: AutoEvolveGoalsIndexEntry[] }
  | { status: 'ok'; tickLog: AutoEvolveTickLog }
  | { status: 'unconfigured' }

// ---------------------------------------------------------------------------
// Resident snapshot feed (#392)
// ---------------------------------------------------------------------------

export type AutoEvolveCenterFeedStatus = 'loading' | 'ok' | 'unconfigured' | 'error'

/** Main -> renderer push channel carrying AutoEvolveCenterFeedMessage. */
export const AUTO_EVOLVE_CENTER_FEED_CHANNEL = 'autoEvolveCenter:feed'

/** One broadcast of the app-resident snapshot subscription. `version` is
 *  monotonic per feed so renderers can drop late or duplicate pushes;
 *  `configVersion` fingerprints the resolved center config so a runtime
 *  switch clears data read under the previous one. `stale` marks a snapshot
 *  whose latest refresh failed — it must never back a confirm. */
export type AutoEvolveCenterFeedMessage = {
  version: number
  /** '' while unconfigured or before the first config resolve. */
  configVersion: string
  status: AutoEvolveCenterFeedStatus
  snapshot: AutoEvolveCenterSnapshot | null
  /** Epoch ms of the last successful snapshot; null when none landed yet. */
  fetchedAt: number | null
  error: string | null
  stale: boolean
}

// ---------------------------------------------------------------------------
// Live discovery & issue-filing configuration (#341)
// ---------------------------------------------------------------------------

export type AutoEvolveLivePublishKind = 'failure' | 'efficiency'
export type AutoEvolveLiveCostKind = 'development' | 'analysis' | 'review' | 'maintenance'

export type AutoEvolveLiveNewCost = { value: number; unit: string; basis: 'estimate' } | 'unknown'

export type AutoEvolveLiveQualityChecks = {
  acceptanceCriteria: boolean
  relatedRegression: boolean
  noQualityDecline: boolean
}

export type AutoEvolveLiveConfig = {
  schemaVersion: 1
  paused: boolean
  authorization: {
    repo: string
    enabled: boolean
    paused: boolean
    authorizedAt: number | null
    expiresAt: number | null
    dailyCap: number
    kinds: Record<AutoEvolveLivePublishKind, boolean>
  }
  github: { repo: string }
  reviewer: {
    agent: string
    model: string | null
    reasoningEffort: string
    timeoutSeconds: number
    rounds: 2
    maxRevisions: number
    /** Trusted adapter argv generated server-side; never renderer provided. */
    command: string[]
  }
  efficiency: {
    policy: {
      version: string
      period: string
      primaryMetric: 'time' | 'tokens' | 'amount'
      unit: string
      floor: number
      conversion?: unknown
    }
    newCosts: Record<AutoEvolveLiveCostKind, AutoEvolveLiveNewCost>
    qualityRisk: {
      verificationPlan: string[]
      checks: AutoEvolveLiveQualityChecks
    }
  }
  triage: { labels: string[]; requireTriaged: boolean }
  sources: {
    sessionRoots: Record<string, string[]>
    discoverSessions: boolean
    sessionScope: 'repository' | 'ledger'
    allowedRepos: string[]
  }
}

export type AutoEvolveLiveAuthorizationState = {
  state: 'disabled' | 'paused' | 'expired' | 'active'
  effective: boolean
  remainingDays: number
  expiresAt: number | null
  authorizedAt: number | null
}

export type AutoEvolveLiveUsage = {
  day: string
  used: number
  failure: number
  efficiency: number
  cap: number
  remaining: number
}

export type AutoEvolveLiveSourceStatus = {
  agent: string
  configured: string[]
  effective: string[]
  defaultUsed: boolean
  roots: { path: string; exists: boolean; default: boolean }[]
  missing: string[]
  sessionCount: number
  status: 'ok' | 'partial' | 'missing' | 'unconfigured'
}

export type AutoEvolveLiveAgentRun = {
  agent: string
  sessions?: number
  observedOnly?: number
  ledgerLinked?: number
  hits?: number
  refusals?: { reason: string; count: number }[]
  status: 'hits' | 'no_hits' | 'no_input' | 'insufficient_evidence' | 'failed'
  note?: string
}

export type AutoEvolveLiveRunRecord = {
  runId: string
  at: number
  mode: 'dry-run' | 'execute'
  outcome: 'ok' | 'refused' | 'failed'
  targetRepo: string
  canCreateIssues: boolean
  failureReason?: string | null
  refusalReasons: string[]
  agents: AutoEvolveLiveAgentRun[]
  pendingManual: number
  receiptUnknown: number
  recovered: number
  issues: { number: number; url: string }[]
}

export type AutoEvolveLiveSnapshot = {
  configured: boolean
  config: AutoEvolveLiveConfig
  meta: {
    authorization: AutoEvolveLiveAuthorizationState
    usage: AutoEvolveLiveUsage
    repo: string
    sources: AutoEvolveLiveSourceStatus[]
    grossThreshold: number | null
    costsKnown: boolean
    formula: string
    hostConfigName: string
  }
  recent: {
    runs: AutoEvolveLiveRunRecord[]
    latest: AutoEvolveLiveRunRecord | null
  }
}

export type AutoEvolveLiveCheck = {
  id: string
  status: 'ok' | 'warn' | 'blocked'
  title: string
  detail: string
}

export type AutoEvolveLiveValidation = {
  ok: boolean
  checks: AutoEvolveLiveCheck[]
  blockers: AutoEvolveLiveCheck[]
  warnings: AutoEvolveLiveCheck[]
  checkedAt: number
}

export type AutoEvolveLiveRequest =
  | { action: 'snapshot' }
  | { action: 'export' }
  | { action: 'save'; live: Partial<AutoEvolveLiveConfig> & Record<string, unknown> }
  | { action: 'reset' }
  | { action: 'renew'; days?: number }
  | { action: 'pause' }
  | { action: 'resume' }
  | { action: 'validate' }
  | { action: 'run'; mode: 'dry-run' | 'execute'; confirmed?: true }

export type AutoEvolveLiveResult =
  | {
      status: 'ok'
      snapshot: AutoEvolveLiveSnapshot
      validation?: AutoEvolveLiveValidation
      run?: AutoEvolveLiveRunRecord
      readOnly?: boolean
    }
  | { status: 'unconfigured' }
