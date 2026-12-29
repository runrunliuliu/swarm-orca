/**
 * The versioned Peer bridge contract (`orchestration.peer.v1`, issue #147; M0 §8 and §5.7).
 *
 * Only shapes and frozen names live here. The bridge is the only place a Peer trial is started,
 * observed or asked to stop, and the renderer that later drives it (D6) never holds a credential, a
 * terminal handle or a model key: it submits a plan and paths, and reads a projection back.
 */

/** Advertised separately from `orchestration.board.v1` and `orchestration.controller-launch.v1`. */
export const PEER_TRIAL_RUNTIME_CAPABILITY = 'orchestration.peer.v1'
/** Long-horizon Plan v2 (`lifecycle`/`integration`/member roles) negotiates this capability. */
export const PEER_TRIAL_LONG_HORIZON_RUNTIME_CAPABILITY = 'orchestration.peer.long-horizon.v1'

/** Request and response envelopes both carry this. An unknown value is refused, never guessed. */
export const PEER_TRIAL_SCHEMA_VERSION = 1
/** The Plan document's own version; the RPC envelope above stays 1 for both plan versions. */
export const PEER_TRIAL_PLAN_V2_SCHEMA_VERSION = 2

/**
 * Bounds for `orchestration.peerList`. The list is a host-side catalogue, so a page is small and a
 * caller continues with `nextCursor`; an absent `limit` is this default, not an unbounded read.
 */
export const PEER_TRIAL_LIST_DEFAULT_LIMIT = 20
export const PEER_TRIAL_LIST_MAX_LIMIT = 200

/**
 * Trial state directory inside the working directory the caller named. The plan handed to the
 * scheduler, its log, the bridge's stop marker and the Runner's journal all live under it, so a
 * trial's own evidence travels with the working directory it was launched from.
 */
export const PEER_TRIAL_STATE_DIR = '.peer-trial'
export const PEER_TRIAL_PLAN_FILE = 'plan.v1.json'
export const PEER_TRIAL_PLAN_V2_FILE = 'plan.v2.json'
/** `peer-trial-journal/v1` (D4). Absent today, which is a reported gap and never a zero. */
export const PEER_TRIAL_JOURNAL_FILE = 'journal.v1.jsonl'
export const PEER_TRIAL_STOP_FILE = 'stop.v1.json'
export const PEER_TRIAL_LOG_FILE = 'scheduler.log'
/**
 * The versioned handoff (`inputSchema: 2`, issue #168): the bridge states the launch and the two
 * directories it approved immediately beside the plan, so the Runner can prove the archive root it
 * uses is the one that was approved instead of trusting an environment variable.
 */
export const PEER_TRIAL_LAUNCH_MANIFEST_FILE = 'launch-manifest.v2.json'
export const PEER_TRIAL_LAUNCH_MANIFEST_VERSION = 2 as const
export const PEER_TRIAL_ARCHIVE_ROOT_FLAG = '--archive-root' as const
export const PEER_TRIAL_JOURNAL_SCHEMA_VERSION = 1

/**
 * The Runner's two observation projections (D7/M5). They are written by the scheduler that owns the
 * facts and read back unchanged; the bridge adds `configured`/`source`/gaps, never a derived number.
 */
export const PEER_TRIAL_MEMBERS_FILE = 'members.v1.json'
export const PEER_TRIAL_EVALUATION_FILE = 'evaluation.v1.json'
export const PEER_TRIAL_OVERVIEW_SCHEMA_VERSION = 1

/** A pinned input: absolute path on the execution host plus the sha256 it must still have. */
export type PeerTrialRef = { path: string; sha256: string }

export const PEER_TRIAL_MEMBER_ROLES = ['builder', 'tester'] as const
export type PeerTrialMemberRole = (typeof PEER_TRIAL_MEMBER_ROLES)[number]

