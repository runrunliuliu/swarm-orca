import type {
  ComputeActionParams,
  ComputeInvokeMethod,
  ComputeInvokeResponse
} from '../../shared/compute-types'

/**
 * Renderer surface for the compute platform. One `invoke` covers the whole
 * `compute:invoke` allowlist; the envelope (`ok`/`error.code`) is returned
 * unwrapped so callers branch on `AUTH_REQUIRED`/`SERVICE_DISABLED` as data.
 */
export type ComputeApi = {
  invoke: (
    method: ComputeInvokeMethod,
    params?: ComputeActionParams
  ) => Promise<ComputeInvokeResponse>
}
