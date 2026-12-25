import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  CredentialDecryptionError,
  credentialFileHasContent,
  readStoredCredentialToken,
  writeCredentialFileAtomic,
  writeEncryptedCredential
} from '../integration-credential-file'
import { readCredentialFileProtection } from '../credential-file-protection'
import type { SecretAtRestProtection } from '../../shared/secret-at-rest-protection'

// Why: the token stays encrypted via safeStorage while this metadata stays
// plaintext, so status reads render the connected account without decrypting —
// otherwise every Settings open would trigger an OS keychain prompt.
export type GiteaStoredMetadata = {
  version: 1
  baseUrl: string | null
  account: string | null
  updatedAt: string
}

export type GiteaStoredSecret = {
  token: string | null
  baseUrl?: string | null
}

export type GiteaCredentialSaveInput = {
  token: string
  baseUrl: string | null
  account: string | null
}

let cachedMetadata: GiteaStoredMetadata | null = null
let metadataLoadedFromDisk = false
let cachedSecret: GiteaStoredSecret | null = null
let credentialError: string | null = null

function getOrcaDir(): string {
  return join(homedir(), '.orca')
}

function getMetadataPath(): string {
  return join(getOrcaDir(), 'gitea-credential.json')
}

function getSecretPath(): string {
  return join(getOrcaDir(), 'gitea-credential.enc')
}

function ensureOrcaDir(): void {
  const dir = getOrcaDir()
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
}

function asOptionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function readMetadataFromDisk(): GiteaStoredMetadata | null {
  const path = getMetadataPath()
  if (!existsSync(path)) {
    return null
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<GiteaStoredMetadata>
    if (parsed.version !== 1) {
      return null
    }
    return {
      version: 1,
      baseUrl: asOptionalString(parsed.baseUrl),
      account: asOptionalString(parsed.account),
      updatedAt: asOptionalString(parsed.updatedAt) ?? ''
    }
  } catch {
    return null
  }
}

export function getStoredGiteaMetadata(): GiteaStoredMetadata | null {
  if (!metadataLoadedFromDisk) {
    cachedMetadata = readMetadataFromDisk()
    metadataLoadedFromDisk = true
  }
  return cachedMetadata
}

export function hasStoredGiteaCredential(): boolean {
  return getStoredGiteaMetadata() !== null && credentialFileHasContent(getSecretPath())
}

export function getStoredGiteaCredentialError(): string | null {
  return credentialError
}

export function loadStoredGiteaSecret(options: { force?: boolean } = {}): GiteaStoredSecret | null {
  if (cachedSecret !== null) {
    return cachedSecret
  }
  if (!options.force) {
    return null
  }
  const path = getSecretPath()
  if (!existsSync(path)) {
    return null
  }
  try {
    const tokenPayload = readStoredCredentialToken('Gitea', readFileSync(path))
    if (!tokenPayload) {
      return null
    }
    const parsed = JSON.parse(tokenPayload) as Partial<GiteaStoredSecret>
    cachedSecret = {
      token: asOptionalString(parsed.token),
      baseUrl: asOptionalString(parsed.baseUrl)
    }
    credentialError = null
    return cachedSecret
  } catch (error) {
    if (error instanceof CredentialDecryptionError) {
      credentialError = error.message
      throw error
    }
    return null
  }
}

export function getGiteaCredentialProtection(): SecretAtRestProtection | null {
  return readCredentialFileProtection(getSecretPath())
}

export function saveGiteaCredential(input: GiteaCredentialSaveInput): void {
  ensureOrcaDir()
  const secret: GiteaStoredSecret = {
    token: input.token,
    baseUrl: input.baseUrl
  }
  writeEncryptedCredential('Gitea', getSecretPath(), JSON.stringify(secret))
  const metadata: GiteaStoredMetadata = {
    version: 1,
    baseUrl: input.baseUrl,
    account: input.account,
    updatedAt: new Date().toISOString()
  }
  writeCredentialFileAtomic(
    getMetadataPath(),
    Buffer.from(JSON.stringify(metadata, null, 2), 'utf-8')
  )
  cachedMetadata = metadata
  metadataLoadedFromDisk = true
  cachedSecret = secret
  credentialError = null
}

export function clearStoredGiteaCredential(): void {
  try {
    for (const path of [getSecretPath(), getMetadataPath()]) {
      try {
        unlinkSync(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error
        }
      }
    }
  } finally {
    cachedMetadata = null
    metadataLoadedFromDisk = true
    cachedSecret = null
    credentialError = null
  }
}

/** @internal - tests need a clean in-memory cache between cases. */
export function _resetGiteaCredentialCache(): void {
  cachedMetadata = null
  metadataLoadedFromDisk = false
  cachedSecret = null
  credentialError = null
}
