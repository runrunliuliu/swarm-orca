import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { gitExecFileAsyncMock } = vi.hoisted(() => ({
  gitExecFileAsyncMock: vi.fn()
}))

vi.mock('../git/runner', () => ({
  gitExecFileAsync: gitExecFileAsyncMock
}))

import { _resetGiteaRepoRefCache } from './repository-ref'
import {
  addGiteaPullRequestInlineComment,
  listGiteaPullRequestReviewComments,
  parseGiteaReviewThreadId,
  resolveGiteaPullRequestReview
} from './pull-request-reviews'
import { getGiteaActionJobLogDetails, listGiteaPullRequestChecks } from './actions-checks'

describe('Gitea PR review threads and Forgejo Actions checks/logs', () => {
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

  it('lists inline review comments, posts a new inline comment, and resolves/unresolves reviews', async () => {
    expect(parseGiteaReviewThreadId('gitea-review:42')).toBe(42)
    expect(parseGiteaReviewThreadId('invalid')).toBeNull()

    const methods: { method: string; url: string }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        methods.push({ method, url })
        if (method === 'GET' && url.endsWith('/pulls/7/reviews')) {
          return Response.json([{ id: 42, dismissed: false, user: { login: 'reviewer' } }])
        }
        if (method === 'GET' && url.endsWith('/pulls/7/reviews/42/comments')) {
          return Response.json([
            {
              id: 301,
              body: 'Please rename this variable',
              path: 'src/index.ts',
              position: 14,
              pull_request_review_id: 42,
              html_url: 'http://127.0.0.1:3000/acme/app/pulls/7#issuecomment-301',
              created_at: '2026-04-01T12:00:00Z',
              user: { login: 'reviewer' }
            }
          ])
        }
        if (method === 'POST' && url.endsWith('/pulls/7/reviews')) {
          return Response.json({
            id: 43,
            html_url: 'http://127.0.0.1:3000/acme/app/pulls/7#pullrequestreview-43',
            submitted_at: '2026-04-01T12:05:00Z',
            user: { login: 'alice' }
          })
        }
        if (
          method === 'POST' &&
          (url.endsWith('/pulls/7/reviews/42/dismissals') ||
            url.endsWith('/pulls/7/reviews/42/undismissals'))
        ) {
          return new Response('', { status: 200 })
        }
        return new Response('', { status: 404 })
      })
    )

    const comments = await listGiteaPullRequestReviewComments('/repo', 7)
    expect(comments).toEqual([
      expect.objectContaining({
        id: 301,
        author: 'reviewer',
        path: 'src/index.ts',
        line: 14,
        threadId: 'gitea-review:42',
        isResolved: false
      })
    ])

    const added = await addGiteaPullRequestInlineComment('/repo', 7, {
      path: 'src/index.ts',
      line: 20,
      body: 'Inline note'
    })
    expect(added).toMatchObject({
      ok: true,
      comment: { path: 'src/index.ts', line: 20, threadId: 'gitea-review:43' }
    })

    expect(
      await resolveGiteaPullRequestReview('/repo', 7, { reviewId: 42, resolved: true })
    ).toEqual({ ok: true })
    expect(
      await resolveGiteaPullRequestReview('/repo', 7, { reviewId: 42, resolved: false })
    ).toEqual({ ok: true })
    expect(methods.some((m) => m.url.endsWith('/dismissals'))).toBe(true)
    expect(methods.some((m) => m.url.endsWith('/undismissals'))).toBe(true)
  })

  it('merges Forgejo Actions tasks with commit statuses and fetches job log details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string) => {
        const url = String(input)
        if (url.endsWith('/commits/sha123/status')) {
          return Response.json({
            state: 'failure',
            statuses: [
              { context: 'ci/lint', status: 'success', target_url: 'http://127.0.0.1:3000/ci/1' },
              { context: 'build', status: 'failure', target_url: 'http://127.0.0.1:3000/ci/2' }
            ]
          })
        }
        if (url.endsWith('/actions/tasks')) {
          return Response.json({
            workflow_runs: [
              {
                id: 901,
                name: 'build',
                status: 'failure',
                head_sha: 'sha123',
                html_url: 'http://127.0.0.1:3000/acme/app/actions/runs/901'
              },
              {
                id: 902,
                name: 'other-commit',
                status: 'success',
                head_sha: 'different-sha'
              }
            ]
          })
        }
        if (url.endsWith('/actions/jobs/901/logs')) {
          return new Response('step 1 ok\nstep 2 failed: assertion error\n', { status: 200 })
        }
        return new Response('', { status: 404 })
      })
    )

    const checks = await listGiteaPullRequestChecks('/repo', 7, 'sha123')
    expect(checks).toEqual([
      {
        name: 'build',
        status: 'completed',
        conclusion: 'failure',
        url: 'http://127.0.0.1:3000/acme/app/actions/runs/901',
        giteaJobId: 901
      },
      {
        name: 'ci/lint',
        status: 'completed',
        conclusion: 'success',
        url: 'http://127.0.0.1:3000/ci/1'
      }
    ])

    const details = await getGiteaActionJobLogDetails(
      '/repo',
      901,
      'build',
      'http://127.0.0.1:3000/acme/app/actions/runs/901'
    )
    expect(details).toMatchObject({
      name: 'build',
      jobs: [
        expect.objectContaining({
          id: 901,
          logTail: 'step 1 ok\nstep 2 failed: assertion error\n'
        })
      ]
    })
  })
})
