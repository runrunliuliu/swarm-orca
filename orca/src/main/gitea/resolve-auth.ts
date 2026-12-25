import {
  getEnvGiteaAuthConfig,
  normalizeGiteaApiBaseUrl,
  type GiteaAuthConfig
} from './gitea-auth-config'
import {
  getStoredGiteaMetadata,
  hasStoredGiteaCredential,
  loadStoredGiteaSecret,
  type GiteaStoredMetadata,
  type GiteaStoredSecret
} from './credential-store'

export function storedGiteaAuthConfig(
  metadata: GiteaStoredMetadata | null,
  secret: GiteaStoredSecret
): GiteaAuthConfig {
  const env = getEnvGiteaAuthConfig()
  const rawBaseUrl = secret.baseUrl ?? metadata?.baseUrl ?? null
  return {
    // Why: an explicit ORCA_GITEA_API_BASE_URL still wins even when the token
    // itself is stored — env precedence is per-setting, not all-or-nothing.
    apiBaseUrl: env.apiBaseUrl ?? (rawBaseUrl ? normalizeGiteaApiBaseUrl(rawBaseUrl) : null),
    token: secret.token
  }
}

// Env vars win over in-app credentials so existing headless/SSH setups keep
// working unchanged. The stored secret is decrypted lazily and only here, on a
// real API call — never on a status read.
export function resolveGiteaAuthConfig(): GiteaAuthConfig {
  const env = getEnvGiteaAuthConfig()
  if (env.token) {
    return env
  }
  try {
    const secret = loadStoredGiteaSecret({ force: true })
    return secret ? storedGiteaAuthConfig(getStoredGiteaMetadata(), secret) : env
  } catch {
    return env
  }
}

/** Cheap non-decrypting check for whether any Gitea auth token is configured. */
export function hasGiteaAuthTokenConfigured(): boolean {
  return getEnvGiteaAuthConfig().token !== null || hasStoredGiteaCredential()
}
