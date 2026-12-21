import { ipcRenderer } from 'electron'
import type {
  AutoEvolveAttentionState,
  AutoEvolveAttentionTarget,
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
    ipcRenderer.invoke('autoEvolveCenter:live', request),
  getAttentionState: (): Promise<AutoEvolveAttentionState> =>
    ipcRenderer.invoke('autoEvolveCenter:attentionState'),
  snoozeAttention: (key: string, delayMs: number): Promise<AutoEvolveAttentionState> =>
    ipcRenderer.invoke('autoEvolveCenter:attentionSnooze', key, delayMs),
  dismissAttention: (key: string): Promise<AutoEvolveAttentionState> =>
    ipcRenderer.invoke('autoEvolveCenter:attentionDismiss', key),
  onAttentionUpdated: (listener: (state: AutoEvolveAttentionState) => void): (() => void) => {
    const handler = (_event: unknown, state: AutoEvolveAttentionState): void => listener(state)
    ipcRenderer.on('autoEvolveCenter:attentionUpdated', handler)
    return () => ipcRenderer.removeListener('autoEvolveCenter:attentionUpdated', handler)
  },
  onNavigate: (listener: (target: AutoEvolveAttentionTarget) => void): (() => void) => {
    const handler = (_event: unknown, target: AutoEvolveAttentionTarget): void => listener(target)
    ipcRenderer.on('autoEvolveCenter:navigate', handler)
    return () => ipcRenderer.removeListener('autoEvolveCenter:navigate', handler)
  }
} satisfies PreloadApi['autoEvolveCenter']
