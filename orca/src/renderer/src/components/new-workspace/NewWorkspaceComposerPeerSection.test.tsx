// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { NewWorkspaceComposerPeerSection } from './NewWorkspaceComposerPeerSection'
import { peerSelectionDefaults, type PeerLaunchComposer } from '@/hooks/use-peer-launch-composer'
import { composePeerTrial } from '../../../../shared/peer-trial-compose'
import { parsePeerLaunchProfile } from '../../../../shared/peer-trial-launch-profile'
import { peerTrialPromptSha256 } from '../../../../shared/peer-trial-plan-hash'

const PROMPT = 'Optimise the parser.'

function profile() {
  const parsed = parsePeerLaunchProfile({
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
      evaluator: { adapter: 'fixture-eval', version: 1, configSha256: 'c'.repeat(64) },
      selection: { direction: 'minimize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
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
  })
  if (!parsed.ok) {
    throw new Error(JSON.stringify(parsed.issues))
  }
  return parsed.profile
}

function peerState(overrides: Partial<PeerLaunchComposer> = {}): PeerLaunchComposer {
  const value = profile()
  const composed = composePeerTrial({
    profile: value,
    selection: { peers: 2, boardEnabled: true, maxWorkers: 2, durationMinutes: 60 }
  })
  return {
    status: 'loaded',
    profile: value,
    blockMessage: null,
    issues: [],
    peers: '2',
    boardEnabled: true,
    maxWorkers: '2',
    durationMinutes: '60',
    composition: composed.ok ? composed.composition : null,
    blockers: [],
    confirming: false,
    launching: false,
    launchResult: null,
    setPeers: () => {},
    setBoardEnabled: () => {},
    setMaxWorkers: () => {},
    setDurationMinutes: () => {},
    reloadProfile: () => {},
    beginConfirm: () => {},
    cancelConfirm: () => {},
    launch: async () => {},
    ...overrides
  }
}

function render(peer: PeerLaunchComposer): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  act(() => {
    createRoot(container).render(<NewWorkspaceComposerPeerSection peer={peer} peersMax={4} />)
  })
  return container
}

describe('composer Peer mode', () => {
  let container: HTMLDivElement | null = null

  afterEach(() => {
    container?.remove()
    container = null
  })

  it('shows the profile, the resolved team counts and the absolute stop deadline', () => {
    container = render(peerState())
    expect(container.textContent).toContain('public-fixture')
    expect(container.querySelector('[data-peer-trial-summary]')?.textContent).toBe(
      '2 peers · Board ON · 1 Run · 2 worktrees · Workers ≤ 2 · 1 controller(s)'
    )
    expect(container.textContent).toContain('2999-01-01 00:00:00Z')
    expect(container.textContent).toContain('fixture-eval')
    expect(container.textContent).toContain('1 pinned file(s)')
  })

  it('shows the Board OFF population as separate Runs and controllers', () => {
    const value = profile()
    const composed = composePeerTrial({
      profile: value,
      selection: { peers: 2, boardEnabled: false, maxWorkers: 2, durationMinutes: 60 }
    })
    container = render(
      peerState({
        boardEnabled: false,
        composition: composed.ok ? composed.composition : null
      })
    )
    expect(container.querySelector('[data-peer-trial-summary]')?.textContent).toContain(
      '2 independent peers · Board OFF · 2 Runs'
    )
  })

  it('renders the two-step confirm surface instead of launching on render', () => {
    container = render(peerState({ confirming: true }))
    const confirm = container.querySelector('[data-peer-launch-confirm]')
    expect(confirm).not.toBeNull()
    expect(confirm?.textContent).toContain('Launch trial')
    expect(container.querySelector('[data-peer-launch-confirm-submit]')).not.toBeNull()
  })

  it('explains a blocked launch and refuses to show a confirm surface', () => {
    container = render(
      peerState({
        status: 'blocked',
        profile: null,
        composition: null,
        blockMessage: 'No Peer launch profile is configured.'
      })
    )
    expect(container.textContent).toContain('No Peer launch profile is configured.')
    expect(container.querySelector('[data-peer-launch-confirm]')).toBeNull()
  })

  it('renders validation issues from an unusable profile', () => {
    container = render(
      peerState({
        status: 'blocked',
        profile: null,
        composition: null,
        blockMessage: 'The profile at /srv/profile.json is not usable as written.',
        issues: [{ field: 'peers.max', message: 'peers.max must be an integer from 1 to 32.' }]
      })
    )
    expect(container.textContent).toContain('peers.max')
    expect(container.textContent).toContain('must be an integer from 1 to 32')
  })

  it('carries the plan notes, including that a form default is not a cost authorization', () => {
    container = render(peerState())
    const notes = container.querySelector('[data-peer-trial-notes]')?.textContent ?? ''
    expect(notes).toContain('not a cost authorization')
    expect(notes).toContain('absolute trial deadline')
  })

  it('shows why a native refusal stopped the launch, with the missing capability names', () => {
    container = render(
      peerState({
        launchResult: {
          ok: false,
          block: {
            code: 'capability_missing',
            message: 'The execution host does not advertise what a Peer trial needs.',
            missing: ['orchestration.peer.v1']
          }
        }
      })
    )
    const error = container.querySelector('[data-peer-launch-error]')
    expect(error?.textContent).toContain('orchestration.peer.v1')
  })
})

describe('peer selection defaults', () => {
  it('offers the profile bound, its default allowance, and Board ON only when a team grant exists', () => {
    expect(peerSelectionDefaults(profile())).toEqual({
      peers: 4,
      boardEnabled: true,
      maxWorkers: 4,
      durationMinutes: 60
    })
  })
})
