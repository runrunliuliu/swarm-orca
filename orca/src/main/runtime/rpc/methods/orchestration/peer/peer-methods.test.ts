import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RpcContext } from '../../../core'
import { OrchestrationDb } from '../../../../orchestration/db'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import {
  PEER_TRIAL_RUNTIME_CAPABILITY,
  type PeerTrialLaunchResult,
  type PeerTrialStatusResult,
  type PeerTrialStopResult
} from '../../../../../../shared/peer-trial'
import { RUNTIME_CAPABILITIES } from '../../../../../../shared/protocol-version'
import { ALL_RPC_METHODS } from '../../../methods'
import { runPeerLaunch } from './peer-launch-method'
import { runPeerStatus } from './peer-status-method'
import { runPeerStop } from './peer-stop-method'
import { assertPeerControllerRoleAvailable } from './peer-runtime-support'
import {
  PEER_BEARER_SECRET,
  PEER_TEST_PID,
  fakeSupervisor,
  peerLaunchRequestFixture,
  peerPlanFixture,
  peerWorkspaceFixture,
  sha256Text,
  type FakeSupervisor,
  type PeerWorkspaceFixture
} from './peer-bridge.test-fixture'
import { peerTrialPlanSha256 } from '../../../../../../shared/peer-trial-plan-hash'

type Harness = {
  ctx: RpcContext
  db: OrchestrationDb
  workspace: PeerWorkspaceFixture
  supervisor: FakeSupervisor
  effects: () => number
  seams: Parameters<typeof runPeerLaunch>[2]
}

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

function harness(): Harness {
  const workspace = peerWorkspaceFixture()
  const db = new OrchestrationDb(':memory:')
  let effects = 0
  const supervisor = fakeSupervisor()
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handlers read only the orchestration database and markMutationEffectPossible from this context.
  const ctx = {
    runtime: { getOrchestrationDb: () => db },
    markMutationEffectPossible: () => {
      effects += 1
    }
  } as unknown as RpcContext
  cleanups.push(() => {
    db.close()
    workspace.cleanup()
  })
  return {
    ctx,
    db,
    workspace,
    supervisor,
    effects: () => effects,
    seams: { supervisor: supervisor.seams }
  }
}

function refusal(run: () => unknown): { code: string; data?: unknown } {
  try {
    run()
  } catch (error) {
    if (error instanceof OrchestrationError) {
      return { code: error.code, data: error.data }
    }
    throw error
  }
  throw new Error('expected a refusal, got a result')
}

async function refusalOf(run: () => Promise<unknown>): Promise<{ code: string; data?: unknown }> {
  try {
    await run()
  } catch (error) {
    if (error instanceof OrchestrationError) {
      return { code: error.code, data: error.data }
    }
    throw error
  }
  throw new Error('expected a refusal, got a result')
}

/**
 * D-level coverage of the three bridge verbs: the frozen refusal codes, idempotent replay, plan
 * binding, N1's dependency, and the rule that no credential reaches a response. The scheduler is a
 * seam here; the real process half is `peer-launch.integration.test.ts`.
 */
