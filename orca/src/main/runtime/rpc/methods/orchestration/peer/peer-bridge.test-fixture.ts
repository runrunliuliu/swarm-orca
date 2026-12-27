import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ProcessSpec,
  SpawnedProcess
} from '../../../../../../shared/child-process/run-process'
import type {
  PeerTrialPlan,
  PeerTrialPlanV1,
  PeerTrialRef
} from '../../../../../../shared/peer-trial'
import {
  peerTrialPlanSha256,
  peerTrialPromptSha256
} from '../../../../../../shared/peer-trial-plan-hash'
import type { PeerSupervisorSeams } from './peer-process-identity'

export const PEER_BEARER_SECRET = 'bearer-secret-that-must-never-be-echoed'
export const PEER_TEST_PID = 424_242
/** The data root the fake host published its runtime metadata in. */
export const PEER_TEST_USER_DATA = '/data/orca-test-user-data'

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** A plan that validates; each test overrides only the field it is about. */
export function peerPlanFixture(overrides: Partial<PeerTrialPlanV1> = {}): PeerTrialPlan {
  const prompt = 'Summarise the repository in one paragraph.'
  const base: PeerTrialPlanV1 = {
    schemaVersion: 1,
    trialId: 'trial-alpha',
    task: { prompt, promptSha256: peerTrialPromptSha256(prompt) },
    runtime: { cli: 'orca', agent: 'codex', model: 'gpt-5.3-codex' },
    baseline: {
      repo: '/srv/scaffold',
      baseSha: 'a'.repeat(40),
      scaffoldSha: 'b'.repeat(40)
    },
    members: [
      { memberId: 'peer-1', group: 'team-a', order: 0, grantRef: peerRef('/srv/policy.json') },
      { memberId: 'peer-2', group: 'team-a', order: 1, grantRef: peerRef('/srv/policy.json') },
      { memberId: 'peer-3', group: 'team-b', order: 0, grantRef: peerRef('/srv/policy.json') }
    ],
    limits: {
      maxWorkers: 2,
      controllerLimit: 1,
      launchSkewMs: 30_000,
      startupTimeoutMs: 120_000,
      perWorkerDurationMs: 900_000,
      trialDeadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
      stopGraceMs: 30_000,
      evaluatorDrainMs: 60_000
    },
    budget: { maxSubmissions: 12 },
    board: { enabled: false },
    evaluator: null,
    selection: { direction: 'maximize', tieBreak: ['earliestAccepted', 'candidateSha256'] }
  }
  return { ...base, ...overrides }
}

export function peerRef(path: string): PeerTrialRef {
  return { path, sha256: 'c'.repeat(64) }
}

export type PeerWorkspaceFixture = {
  root: string
  workingDir: string
  archiveDir: string
  policyPath: string
  refs: PeerTrialRef[]
  bearerFile: string
  cleanup: () => void
}

/**
 * A host-shaped workspace: two distinct directories, one pinned policy document that names the
 * scheduler entry, and a bearer file whose content must never reach a response.
 */
export function peerWorkspaceFixture(): PeerWorkspaceFixture {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-'))
  const workingDir = join(root, 'work')
  const archiveDir = join(root, 'archive')
  mkdirSync(workingDir, { recursive: true })
  mkdirSync(archiveDir, { recursive: true })
  const bearerFile = join(root, 'control-plane-bearer')
  writeFileSync(bearerFile, PEER_BEARER_SECRET, { mode: 0o600 })
  const policyPath = join(root, 'peer-policy.json')
  const policy = {
    schemaVersion: 1,
    peerTrialScheduler: { command: process.execPath, args: [] },
    controlPlane: { url: 'http://127.0.0.1:9', bearerFile }
  }
  const content = `${JSON.stringify(policy, null, 2)}\n`
  writeFileSync(policyPath, content, { mode: 0o600 })
  return {
    root,
    workingDir,
    archiveDir,
    policyPath,
    refs: [{ path: policyPath, sha256: sha256Text(content) }],
    bearerFile,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

export function peerLaunchRequestFixture(
  workspace: PeerWorkspaceFixture,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const plan = peerPlanFixture()
  return {
    schemaVersion: 1,
    plan,
    planSha256: peerTrialPlanSha256(plan),
    workingDir: workspace.workingDir,
    archiveDir: workspace.archiveDir,
    authorization: { refs: workspace.refs },
    idempotencyKey: 'idem-key-alpha-0001',
    ...overrides
  }
}

export type FakeSupervisor = {
  seams: PeerSupervisorSeams
  spawned: ProcessSpec[]
  /** Flip the fake process table, so a test can observe a scheduler that went away. */
  setAlive: (alive: boolean) => void
  signals: NodeJS.Signals[]
  setSignalResult: (result: 'sent' | 'gone' | 'failed') => void
  setStartTicks: (ticks: string) => void
}

const FAKE_CHILD = {
  pid: PEER_TEST_PID,
  connected: false,
  killed: false,
  exitCode: null,
  signalCode: null,
  stdin: null,
  stdout: null,
  stderr: null,
  unref: () => undefined,
  on: () => FAKE_CHILD,
  once: () => FAKE_CHILD,
  kill: () => true
}

export function fakeSupervisor(): FakeSupervisor {
  const spawned: ProcessSpec[] = []
  const signals: NodeJS.Signals[] = []
  let alive = true
  let signalResult: 'sent' | 'gone' | 'failed' = 'sent'
  let startTicks = '123456'
  const seams: PeerSupervisorSeams = {
    spawn: (spec) => {
      spawned.push(spec)
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the scheduler path only reads pid/unref; the fake carries those and no stream is touched.
      return FAKE_CHILD as unknown as SpawnedProcess
    },
    readProcessIdentity: () =>
      alive
        ? {
            state: 'present',
            identity: { state: 'S', processGroup: PEER_TEST_PID, startTicks }
          }
        : { state: 'absent' },
    signalProcessGroup: (_pid, signal) => {
      signals.push(signal)
      if (signalResult === 'sent') {
        alive = false
      }
      return signalResult
    },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    resolveUserDataPath: () => PEER_TEST_USER_DATA
  }
  return {
    seams,
    spawned,
    signals,
    setAlive: (value) => {
      alive = value
    },
    setSignalResult: (value) => {
      signalResult = value
    },
    setStartTicks: (value) => {
      startTicks = value
    }
  }
}
