import { describe, expect, it } from 'vitest'
import type { UnifiedWorktreeRow } from './resource-usage-merge-types'
import { selectArchivedSessionRelease } from './resource-usage-archived-sessions'

function makeWorktree(overrides: Partial<UnifiedWorktreeRow>): UnifiedWorktreeRow {
  return {
    worktreeId: 'wt-1',
    worktreeName: 'feature-branch',
    repoId: 'repo-1',
    repoName: 'repo',
    cpu: 0,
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

function session(sessionId: string) {
  return { sessionId, paneKey: null, pid: 1, label: sessionId, bound: true, agentOwnership: 'absent' as const, tabId: null, cpu: 0, memory: 10, hasLocalSamples: true }
}

describe('selectArchivedSessionRelease', () => {
  it('names exactly the archived workspaces that still hold a session', () => {
    const release = selectArchivedSessionRelease([
      makeWorktree({ worktreeId: 'wt-live', sessions: [session('s-live')] }),
      makeWorktree({
        worktreeId: 'wt-archived-a',
        isArchived: true,
        memory: 216_600_000,
        sessions: [session('s-a1'), session('s-a2')]
      }),
      makeWorktree({
        worktreeId: 'wt-archived-empty',
        isArchived: true,
        memory: 54_000_000,
        sessions: []
      }),
      makeWorktree({
        worktreeId: 'wt-archived-b',
        isArchived: true,
        memory: 227_300_000,
        sessions: [session('s-b1')]
      })
    ])

    expect(release).toEqual({
      worktreeIds: ['wt-archived-a', 'wt-archived-b'],
      sessionCount: 3,
      memory: 216_600_000 + 227_300_000
    })
  })

  it('returns null when no archived workspace holds a session', () => {
    // Why: the panel must not render an action that would stop nothing.
    expect(
      selectArchivedSessionRelease([
        makeWorktree({ worktreeId: 'wt-live', sessions: [session('s-live')] }),
        makeWorktree({ worktreeId: 'wt-archived-empty', isArchived: true, sessions: [] })
      ])
    ).toBeNull()
  })

  it('keeps the memory figure unknown when no released row has a local sample', () => {
    // Why: SSH rows carry no sample, and 0 would read as "these sessions hold nothing".
    expect(
      selectArchivedSessionRelease([
        makeWorktree({
          worktreeId: 'wt-ssh',
          isArchived: true,
          isRemote: true,
          memory: null,
          hasLocalSamples: false,
          sessions: [session('s-ssh')]
        })
      ])
    ).toEqual({ worktreeIds: ['wt-ssh'], sessionCount: 1, memory: null })
  })
})
