import { cancelUnreadResponseBody } from '../lib/unread-response-body'
import { accountNameFromGiteaUser, fetchGiteaUserResult } from './credential-connection'
import {
  getStoredGiteaCredentialError,
  getStoredGiteaMetadata,
  hasStoredGiteaCredential,
  loadStoredGiteaSecret
} from './credential-store'
import { getEnvGiteaAuthConfig, giteaAuthHeaders } from './gitea-auth-config'
import { storedGiteaAuthConfig } from './resolve-auth'

export type GiteaAuthStatus = {
  configured: boolean
  authenticated: boolean
  account: string | null
  baseUrl: string | null
  tokenConfigured: boolean
}

const AUTH_STATUS_TIMEOUT_MS = 4000

async function fetchJsonWithoutAuthError<T>(
  baseUrl: string,
  path: string,
  token: string | null
): Promise<T | null> {
  try {
    const response = await fetch(new URL(`${baseUrl.replace(/\/+$/, '')}${path}`), {
      headers: {
        Accept: 'application/json',
        ...giteaAuthHeaders({ token })
      },
      signal: AbortSignal.timeout(AUTH_STATUS_TIMEOUT_MS)
    })
    if (!response.ok) {
      await cancelUnreadResponseBody(response)
      return null
    }
    return (await response.json()) as T
  } catch {
    return null
  }
}

// Never decrypts. Env credentials are checked live; a stored credential is
// revalidated only when its secret already sits in memory from an earlier API
// call, and otherwise trusted from plaintext metadata — decrypting here would
// prompt for keychain access every time Settings opens.
export async function getGiteaAuthStatus(): Promise<GiteaAuthStatus> {
  const env = getEnvGiteaAuthConfig()
  if (env.token) {
    if (!env.apiBaseUrl) {
      return {
        configured: true,
        authenticated: true,
        account: null,
        baseUrl: null,
        tokenConfigured: true
      }
    }
    const user = await fetchJsonWithoutAuthError<{
      login?: string | null
      username?: string | null
      full_name?: string | null
    }>(env.apiBaseUrl, '/user', env.token)
    return {
      configured: true,
      authenticated: user !== null,
      account: accountNameFromGiteaUser(user),
      baseUrl: env.apiBaseUrl,
      tokenConfigured: true
    }
  }

  const metadata = getStoredGiteaMetadata()
  if (metadata && hasStoredGiteaCredential()) {
    const baseUrl = env.apiBaseUrl ?? metadata.baseUrl
    if (getStoredGiteaCredentialError()) {
      return {
        configured: true,
        authenticated: false,
        account: metadata.account,
        baseUrl,
        tokenConfigured: true
      }
    }
    const cached = loadStoredGiteaSecret()
    if (!cached?.token || !baseUrl) {
      return {
        configured: true,
        authenticated: true,
        account: metadata.account,
        baseUrl,
        tokenConfigured: true
      }
    }
    const resolved = storedGiteaAuthConfig(metadata, cached)
    const result = await fetchGiteaUserResult(
      resolved.apiBaseUrl ?? baseUrl,
      cached.token,
      AUTH_STATUS_TIMEOUT_MS
    )
    return {
      configured: true,
      authenticated: result.ok || result.reason === 'unreachable',
      account: (result.ok ? accountNameFromGiteaUser(result.user) : null) ?? metadata.account,
      baseUrl: resolved.apiBaseUrl ?? baseUrl,
      tokenConfigured: true
    }
  }

  if (!env.apiBaseUrl) {
    return {
      configured: false,
      authenticated: false,
      account: null,
      baseUrl: null,
      tokenConfigured: false
    }
  }

  const version = await fetchJsonWithoutAuthError<{ version?: string }>(
    env.apiBaseUrl,
    '/version',
    null
  )
  return {
    configured: version !== null,
    authenticated: false,
    account: null,
    baseUrl: env.apiBaseUrl,
    tokenConfigured: false
  }
}
