import { ipcRenderer } from 'electron'
import type {
  ComputeActionParams,
  ComputeInvokeMethod,
  ComputeInvokeResponse
} from '../../shared/compute-types'
import type { ComputeApi } from './compute-api'

export const computeApi = {
  invoke: (
    method: ComputeInvokeMethod,
    params?: ComputeActionParams
  ): Promise<ComputeInvokeResponse> => ipcRenderer.invoke('compute:invoke', { method, params })
} satisfies ComputeApi
