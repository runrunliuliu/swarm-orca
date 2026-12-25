import type { SecretAtRestProtection } from './secret-at-rest-protection'

export type GiteaCredentialSource = 'environment' | 'stored' | 'none'

export type GiteaConnectArgs = {
  token: string
  baseUrl?: string | null
}

// Deliberately excludes the token: it never crosses the IPC boundary back to the renderer.
export type GiteaConnectionStatus = {
  configured: boolean
  credentialProtection?: SecretAtRestProtection | null
  source: GiteaCredentialSource
  account: string | null
  baseUrl: string | null
}

export type GiteaConnectResult =
  | { ok: true; account: string | null; baseUrl: string | null }
  | { ok: false; error: string }