describe('peer bridge contract', () => {
  let h: Harness

  beforeEach(() => {
    h = harness()
  })

  it('is advertised as its own capability and registers all three verbs', () => {
    expect(PEER_TRIAL_RUNTIME_CAPABILITY).toBe('orchestration.peer.v1')
    expect(RUNTIME_CAPABILITIES).toContain(PEER_TRIAL_RUNTIME_CAPABILITY)
    const names = ALL_RPC_METHODS.map((method) => method.name)
    expect(names).toEqual(
      expect.arrayContaining([
        'orchestration.peerLaunch',
        'orchestration.peerStatus',
        'orchestration.peerStop'
      ])
    )
  })

  it('refuses an unknown schema version and an unknown member before reading anything else', async () => {
    const request = peerLaunchRequestFixture(h.workspace)
    await expect(
      refusalOf(() => runPeerLaunch({ ...request, schemaVersion: 2 }, h.ctx, h.seams))
    ).resolves.toMatchObject({ code: CODES.schemaUnsupported })
    await expect(
      refusalOf(() => runPeerLaunch({ ...request, token: 'secret' }, h.ctx, h.seams))
    ).resolves.toMatchObject({ code: CODES.schemaUnsupported })
    await expect(refusalOf(() => runPeerLaunch(null, h.ctx, h.seams))).resolves.toMatchObject({
      code: CODES.schemaUnsupported
    })
  })

  it('refuses to launch when the controller role is missing, instead of running bare shells', () => {
    expect(() => assertPeerControllerRoleAvailable([PEER_TRIAL_RUNTIME_CAPABILITY])).toThrow(
      /controller role/
    )
    expect(refusal(() => assertPeerControllerRoleAvailable([])).code).toBe(
      CODES.controllerUnsupported
    )
    expect(() =>
      assertPeerControllerRoleAvailable(['orchestration.controller-launch.v1'])
    ).not.toThrow()
  })

  it('launches once, answers a replay without a second effect, and keeps the key bound to one plan', async () => {
    const request = peerLaunchRequestFixture(h.workspace)
    const first = await runPeerLaunch(request, h.ctx, h.seams)
    expect(first).toMatchObject({
      state: 'accepted',
      effectsApplied: true,
      resolved: { peers: 3, runs: 2, worktrees: 3, workerLimit: 2, controllerLimit: 1 }
    })
    expect(h.supervisor.spawned).toHaveLength(1)
    expect(h.effects()).toBe(1)

    const replay = await runPeerLaunch(request, h.ctx, h.seams)
    expect(replay.launchId).toBe(first.launchId)
    expect(replay.effectsApplied).toBe(false)
    expect(h.supervisor.spawned).toHaveLength(1)

    const changed = peerPlanFixture({ trialId: 'trial-beta' })
    const mismatch = await refusalOf(() =>
      runPeerLaunch(
        { ...request, plan: changed, planSha256: peerTrialPlanSha256(changed) },
        h.ctx,
        h.seams
      )
    )
    expect(mismatch.code).toBe(CODES.planHashMismatch)
    expect(mismatch.data).toMatchObject({ launchId: first.launchId })
  })

  it('replays the recorded launch even after the plan deadline has passed', async () => {
    const request = peerLaunchRequestFixture(h.workspace)
    const first = await runPeerLaunch(request, h.ctx, h.seams)
    const later = await runPeerLaunch(request, h.ctx, {
      ...h.seams,
      now: () => Date.now() + 2 * 3_600_000
    })
    expect(later.launchId).toBe(first.launchId)
    expect(later.effectsApplied).toBe(false)
  })

  it('replays the recorded launch even after its working directory is gone', async () => {
    const request = peerLaunchRequestFixture(h.workspace)
    const first = await runPeerLaunch(request, h.ctx, h.seams)
    rmSync(h.workspace.workingDir, { recursive: true, force: true })
    const replay = await runPeerLaunch(request, h.ctx, h.seams)
    expect(replay.launchId).toBe(first.launchId)
    expect(replay.effectsApplied).toBe(false)
  })

  it('refuses a second key for a plan that is already launching', async () => {
    const request = peerLaunchRequestFixture(h.workspace)
    const first = await runPeerLaunch(request, h.ctx, h.seams)
    const second = await refusalOf(() =>
      runPeerLaunch({ ...request, idempotencyKey: 'idem-key-alpha-0002' }, h.ctx, h.seams)
    )
    expect(second.code).toBe(CODES.launchExists)
    expect(second.data).toMatchObject({ launchId: first.launchId })
  })

  it('refuses a plan hash that does not name the plan', async () => {
    const request = peerLaunchRequestFixture(h.workspace, { planSha256: 'e'.repeat(64) })
    await expect(refusalOf(() => runPeerLaunch(request, h.ctx, h.seams))).resolves.toMatchObject({
      code: CODES.planHashMismatch
    })
    expect(h.supervisor.spawned).toHaveLength(0)
  })

  it('refuses a stale authorization pin and a policy that would carry a credential', async () => {
    const stale = peerLaunchRequestFixture(h.workspace, {
      authorization: {
        refs: [{ path: h.workspace.policyPath, sha256: 'f'.repeat(64) }]
      }
    })
    await expect(refusalOf(() => runPeerLaunch(stale, h.ctx, h.seams))).resolves.toMatchObject({
      code: CODES.planInvalid
    })

    const credentialPolicy = join(h.workspace.root, 'credential-policy.json')
    const content = `${JSON.stringify({
      schemaVersion: 1,
      peerTrialScheduler: { command: process.execPath, args: [], env: { OPENAI_API_KEY: 'x' } },
      controlPlane: { url: 'http://127.0.0.1:9', bearerFile: h.workspace.bearerFile }
    })}\n`
    writeFileSync(credentialPolicy, content)
    await expect(
      refusalOf(() =>
        runPeerLaunch(
          peerLaunchRequestFixture(h.workspace, {
            authorization: { refs: [{ path: credentialPolicy, sha256: sha256Text(content) }] }
          }),
          h.ctx,
          h.seams
        )
      )
    ).resolves.toMatchObject({ code: CODES.capabilityMissing })
    expect(h.supervisor.spawned).toHaveLength(0)
  })

  it('refuses a policy file that names no scheduler entry', async () => {
    const other = join(h.workspace.root, 'other.json')
    const content = '{"schemaVersion":1,"unrelated":true}\n'
    writeFileSync(other, content)
    const request = peerLaunchRequestFixture(h.workspace, {
      authorization: { refs: [{ path: other, sha256: sha256Text(content) }] }
    })
    const { code, data } = await refusalOf(() => runPeerLaunch(request, h.ctx, h.seams))
    expect(code).toBe(CODES.capabilityMissing)
    expect(JSON.stringify(data)).toContain('peer_scheduler_policy_missing')
  })

  it('never echoes the bearer, a token or a scheduler pid in a response', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    const stopped = await runPeerStop(
      {
        schemaVersion: 1,
        launchId: launched.launchId,
        reason: 'trial finished',
        idempotencyKey: 'idem-stop-0001'
      },
      h.ctx,
      h.seams
    )
    for (const response of [launched, status, stopped]) {
      const wire = JSON.stringify(response)
      expect(wire).not.toContain(PEER_BEARER_SECRET)
      expect(wire).not.toContain(h.workspace.bearerFile)
      expect(wire).not.toContain(String(PEER_TEST_PID))
      expect(wire).not.toContain('control-plane-bearer')
    }
    expect(launched.launchReceipt.supervision).toEqual({ kind: 'process-group' })
  })
})

