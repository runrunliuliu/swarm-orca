import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
import { PEER_TEST_PID, fakeSupervisor, peerPlanFixture } from './peer-bridge.test-fixture'

const roots: string[] = []

afterEach(() => {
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

const POLICY: PeerTrialSchedulerPolicy = {
  schemaVersion: 1,
  peerTrialScheduler: { command: process.execPath, args: ['--mode', 'trial'] },
  controlPlane: { url: 'http://127.0.0.1:9', bearerFile: '/run/peer/bearer' }
}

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
