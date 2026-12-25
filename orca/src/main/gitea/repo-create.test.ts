import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { resolveAuthMock, fetchUserMock } = vi.hoisted(() => ({
  resolveAuthMock: vi.fn(),
  fetchUserMock: vi.fn()
}))

vi.mock('./resolve-auth', () => ({ resolveGiteaAuthConfig: resolveAuthMock }))
vi.mock('./credential-connection', () => ({ fetchGiteaUserResult: fetchUserMock }))

import { createGiteaRepository } from './repo-create'

const OLD_FETCH = globalThis.fetch

function mockFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    return handler(url, init)
  }) as never
}

function repoResponse(): Response {
  return Response.json({
    name: 'demo',
    full_name: 'alice/demo',
    clone_url: 'http://127.0.0.1:3000/alice/demo.git',
    html_url: 'http://127.0.0.1:3000/alice/demo',
    owner: { login: 'alice' }
  })
}

describe('Gitea repository creation', () => {
  beforeEach(() => {
    resolveAuthMock.mockReset()
    fetchUserMock.mockReset()
    resolveAuthMock.mockReturnValue({
      apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
      token: 'gitea-token'
    })
  })

  afterEach(() => {
    globalThis.fetch = OLD_FETCH
    vi.restoreAllMocks()
  })

  it('creates under the authenticated account without a /user round-trip when owner is blank', async () => {
    const urls: string[] = []
    mockFetch((url, init) => {
      urls.push(url.pathname)
      const requestInit = init!
      expect(requestInit.method).toBe('POST')
      expect((requestInit.headers as Record<string, string>).Authorization).toBe(
        'token gitea-token'
      )
      expect(JSON.parse(String(requestInit.body))).toEqual({
        name: 'demo',
        private: false,
        auto_init: true
      })
      return repoResponse()
    })

    await expect(
      createGiteaRepository({ name: 'demo' })
    ).resolves.toEqual({
      ok: true,
      repo: {
        owner: 'alice',
        name: 'demo',
        cloneUrl: 'http://127.0.0.1:3000/alice/demo.git',
        htmlUrl: 'http://127.0.0.1:3000/alice/demo'
      }
    })
    expect(urls).toEqual(['/api/v1/user/repos'])
    expect(fetchUserMock).not.toHaveBeenCalled()
  })

  it('routes a non-matching owner to the org endpoint after resolving the login', async () => {
    fetchUserMock.mockResolvedValue({ ok: true, user: { login: 'alice' } })
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url.pathname)
      return Response.json({
        name: 'demo',
        clone_url: 'http://127.0.0.1:3000/team/demo.git',
        html_url: 'http://127.0.0.1:3000/team/demo',
        owner: { login: 'team' }
      })
    })

    await expect(
      createGiteaRepository({ name: 'demo', owner: 'team', private: true, autoInit: false })
    ).resolves.toMatchObject({ ok: true, repo: { owner: 'team' } })
    expect(urls).toEqual(['/api/v1/orgs/team/repos'])
  })

  it('keeps the user endpoint when the owner matches the login case-insensitively', async () => {
    fetchUserMock.mockResolvedValue({ ok: true, user: { login: 'alice' } })
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url.pathname)
      return repoResponse()
    })

    await expect(createGiteaRepository({ name: 'demo', owner: 'ALICE' })).resolves.toMatchObject({
      ok: true
    })
    expect(urls).toEqual(['/api/v1/user/repos'])
  })

  it('maps 409 to already_exists', async () => {
    mockFetch(() => Response.json({ message: 'repo already exists' }, { status: 409 }))

    await expect(createGiteaRepository({ name: 'demo' })).resolves.toMatchObject({
      ok: false,
      code: 'already_exists'
    })
  })

  it('maps 403 to an actionable auth error', async () => {
    fetchUserMock.mockResolvedValue({ ok: true, user: { login: 'alice' } })
    mockFetch(() => Response.json({ message: 'Forbidden' }, { status: 403 }))

    const result = await createGiteaRepository({ name: 'demo', owner: 'team' })
    expect(result).toMatchObject({ ok: false, code: 'auth_required' })
    expect('error' in result && result.error).toContain('403')
  })

  it('refuses without a configured token', async () => {
    resolveAuthMock.mockReturnValue({ apiBaseUrl: 'http://127.0.0.1:3000/api/v1', token: null })

    await expect(createGiteaRepository({ name: 'demo' })).resolves.toMatchObject({
      ok: false,
      code: 'auth_required'
    })
  })

  it('refuses with an actionable error when no base URL is configured', async () => {
    resolveAuthMock.mockReturnValue({ apiBaseUrl: null, token: 'gitea-token' })

    const result = await createGiteaRepository({ name: 'demo' })
    expect(result).toMatchObject({ ok: false, code: 'auth_required' })
    expect('error' in result && result.error).toContain('base URL')
  })
})