export type PeerTrialPlanMember = {
  memberId: string
  group: string
  order: number
  grantRef: PeerTrialRef
  /** Plan v2 only; absent means `builder`. Never defaulted into the hashed document. */
  role?: PeerTrialMemberRole
}

/** Absent role resolves to `builder` at read time; the plan hash still covers the submitted bytes. */
export function peerTrialMemberRole(member: PeerTrialPlanMember): PeerTrialMemberRole {
  return member.role ?? 'builder'
}

/**
 * The Worker launch pin: exactly the options `orca orchestration worker-start` takes.
 *
 * It used to be one string (`profile`) that was passed as `--agent`, so a plan could name an agent
 * or a model but never both (#169). `agent` and `model` are required: a Worker without a pinned
 * model runs the host's own agent configuration, which is default drift, not an approved plan.
 * `effort`/`backendVariant` are optional and capability-bound — `backendVariant` is Trae's switch,
 * and Pi does not take an effort; the runtime's per-model catalog decides the rest at dispatch.
 */
export type PeerTrialRuntime = {
  cli: string
  agent: string
  model: string
  effort?: string
  backendVariant?: 'max' | 'standard'
}

export type PeerTrialPlanLimits = {
  maxWorkers: number
  controllerLimit: number
  launchSkewMs: number
  startupTimeoutMs: number
  perWorkerDurationMs: number
  trialDeadlineAt: string
  stopGraceMs: number
  evaluatorDrainMs: number
}

export type PeerTrialPlanSelection = {
  direction: 'minimize' | 'maximize'
  tieBreak: ['earliestAccepted', 'candidateSha256']
}

/** Plan v2 rolling-generation lifecycle (`peer-long-horizon` README §4.1.2). */
export type PeerTrialLifecycle = {
  mode: 'rolling_generation'
  perGenerationDurationMs: number
  maxGenerationsPerSlot: number
  retireGraceMs: number
  respawnCooldownMs: number
  silenceTimeoutMs: number
  coldStartContextMaxBytes: number
}

/** Plan v2 `integration.forgejo` (M3-ext, #612): the Forgejo remote the integrator polls and merges through. */
export type PeerTrialIntegrationForgejo = {
  apiUrl: string
  repository: string
}

/** Plan v2 `integration.mergeTrain` (multi-host §3.3): read by the center Merge Train only. */
export type PeerTrialMergeTrain = {
  batchSize: number
  maxSpeculativeBatches: number
  verifierConcurrency: number
}

/**
 * Plan v2 integration section (§4.2.1 + multi-host §4): `enabled: false` carries no other
 * field. `mode` defaults to `local` — the node's own `integrator.py`; `external` hands
 * merging to the center Merge Train and requires a git-remote `remoteUrl`.
 */
export type PeerTrialIntegration =
  | { enabled: false }
  | {
      enabled: true
      remoteUrl: string
      mainBranch: string
      branchPrefix: string
      verifyCommand: string[]
      verifyTimeoutMs: number
      verifyLimits: { cpuSeconds: number; memoryBytes: number }
      mergeStrategy: 'rebase_ff_only'
      maxQueueDepth: number
      forgejo?: PeerTrialIntegrationForgejo
      mode?: 'local' | 'external'
      mergeTrain?: PeerTrialMergeTrain
    }

/** Plan v2 `board.remote` (multi-host §3.1.1): the center Remote Board endpoint + token file. */
export type PeerTrialBoardRemote = {
  endpoint: string
  tokenFile: string
  focusScopes?: string[]
  snapshotMaxBytes?: number
}

/**
 * Plan v2 `board` (multi-host §4): `backend` defaults to `local_orca`; `remote_http`
 * requires the full `remote` block — a missing `endpoint`/`tokenFile` is a refusal,
 * never a silent local fallback.
 */
export type PeerTrialBoardV2 = {
  enabled: boolean
  backend?: 'local_orca' | 'remote_http'
  remote?: PeerTrialBoardRemote
}

