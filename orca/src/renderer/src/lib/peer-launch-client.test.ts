import { describe, expect, it, vi } from 'vitest'
import { RuntimeRpcCallError } from '@/runtime/runtime-rpc-result'
import type { RuntimeClientTarget } from '@/runtime/runtime-client-target'
import {
  launchPeerTrial,
  loadPeerLaunchProfile,
  peerLaunchMissingCapabilities,
  readPeerTrialStatus,
  requestPeerTrialStop
} from './peer-launch-client'
import { peerTrialPromptSha256 } from '../../../shared/peer-trial-plan-hash'
import type { PeerTrialSelection } from '../../../shared/peer-trial-compose'

const LOCAL: RuntimeClientTarget = { kind: 'local' }
const PROMPT = 'Optimise the parser.'

function profileDocument(overrides: (raw: Record<string, unknown>) => void = () => {}): string {
  const raw: Record<string, unknown> = {
    schemaVersion: 1,
    profileId: 'public-fixture',
    plan: {
      trialIdPrefix: 'trial',
      task: { prompt: PROMPT, promptSha256: peerTrialPromptSha256(PROMPT) },
      runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.4', effort: 'high' },
      baseline: { repo: '/srv/repo', baseSha: 'a'.repeat(40), scaffoldSha: 'b'.repeat(40) },
      limits: {
        controllerLimit: 2,
        launchSkewMs: 0,
        startupTimeoutMs: 60_000,
        trialDeadlineAt: '2999-01-01T00:00:00Z',
        stopGraceMs: 0,
        evaluatorDrainMs: 0
      },
      budget: { maxSubmissions: 4 },
      evaluator: null,
      selection: { direction: 'minimize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
      defaultWorkerDurationMs: 3_600_000,
      maxWorkerDurationMs: 7_200_000
    },
    peers: {
      max: 3,
      teamGrantRef: { path: '/srv/grants/team.json', sha256: 'd'.repeat(64) },
      independentGrants: [
        { memberId: 'alpha', grantRef: { path: '/srv/grants/a.json', sha256: '1'.repeat(64) } },
        { memberId: 'beta', grantRef: { path: '/srv/grants/b.json', sha256: '2'.repeat(64) } }
      ]
    },
    launch: {
      workingDir: '/srv/trial',
      archiveDir: '/srv/trial-archive',
      authorization: { refs: [{ path: '/srv/policy.json', sha256: 'e'.repeat(64) }] }
    }
  }
  overrides(raw)
  return JSON.stringify(raw)
}

const SELECTION: PeerTrialSelection = {
  peers: 2,
  boardEnabled: true,
  maxWorkers: 2,
  durationMinutes: 60
}

const ALL_CAPABILITIES = [
  'orchestration.peer.v1',
  'orchestration.board.v1',
  'orchestration.controller-launch.v1'
]

function loadedProfile() {
  const loaded = loadPeerLaunchProfile({ storedProfile: profileDocument() })
  if (loaded.state !== 'loaded') {
    throw new Error(`expected a loaded profile, got ${JSON.stringify(loaded)}`)
  }
  return loaded
}

describe('parsing the saved launch profile', () => {
  it('blocks instead of guessing when no profile is saved', () => {
    const load = loadPeerLaunchProfile({ storedProfile: '   ' })
    expect(load.state).toBe('blocked')
    expect(load.state === 'blocked' && load.block.code).toBe('profile_not_configured')
  })

  it('reports an unusable document and its field issues', () => {
    const invalid = loadPeerLaunchProfile({
      storedProfile: profileDocument((raw) => (raw.token = 'nope'))
    })
    expect(invalid.state === 'blocked' && invalid.block.code).toBe('profile_invalid')
    expect(
      invalid.state === 'blocked' ? invalid.block.issues?.map((issue) => issue.field) : []
    ).toEqual(['token'])
  })

  it('refuses non-JSON without inventing a profile', () => {
    const load = loadPeerLaunchProfile({ storedProfile: 'not json' })
    expect(load.state === 'blocked' && load.block.code).toBe('profile_invalid')
  })

  it('loads a valid document', () => {
    const loaded = loadPeerLaunchProfile({ storedProfile: profileDocument() })
    if (loaded.state !== 'loaded') {
      throw new Error(`expected a loaded profile, got ${JSON.stringify(loaded)}`)
    }
    expect(loaded.profile.profileId).toBe('public-fixture')
  })

  it('parses without any host call, so a paired runtime parses the same document', () => {
    // Why: this is the property that lets the composer work on a paired runtime — the profile is
    // plain data, and every path inside it is validated by the bridge on the execution host.
    const loaded = loadPeerLaunchProfile({ storedProfile: profileDocument() })
    expect(loaded.state).toBe('loaded')
  })
})

describe('capability gate', () => {
  it('names every missing capability the launch needs', async () => {
    const missing = await peerLaunchMissingCapabilities({
      target: LOCAL,
      boardEnabled: true,
      callRpc: (async () => ({ capabilities: ['orchestration.peer.v1'] })) as never
    })
    expect(missing).toEqual(['orchestration.controller-launch.v1', 'orchestration.board.v1'])
  })

  it('does not require the Board capability for a Board OFF trial', async () => {
    const missing = await peerLaunchMissingCapabilities({
      target: LOCAL,
      boardEnabled: false,
      callRpc: (async () => ({
        capabilities: ['orchestration.peer.v1', 'orchestration.controller-launch.v1']
      })) as never
    })
    expect(missing).toEqual([])
  })
})

describe('submitting a launch', () => {
  it('sends the composed plan, the pinned refs and a deterministic key', async () => {
    const loaded = loadedProfile()
    const calls: { method: string; params: unknown }[] = []
    const callRpc = async <TResult>(
      _target: RuntimeClientTarget,
      method: string,
      params?: unknown
    ): Promise<TResult> => {
      calls.push({ method, params })
      if (method === 'status.get') {
        return { capabilities: ALL_CAPABILITIES } as TResult
      }
      return {
        schemaVersion: 1,
        launchId: 'launch-1',
        state: 'accepted',
        planSha256: (params as { planSha256: string }).planSha256,
        resolved: {
          peers: 2,
          runs: 1,
          worktrees: 2,
          workerLimit: 2,
          controllerLimit: 2,
          controllerCapacity: 1
        },
        launchReceipt: {
          schemaVersion: 1,
          launchId: 'launch-1',
          planSha256: (params as { planSha256: string }).planSha256,
          recordedAt: '2026-01-01T00:00:00Z',
          authorization: { refs: [] },
          supervision: { kind: 'process-group' }
        },
        effectsApplied: true
      } as TResult
    }

    const first = await launchPeerTrial({
      target: LOCAL,
      profile: loaded.profile,
      profileId: loaded.profile.profileId,
      selection: SELECTION,
      callRpc
    })
    expect(first.ok).toBe(true)
    if (!first.ok) {
      return
    }
    expect(first.receipt).toMatchObject({
      launchId: 'launch-1',
      peers: 2,
      runs: 1,
      worktrees: 2,
      workerLimit: 2,
      boardEnabled: true,
      profileId: 'public-fixture',
      workingDir: '/srv/trial'
    })
    const launchCall = calls.find((call) => call.method === 'orchestration.peerLaunch')
    const params = launchCall?.params as Record<string, unknown>
    expect(params.workingDir).toBe('/srv/trial')
    expect(params.archiveDir).toBe('/srv/trial-archive')
    expect(params.authorization).toEqual({
      refs: [{ path: '/srv/policy.json', sha256: 'e'.repeat(64) }]
    })
    expect((params.plan as { board: { enabled: boolean } }).board).toEqual({ enabled: true })

    // A duplicate click must reconcile to the same request, not start another population.
    const second = await launchPeerTrial({
      target: LOCAL,
      profile: loaded.profile,
      profileId: loaded.profile.profileId,
      selection: SELECTION,
      callRpc
    })
    expect(second.ok).toBe(true)
    const launchCalls = calls.filter((call) => call.method === 'orchestration.peerLaunch')
    expect(launchCalls).toHaveLength(2)
    const keys = launchCalls.map(
      (call) => (call.params as { idempotencyKey: string }).idempotencyKey
    )
    expect(keys[1]).toBe(keys[0])
  })

  it('refuses a selection the plan rules cannot express, before any capability call', async () => {
    const loaded = loadedProfile()
    const callRpc = vi.fn()
    const result = await launchPeerTrial({
      target: LOCAL,
      profile: loaded.profile,
      profileId: loaded.profile.profileId,
      selection: { peers: 2, boardEnabled: true, maxWorkers: 1, durationMinutes: 60 },
      callRpc
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.block.code).toBe('selection_invalid')
    expect(callRpc).not.toHaveBeenCalled()
  })

  it('blocks with the missing capability names instead of submitting', async () => {
    const loaded = loadedProfile()
    const methods: string[] = []
    const result = await launchPeerTrial({
      target: LOCAL,
      profile: loaded.profile,
      profileId: loaded.profile.profileId,
      selection: SELECTION,
      callRpc: async <TResult>(_target: RuntimeClientTarget, method: string): Promise<TResult> => {
        methods.push(method)
        return { capabilities: ['orchestration.board.v1'] } as TResult
      }
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.block.code).toBe('capability_missing')
    expect(result.ok === false && result.block.missing).toContain('orchestration.peer.v1')
    expect(methods).not.toContain('orchestration.peerLaunch')
  })

  it('passes a native refusal through by its own code', async () => {
    const loaded = loadedProfile()
    const result = await launchPeerTrial({
      target: LOCAL,
      profile: loaded.profile,
      profileId: loaded.profile.profileId,
      selection: SELECTION,
      callRpc: async <TResult>(_target: RuntimeClientTarget, method: string): Promise<TResult> => {
        if (method === 'status.get') {
          return { capabilities: ALL_CAPABILITIES } as TResult
        }
        throw new RuntimeRpcCallError({
          ok: false,
          error: { code: 'peer_plan_hash_mismatch', message: 'nope' }
        } as never)
      }
    })
    expect(result.ok).toBe(false)
    // The code is preserved, not flattened into `selection_invalid`: a caller can branch on it.
    expect(result.ok === false && result.block.code).toBe('peer_plan_hash_mismatch')
    expect(result.ok === false && result.block.message).toContain('nope')
  })

  it('reports a replayed launch_failed instead of accepting it', async () => {
    // A first spawn failure throws, but the bridge records the launch; a duplicate click with the
    // same key replays `state: 'launch_failed'` and `effectsApplied: false`. It must not write a
    // receipt or look like a trial that started.
    const loaded = loadedProfile()
    const result = await launchPeerTrial({
      target: LOCAL,
      profile: loaded.profile,
      profileId: loaded.profile.profileId,
      selection: SELECTION,
      callRpc: async <TResult>(_target: RuntimeClientTarget, method: string): Promise<TResult> => {
        if (method === 'status.get') {
          return { capabilities: ALL_CAPABILITIES } as TResult
        }
        return {
          schemaVersion: 1,
          launchId: 'launch-failed-1',
          state: 'launch_failed',
          planSha256: '0'.repeat(64),
          resolved: {
            peers: 2,
            runs: 1,
            worktrees: 2,
            workerLimit: 2,
            controllerLimit: 2,
            controllerCapacity: 1
          },
          launchReceipt: {
            schemaVersion: 1,
            launchId: 'launch-failed-1',
            planSha256: '0'.repeat(64),
            recordedAt: '2026-01-01T00:00:00Z',
            authorization: { refs: [] },
            supervision: { kind: 'none' }
          },
          effectsApplied: false
        } as TResult
      }
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.block.code).toBe('launch_failed')
    expect(result.ok === false && result.block.message).toContain('launch-failed-1')
    expect(result.ok === false && 'receipt' in result).toBe(false)
  })
})

describe('stopping and observing', () => {
  it('requires a reason and derives a stable key from it', async () => {
    const empty = await requestPeerTrialStop({ target: LOCAL, launchId: 'launch-1', reason: '  ' })
    expect(empty.ok).toBe(false)

    const keys: string[] = []
    const callRpc = async <TResult>(
      _target: RuntimeClientTarget,
      _method: string,
      params?: unknown
    ): Promise<TResult> => {
      keys.push((params as { idempotencyKey: string }).idempotencyKey)
      return { state: 'stop_requested' } as TResult
    }
    await requestPeerTrialStop({ target: LOCAL, launchId: 'launch-1', reason: 'deadline', callRpc })
    await requestPeerTrialStop({ target: LOCAL, launchId: 'launch-1', reason: 'deadline', callRpc })
    expect(keys[0]).toBe(keys[1])
    await requestPeerTrialStop({ target: LOCAL, launchId: 'launch-1', reason: 'operator', callRpc })
    expect(keys[2]).not.toBe(keys[0])
  })

  it('returns the transport error from a failed status read rather than an empty trial', async () => {
    const read = await readPeerTrialStatus({
      target: LOCAL,
      launchId: 'launch-1',
      callRpc: async () => {
        throw new Error('host unreachable')
      }
    })
    expect('error' in read).toBe(true)
  })
})