describe('peer status projection', () => {
  let h: Harness

  beforeEach(() => {
    h = harness()
  })

  it('reports unknown rather than zero when the Runner journal is absent', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.state).toBe('unknown')
    expect(status.projection.trial).toEqual({
      state: 'unknown',
      source: 'unknown',
      observedAt: null
    })
    expect(status.projection.scheduler.state).toBe('running')
    expect(status.counts).toMatchObject({ peers: 3, runs: 2, source: 'plan' })
    expect(status.gaps.map((gap) => gap.code)).toContain('runner_journal_unavailable')
  })

  it('projects the Runner journal state when it exists', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    const stateDir = join(h.workspace.workingDir, '.peer-trial')
    writeFileSync(
      join(stateDir, 'journal.v1.jsonl'),
      `${JSON.stringify({ schemaVersion: 1, state: 'provisioning' })}\n` +
        `${JSON.stringify({ schemaVersion: 1, state: 'running', observedAt: '2026-01-01T00:00:05.000Z' })}\n`
    )
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.state).toBe('running')
    expect(status.projection.trial).toEqual({
      state: 'running',
      source: 'runner_journal',
      observedAt: '2026-01-01T00:00:05.000Z'
    })
    expect(status.gaps).toHaveLength(0)
  })

  it('does not report a finished trial when only the scheduler is gone', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    h.supervisor.setAlive(false)
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.state).toBe('unknown')
    expect(status.projection.scheduler.state).toBe('exited')
    expect(status.gaps.map((gap) => gap.code)).toEqual(
      expect.arrayContaining(['scheduler_not_running', 'runner_journal_unavailable'])
    )
  })

  it('reports a scheduler refusal that happened before the first journal line', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    const stateDir = join(h.workspace.workingDir, '.peer-trial')
    writeFileSync(
      join(stateDir, 'scheduler.log'),
      `${JSON.stringify({
        ok: false,
        error: 'peer_archive_unconfigured',
        details: {
          reason: 'archive_root_not_configured',
          detail: 'pin PEER_TRIAL_ARCHIVE_DIR, not FAKE_DIAGNOSTIC_SECRET'
        },
        diagnostic: 'pin PEER_TRIAL_ARCHIVE_DIR, not FAKE_DIAGNOSTIC_SECRET'
      })}\n`
    )
    h.supervisor.setAlive(false)
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    // Why both gaps: the refusal says how the scheduler ended, and the missing journal still says
    // the trial is unknown rather than finished. Neither fact is allowed to stand in for the other.
    expect(status.state).toBe('unknown')
    expect(status.gaps.map((gap) => gap.code)).toEqual(
      expect.arrayContaining([
        'scheduler_not_running',
        'runner_journal_unavailable',
        'scheduler_refused'
      ])
    )
    const refusal = status.gaps.find((gap) => gap.code === 'scheduler_refused')
    // The enumerated half crosses over; the Runner's own sentence (and any value inside it) does
    // not, even when it is the only thing that explains the refusal locally.
    expect(refusal?.detail).toContain('peer_archive_unconfigured')
    expect(refusal?.detail).toContain('reason=archive_root_not_configured')
    expect(JSON.stringify(status)).not.toContain('FAKE_DIAGNOSTIC_SECRET')
    expect(JSON.stringify(status)).not.toContain('PEER_TRIAL_ARCHIVE_DIR')
  })

  it('keeps the Runner journal as the state authority when a refusal is also logged', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    const stateDir = join(h.workspace.workingDir, '.peer-trial')
    writeFileSync(
      join(stateDir, 'journal.v1.jsonl'),
      `${JSON.stringify({ schemaVersion: 1, state: 'running' })}\n`
    )
    writeFileSync(
      join(stateDir, 'scheduler.log'),
      `${JSON.stringify({ ok: false, error: 'peer_state_dir_invalid' })}\n`
    )
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.state).toBe('running')
    expect(status.gaps.map((gap) => gap.code)).toEqual(['scheduler_refused'])
  })

  it('reports a recycled pid as unverifiable, not running or exited', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    h.supervisor.setStartTicks('999999')
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.projection.scheduler.state).toBe('unknown')
    expect(status.gaps.map((gap) => gap.code)).toContain('scheduler_identity_unverifiable')
  })

  it('still reports a stored plan whose deadline has already passed', async () => {
    const base = peerPlanFixture()
    const plan = {
      ...base,
      limits: { ...base.limits, trialDeadlineAt: '2020-01-01T00:00:00.000Z' }
    }
    const stored = h.db.createPeerTrialLaunch({
      idempotencyKey: 'idem-expired-0001',
      planSha256: peerTrialPlanSha256(plan),
      plan,
      workingDir: h.workspace.workingDir,
      archiveDir: h.workspace.archiveDir,
      authorizationRefs: h.workspace.refs
    })
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: stored.record.launchId },
      h.ctx,
      h.seams
    )
    expect(status.launchId).toBe(stored.record.launchId)
    expect(status.counts.peers).toBe(3)
  })

  it('refuses an unknown launch', async () => {
    await expect(
      refusalOf(() =>
        runPeerStatus({ schemaVersion: 1, launchId: 'peertrial_missing' }, h.ctx, h.seams)
      )
    ).resolves.toMatchObject({ code: CODES.launchNotFound })
  })
})

