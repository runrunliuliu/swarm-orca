import type { PreloadApi } from '../../../../preload/api-types'
import type { BotContext, BotContextAction } from '../../../../shared/bot-context'
import type { BotBriefingChangedEvent } from '../../../../shared/bot-briefing-types'
import type { BotEventFrame } from '../../../../shared/bot-remote'
import type { RuntimeRpcResponse } from '../../../../shared/runtime-rpc-envelope'
import { sanitizeWebRuntimeWorkspaceSession } from '../web-workspace-session'
import { sessionStorageKeyForHost } from './web-workspace-session-api'
import { mergeWebUIState } from './web-preference-normalization'
import { readLocalWebUIState } from './web-preferences-store'
import { UI_STORAGE_KEY, writeJson } from './web-storage'
import { toHostSessionTabId, toWebTerminalSurfaceTabId } from '../../runtime/web-terminal-surface-id'
import { webTerminalPlacementParentTabId } from '../../runtime/web-session-terminal-placement'
import { useAppStore } from '@/store'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { callRuntimeResult } from './web-runtime-calls'
import {
  getClientForEnvironment,
  manuallyDisconnectedEnvironmentIds,
  requireActiveEnvironment
} from './web-runtime-session'

const botContextListeners = new Set<(event: { tabId: string }) => void>()
const botBriefingListeners = new Set<(event: BotBriefingChangedEvent) => void>()
let botEventsSubscription: { unsubscribe: () => void } | null = null
let botEventsStarting = false

function dispatchBotEventFrame(frame: BotEventFrame): void {
  if (frame.type === 'end') {
    // The host closed the stream; clear the handle so the next listener
    // registration re-subscribes instead of writing into a dead stream.
    botEventsSubscription = null
    return
  }
  if (frame.type === 'bot-context-changed') {
    // The host event names the parent BOT tab; mirrored leaves live under
    // `parent::leaf` surface ids, so fan the change out to every local tab
    // whose decoded host parent matches.
    const mirrored = (useAppStore.getState().tabsByWorktree[BOT_WORKTREE_ID] ?? []).filter(
      (tab) =>
        webTerminalPlacementParentTabId(toHostSessionTabId(tab.id)) === frame.tabId
    )
    const localTabIds =
      mirrored.length > 0 ? mirrored.map((tab) => tab.id) : [toWebTerminalSurfaceTabId(frame.tabId)]
    for (const localTabId of localTabIds) {
      for (const listener of botContextListeners) {
        listener({ tabId: localTabId })
      }
    }
  } else if (frame.type === 'bot-briefing-changed') {
    for (const listener of botBriefingListeners) {
      listener({ generatedAt: frame.generatedAt, date: frame.date })
    }
  }
}

function ensureBotEventsSubscription(): void {
  if (botEventsSubscription !== null || botEventsStarting) {
    return
  }
  if (botContextListeners.size === 0 && botBriefingListeners.size === 0) {
    return
  }
  botEventsStarting = true
  const environment = requireActiveEnvironment()
  void getClientForEnvironment(environment)
    .subscribe('bot.events.subscribe', {}, {
      onResponse: (response: RuntimeRpcResponse<unknown>) => {
        if (!response.ok) {
          botEventsSubscription = null
          return
        }
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bot.events.subscribe frames are produced by the host's BotEventFrame union; the subscribe reply carries no narrower type.
        dispatchBotEventFrame(response.result as BotEventFrame)
      }
    })
    .then((subscription) => {
      botEventsStarting = false
      if (manuallyDisconnectedEnvironmentIds.has(environment.id)) {
        subscription.unsubscribe()
        return
      }
      botEventsSubscription = subscription
    })
    .catch(() => {
      botEventsStarting = false
    })
}

