export type QuotaPoolKind = 'window' | 'rate_limit_only' | 'credits'
export type QuotaCostTier = 'free' | 'subscription' | 'credits'
export type TaskTier = 'light' | 'standard' | 'heavy'
export type RoutingMode = 'advisory' | 'auto'

/** Upper bound for one candidate's reset-fit bonus (issue #260): the
 *  near-reset upgrade can never outweigh the ordinary affinity term. */
export const AGENT_QUOTA_RESET_FIT_MAX_POINTS = 10

export type QuotaRateLimitProvider =
  | 'codex'
  | 'antigravity'
  | 'gemini'
  | 'claude'
  | 'cursor'
  | 'grok'
  | 'kimi'
  | 'minimax'
  | 'opencode-go'
  | 'zcode'

export type QuotaPoolRateLimitSource = {
  provider: QuotaRateLimitProvider
  runtime?: 'host' | 'wsl'
  bucket?: string
}

export type SoftBudgetUsageProvider = 'pi' | 'devin' | 'codebuddy' | 'trae'

export type QuotaPoolSoftBudgetConfig = {
  window: 'daily' | 'weekly' | 'monthly'
  usageProvider: SoftBudgetUsageProvider
  modelFilter?: string
  /**
   * Provider the budget is scoped to (issue #290). Only meaningful for `pi`,
   * whose usage records carry a provider: when set, rows must match this
   * provider exactly and rows without a recorded provider stay unattributed
   * instead of being counted or shown as zero. `modelFilter` keeps its
   * substring meaning; a `/` inside it is literal, never a provider split.
   */
  providerFilter?: string
  /**
   * Policy ceiling in tokens used as the admission denominator. Set from the
   * plan allowance or an explicit policy budget — never from local usage stats
   * (local usage is for post-hoc calibration only, not generator input).
   */
  maxTokens?: number
  maxCostUsd?: number
}

/** One UTC off-peak window ("HH:MM" bounds); wraps past midnight when end < start. */
export type QuotaPoolOffPeakWindowUtc = {
  startUtc: string
  endUtc: string
}

export type QuotaPoolOffPeakDiscount = {
  /** Legacy single off-peak window in UTC "HH:MM". Still honored (unioned with
   *  `offPeakWindowsUtc`) so existing configs keep working. */
  startUtc?: string
  /** UTC end of the legacy window; wraps past midnight when endUtc < startUtc. */
  endUtc?: string
  /** Effective price multiplier in (0, 1), e.g. 0.5 for 50% off. */
  discountMultiplier: number
  /** Off-peak windows in UTC "HH:MM"; each may wrap past midnight. Unioned with
   *  the legacy startUtc/endUtc pair when both are present. */
  offPeakWindowsUtc?: QuotaPoolOffPeakWindowUtc[]
  /** When true, every Saturday/Sunday in `timeZone` counts as off-peak. */
  weekendsAllDay?: boolean
  /** IANA zone used for weekend classification and local-date matching
   *  (holidays/off-peak dates); defaults to "UTC". */
  timeZone?: string
  /** Built-in statutory-holiday calendar matched on `timeZone` local dates.
   *  'CN' covers the published China public-holiday leave dates; makeup
   *  workdays on weekends stay off-peak via `weekendsAllDay`, matching
   *  providers that keep Sat/Sun discounted regardless. */
  holidayCalendar?: 'CN'
  /** Explicit 'YYYY-MM-DD' local dates treated as all-day off-peak, for
   *  schedules not yet in the built-in calendar or pool-specific discount
   *  days. */
  offPeakDates?: string[]
  /** Hard gate (issue #766): outside off-peak windows this pool's candidates are
   *  skipped (`outside_off_peak_window`) instead of falling back to peak
   *  pricing. Absent/false keeps the soft score-boost-only behaviour. */
  onlyDuringOffPeak?: boolean
}