describe('peer overview projection', () => {
  let h: Harness

  beforeEach(() => {
    h = harness()
  })

  const stateDirOf = () => join(h.workspace.workingDir, '.peer-trial')

  const writeJson = (name: string, value: unknown) =>
    writeFileSync(join(stateDirOf(), name), `${JSON.stringify(value)}\n`)

  function memberDocument(): unknown {
    return {
      schemaVersion: 1,
      kind: 'peer_trial_members',
      trialId: 'trial-alpha',
      planSha256: 'a'.repeat(64),
      observedAt: '2026-01-01T00:02:00.000Z',
      members: [
        {
          memberId: 'peer-1',
          group: 'team-a',
          order: 0,
          slotId: 'slot-00',
          runId: 'run-1',
          dispatchId: 'dispatch-1',
          dispatchState: 'started',
          launch: {
            requested: { agent: 'trae', model: 'gpt-5.4' },
            effective: { agent: 'trae', model: 'gpt-5.4' }
          },
          controllerTerminal: 'term-1',
          controllerPhase: 'running',
          worktree: '/srv/worktrees/peer-1',
          worktreeSelector: 'path:/srv/worktrees/peer-1',
          head: 'f'.repeat(40),
          diffSha256: '1'.repeat(64),
          diff: {
            source: 'git',
            observedAt: '2026-01-01T00:02:00.000Z',
            filesChanged: 2,
            trackedFiles: 2,
            untrackedFiles: 0,
            insertions: 12,
            deletions: 3,
            binaryFiles: 0,
            files: [{ path: 'src/kernel.py', insertions: 12, deletions: 3 }],
            truncated: false
          },
          usage: {
            final: false,
            coverage: 'unknown',
            state: 'unavailable',
            tokens: null,
            source: 'worker_usage_preserve',
            observedAt: null,
            gaps: ['usage_source_unavailable']
          },
          release: null,
          gaps: []
        },
        {
          memberId: 'peer-2',
          group: 'team-a',
          order: 1,
          runId: null,
          dispatchId: null,
          diff: null,
          usage: null,
          gaps: [{ code: 'worker_stop_unproven', memberId: 'peer-2' }]
        }
      ],
      gaps: []
    }
  }

  function evaluationDocument(): unknown {
    return {
      schemaVersion: 1,
      kind: 'peer_trial_evaluation',
      trialId: 'trial-alpha',
      planSha256: 'a'.repeat(64),
      observedAt: '2026-01-01T00:03:00.000Z',
      adapter: { adapter: 'mls-bench', version: 1, configSha256: '1'.repeat(64) },
      rule: { direction: 'maximize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
      submissions: [
        {
          submissionId: 'sub-1',
          memberId: 'peer-1',
          requestId: 'req-1',
          state: 'finished',
          acceptedAt: '2026-01-01T00:01:00.000Z',
          finishedAt: '2026-01-01T00:01:30.000Z',
          outcome: 'valid',
          score: 1.5,
          reason: null,
          candidateSha256: '2'.repeat(64),
          eligible: true,
          late: false
        }
      ],
      counts: { submissions: 1, finished: 1, eligible: 1 },
      best: {
        submissionId: 'sub-1',
        memberId: 'peer-1',
        score: 1.5,
        source: 'declared_rule' as const
      },
      perMember: [
        {
          memberId: 'peer-1',
          submissionId: 'sub-1',
          score: 1.5,
          acceptedAt: '2026-01-01T00:01:00.000Z',
          finishedAt: '2026-01-01T00:01:30.000Z'
        }
      ],
      selection: null,
      hidden: { recorded: false },
      gaps: []
    }
  }

  function journalLine(seq: number, event: string, extra: Record<string, unknown> = {}): string {
    return `${JSON.stringify({
      schemaVersion: 1,
      seq,
      state: 'running',
      event,
      observedAt: '2026-01-01T00:01:00.000Z',
      details: extra
    })}\n`
  }

  it('reports an absent projection as a gap rather than an empty trial', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.overview?.members).toBeNull()
    expect(status.overview?.activity).toBeNull()
    expect(status.overview?.evaluation).toEqual({
      configured: false,
      source: 'absent',
      observedAt: null,
      adapter: null,
      rule: null,
      submissions: [],
      counts: null,
      best: null,
      perMember: [],
      selection: null,
      hidden: { recorded: false },
      gaps: []
    })
    expect(status.overview?.gaps.map((gap) => gap.code)).toEqual(
      expect.arrayContaining(['overview_unavailable', 'activity_unavailable'])
    )
  })

  it('projects member facts, the activity tail and the evaluator records', async () => {
    const base = peerPlanFixture()
    const plan = {
      ...base,
      evaluator: { adapter: 'mls-bench', version: 1, configSha256: '1'.repeat(64) }
    }
    const launched = await runPeerLaunch(
      peerLaunchRequestFixture(h.workspace, { plan, planSha256: peerTrialPlanSha256(plan) }),
      h.ctx,
      h.seams
    )
    writeJson('members.v1.json', memberDocument())
    writeJson('evaluation.v1.json', evaluationDocument())
    writeFileSync(
      join(stateDirOf(), 'journal.v1.jsonl'),
      journalLine(1, 'trial_prepared') +
        journalLine(2, 'controller_started', { slotId: 'slot-00', terminal: 'term-1' }) +
        journalLine(3, 'worker_started', { slotId: 'slot-00', memberId: 'peer-1' })
    )
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    const overview = status.overview
    expect(overview?.membersObservedAt).toBe('2026-01-01T00:02:00.000Z')
    const first = overview?.members?.[0]
    expect(first).toMatchObject({
      memberId: 'peer-1',
      runId: 'run-1',
      dispatchId: 'dispatch-1',
      controllerTerminal: 'term-1',
      worktree: '/srv/worktrees/peer-1'
    })
    // The launch receipt must survive the projection: a stripped field would read as "no receipt".
    expect(first?.launch).toEqual({
      requested: { agent: 'trae', model: 'gpt-5.4' },
      effective: { agent: 'trae', model: 'gpt-5.4' }
    })
    expect(first?.diff).toMatchObject({ filesChanged: 2, insertions: 12, deletions: 3 })
    expect(first?.usage).toMatchObject({ coverage: 'unknown', tokens: null, final: false })
    // A member the Runner has not reached keeps nulls instead of zeros.
    expect(overview?.members?.[1]).toMatchObject({
      memberId: 'peer-2',
      runId: null,
      dispatchId: null,
      launch: null,
      diff: null,
      usage: null
    })
    expect(overview?.activity?.records.map((row) => row.event)).toEqual([
      'trial_prepared',
      'controller_started',
      'worker_started'
    ])
    expect(overview?.activity?.records[2]).toMatchObject({
      slotId: 'slot-00',
      memberId: 'peer-1',
      state: 'running'
    })
    expect(overview?.evaluation).toMatchObject({
      configured: true,
      source: 'runner_projection',
      counts: { submissions: 1, finished: 1, eligible: 1 },
      best: { submissionId: 'sub-1', memberId: 'peer-1', score: 1.5, source: 'declared_rule' },
      hidden: { recorded: false }
    })
    expect(overview?.evaluation?.submissions[0]).not.toHaveProperty('claimed')
  })

  it('bounds the activity tail and says it truncated', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    const lines = Array.from({ length: 60 }, (_, index) => journalLine(index + 1, 'recorded'))
    writeFileSync(join(stateDirOf(), 'journal.v1.jsonl'), lines.join(''))
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.overview?.activity?.records).toHaveLength(50)
    expect(status.overview?.activity?.totalRecords).toBe(60)
    expect(status.overview?.activity?.truncated).toBe(true)
    expect(status.overview?.activity?.records[0].seq).toBe(11)
  })

  it('treats a damaged projection as unreadable, not as an empty one', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    writeFileSync(join(stateDirOf(), 'members.v1.json'), '{"schemaVersion":1}\n')
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.overview?.members).toBeNull()
    expect(status.overview?.gaps.map((gap) => gap.code)).toContain('overview_unreadable')
  })

  it('reports a configured evaluator with no records as absent, never as zero', async () => {
    const base = peerPlanFixture()
    const plan = {
      ...base,
      evaluator: { adapter: 'mls-bench', version: 1, configSha256: '1'.repeat(64) }
    }
    const launched = await runPeerLaunch(
      peerLaunchRequestFixture(h.workspace, { plan, planSha256: peerTrialPlanSha256(plan) }),
      h.ctx,
      h.seams
    )
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.overview?.evaluation).toMatchObject({ configured: true, source: 'absent' })
    expect(status.overview?.evaluation?.counts).toBeNull()
    expect(status.overview?.evaluation?.submissions).toEqual([])
  })
})

