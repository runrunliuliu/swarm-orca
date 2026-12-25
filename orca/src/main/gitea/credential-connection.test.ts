import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type * as Os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { homedirMock, encryptStringMock, decryptStringMock, isEncryptionAvailableMock } =
  vi.hoisted(() => ({
    homedirMock: vi.fn(),
    encryptStringMock: vi.fn((value: string) => Buffer.concat([Buffer.from([0x00]), Buffer.from(value, 'utf-8')])),
    decryptStringMock: vi.fn((buf: Buffer) => {
      if (buf[0] !== 0x00) {
        throw new Error('corrupt ciphertext')
      }
      return buf.subarray(1).toString('utf-8')
    }),
    isEncryptionAvailableMock: vi.fn(() => true)
  }))

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof Os>('node:os')
  return { ...actual, homedir: homedirMock }
})

import { setSecretStore } from '../../shared/secret-store'
import {
  connectGitea,
  disconnectGitea,
  getGiteaConnectionStatus
} from './credential-connection'
import { _resetGiteaCredentialCache } from './credential-store'
import { getGiteaAuthStatus } from './client'
import { resolveGiteaAuthConfig } from './resolve-auth'

describe('Gitea credential connection & auth status', () => {
  let tempHome: string
  const originalToken = process.env.ORCA_GITEA_TOKEN
  const originalBaseUrl = process.env.ORCA_GITEA_API_BASE_URL

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'orca-gitea-cred-'))
    homedirMock.mockReturnValue(tempHome)
    setSecretStore({
      isEncryptionAvailable: isEncryptionAvailableMock,
      encryptString: encryptStringMock,
      decryptString: decryptStringMock,
      describeProtectionGap: () => null
    })
    delete process.env.ORCA_GITEA_TOKEN
    delete process.env.ORCA_GITEA_API_BASE_URL
    _resetGiteaCredentialCache()
    vi.clearAllMocks()
    isEncryptionAvailableMock.mockReturnValue(true)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    _resetGiteaCredentialCache()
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
    rmSync(tempHome, { recursive: true, force: true })
  })

  it('verifies against local HTTP Forgejo /user and stores encrypted credentials', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ login: 'forgejo-user' }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await connectGitea({
      token: 'local-pat-123',
      baseUrl: 'http://127.0.0.1:3000'
    })

    expect(result).toEqual({
      ok: true,
      account: 'forgejo-user',
      baseUrl: 'http://127.0.0.1:3000/api/v1'
    })
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('http://127.0.0.1:3000/api/v1/user'),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'token local-pat-123' })
      })
    )
    expect(encryptStringMock).toHaveBeenCalledTimes(1)

    // Cold cache status read must never decrypt the stored secret.
    _resetGiteaCredentialCache()
    decryptStringMock.mockClear()
    const status = getGiteaConnectionStatus()
    expect(status).toMatchObject({
      configured: true,
      source: 'stored',
      account: 'forgejo-user',
      baseUrl: 'http://127.0.0.1:3000/api/v1'
    })
    expect(decryptStringMock).not.toHaveBeenCalled()

    const preflightStatus = await getGiteaAuthStatus()
    expect(preflightStatus).toEqual({
      configured: true,
      authenticated: true,
      account: 'forgejo-user',
      baseUrl: 'http://127.0.0.1:3000/api/v1',
      tokenConfigured: true
    })
    expect(decryptStringMock).not.toHaveBeenCalled()

    // Actual API auth resolution decrypts lazily.
    expect(resolveGiteaAuthConfig()).toEqual({
      apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
      token: 'local-pat-123'
    })
    expect(decryptStringMock).toHaveBeenCalledTimes(1)
  })

  it('distinguishes rejected tokens from unreachable instances', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    const rejected = await connectGitea({
      token: 'bad-token',
      baseUrl: 'https://git.example.com'
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.error).toMatch(/rejected/i)
    }

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))
    const unreachable = await connectGitea({
      token: 'good-token',
      baseUrl: 'http://127.0.0.1:3000'
    })
    expect(unreachable.ok).toBe(false)
    if (!unreachable.ok) {
      expect(unreachable.error).toMatch(/Could not reach/i)
    }
  })

  it('allows saving a token without baseUrl and respects env var precedence', async () => {
    const result = await connectGitea({ token: 'stored-token' })
    expect(result).toEqual({ ok: true, account: null, baseUrl: null })

    process.env.ORCA_GITEA_TOKEN = 'env-token'
    process.env.ORCA_GITEA_API_BASE_URL = 'https://env.example.com'
    expect(getGiteaConnectionStatus()).toMatchObject({
      configured: true,
      source: 'environment',
      baseUrl: 'https://env.example.com/api/v1'
    })
    expect(resolveGiteaAuthConfig()).toEqual({
      apiBaseUrl: 'https://env.example.com/api/v1',
      token: 'env-token'
    })

    delete process.env.ORCA_GITEA_TOKEN
    delete process.env.ORCA_GITEA_API_BASE_URL
    disconnectGitea()
    expect(getGiteaConnectionStatus().configured).toBe(false)
  })
})
