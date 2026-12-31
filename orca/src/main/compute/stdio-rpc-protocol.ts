import type { spawnProcess } from '../../shared/child-process/run-process'
import type { ComputeErrorDetail, ComputeProviderResponse } from '../../shared/compute-types'
import type { ComputeProviderEntry } from './provider-registry'

/**
 * Wire-level pieces of the `stdio-rpc` transport: the NDJSON JSON-RPC event
 * shape, worker options, and normalization of a JSON-RPC `result` payload into
 * the provider envelope contract. Process lifecycle lives in
 * `stdio-rpc-worker.ts`; request bookkeeping in `stdio-rpc-pending.ts`.
 */

export type ComputeStdioRpcEvent = {
  type: string
  [key: string]: unknown
}

export type StdioRpcEventListener = (event: ComputeStdioRpcEvent) => void

export type StdioRpcWorkerOptions = {
  entry: ComputeProviderEntry
  /** Manifest `idleShutdownSeconds` in ms; unset means the worker stays up until dispose. */
  idleShutdownMs?: number
  /** Per-request ceiling; long actions (`up`/`sync`/`pull`) need minutes. */
  requestTimeoutMs?: number
  spawn?: typeof spawnProcess
  onEvent?: StdioRpcEventListener
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function excerpt(text: string, bytes: number): string {
  return text.length > bytes ? `${text.slice(0, bytes)}…` : text
}

/** Normalize a JSON-RPC `result` payload into the provider envelope contract. */
export function normalizeStdioRpcResult(result: unknown): ComputeProviderResponse {
  if (!isRecord(result)) {
    return {
      ok: false,
      error: { code: 'INVALID_RESPONSE', message: 'stdio-rpc result is not an object' }
    }
  }
  if (result.ok === true) {
    return { ok: true, data: result.data }
  }
  if (result.ok === false && isRecord(result.error)) {
    const error = result.error
    const detail: ComputeErrorDetail = {
      code: typeof error.code === 'string' ? (error.code as ComputeErrorDetail['code']) : 'UPSTREAM_ERROR',
      message: typeof error.message === 'string' ? error.message : 'provider call failed'
    }
    if (typeof error.retryable === 'boolean') {
      detail.retryable = error.retryable
    }
    if (typeof error.authRequired === 'boolean') {
      detail.authRequired = error.authRequired
    }
    if (typeof error.remediation === 'string') {
      detail.remediation = error.remediation
    }
    return { ok: false, error: detail }
  }
  return {
    ok: false,
    error: { code: 'INVALID_RESPONSE', message: 'stdio-rpc result lacks an ok envelope' }
  }
}
