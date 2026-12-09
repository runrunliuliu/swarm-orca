// @vitest-environment happy-dom

import { act } from 'react'
import { waitFor } from '@testing-library/react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as PeerComposeClient from '@/lib/peer-compose-client'
import type { PeerComposeOptionsResult } from '../../../../shared/peer-compose'
import { peerTrialPromptSha256 } from '../../../../shared/peer-trial-plan-hash'

/**
 * Settings → Orchestration → Peer: host configuration is read-only, and an old launch document is an
 * explicit **import** that produces a draft. The tests pin the two things a user could be misled by:
 * an import that silently drops the repo (it must name the gap), and a host with no policy (the
 * button must not pretend an import can work).
 */

const PROMPT = 'Optimise the parser.'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  loadPeerComposeOptions: vi.fn(),
  savePeerComposeDraft: vi.fn(),
  openModal: vi.fn(),
  settings: { activeRuntimeEnvironmentId: undefined }
}))

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: unknown) => unknown) =>
      selector({ settings: mocks.settings, openModal: mocks.openModal, settingsSearchQuery: '' }),
    { getState: () => ({ settings: mocks.settings, settingsSearchQuery: '' }) }
  )
}))

vi.mock('@/runtime/runtime-client-target', () => ({
  getActiveRuntimeTarget: () => ({ kind: 'local' })
}))

vi.mock('@/lib/peer-compose-client', async (importOriginal) => {
  const actual: typeof PeerComposeClient = await importOriginal()
  return {
    ...actual,
    loadPeerComposeOptions: mocks.loadPeerComposeOptions,
    savePeerComposeDraft: mocks.savePeerComposeDraft
  }
})

import { PeerSwarmSetting } from './PeerSwarmSetting'

function hostOptions(overrides: Partial<NonNullable<PeerComposeOptionsResult['policy']>> = {}): {
  state: 'loaded'
  options: PeerComposeOptionsResult
  gaps: []
} {
  return {
    state: 'loaded',
    gaps: [],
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
            scaffolds: [
              { scaffoldId: 'default', label: 'default', sha: 'b'.repeat(40), default: true }
            ]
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
            selection: {
              direction: 'minimize',
              tieBreak: ['earliestAccepted', 'candidateSha256']
            }
          }
        ],
        approvedGrants: [{ grantId: 'grant-1' }],
        ...overrides
      },
      capabilities: { peerCompose: true, controllerLaunch: true, schedulerHandoff: true },
      gaps: []
    }
  }
}

function legacyProfile(): string {
  return JSON.stringify({
    schemaVersion: 1,
    profileId: 'old-document',
    plan: {
      trialIdPrefix: 'trial',
      task: { prompt: PROMPT, promptSha256: peerTrialPromptSha256(PROMPT) },
      runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.4', effort: 'high' },
      baseline: { repo: '/srv/repo', baseSha: 'b'.repeat(40), scaffoldSha: 'c'.repeat(40) },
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
      max: 4,
      teamGrantRef: { path: '/srv/old-team-grant.json', sha256: 'd'.repeat(64) },
      independentGrants: []
    },
    launch: {
      workingDir: '/srv/old-working',
      archiveDir: '/srv/old-archive',
      authorization: { refs: [{ path: '/srv/old-policy.json', sha256: 'e'.repeat(64) }] }
    }
  })
}

async function renderSetting(value: string): Promise<HTMLDivElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    createRoot(container).render(<PeerSwarmSetting value={value} onSave={() => {}} />)
  })
  return container
}

async function expandLegacyImport(container: HTMLDivElement): Promise<void> {
  const trigger = Array.from(container.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Import an old Peer trial document')
  )
  expect(trigger).not.toBeUndefined()
  await act(async () => {
    trigger?.click()
  })
}

afterEach(() => {
  document.body.innerHTML = ''
  mocks.loadPeerComposeOptions.mockReset()
  mocks.savePeerComposeDraft.mockReset()
  mocks.openModal.mockReset()
})

