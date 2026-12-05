// @vitest-environment happy-dom

import { act, renderHook, waitFor } from '@testing-library/react'
import type * as PeerComposeClient from '@/lib/peer-compose-client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  PeerComposeOptionsResult,
  PeerComposeResolution
} from '../../../shared/peer-compose'

/**
 * The Peer composer's host loop: options → save → review → confirm.
 *
 * What this pins is what a user can get wrong: editing a draft never starts anything, a host without
 * the capability is reported as such rather than as an empty form, a lost save race surfaces as a
 * conflict instead of overwriting another window, and `launch()` sends exactly the token the review
 * returned (never a synthesized one).
 */

const mocks = vi.hoisted(() => ({
  loadPeerComposeOptions: vi.fn(),
  savePeerComposeDraft: vi.fn(),
  reviewPeerComposeDraft: vi.fn(),
  confirmPeerCompose: vi.fn(),
  readPeerComposeOperation: vi.fn(),
  listPeerComposeDrafts: vi.fn(),
  readPeerComposeDraft: vi.fn(),
  targetEnv: null as string | null,
  settings: {
    peerLaunchProfile: '',
    peerLaunchReceipts: [],
    activeRuntimeEnvironmentId: undefined as string | undefined
  },
  setActiveView: vi.fn(),
  updateSettings: vi.fn(async () => {}),
  fetchSettings: vi.fn(async () => {})
}))

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: unknown) => unknown) => {
      const state = {
        settings: mocks.settings,
        updateSettings: mocks.updateSettings,
        setActiveView: mocks.setActiveView,
        fetchSettings: mocks.fetchSettings
      }
      return selector(state)
    },
    {
      getState: () => ({
        settings: mocks.settings,
        setActiveView: mocks.setActiveView,
        fetchSettings: mocks.fetchSettings
      })
    }
  )
}))

vi.mock('@/lib/peer-compose-client', async (importOriginal) => {
  const actual: typeof PeerComposeClient = await importOriginal()
  return {
    ...actual,
    loadPeerComposeOptions: mocks.loadPeerComposeOptions,
    savePeerComposeDraft: mocks.savePeerComposeDraft,
    reviewPeerComposeDraft: mocks.reviewPeerComposeDraft,
    confirmPeerCompose: mocks.confirmPeerCompose,
    readPeerComposeOperation: mocks.readPeerComposeOperation,
    listPeerComposeDrafts: mocks.listPeerComposeDrafts,
    readPeerComposeDraft: mocks.readPeerComposeDraft
  }
})

vi.mock('@/runtime/runtime-client-target', () => ({
  getActiveRuntimeTarget: () =>
    mocks.targetEnv ? { kind: 'environment', environmentId: mocks.targetEnv } : { kind: 'local' },
  runtimeTargetKey: (target: { kind: string; environmentId?: string }) =>
    target.kind === 'environment' ? `environment:${target.environmentId}` : 'local'
}))

import { usePeerCompose } from './use-peer-compose'
import { setPeerComposeDraftHandoff } from '@/lib/peer-compose-client'

function operationIdOfFirstConfirmCall(): string {
  const calls = mocks.confirmPeerCompose.mock.calls
  const first = calls[0]?.[0] as { operationId?: string } | undefined
  return first?.operationId ?? ''
}

const options: PeerComposeOptionsResult = {
  schemaVersion: 1,
  policy: {
    policyId: 'host-a',
    archiveRoot: '/srv/archive',
    schedulerInputSchema: 2,
    repos: [
      {
        repoId: 'repo-a',
        repoPath: '/srv/repo',
        workspaceRoot: '/srv/workspaces',
        scaffoldConfigured: true,
        scaffolds: [{ scaffoldId: 'default', label: 'default', sha: 'b'.repeat(40), default: true }]
      }
    ],
    presets: [
      {
        presetId: 'kernel-default',
        label: 'Kernel default',
        runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.4', effort: 'high' },
        peers: { max: 4, suggested: 2 },
        boardSuggested: true,
        durationMinutes: { suggested: 60, max: 240 },
        limits: {
          controllerLimit: 2,
          launchSkewMs: 0,
          startupTimeoutMs: 60_000,
          stopGraceMs: 0,
          evaluatorDrainMs: 0
        },
        budget: { maxSubmissions: 4, maxCostUnits: null },
        evaluator: null,
        selection: { direction: 'minimize', tieBreak: ['earliestAccepted', 'candidateSha256'] }
      }
    ],
    approvedGrants: [{ grantId: 'grant-1' }]
  },
  capabilities: { peerCompose: true, controllerLaunch: true, schedulerHandoff: true },
  gaps: []
}

