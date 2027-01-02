import { ipcRenderer } from 'electron'
import type { TerminalPaneSplitSource } from '../../shared/feature-education-telemetry'
import type { TerminalTabCreateReply } from '../../shared/terminal-reveal-identity'
import type {
  AgentProviderSessionMetadata,
  SleepingAgentLaunchConfig
} from '../../shared/agent-session-resume'
import type { TuiAgent } from '../../shared/tui-agent'
import type {
  RuntimeMobileSessionTabMove,
  RuntimeTerminalCreateRequestPayload,
  RuntimeTerminalPresentation
} from '../../shared/runtime-types'
import type { PreloadApi } from '../api-types'

export const uiTerminalAndSessionTabsApi = {
  onCreateTerminal: (
    callback: (data: {
      requestId?: string
      worktreeId: string
      command?: string
      cwd?: string
      env?: Record<string, string>
      launchConfig?: SleepingAgentLaunchConfig
      resumeProviderSession?: AgentProviderSessionMetadata
      launchToken?: string
      launchAgent?: TuiAgent
      viewMode?: 'terminal' | 'chat'
      title?: string
      ptyId?: string
      activate?: boolean
      focus?: boolean
      presentation?: RuntimeTerminalPresentation
      surfaceOwner?: false
      tabId?: string
      leafId?: string
      splitFromLeafId?: string
      splitDirection?: 'horizontal' | 'vertical'
      splitTelemetrySource?: TerminalPaneSplitSource
    }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: {
        requestId?: string
        worktreeId: string
        command?: string
        cwd?: string
        env?: Record<string, string>
        launchConfig?: SleepingAgentLaunchConfig
        resumeProviderSession?: AgentProviderSessionMetadata
        launchToken?: string
        launchAgent?: TuiAgent
        viewMode?: 'terminal' | 'chat'
        title?: string
        ptyId?: string
        activate?: boolean
        focus?: boolean
        presentation?: RuntimeTerminalPresentation
        surfaceOwner?: false
        tabId?: string
        leafId?: string
        splitFromLeafId?: string
        splitDirection?: 'horizontal' | 'vertical'
        splitTelemetrySource?: TerminalPaneSplitSource
      }
    ) => callback(data)
    ipcRenderer.on('ui:createTerminal', listener)
    return () => ipcRenderer.removeListener('ui:createTerminal', listener)
  },
  onRequestTerminalCreate: (
    callback: (data: RuntimeTerminalCreateRequestPayload) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: RuntimeTerminalCreateRequestPayload
    ) => callback(data)
    ipcRenderer.on('terminal:requestTabCreate', listener)
    return () => ipcRenderer.removeListener('terminal:requestTabCreate', listener)
  },
  onRequestTerminalTabMount: (
    callback: (data: { worktreeId: string; tabId?: string; ptyId?: string }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { worktreeId: string; tabId?: string; ptyId?: string }
    ) => callback(data)
    ipcRenderer.on('terminal:requestTabMount', listener)
    return () => ipcRenderer.removeListener('terminal:requestTabMount', listener)
  },
  replyTerminalCreate: (reply: TerminalTabCreateReply): void => {
    ipcRenderer.send('terminal:tabCreateReply', reply)
  },
  onSplitTerminal: (
    callback: (data: {
      tabId: string
      paneRuntimeId: number
      direction: 'horizontal' | 'vertical'
      command?: string
      worktreeId?: string
      sourceLeafId?: string
      telemetrySource?: TerminalPaneSplitSource
      newLeafId?: string
    }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: {
        tabId: string
        paneRuntimeId: number
        direction: 'horizontal' | 'vertical'
        command?: string
        worktreeId?: string
        sourceLeafId?: string
        telemetrySource?: TerminalPaneSplitSource
        newLeafId?: string
      }
    ) => callback(data)
    ipcRenderer.on('ui:splitTerminal', listener)
    return () => ipcRenderer.removeListener('ui:splitTerminal', listener)
  },
  onRenameTerminal: (
    callback: (data: { tabId: string; title: string | null }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { tabId: string; title: string | null }
    ) => callback(data)
    ipcRenderer.on('ui:renameTerminal', listener)
    return () => ipcRenderer.removeListener('ui:renameTerminal', listener)
  },
  onFocusTerminal: (
    callback: (data: {
      tabId: string
      worktreeId: string
      leafId?: string | null
      ackPaneKeyOnSuccess?: string
      flashFocusedPane?: boolean
      scrollToBottomIfOutputSinceLastView?: boolean
    }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: {
        tabId: string
        worktreeId: string
        leafId?: string | null
        ackPaneKeyOnSuccess?: string
        flashFocusedPane?: boolean
        scrollToBottomIfOutputSinceLastView?: boolean
      }
    ) => callback(data)
    ipcRenderer.on('ui:focusTerminal', listener)
    return () => ipcRenderer.removeListener('ui:focusTerminal', listener)
  },
  onFocusEditorTab: (
    callback: (data: {
      tabId: string
      worktreeId: string
      /** The user clicked a notification, so revealing the tab is navigation and not a courtesy. */
      userInitiated?: boolean
    }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { tabId: string; worktreeId: string; userInitiated?: boolean }
    ) => callback(data)
    ipcRenderer.on('ui:focusEditorTab', listener)
    return () => ipcRenderer.removeListener('ui:focusEditorTab', listener)
  },
  onCloseSessionTab: (
    callback: (data: { tabId: string; worktreeId: string }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { tabId: string; worktreeId: string }
    ) => callback(data)
    ipcRenderer.on('ui:closeSessionTab', listener)
    return () => ipcRenderer.removeListener('ui:closeSessionTab', listener)
  },
  onSessionTabCloseRequest: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, request: Parameters<typeof callback>[0]) =>
      callback(request)
    ipcRenderer.on('ui:sessionTabCloseRequest', listener)
    return () => ipcRenderer.removeListener('ui:sessionTabCloseRequest', listener)
  },
  respondSessionTabClose: (response) => {
    ipcRenderer.send('ui:sessionTabCloseResponse', response)
  },
  onMoveSessionTab: (
    callback: (data: { worktreeId: string } & RuntimeMobileSessionTabMove) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { worktreeId: string } & RuntimeMobileSessionTabMove
    ) => callback(data)
    ipcRenderer.on('ui:moveSessionTab', listener)
    return () => ipcRenderer.removeListener('ui:moveSessionTab', listener)
  },
  onOpenFileFromMobile: (
    callback: (data: {
      worktreeId: string
      filePath: string
      relativePath: string
      runtimeEnvironmentId?: string
    }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: {
        worktreeId: string
        filePath: string
        relativePath: string
        runtimeEnvironmentId?: string
      }
    ) => callback(data)
    ipcRenderer.on('ui:openFileFromMobile', listener)
    return () => ipcRenderer.removeListener('ui:openFileFromMobile', listener)
  },
  onRequestBotTabCreate: (
    callback: (data: {
      requestId: string
      prompt?: string
      agent?: TuiAgent
      cwd?: string
    }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { requestId: string; prompt?: string; agent?: TuiAgent; cwd?: string }
    ) => callback(data)
    ipcRenderer.on('bot:requestTabCreate', listener)
    return () => ipcRenderer.removeListener('bot:requestTabCreate', listener)
  },
  replyBotTabCreate: (reply: { requestId: string; tabId?: string; error?: string }): void => {
    ipcRenderer.send('bot:tabCreateReply', reply)
  },
  onRequestBotTabRestart: (
    callback: (data: { requestId: string; tabId: string }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { requestId: string; tabId: string }
    ) => callback(data)
    ipcRenderer.on('bot:requestTabRestart', listener)
    return () => ipcRenderer.removeListener('bot:requestTabRestart', listener)
  },
  replyBotTabRestart: (reply: {
    requestId: string
    status?: string
    tabId?: string
    detail?: string
    reason?: string
    error?: string
  }): void => {
    ipcRenderer.send('bot:tabRestartReply', reply)
  },
  onRequestBotTabRelay: (
    callback: (data: {
      requestId: string
      tabId: string
      agent?: TuiAgent
      closeSource?: boolean
    }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { requestId: string; tabId: string; agent?: TuiAgent; closeSource?: boolean }
    ) => callback(data)
    ipcRenderer.on('bot:requestTabRelay', listener)
    return () => ipcRenderer.removeListener('bot:requestTabRelay', listener)
  },
  replyBotTabRelay: (reply: {
    requestId: string
    status?: string
    tabId?: string
    detail?: string
    reason?: string
    error?: string
  }): void => {
    ipcRenderer.send('bot:tabRelayReply', reply)
  },
  onRequestBotTabClose: (
    callback: (data: { requestId: string; tabId: string }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { requestId: string; tabId: string }
    ) => callback(data)
    ipcRenderer.on('bot:requestTabClose', listener)
    return () => ipcRenderer.removeListener('bot:requestTabClose', listener)
  },
  replyBotTabClose: (reply: {
    requestId: string
    status?: string
    tabId?: string
    detail?: string
    reason?: string
    error?: string
  }): void => {
    ipcRenderer.send('bot:tabCloseReply', reply)
  }
} satisfies Partial<PreloadApi['ui']>
