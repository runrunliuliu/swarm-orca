import type { ComputeProviderResponse } from '../../shared/compute-types'

/**
 * Multiplexed request table for one stdio-rpc worker: ids map to settle
 * closures that own their timeout and abort wiring, so `fulfill`/`failAll`
 * settle each request exactly once no matter which path (response, timeout,
 * abort, child death, dispose) gets there first.
 */
export class StdioRpcPendingTable {
  private readonly entries = new Map<number, (response: ComputeProviderResponse) => void>()

  get size(): number {
    return this.entries.size
  }

  register(
    id: number,
    options: {
      resolve: (response: ComputeProviderResponse) => void
      timeoutMs: number
      signal?: AbortSignal
      timeoutResponse: ComputeProviderResponse
      abortResponse: ComputeProviderResponse
    }
  ): void {
    let settled = false
    const settle = (response: ComputeProviderResponse): void => {
      if (settled) {
        return
      }
      settled = true
      this.entries.delete(id)
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      options.resolve(response)
    }
    const timer = setTimeout(() => settle(options.timeoutResponse), options.timeoutMs)
    timer.unref?.()
    const onAbort = (): void => settle(options.abortResponse)
    this.entries.set(id, settle)
    options.signal?.addEventListener('abort', onAbort, { once: true })
  }

  /** Settle one request by id; unknown or already-settled ids are ignored. */
  fulfill(id: number, response: ComputeProviderResponse): void {
    const settle = this.entries.get(id)
    if (settle) {
      this.entries.delete(id)
      settle(response)
    }
  }

  /** Settle every pending request with the same response (child death/dispose). */
  failAll(response: ComputeProviderResponse): void {
    const settles = [...this.entries.values()]
    this.entries.clear()
    for (const settle of settles) {
      settle(response)
    }
  }
}