const resolution: PeerComposeResolution = {
  draftId: 'peerdraft_abc123',
  revision: 1,
  taskSha256: 'a'.repeat(64),
  preset: { presetId: 'kernel-default', label: 'Kernel default' },
  repo: {
    repoId: 'repo-a',
    repoPath: '/srv/repo',
    repoPathSource: 'policy',
    baseRef: 'main',
    baseSha: 'b'.repeat(40)
  },
  scaffold: { scaffoldId: 's-clean', sha: 'c'.repeat(40), source: 'host_policy' },
  population: {
    peers: 2,
    boardEnabled: true,
    maxWorkers: 2,
    durationMinutes: 60,
    runs: 1,
    controllers: 1
  },
  budget: { maxSubmissions: 1, maxCostUnits: null },
  deadlineAt: '2999-01-01T00:00:00.000Z',
  grants: [
    {
      grantId: 'grant-1',
      recordPath: '/srv/grant.json',
      recordSha256: 'd'.repeat(64),
      scope: 'team'
    }
  ],
  directories: {
    trialDir: '/srv/workspaces/.orca/peer/peerdraft_abc123/trial-1234567890ab',
    workspaceRoot: '/srv/workspaces',
    workspaceRootSource: 'policy',
    archiveRoot: '/srv/archive',
    archiveLeafPattern: 'trial-<trialId>-<slug> under the archive root'
  },
  scheduler: { policyRefs: [], inputSchema: 2 },
  policy: { policyId: 'host-a' },
  notes: []
}

