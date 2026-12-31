import { ipcMain } from 'electron'
import { ComputeServiceError } from '../compute/compute-service'
import { getSharedComputeService } from '../compute/compute-service-instance'
import { parseOwnershipGuardrails } from '../compute/compute-ownership-schema'
import {
  COMPUTE_INVOKE_ACTION_METHODS,
  type ComputeActionParams,
  type ComputeInvokeMethod,
  type ComputeInvokeRequest,
  type ComputeInvokeResponse
} from '../../shared/compute-types'

export const COMPUTE_INVOKE_CHANNEL = 'compute:invoke'

const COMPUTE_INVOKE_METHOD_SET: ReadonlySet<string> = new Set<ComputeInvokeMethod>([
  ...COMPUTE_INVOKE_ACTION_METHODS,
  'providers',
  'ownership',
  'guardrails.get',
  'guardrails.set'
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRequest(value: unknown): ComputeInvokeRequest {
  if (!isRecord(value) || typeof value.method !== 'string') {
    throw new ComputeServiceError({
      code: 'INVALID_RESPONSE',
      message: 'compute:invoke requires { method, params? }'
    })
  }
  if (!COMPUTE_INVOKE_METHOD_SET.has(value.method)) {
    throw new ComputeServiceError({
      code: 'ACTION_NOT_SUPPORTED',
      message: `compute method '${value.method}' is not exposed over IPC`
    })
  }
  const params = value.params
  if (params !== undefined && !isRecord(params)) {
    throw new ComputeServiceError({
      code: 'INVALID_RESPONSE',
      message: 'compute:invoke params must be an object'
    })
  }
  return { method: value.method as ComputeInvokeMethod, params: params as ComputeActionParams }
}

async function dispatch(
  method: ComputeInvokeMethod,
  params: ComputeActionParams
): Promise<unknown> {
  const service = getSharedComputeService()
  if (method === 'providers') {
    return service.providers()
  }
  if (method === 'ownership') {
    return service.ownership()
  }
  if (method === 'guardrails.get') {
    return service.getGuardrails() ?? null
  }
  if (method === 'guardrails.set') {
    const guardrails = parseOwnershipGuardrails(params)
    if (!guardrails) {
      throw new ComputeServiceError({
        code: 'INVALID_RESPONSE',
        message: 'guardrails.set params are not a valid ComputeGuardrails object'
      })
    }
    service.setGuardrails(guardrails)
    return service.getGuardrails() ?? null
  }
  return service[method](params)
}

/**
 * Renderer-facing compute surface: one channel, an explicit method allowlist
 * matching the runtime RPC surface, and envelope results so
 * `authRequired`/`SERVICE_DISABLED` reach the UI as data instead of a
 * rejected invoke.
 */
export function registerComputeHandlers(): void {
  ipcMain.handle(COMPUTE_INVOKE_CHANNEL, async (_event, request: unknown) => {
    try {
      const { method, params } = parseRequest(request)
      const result = await dispatch(method, params ?? {})
      const response: ComputeInvokeResponse = { ok: true, result }
      return response
    } catch (error) {
      if (error instanceof ComputeServiceError) {
        const response: ComputeInvokeResponse = {
          ok: false,
          error: {
            code: error.detail.code,
            message: error.detail.message,
            remediation: error.detail.remediation,
            authRequired: error.detail.authRequired
          }
        }
        return response
      }
      const response: ComputeInvokeResponse = {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: error instanceof Error ? error.message : String(error)
        }
      }
      return response
    }
  })
}
