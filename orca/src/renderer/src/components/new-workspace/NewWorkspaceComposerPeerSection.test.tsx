// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { NewWorkspaceComposerPeerSection } from './NewWorkspaceComposerPeerSection'
import type { PeerComposeHook } from '@/hooks/use-peer-compose'
import type { PeerComposePreset, PeerComposeResolution } from '../../../../shared/peer-compose'

const preset: PeerComposePreset = {
  presetId: 'kernel-default',
  label: 'Kernel default',
  runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.4', effort: 'high' },
  peers: { max: 4, suggested: 2 },
  boardSuggested: true,
  durationMinutes: { suggested: 60, max: 240 },
  limits: {
    controllerLimit: 2,
    launchSkewMs: 30_000,
    startupTimeoutMs: 120_000,
    stopGraceMs: 30_000,
    evaluatorDrainMs: 60_000
  },
  budget: { maxSubmissions: 4, maxCostUnits: null },
  evaluator: null,
  selection: { direction: 'minimize', tieBreak: ['earliestAccepted', 'candidateSha256'] }
}

const resolution: PeerComposeResolution = {
  draftId: 'peerdraft_abc123',
  revision: 1,
  taskSha256: 'a'.repeat(64),
  preset: { presetId: 'kernel-default', label: 'Kernel default' },
  repo: { repoId: 'repo-a', repoPath: '/srv/repo', baseRef: 'main', baseSha: 'b'.repeat(40) },
  scaffold: { sha: 'c'.repeat(40), source: 'host_policy' },
  population: {
    peers: 2,
    boardEnabled: true,
    maxWorkers: 2,
    durationMinutes: 60,
    runs: 1,
    controllers: 1
  },
  budget: { maxSubmissions: 2, maxCostUnits: null },
  deadlineAt: '2999-01-01T00:00:00.000Z',
  grants: [
    { grantId: 'grant-1', recordPath: '/srv/grant.json', recordSha256: 'd'.repeat(64), scope: 'team' }
  ],
  directories: {
    trialDir: '/srv/workspaces/.orca/peer/peerdraft_abc123/trial-1234567890ab',
    workspaceRoot: '/srv/workspaces',
    archiveRoot: '/srv/archive',
    archiveLeafPattern: 'trial-<trialId>-<slug> under the archive root'
  },
  scheduler: { policyRefs: [], inputSchema: 2 },
  policy: { policyId: 'host-a' },
  notes: ['Board ON: one team Run, one grant, one controller; the team is admitted as a whole.']
}

function peerState(overrides: Partial<PeerComposeHook> = {}): PeerComposeHook {
  return {
    status: 'ready',
    options: {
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
            scaffoldConfigured: true
          }
        ],
        presets: [preset],
        approvedGrants: [{ grantId: 'grant-1' }]
      },
      capabilities: { peerCompose: true, controllerLaunch: true, schedulerHandoff: true },
      gaps: []
    },
    presets: [preset],
    profile: { peers: { max: 4 } },
    gaps: [],
    issues: [],
    blockMessage: null,
    reviewGaps: [],
    requestSummary: null,
    savedDrafts: [],
    openSavedDraft: async () => {},
    draftState: 'unsaved',
    draftId: null,
    revision: null,
    presetId: 'kernel-default',
    repoId: 'repo-a',
    baseRef: 'main',
    prompt: 'Optimise the parser.',
    boardEnabled: true,
    peers: '2',
    maxWorkers: '2',
    durationMinutes: '60',
    deadlineAt: '2999-01-01T00:00',
    budgetMaxSubmissions: '2',
    review: null,
    composition: null,
    blockers: [],
    reviewing: false,
    saving: false,
    confirming: false,
    errorMessage: null,
    launchResult: null,
    checkOperation: async () => {},
    setPresetId: () => {},
    setRepoId: () => {},
    setBaseRef: () => {},
    setPrompt: () => {},
    setBoardEnabled: () => {},
    setPeers: () => {},
    setMaxWorkers: () => {},
    setDurationMinutes: () => {},
    setDeadlineAt: () => {},
    setBudgetMaxSubmissions: () => {},
    reloadProfile: () => {},
    beginConfirm: async () => {},
    cancelConfirm: () => {},
    launch: async () => {},
    ...overrides
  }
}

function render(peer: PeerComposeHook): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  act(() => {
    createRoot(container).render(<NewWorkspaceComposerPeerSection peer={peer} peersMax={4} />)
  })
  return container
}

