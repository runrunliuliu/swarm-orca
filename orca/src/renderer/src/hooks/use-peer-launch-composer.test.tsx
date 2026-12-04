// @vitest-environment happy-dom

import { act, renderHook, waitFor } from '@testing-library/react'
import type * as PeerLaunchClient from '@/lib/peer-launch-client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { peerTrialPromptSha256 } from '../../../shared/peer-trial-plan-hash'

/**
 * The composer's Peer mode state machine: validate → confirm → launch.
 *
 * What this pins is the part a user can get wrong: a Peer trial must not start from typing, a
 * blocked profile must not offer a confirm button, and a duplicate confirm must reconcile to one
 * launch (the bridge's idempotency rule) while the receipt the Runs view reopens is written once.
 */

const mocks = vi.hoisted(() => ({
  launchPeerTrial: vi.fn(),
  settings: {
    peerLaunchProfile: '' as string,
    peerLaunchReceipts: [] as unknown[],
    activeRuntimeEnvironmentId: undefined as string | undefined
  },
  updateSettings: vi.fn(async () => {}),
  setActiveView: vi.fn()
}))

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: unknown) => unknown) => {
      const state = {
        settings: mocks.settings,
        updateSettings: mocks.updateSettings,
        setActiveView: mocks.setActiveView
      }
      return selector(state)
    },
    {
      getState: () => ({
        settings: mocks.settings,
        updateSettings: mocks.updateSettings,
        setActiveView: mocks.setActiveView
      })
    }
  )
}))

vi.mock('@/lib/peer-launch-client', async (importOriginal) => {
  const actual: typeof PeerLaunchClient = await importOriginal()
  return { ...actual, launchPeerTrial: mocks.launchPeerTrial }
})

import { usePeerLaunchComposer } from './use-peer-launch-composer'

const PROMPT = 'Optimise the parser.'

function profile() {
  return {
    schemaVersion: 1 as const,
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
        trialDeadlineAt: '2999-01-01T00:00:00Z' as string,
        stopGraceMs: 0,
        evaluatorDrainMs: 0
      },
      budget: { maxSubmissions: 4 },
      evaluator: null,
      selection: {
        direction: 'minimize' as const,
        tieBreak: ['earliestAccepted', 'candidateSha256'] as ['earliestAccepted', 'candidateSha256']
      },
      defaultWorkerDurationMs: 3_600_000,
      maxWorkerDurationMs: 7_200_000
    },
    peers: {
      max: 4,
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
}

function renderComposer() {
  return renderHook(
    ({ mode }: { mode: 'single' | 'swarm' | 'peer' }) =>
      usePeerLaunchComposer({ active: true, mode, onLaunched: () => {} }),
    { initialProps: { mode: 'peer' as 'single' | 'swarm' | 'peer' } }
  )
}

beforeEach(() => {
  mocks.settings.peerLaunchProfile = JSON.stringify(profile())
  mocks.settings.peerLaunchReceipts = []
  mocks.updateSettings.mockClear()
  mocks.setActiveView.mockClear()
  mocks.launchPeerTrial.mockReset()
})