/** One necessary window's admission rule (auto-evolve AE-05). The rule binds
 *  by `windowMinutes` — the observed window period — never by the
 *  primary/secondary slot, so a provider that swaps which window it reports
 *  first cannot smuggle a short window past a long-window reserve. The check
 *  is `remaining >= userReservePercent + taskBufferPercent +
 *  inFlight × inFlightTaskPercent`. */
export type QuotaPoolAdmissionWindow = {
  /** Expected window period in minutes; must equal the observed window's
   *  `windowMinutes` exactly or the window counts as missing. */
  windowMinutes: number
  /** Percent of the window reserved for human work; admission fails below it plus buffers. */
  userReservePercent: number
  /** Per-task consumption buffer in percentage points, including verification cost. */
  taskBufferPercent: number
  /** Estimated unreflected consumption per in-flight task; defaults to taskBufferPercent. */
  inFlightTaskPercent?: number
}

/** Soft-budget ceiling admission for pools without real percentage windows
 *  (`rate_limit_only`/`credits`, issue #324). The pool's configured
 *  `softBudget` yields `localBudgetUsedPercent`; admission holds once the
 *  used percentage plus the in-flight estimate reaches `maxUsedPercent`.
 *  A missing reading or an unconfigured pool budget never admits. */
export type QuotaPoolAdmissionSoftBudget = {
  /** Ceiling on `localBudgetUsedPercent` including the in-flight estimate. */
  maxUsedPercent: number
  /** Estimated budget consumption per in-flight task, in percentage points. */
  inFlightTaskPercent: number
}

/** Manual-activity admission policy (issue #596). `hold` keeps the default
 *  behaviour: recent manual input/output and the post-activity cooldown hold
 *  auto-evolve launches. `allow_parallel` skips only the manual-activity and
 *  activity-evidence holds — concurrency, window/soft-budget reserve and
 *  quota-freshness gates still apply. */
export type PoolManualActivityPolicy = 'hold' | 'allow_parallel'

/** Per-pool admission gate (auto-evolve AE-05). Pools without `admission`
 *  rank normally for advisory requests, but auto-evolve requests are held:
 *  an auto launch cannot prove quota safety on an unconfigured pool.
 *  A pool carries ONE of the two rules: a snapshot is either live-quota or
 *  local-budget, never both, so a config combining them could not be admitted
 *  at all and is rejected by validation. */
export type QuotaPoolAdmissionConfig =
  | {
      /** Percentage-window rules for a live-quota pool. */
      windows: QuotaPoolAdmissionWindow[]
      softBudget?: undefined
      manualActivityPolicy?: PoolManualActivityPolicy
    }
  | {
      /** Soft-budget ceiling rule for a pool without observable windows. */
      softBudget: QuotaPoolAdmissionSoftBudget
      windows?: undefined
      manualActivityPolicy?: PoolManualActivityPolicy
    }

export type QuotaPoolConfig = {
  /** Explicit pool identifier distinguishing accounts/channels (e.g. codex_primary, codebuddy_intl_free_ds). */
  poolId: string
  label: string
  kind: QuotaPoolKind
  costTier: QuotaCostTier
  maxConcurrency: number
  /** Default cooldown in seconds when a trusted rate-limit signal lacks Retry-After. */
  defaultCooldownSec: number
  rateLimitSource?: QuotaPoolRateLimitSource
  softBudget?: QuotaPoolSoftBudgetConfig
  offPeakDiscount?: QuotaPoolOffPeakDiscount
  admission?: QuotaPoolAdmissionConfig
}