beforeEach(() => {
  mocks.loadPeerComposeOptions.mockReset()
  mocks.savePeerComposeDraft.mockReset()
  mocks.reviewPeerComposeDraft.mockReset()
  mocks.confirmPeerCompose.mockReset()
  mocks.readPeerComposeOperation.mockReset()
  mocks.listPeerComposeDrafts.mockReset()
  mocks.readPeerComposeDraft.mockReset()
  mocks.listPeerComposeDrafts.mockResolvedValue({ schemaVersion: 1, drafts: [] })
  mocks.setActiveView.mockReset()
  mocks.updateSettings.mockReset()
  mocks.targetEnv = null
  mocks.loadPeerComposeOptions.mockResolvedValue({ state: 'loaded', options, gaps: [] })
  mocks.savePeerComposeDraft.mockResolvedValue({
    schemaVersion: 1,
    draft: {
      draftId: 'peerdraft_abc123',
      repoId: 'repo-a',
      revision: 1,
      body: {} as never,
      taskSha256: 'a'.repeat(64),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    replaced: false
  })
})

describe('usePeerCompose', () => {
  async function ready() {
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched: () => {} }))
    await waitFor(() => expect(hook.result.current.status).toBe('ready'))
    return hook
  }

  it('reads the host policy once and seeds the form from its preset', async () => {
    const hook = await ready()
    expect(hook.result.current.presets.map((preset) => preset.presetId)).toEqual(['kernel-default'])
    expect(hook.result.current.repoId).toBe('repo-a')
    // Issue #190: one registered candidate is still normalized to a selectable value, and the
    // default is what the draft will carry.
    expect(hook.result.current.scaffolds.map((entry) => entry.scaffoldId)).toEqual(['default'])
    expect(hook.result.current.scaffoldId).toBe('default')
    expect(hook.result.current.peers).toBe('2')
    expect(hook.result.current.maxWorkers).toBe('2')
    expect(hook.result.current.review).toBeNull()
    expect(mocks.loadPeerComposeOptions).toHaveBeenCalledTimes(1)
  })

  it('reports an unsupported host as a named gap instead of an empty draft', async () => {
    mocks.loadPeerComposeOptions.mockResolvedValue({
      state: 'unsupported',
      gaps: [
        {
          code: 'capability_missing',
          field: 'orchestration.peer-compose.v1',
          message: 'This execution host predates task-level Peer launch.'
        }
      ]
    })
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched: () => {} }))
    await waitFor(() => expect(hook.result.current.status).toBe('unsupported'))
    expect(hook.result.current.blockers[0]).toContain('predates task-level Peer launch')
  })

  it('reports a host that answered with no policy as blocked, with the gap code and field intact', async () => {
    // Issue #185: this answer is a successful RPC, so it used to install `ready` and the form's
    // Review click was the first place the missing policy became visible.
    mocks.loadPeerComposeOptions.mockResolvedValue({
      state: 'loaded',
      options: {
        ...options,
        policy: null,
        capabilities: { peerCompose: true, controllerLaunch: true, schedulerHandoff: false }
      },
      gaps: [
        {
          code: 'policy_unconfigured',
          field: 'PEER_COMPOSE_HOST_POLICY',
          message:
            'This execution host has no Peer compose policy. Deployment configures one file and ' +
            'points PEER_COMPOSE_HOST_POLICY at it; a task cannot supply it.'
        }
      ]
    })
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched: () => {} }))
    await waitFor(() => expect(hook.result.current.status).toBe('blocked'))
    expect(hook.result.current.presets).toEqual([])
    expect(hook.result.current.gaps[0]).toMatchObject({
      code: 'policy_unconfigured',
      field: 'PEER_COMPOSE_HOST_POLICY'
    })
    // The blocker keeps the code and the field, not only the prose: the two repairs differ.
    expect(hook.result.current.blockers[0]).toContain('policy_unconfigured')
    expect(hook.result.current.blockers[0]).toContain('PEER_COMPOSE_HOST_POLICY')
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    expect(mocks.savePeerComposeDraft).not.toHaveBeenCalled()
    expect(mocks.reviewPeerComposeDraft).not.toHaveBeenCalled()
  })

  it('blocks a host whose capability matrix is missing something every draft needs', async () => {
    mocks.loadPeerComposeOptions.mockResolvedValue({
      state: 'loaded',
      options: {
        ...options,
        capabilities: { peerCompose: true, controllerLaunch: true, schedulerHandoff: false }
      },
      gaps: [
        {
          code: 'scheduler_handoff_unsupported',
          field: 'schedulerPolicies',
          message: 'This host pins a scheduler policy with inputSchema 1, which cannot receive the approved archive root.'
        }
      ]
    })
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched: () => {} }))
    await waitFor(() => expect(hook.result.current.status).toBe('blocked'))
    expect(hook.result.current.blockers[0]).toContain('scheduler_handoff_unsupported')
    expect(hook.result.current.blockers[0]).toContain('schedulerPolicies')
    // The policy itself loaded, so the snapshot of the host is still available for the gap panel.
    expect(hook.result.current.options?.policy?.policyId).toBe('host-a')
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    expect(mocks.reviewPeerComposeDraft).not.toHaveBeenCalled()
  })

  it('keeps a policy that approves no preset reviewable, and says what is missing', async () => {
    mocks.loadPeerComposeOptions.mockResolvedValue({
      state: 'loaded',
      options: {
        ...options,
        policy: { ...options.policy!, presets: [] }
      },
      gaps: []
    })
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched: () => {} }))
    await waitFor(() => expect(hook.result.current.status).toBe('ready'))
    expect(hook.result.current.presets).toEqual([])
    expect(hook.result.current.blockers.join(' ')).toContain('no Peer preset')
  })

  it('carries the selected scaffoldId into the saved draft, so the revision and trial key move', async () => {
    mocks.loadPeerComposeOptions.mockResolvedValue({
      state: 'loaded',
      gaps: [],
      options: {
        ...options,
        policy: {
          ...options.policy!,
          repos: [
            {
              repoId: 'repo-a',
              repoPath: '/srv/repo',
              workspaceRoot: '/srv/workspaces',
              scaffoldConfigured: true,
              scaffolds: [
                { scaffoldId: 's-a', label: 'A', sha: 'b'.repeat(40), default: true },
                { scaffoldId: 's-b', label: 'B', sha: 'c'.repeat(40) }
              ]
            }
          ]
        }
      }
    })
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_abc',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    const hook = await ready()
    expect(hook.result.current.scaffoldId).toBe('s-a')
    act(() => hook.result.current.setScaffoldId('s-b'))
    expect(hook.result.current.draftState).toBe('dirty')
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    const savedBody = mocks.savePeerComposeDraft.mock.calls[0]?.[0] as {
      draft: { scaffoldId?: string }
    }
    expect(savedBody.draft.scaffoldId).toBe('s-b')
  })

  it('does not consult the host while another launch mode is selected', () => {
    renderHook(() => usePeerCompose({ active: true, mode: 'single', onLaunched: () => {} }))
    expect(mocks.loadPeerComposeOptions).not.toHaveBeenCalled()
  })

  it('saves, reviews and passes the returned token to confirm; nothing starts before launch', async () => {
    const hook = await ready()
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_abc',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    expect(mocks.savePeerComposeDraft).toHaveBeenCalledTimes(1)
    const savedBody = mocks.savePeerComposeDraft.mock.calls[0]?.[0] as {
      draft: { scaffoldId?: string }
    }
    // The choice travels with the draft, so changing it bumps the revision and therefore the
    // trial key; it is never a UI-only preference applied at confirm.
    expect(savedBody.draft.scaffoldId).toBe('default')
    expect(hook.result.current.review?.population.peers).toBe(2)
    expect(mocks.confirmPeerCompose).not.toHaveBeenCalled()

    mocks.confirmPeerCompose.mockResolvedValue({
      schemaVersion: 1,
      operationId: 'peercompose_peerdraft_abc123_r1',
      state: 'completed',
      launch: {
        launchId: 'peertrial_abc123',
        planSha256: 'f'.repeat(64),
        trialDir: resolution.directories.trialDir,
        archiveRoot: '/srv/archive',
        receipt: {
          trialId: 'peer-team2-w2-abcd1234',
          peers: 2,
          runs: 1,
          worktrees: 2,
          workerLimit: 2,
          boardEnabled: true,
          evaluator: null,
          acceptedAt: '2026-01-01T00:00:00.000Z',
          presetId: 'kernel-default'
        }
      },
      snapshotSha256: 'g'.repeat(64),
      gaps: [],
      message: 'Launch peertrial_abc123 accepted.'
    })
    await act(async () => {
      await hook.result.current.launch()
    })
    expect(mocks.confirmPeerCompose).toHaveBeenCalledWith(
      expect.objectContaining({
        draftId: 'peerdraft_abc123',
        revision: 1,
        reviewToken: 'peerreview_abc'
      })
    )
    expect(mocks.setActiveView).toHaveBeenCalledWith('runs')
    // The Runs view reopens the trial from this acceptance record, not from a status cache.
    const saved = (mocks.updateSettings.mock.calls[0] as unknown[] | undefined)?.[0] as {
      peerLaunchReceipts?: { launchId: string; trialId: string; peers: number }[]
    }
    expect(saved.peerLaunchReceipts?.[0]).toMatchObject({
      launchId: 'peertrial_abc123',
      trialId: 'peer-team2-w2-abcd1234',
      peers: 2
    })
  })

  it('never confirms with an empty token when the review was blocked', async () => {
    const hook = await ready()
    act(() => hook.result.current.setPrompt('A task nobody approved.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'blocked',
      draftId: 'peerdraft_abc123',
      revision: 1,
      gaps: [{ code: 'grant_missing', message: 'No approved grant names this task.' }],
      requestSummary: 'Peer launch request (draft peerdraft_abc123)'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    expect(hook.result.current.review).toBeNull()
    expect(hook.result.current.reviewGaps[0]?.code).toBe('grant_missing')
    expect(hook.result.current.requestSummary).toContain('Peer launch request')
    await act(async () => {
      await hook.result.current.launch()
    })
    expect(mocks.confirmPeerCompose).not.toHaveBeenCalled()
  })

  it('surfaces a lost save race as a conflict and keeps the edit', async () => {
    const hook = await ready()
    act(() => hook.result.current.setPrompt('A newer task.'))
    mocks.savePeerComposeDraft.mockRejectedValue(
      new Error('peer_compose_draft_revision_conflict: another window saved first')
    )
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    expect(hook.result.current.draftState).toBe('conflict')
    expect(hook.result.current.prompt).toBe('A newer task.')
    expect(mocks.reviewPeerComposeDraft).not.toHaveBeenCalled()
  })

  it('opens a draft the host holds when the composer is asked to continue one', async () => {
    mocks.listPeerComposeDrafts.mockResolvedValue({
      schemaVersion: 1,
      drafts: [
        {
          draftId: 'peerdraft_imported',
          revision: 2,
          repoId: 'repo-a',
          presetId: 'kernel-default',
          promptExcerpt: 'Imported task',
          taskSha256: 'a'.repeat(64),
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    })
    mocks.readPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      draft: {
        draftId: 'peerdraft_imported',
        repoId: 'repo-a',
        revision: 2,
        body: {
          presetId: 'kernel-default',
          repoId: 'repo-a',
          baseRef: 'main',
          prompt: 'Imported task text.',
          boardEnabled: false,
          peers: 2,
          maxWorkers: 1,
          durationMinutes: 30,
          deadlineAt: '2999-01-01T00:00:00.000Z',
          budgetMaxSubmissions: 2,
          taskRecordId: null
        },
        taskSha256: 'a'.repeat(64),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    })
    setPeerComposeDraftHandoff({
      target: { kind: 'local' },
      draftId: 'peerdraft_imported',
      revision: 2
    })
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched: () => {} }))
    await waitFor(() => expect(hook.result.current.draftId).toBe('peerdraft_imported'))

    // The composer shows the host's copy, and the revision it read is what a save will CAS against.
    expect(hook.result.current.prompt).toBe('Imported task text.')
    expect(hook.result.current.revision).toBe(2)
    expect(hook.result.current.peers).toBe('2')
    expect(hook.result.current.draftState).toBe('saved')
    expect(hook.result.current.savedDrafts.map((entry) => entry.draftId)).toEqual([
      'peerdraft_imported'
    ])
  })

  it('reopens a listed draft by id and marks it saved', async () => {
    const hook = await ready()
    mocks.readPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      draft: {
        draftId: 'peerdraft_other',
        repoId: 'repo-a',
        revision: 7,
        body: {
          presetId: 'kernel-default',
          repoId: 'repo-a',
          baseRef: 'release/1',
          prompt: 'Another saved task.',
          boardEnabled: true,
          peers: 3,
          maxWorkers: 3,
          durationMinutes: 45,
          deadlineAt: '2999-03-01T00:00:00.000Z',
          budgetMaxSubmissions: 3,
          taskRecordId: null
        },
        taskSha256: 'b'.repeat(64),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z'
      }
    })
    await act(async () => {
      await hook.result.current.openSavedDraft('peerdraft_other')
    })
    expect(hook.result.current.draftId).toBe('peerdraft_other')
    expect(hook.result.current.revision).toBe(7)
    expect(hook.result.current.prompt).toBe('Another saved task.')
    expect(hook.result.current.baseRef).toBe('release/1')
    expect(hook.result.current.draftState).toBe('saved')
  })

  it('does not attach a confirmation that returns after the host changed', async () => {
    const onLaunched = vi.fn()
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched }))
    await waitFor(() => expect(hook.result.current.status).toBe('ready'))
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_host_a',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    let resolveConfirm: (value: unknown) => void = () => {}
    mocks.confirmPeerCompose.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveConfirm = resolve
        })
    )
    let pending: Promise<void> = Promise.resolve()
    act(() => {
      pending = hook.result.current.launch()
    })
    await waitFor(() => expect(mocks.confirmPeerCompose).toHaveBeenCalledTimes(1))
    const operationId = (
      mocks.confirmPeerCompose.mock.calls[0]?.[0] as { operationId: string }
    ).operationId

    // The user switches host while the first host is still confirming.
    mocks.targetEnv = 'env-beta'
    act(() => {
      mocks.settings = { ...mocks.settings }
      hook.rerender()
    })
    await act(async () => {
      resolveConfirm({
        schemaVersion: 1,
        operationId,
        state: 'completed',
        launch: {
          launchId: 'peertrial_host_a',
          planSha256: 'f'.repeat(64),
          trialDir: '/srv/workspaces/.orca/peer/peerdraft_abc123/trial-1',
          archiveRoot: '/srv/archive'
        },
        snapshotSha256: 'g'.repeat(64),
        gaps: [],
        message: 'Launch accepted.',
        verification: 'launch_recorded'
      })
      await pending
    })

    // Nothing from the old host is installed on the new one.
    expect(onLaunched).not.toHaveBeenCalled()
    expect(mocks.setActiveView).not.toHaveBeenCalled()
    expect(hook.result.current.launchResult).toBeNull()
    // The message names the operation so a human can look it up on the host that ran it…
    expect(hook.result.current.errorMessage).toContain(operationId)
    expect(hook.result.current.errorMessage).toContain('execution host that ran it')
    // …and the UI offers no pointer that would query it against the new host.
    await act(async () => {
      await hook.result.current.checkOperation()
    })
    expect(mocks.readPeerComposeOperation).not.toHaveBeenCalled()
  })

  it('frees the new host after a confirmation was in flight when the host changed', async () => {
    const onLaunched = vi.fn()
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched }))
    await waitFor(() => expect(hook.result.current.status).toBe('ready'))
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_host_a',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    mocks.confirmPeerCompose.mockImplementation(
      () => new Promise(() => {})
    )
    act(() => {
      void hook.result.current.launch()
    })
    await waitFor(() => expect(hook.result.current.confirming).toBe(true))

    // The user switches host while the first confirmation is still unanswered.
    mocks.targetEnv = 'env-beta'
    act(() => {
      mocks.settings = { ...mocks.settings }
      hook.rerender()
    })
    // The new host must not inherit the old request's busy flag, or Peer stays disabled forever.
    await waitFor(() => expect(hook.result.current.confirming).toBe(false))

    // …and it must actually be usable: review the draft here, then confirm it here.
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    await waitFor(() => expect(hook.result.current.review).not.toBeNull())
    mocks.confirmPeerCompose.mockResolvedValue({
      schemaVersion: 1,
      operationId: 'peercompose_host_b',
      state: 'completed',
      launch: {
        launchId: 'peertrial_host_b',
        planSha256: 'f'.repeat(64),
        trialDir: '/srv/workspaces/.orca/peer/peerdraft_abc123/trial-2',
        archiveRoot: '/srv/archive'
      },
      snapshotSha256: 'g'.repeat(64),
      gaps: [],
      message: 'Launch accepted.',
      verification: 'launch_recorded'
    })
    await act(async () => {
      await hook.result.current.launch()
    })
    expect(onLaunched).toHaveBeenCalledTimes(1)
    expect(mocks.setActiveView).toHaveBeenCalledWith('runs')
  })

  it('frees the review flag when an edit outlives the review it invalidated', async () => {
    const hook = await ready()
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    let resolveReview: (value: unknown) => void = () => {}
    mocks.reviewPeerComposeDraft.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveReview = resolve
        })
    )
    let pending: Promise<void> = Promise.resolve()
    act(() => {
      pending = hook.result.current.beginConfirm()
    })
    await waitFor(() => expect(mocks.reviewPeerComposeDraft).toHaveBeenCalledTimes(1))
    expect(hook.result.current.reviewing).toBe(true)
    // The user keeps typing: the answer becomes stale, but the request still owns its busy flag.
    act(() => hook.result.current.setPrompt('A different objective.'))
    await act(async () => {
      resolveReview({
        schemaVersion: 1,
        outcome: 'reviewed',
        review: resolution,
        reviewToken: 'peerreview_stale',
        reviewTokenSha256: 'e'.repeat(64),
        expiresAt: '2999-01-01T00:00:00.000Z'
      })
      await pending
    })
    expect(hook.result.current.review).toBeNull()
    expect(hook.result.current.reviewing).toBe(false)
  })

  it('frees the confirmation flag when another draft is opened mid-flight', async () => {
    const hook = await ready()
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_host_a',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    mocks.confirmPeerCompose.mockImplementation(() => new Promise(() => {}))
    act(() => {
      void hook.result.current.launch()
    })
    await waitFor(() => expect(hook.result.current.confirming).toBe(true))
    mocks.readPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      draft: {
        draftId: 'peerdraft_other',
        repoId: 'repo-a',
        revision: 4,
        body: {
          presetId: 'kernel-default',
          repoId: 'repo-a',
          baseRef: 'main',
          prompt: 'Another task.',
          boardEnabled: true,
          peers: 2,
          maxWorkers: 2,
          durationMinutes: 30,
          deadlineAt: '2999-01-01T00:00:00.000Z',
          budgetMaxSubmissions: 1,
          taskRecordId: null
        },
        taskSha256: 'b'.repeat(64),
        createdAt: '',
        updatedAt: ''
      }
    })
    await act(async () => {
      await hook.result.current.openSavedDraft('peerdraft_other')
    })
    expect(hook.result.current.confirming).toBe(false)
    expect(hook.result.current.draftId).toBe('peerdraft_other')
  })

  it('does not consume a draft handoff when the load finished after a host switch', async () => {
    let resolveList: (value: unknown) => void = () => {}
    mocks.listPeerComposeDrafts.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve
        })
    )
    setPeerComposeDraftHandoff({
      target: { kind: 'local' },
      draftId: 'peerdraft_from_old_host',
      revision: 1
    })
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched: () => {} }))
    await waitFor(() => expect(mocks.listPeerComposeDrafts).toHaveBeenCalledTimes(1))
    mocks.targetEnv = 'env-beta'
    act(() => {
      mocks.settings = { ...mocks.settings }
      hook.rerender()
    })
    await waitFor(() => expect(mocks.listPeerComposeDrafts).toHaveBeenCalledTimes(2))
    await act(async () => {
      resolveList({ schemaVersion: 1, drafts: [] })
    })
    // The old host's load must not open a draft on the new host.
    expect(mocks.readPeerComposeDraft).not.toHaveBeenCalled()
  })

  it('shows a failed confirmation in the dialog and never reports it as launched', async () => {
    const onLaunched = vi.fn()
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched }))
    await waitFor(() => expect(hook.result.current.status).toBe('ready'))
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_abc',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    mocks.confirmPeerCompose.mockResolvedValue({
      schemaVersion: 1,
      operationId: 'peercompose_peerdraft_abc123_r1_1',
      state: 'failed',
      launch: null,
      snapshotSha256: null,
      gaps: [{ code: 'review_stale', message: 'The host configuration moved; review again.' }],
      message: 'Nothing was started.',
      verification: 'no_launch_recorded'
    })
    await act(async () => {
      await hook.result.current.launch()
    })
    expect(hook.result.current.launchResult?.state).toBe('failed')
    expect(hook.result.current.reviewGaps[0]?.code).toBe('review_stale')
    // Failed means the draft stays open for a legitimate retry, not a closed dialog. The review is
    // dropped because confirming it again would replay the same refused attempt; a fresh review is
    // the recovery path (pinned by the modal gate test).
    expect(hook.result.current.review).toBeNull()
    expect(hook.result.current.draftId).not.toBeNull()
    await act(async () => {
      await hook.result.current.launch()
    })
    expect(mocks.confirmPeerCompose).toHaveBeenCalledTimes(1)
    expect(onLaunched).not.toHaveBeenCalled()
    expect(mocks.setActiveView).not.toHaveBeenCalled()
  })

  it('keeps a pending confirmation open and re-reads it by the same operation id', async () => {
    const onLaunched = vi.fn()
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched }))
    await waitFor(() => expect(hook.result.current.status).toBe('ready'))
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_abc',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    // The id is derived from the review token, so echo whatever the hook sent instead of guessing it.
    mocks.confirmPeerCompose.mockImplementation(async (args: { operationId: string }) => ({
      schemaVersion: 1,
      operationId: args.operationId,
      state: 'pending',
      launch: null,
      snapshotSha256: 'f'.repeat(64),
      gaps: [],
      message: 'This operation is still being started.',
      verification: 'no_launch_recorded'
    }))
    await act(async () => {
      await hook.result.current.launch()
    })
    const operationId = operationIdOfFirstConfirmCall()
    expect(operationId.startsWith('peercompose_peerdraft_abc123_r1_')).toBe(true)
    expect(onLaunched).not.toHaveBeenCalled()
    expect(mocks.setActiveView).not.toHaveBeenCalled()

    mocks.readPeerComposeOperation.mockResolvedValue({
      schemaVersion: 1,
      operationId,
      state: 'completed',
      launch: {
        launchId: 'peertrial_abc123',
        planSha256: 'f'.repeat(64),
        trialDir: resolution.directories.trialDir,
        archiveRoot: '/srv/archive'
      },
      snapshotSha256: 'f'.repeat(64),
      gaps: [],
      message: 'Launch accepted.',
      verification: 'launch_recorded'
    })
    await act(async () => {
      await hook.result.current.checkOperation()
    })
    expect(mocks.readPeerComposeOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operationId })
    )
    expect(onLaunched).toHaveBeenCalledTimes(1)
  })

  it('shows a transport failure instead of pretending the launch happened', async () => {
    const onLaunched = vi.fn()
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched }))
    await waitFor(() => expect(hook.result.current.status).toBe('ready'))
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_abc',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    mocks.confirmPeerCompose.mockRejectedValue(new Error('socket closed'))
    await act(async () => {
      await hook.result.current.launch()
    })
    expect(hook.result.current.errorMessage).toContain('socket closed')
    expect(onLaunched).not.toHaveBeenCalled()
  })

  it('discards a review that resolves after the form changed', async () => {
    const hook = await ready()
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    let resolveReview: (value: unknown) => void = () => {}
    mocks.reviewPeerComposeDraft.mockImplementation(
      () => new Promise((resolve) => {
        resolveReview = resolve
      })
    )
    let pending: Promise<void> = Promise.resolve()
    act(() => {
      pending = hook.result.current.beginConfirm()
    })
    await waitFor(() => expect(mocks.reviewPeerComposeDraft).toHaveBeenCalledTimes(1))
    // The user keeps typing while the host is resolving.
    act(() => hook.result.current.setPrompt('A different objective.'))
    await act(async () => {
      resolveReview({
        schemaVersion: 1,
        outcome: 'reviewed',
        review: resolution,
        reviewToken: 'peerreview_stale',
        reviewTokenSha256: 'e'.repeat(64),
        expiresAt: '2999-01-01T00:00:00.000Z'
      })
      await pending
    })
    expect(hook.result.current.review).toBeNull()
    await act(async () => {
      await hook.result.current.launch()
    })
    expect(mocks.confirmPeerCompose).not.toHaveBeenCalled()
  })

  it('starts over when the execution host changes, so an old host review cannot be confirmed', async () => {
    const hook = await ready()
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_host_a',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    expect(hook.result.current.review).not.toBeNull()
    expect(hook.result.current.draftId).not.toBeNull()

    mocks.targetEnv = 'env-beta'
    act(() => {
      mocks.settings = { ...mocks.settings }
      hook.rerender()
    })
    await waitFor(() => expect(mocks.loadPeerComposeOptions).toHaveBeenCalledTimes(2))
    expect(hook.result.current.review).toBeNull()
    expect(hook.result.current.draftId).toBeNull()
    expect(hook.result.current.revision).toBeNull()
    await act(async () => {
      await hook.result.current.launch()
    })
    expect(mocks.confirmPeerCompose).not.toHaveBeenCalled()
  })

  it('does not install a save that returns after the user edited again', async () => {
    const hook = await ready()
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    let resolveSave: (value: unknown) => void = () => {}
    mocks.savePeerComposeDraft.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve
        })
    )
    let pending: Promise<void> = Promise.resolve()
    act(() => {
      pending = hook.result.current.beginConfirm()
    })
    await waitFor(() => expect(mocks.savePeerComposeDraft).toHaveBeenCalledTimes(1))
    act(() => hook.result.current.setPrompt('A different objective.'))
    await act(async () => {
      resolveSave({
        schemaVersion: 1,
        draft: {
          draftId: 'peerdraft_stale',
          repoId: 'repo-a',
          revision: 4,
          body: {} as never,
          taskSha256: 'a'.repeat(64),
          createdAt: '',
          updatedAt: ''
        },
        replaced: false
      })
      await pending
    })
    // The revision describes text the screen no longer shows, so it is not adopted.
    expect(hook.result.current.draftId).toBeNull()
    expect(hook.result.current.revision).toBeNull()
    expect(hook.result.current.draftState).toBe('dirty')
  })

  it('drops an options answer from the host the user already left', async () => {
    let resolveFirst: (value: unknown) => void = () => {}
    mocks.loadPeerComposeOptions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        })
    )
    const hook = renderHook(() => usePeerCompose({ active: true, mode: 'peer', onLaunched: () => {} }))
    await waitFor(() => expect(mocks.loadPeerComposeOptions).toHaveBeenCalledTimes(1))
    mocks.targetEnv = 'env-beta'
    act(() => {
      mocks.settings = { ...mocks.settings }
      hook.rerender()
    })
    await waitFor(() => expect(mocks.loadPeerComposeOptions).toHaveBeenCalledTimes(2))
    await act(async () => {
      resolveFirst({ state: 'loaded', options, gaps: [] })
    })
    // The second answer is the one that stands; the first host's summary never lands.
    expect(hook.result.current.status).toBe('ready')
  })

  it('drops a saved draft that arrives after another draft was opened', async () => {
    const hook = await ready()
    let resolveFirst: (value: unknown) => void = () => {}
    mocks.readPeerComposeDraft
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockResolvedValueOnce({
        schemaVersion: 1,
        draft: {
          draftId: 'peerdraft_second',
          repoId: 'repo-a',
          revision: 9,
          body: {
            presetId: 'kernel-default',
            repoId: 'repo-a',
            baseRef: 'main',
            prompt: 'Second draft.',
            boardEnabled: true,
            peers: 2,
            maxWorkers: 2,
            durationMinutes: 30,
            deadlineAt: '2999-01-01T00:00:00.000Z',
            budgetMaxSubmissions: 1,
            taskRecordId: null
          },
          taskSha256: 'b'.repeat(64),
          createdAt: '',
          updatedAt: ''
        }
      })
    let first: Promise<void> = Promise.resolve()
    act(() => {
      first = hook.result.current.openSavedDraft('peerdraft_first')
    })
    await waitFor(() => expect(mocks.readPeerComposeDraft).toHaveBeenCalledTimes(1))
    await act(async () => {
      await hook.result.current.openSavedDraft('peerdraft_second')
    })
    await act(async () => {
      resolveFirst({
        schemaVersion: 1,
        draft: {
          draftId: 'peerdraft_first',
          repoId: 'repo-a',
          revision: 1,
          body: {
            presetId: 'kernel-default',
            repoId: 'repo-a',
            baseRef: 'main',
            prompt: 'First draft.',
            boardEnabled: true,
            peers: 2,
            maxWorkers: 2,
            durationMinutes: 30,
            deadlineAt: '2999-01-01T00:00:00.000Z',
            budgetMaxSubmissions: 1,
            taskRecordId: null
          },
          taskSha256: 'c'.repeat(64),
          createdAt: '',
          updatedAt: ''
        }
      })
      await first
    })
    expect(hook.result.current.draftId).toBe('peerdraft_second')
    expect(hook.result.current.prompt).toBe('Second draft.')
  })

  it('clears a previous review when a field changes', async () => {
    const hook = await ready()
    act(() => hook.result.current.setPrompt('Optimise the parser.'))
    mocks.reviewPeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      outcome: 'reviewed',
      review: resolution,
      reviewToken: 'peerreview_abc',
      reviewTokenSha256: 'e'.repeat(64),
      expiresAt: '2999-01-01T00:00:00.000Z'
    })
    await act(async () => {
      await hook.result.current.beginConfirm()
    })
    expect(hook.result.current.review).not.toBeNull()
    act(() => hook.result.current.setPeers('3'))
    expect(hook.result.current.review).toBeNull()
    expect(hook.result.current.draftState).toBe('dirty')
  })
})
