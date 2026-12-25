import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { gitExecFileAsyncMock } = vi.hoisted(() => ({
  gitExecFileAsyncMock: vi.fn()
}))

vi.mock('../git/runner', () => ({
  gitExecFileAsync: gitExecFileAsyncMock
}))

import { _resetGiteaRepoRefCache } from './repository-ref'
import { _resetGiteaPullRequestScanCache, _getGiteaPullRequestScanCacheSize } from './pull-request-scan-cache'
import { getGiteaPullRequestForBranch } from './client'
import {
  addGiteaPullRequestComment,
  deleteGiteaPullRequestComment,
  getGiteaPullRequestDetails,
  listGiteaPullRequestComments,
  updateGiteaPullRequestComment
} from './pull-request-comments'
import {
  closeGiteaPullRequest,
  mergeGiteaPullRequest,
  reopenGiteaPullRequest,
  stripGiteaDraftPrefix,
  updateGiteaPullRequest
} from './pull-request-mutations'

function rawPr(overrides: Record<string, unknown> = {}) {
  return {
    number: 12,
    title: 'WIP: Add Forgejo parity',
    body: 'PR description',
    state: 'open',
    html_url: 'http://127.0.0.1:3000/acme/app/pulls/12',
    updated_at: '2026-04-01T12:00:00Z',
    merged: false,
    draft: true,
    mergeable: true,
    user: { login: 'alice' },
    head: { ref: 'feat/forgejo', sha: 'abc123' },
    base: { ref: 'main' },
    ...overrides
  }
}

