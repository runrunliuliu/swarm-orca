import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import type { PeerTrialSchedulerPolicy } from '../../../../../../shared/peer-trial'
import {
  ensurePeerTrialStateDir,
  launchPeerScheduler,
  probePeerScheduler,
  readPeerTrialJournalPath,
  signalPeerSchedulerStop,
  writePeerTrialPlanFile,
  writePeerTrialStopMarker
} from './peer-supervisor'
import { defaultPeerSupervisorSeams, readProcIdentity } from './peer-process-identity'
import {
  PEER_TEST_PID,
  PEER_TEST_USER_DATA,
  fakeSupervisor,
  peerPlanFixture
} from './peer-bridge.test-fixture'

const roots: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-supervisor-'))
  roots.push(root)
  return root
}

/** A `/proc/<pid>/stat` line long enough to carry the start time (field 22). */
function statLine(pid: number, state: string, processGroup: number, startTicks: string): string {
  const tail = [state, '1', String(processGroup), String(processGroup), '0', '-1', '4194304']
  // Fields 3..9 are the tail; 10..21 fill 12 more, so the start time lands in field 22.
  const middle = Array.from({ length: 12 }, (_, index) => String(index + 1))
  return `${pid} (node worker) ${[...tail, ...middle, startTicks, '0', '0'].join(' ')}\n`
}

const POLICY = {
  schemaVersion: 1,
  peerTrialScheduler: { command: process.execPath, args: ['--mode', 'trial'] },
  controlPlane: { url: 'http://127.0.0.1:9', bearerFile: '/run/peer/bearer' }
} satisfies PeerTrialSchedulerPolicy

describe('scheduler process identity', () => {
  it('reads the state, process group and start time from /proc/<pid>/stat', () => {
    const procRoot = tempDir()
    const dir = join(procRoot, String(PEER_TEST_PID))
    mkdirSync(dir)
    writeFileSync(join(dir, 'stat'), statLine(PEER_TEST_PID, 'S', PEER_TEST_PID, '98765'))
    expect(readProcIdentity(PEER_TEST_PID, procRoot)).toEqual({
      state: 'present',
      identity: { state: 'S', processGroup: PEER_TEST_PID, startTicks: '98765' }
    })
  })

  it('reports a missing process as absent and a malformed line as unreadable', () => {
    const procRoot = tempDir()
    expect(readProcIdentity(PEER_TEST_PID, procRoot)).toEqual({ state: 'absent' })
    const dir = join(procRoot, '77')
    mkdirSync(dir)
    writeFileSync(join(dir, 'stat'), 'not a stat line\n')
    expect(readProcIdentity(77, procRoot)).toEqual({ state: 'unreadable' })
  })
})

