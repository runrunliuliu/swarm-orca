// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { NewWorkspaceComposerPeerSection } from './NewWorkspaceComposerPeerSection'
import { BOARD_USAGE_PROMPT_BLOCK } from '../../../../shared/board-usage-prompt'
import type { PeerComposeHook } from '@/hooks/use-peer-compose'
import type {
  PeerComposeGap,
  PeerComposeOptionsResult,
  PeerComposePreset,
  PeerComposeResolution
} from '../../../../shared/peer-compose'
import { useAppStore } from '../../store'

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
  budget: { maxSubmissions: 2, maxCostUnits: null },
  deadlineAt: '2999-01-01T00:00:00.000Z',
  grants: [
    { grantId: 'grant-1', recordPath: '/srv/grant.json', recordSha256: 'd'.repeat(64), scope: 'team' }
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
            scaffoldConfigured: true,
            scaffolds: [{ scaffoldId: 'default', label: 'default', sha: 'b'.repeat(40), default: true }]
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
    scaffolds: [
      { scaffoldId: 'default', label: 'default', sha: 'b'.repeat(40), default: true }
    ],
    scaffoldId: 'default',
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
    setScaffoldId: () => {},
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

/** The same host summary with a different policy, so a test changes one host fact at a time. */
function withPolicy(
  policy: PeerComposeOptionsResult['policy'],
  gaps: PeerComposeGap[] = []
): PeerComposeOptionsResult {
  const base = peerState().options
  if (!base) {
    throw new Error('the fixture always carries options')
  }
  return { ...base, policy, gaps }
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

  it('opens the Peer Swarm settings page where the host policy lives', async () => {
    container = render(peerState())
    const settingsButton = container.querySelector<HTMLButtonElement>('[data-peer-swarm-settings]')
    expect(settingsButton?.textContent).toBe('Peer Swarm settings')
    const before = useAppStore.getState()
    // Why the page, not only the target: the composer is a modal, and a latched target with Settings
    // still closed is a button that does nothing and then ambushes the next Settings open.
    useAppStore.setState({ activeView: 'terminal' })

    await act(async () => {
      settingsButton?.click()
    })

    expect(useAppStore.getState().settingsNavigationTarget).toEqual({
      pane: 'peer-swarm',
      repoId: null
    })
    expect(useAppStore.getState().activeView).toBe('settings')
    expect(useAppStore.getState().activeModal).toBe('none')
    useAppStore.getState().clearSettingsTarget()
    useAppStore.setState({
      activeView: before.activeView,
      previousViewBeforeSettings: before.previousViewBeforeSettings,
      activeModal: before.activeModal
    })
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

  it('shows the gaps the host reported about itself even when the status is ready', () => {
    // Issue #185: these gaps are the host's answer about the host, not about a reviewed draft, so
    // they are stated above the form and never only after Review failed.
    container = render(
      peerState({
        gaps: [
          {
            code: 'scheduler_handoff_unsupported',
            field: 'schedulerPolicies',
            message:
              'This host pins a scheduler policy with inputSchema 1, which cannot receive the approved archive root.'
          }
        ]
      })
    )
    const panel = container.querySelector('[data-peer-host-gap]')
    expect(panel?.textContent).toContain('scheduler_handoff_unsupported')
    expect(panel?.textContent).toContain('schedulerPolicies')
    expect(panel?.textContent).toContain('inputSchema 1')
    // The form stays editable, and the review gap surface stays empty: two different answers.
    expect(container.querySelector('textarea')).not.toBeNull()
    expect(container.querySelector('[data-peer-review-gaps]')).toBeNull()
  })

  it('states an empty approved list instead of rendering a select with nothing to pick', () => {
    container = render(
      peerState({
        options: withPolicy({
          policyId: 'host-a',
          archiveRoot: '/srv/archive',
          schedulerInputSchema: 2,
          repos: [],
          presets: [],
          approvedGrants: []
        }),
        presets: [],
        profile: null,
        presetId: '',
        repoId: '',
        blockers: ["This host's policy approves no repo, so a draft has no repository to launch in."]
      })
    )
    expect(container.querySelector('select[aria-label="Preset"]')).toBeNull()
    expect(container.querySelector('[data-peer-no-presets]')?.textContent).toContain(
      'approves no presets'
    )
    expect(container.querySelector('select[aria-label="Approved repo"]')).toBeNull()
    expect(container.querySelector('[data-peer-no-repos]')?.textContent).toContain(
      'approves no repositories'
    )
    // Without a preset the bounds have no source, so the form's own defaults must not appear as if
    // the host had approved them.
    expect(container.querySelector('input[aria-label="Peers"]')).toBeNull()
    expect(container.querySelector('input[aria-label="Minutes / Worker"]')).toBeNull()
    expect(container.querySelector('input[aria-label="Submission limit"]')).toBeNull()
  })

  it('does not ask a human to pick again when the policy approves exactly one repo', () => {
    container = render(peerState())
    expect(container.querySelector('select[aria-label="Approved repo"]')).toBeNull()
    expect(container.querySelector('[data-peer-single-repo]')?.textContent).toContain('repo-a')
    // A preset is still a choice between presets, so the default fixture keeps its select.
    expect(container.querySelector('select[aria-label="Preset"]')).not.toBeNull()
  })

  // ── issue #190: exactly one prepared starting commit, or several, or none ─────────────────────

  it('states an empty scaffold list instead of rendering a select with nothing to pick', () => {
    container = render(
      peerState({
        scaffolds: [],
        scaffoldId: '',
        options: withPolicy({
          policyId: 'host-a',
          archiveRoot: '/srv/archive',
          schedulerInputSchema: 2,
          repos: [
            {
              repoId: 'repo-a',
              repoPath: '/srv/repo',
              workspaceRoot: '/srv/workspaces',
              scaffoldConfigured: false,
              scaffolds: []
            }
          ],
          presets: [preset],
          approvedGrants: [{ grantId: 'grant-1' }]
        })
      })
    )
    expect(container.querySelector('select[aria-label="Scaffold"]')).toBeNull()
    const empty = container.querySelector('[data-peer-no-scaffolds]')?.textContent
    expect(empty).toContain('registers no approved starting commit')
    // The rule from #185: no fallback to the base commit is implied anywhere in the copy.
    expect(empty).toContain('will not fall back')
  })

  it('shows the single candidate as a value, not as a one-option select', () => {
    container = render(peerState())
    expect(container.querySelector('select[aria-label="Scaffold"]')).toBeNull()
    expect(container.querySelector('[data-peer-single-scaffold]')?.textContent).toContain(
      'bbbbbbbbbbbb'
    )
    expect(container.querySelector('[data-peer-single-scaffold]')?.textContent).toContain(
      'default'
    )
  })

  it('offers several candidates and preselects the registered default', () => {
    container = render(
      peerState({
        scaffolds: [
          {
            scaffoldId: 's-clean-2026-11',
            label: 'clean · 2026-11',
            sha: 'c'.repeat(40),
            sourceBaseSha: 'd'.repeat(40)
          },
          {
            scaffoldId: 's-clean-2026-12',
            label: 'clean · 2026-12',
            sha: 'b'.repeat(40),
            sourceBaseSha: 'e'.repeat(40),
            default: true
          }
        ],
        scaffoldId: 's-clean-2026-12'
      })
    )
    const select = container.querySelector(
      'select[aria-label="Scaffold"]'
    ) as HTMLSelectElement | null
    expect(select).not.toBeNull()
    expect(select?.value).toBe('s-clean-2026-12')
    const options = Array.from(select?.options ?? []).map((option) => option.textContent ?? '')
    expect(options[1]).toContain('clean · 2026-12')
    expect(options[1]).toContain('bbbbbbbbbbbb')
    expect(options[1]).toContain('from eeeeeeeeeeee')
    expect(options[0]).toContain('cccccccccccc')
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
    // The review always names which registered candidate was used, not only its SHA: two scaffolds
    // can share a prefix in a screenshot and a reviewer has to be able to tell them apart.
    expect(panel?.textContent).toContain('s-clean')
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

describe('composer Peer mode: Board usage instructions (issue #193)', () => {
  let container: HTMLDivElement | null = null

  afterEach(() => {
    container?.remove()
    container = null
  })

  const task = 'Optimise the parser.'
  const withBlock = `${task}\n\n${BOARD_USAGE_PROMPT_BLOCK}`

  it('offers one explicit action that writes the whole block into the visible task text', () => {
    const written: string[] = []
    container = render(
      peerState({ prompt: task, boardEnabled: true, setPrompt: (next) => written.push(next) })
    )
    const button = container.querySelector('[data-peer-board-guidance] button')
    expect(button?.textContent).toBe('Add Board usage instructions')
    act(() => {
      ;(button as HTMLButtonElement).click()
    })
    // The composer's `prompt` state is what the draft body carries, so this is the text that is
    // hashed; nothing else appends to it.
    expect(written).toEqual([withBlock])
    container.remove()
    container = render(peerState({ prompt: withBlock, boardEnabled: true }))
    expect(container.querySelector('textarea')?.value).toBe(withBlock)
  })

  it('never appends a duplicate, and disables the action once the block is present', () => {
    container = render(peerState({ prompt: withBlock, boardEnabled: true }))
    const button = container.querySelector('[data-peer-board-guidance] button') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(container.textContent).toContain('already contains the Board instructions')
  })

  it('keeps an empty task empty, and changes nothing when Board is off', () => {
    const written: string[] = []
    container = render(
      peerState({ prompt: '   ', boardEnabled: true, setPrompt: (next) => written.push(next) })
    )
    const button = container.querySelector('[data-peer-board-guidance] button') as HTMLButtonElement
    expect(button.disabled).toBe(true)

    container.remove()
    container = render(
      peerState({ prompt: task, boardEnabled: false, setPrompt: (next) => written.push(next) })
    )
    expect(container.querySelector('[data-peer-board-guidance]')).toBeNull()
    expect(container.querySelector('[data-peer-board-guidance-off]')).toBeNull()

    container.remove()
    container = render(
      peerState({ prompt: withBlock, boardEnabled: false, setPrompt: (next) => written.push(next) })
    )
    expect(container.querySelector('[data-peer-board-guidance]')).toBeNull()
    expect(container.querySelector('[data-peer-board-guidance-off]')?.textContent).toContain(
      'still contains the Board instructions'
    )
    // Switching OFF is not a rewrite: the removal is offered, never performed, and nothing rendered.
    expect(written).toEqual([])
  })
})
})
