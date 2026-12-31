import {
  ComputeServiceError,
  type ComputeActionParams,
  type ComputeProviderId,
  type ComputeSession
} from '../../shared/compute-types'
import type { ComputeOwnershipRecord } from './compute-ownership'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function unifiedSessionId(provider: string, providerSessionId: string): string {
  return `${provider}:${providerSessionId}`
}

/** Strip the platform `${provider}:` prefix before params reach the provider. */
export function denormalizeSessionRefs(
  provider: ComputeProviderId,
  params: ComputeActionParams
): ComputeActionParams {
  const out: ComputeActionParams = { ...params }
  const prefix = `${provider}:`
  for (const key of ['sessionId', 'providerSessionId'] as const) {
    const value = out[key]
    if (typeof value === 'string' && value.startsWith(prefix)) {
      out[key] = value.slice(prefix.length)
    }
  }
  return out
}

/**
 * `.name` (surfaced as providerSessionId by adapters) is the authoritative
 * session id; a bare `id` fallback would record the wrong handle.
 */
export function normalizeUpResponse(
  providerId: ComputeProviderId,
  data: unknown,
  now: () => string
): ComputeSession {
  if (!isRecord(data)) {
    throw new ComputeServiceError({ code: 'INVALID_RESPONSE', message: 'up response is not an object' })
  }
  const providerSessionId = asString(data.providerSessionId) ?? asString(data.name)
  if (!providerSessionId) {
    throw new ComputeServiceError({
      code: 'INVALID_RESPONSE',
      message: 'up response lacks a providerSessionId/name'
    })
  }
  const state = typeof data.state === 'string' ? (data.state as ComputeSession['state']) : 'starting'
  return {
    id: unifiedSessionId(providerId, providerSessionId),
    provider: providerId,
    providerSessionId,
    tier: asString(data.tier) ?? '',
    state,
    createdAt: now(),
    providerMeta: isRecord(data.providerMeta) ? data.providerMeta : undefined
  }
}

/** Merge one provider `list` item with its ownership record into a ComputeSession. */
export function mergeListedSession(
  providerId: ComputeProviderId,
  item: Record<string, unknown>,
  owned: ComputeOwnershipRecord | undefined,
  now: string
): ComputeSession {
  const providerSessionId =
    asString(item.providerSessionId) ?? asString(item.name) ?? asString(item.id)
  if (!providerSessionId) {
    throw new ComputeServiceError({
      code: 'INVALID_RESPONSE',
      message: 'list item lacks a providerSessionId/name'
    })
  }
  const state = typeof item.state === 'string' ? (item.state as ComputeSession['state']) : 'running'
  return {
    id: unifiedSessionId(providerId, providerSessionId),
    provider: providerId,
    providerSessionId,
    tier: asString(item.tier) ?? owned?.tier ?? '',
    state,
    createdAt: asString(item.createdAt) ?? owned?.createdAt ?? now,
    lastActivityAt: asString(item.lastActivityAt) ?? owned?.lastActivityAt,
    keepAlive: typeof item.keepAlive === 'boolean' ? item.keepAlive : undefined,
    owner: owned?.owner,
    providerMeta: isRecord(item.providerMeta) ? item.providerMeta : undefined
  }
}