describe('scheduler supervision decisions', () => {
  const running = {
    state: 'present' as const,
    identity: { state: 'S', processGroup: PEER_TEST_PID, startTicks: '123456' }
  }

  it('reads a re-identified process group as running', () => {
    const seams = { ...defaultPeerSupervisorSeams, readProcessIdentity: () => running }
    expect(
      probePeerScheduler({ kind: 'process-group', pid: PEER_TEST_PID, startTicks: '123456' }, seams)
        .state
    ).toBe('running')
  })

  it('reports exited, unknown and unverifiable as three different facts', () => {
    const base = { kind: 'process-group' as const, pid: PEER_TEST_PID, startTicks: '123456' }
    const absent = {
      ...defaultPeerSupervisorSeams,
      readProcessIdentity: () => ({ state: 'absent' as const })
    }
    expect(probePeerScheduler(base, absent).state).toBe('exited')
    const zombie = {
      ...defaultPeerSupervisorSeams,
      readProcessIdentity: () => ({
        state: 'present' as const,
        identity: { state: 'Z', processGroup: PEER_TEST_PID, startTicks: '123456' }
      })
    }
    expect(probePeerScheduler(base, zombie).state).toBe('exited')
    const recycled = {
      ...defaultPeerSupervisorSeams,
      readProcessIdentity: () => ({
        state: 'present' as const,
        identity: { state: 'S', processGroup: PEER_TEST_PID, startTicks: '999999' }
      })
    }
    expect(probePeerScheduler(base, recycled).state).toBe('unknown')
    const unreadable = {
      ...defaultPeerSupervisorSeams,
      readProcessIdentity: () => ({ state: 'unreadable' as const })
    }
    expect(probePeerScheduler(base, unreadable).state).toBe('unknown')
    expect(probePeerScheduler({ kind: 'none' }, unreadable).state).toBe('unknown')
  })

  it('signals only a process group it can still re-identify', () => {
    const seams = { ...fakeSupervisor().seams }
    expect(
      signalPeerSchedulerStop(
        { kind: 'process-group', pid: PEER_TEST_PID, startTicks: '123456' },
        seams
      )
    ).toEqual({ delivered: true })

    expect(signalPeerSchedulerStop({ kind: 'none' }, seams)).toEqual({
      delivered: false,
      reason: 'no_recorded_scheduler'
    })
    const absent = { ...seams, readProcessIdentity: () => ({ state: 'absent' as const }) }
    expect(
      signalPeerSchedulerStop(
        { kind: 'process-group', pid: PEER_TEST_PID, startTicks: null },
        absent
      )
    ).toEqual({ delivered: false, reason: 'scheduler_already_gone' })
    const recycled = {
      ...seams,
      readProcessIdentity: () => ({
        state: 'present' as const,
        identity: { state: 'S', processGroup: PEER_TEST_PID, startTicks: 'nope' }
      })
    }
    expect(
      signalPeerSchedulerStop(
        { kind: 'process-group', pid: PEER_TEST_PID, startTicks: '123456' },
        recycled
      )
    ).toEqual({ delivered: false, reason: 'scheduler_identity_mismatch' })
    const zombie = {
      ...seams,
      readProcessIdentity: () => ({
        state: 'present' as const,
        identity: { state: 'Z', processGroup: PEER_TEST_PID, startTicks: '123456' }
      })
    }
    expect(
      signalPeerSchedulerStop(
        { kind: 'process-group', pid: PEER_TEST_PID, startTicks: '123456' },
        zombie
      )
    ).toEqual({ delivered: false, reason: 'scheduler_already_gone' })
    const unreadable = { ...seams, readProcessIdentity: () => ({ state: 'unreadable' as const }) }
    expect(
      signalPeerSchedulerStop(
        { kind: 'process-group', pid: PEER_TEST_PID, startTicks: null },
        unreadable
      )
    ).toEqual({ delivered: false, reason: 'scheduler_identity_unverifiable' })
  })
})

