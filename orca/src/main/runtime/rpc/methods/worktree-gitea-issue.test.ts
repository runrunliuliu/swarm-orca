import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('../../../gitea/repository-ref', () => ({
  getGiteaRepoRef: vi.fn()
}))

vi.mock('../../../gitea/issues', () => ({
  getGiteaIssueDetails: vi.fn()
}))

import { getGiteaRepoRef } from '../../../gitea/repository-ref'
import { getGiteaIssueDetails } from '../../../gitea/issues'
import { RpcDispatcher } from '../dispatcher'
import type { RpcRequest } from '../core'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { WORKTREE_METHODS } from './worktree'

const giteaRepo = {
  id: 'repo-gitea',
  path: '/workspace/forgejo-repo',
  displayName: 'forgejo-repo',
  badgeColor: '#000',
  addedAt: 1,
  kind: 'git' as const,
  executionHostId: 'local' as const
}

function makeRequest(method: string, params?: unknown): RpcRequest {
  return { id: 'req-1', authToken: 'tok', method, params }
}

const passthroughDedupe = <T>(_repo: string, _id: string | undefined, run: () => Promise<T>) =>
  run()

describe('worktree RPC Gitea issue binding', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('maps worktree.create --issue to Gitea linkedWorkItem without setting GitHub linkedIssue', async () => {
    vi.mocked(getGiteaRepoRef).mockResolvedValue({
      host: '127.0.0.1',
      owner: 'alice',
      repo: 'demo',
      apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
      webBaseUrl: 'http://127.0.0.1:3000'
    })
    vi.mocked(getGiteaIssueDetails).mockResolvedValue({
      id: 12,
      number: 12,
      title: 'Add CircleDot badge',
      state: 'open',
      url: 'http://127.0.0.1:3000/alice/demo/issues/12',
      updatedAt: '2026-12-30T00:00:00.000Z',
      createdAt: '2026-12-30T00:00:00.000Z',
      author: 'alice',
      labels: [],
      assignees: [],
      body: '',
      comments: []
    })

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the dispatcher only reads the three stubbed methods; a real OrcaRuntimeService cannot be built without a store.
    const runtime = {
      getRuntimeId: () => 'test-runtime',
      dedupeWorktreeCreate: passthroughDedupe,
      showRepo: vi.fn().mockResolvedValue(giteaRepo),
      createManagedWorktree: vi.fn().mockResolvedValue({ worktree: { id: 'wt-1' } })
    } as unknown as OrcaRuntimeService
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    await dispatcher.dispatch(
      makeRequest('worktree.create', {
        repo: 'repo-gitea',
        name: 'feat-badge',
        linkedIssue: 12
      })
    )

    expect(runtime.createManagedWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        linkedIssue: undefined,
        linkedWorkItem: {
          provider: 'gitea',
          type: 'issue',
          number: 12,
          title: 'Add CircleDot badge',
          url: 'http://127.0.0.1:3000/alice/demo/issues/12',
          repoId: 'repo-gitea'
        },
        linkedTaskSourceContext: {
          kind: 'task-source',
          provider: 'gitea',
          projectId: 'repo-gitea',
          hostId: 'local',
          projectHostSetupId: null,
          repoId: 'repo-gitea',
          providerIdentity: null,
          accountLabel: null
        }
      })
    )
  })

  it('maps worktree.set --issue to Gitea linkedWorkItem and falls back cleanly when details fetch fails', async () => {
    vi.mocked(getGiteaRepoRef).mockResolvedValue({
      host: '127.0.0.1',
      owner: 'alice',
      repo: 'demo',
      apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
      webBaseUrl: 'http://127.0.0.1:3000'
    })
    vi.mocked(getGiteaIssueDetails).mockRejectedValue(new Error('offline'))

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the dispatcher only reads the three stubbed methods; a real OrcaRuntimeService cannot be built without a store.
    const runtime = {
      getRuntimeId: () => 'test-runtime',
      showManagedWorktree: vi.fn().mockResolvedValue({ id: 'wt-1', repoId: 'repo-gitea' }),
      showRepo: vi.fn().mockResolvedValue(giteaRepo),
      updateManagedWorktreeMeta: vi.fn().mockResolvedValue({ id: 'wt-1' })
    } as unknown as OrcaRuntimeService
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    await dispatcher.dispatch(
      makeRequest('worktree.set', {
        worktree: 'id:wt-1',
        linkedIssue: 15
      })
    )

    expect(runtime.updateManagedWorktreeMeta).toHaveBeenCalledWith(
      'id:wt-1',
      expect.objectContaining({
        linkedIssue: undefined,
        linkedWorkItem: {
          provider: 'gitea',
          type: 'issue',
          number: 15,
          title: 'Issue #15',
          url: 'http://127.0.0.1:3000/alice/demo/issues/15',
          repoId: 'repo-gitea'
        }
      })
    )
  })
})
