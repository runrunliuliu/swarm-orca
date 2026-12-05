// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as PeerComposeClient from '@/lib/peer-compose-client'
import type { PeerComposeOptionsResult } from '../../../shared/peer-compose'

/**
 * The modal's Peer gate (issue #168): the first click must be able to ask for a review, and only a
 * completed launch may close the composer.
 *
 * This is the gate the section cannot test: `createDisabled` and `handleCreate` live in the modal.
 * The card is replaced by a minimal probe so the assertions are about the modal's decisions, not
 * about layout.
 */

const mocks = vi.hoisted(() => ({
  loadPeerComposeOptions: vi.fn(),
  savePeerComposeDraft: vi.fn(),
  reviewPeerComposeDraft: vi.fn(),
  confirmPeerCompose: vi.fn(),
  readPeerComposeOperation: vi.fn(),
  listPeerComposeDrafts: vi.fn(),
  readPeerComposeDraft: vi.fn(),
  closeModal: vi.fn(),
  setActiveView: vi.fn(),
  // Stable identities: the hook memoizes on `settings`, so a fresh object per selector call would
  // re-run the load effect forever (this actually happened while writing this test).
  settings: { defaultTuiAgent: null, disabledTuiAgents: [] },
  modalData: {} as Record<string, unknown>
}))

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: unknown) => unknown) =>
      selector({
        activeModal: 'new-workspace-composer',
        modalData: mocks.modalData,
        closeModal: mocks.closeModal,
        setActiveView: mocks.setActiveView,
        settings: mocks.settings,
        updateSettings: vi.fn(async () => {}),
        fetchSettings: vi.fn(async () => {}),
        openModal: vi.fn(),
        openSettingsPage: vi.fn(),
        openSettingsTarget: vi.fn(),
        setRuntimeEnvironmentStatus: vi.fn(),
        projects: [],
        repos: [],
        worktreesByRepo: {}
      }),
    { getState: () => ({}) }
  )
}))

vi.mock('@/runtime/runtime-client-target', () => ({
  getActiveRuntimeTarget: () => ({ kind: 'local' })
}))

vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@/hooks/useComposerState', () => ({
  useComposerState: () => ({
    cardProps: {
      projectOptions: [],
      selectedProjectId: null,
      detectedAgentIds: null,
      smartNameSelection: null
    },
    composerRef: { current: null },
    onComposerNodeChange: () => {},
    nameInputRef: { current: null },
    submitQuick: vi.fn(async () => {}),
    createDisabled: false,
    selectAddedProjectRepo: () => {}
  })
}))

vi.mock('@/components/agent/AgentSettingsDialog', () => ({
  default: () => null
}))

/**
 * A probe card: it exposes the four facts the modal decides — the primary gate, the mode switch,
 * the review state and the launch result — without pulling in the real card's dialogs.
 */
