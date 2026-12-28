import {
  accessSync,
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { SpawnedProcess } from '../../../../../../shared/child-process/run-process'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import {
  PEER_TRIAL_ARCHIVE_ROOT_FLAG,
  PEER_TRIAL_JOURNAL_FILE,
  PEER_TRIAL_LAUNCH_MANIFEST_FILE,
  PEER_TRIAL_LAUNCH_MANIFEST_VERSION,
  PEER_TRIAL_LOG_FILE,
  PEER_TRIAL_PLAN_FILE,
  PEER_TRIAL_PLAN_V2_FILE,
  PEER_TRIAL_STATE_DIR,
  PEER_TRIAL_STOP_FILE,
  type PeerTrialLaunchManifest,
  type PeerTrialPlan,
  type PeerTrialSchedulerPolicy,
  type PeerTrialSchedulerState,
  type PeerTrialSupervision
} from '../../../../../../shared/peer-trial'
import { peerRefusal } from './peer-refusal'
import { defaultPeerSupervisorSeams, type PeerSupervisorSeams } from './peer-process-identity'

/**
 * The supervised scheduler process (M0 §8.2): the execution host starts it, records the exact OS
 * identity it created, and later signals that identity — never a pid it merely remembers. A pid can
 * be recycled by another process; a recorded start time cannot.
 *
 * Everything the module touches is a seam so the decisions are testable without a live scheduler.
 */
/** Scheduler environment: a small allowlist plus the policy's own non-credential values. */
const INHERITED_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LANGUAGE',
  'TZ',
  'USER',
  'LOGNAME'
] as const

/**
 * The non-credential locators a child `orca` CLI needs to find *this* runtime: they are paths to a
 * data root, never an authority, so the bearer file stays the scheduler's only credential.
 *
 * Why they are injected instead of left to the caller's policy: without them a host deployed on a
 * non-default root (`orca-dev`, a parallel instance, an `ORCA_USER_DATA` root) starts a scheduler
 * whose every CLI call exits `runtime_unavailable`, and the only workaround was hand-copying them
 * into a content-pinned policy file.
 */
const RUNTIME_LOCATOR_ENV = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'ORCA_USER_DATA',
  'ORCA_USER_DATA_PATH'
] as const

export type PeerSchedulerStart = {
  stateDir: string
  schedulerArgv: string[]
  supervision: PeerTrialSupervision
  startedAt: string
}

export function peerTrialStateDir(workingDir: string): string {
  return join(workingDir, PEER_TRIAL_STATE_DIR)
}

export function ensurePeerTrialStateDir(workingDir: string): string {
  const stateDir = peerTrialStateDir(workingDir)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  return stateDir
}

/** The plan the scheduler reads is durable before the scheduler exists, so a crash leaves it whole. */
export function writePeerTrialPlanFile(stateDir: string, plan: PeerTrialPlan): string {
  const file = plan.schemaVersion === 2 ? PEER_TRIAL_PLAN_V2_FILE : PEER_TRIAL_PLAN_FILE
  return writeDurableJson(join(stateDir, file), plan)
}

/** The runner may never read the database; a marker file is how "stop was accepted" reaches it. */
export function writePeerTrialStopMarker(
  stateDir: string,
  marker: Record<string, unknown>
): string {
  return writeDurableJson(join(stateDir, PEER_TRIAL_STOP_FILE), marker)
}

export function readPeerTrialJournalPath(stateDir: string): string {
  return join(stateDir, PEER_TRIAL_JOURNAL_FILE)
}

/**
 * Write the versioned handoff before the scheduler exists (`inputSchema: 2`).
 *
 * The manifest is the statement of what the bridge approved: one launch id, one plan digest, one
 * working directory and one archive root. The Runner reads it and refuses when its own resolution
 * disagrees, so an environment variable cannot quietly redirect evidence to another directory.
 */
export function writePeerTrialLaunchManifest(
  stateDir: string,
  manifest: PeerTrialLaunchManifest
): string {
  return writeDurableJson(join(stateDir, PEER_TRIAL_LAUNCH_MANIFEST_FILE), manifest)
}

