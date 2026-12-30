// @vitest-environment happy-dom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, act } from '@testing-library/react'
import type { Worktree } from '../../../../shared/worktree/types'
import type { Repo } from '../../../../shared/repo-types'
import { useWorktreeCardLinkedDetails } from './use-worktree-card-linked-details'
import { useWorktreeCardSecondaryDetails } from './use-worktree-card-secondary-details'
import type { WorktreeCardIssueDisplay } from './WorktreeCardMeta'

const repo: Repo = {
  id: 'repo-gitea',
  path: '/workspace/forgejo-repo',
  displayName: 'forgejo-repo',
  badgeColor: '#000',
  addedAt: 1,
  kind: 'git'
}

function makeGiteaWorktree(): Worktree {
  return {
    id: 'repo-gitea::/workspace/forgejo-repo/feat-12',
    repoId: 'repo-gitea',
    path: '/workspace/forgejo-repo/feat-12',
    head: 'abc123',
    branch: 'refs/heads/feat-12',
    isBare: false,
    isMainWorktree: false,
    displayName: 'feat-12',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    linkedWorkItem: {
      provider: 'gitea',
      type: 'issue',
      number: 12,
      title: 'Forgejo CircleDot badge',
      url: 'http://127.0.0.1:3000/alice/demo/issues/12',
      repoId: 'repo-gitea'
    },
    linkedTaskSourceContext: {
      kind: 'task-source',
      provider: 'gitea',
      projectId: 'repo-gitea',
      hostId: 'local',
      repoId: 'repo-gitea'
    },
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 1
  }
}

describe('Gitea worktree card linked details & Open in Orca routing', () => {
  const issueDetailsMock = vi.fn()

  beforeEach(() => {
    issueDetailsMock.mockReset()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the test only stubs `window.api.gitea.issueDetails`, which the preload type declares readonly.
    ;(window as unknown as { api: unknown }).api = {
      gitea: {
        issueDetails: issueDetailsMock
      }
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('builds Gitea issueDisplay from linkedWorkItem and refreshes state/labels only when hover opens', async () => {
    issueDetailsMock.mockResolvedValue({
      id: 12,
      number: 12,
      title: 'Forgejo CircleDot badge (updated)',
      state: 'open',
      url: 'http://127.0.0.1:3000/alice/demo/issues/12',
      updatedAt: '2026-12-30T00:00:00.000Z',
      createdAt: '2026-12-30T00:00:00.000Z',
      author: 'alice',
      labels: [{ id: 1, name: 'enhancement', color: '00ff00' }],
      assignees: [],
      body: '',
      comments: []
    })

    const worktree = makeGiteaWorktree()
    let latestDisplay: WorktreeCardIssueDisplay | null = null

    function Harness({ hoverDetailsOpen }: { hoverDetailsOpen: boolean }): null {
      const result = useWorktreeCardLinkedDetails({
        worktree,
        repo,
        hoverDetailsOpen,
        newCardStyle: true,
        deleteState: undefined,
        branch: 'feat-12',
        issueEntry: undefined,
        linearIssueEntry: undefined,
        linearIssueFallbackEntry: undefined,
        prDisplay: null
      })
      latestDisplay = result.issueDisplay
      return null
    }

    const { rerender } = render(<Harness hoverDetailsOpen={false} />)
    expect(latestDisplay).toEqual({
      provider: 'gitea',
      number: 12,
      title: 'Forgejo CircleDot badge',
      url: 'http://127.0.0.1:3000/alice/demo/issues/12'
    })
    expect(issueDetailsMock).not.toHaveBeenCalled()

    await act(async () => {
      rerender(<Harness hoverDetailsOpen={true} />)
      await Promise.resolve()
    })

    expect(issueDetailsMock).toHaveBeenCalledWith({
      repoPath: repo.path,
      repoId: repo.id,
      issueNumber: 12
    })
    expect(latestDisplay).toEqual({
      provider: 'gitea',
      number: 12,
      title: 'Forgejo CircleDot badge (updated)',
      url: 'http://127.0.0.1:3000/alice/demo/issues/12',
      state: 'open',
      labels: ['enhancement']
    })
  })

  it('routes Open in Orca to Gitea TaskPage with openGiteaIssue for Gitea issues', () => {
    const openTaskPage = vi.fn()
    const worktree = makeGiteaWorktree()
    let handleOpen: ((e: React.MouseEvent) => void) | null = null

    function Harness(): null {
      const result = useWorktreeCardSecondaryDetails({
        worktree,
        repo,
        statusPrDisplay: null,
        showStatus: true,
        showIssue: true,
        showLinearIssue: true,
        showJiraIssue: true,
        showPR: true,
        showAutomation: true,
        showCli: true,
        showComment: true,
        showPorts: true,
        issueDisplay: {
          provider: 'gitea',
          number: 12,
          title: 'Forgejo CircleDot badge',
          state: 'open',
          url: 'http://127.0.0.1:3000/alice/demo/issues/12',
          labels: ['enhancement']
        },
        linearIssue: null,
        linearIssueDisplay: null,
        jiraIssueDisplay: null,
        prDisplay: null,
        linkedGitLabMR: null,
        linkedBitbucketPR: null,
        linkedAzureDevOpsPR: null,
        linkedGiteaPR: null,
        cardProps: ['issue'],
        newCardStyle: true,
        compactCards: false,
        agentActivityDisplayMode: 'compact',
        workspacePorts: [],
        openTaskPage,
        updateWorktreeMeta: vi.fn(),
        settings: null
      })
      handleOpen = result.handleOpenIssueInOrca
      return null
    }

    render(<Harness />)
    expect(handleOpen).not.toBeNull()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the callback only calls `stopPropagation()`.
    handleOpen!({ stopPropagation: vi.fn() } as unknown as React.MouseEvent)

    expect(openTaskPage).toHaveBeenCalledWith(
      expect.objectContaining({
        taskSource: 'gitea',
        preselectedRepoId: 'repo-gitea',
        openGiteaIssue: expect.objectContaining({
          number: 12,
          title: 'Forgejo CircleDot badge',
          url: 'http://127.0.0.1:3000/alice/demo/issues/12',
          repoId: 'repo-gitea'
        }),
        openGiteaSourceContext: worktree.linkedTaskSourceContext
      })
    )
  })
})
