import { toast } from 'sonner'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import type { BotContext, BotContextAction } from '../../../../shared/bot-context'
import type { BotWorkspaceDirectories } from '../../../../shared/ui-chrome-types'
import type { BotProposal } from '../../../../shared/native-chat-bot-proposal'
import type { BotBriefing } from '../../../../shared/bot-briefing-types'
import type {
  BotAgentsResult,
  BotBriefingResult,
  BotProposalConfirmResult,
  BotStatusResult,
  BotTabActionResult
} from '../../../../shared/bot-remote'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { isPairedWebClientWindow } from '@/lib/desktop-window-chrome'
import { useAppStore } from '@/store'
import { toHostSessionTabId } from '../../runtime/web-terminal-surface-id'
import { webTerminalPlacementParentTabId } from '../../runtime/web-session-terminal-placement'
import { callRuntimeResult } from '../../web/preload-api/web-runtime-calls'
import type { CreateBotTabResult } from './bot-tab-actions'
import type { BotSessionRestartResult } from './bot-session-restart'
import type {
  BotRelayResult,
  BotRelayState,
  BotSessionRelay
} from './bot-session-relay'
import type { BotUnavailableTarget } from './bot-launch-target'

const BOT_TAB_MIRROR_WAIT_MS = 10_000
const BOT_MIRROR_POLL_MS = 150

export function isRemoteBotSession(): boolean {
  return isPairedWebClientWindow()
}

/** Translate a local BOT tab id (web surface id or agent-session id) to the
 *  canonical host parent tab id. Mirrored web tabs decode to `parent::leaf`
 *  surface ids, but every bot.* param schema only accepts the parent id. */
export function toHostBotTabId(tabId: string): string {
  if (!isPairedWebClientWindow()) {
    return tabId
  }
  return webTerminalPlacementParentTabId(toHostSessionTabId(tabId))
}

export function callHostBotMethod<T>(
  method: string,
  params: unknown,
  timeoutMs = 30_000
): Promise<T> {
  return callRuntimeResult<T>(method, params, timeoutMs)
}

export function remoteBotUnavailableTarget(detail: string): BotUnavailableTarget {
  return { kind: 'unavailable', reason: 'remote-error', detail }
}

export async function fetchHostBotStatus(): Promise<BotStatusResult> {
  return callHostBotMethod('bot.status', {})
}

export async function fetchHostBotAgents(): Promise<BotAgentsResult> {
  return callHostBotMethod('bot.agents', {})
}

export async function fetchHostBotWorkspace(
  configuredBotCwd?: string | null
): Promise<BotWorkspaceDirectories> {
  return callHostBotMethod('bot.workspace', configuredBotCwd ? { configuredBotCwd } : {})
}

export async function fetchHostBotContext(
  tabId: string,
  action: BotContextAction
): Promise<BotContext> {
  return callHostBotMethod('bot.context', { tabId: toHostBotTabId(tabId), action })
}

export async function callHostBotProposalConfirm(
  tabId: string,
  proposal: BotProposal,
  extra?: {
    agent?: TuiAgent
    repoId?: string
    model?: string
    link?: boolean
  }
): Promise<BotProposalConfirmResult> {
  return callHostBotMethod('bot.proposal.confirm', {
    tabId: toHostBotTabId(tabId),
    proposal,
    ...extra
  })
}

export async function fetchHostBotBriefing(): Promise<BotBriefingResult> {
  return callHostBotMethod('bot.briefing.get', {})
}

export async function refreshHostBotBriefing(): Promise<BotBriefing> {
  return callHostBotMethod('bot.briefing.refresh', {})
}

/**
 * BOT tabs mirrored into the web session-tabs inventory keep the host terminal
 * id inside their local surface id. Wait briefly for the mirror to land before
 * reporting the action as failed.
 */
