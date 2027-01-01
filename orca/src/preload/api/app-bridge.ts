import { ipcRenderer } from 'electron'
import {
  BOT_CONTEXT_CHANGED_CHANNEL,
  type BotContext,
  type BotContextAction
} from '../../shared/bot-context'
import {
  BOT_BRIEFING_CHANGED_CHANNEL,
  type BotBriefing,
  type BotBriefingChangedEvent
} from '../../shared/bot-briefing-types'
import type { AppIdentity } from '../../shared/app-identity'
import type { BotWorkspaceDirectories, FloatingTerminalCwdRequest } from '../../shared/ui-chrome-types'
import type { MacCapturedDigitRowChord } from '../../shared/macos-symbolic-hotkeys'
import type { MarkdownDocument } from '../../shared/filesystem-entry-types'
import type { WriteTerminalRenderDesyncEvidenceArgs } from '../../shared/terminal-render-desync-evidence'
import {
  KEYBOARD_LAYOUT_CHANGED_CHANNEL,
  type KeyboardLayoutChangeEvent
} from '../../shared/keyboard-layout-events'
import { prepareAndInvokeAppRestart } from '../renderer-restart-wiring'
import { awaitBeforeUnloadCheckpoint, startupDiagnosticsEnabled } from '../preload-runtime-support'
import type { PreloadApi } from '../api-types'

export const appApi = {
  getIdentity: (): Promise<AppIdentity> => ipcRenderer.invoke('app:getIdentity'),
  getVersion: (): Promise<string> => ipcRenderer.invoke('app:getVersion'),
  getFeatureWallAssetBaseUrl: (): Promise<string> =>
    ipcRenderer.invoke('app:getFeatureWallAssetBaseUrl'),
  relaunch: (): Promise<void> =>
    prepareAndInvokeAppRestart(
      window,
      () => ipcRenderer.invoke('app:relaunch'),
      awaitBeforeUnloadCheckpoint
    ),
  restart: (): Promise<void> =>
    prepareAndInvokeAppRestart(
      window,
      () => ipcRenderer.invoke('app:restart'),
      awaitBeforeUnloadCheckpoint
    ),
  reload: (): Promise<void> =>
    prepareAndInvokeAppRestart(
      window,
      () => ipcRenderer.invoke('app:reload'),
      awaitBeforeUnloadCheckpoint
    ),
  stageBeforeUnloadSync: (args: Parameters<PreloadApi['app']['stageBeforeUnloadSync']>[0]) => {
    const result = ipcRenderer.sendSync('app:stage-before-unload-sync', args) as { ok?: unknown }
    if (result?.ok !== true) {
      throw new Error('Failed to stage renderer state before unload.')
    }
  },
  awaitBeforeUnloadCheckpoint: () => awaitBeforeUnloadCheckpoint(),
  awaitFirstWindowStartupServices: (): Promise<void> =>
    ipcRenderer.invoke('app:awaitFirstWindowStartupServices'),
  awaitGitEnvironmentStartupBarrier: (): Promise<void> =>
    ipcRenderer.invoke('app:awaitGitEnvironmentStartupBarrier'),
  prepareTerminalStartupRestoration: (): Promise<void> =>
    ipcRenderer.invoke('app:prepareTerminalStartupRestoration'),
  recoverLegacyWorkerTerminalsForRendererStartup: (): Promise<void> =>
    ipcRenderer.invoke('app:recoverLegacyWorkerTerminalsForRendererStartup'),
  startupDiagnostic: (event: string, details?: Record<string, unknown>): Promise<void> =>
    startupDiagnosticsEnabled
      ? ipcRenderer.invoke('app:startupDiagnostic', event, details)
      : Promise.resolve(),
  getKeyboardInputSourceId: (): Promise<string | null> =>
    ipcRenderer.invoke('app:getKeyboardInputSourceId'),
  getMacCapturedDigitRowChords: (): Promise<MacCapturedDigitRowChord[]> =>
    ipcRenderer.invoke('app:getMacCapturedDigitRowChords'),
  getKeyboardLayoutSnapshot: () => ipcRenderer.invoke('app:getKeyboardLayoutSnapshot'),
  onKeyboardLayoutChanged: (callback: (event: KeyboardLayoutChangeEvent) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, event: KeyboardLayoutChangeEvent): void =>
      callback(event)
    ipcRenderer.on(KEYBOARD_LAYOUT_CHANGED_CHANNEL, listener)
    return () => ipcRenderer.removeListener(KEYBOARD_LAYOUT_CHANGED_CHANNEL, listener)
  },
  setUnreadDockBadgeCount: (count: number): Promise<void> =>
    ipcRenderer.invoke('app:setUnreadDockBadgeCount', count),
  getFloatingTerminalCwd: (args?: FloatingTerminalCwdRequest): Promise<string> =>
    ipcRenderer.invoke('app:getFloatingTerminalCwd', args),
  getFloatingMarkdownDirectory: (): Promise<string> =>
    ipcRenderer.invoke('app:getFloatingMarkdownDirectory'),
  botContext: (tabId: string, action: BotContextAction): Promise<BotContext> =>
    ipcRenderer.invoke('app:botContext', tabId, action),
  onBotContextChanged: (callback: (event: { tabId: string }) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: { tabId: string }): void =>
      callback(payload)
    ipcRenderer.on(BOT_CONTEXT_CHANGED_CHANNEL, listener)
    return () => ipcRenderer.removeListener(BOT_CONTEXT_CHANGED_CHANNEL, listener)
  },
  getBotWorkspaceDirectories: (configuredBotCwd?: string | null): Promise<BotWorkspaceDirectories> =>
    ipcRenderer.invoke('app:getBotWorkspaceDirectories', configuredBotCwd),
  getBotBriefing: (): Promise<BotBriefing | null> => ipcRenderer.invoke('app:botBriefingGet'),
  refreshBotBriefing: (): Promise<BotBriefing> => ipcRenderer.invoke('app:botBriefingRefresh'),
  onBotBriefingChanged: (callback: (event: BotBriefingChangedEvent) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: BotBriefingChangedEvent): void =>
      callback(payload)
    ipcRenderer.on(BOT_BRIEFING_CHANGED_CHANNEL, listener)
    return () => ipcRenderer.removeListener(BOT_BRIEFING_CHANGED_CHANNEL, listener)
  },
  getTaskDraftDirectory: (args: { draftKey: string }): Promise<string> =>
    ipcRenderer.invoke('app:getTaskDraftDirectory', args),
  pickFloatingMarkdownDocument: (): Promise<MarkdownDocument | null> =>
    ipcRenderer.invoke('app:pickFloatingMarkdownDocument'),
  pickFloatingWorkspaceDirectory: (): Promise<string | null> =>
    ipcRenderer.invoke('app:pickFloatingWorkspaceDirectory'),
  writeTerminalRenderDesyncEvidence: (args: WriteTerminalRenderDesyncEvidenceArgs) =>
    ipcRenderer.invoke('terminal:writeRenderDesyncEvidence', args)
} satisfies PreloadApi['app']
