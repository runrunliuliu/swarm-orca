import { ipcRenderer } from 'electron'
import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult
} from '../../shared/auto-evolve-center-types'
import type { PreloadApi } from '../api-types'

export const autoEvolveCenterApi = {
  request: (request: AutoEvolveCenterRequest): Promise<AutoEvolveCenterResult> =>
    ipcRenderer.invoke('autoEvolveCenter:request', request)
} satisfies PreloadApi['autoEvolveCenter']
