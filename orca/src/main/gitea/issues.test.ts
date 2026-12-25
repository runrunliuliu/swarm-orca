import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { gitExecFileAsyncMock } = vi.hoisted(() => ({
  gitExecFileAsyncMock: vi.fn()
}))

vi.mock('../git/runner', () => ({
  gitExecFileAsync: gitExecFileAsyncMock
}))

import { _resetGiteaRepoRefCache } from './repository-ref'
import {
  createGiteaIssue,
  getGiteaIssueDetails,
  listGiteaAssignableUsers,
  listGiteaIssues,
  listGiteaLabels,
  updateGiteaIssue
} from './issues'

function rawIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: 500,
    number: 9,
    title: 'Support Forgejo issues',
    body: 'Implement Phase 2',
    state: 'open',
    html_url: 'http://127.0.0.1:3000/acme/app/issues/9',
    created_at: '2026-04-01T10:00:00Z',
    updated_at: '2026-04-01T11:00:00Z',
    user: { login: 'alice' },
    labels: [{ id: 1, name: 'enhancement', color: '#a2eeef' }],
    assignees: [{ login: 'bob' }],
    ...overrides
  }
}

describe('Gitea issues API', () => {
  const originalToken = process.env.ORCA_GITEA_TOKEN
  const originalBaseUrl = process.env.ORCA_GITEA_API_BASE_URL

  beforeEach(() => {
    process.env.ORCA_GITEA_TOKEN = 'test-token'
    delete process.env.ORCA_GITEA_API_BASE_URL
    _resetGiteaRepoRefCache()
    gitExecFileAsyncMock.mockReset()
    gitExecFileAsyncMock.mockResolvedValue({
      stdout: 'http://127.0.0.1:3000/acme/app.git\n',
      stderr: ''
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    _resetGiteaRepoRefCache()
    if (originalToken === undefined) {
      delete process.env.ORCA_GITEA_TOKEN
    } else {
      process.env.ORCA_GITEA_TOKEN = originalToken
    }
    if (originalBaseUrl === undefined) {
      delete process.env.ORCA_GITEA_API_BASE_URL
    } else {
      process.env.ORCA_GITEA_API_BASE_URL = originalBaseUrl
    }
  })

  it('lists, filters, and searches issues while skipping PR entries', async () => {
    let capturedUrl = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string) => {
        capturedUrl = String(input)
        return Response.json([
          rawIssue(),
          rawIssue({ number: 10, title: 'Actually a PR', pull_request: { merged: false } })
        ])
      })
    )

    const result = await listGiteaIssues('/repo', { state: 'open', query: 'Forgejo', labels: 'bug' })
    expect(result.error).toBeUndefined()
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      number: 9,
      title: 'Support Forgejo issues',
      state: 'open',
      author: 'alice',
      assignees: ['bob'],
      labels: [{ id: 1, name: 'enhancement', color: 'a2eeef' }]
    })
    expect(capturedUrl).toContain('/api/v1/repos/acme/app/issues?')
    expect(capturedUrl).toContain('type=issues')
    expect(capturedUrl).toContain('q=Forgejo')
    expect(capturedUrl).toContain('labels=bug')
  })

  it('fetches issue details with comments, creates issues, updates fields/labels, and lists labels & assignees', async () => {
    const calls: { method: string; url: string; body?: string }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        calls.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined })
        if (method === 'GET' && url.endsWith('/issues/9')) {
          return Response.json(rawIssue())
        }
        if (method === 'GET' && url.endsWith('/issues/9/comments')) {
          return Response.json([
            {
              id: 77,
              body: 'Tracking this',
              html_url: 'http://127.0.0.1:3000/acme/app/issues/9#issuecomment-77',
              created_at: '2026-04-01T11:30:00Z',
              user: { login: 'bob' }
            }
          ])
        }
        if (method === 'POST' && url.endsWith('/issues')) {
          return Response.json(rawIssue({ number: 11, title: 'Created issue' }))
        }
        if (method === 'PATCH' && url.endsWith('/issues/9')) {
          return Response.json(rawIssue({ state: 'closed' }))
        }
        if (method === 'PUT' && url.endsWith('/issues/9/labels')) {
          return Response.json([{ id: 2, name: 'bug', color: 'd73a4a' }])
        }
        if (method === 'GET' && url.endsWith('/labels')) {
          return Response.json([{ id: 2, name: 'bug', color: '#d73a4a', description: 'Bug' }])
        }
        if (method === 'GET' && url.endsWith('/assignees')) {
          return Response.json([{ id: 3, login: 'carol', full_name: 'Carol Dev', avatar_url: '' }])
        }
        return new Response('', { status: 404 })
      })
    )

    const detail = await getGiteaIssueDetails('/repo', 9)
    expect(detail).toMatchObject({ number: 9, body: 'Implement Phase 2' })
    expect(detail?.comments).toHaveLength(1)

    const created = await createGiteaIssue('/repo', {
      title: 'Created issue',
      body: 'Details',
      labels: [2],
      assignees: ['carol']
    })
    expect(created).toMatchObject({ ok: true, issue: { number: 11, title: 'Created issue' } })

    const updated = await updateGiteaIssue('/repo', 9, {
      title: 'Renamed',
      state: 'closed',
      labelIds: [2]
    })
    expect(updated).toEqual({ ok: true })
    expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/issues/9/labels'))).toBe(true)

    expect(await listGiteaLabels('/repo')).toEqual([
      { id: 2, name: 'bug', color: 'd73a4a', description: 'Bug' }
    ])
    expect(await listGiteaAssignableUsers('/repo')).toEqual([
      { id: 3, login: 'carol', fullName: 'Carol Dev', avatarUrl: '' }
    ])
  })
})
