import { ipcRenderer } from 'electron'
import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveLiveRequest,
  AutoEvolveLiveResult
} from '../../shared/auto-evolve-center-types'
import type { PreloadApi } from '../api-types'

export const autoEvolveCenterApi = {
  request: (request: AutoEvolveCenterRequest): Promise<AutoEvolveCenterResult> =>
    ipcRenderer.invoke('autoEvolveCenter:request', request),
  live: (request: AutoEvolveLiveRequest): Promise<AutoEvolveLiveResult> =>
    ipcRenderer.invoke('autoEvolveCenter:live', request)
} satisfies PreloadApi['autoEvolveCenter']