export function launchPeerScheduler(options: {
  launchId: string
  workingDir: string
  planPath: string
  planSha256: string
  /** The archive root the launch was approved with; required by the versioned handoff. */
  archiveRoot: string
  policy: PeerTrialSchedulerPolicy
  seams?: Partial<PeerSupervisorSeams>
}): PeerSchedulerStart {
  const seams: PeerSupervisorSeams = { ...defaultPeerSupervisorSeams, ...options.seams }
  const { peerTrialScheduler: scheduler, controlPlane } = options.policy
  try {
    accessSync(scheduler.command, constants.X_OK)
  } catch {
    peerRefusal(
      CODES.capabilityMissing,
      `The pinned scheduler command (${scheduler.command}) is not an executable on this host.`,
      { reason: 'peer_scheduler_command_missing' }
    )
  }
  const stateDir = ensurePeerTrialStateDir(options.workingDir)
  const schedulerArgv = [
    scheduler.command,
    ...scheduler.args,
    '--launch-id',
    options.launchId,
    '--plan',
    options.planPath,
    '--state-dir',
    stateDir,
    ...('transport' in controlPlane
      ? ['--native-control-plane']
      : ['--control-plane-url', controlPlane.url, '--bearer-file', controlPlane.bearerFile]),
    // M3-ext (#612): the Forgejo write token reaches the integrator as a file path only.
    ...(options.policy.integrator?.forgejo
      ? ['--forgejo-bearer-file', options.policy.integrator.forgejo.bearerFile]
      : [])
  ]
  // Why the handoff is additive rather than a rewrite of the frozen argv: a scheduler that speaks
  // inputSchema 1 keeps exactly the argv it always had, while inputSchema 2 adds the approved
  // archive root and a manifest the Runner can verify. A silent argv change would break every old
  // deployment; a silent env fallback would let the environment replace the approved value.
  if (scheduler.inputSchema === 2) {
    writePeerTrialLaunchManifest(stateDir, {
      schemaVersion: PEER_TRIAL_LAUNCH_MANIFEST_VERSION,
      launchId: options.launchId,
      planSha256: options.planSha256,
      workingDir: options.workingDir,
      archiveRoot: options.archiveRoot,
      createdAt: seams.now().toISOString()
    })
    schedulerArgv.push(PEER_TRIAL_ARCHIVE_ROOT_FLAG, options.archiveRoot)
  }
  const logFd = openSync(join(stateDir, PEER_TRIAL_LOG_FILE), 'a', 0o600)
  let child: SpawnedProcess
  try {
    child = seams.spawn({
      program: schedulerArgv[0]!,
      args: schedulerArgv.slice(1),
      cwd: stateDir,
      env: schedulerEnvironment(scheduler.env, seams.resolveUserDataPath()),
      // Why detached: the scheduler owns a process group, so one signal reaches the scheduler and
      // everything it started, and an Orca restart does not take the trial down with it.
      detached: true,
      // Why both streams and not just stderr: the Runner reports a refusal as one JSON line on
      // stdout, so discarding stdout left a 0-byte `scheduler.log` and an exit that read as a
      // silent hang. Both descriptors are `O_APPEND`, so the lines keep their order in one file.
      stdio: ['ignore', logFd, logFd]
    })
  } finally {
    // The child holds the duplicate descriptor; the bridge must not keep the log open.
    closeSync(logFd)
  }
  child.unref()
  const pid = child.pid
  if (pid === undefined) {
    peerRefusal(
      CODES.capabilityMissing,
      'The supervised scheduler process was not created, so no trial was started.',
      { reason: 'peer_scheduler_spawn_failed' }
    )
  }
  const observation = seams.readProcessIdentity(pid, options.launchId)
  return {
    stateDir,
    schedulerArgv,
    supervision: {
      kind: 'process-group',
      pid,
      startTicks: observation.state === 'present' ? observation.identity.startTicks : null
    },
    startedAt: seams.now().toISOString()
  }
}