/** Plan v2 `cluster` (multi-host §3.2): absent means single-machine. */
export type PeerTrialCluster = {
  enabled: boolean
  controlPlaneUrl?: string
  nodeId?: string
  nodeTokenFile?: string
  modelProxyUrl?: string
  disableLocalQuotaRouting?: boolean
}

/**
 * The fixed trial plan (`peer-trial-v1`). Everything here is inside the plan hash, so a plan cannot
 * be edited after launch without becoming a different plan that the same idempotency key refuses.
 */
export type PeerTrialPlanV1 = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  trialId: string
  task: { prompt: string; promptSha256: string }
  runtime: PeerTrialRuntime
  baseline: { repo: string; baseSha: string; scaffoldSha: string }
  members: PeerTrialPlanMember[]
  limits: PeerTrialPlanLimits
  budget: { maxSubmissions: number; maxCostUnits?: number }
  board: { enabled: boolean }
  evaluator: { adapter: string; version: number; configSha256: string } | null
  selection: PeerTrialPlanSelection
}

/**
 * Plan v2 (`peer-trial-v2`): same frozen fields plus `lifecycle`, optional `integration`, member
 * roles, and `budget.maxTokens`. `maxCostUnits` stays the provider-agnostic submission/cost cap;
 * `maxTokens` is the cumulative token cap evaluated against `usage.tokens` — an `unknown`
 * coverage generation is a gap, never a zero (README §4.1.2/§4.1.4).
 */
export type PeerTrialPlanV2 = Omit<PeerTrialPlanV1, 'schemaVersion' | 'budget' | 'board'> & {
  schemaVersion: typeof PEER_TRIAL_PLAN_V2_SCHEMA_VERSION
  budget: { maxSubmissions: number; maxCostUnits?: number; maxTokens?: number }
  board: PeerTrialBoardV2
  lifecycle: PeerTrialLifecycle
  integration?: PeerTrialIntegration
  cluster?: PeerTrialCluster
}

export type PeerTrialPlan = PeerTrialPlanV1 | PeerTrialPlanV2

/** What the bridge made of the plan, reported back so a caller need not re-derive it. */
export type PeerTrialResolved = {
  peers: number
  runs: number
  worktrees: number
  workerLimit: number
  controllerLimit: number
  controllerCapacity: number
}

/**
 * The supervised scheduler's OS identity. `process-group` is the whole handle: the bridge signals
 * the group only after re-reading the recorded pid's start time, so a recycled pid is never ours.
 */
export type PeerTrialSupervision =
  | { kind: 'process-group'; pid: number; startTicks: string | null }
  | { kind: 'none' }

export type PeerTrialLaunchState = 'accepted' | 'launch_failed'

export type PeerTrialLaunchReceipt = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  launchId: string
  planSha256: string
  recordedAt: string
  authorization: { refs: PeerTrialRef[] }
  supervision: { kind: PeerTrialSupervision['kind'] }
}

export type PeerTrialLaunchResult = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  launchId: string
  state: PeerTrialLaunchState
  planSha256: string
  resolved: PeerTrialResolved
  launchReceipt: PeerTrialLaunchReceipt
  /** False only for a replay: the first call applied the effects it reports. */
  effectsApplied: boolean
}

/**
 * One row of `orchestration.peerList`: a launch the host recorded, with no credential and no host
 * path. `state` is the bridge's own launch record, not a live trial state — live facts are
 * `peerStatus`'s projection.
 */
export type PeerTrialSummary = {
  launchId: string
  planSha256: string
  trialId: string
  /** `launching` is the durable record's own window before the scheduler was observed. */
  state: PeerTrialLaunchState | 'launching'
  /** What the frozen plan pinned; the live projection is still `peerStatus`'s. */
  counts: PeerTrialResolved
  boardEnabled: boolean
  /** The configured evaluator adapter, or `null` when the plan approved none. */
  evaluator: string | null
  createdAt: string
  updatedAt: string
}