describe('composer Peer mode: create screen', () => {
  let container: HTMLDivElement | null = null

  afterEach(() => {
    container?.remove()
    container = null
  })

  it('edits the task, not a launch document: no path, hash, grant or JSON field exists', () => {
    container = render(peerState())
    expect(container.querySelector('textarea')?.value).toBe('Optimise the parser.')
    const labels = Array.from(container.querySelectorAll('input, select, textarea'))
      .map((field) => field.getAttribute('aria-label') ?? '')
      .join('|')
    expect(labels).toContain('Preset')
    expect(labels).toContain('Base ref')
    expect(labels).not.toContain('workingDir')
    expect(labels).not.toContain('sha256')
    expect(labels).not.toContain('grant')
    expect(container.textContent).toContain('resolved by this execution host')
  })

  it('shows the host draft state so an unsaved or conflicting edit is visible', () => {
    container = render(peerState({ draftState: 'saved', revision: 3 }))
    expect(container.querySelector('[data-peer-draft-state]')?.textContent).toContain('revision 3')
    container.remove()
    container = render(peerState({ draftState: 'conflict' }))
    expect(container.textContent).toContain('Another window saved this draft first')
    expect(container.textContent).toContain('Reload the saved draft')
  })

  it('lists drafts saved on the host and opens the chosen one', async () => {
    const opened: string[] = []
    container = render(
      peerState({
        savedDrafts: [
          {
            draftId: 'peerdraft_imported',
            revision: 2,
            repoId: 'repo-a',
            presetId: 'kernel-default',
            promptExcerpt: 'Optimise the parser.',
            taskSha256: 'a'.repeat(64),
            updatedAt: '2026-01-01T00:00:00.000Z'
          }
        ],
        openSavedDraft: async (draftId) => {
          opened.push(draftId)
        }
      })
    )
    const select = container.querySelector(
      '[data-peer-saved-drafts] select'
    ) as HTMLSelectElement | null
    expect(select).not.toBeNull()
    await act(async () => {
      if (select) {
        select.value = 'peerdraft_imported'
        select.dispatchEvent(new window.Event('change', { bubbles: true }))
      }
    })
    const open = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Open')
    )
    await act(async () => {
      open?.click()
    })
    expect(opened).toEqual(['peerdraft_imported'])
  })

  it('names a host that cannot compose instead of showing an empty form', () => {
    container = render(
      peerState({
        status: 'unsupported',
        options: null,
        gaps: [
          {
            code: 'capability_missing',
            field: 'orchestration.peer-compose.v1',
            message: 'This execution host predates task-level Peer launch.'
          }
        ]
      })
    )
    expect(container.querySelector('[data-peer-host-gap]')?.textContent).toContain(
      'predates task-level Peer launch'
    )
    expect(container.querySelector('textarea')).toBeNull()
  })

  it('keeps the draft on screen when the review says it cannot launch', () => {
    container = render(
      peerState({
        blockers: ['Peers must be a whole number from 1 to 4.'],
        reviewGaps: [
          { code: 'grant_missing', field: 'prompt', message: 'No approved grant names this task.' }
        ],
        requestSummary: 'Peer launch request (draft peerdraft_abc123)'
      })
    )
    expect(container.querySelector('[data-peer-blockers]')?.textContent).toContain(
      'whole number from 1 to 4'
    )
    expect(container.querySelector('[data-peer-review-gaps]')?.textContent).toContain('grant_missing')
    expect(container.textContent).toContain('Copy request summary')
    expect(container.textContent).toContain('no grant was minted')
    // A blocked draft is still editable and never becomes a confirm surface.
    expect(container.querySelector('textarea')).not.toBeNull()
    expect(container.querySelector('[data-peer-review]')).toBeNull()
  })
})

describe('composer Peer mode: review screen', () => {
  let container: HTMLDivElement | null = null

  afterEach(() => {
    container?.remove()
    container = null
  })

  it('shows the resolved commit, scaffold, counts and deadline before anything starts', () => {
    container = render(peerState({ review: resolution, composition: { summary: { counts: resolution.population } } }))
    const panel = container.querySelector('[data-peer-review]')
    expect(panel).not.toBeNull()
    expect(panel?.textContent).toContain('bbbbbbbbbbbb')
    expect(panel?.textContent).toContain('cccccccccccc')
    expect(panel?.textContent).toContain('1 / 1')
    expect(panel?.textContent).toContain('Confirm and start 2 Peer(s)')
  })

  it('exposes the directories only on request and says what confirmation does not do', () => {
    container = render(peerState({ review: resolution }))
    const details = container.querySelector('details')
    expect(details?.textContent).toContain('Directories and policy')
    expect(details?.textContent).toContain('trial-1234567890ab')
    expect(container.textContent).toContain('does not merge, deploy or approve')
  })

  it('shows the bridge result as acceptance, not as a running trial', () => {
    container = render(
      peerState({
        launchResult: {
          schemaVersion: 1,
          operationId: 'peercompose_peerdraft_abc123_r1',
          state: 'completed',
          launch: {
            launchId: 'peertrial_abc123',
            planSha256: 'e'.repeat(64),
            trialDir: resolution.directories.trialDir,
            archiveRoot: '/srv/archive',
            receipt: null
          },
          snapshotSha256: 'f'.repeat(64),
          gaps: [],
          message: 'Launch peertrial_abc123 accepted; read it with peerStatus.',
          verification: 'launch_recorded'
        }
      })
    )
    expect(container.querySelector('[data-peer-launch-result]')?.textContent).toContain(
      'read it with peerStatus'
    )
  })
})
