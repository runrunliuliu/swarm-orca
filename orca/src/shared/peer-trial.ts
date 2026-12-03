/**
 * The versioned Peer bridge contract (`orchestration.peer.v1`, issue #147; M0 §8 and §5.7).
 *
 * Only shapes and frozen names live here. The bridge is the only place a Peer trial is started,
 * observed or asked to stop, and the renderer that later drives it (D6) never holds a credential, a
 * terminal handle or a model key: it submits a plan and paths, and reads a projection back.
 */

/** Advertised separately from `orchestration.board.v1` and `orchestration.controller-launch.v1`. */
export const PEER_TRIAL_RUNTIME_CAPABILITY = 'orchestration.peer.v1'

/** Request and response envelopes both carry this. An unknown value is refused, never guessed. */
export const PEER_TRIAL_SCHEMA_VERSION = 1

/**
 * Trial state directory inside the working directory the caller named. The plan handed to the
 * scheduler, its log, the bridge's stop marker and the Runner's journal all live under it, so a
 * trial's own evidence travels with the working directory it was launched from.
 */
export const PEER_TRIAL_STATE_DIR = '.peer-trial'
export const PEER_TRIAL_PLAN_FILE = 'plan.v1.json'
/** `peer-trial-journal/v1` (D4). Absent today, which is a reported gap and never a zero. */
export const PEER_TRIAL_JOURNAL_FILE = 'journal.v1.jsonl'
export const PEER_TRIAL_STOP_FILE = 'stop.v1.json'
export const PEER_TRIAL_LOG_FILE = 'scheduler.log'
export const PEER_TRIAL_JOURNAL_SCHEMA_VERSION = 1

/** A pinned input: absolute path on the execution host plus the sha256 it must still have. */
export type PeerTrialRef = { path: string; sha256: string }

export type PeerTrialPlanMember = {
  memberId: string
  group: string
  order: number
  grantRef: PeerTrialRef
}

/**
 * The fixed trial plan (`peer-trial-v1`). Everything here is inside the plan hash, so a plan cannot
 * be edited after launch without becoming a different plan that the same idempotency key refuses.
 */
export type PeerTrialPlan = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  trialId: string
  task: { prompt: string; promptSha256: string }
  runtime: { cli: string; profile: string }
  baseline: { repo: string; baseSha: string; scaffoldSha: string }
  members: PeerTrialPlanMember[]
  limits: {
    maxWorkers: number
    controllerLimit: number
    launchSkewMs: number
    startupTimeoutMs: number
    perWorkerDurationMs: number
    trialDeadlineAt: string
    stopGraceMs: number
    evaluatorDrainMs: number
  }
  budget: { maxSubmissions: number; maxCostUnits?: number }
  board: { enabled: boolean }
  evaluator: { adapter: string; version: number; configSha256: string } | null
  selection: {
    direction: 'minimize' | 'maximize'
    tieBreak: ['earliestAccepted', 'candidateSha256']
  }
}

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

export type PeerTrialSchedulerState = 'running' | 'exited' | 'unknown'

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
 * The host-side private policy a launch may resolve; the scheduler entry the bridge starts.
 * `peerTrialScheduler` is the key that makes a pinned file a scheduler policy at all, so a policy
 * file for another purpose cannot be passed off as this one.
 */
export type PeerTrialSchedulerPolicy = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  peerTrialScheduler: { command: string; args: string[]; env?: Record<string, string> }
  controlPlane: { url: string; bearerFile: string }
}