/**
 * `orchestration.peerList` answers a page of launch summaries, newest first. `nextCursor` is the
 * only way to continue; a client must not invent one from a timestamp.
 */
export type PeerTrialListResult = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  launches: PeerTrialSummary[]
  nextCursor: string | null
}

export type PeerTrialSchedulerState = 'running' | 'exited' | 'unknown'

/** What the bridge approved for one launch, written before the scheduler exists. */
export type PeerTrialLaunchManifest = {
  schemaVersion: typeof PEER_TRIAL_LAUNCH_MANIFEST_VERSION
  launchId: string
  planSha256: string
  /** The trial's working directory; its state directory sits directly inside it. */
  workingDir: string
  /** The approved archive root. The Runner's own archive leaf is registered under it. */
  archiveRoot: string
  createdAt: string
}

/** Every projected field names where it came from and when, and a missing one is not a zero. */
export type PeerTrialStatusResult = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  launchId: string
  /** The Runner's trial state when its journal answers; `unknown` otherwise — never `0`. */
  state: string
  planSha256: string
  projection: {
    launch: {
      state: PeerTrialLaunchState
      source: 'native_bridge'
      observedAt: string
    }
    scheduler: {
      state: PeerTrialSchedulerState
      source: 'native_process'
      observedAt: string
    }
    stop: {
      state: 'none' | 'requested'
      source: 'native_bridge'
      observedAt: string | null
    }
    trial: {
      state: string
      source: 'runner_journal' | 'unknown'
      observedAt: string | null
    }
  }
  counts: PeerTrialResolved & { source: 'plan'; observedAt: string }
  /** The Overview projection (D7). Optional only so a D6-era payload stays parseable. */
  overview?: PeerTrialOverview
  gaps: { code: string; detail: string }[]
}

export type PeerTrialStopResult = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  launchId: string
  /** Accepted, not quiescent: only `peerStatus` can report the trial actually stopping. */
  state: 'stop_requested'
  acceptedAt: string
  delivery: 'sent'
  replayed: boolean
}

/** The Runner's versioned journal line the bridge projects (D4 writes it). */
export type PeerTrialJournalRecord = {
  schemaVersion: typeof PEER_TRIAL_JOURNAL_SCHEMA_VERSION
  state: string
  observedAt?: string
}

/**
 * One member's bounded diff summary. `null` on a row means the summary could not be read, which is a
 * gap — a clean worktree is `filesChanged: 0`, and the two are never the same value.
 */
export type PeerTrialDiffSummary = {
  source: 'git'
  observedAt: string | null
  filesChanged: number
  trackedFiles: number
  untrackedFiles: number
  insertions: number
  deletions: number
  binaryFiles: number
  files: { path: string; insertions: number | null; deletions: number | null }[]
  truncated: boolean
}

export const PEER_TRIAL_USAGE_COVERAGE = ['exact', 'partial', 'unknown'] as const
export type PeerTrialUsageCoverage = (typeof PEER_TRIAL_USAGE_COVERAGE)[number]

/**
 * Usage as the capture recorded it: pre-release, never final, and a counter it did not carry is
 * `null`. `coverage: 'unknown'` is the reading, not `0` tokens; `tokens` is `int | null`.
 */
export type PeerTrialUsage = {
  final: false
  coverage: PeerTrialUsageCoverage
  state: string | null
  tokens: number | null
  source: string
  observedAt: string | null
  gaps: string[]
}

export type PeerTrialOverviewGap = { code: string; detail?: string | null; memberId?: string }

/** What the plan pinned and what the runtime reported it launched (`effective: null` = unproven). */
export type PeerTrialLaunchRecord = {
  requested: Record<string, unknown>
  effective: Record<string, unknown> | null
}