export type AgentCandidateConfig = {
  /** Unique candidate identifier, e.g. "codex:default" or "pi:proxy-codebuddy-intl". */
  candidateId: string
  agent: string
  /** References an existing Orca launch profile/model without duplicating command/env. */
  profile: string
  /** Explicit model identifier when `profile` is a named alias (e.g. Codex TOML profile). */
  modelId?: string
  /** Configured Codex effort, for routing metadata only. */
  reasoningEffort?: string
  poolId: string
  enabled: boolean
  /** Hard capability gate: only task tiers in this list are eligible. */
  allowedTaskTiers: TaskTier[]
  /** Affinity score (0-100) within allowed tiers. */
  taskAffinity: Partial<Record<TaskTier, number>>
  /** Issue #260: bounded extra points for how well this model fits each task
   *  tier, granted only while the candidate's pool shows the near-reset
   *  upgrade window (fresh daily+weekly quota, enough headroom, at least one
   *  window close to reset). Advisory mode only; each value is capped at
   *  AGENT_QUOTA_RESET_FIT_MAX_POINTS. */
  resetFitBonus?: Partial<Record<TaskTier, number>>
  /** Scales the pool's pace overrun penalty for this candidate (issue #434).
   *  Validated to [0, 5]; absent means 1. Higher values shed more points when
   *  the pool burns quota ahead of time, keeping flagship models out of it. */
  paceSensitivity?: number
  capabilities?: string[]
}

/** Advisory-only activity weighting (issue #350): converts wall-clock windows
 *  into "effective active minutes" so sleep, weekends and off-hours count less.
 *  `auto` mode always scores pure wall clock regardless of this config. */
export type QuotaActivityScheduleConfig = {
  /** IANA time zone the weekday/HH:MM boundaries are read in, e.g. "Asia/Singapore". */
  timeZone: string
  /** Weekday (Mon-Fri) active window start, "HH:MM" 24h local time. */
  weekdayActiveStart: string
  /** Weekday active window end, "HH:MM" 24h local time; must be after start. */
  weekdayActiveEnd: string
  /** Weight for Sat-Sun hours inside the active window, in (0, 1]. */
  weekendWeight: number
  /** Floor weight for every non-active hour, in (0, 1]. */
  offHoursWeight: number
}

export type AgentQuotaRoutingConfig = {
  schemaVersion: 1
  pools: QuotaPoolConfig[]
  candidates: AgentCandidateConfig[]
  activitySchedule?: QuotaActivityScheduleConfig
}

export type PoolObservationSource = 'live_quota' | 'local_budget' | 'cooldown_only' | 'unknown'
export type LocalBudgetCostSource = 'provider' | 'estimated' | 'mixed' | 'unknown'

export type PoolWindowObservation = {
  /** Partial observations need their own timestamp; older caches lack this proof. */
  observedAt?: number
  /** 0-100 consumed percentage. */
  usedPercent: number
  windowMinutes: number
  resetsAt: number | null
  /** 'summary' marks an unlabelled aggregate (e.g. a Devin startup banner with
   *  no Daily/Weekly period tag): usable for scoring, but it can never satisfy
   *  a labelled-window requirement such as rescue priority. Absent = the window
   *  came from an explicitly labelled observation. */
  provenance?: 'explicit' | 'summary'
}

export type PoolRuntimeSnapshot = {
  poolId: string
  observedAt: number
  source: PoolObservationSource
  isStale: boolean
  /**
   * The windows come from passive terminal-text scraping with no PTY-to-agent attribution, so any
   * terminal on the host can trigger them. Rescue priority must never be granted on them; only
   * provider/budget sources are trustworthy enough. Absent on snapshots built before this field.
   */
  observationIsAttributed?: boolean
  quotaError?: string
  primaryWindow: PoolWindowObservation | null
  secondaryWindow: PoolWindowObservation | null
  /** Local soft-budget usage percentage (0-100+); null when disabled or no data (never 0). */
  localBudgetUsedPercent: number | null
  /** Freshness of the usage scan behind `localBudgetUsedPercent`: 'fresh' only
   *  when the scan completed today with no error. Absent on snapshots built
   *  before this field — admission treats an absent value as unknown. */
  localBudgetFreshness?: 'fresh' | 'stale' | 'unverified'
  /** Provenance of the local soft-budget cost figure when available. */
  localBudgetCostSource?: LocalBudgetCostSource | null
  /** Active terminals in this pool plus short-lived launch reservations. */
  activeInFlight: number
  maxConcurrency?: number
  autoEvolveInFlight?: AutoEvolveLaunchBinding[]
  /** Set only when an `autoEvolvePoolConstraint` verification failed, naming
   *  the fail-closed branch that fired (issue #820). Absent on success and on
   *  snapshots built before this field. */
  autoEvolveInFlightFailure?: AutoEvolveInFlightFailure
  localBudgetProjectedUsedPercent?: number
  /** Auto-evolve admission verdict; absent when the pool configures no gate. */
  admission?: PoolAdmissionVerdict
  /** Configured window admission rules for this pool when `admission.windows` is set,
   *  so downstream schedulers validate the pool's declared periods instead of assuming 5h/7d. */
  admissionWindows?: QuotaPoolAdmissionWindow[]
  /** Unix ms timestamp when cooldown ends, or null if not cooled down. */
  cooldownUntil: number | null
  cooldownReason: string | null
  recentErrorCount: number
}

