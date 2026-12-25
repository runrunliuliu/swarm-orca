import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  handlers,
  connectGiteaMock,
  disconnectGiteaMock,
  getGiteaConnectionStatusMock,
  resetPreflightCacheMock,
  mergeGiteaPullRequestMock,
  addGiteaPullRequestCommentMock
} = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  connectGiteaMock: vi.fn(),
  disconnectGiteaMock: vi.fn(),
  getGiteaConnectionStatusMock: vi.fn(),
  resetPreflightCacheMock: vi.fn(),
  mergeGiteaPullRequestMock: vi.fn(),
  addGiteaPullRequestCommentMock: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, listener)
    }
  }
}))

vi.mock('../gitea/credential-connection', () => ({
  connectGitea: connectGiteaMock,
  disconnectGitea: disconnectGiteaMock,
  getGiteaConnectionStatus: getGiteaConnectionStatusMock
}))

vi.mock('./preflight', () => ({
  _resetPreflightCache: resetPreflightCacheMock
}))

vi.mock('../gitea/pull-request-mutations', () => ({
  updateGiteaPullRequest: vi.fn(),
  closeGiteaPullRequest: vi.fn(),
  reopenGiteaPullRequest: vi.fn(),
  mergeGiteaPullRequest: mergeGiteaPullRequestMock
}))

vi.mock('../gitea/pull-request-comments', () => ({
  getGiteaPullRequestDetails: vi.fn(),
  listGiteaPullRequestComments: vi.fn(),
  addGiteaPullRequestComment: addGiteaPullRequestCommentMock,
  updateGiteaPullRequestComment: vi.fn(),
  deleteGiteaPullRequestComment: vi.fn()
}))

vi.mock('../project-runtime-git-options', () => ({
  getLocalProjectWorktreeGitOptions: () => ({})
}))

import { registerGiteaHandlers } from './gitea'
import type { Store } from '../persistence'

describe('Gitea IPC handlers', () => {
  const registeredRepo = { id: 'repo-1', path: '/repos/app', connectionId: null }
  const store = {
    getRepo: (id: string) => (id === 'repo-1' ? registeredRepo : undefined),
    getRepos: () => [registeredRepo]
  } as unknown as Store

  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    registerGiteaHandlers(store)
  })

  it('resets preflight cache on successful connect and on disconnect', async () => {
    connectGiteaMock.mockResolvedValue({ ok: true, account: 'alice', baseUrl: 'http://127.0.0.1:3000/api/v1' })
    const connect = handlers.get('gitea:connect')!
    const result = await connect({}, { token: 'pat-1', baseUrl: 'http://127.0.0.1:3000' })
    expect(result).toEqual({ ok: true, account: 'alice', baseUrl: 'http://127.0.0.1:3000/api/v1' })
    expect(resetPreflightCacheMock).toHaveBeenCalledTimes(1)

    const disconnect = handlers.get('gitea:disconnect')!
    await disconnect({})
    expect(disconnectGiteaMock).toHaveBeenCalledTimes(1)
    expect(resetPreflightCacheMock).toHaveBeenCalledTimes(2)
  })

  it('rejects unregistered repository paths and dispatches registered PR mutations', async () => {
    const mergeHandler = handlers.get('gitea:mergePR')!
    await expect(
      mergeHandler({}, { repoPath: '/unregistered/repo', prNumber: 5, method: 'squash' })
    ).rejects.toThrow(/Access denied/)

    mergeGiteaPullRequestMock.mockResolvedValue({ ok: true })
    const merged = await mergeHandler(
      {},
      { repoPath: '/repos/app', repoId: 'repo-1', prNumber: 5, method: 'squash' }
    )
    expect(merged).toEqual({ ok: true })
    expect(mergeGiteaPullRequestMock).toHaveBeenCalledWith(
      '/repos/app',
      5,
      { method: 'squash', deleteBranchAfterMerge: undefined, title: undefined, message: undefined },
      null,
      {}
    )

    addGiteaPullRequestCommentMock.mockResolvedValue({ ok: true, comment: { id: '1', body: 'hi' } })
    const addCommentHandler = handlers.get('gitea:addPRComment')!
    const commentResult = await addCommentHandler(
      {},
      { repoPath: '/repos/app', repoId: 'repo-1', prNumber: 5, body: 'hi' }
    )
    expect(commentResult).toMatchObject({ ok: true })
  })
})