/** One planned member, with the Run/dispatch its controller reported and nothing inferred. */
export type PeerTrialMemberRow = {
  memberId: string
  group: string
  order: number
  slotId: string | null
  runId: string | null
  dispatchId: string | null
  dispatchState: string | null
  launch: PeerTrialLaunchRecord | null
  controllerTerminal: string | null
  controllerPhase: string | null
  worktree: string | null
  worktreeSelector: string | null
  head: string | null
  diffSha256: string | null
  diff: PeerTrialDiffSummary | null
  usage: PeerTrialUsage | null
  release: { state?: string } | null
  gaps: PeerTrialOverviewGap[]
}

/** One Runner journal event, as the activity rail shows it (no terminal text, no file bytes). */
export type PeerTrialActivityRecord = {
  seq: number
  observedAt: string | null
  state: string
  event: string
  memberId: string | null
  slotId: string | null
  reason: string | null
}

export type PeerTrialActivityPage = {
  source: 'runner_journal'
  records: PeerTrialActivityRecord[]
  totalRecords: number
  truncated: boolean
}

/** A public evaluation result. `claimed`/manifest/harness output are never projected. */
export type PeerTrialSubmission = {
  submissionId: string
  memberId: string
  requestId: string | null
  state: string
  acceptedAt: string | null
  finishedAt: string | null
  outcome: string | null
  score: number | null
  reason: string | null
  candidateSha256: string | null
  eligible: boolean
  late: boolean
}

export type PeerTrialEvaluation = {
  /** From the recorded plan: a trial without an evaluator hides the section, it does not show 0. */
  configured: boolean
  source: 'runner_projection' | 'absent'
  observedAt: string | null
  adapter: { adapter: string; version: number; configSha256: string } | null
  rule: { direction: string; tieBreak: string[] } | null
  submissions: PeerTrialSubmission[]
  counts: { submissions: number; finished: number; eligible: number } | null
  best: {
    submissionId: string
    memberId: string
    score: number | null
    source: 'frozen_selection' | 'declared_rule'
  } | null
  perMember: {
    memberId: string
    submissionId: string
    score: number | null
    acceptedAt: string | null
    finishedAt: string | null
  }[]
  selection: { frozen: boolean; selectionHash: string | null; frozenAt: string | null } | null
  /** Hidden material is audit evidence: a boolean, never a display score. */
  hidden: { recorded: boolean }
  gaps: PeerTrialOverviewGap[]
}

/**
 * The Overview ranges over a trial's planned members. `members: null` is "no projection yet" (a
 * reported gap); `[]` would claim a trial with no members, which the plan cannot express.
 */
export type PeerTrialOverview = {
  schemaVersion: typeof PEER_TRIAL_OVERVIEW_SCHEMA_VERSION
  members: PeerTrialMemberRow[] | null
  membersObservedAt: string | null
  activity: PeerTrialActivityPage | null
  evaluation: PeerTrialEvaluation | null
  gaps: PeerTrialOverviewGap[]
}

/**
 * The host-side private policy a launch may resolve; the scheduler entry the bridge starts.
 * `peerTrialScheduler` is the key that makes a pinned file a scheduler policy at all, so a policy
 * file for another purpose cannot be passed off as this one.
 */
export type PeerTrialSchedulerPolicy = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  peerTrialScheduler: {
    command: string
    args: string[]
    env?: Record<string, string>
    /** `2` opts into the versioned archive handoff (`--archive-root` + launch manifest, #168). */
    inputSchema?: 1 | 2
  }
  controlPlane: { url: string; bearerFile: string } | { transport: 'orca-cli' }
  /**
   * M3-ext (#612): the integrator's Forgejo write token travels as a file path, never an env
   * value — the same rule `controlPlane.bearerFile` follows. The scheduler argv carries the
   * path; the token itself stays inside the file.
   */
  integrator?: { forgejo: { bearerFile: string } }
}