export function probePeerScheduler(
  supervision: PeerTrialSupervision | null,
  seams: PeerSupervisorSeams = defaultPeerSupervisorSeams
): { state: PeerTrialSchedulerState; observedAt: string } {
  const observedAt = seams.now().toISOString()
  if (!supervision || supervision.kind !== 'process-group') {
    return { state: 'unknown', observedAt }
  }
  // Why a zombie is not running: it has exited and its parent has not reaped it, so any claim about
  // the trial it supervised would be a claim about a dead process.
  const observed = seams.readProcessIdentity(supervision.pid)
  if (observed.state === 'absent') {
    return { state: 'exited', observedAt }
  }
  if (observed.state === 'unreadable' || observed.identity.state === 'Z') {
    return { state: observed.state === 'unreadable' ? 'unknown' : 'exited', observedAt }
  }
  if (observed.identity.processGroup !== supervision.pid) {
    return { state: 'unknown', observedAt }
  }
  if (supervision.startTicks !== null && observed.identity.startTicks !== supervision.startTicks) {
    // Same pid, different process: the one we started is gone and this one is not ours to stop.
    return { state: 'unknown', observedAt }
  }
  return { state: 'running', observedAt }
}

export type PeerStopSignal = { delivered: true } | { delivered: false; reason: string }

export function signalPeerSchedulerStop(
  supervision: PeerTrialSupervision | null,
  seams: PeerSupervisorSeams = defaultPeerSupervisorSeams
): PeerStopSignal {
  if (!supervision || supervision.kind !== 'process-group') {
    return { delivered: false, reason: 'no_recorded_scheduler' }
  }
  const observed = seams.readProcessIdentity(supervision.pid)
  if (observed.state === 'unreadable') {
    return { delivered: false, reason: 'scheduler_identity_unverifiable' }
  }
  if (observed.state === 'absent') {
    return { delivered: false, reason: 'scheduler_already_gone' }
  }
  // Why a zombie counts as gone: the process has exited and only its parent has not reaped it, so a
  // signal would report a delivery that changed nothing about the trial.
  if (observed.identity.state === 'Z') {
    return { delivered: false, reason: 'scheduler_already_gone' }
  }
  if (supervision.startTicks === null) {
    return { delivered: false, reason: 'scheduler_identity_unverifiable' }
  }
  if (
    observed.identity.processGroup !== supervision.pid ||
    observed.identity.startTicks !== supervision.startTicks
  ) {
    return { delivered: false, reason: 'scheduler_identity_mismatch' }
  }
  const signal = seams.signalProcessGroup(supervision.pid, 'SIGTERM')
  if (signal === 'gone') {
    return { delivered: false, reason: 'scheduler_already_gone' }
  }
  if (signal === 'failed') {
    return { delivered: false, reason: 'scheduler_signal_failed' }
  }
  return { delivered: true }
}

function schedulerEnvironment(
  extra: Record<string, string> | undefined,
  userDataPath: string | null
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of [...INHERITED_ENV, ...RUNTIME_LOCATOR_ENV]) {
    const value = process.env[name]
    if (value !== undefined) {
      env[name] = value
    }
  }
  // Why the exact data root and not only the XDG base: the CLI resolves `ORCA_USER_DATA_PATH`
  // before any platform default, so it is the one name that agrees with a runtime whose data lives
  // outside `$XDG_CONFIG_HOME/orca`. The policy is spread last: a host that still pins a value wins.
  if (userDataPath !== null) {
    env.ORCA_USER_DATA_PATH = userDataPath
  }
  return { ...env, ...extra }
}

function writeDurableJson(path: string, value: unknown): string {
  const fd = openSync(path, 'w', 0o600)
  try {
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  const directoryFd = openSync(dirname(path), 'r')
  try {
    fsyncSync(directoryFd)
  } finally {
    closeSync(directoryFd)
  }
  return path
}
