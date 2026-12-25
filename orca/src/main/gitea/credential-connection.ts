import { cancelUnreadResponseBody } from '../lib/unread-response-body'
import {
  getEnvGiteaAuthConfig,
  giteaAuthHeaders,
  normalizeGiteaApiBaseUrl
} from './gitea-auth-config'
import {
  clearStoredGiteaCredential,
  getGiteaCredentialProtection,
  getStoredGiteaMetadata,
  hasStoredGiteaCredential,
  saveGiteaCredential
} from './credential-store'
import type {
  GiteaConnectArgs,
  GiteaConnectResult,
  GiteaConnectionStatus
} from '../../shared/gitea-credentials'

export type { GiteaConnectArgs, GiteaConnectResult, GiteaConnectionStatus }

const VERIFY_TIMEOUT_MS = 6000

type GiteaUserResponse = {
  login?: string | null
  username?: string | null
  full_name?: string | null
}

export type GiteaUserFetchResult =
  | { ok: true; user: GiteaUserResponse }
  | { ok: false; reason: 'rejected' | 'unreachable' }

function normalizeOptional(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : null
}

export function accountNameFromGiteaUser(user: GiteaUserResponse | null): string | null {
  return user?.login?.trim() || user?.username?.trim() || user?.full_name?.trim() || null
}

export async function fetchGiteaUserResult(
  apiBaseUrl: string,
  token: string,
  timeoutMs = VERIFY_TIMEOUT_MS
): Promise<GiteaUserFetchResult> {
  try {
    const url = new URL(`${apiBaseUrl.replace(/\/+$/, '')}/user`)
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        ...giteaAuthHeaders({ token })
      },
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!response.ok) {
      await cancelUnreadResponseBody(response)
      if (response.status === 401 || response.status === 403) {
        return { ok: false, reason: 'rejected' }
      }
      return { ok: false, reason: 'unreachable' }
    }
    return { ok: true, user: (await response.json()) as GiteaUserResponse }
  } catch {
    return { ok: false, reason: 'unreachable' }
  }
}

function validateBaseUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return normalizeGiteaApiBaseUrl(raw)
  } catch {
    return null
  }
}

export async function connectGitea(input: GiteaConnectArgs): Promise<GiteaConnectResult> {
  const token = normalizeOptional(input.token)
  if (!token) {
    return { ok: false, error: 'Enter a personal access token.' }
  }

  const rawBaseUrl = normalizeOptional(input.baseUrl)
  let normalizedApiBaseUrl: string | null = null
  let account: string | null = null

  if (rawBaseUrl) {
    normalizedApiBaseUrl = validateBaseUrl(rawBaseUrl)
    if (!normalizedApiBaseUrl) {
      return {
        ok: false,
        error: 'Enter a valid http:// or https:// Gitea / Forgejo URL.'
      }
    }
    const result = await fetchGiteaUserResult(normalizedApiBaseUrl, token, VERIFY_TIMEOUT_MS)
    if (!result.ok) {
      return {
        ok: false,
        error:
          result.reason === 'rejected'
            ? 'Gitea / Forgejo rejected this token. Check the token scopes and try again.'
            : 'Could not reach the Gitea / Forgejo instance. Check the URL and network connection, then try again.'
      }
    }
    account = accountNameFromGiteaUser(result.user)
  }

  saveGiteaCredential({
    token,
    baseUrl: normalizedApiBaseUrl,
    account
  })
  return { ok: true, account, baseUrl: normalizedApiBaseUrl }
}

export function disconnectGitea(): void {
  clearStoredGiteaCredential()
}

// Reads env vars and plaintext metadata only — never decrypts — so the Settings
// card can call it on every open without a keychain prompt.
export function getGiteaConnectionStatus(): GiteaConnectionStatus {
  const env = getEnvGiteaAuthConfig()
  if (env.token) {
    return {
      configured: true,
      source: 'environment',
      credentialProtection: null,
      account: null,
      baseUrl: env.apiBaseUrl
    }
  }
  if (hasStoredGiteaCredential()) {
    const metadata = getStoredGiteaMetadata()
    return {
      configured: true,
      source: 'stored',
      credentialProtection: getGiteaCredentialProtection(),
      account: metadata?.account ?? null,
      baseUrl: env.apiBaseUrl ?? metadata?.baseUrl ?? null
    }
  }
  return {
    configured: false,
    source: 'none',
    credentialProtection: null,
    account: null,
    baseUrl: env.apiBaseUrl
  }
}