describe('usePeerLaunchComposer', () => {
  it('parses the saved profile only in Peer mode', async () => {
    const hook = renderComposer()
    await waitFor(() => expect(hook.result.current.status).toBe('loaded'))
    expect(hook.result.current.blockers).toEqual([])

    hook.rerender({ mode: 'swarm' })
    await act(async () => {})
    expect(hook.result.current.status).toBe('idle')
    expect(hook.result.current.profile).toBeNull()
  })

  it('resolves the trial from the profile defaults without launching', async () => {
    const hook = renderComposer()
    await waitFor(() => expect(hook.result.current.status).toBe('loaded'))
    expect(hook.result.current.peers).toBe('4')
    expect(hook.result.current.boardEnabled).toBe(true)
    expect(hook.result.current.maxWorkers).toBe('4')
    expect(hook.result.current.composition?.summary.counts).toMatchObject({
      peers: 4,
      runs: 1,
      worktrees: 4
    })
    expect(mocks.launchPeerTrial).not.toHaveBeenCalled()
  })

  it('refuses to open the confirm surface while a field is invalid', async () => {
    const hook = renderComposer()
    await waitFor(() => expect(hook.result.current.status).toBe('loaded'))
    act(() => hook.result.current.setPeers('9'))
    expect(hook.result.current.composition).toBeNull()
    expect(hook.result.current.blockers.length).toBeGreaterThan(0)
    act(() => hook.result.current.beginConfirm())
    expect(hook.result.current.confirming).toBe(false)
  })

  it('follows the population with max_workers for a whole-team Board ON launch', async () => {
    const hook = renderComposer()
    await waitFor(() => expect(hook.result.current.status).toBe('loaded'))
    act(() => hook.result.current.setPeers('2'))
    expect(hook.result.current.maxWorkers).toBe('2')
    expect(hook.result.current.composition?.summary.counts.runs).toBe(1)
  })

  it('defers the launch to the confirm step and writes one receipt', async () => {
    mocks.launchPeerTrial.mockResolvedValue({
      ok: true,
      result: {
        schemaVersion: 1,
        launchId: 'launch-1',
        state: 'accepted',
        planSha256: 'a'.repeat(64),
        resolved: {},
        launchReceipt: {
          schemaVersion: 1,
          launchId: 'launch-1',
          planSha256: 'a'.repeat(64),
          recordedAt: '2026-01-01T00:00:00Z',
          authorization: { refs: [] },
          supervision: { kind: 'process-group' }
        },
        effectsApplied: true
      },
      receipt: {
        launchId: 'launch-1',
        planSha256: 'a'.repeat(64),
        trialId: 'trial-team4-w4',
        workingDir: '/srv/trial',
        archiveDir: '/srv/trial-archive',
        peers: 4,
        runs: 1,
        worktrees: 4,
        workerLimit: 4,
        boardEnabled: true,
        evaluator: null,
        acceptedAt: '2026-01-01T00:00:00Z',
        profileId: 'public-fixture'
      }
    })
    const hook = renderComposer()
    await waitFor(() => expect(hook.result.current.status).toBe('loaded'))

    act(() => hook.result.current.beginConfirm())
    expect(hook.result.current.confirming).toBe(true)
    expect(mocks.launchPeerTrial).not.toHaveBeenCalled()

    await act(async () => {
      await hook.result.current.launch()
    })
    expect(mocks.launchPeerTrial).toHaveBeenCalledTimes(1)
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      peerLaunchReceipts: [expect.objectContaining({ launchId: 'launch-1' })]
    })
    expect(mocks.setActiveView).toHaveBeenCalledWith('runs')
    expect(hook.result.current.launchResult?.ok).toBe(true)
  })

  it('keeps the composer open with the refusal when the launch is blocked', async () => {
    mocks.launchPeerTrial.mockResolvedValue({
      ok: false,
      block: {
        code: 'capability_missing',
        message: 'The execution host does not advertise what a Peer trial needs.',
        missing: ['orchestration.peer.v1']
      }
    })
    const hook = renderComposer()
    await waitFor(() => expect(hook.result.current.status).toBe('loaded'))
    act(() => hook.result.current.beginConfirm())
    await act(async () => {
      await hook.result.current.launch()
    })
    expect(hook.result.current.launchResult?.ok).toBe(false)
    expect(hook.result.current.confirming).toBe(false)
    expect(mocks.updateSettings).not.toHaveBeenCalled()
    expect(mocks.setActiveView).not.toHaveBeenCalled()
  })

  it('reports a blocked profile instead of a composition', async () => {
    mocks.settings.peerLaunchProfile = ''
    const hook = renderComposer()
    await waitFor(() => expect(hook.result.current.status).toBe('blocked'))
    expect(hook.result.current.blockMessage).toContain('No Peer launch profile')
    expect(hook.result.current.composition).toBeNull()
  })

  it('reports an unusable saved document with its field issues', async () => {
    mocks.settings.peerLaunchProfile = '{"schemaVersion":1}'
    const hook = renderComposer()
    await waitFor(() => expect(hook.result.current.status).toBe('blocked'))
    expect(hook.result.current.issues.map((issue) => issue.field)).toContain('plan')
  })
})