/** Why a pool is held from auto-evolve refill: quota windows failing the
 *  reserve+buffer+in-flight rule, unobserved/stale quota data, or recent
 *  manual activity still inside its cooldown. */
export type PoolAdmissionVerdict =
  | { status: 'admitted' }
  | { status: 'held'; reason: PoolAdmissionHoldReason; detail: string }

export type PoolAdmissionHoldReason =
  | 'quota_unobserved'
  | 'window_missing'
  | 'window_stale'
  | 'window_insufficient'
  | 'manual_activity'
  | 'manual_cooldown'
  /** Auto requests cannot prove quota safety: no admission config, or the
   *  host cannot supply manual-activity evidence for this pool. */
  | 'admission_unconfigured'
  | 'activity_unverified'
  /** The soft-budget ceiling (or its in-flight projection) was reached. */
  | 'soft_budget_exhausted'

export type CandidateSkipReason =
  | 'disabled'
  | 'pool_missing'
  | 'task_tier_unsupported'
  | 'capability_mismatch'
  | 'pool_cooldown'
  | 'pool_concurrency_full'
  | 'trae_hook_missing'
  | 'trae_hook_unverified'
  | 'auto_evolve_pool_excluded'
  | 'auto_evolve_in_flight_unverified'
  | 'pool_exhausted'
  | 'unknown_disallowed_in_auto'
  | 'pool_admission_held'
  | 'launch_path_unverified'
  | 'launch_path_mismatch'
  | 'launch_pool_ambiguous'
  | 'launch_path_disabled'
  | 'outside_off_peak_window'

export type CandidateScoreBreakdown = {
  costTierScore: number
  headroomScore: number
  resetUrgencyBonus: number
  taskAffinityScore: number
  /** Issue #260 near-reset task-fit bonus actually applied (0 when the
   *  upgrade window is closed or the candidate configures none). */
  resetFitBonus: number
  inFlightPenalty: number
  softBudgetOverrunPenalty: number
  healthPenalty: number
  uncertaintyPenalty: number
  /** Issue #434: points actually deducted for burning quota ahead of time,
   *  `min(25, poolPacePenalty * candidatePaceSensitivity)`. Optional for wire
   *  compatibility — an older host omits it and consumers must render 0. */
  pacePenalty?: number
  totalScore: number
  /** Quantized integer score for transitive deterministic sorting. */
  quantizedScore: number
}

export type PoolPriority =
  | {
      level: 'P0'
      windowMinutes: number
      resetsAt: number
      effectiveRemainingPercent: number
      validUntil: number
    }
  | { level: 'P1' | 'P2' }

export type RankedCandidate = {
  candidateId: string
  agent: string
  profile: string
  modelId?: string
  poolId: string
  eligible: boolean
  skipReasons: CandidateSkipReason[]
  breakdown: CandidateScoreBreakdown | null
  priority?: PoolPriority
  summary: string
}

export type AutoEvolveCandidate = Required<
  Pick<AgentCandidateConfig, 'candidateId' | 'agent' | 'profile' | 'modelId' | 'poolId'>
>