describe('peer stop', () => {
  let h: Harness

  beforeEach(() => {
    h = harness()
  })

  const stopRequest = (launchId: string, idempotencyKey = 'idem-stop-0001') => ({
    schemaVersion: 1,
    launchId,
    reason: 'trial finished',
    idempotencyKey
  })

  it('accepts one stop, records it, and replays the first acceptance', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    const first: PeerTrialStopResult = await runPeerStop(
      stopRequest(launched.launchId),
      h.ctx,
      h.seams
    )
    expect(first).toMatchObject({ state: 'stop_requested', delivery: 'sent', replayed: false })
    expect(h.supervisor.signals).toEqual(['SIGTERM'])

    const replay = await runPeerStop(stopRequest(launched.launchId), h.ctx, h.seams)
    expect(replay).toMatchObject({ replayed: true, acceptedAt: first.acceptedAt })
    expect(h.supervisor.signals).toHaveLength(1)

    const anotherKey = await runPeerStop(
      stopRequest(launched.launchId, 'idem-stop-0002'),
      h.ctx,
      h.seams
    )
    expect(anotherKey.replayed).toBe(true)
    expect(anotherKey.acceptedAt).toBe(first.acceptedAt)
    expect(h.supervisor.signals).toHaveLength(1)

    const status: PeerTrialStatusResult = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.projection.stop.state).toBe('requested')
    expect(status.gaps.map((gap) => gap.code)).toContain('quiescence_unproven')
  })

  it('refuses a stop it cannot deliver and records nothing', async () => {
    const launched = await runPeerLaunch(peerLaunchRequestFixture(h.workspace), h.ctx, h.seams)
    h.supervisor.setAlive(false)
    const { code, data } = await refusalOf(() =>
      runPeerStop(stopRequest(launched.launchId), h.ctx, h.seams)
    )
    expect(code).toBe(CODES.stopUnavailable)
    expect(JSON.stringify(data)).toContain('scheduler_already_gone')
    const status = await runPeerStatus(
      { schemaVersion: 1, launchId: launched.launchId },
      h.ctx,
      h.seams
    )
    expect(status.projection.stop.state).toBe('none')
  })

  it('refuses a stop for an unknown launch and a malformed envelope', async () => {
    await expect(
      refusalOf(() => runPeerStop(stopRequest('peertrial_missing'), h.ctx, h.seams))
    ).resolves.toMatchObject({ code: CODES.launchNotFound })
    await expect(
      refusalOf(() => runPeerStop({ schemaVersion: 1, launchId: 'x', reason: 'r' }, h.ctx, h.seams))
    ).resolves.toMatchObject({ code: CODES.schemaUnsupported })
  })
})