export function createWebAppApi(): Partial<PreloadApi> {
  return {
    app: {
      // The web shell has no packaged version of its own; it used to read this from the desktop
      // updater bridge, which no longer exists.
      getVersion: () => Promise.resolve('web'),
      getIdentity: () =>
        Promise.resolve({
          name: 'Orca',
          isDev: false,
          devLabel: null,
          devBranch: null,
          devWorktreeName: null,
          devRepoRoot: null,
          dockBadgeLabel: null
        }),
      getFeatureWallAssetBaseUrl: () => Promise.resolve('/'),
      relaunch: () => Promise.resolve(window.location.reload()),
      restart: () => Promise.resolve(window.location.reload()),
      reload: () => Promise.resolve(window.location.reload()),
      stageBeforeUnloadSync: ({ sessions, ui }) => {
        // Why: beforeunload cannot await the paired runtime, so the web adapter
        // guarantees immediate browser-local durability for the final snapshot.
        for (const { state, hostId } of sessions) {
          writeJson(sessionStorageKeyForHost(hostId), sanitizeWebRuntimeWorkspaceSession(state))
        }
        writeJson(UI_STORAGE_KEY, mergeWebUIState(readLocalWebUIState(), ui))
      },
      // Staging already wrote through to browser storage, so there is nothing left to join.
      awaitBeforeUnloadCheckpoint: () => Promise.resolve(),
      awaitFirstWindowStartupServices: () => Promise.resolve(),
      awaitGitEnvironmentStartupBarrier: () => Promise.resolve(),
      prepareTerminalStartupRestoration: () => Promise.resolve(),
      recoverLegacyWorkerTerminalsForRendererStartup: () => Promise.resolve(),
      startupDiagnostic: () => Promise.resolve(),
      getKeyboardInputSourceId: () => Promise.resolve(null),
      // The web client cannot inspect local Mission Control shortcuts.
      getMacCapturedDigitRowChords: () => Promise.resolve([]),
      getKeyboardLayoutSnapshot: () => Promise.resolve(null),
      onKeyboardLayoutChanged: () => () => undefined,
      setUnreadDockBadgeCount: () => Promise.resolve(),
      getFloatingTerminalCwd: () => Promise.resolve(''),
      getFloatingMarkdownDirectory: () => Promise.resolve(''),
      getBotWorkspaceDirectories: (configuredBotCwd?: string | null) =>
        callRuntimeResult('bot.workspace', configuredBotCwd ? { configuredBotCwd } : {}),
      botContext: (tabId: string, action: BotContextAction): Promise<BotContext> =>
        callRuntimeResult('bot.context', {
          tabId: webTerminalPlacementParentTabId(toHostSessionTabId(tabId)),
          action
        }),
      onBotContextChanged: (callback: (event: { tabId: string }) => void) => {
        botContextListeners.add(callback)
        ensureBotEventsSubscription()
        return () => {
          botContextListeners.delete(callback)
        }
      },
      getBotBriefing: () => callRuntimeResult('bot.briefing.get', {}),
      refreshBotBriefing: () => callRuntimeResult('bot.briefing.refresh', {}),
      onBotBriefingChanged: (callback: (event: BotBriefingChangedEvent) => void) => {
        botBriefingListeners.add(callback)
        ensureBotEventsSubscription()
        return () => {
          botBriefingListeners.delete(callback)
        }
      },
      // Browser fallback has no app-owned data dir; reject rather than resolve '' so no draft can claim a scratch path.
      getTaskDraftDirectory: () =>
        Promise.reject(
          new Error('Task draft directories are unavailable in the browser fallback.')
        ),
      pickFloatingMarkdownDocument: () => Promise.resolve(null),
      pickFloatingWorkspaceDirectory: () => Promise.resolve(null),
      // Browser fallback has no app-owned userData dir; reject so the sentinel can't claim sensitive evidence was persisted.
      writeTerminalRenderDesyncEvidence: () =>
        Promise.reject(
          new Error('Terminal render evidence is unavailable in the browser fallback.')
        )
    }
  }
}
