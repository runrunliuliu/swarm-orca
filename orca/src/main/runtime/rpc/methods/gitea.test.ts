import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  listGiteaIssuesMock,
  listGiteaPullRequestChecksMock,
  getGiteaActionJobLogDetailsMock,
  mergeGiteaPullRequestMock
} = vi.hoisted(() => ({
  listGiteaIssuesMock: vi.fn(),
  listGiteaPullRequestChecksMock: vi.fn(),
  getGiteaActionJobLogDetailsMock: vi.fn(),
  mergeGiteaPullRequestMock: vi.fn()
}))

vi.mock('../../../gitea/issues', () => ({
  listGiteaIssues: listGiteaIssuesMock,
  getGiteaIssueDetails: vi.fn(),
  createGiteaIssue: vi.fn(),
  updateGiteaIssue: vi.fn(),
  listGiteaLabels: vi.fn(),
  listGiteaAssignableUsers: vi.fn()
}))

vi.mock('../../../gitea/actions-checks', () => ({
  listGiteaPullRequestChecks: listGiteaPullRequestChecksMock,
  getGiteaActionJobLogDetails: getGiteaActionJobLogDetailsMock
}))

vi.mock('../../../gitea/pull-request-mutations', () => ({
  updateGiteaPullRequest: vi.fn(),
  mergeGiteaPullRequest: mergeGiteaPullRequestMock
}))

import { GITEA_METHODS } from './gitea'

function findMethod(name: string) {
  const method = GITEA_METHODS.find((m) => m.name === name)
  if (!method) {
    throw new Error(`Method not found: ${name}`)
  }
  return method
}

describe('Gitea RPC methods', () => {
  const runtime = {
    showRepo: vi.fn(async () => ({ id: 'repo-1', path: '/repos/app', connectionId: null }))
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('dispatches gitea.listIssues, gitea.prChecks, gitea.jobLogDetails, and gitea.mergePR', async () => {
    listGiteaIssuesMock.mockResolvedValue({ items: [{ number: 1, title: 'Demo' }] })
    const listMethod = findMethod('gitea.listIssues')
    const listParams = listMethod.params.parse({ repo: 'id:repo-1', state: 'open' })
    const listResult = await listMethod.handler(listParams as never, { runtime } as never)
    expect(listResult).toEqual({ items: [{ number: 1, title: 'Demo' }] })
    expect(listGiteaIssuesMock).toHaveBeenCalledWith(
      '/repos/app',
      { state: 'open', query: undefined, labels: undefined, page: undefined, limit: undefined },
      null
    )

    listGiteaPullRequestChecksMock.mockResolvedValue([{ name: 'ci', status: 'completed', conclusion: 'success', url: null }])
    const checksMethod = findMethod('gitea.prChecks')
    const checksParams = checksMethod.params.parse({ repo: 'id:repo-1', prNumber: 5, headSha: 'abc' })
    expect(await checksMethod.handler(checksParams as never, { runtime } as never)).toHaveLength(1)

    getGiteaActionJobLogDetailsMock.mockResolvedValue({ name: 'ci', jobs: [] })
    const logsMethod = findMethod('gitea.jobLogDetails')
    const logsParams = logsMethod.params.parse({ repo: 'id:repo-1', jobId: 99, checkName: 'ci' })
    expect(await logsMethod.handler(logsParams as never, { runtime } as never)).toMatchObject({ name: 'ci' })

    mergeGiteaPullRequestMock.mockResolvedValue({ ok: true })
    const mergeMethod = findMethod('gitea.mergePR')
    const mergeParams = mergeMethod.params.parse({
      repo: 'id:repo-1',
      prNumber: 5,
      method: 'squash',
      deleteBranchAfterMerge: true
    })
    expect(await mergeMethod.handler(mergeParams as never, { runtime } as never)).toEqual({ ok: true })
  })
})
