import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAppEnvironment, hasAppEnvironment } from '../../../../../../shared/app-environment'
import {
  spawnProcess,
  type ProcessSpec,
  type SpawnedProcess
} from '../../../../../../shared/child-process/run-process'

export type PeerProcessIdentity = {
  /** One of the kernel's state letters (`R`, `S`, `Z`, …). */
  state: string
  processGroup: number
  startTicks: string | null
}

export type PeerProcessObservation =
  | { state: 'present'; identity: PeerProcessIdentity }
  | { state: 'absent' }
  | { state: 'unreadable' }

export type PeerSupervisorSeams = {
  spawn: (spec: ProcessSpec) => SpawnedProcess
  readProcessIdentity: (pid: number) => PeerProcessObservation
  signalProcessGroup: (pid: number, signal: NodeJS.Signals) => 'sent' | 'gone' | 'failed'
  now: () => Date
  /**
   * The data root this host published its runtime metadata in, so the child `orca` CLI resolves the
   * same runtime. `null` when the host has no app environment to name one (a bare process), and a
   * launch then inherits only the locator variables the environment already carries.
   */
  resolveUserDataPath: () => string | null
}

/**
 * `/proc/<pid>/stat`, because it is the only interface that carries the process start time and the
 * process group without trusting a name. The `comm` field may contain spaces and parentheses, so
 * every field is read after its closing parenthesis.
 */
export function readProcIdentity(pid: number, procRoot = '/proc'): PeerProcessObservation {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { state: 'absent' }
  }
  let stat: string
  try {
    stat = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'absent' }
    }
    return { state: 'unreadable' }
  }
  const close = stat.lastIndexOf(')')
  // Why: on a host with no procfs (macOS) the read succeeds only for an unrelated path; a line
  // without the field layout is not evidence about a process.
  if (close === -1) {
    return { state: 'unreadable' }
  }
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)
  const state = fields[0]
  const processGroup = Number(fields[2])
  const startTicks = fields[19]
  if (!state || !Number.isSafeInteger(processGroup) || !startTicks) {
    return { state: 'unreadable' }
  }
  return { state: 'present', identity: { state, processGroup, startTicks } }
}

export const defaultPeerSupervisorSeams: PeerSupervisorSeams = {
  spawn: spawnProcess,
  readProcessIdentity: (pid) =>
    process.platform === 'linux' ? readProcIdentity(pid) : { state: 'unreadable' },
  signalProcessGroup: (pid, signal) => {
    try {
      process.kill(-pid, signal)
      return 'sent'
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'failed'
    }
  },
  now: () => new Date(),
  resolveUserDataPath: () => (hasAppEnvironment() ? getAppEnvironment().getPath('userData') : null)
}