export type AutoEvolveLaunchBinding = {
  clientMutationId: string
  terminalHandle: string
}

/** Why `verifyAutoEvolveInFlight` refused a constrained pool (issue #820).
 *  Fail-closed is unchanged: every value still means "no verified in-flight
 *  set", the code only names which gate fired. */
export type AutoEvolveInFlightFailureReason =
  /** No live-PTY map or the pool's activity observation is unavailable. */
  | 'evidence_unavailable'
  /** An unattributed agent-status row could touch this pool. */
  | 'pool_unattributed_rows'
  /** Empty launches or duplicate terminal handles / mutation ids. */
  | 'launch_binding_invalid'
  /** A bound launch has no live PTY (missing, null, or ambiguous duplicate). */
  | 'launch_pty_missing'
  /** The launch's post-launch identity no longer verifies. */
  | 'launch_not_verified'
  /** Reservations are duplicated or name an unknown mutation id. */
  | 'reservation_mismatch'
  /** A live terminal in the pool is not one of the bound launches. */
  | 'untracked_active_terminal'

export type AutoEvolveInFlightFailure = {
  reason: AutoEvolveInFlightFailureReason
  /** Bounded, non-sensitive locator (e.g. a terminal handle), when known. */
  detail?: string
}

export type AutoEvolvePoolConstraint = {
  poolId: string
  launches: AutoEvolveLaunchBinding[]
}

export type RoutingDecisionSnapshot = {
  /** Positive execution-host proof. Older hosts omit this field. */
  traeHookReady?: boolean
  autoEvolveCandidate?: AutoEvolveCandidate
  schemaVersion: 1
  decisionId: string
  decidedAt: number
  mode: RoutingMode
  taskTier: TaskTier
  requiredCapabilities: string[]
  selectedCandidateId: string | null
  rankedCandidates: RankedCandidate[]
  poolSnapshots: Record<string, PoolRuntimeSnapshot>
}

export type QuotaRoutingRecommendOptions = {
  autoEvolvePoolConstraint?: AutoEvolvePoolConstraint
  autoEvolveCandidate?: AutoEvolveCandidate
  taskTier?: TaskTier
  requiredCapabilities?: string[]
  mode?: RoutingMode
  allowUnknownInAuto?: boolean
  /** Auto-evolve only: binds the selected quadruple to this mutation id so a
   *  later `worktree.create` reuses the recommendation instead of re-ranking. */
  clientMutationId?: string
}

export type QuotaRoutingPoolStatus = {
  config: QuotaPoolConfig
  snapshot: PoolRuntimeSnapshot
}

/** The launch-relevant slice of one routing candidate, projected for the
 *  delivery dialog (issue #289): config order, unranked, enabled and disabled
 *  alike. Deliberately excludes poolId, task tiers, affinity and capabilities —
 *  the picker needs the launch identity, not the routing metadata. */
export type QuotaRoutingCandidateEntry = {
  candidateId: string
  agent: string
  profile: string
  modelId?: string
  enabled: boolean
}

/** Read-only candidate listing for the executing host. `loaded` covers a valid
 *  config with zero candidates; `missing`/`invalid` mirror the config load
 *  states; `unsupported` means the executing host cannot answer at all (old
 *  runtime, undispatchable route) so callers take the #250 fallback;
 *  `error` is a reachable host whose read failed — retryable, never a silent
 *  fallback to another host's list. */
export type QuotaRoutingCandidatesResult = {
  status: 'loaded' | 'missing' | 'invalid' | 'unsupported' | 'error'
  /** Short path-free reason; only meaningful for `invalid` and `error`. */
  error?: string
  candidates: QuotaRoutingCandidateEntry[]
}

export type QuotaRoutingStatus = {
  configPath: string
  configLoaded: boolean
  configError: string | null
  poolCount: number
  candidateCount: number
  pools: QuotaRoutingPoolStatus[]
  /** Optional so a paired older host still satisfies this type. */
  candidates?: AgentCandidateConfig[]
}