describe('legacy import in Settings', () => {
  it('keeps the host policy visible and the old document collapsed', async () => {
    mocks.loadPeerComposeOptions.mockResolvedValue(hostOptions())

    const container = await renderSetting(legacyProfile())

    expect(container.querySelector('[data-peer-host-policy]')?.textContent).toContain('host-a')
    expect(container.textContent).toContain('Import an old Peer trial document')
    expect(container.textContent).not.toContain('Legacy Peer launch profile (import only)')
    expect(container.textContent).not.toContain('task draft')
  })

  it('opens the old document from the disclosure', async () => {
    mocks.loadPeerComposeOptions.mockResolvedValue(hostOptions())

    const container = await renderSetting(legacyProfile())
    await expandLegacyImport(container)

    expect(container.textContent).toContain('Legacy Peer launch profile (import only)')
    expect(container.querySelector('textarea')?.value).toBe(legacyProfile())
  })

  it('imports the task into a draft and reports where it went', async () => {
    mocks.loadPeerComposeOptions.mockResolvedValue(hostOptions())
    mocks.savePeerComposeDraft.mockResolvedValue({
      schemaVersion: 1,
      draft: {
        draftId: 'peerdraft_imported',
        repoId: 'repo-a',
        revision: 1,
        taskSha256: 'a'.repeat(64),
        createdAt: '',
        updatedAt: ''
      },
      replaced: false
    })
    const container = await renderSetting(legacyProfile())
    await expandLegacyImport(container)
    const importButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Import as a task draft')
    )
    expect(importButton).not.toBeNull()
    await act(async () => {
      importButton?.click()
    })
    expect(mocks.savePeerComposeDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: expect.objectContaining({
          presetId: 'kernel-default',
          repoId: 'repo-a',
          prompt: PROMPT,
          peers: 4
        })
      })
    )
    expect(container.querySelector('[data-peer-import-message]')?.textContent).toContain(
      'peerdraft_imported'
    )
    // Writing a row nobody can reopen is not an import: the composer is opened on that draft.
    expect(mocks.openModal).toHaveBeenCalledWith('new-workspace-composer', {
      initialLaunchMode: 'peer'
    })
  })

  it('names a repo the host does not approve instead of importing around it', async () => {
    mocks.loadPeerComposeOptions.mockResolvedValue(hostOptions({ repos: [] }))
    const container = await renderSetting(legacyProfile())
    await expandLegacyImport(container)
    const importButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Import as a task draft')
    )
    await act(async () => {
      importButton?.click()
    })
    expect(container.querySelector('[data-peer-import-gaps]')?.textContent).toContain(
      'repo_not_allowed'
    )
    expect(mocks.savePeerComposeDraft).not.toHaveBeenCalled()
    expect(mocks.openModal).not.toHaveBeenCalled()
  })

  it('re-reads the host policy when the user asks it to', async () => {
    let calls = 0
    mocks.loadPeerComposeOptions.mockImplementation(async () => {
      calls += 1
      if (calls === 1) {
        return {
          state: 'unsupported',
          gaps: [
            {
              code: 'capability_missing',
              field: 'orchestration.peer-compose.v1',
              message: 'This execution host predates task-level Peer launch.'
            }
          ]
        }
      }
      return hostOptions()
    })
    const container = await renderSetting(legacyProfile())
    await waitFor(() =>
      expect(container.querySelector('[data-peer-host-gap]')?.textContent).toContain('predates')
    )
    const recheck = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Check again')
    )
    await act(async () => {
      recheck?.click()
    })
    await waitFor(() => expect(container.textContent).toContain('host-a'))
    expect(container.querySelector('[data-peer-host-gap]')).toBeNull()
  })

  it('will not offer an import against a host with no policy', async () => {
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
    const container = await renderSetting(legacyProfile())
    await expandLegacyImport(container)
    const importButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Import as a task draft')
    )
    expect(importButton?.disabled).toBe(true)
    expect(container.textContent).toContain('needs a readable host policy')
  })
})