export async function waitForMirroredBotTab(hostTabId: string): Promise<TerminalTab | null> {
  const deadline = Date.now() + BOT_TAB_MIRROR_WAIT_MS
  while (Date.now() < deadline) {
    const tab = useAppStore
      .getState()
      .tabsByWorktree[BOT_WORKTREE_ID]?.find(
        (entry) => webTerminalPlacementParentTabId(toHostSessionTabId(entry.id)) === hostTabId
      )
    if (tab) {
      return tab
    }
    await new Promise((resolve) => setTimeout(resolve, BOT_MIRROR_POLL_MS))
  }
  return null
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function remoteCreateBotTab(options?: {
  prompt?: string
  agent?: TuiAgent
  cwd?: string
}): Promise<CreateBotTabResult> {
  try {
    const result = await callHostBotMethod<{ tabId: string }>('bot.tab.create', {
      ...(options?.prompt ? { prompt: options.prompt } : {}),
      ...(options?.agent ? { agent: options.agent } : {}),
      ...(options?.cwd ? { cwd: options.cwd } : {})
    }, 20_000)
    const tab = await waitForMirroredBotTab(result.tabId)
    if (tab) {
      return { status: 'created', tab }
    }
    return {
      status: 'unavailable',
      target: remoteBotUnavailableTarget(
        'The host created the BOT tab but it has not appeared in this client yet.'
      )
    }
  } catch (error) {
    return {
      status: 'unavailable',
      target: remoteBotUnavailableTarget(errorDetail(error))
    }
  }
}

export async function remoteRestartBotTab(tabId: string): Promise<BotSessionRestartResult> {
  try {
    const result = await callHostBotMethod<BotTabActionResult>(
      'bot.tab.restart',
      { tabId: toHostBotTabId(tabId) },
      70_000
    )
    if (result.status === 'created' && result.tabId) {
      const tab = await waitForMirroredBotTab(result.tabId)
      return tab ? { status: 'restarted', tab } : { status: 'failed' }
    }
    if (result.status === 'unavailable') {
      return {
        status: 'unavailable',
        target: remoteBotUnavailableTarget(result.detail ?? 'host reported the agent unavailable')
      }
    }
    return { status: 'failed' }
  } catch {
    return { status: 'failed' }
  }
}

export async function remoteCloseBotTab(localTabId: string): Promise<void> {
  try {
    await callHostBotMethod('bot.tab.close', { tabId: toHostBotTabId(localTabId) }, 20_000)
  } catch (error) {
    toast.error(errorDetail(error))
  }
}

export async function remoteRelayBotTab(
  localTabId: string,
  options?: { agent?: TuiAgent; closeSource?: boolean }
): Promise<BotRelayResult> {
  const result = await callHostBotMethod<BotTabActionResult>(
    'bot.tab.relay',
    {
      tabId: toHostBotTabId(localTabId),
      ...(options?.agent ? { agent: options.agent } : {}),
      ...(options?.closeSource !== undefined ? { closeSource: options.closeSource } : {})
    },
    190_000
  )
  if (result.status === 'created' && result.tabId) {
    const tab = await waitForMirroredBotTab(result.tabId)
    if (!tab) {
      return { status: 'failed', reason: 'launch-failed' }
    }
    let taskId: string | null = null
    try {
      const context = await fetchHostBotContext(tab.id, { kind: 'status' })
      taskId = context.current?.taskId ?? null
    } catch {
      // Task title lookup is best-effort; the relay itself already succeeded.
    }
    return { status: 'relayed', tab, taskId, flush: 'unknown' }
  }
  if (result.status === 'task-conflict') {
    return { status: 'task-conflict', candidates: [] }
  }
  if (result.status === 'unavailable') {
    return {
      status: 'unavailable',
      target: remoteBotUnavailableTarget(result.detail ?? 'host reported the agent unavailable')
    }
  }
  return {
    status: 'failed',
    reason: result.status === 'failed' && result.reason === 'cancelled' ? 'cancelled' : 'launch-failed'
  }
}

/** Controller handed to use-bot-sessions while the host runs the relay state machine. */
export function createRemoteBotSessionRelay(
  localTabId: string,
  options: { agent?: TuiAgent; closeSource?: boolean }
): BotSessionRelay {
  const state: BotRelayState = {
    stage: 'target',
    taskId: null,
    target: null,
    flush: 'idle',
    error: null
  }
  const listeners = new Set<() => void>()
  const emit = (): void => {
    for (const listener of listeners) {
      listener()
    }
  }
  let started = false
  let cancelRequested = false

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start() {
      if (!started) {
        started = true
        if (cancelRequested) {
          state.error = 'cancelled'
          emit()
          return Promise.resolve({ status: 'failed', reason: 'cancelled' } as const)
        }
        state.stage = 'launch'
        emit()
        return remoteRelayBotTab(localTabId, options)
          .then((result) => {
            if (result.status === 'relayed') {
              state.stage = 'done'
              state.taskId = result.taskId
            } else if (result.status === 'failed') {
              state.error = result.reason
            } else {
              state.error = result.status === 'unavailable' ? 'unavailable-target' : 'task-conflict'
            }
            emit()
            return result
          })
          .catch(() => {
            state.error = 'launch-failed'
            emit()
            return { status: 'failed', reason: 'launch-failed' } as const
          })
      }
      return Promise.resolve({ status: 'failed', reason: 'launch-failed' } as const)
    },
    skipFlush() {
      // The host owns the flush wait; there is nothing local to skip.
    },
    cancel() {
      // A dispatched host relay cannot be aborted; only a pre-start cancel lands.
      if (!started) {
        cancelRequested = true
      }
    }
  }
}