/** A launch whose spawn fails keeps a record, so a replay cannot pretend a trial exists. */
describe('peer launch failure', () => {
  it('records the failed launch and reports it on replay', async () => {
    const workspace = peerWorkspaceFixture()
    const dbDir = mkdtempSync(join(tmpdir(), 'orca-peer-fail-'))
    const db = new OrchestrationDb(join(dbDir, 'orchestration.db'))
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handler reads only this database from the context.
    const ctx = { runtime: { getOrchestrationDb: () => db } } as unknown as RpcContext
    cleanups.push(() => {
      db.close()
      workspace.cleanup()
      rmSync(dbDir, { recursive: true, force: true })
    })
    const failing = fakeSupervisor()
    const seams = {
      supervisor: {
        ...failing.seams,
        spawn: () => {
          throw new Error('spawn refused')
        }
      }
    }
    const request = peerLaunchRequestFixture(workspace)
    const { code, data } = await refusalOf(() => runPeerLaunch(request, ctx, seams))
    expect(code).toBe(CODES.capabilityMissing)
    const launchId = (data as { launchId?: string }).launchId
    expect(launchId).toBeTruthy()
    const replay: PeerTrialLaunchResult = await runPeerLaunch(request, ctx, seams)
    expect(replay).toMatchObject({ launchId, state: 'launch_failed', effectsApplied: false })
  })
})
