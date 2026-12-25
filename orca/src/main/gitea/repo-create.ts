import {
  HostedReviewApiRequestError,
  requestHostedReviewJson
} from '../source-control/hosted-review-api-request'
import { fetchGiteaUserResult } from './credential-connection'
import { giteaApiUrl } from './client'
import { giteaAuthHeaders } from './gitea-auth-config'
import { resolveGiteaAuthConfig } from './resolve-auth'
import type {
  GiteaCreateRepoErrorCode,
  GiteaCreateRepoInput,
  GiteaCreateRepoResult
} from '../../shared/gitea-types'

const CREATE_REQUEST_TIMEOUT_MS = 60_000

type RawGiteaRepo = {
  name?: string | null
  full_name?: string | null
  clone_url?: string | null
  html_url?: string | null
  owner?: { login?: string | null } | null
}

export type CreateForgeRepositoryInput = GiteaCreateRepoInput & { provider: 'gitea' }

function failure(code: GiteaCreateRepoErrorCode, error: string): GiteaCreateRepoResult {
  return { ok: false, code, error }
}

function apiErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function classifyCreateError(
  error: unknown,
  owner: string | null,
  name: string
): GiteaCreateRepoResult {
  const message = apiErrorMessage(error)
  if (message) {
    console.warn('createGiteaRepository failed:', message)
  }
  const lower = message.toLowerCase()
  const status = error instanceof HostedReviewApiRequestError ? error.status : null

  if (status === 401) {
    return failure(
      'auth_required',
      'Create repository failed: Gitea rejected the token (401). Reconnect Gitea in Settings > Integrations or update ORCA_GITEA_TOKEN.'
    )
  }
  if (status === 403 || lower.includes('forbidden')) {
    return failure(
      'auth_required',
      `Create repository failed: Gitea refused permission for ${owner ?? 'this account'} (403). Check that the token can create repositories for that owner.`
    )
  }
  if (status === 409 || lower.includes('already exists') || lower.includes('already taken')) {
    return failure(
      'already_exists',
      `"${name}" already exists on the forge${owner ? ` under ${owner}` : ''}. Choose a different name.`
    )
  }
  if (status === 400 || status === 422 || lower.includes('validation')) {
    return failure(
      'validation',
      'Create repository failed: Gitea rejected the repository name or settings. Check the name and try again.'
    )
  }
  if (error instanceof HostedReviewApiRequestError && error.timedOut) {
    return failure(
      'unknown',
      'Create repository may have completed on the forge. Refresh the repo list before retrying to avoid creating a duplicate.'
    )
  }
  return failure(
    'unknown',
    'Create repository failed: Gitea could not create the repository. Try again in a moment.'
  )
}

async function resolveLogin(apiBaseUrl: string, token: string): Promise<string | null> {
  const result = await fetchGiteaUserResult(apiBaseUrl, token)
  return result.ok ? (result.user.login?.trim() || result.user.username?.trim() || null) : null
}

/**
 * Create a repository on the single configured Gitea/Forgejo instance.
 *
 * A blank owner creates under the authenticated account (`POST /user/repos`)
 * with no extra round-trip. A non-blank owner is treated as an org target
 * (`POST /orgs/{owner}/repos`) unless it matches the authenticated login, in
 * which case the user endpoint is used so "create under my account" still works.
 */
export async function createGiteaRepository(
  input: GiteaCreateRepoInput
): Promise<GiteaCreateRepoResult> {
  const name = input.name?.trim() ?? ''
  if (!name) {
    return failure('validation', 'Repository name cannot be empty.')
  }
  if (/[\\/]/.test(name)) {
    return failure('validation', 'Repository name cannot contain slashes.')
  }

  const config = resolveGiteaAuthConfig()
  if (!config.token) {
    return failure(
      'auth_required',
      'Create repository failed: Gitea is not authenticated. Next step: connect Gitea in Settings > Integrations or set ORCA_GITEA_TOKEN.'
    )
  }
  if (!config.apiBaseUrl) {
    return failure(
      'auth_required',
      'Create repository failed: no Gitea / Forgejo base URL is configured. Set it in Settings > Integrations or ORCA_GITEA_API_BASE_URL.'
    )
  }

  const owner = input.owner?.trim() || null
  const login = owner ? await resolveLogin(config.apiBaseUrl, config.token) : null
  const useOrgPath = Boolean(owner) && login?.toLowerCase() !== owner?.toLowerCase()

  const path = useOrgPath ? `/orgs/${encodeURIComponent(owner!)}/repos` : '/user/repos'
  const requestBody = {
    name,
    private: input.private === true,
    auto_init: input.autoInit !== false
  }

  try {
    const raw = await requestHostedReviewJson<RawGiteaRepo>(
      giteaApiUrl(config.apiBaseUrl, path),
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...giteaAuthHeaders(config)
        },
        body: JSON.stringify(requestBody)
      },
      CREATE_REQUEST_TIMEOUT_MS
    )
    const cloneUrl = raw.clone_url?.trim() ?? ''
    if (!cloneUrl) {
      return failure(
        'unknown',
        'Create repository succeeded but the forge response had no clone URL. Refresh the repo list and clone it manually.'
      )
    }
    const fullName = raw.full_name?.split('/') ?? []
    const resolvedOwner = raw.owner?.login?.trim() || fullName[0]?.trim() || owner || login || ''
    return {
      ok: true,
      repo: {
        owner: resolvedOwner,
        name: raw.name?.trim() || name,
        cloneUrl,
        htmlUrl: raw.html_url?.trim() || cloneUrl
      }
    }
  } catch (error) {
    return classifyCreateError(error, owner, name)
  }
}

/** Narrow provider facade so GitHub/GitLab creation can slot in later. Gitea only for v1. */
export function createForgeRepository(
  input: CreateForgeRepositoryInput
): Promise<GiteaCreateRepoResult> {
  if (input.provider !== 'gitea') {
    return Promise.resolve(
      failure('unsupported_provider', 'Creating repositories for this provider is not supported yet.')
    )
  }
  return createGiteaRepository(input)
}