vi.mock('@/components/NewWorkspaceComposerCard', () => ({
  default: (props: {
    createDisabled?: boolean
    onCreate?: () => void
    onLaunchModeChange?: (mode: string) => void
    peerLaunch?: {
      prompt: string
      setPrompt: (value: string) => void
      review: unknown
      status?: string
      blockers?: readonly string[]
      launchResult: { state: string } | null
      errorMessage: string | null
      launch: () => Promise<void>
    }
  }) => (
    <div>
      <button type="button" data-mode-peer onClick={() => props.onLaunchModeChange?.('peer')}>
        peer mode
      </button>
      <button
        type="button"
        data-primary
        disabled={props.createDisabled === true}
        onClick={props.onCreate}
      >
        primary
      </button>
      <textarea
        data-prompt
        value={props.peerLaunch?.prompt ?? ''}
        onChange={(event) => props.peerLaunch?.setPrompt(event.target.value)}
      />
      <span data-peer-state>{props.peerLaunch?.review ? 'review' : 'create'}</span>
      <span data-launch-state>{props.peerLaunch?.launchResult?.state ?? 'none'}</span>
      <span data-peer-error>{props.peerLaunch?.errorMessage ?? ''}</span>
      <span data-peer-status>{props.peerLaunch?.status ?? ''}</span>
      {/* The real card renders these in the section; the probe only needs the gate's own inputs. */}
      <span data-peer-blockers>{(props.peerLaunch?.blockers ?? []).join(' | ')}</span>
      <button type="button" data-confirm onClick={() => void props.peerLaunch?.launch()}>
        confirm
      </button>
    </div>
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

import NewWorkspaceComposerModal from './NewWorkspaceComposerModal'

// React only honours `act` when the environment says it is a test renderer; this file renders the
// real modal (the card is a probe), so it needs the flag explicitly.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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

const reviewed = {
  schemaVersion: 1,
  outcome: 'reviewed',
  reviewToken: 'peerreview_abc',
  reviewTokenSha256: 'e'.repeat(64),
  expiresAt: '2999-01-01T00:00:00.000Z',
  review: {
    draftId: 'peerdraft_abc123',
    revision: 1,
    taskSha256: 'a'.repeat(64),
    preset: { presetId: 'kernel-default', label: 'Kernel default' },
    repo: { repoId: 'repo-a', repoPath: '/srv/repo', baseRef: 'main', baseSha: 'b'.repeat(40) },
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
    grants: [],
    directories: {
      trialDir: '/srv/workspaces/.orca/peer/peerdraft_abc123/trial-1',
      workspaceRoot: '/srv/workspaces',
      archiveRoot: '/srv/archive',
      archiveLeafPattern: 'trial-<trialId>-<slug> under the archive root'
    },
    scheduler: { policyRefs: [], inputSchema: 2 },
    policy: { policyId: 'host-a' },
    notes: []
  }
} as const

function render(): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  act(() => {
    createRoot(container).render(<NewWorkspaceComposerModal />)
  })
  return container
}

async function enterPeerMode(
  container: HTMLElement
): Promise<{ primary: HTMLButtonElement; prompt: HTMLTextAreaElement }> {
  const peerMode = container.querySelector('[data-mode-peer]') as HTMLButtonElement
  await act(async () => {
    peerMode.click()
  })
  await vi.waitFor(() =>
    expect(container.querySelector('[data-peer-state]')?.textContent).toBe('create')
  )
  return {
    primary: container.querySelector('[data-primary]') as HTMLButtonElement,
    prompt: container.querySelector('[data-prompt]') as HTMLTextAreaElement
  }
}

async function typePrompt(prompt: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value'
    )?.set
    setter?.call(prompt, value)
    prompt.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

afterEach(() => {
  document.body.innerHTML = ''
  mocks.modalData = {}
  for (const mock of Object.values(mocks)) {
    ;(mock as { mockReset?: () => void }).mockReset?.()
  }
})

function arrange(): void {
  mocks.loadPeerComposeOptions.mockResolvedValue({ state: 'loaded', options, gaps: [] })
  mocks.listPeerComposeDrafts.mockResolvedValue({ schemaVersion: 1, drafts: [] })
  mocks.savePeerComposeDraft.mockResolvedValue({
    schemaVersion: 1,
    draft: {
      draftId: 'peerdraft_abc123',
      repoId: 'repo-a',
      revision: 1,
      body: {} as never,
      taskSha256: 'a'.repeat(64),
      createdAt: '',
      updatedAt: ''
    },
    replaced: false
  })
  mocks.reviewPeerComposeDraft.mockResolvedValue(reviewed)
}

describe('modal Peer gate', () => {
  it('opens directly in Peer mode when the caller asked for it', async () => {
    arrange()
    mocks.modalData = { initialLaunchMode: 'peer' }
    const container = render()
    // No mode click: the modal read the requested mode, which is how Settings opens an imported
    // draft into the surface that can actually show it.
    await vi.waitFor(() =>
      expect(container.querySelector('[data-peer-state]')?.textContent).toBe('create')
    )
    expect(container.querySelector('[data-prompt]')).not.toBeNull()
  })

  it('consumes a draft handoff for this host when it opens in Peer mode', async () => {
    arrange()
    mocks.modalData = { initialLaunchMode: 'peer' }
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
          boardEnabled: true,
          peers: 2,
          maxWorkers: 2,
          durationMinutes: 30,
          deadlineAt: '2999-01-01T00:00:00.000Z',
          budgetMaxSubmissions: 1,
          taskRecordId: null
        },
        taskSha256: 'a'.repeat(64),
        createdAt: '',
        updatedAt: ''
      }
    })
    const { setPeerComposeDraftHandoff } = await import('@/lib/peer-compose-client')
    setPeerComposeDraftHandoff({
      target: { kind: 'local' },
      draftId: 'peerdraft_imported',
      revision: 2
    })
    const container = render()
    await vi.waitFor(() => expect(mocks.readPeerComposeDraft).toHaveBeenCalledTimes(1))
    await vi.waitFor(() =>
      expect((container.querySelector('[data-prompt]') as HTMLTextAreaElement).value).toBe(
        'Imported task text.'
      )
    )
  })

  it('can ask for the first review: no review yet does not disable the primary action', async () => {
    arrange()
    const container = render()
    const { prompt } = await enterPeerMode(container)
    await typePrompt(prompt, 'Optimise the parser.')
    await vi.waitFor(() =>
      expect(container.querySelector('[data-primary]')?.hasAttribute('disabled')).toBe(false)
    )
    await act(async () => {
      ;(container.querySelector('[data-primary]') as HTMLButtonElement).click()
    })
    await vi.waitFor(() => expect(mocks.reviewPeerComposeDraft).toHaveBeenCalledTimes(1))
    await vi.waitFor(() =>
      expect(container.querySelector('[data-peer-state]')?.textContent).toBe('review')
    )
    // With a review open the confirm panel owns the action, so the composer button is gated.
    await vi.waitFor(() =>
      expect(container.querySelector('[data-primary]')?.hasAttribute('disabled')).toBe(true)
    )
  })

  it('does not submit a second review while one is open', async () => {
    arrange()
    const container = render()
    const { prompt } = await enterPeerMode(container)
    await typePrompt(prompt, 'Optimise the parser.')
    await vi.waitFor(() =>
      expect(container.querySelector('[data-primary]')?.hasAttribute('disabled')).toBe(false)
    )
    await act(async () => {
      ;(container.querySelector('[data-primary]') as HTMLButtonElement).click()
    })
    await vi.waitFor(() => expect(mocks.reviewPeerComposeDraft).toHaveBeenCalledTimes(1))
    await act(async () => {
      ;(container.querySelector('[data-primary]') as HTMLButtonElement).click()
    })
    expect(mocks.reviewPeerComposeDraft).toHaveBeenCalledTimes(1)
  })

  it('does not ask for a review on a host that answered with no policy, and names the gap', async () => {
    // Issue #185: this answer is a successful RPC, so the primary action used to look ready and the
    // only explanation arrived after Review failed.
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
    mocks.listPeerComposeDrafts.mockResolvedValue({ schemaVersion: 1, drafts: [] })
    const container = render()
    const { primary } = await enterPeerMode(container)
    await vi.waitFor(() =>
      expect(container.querySelector('[data-peer-status]')?.textContent).toBe('blocked')
    )
    expect(primary.hasAttribute('disabled')).toBe(true)
    // The reason is on screen before anything is typed, and it names both code and field.
    const blockers = container.querySelector('[data-peer-blockers]')?.textContent ?? ''
    expect(blockers).toContain('policy_unconfigured')
    expect(blockers).toContain('PEER_COMPOSE_HOST_POLICY')
    await act(async () => {
      primary.click()
    })
    expect(mocks.savePeerComposeDraft).not.toHaveBeenCalled()
    expect(mocks.reviewPeerComposeDraft).not.toHaveBeenCalled()
  })

  it('closes only after a completed launch', async () => {
    arrange()
    mocks.confirmPeerCompose.mockResolvedValue({
      schemaVersion: 1,
      operationId: 'peercompose_peerdraft_abc123_r1_1',
      state: 'completed',
      launch: {
        launchId: 'peertrial_abc123',
        planSha256: 'f'.repeat(64),
        trialDir: '/srv/workspaces/.orca/peer/peerdraft_abc123/trial-1',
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
      message: 'Launch accepted.',
      verification: 'launch_recorded'
    })
    const container = render()
    const { prompt } = await enterPeerMode(container)
    await typePrompt(prompt, 'Optimise the parser.')
    await vi.waitFor(() =>
      expect(container.querySelector('[data-primary]')?.hasAttribute('disabled')).toBe(false)
    )
    await act(async () => {
      ;(container.querySelector('[data-primary]') as HTMLButtonElement).click()
    })
    await vi.waitFor(() => expect(container.querySelector('[data-peer-state]')?.textContent).toBe('review'))
    await act(async () => {
      ;(container.querySelector('[data-confirm]') as HTMLButtonElement).click()
    })
    await vi.waitFor(() => expect(mocks.closeModal).toHaveBeenCalledTimes(1))
    expect(mocks.setActiveView).toHaveBeenCalledWith('runs')
  })

  it('keeps the composer open when the confirmation failed, and can review again', async () => {
    arrange()
    mocks.confirmPeerCompose.mockResolvedValue({
      schemaVersion: 1,
      operationId: 'peercompose_peerdraft_abc123_r1_1',
      state: 'failed',
      launch: null,
      snapshotSha256: null,
      gaps: [{ code: 'review_stale', message: 'The host configuration moved.' }],
      message: 'Nothing was started.',
      verification: 'no_launch_recorded'
    })
    const container = render()
    const { prompt } = await enterPeerMode(container)
    await typePrompt(prompt, 'Optimise the parser.')
    await vi.waitFor(() =>
      expect(container.querySelector('[data-primary]')?.hasAttribute('disabled')).toBe(false)
    )
    await act(async () => {
      ;(container.querySelector('[data-primary]') as HTMLButtonElement).click()
    })
    await vi.waitFor(() => expect(container.querySelector('[data-peer-state]')?.textContent).toBe('review'))
    await act(async () => {
      ;(container.querySelector('[data-confirm]') as HTMLButtonElement).click()
    })
    await vi.waitFor(() =>
      expect(container.querySelector('[data-launch-state]')?.textContent).toBe('failed')
    )
    expect(mocks.closeModal).not.toHaveBeenCalled()
    expect(mocks.setActiveView).not.toHaveBeenCalled()
    // A failed attempt keeps the draft; the user can ask the host to review it again.
    await act(async () => {
      ;(container.querySelector('[data-primary]') as HTMLButtonElement).click()
    })
    await vi.waitFor(() => expect(mocks.reviewPeerComposeDraft).toHaveBeenCalledTimes(2))
  })
})