describe('supervised scheduler launch', () => {
  it('records the state dir, plan path and control-plane bearer file, never a token', () => {
    const root = tempDir()
    const plan = peerPlanFixture()
    const stateDir = ensurePeerTrialStateDir(root)
    const planPath = writePeerTrialPlanFile(stateDir, plan)
    const fake = fakeSupervisor()
    const start = launchPeerScheduler({
      launchId: 'peertrial_abc123',
      workingDir: root,
      planPath,
      planSha256: 'f'.repeat(64),
      archiveRoot: join(root, 'archive'),
      policy: POLICY,
      seams: fake.seams
    })
    expect(start.stateDir).toBe(stateDir)
    expect(start.supervision).toEqual({
      kind: 'process-group',
      pid: PEER_TEST_PID,
      startTicks: '123456'
    })
    expect(start.schedulerArgv).toEqual(
      expect.arrayContaining([
        process.execPath,
        '--launch-id',
        'peertrial_abc123',
        '--plan',
        planPath,
        '--state-dir',
        stateDir,
        '--control-plane-url',
        POLICY.controlPlane.url,
        '--bearer-file',
        POLICY.controlPlane.bearerFile
      ])
    )
    const spawnSpec = fake.spawned[0]!
    expect(spawnSpec.detached).toBe(true)
    // The bearer is read from its file by the scheduler; no token enters the environment.
    expect(JSON.stringify(spawnSpec.env ?? {})).not.toContain('bearer-secret')
    expect(readFileSync(planPath, 'utf8')).toContain('trial-alpha')
    expect(statSync(stateDir).isDirectory()).toBe(true)
    expect(readPeerTrialJournalPath(stateDir)).toContain('journal.v1.jsonl')
  })

  it('passes the Forgejo write token to the scheduler as a bearer file path only', () => {
    const root = tempDir()
    const stateDir = ensurePeerTrialStateDir(root)
    const planPath = writePeerTrialPlanFile(stateDir, peerPlanFixture())
    const fake = fakeSupervisor()
    const start = launchPeerScheduler({
      launchId: 'peertrial_abc123',
      workingDir: root,
      planPath,
      planSha256: 'f'.repeat(64),
      archiveRoot: join(root, 'archive'),
      policy: {
        ...POLICY,
        integrator: { forgejo: { bearerFile: '/run/peer/forgejo-bearer' } }
      },
      seams: fake.seams
    })
    // M3-ext (#612): the path travels in argv; the token itself stays inside the file and
    // out of the environment, exactly like the control-plane bearer.
    expect(start.schedulerArgv).toEqual(
      expect.arrayContaining(['--forgejo-bearer-file', '/run/peer/forgejo-bearer'])
    )
    const argvText = start.schedulerArgv.join(' ')
    expect(argvText).not.toContain('forgejo-write-token')
    expect(JSON.stringify(fake.spawned[0]!.env ?? {})).not.toContain('forgejo')
  })

  it('omits the Forgejo bearer flag when the policy does not declare one', () => {
    const root = tempDir()
    const stateDir = ensurePeerTrialStateDir(root)
    const planPath = writePeerTrialPlanFile(stateDir, peerPlanFixture())
    const fake = fakeSupervisor()
    const start = launchPeerScheduler({
      launchId: 'peertrial_abc123',
      workingDir: root,
      planPath,
      planSha256: 'f'.repeat(64),
      archiveRoot: join(root, 'archive'),
      policy: POLICY,
      seams: fake.seams
    })
    expect(start.schedulerArgv).not.toContain('--forgejo-bearer-file')
  })

  it('spawns the native transport when the policy names it instead of a URL', () => {
    const root = tempDir()
    const stateDir = ensurePeerTrialStateDir(root)
    const planPath = writePeerTrialPlanFile(stateDir, peerPlanFixture())
    const fake = fakeSupervisor()
    const start = launchPeerScheduler({
      launchId: 'peertrial_abc123',
      workingDir: root,
      planPath,
      planSha256: 'f'.repeat(64),
      archiveRoot: join(root, 'archive'),
      policy: {
        schemaVersion: 1,
        peerTrialScheduler: { command: process.execPath, args: ['--mode', 'trial'] },
        controlPlane: { transport: 'orca-cli' }
      },
      seams: fake.seams
    })
    // The Runner's native calls already go through `plan.runtime.cli`; the flag says so, and no
    // URL/bearer pair may travel with it (the two forms are mutually exclusive in the Runner).
    expect(start.schedulerArgv).toContain('--native-control-plane')
    expect(start.schedulerArgv).not.toContain('--control-plane-url')
    expect(start.schedulerArgv).not.toContain('--bearer-file')
  })

  it('sends both scheduler streams to the trial log instead of discarding stdout', () => {
    const root = tempDir()
    const stateDir = ensurePeerTrialStateDir(root)
    const planPath = writePeerTrialPlanFile(stateDir, peerPlanFixture())
    const fake = fakeSupervisor()
    launchPeerScheduler({
      launchId: 'peertrial_abc123',
      workingDir: root,
      planPath,
      planSha256: 'f'.repeat(64),
      archiveRoot: join(root, 'archive'),
      policy: POLICY,
      seams: fake.seams
    })
    const stdio = fake.spawned[0]!.stdio as (string | number)[]
    // Why both: the Runner reports a refusal on stdout, so a log that only carries stderr records
    // the exit and nothing about why — which is what a silent failure looked like.
    expect(stdio[0]).toBe('ignore')
    expect(typeof stdio[1]).toBe('number')
    expect(stdio[2]).toBe(stdio[1])
    expect(statSync(join(stateDir, 'scheduler.log')).isFile()).toBe(true)
  })

  it('injects the host runtime locators without copying an unrelated variable', () => {
    vi.stubEnv('XDG_CONFIG_HOME', '/custom/config')
    vi.stubEnv('XDG_DATA_HOME', '/custom/data-home')
    vi.stubEnv('ORCA_USER_DATA', '/custom/data')
    vi.stubEnv('PEER_UNRELATED_SETTING', 'must-not-reach-the-child')
    const root = tempDir()
    const stateDir = ensurePeerTrialStateDir(root)
    const planPath = writePeerTrialPlanFile(stateDir, peerPlanFixture())
    const fake = fakeSupervisor()
    launchPeerScheduler({
      launchId: 'peertrial_abc123',
      workingDir: root,
      planPath,
      planSha256: 'f'.repeat(64),
      archiveRoot: join(root, 'archive'),
      policy: POLICY,
      seams: fake.seams
    })
    const env = fake.spawned[0]!.env ?? {}
    // Why the exact path: the CLI resolves ORCA_USER_DATA_PATH before any XDG default, so it is the
    // only name that reaches a runtime whose data root is not `$XDG_CONFIG_HOME/orca`.
    expect(env.ORCA_USER_DATA_PATH).toBe(PEER_TEST_USER_DATA)
    expect(env.XDG_CONFIG_HOME).toBe('/custom/config')
    expect(env.XDG_DATA_HOME).toBe('/custom/data-home')
    expect(env.ORCA_USER_DATA).toBe('/custom/data')
    expect(env).not.toHaveProperty('PEER_UNRELATED_SETTING')
  })

  it('lets the pinned policy override an injected locator', () => {
    const root = tempDir()
    const stateDir = ensurePeerTrialStateDir(root)
    const planPath = writePeerTrialPlanFile(stateDir, peerPlanFixture())
    const fake = fakeSupervisor()
    launchPeerScheduler({
      launchId: 'peertrial_abc123',
      workingDir: root,
      planPath,
      planSha256: 'f'.repeat(64),
      archiveRoot: join(root, 'archive'),
      policy: {
        ...POLICY,
        peerTrialScheduler: {
          ...POLICY.peerTrialScheduler,
          env: { ORCA_USER_DATA_PATH: '/pinned/root' }
        }
      },
      seams: fake.seams
    })
    expect(fake.spawned[0]!.env?.ORCA_USER_DATA_PATH).toBe('/pinned/root')
  })

  it('refuses a scheduler command that is not executable on this host', () => {
    const root = tempDir()
    const stateDir = ensurePeerTrialStateDir(root)
    const planPath = writePeerTrialPlanFile(stateDir, peerPlanFixture())
    let code: string | undefined
    try {
      launchPeerScheduler({
        launchId: 'peertrial_abc123',
        workingDir: root,
        planPath,
        planSha256: 'f'.repeat(64),
        archiveRoot: join(root, 'archive'),
        policy: { ...POLICY, peerTrialScheduler: { command: join(root, 'absent'), args: [] } },
        seams: fakeSupervisor().seams
      })
    } catch (error) {
      code = error instanceof OrchestrationError ? error.code : 'other'
    }
    expect(code).toBe(CODES.capabilityMissing)
  })

  it('writes the stop marker durably in the trial state directory', () => {
    const root = tempDir()
    const stateDir = ensurePeerTrialStateDir(root)
    const path = writePeerTrialStopMarker(stateDir, { launchId: 'peertrial_abc123' })
    expect(path).toBe(join(stateDir, 'stop.v1.json'))
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ launchId: 'peertrial_abc123' })
  })
})
