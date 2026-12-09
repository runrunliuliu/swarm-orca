// @vitest-environment happy-dom

import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UnifiedProjectGroup, UnifiedWorktreeRow } from './resource-usage-merge-types'
import type { ArchivedSessionRelease } from './resource-usage-archived-sessions'

vi.mock('@/store/selectors', () => ({
  useWorktreeMap: () => new Map()
}))

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

vi.mock('@/i18n/i18n', () => ({
  i18n: { language: 'en' },
  translate: (_key: string, fallback: string, values?: Record<string, string>) =>
    values
      ? Object.entries(values).reduce(
          (text, [token, value]) => text.replace(`{{${token}}}`, value),
          fallback
        )
      : fallback
}))

import { ResourceTree } from './resource-usage-resource-tree'

function makeWorktree(overrides: Partial<UnifiedWorktreeRow>): UnifiedWorktreeRow {
  return {
    worktreeId: 'wt-1',
    worktreeName: 'feature-branch',
    repoId: 'repo-1',
    repoName: 'repo',
    cpu: 1,
    memory: 100,
    history: [],
    hasLocalSamples: true,
    isRemote: false,
    isArchived: false,
    sessions: [],
    browsers: [],
    ...overrides
  }
}

function makeRepo(overrides: Partial<UnifiedProjectGroup>): UnifiedProjectGroup {
  return {
    repoId: 'repo-1',
    repoName: 'repo',
    cpu: 1,
    memory: 100,
    hasRemoteChildren: false,
    worktrees: [],
    ...overrides
  }
}

function session(sessionId: string) {
  return {
    sessionId,
    paneKey: null,
    pid: 1,
    label: sessionId,
    bound: true,
    agentOwnership: 'absent' as const,
    tabId: null,
    cpu: 0,
    memory: 10,
    hasLocalSamples: true
  }
}

describe('resource manager archived workspaces', () => {
  let container: HTMLDivElement
  let root: Root
  const released: ArchivedSessionRelease[] = []

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    released.length = 0
  })

  function renderTree(repos: UnifiedProjectGroup[]): void {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root.render(
        <ResourceTree
          repos={repos}
          sortOption="memory"
          collapsedRepos={new Set()}
          toggleRepo={() => {}}
          collapsedWorktrees={new Set()}
          activeWorktreeId={null}
          toggleWorktree={() => {}}
          navigateToWorktree={() => {}}
          navigateToTab={() => {}}
          onDelete={() => {}}
          onKillSession={() => {}}
          onReleaseArchivedSessions={(request) => released.push(request)}
        />
      )
    })
  }

  it('separates an archived workspace from live ones and totals what it still holds', () => {
    // Why: #208 — a delivered workspace keeps its agent TUI alive, so its memory must be visible
    // without reading as active work sitting next to the live rows.
    renderTree([
      makeRepo({
        worktrees: [
          makeWorktree({ worktreeId: 'wt-live', worktreeName: 'live-work', memory: 54_000_000 }),
          makeWorktree({
            worktreeId: 'wt-archived',
            worktreeName: 'delivered-work',
            memory: 216_600_000,
            isArchived: true
          })
        ]
      })
    ])

    const text = container.textContent ?? ''
    expect(text).toContain('Archived workspaces')
    expect(text).toContain('206.6 MB')
    // Why the ordering assertion: the label alone would still leave finished work inside the
    // active list, which is the confusion the section exists to remove.
    expect(text.indexOf('live-work')).toBeLessThan(text.indexOf('Archived workspaces'))
    expect(text.indexOf('Archived workspaces')).toBeLessThan(text.indexOf('delivered-work'))
  })

  it('offers to release exactly the archived workspaces that still hold sessions', () => {
    // Why: #208 — archiving keeps the agent TUI resident, so the section that shows the residue is
    // where stopping it belongs. The button's payload has to equal what the section advertises.
    renderTree([
      makeRepo({
        worktrees: [
          makeWorktree({ worktreeId: 'wt-live', worktreeName: 'live-work', sessions: [session('s0')] }),
          makeWorktree({
            worktreeId: 'wt-archived',
            worktreeName: 'delivered-work',
            memory: 216_600_000,
            isArchived: true,
            sessions: [session('s1'), session('s2')]
          }),
          makeWorktree({
            worktreeId: 'wt-archived-empty',
            worktreeName: 'already-released',
            isArchived: true,
            sessions: []
          })
        ]
      })
    ])

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Release the sessions"]'
    )
    expect(button).not.toBeNull()
    act(() => button?.click())

    expect(released).toEqual([
      { worktreeIds: ['wt-archived'], sessionCount: 2, memory: 216_600_000 }
    ])
  })

  it('hides the release action when the archived rows hold no session', () => {
    renderTree([
      makeRepo({
        worktrees: [
          makeWorktree({
            worktreeId: 'wt-archived-empty',
            worktreeName: 'already-released',
            isArchived: true,
            sessions: []
          })
        ]
      })
    ])

    // Why: a button that would stop nothing is worse than no button — it teaches the operator
    // that the section's action is decorative.
    expect(container.textContent).toContain('Archived workspaces')
    expect(container.querySelector('button[aria-label^="Release the sessions"]')).toBeNull()
  })

  it('renders no archived section when every workspace is live', () => {
    renderTree([
      makeRepo({ worktrees: [makeWorktree({ worktreeId: 'wt-live', worktreeName: 'live-work' })] })
    ])

    expect(container.textContent).not.toContain('Archived workspaces')
    expect(container.querySelector('[data-testid="resource-usage-archived-divider"]')).toBeNull()
  })

  it('omits the total when the archived rows have no local sample', () => {
    // Why: an SSH-only archived row reports no memory; printing 0 B would read as a measurement.
    renderTree([
      makeRepo({
        cpu: null,
        memory: null,
        worktrees: [
          makeWorktree({
            worktreeId: 'wt-ssh',
            worktreeName: 'remote-delivered',
            isRemote: true,
            isArchived: true,
            cpu: null,
            memory: null,
            hasLocalSamples: false
          })
        ]
      })
    ])

    const divider = container.querySelector('[data-testid="resource-usage-archived-divider"]')
    expect(divider?.textContent).toContain('Archived workspaces')
    expect(divider?.textContent).not.toContain('B')
  })

  it('keeps the archived section inside its own repo when several repos are shown', () => {
    renderTree([
      makeRepo({
        repoId: 'repo-1',
        repoName: 'first-repo',
        worktrees: [
          makeWorktree({ worktreeId: 'wt-a', worktreeName: 'first-live' }),
          makeWorktree({
            worktreeId: 'wt-b',
            worktreeName: 'first-archived',
            repoId: 'repo-1',
            isArchived: true
          })
        ]
      }),
      makeRepo({
        repoId: 'repo-2',
        repoName: 'second-repo',
        worktrees: [makeWorktree({ worktreeId: 'wt-c', worktreeName: 'second-live', repoId: 'repo-2' })]
      })
    ])

    const dividers = container.querySelectorAll('[data-testid="resource-usage-archived-divider"]')
    expect(dividers).toHaveLength(1)
    const text = container.textContent ?? ''
    expect(text.indexOf('first-archived')).toBeLessThan(text.indexOf('second-repo'))
  })
})