describe('Gitea PR lifecycle (comments, mutations, merge)', () => {
  const originalToken = process.env.ORCA_GITEA_TOKEN
  const originalBaseUrl = process.env.ORCA_GITEA_API_BASE_URL

  beforeEach(() => {
    process.env.ORCA_GITEA_TOKEN = 'test-token'
    delete process.env.ORCA_GITEA_API_BASE_URL
    _resetGiteaRepoRefCache()
    _resetGiteaPullRequestScanCache()
    gitExecFileAsyncMock.mockReset()
    gitExecFileAsyncMock.mockResolvedValue({ stdout: 'http://127.0.0.1:3000/acme/app.git\n', stderr: '' })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    _resetGiteaRepoRefCache()
    _resetGiteaPullRequestScanCache()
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

  it('fetches PR details, commit status, and comments on local HTTP Forgejo', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string) => {
        const url = String(input)
        if (url.endsWith('/pulls/12')) {
          return Response.json(rawPr())
        }
        if (url.endsWith('/issues/12/comments')) {
          return Response.json([
            {
              id: 101,
              body: 'Looks good!',
              html_url: 'http://127.0.0.1:3000/acme/app/pulls/12#issuecomment-101',
              created_at: '2026-04-01T12:10:00Z',
              user: { login: 'bob', avatar_url: 'http://127.0.0.1:3000/avatars/bob' }
            }
          ])
        }
        if (url.endsWith('/commits/abc123/status')) {
          return Response.json({ state: 'success' })
        }
        return new Response('', { status: 404 })
      })
    )

    const detail = await getGiteaPullRequestDetails('/repo', 12)
    expect(detail).toMatchObject({
      number: 12,
      title: 'WIP: Add Forgejo parity',
      body: 'PR description',
      state: 'draft',
      status: 'success',
      headRef: 'feat/forgejo',
      baseRef: 'main',
      author: 'alice',
      draft: true
    })
    expect(detail?.comments).toEqual([
      {
        id: 101,
        author: 'bob',
        authorAvatarUrl: 'http://127.0.0.1:3000/avatars/bob',
        body: 'Looks good!',
        createdAt: '2026-04-01T12:10:00Z',
        url: 'http://127.0.0.1:3000/acme/app/pulls/12#issuecomment-101'
      }
    ])

    const comments = await listGiteaPullRequestComments('/repo', 12)
    expect(comments).toHaveLength(1)
  })

  it('adds, edits, and deletes PR comments', async () => {
    const fetchMock = vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST' && url.endsWith('/issues/12/comments')) {
        return Response.json({
          id: 202,
          body: 'New comment',
          html_url: 'http://127.0.0.1:3000/acme/app/pulls/12#issuecomment-202',
          created_at: '2026-04-01T12:20:00Z',
          user: { login: 'alice' }
        })
      }
      if (init?.method === 'PATCH' && url.endsWith('/issues/comments/202')) {
        return Response.json({
          id: 202,
          body: 'Edited comment',
          html_url: 'http://127.0.0.1:3000/acme/app/pulls/12#issuecomment-202',
          created_at: '2026-04-01T12:20:00Z',
          user: { login: 'alice' }
        })
      }
      if (init?.method === 'DELETE' && url.endsWith('/issues/comments/202')) {
        return new Response(null, { status: 204 })
      }
      return new Response('', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const added = await addGiteaPullRequestComment('/repo', 12, 'New comment')
    expect(added).toMatchObject({ ok: true, comment: { id: 202, body: 'New comment' } })

    const updated = await updateGiteaPullRequestComment('/repo', 202, 'Edited comment')
    expect(updated).toMatchObject({ ok: true, comment: { id: 202, body: 'Edited comment' } })

    const deleted = await deleteGiteaPullRequestComment('/repo', 202)
    expect(deleted).toEqual({ ok: true })
  })

  it('strips draft prefixes when marking ready for review, supports close/reopen/edit, and invalidates scan cache', async () => {
    expect(stripGiteaDraftPrefix('WIP: Add feature')).toBe('Add feature')
    expect(stripGiteaDraftPrefix('[Draft] Fix bug')).toBe('Fix bug')
    expect(stripGiteaDraftPrefix('Plain title')).toBe('Plain title')

    const requests: { method: string; url: string; body?: string }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        requests.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined })
        if (method === 'GET' && url.includes('/pulls?')) {
          return Response.json([rawPr()])
        }
        if (method === 'GET' && url.endsWith('/commits/abc123/status')) {
          return Response.json({ state: 'success' })
        }
        if (method === 'GET' && url.endsWith('/pulls/12')) {
          return Response.json(rawPr())
        }
        if (method === 'PATCH' && url.endsWith('/pulls/12')) {
          return Response.json(rawPr({ draft: false, title: 'Add Forgejo parity' }))
        }
        return new Response('', { status: 404 })
      })
    )

    await getGiteaPullRequestForBranch('/repo', 'feat/forgejo')
    expect(_getGiteaPullRequestScanCacheSize()).toBe(1)

    const ready = await updateGiteaPullRequest('/repo', 12, { readyForReview: true })
    expect(ready).toEqual({ ok: true })
    expect(_getGiteaPullRequestScanCacheSize()).toBe(0)
    expect(requests.find((r) => r.method === 'PATCH')?.body).toBe(
      JSON.stringify({ title: 'Add Forgejo parity' })
    )

    expect(await closeGiteaPullRequest('/repo', 12)).toEqual({ ok: true })
    expect(await reopenGiteaPullRequest('/repo', 12)).toEqual({ ok: true })
    expect(
      await updateGiteaPullRequest('/repo', 12, {
        title: 'Updated title',
        body: 'Updated body',
        base: 'develop'
      })
    ).toEqual({ ok: true })
  })

  it('merges a PR with squash and branch deletion on 200 empty response', async () => {
    gitExecFileAsyncMock.mockResolvedValue({ stdout: 'https://git.example.com/acme/app.git\n', stderr: '' })
    let capturedBody: string | undefined
    let capturedUrl = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        capturedUrl = String(input)
        capturedBody = typeof init?.body === 'string' ? init.body : undefined
        return new Response('', { status: 200 })
      })
    )

    const result = await mergeGiteaPullRequest('/repo', 12, {
      method: 'squash',
      deleteBranchAfterMerge: true
    })
    expect(result).toEqual({ ok: true })
    expect(capturedUrl).toBe('https://git.example.com/api/v1/repos/acme/app/pulls/12/merge')
    expect(JSON.parse(capturedBody ?? '{}')).toEqual({
      Do: 'squash',
      delete_branch_after_merge: true
    })
  })
})
