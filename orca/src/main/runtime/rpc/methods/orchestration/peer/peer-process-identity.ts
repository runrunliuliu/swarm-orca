import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAppEnvironment, hasAppEnvironment } from '../../../../../../shared/app-environment'
import {
  runProcessSync,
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
  readProcessIdentity: (pid: number, expectedLaunchId?: string) => PeerProcessObservation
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
 * Linux exposes kernel start ticks and the process group in `/proc/<pid>/stat`.
 * The `comm` field may contain spaces and parentheses.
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

function readDarwinIdentity(pid: number, expectedLaunchId?: string): PeerProcessObservation {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { state: 'absent' }
  }
  try {
    const result = runProcessSync({
      program: '/bin/ps',
      args: ['-ww', '-p', String(pid), '-o', 'pgid=', '-o', 'stat=', '-o', 'lstart=', '-o', 'command='],
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      timeoutMs: 1_000
    })
    if (result.code === 0) {
      const row = /^\s*(\d+)\s+(\S+)\s+(.{24})\s+(.+)$/.exec(result.stdout.trim())
      if (!row) {
        return { state: 'unreadable' }
      }
      const [, group, status, startedAt, command] = row
      const state = status.charAt(0)
      const processGroup = Number(group)
      if (state === 'Z') {
        return { state: 'present', identity: { state, processGroup, startTicks: null } }
      }
      // ps rounds start times to seconds, so also require the unique launch ID passed to the scheduler.
      const launchId = /(?:^|\s)--launch-id\s+(\S+)(?=\s|$)/.exec(command)?.[1]
      if (!launchId || (expectedLaunchId !== undefined && launchId !== expectedLaunchId)) {
        return { state: 'unreadable' }
      }
      return {
        state: 'present',
        identity: { state, processGroup, startTicks: `darwin:${startedAt}:${launchId}` }
      }
    }
    // A failed ps lookup alone does not prove exit.
    process.kill(pid, 0)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return { state: 'absent' }
    }
  }
  return { state: 'unreadable' }
}

export const defaultPeerSupervisorSeams: PeerSupervisorSeams = {
  spawn: spawnProcess,
  readProcessIdentity: (pid, expectedLaunchId) => {
    if (process.platform === 'linux') {
      return readProcIdentity(pid)
    }
    if (process.platform === 'darwin') {
      return readDarwinIdentity(pid, expectedLaunchId)
    }
    return { state: 'unreadable' }
  },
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
