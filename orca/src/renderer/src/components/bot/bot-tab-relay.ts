import type { TuiAgent } from '../../../../shared/tui-agent'
import { useAppStore } from '@/store'
import { resolveTerminalTabActivityStatus } from '../tab-bar/terminal-tab-activity-status'
import { pasteTerminalText } from '../terminal-pane/terminal-bracketed-paste'
import { captureBotTabSnapshot } from './bot-tab-launch-info'
import {
  isBotTabRunning,
  launchResolvedBotTarget,
  resolveBotDirectoriesAndContext,
  selectBotTabs,
  stopBotTab
} from './bot-tab-actions'
import {
  releaseBotLaunchReservation,
  resolveBotAgentLaunchTarget,
  resolveBotLaunchTarget
} from './bot-launch-target'
import {
  botRelayFlushInstruction,
  createBotSessionRelay,
  type BotSessionRelay
} from './bot-session-relay'
import { resolveBotTaskTitle } from './bot-tab-title'
import { botTerminal, terminalExcerpt as botTerminalExcerpt } from './use-bot-memory'
import { createRemoteBotSessionRelay, isRemoteBotSession } from './bot-remote-client'

/** Polls the bound task's memory revision (plus change broadcasts for prompt
 *  re-checks) until it moves past baseline, the deadline hits, or the signal
 *  aborts. Agent-side CONTEXT.md writes bypass the mutating-kind broadcast, so
 *  the interval poll is the load-bearing path. */
async function waitForBotMemoryRevision(
  tabId: string,
  baselineRevision: string | null,
  timeoutMs: number,
  signal: AbortSignal
): Promise<'updated' | 'timeout'> {
  const request = window.api?.app?.botContext
  if (!request) {
    return 'timeout'
  }
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs
    let settled = false
    let checking = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = window.api?.app?.onBotContextChanged?.((event) => {
      if (event.tabId === tabId) {
        void tick()
      }
    })
    const finish = (result: 'updated' | 'timeout'): void => {
      if (settled) {
        return
      }
      settled = true
      if (timer) {
        clearTimeout(timer)
      }
      unsubscribe?.()
      resolve(result)
    }
    const tick = async (): Promise<void> => {
      if (settled || checking) {
        return
      }
      if (signal.aborted || Date.now() >= deadline) {
        finish('timeout')
        return
      }
      checking = true
      try {
        const context = await request(tabId, { kind: 'status' })
        if (context.revision !== null && context.revision !== baselineRevision) {
          finish('updated')
          return
        }
      } catch {
        // A failed status read is not evidence of a flush; keep polling.
      } finally {
        checking = false
      }
      if (!settled) {
        timer = setTimeout(() => void tick(), 1000)
      }
    }
    signal.addEventListener('abort', () => finish('timeout'), { once: true })
    void tick()
  })
}

/**
 * Flush & Relay entry point: hands the cancellable state machine in
 * bot-session-relay.ts the live BOT dependencies. The source tab is never
 * stopped by the machine itself; `closeSource` only applies after a successful
 * relay launch.
 */
export function relayBotTab(
  tabId: string,
  options?: { agent?: TuiAgent; closeSource?: boolean }
): BotSessionRelay {
  if (isRemoteBotSession()) {
    // The host renderer owns the flush/relay state machine; the web client
    // only relays the RPC and mirrors the resulting tab.
    return createRemoteBotSessionRelay(tabId, options ?? {})
  }
  const state = useAppStore.getState()
  const tab = selectBotTabs(state).find((entry) => entry.id === tabId)
  // Never freeze a "Terminal N" placeholder into the new task's title; prefer
  // the tab's dynamic title, then a title mined from the conversation.
  const title = resolveBotTaskTitle({
    tab,
    generatedTitlesEnabled: state.settings?.tabAutoGenerateTitle === true,
    conversation: botTerminalExcerpt(tabId) || undefined
  })
  return createBotSessionRelay({
    tabId,
    tab,
    title,
    agent: options?.agent,
    deps: {
      resolveTarget: async (agent) => {
        const context = await resolveBotDirectoriesAndContext()
        return agent
          ? resolveBotAgentLaunchTarget({
              agent,
              detectedAgents: context.detectedAgents,
              disabledTuiAgents: context.disabledTuiAgents
            })
          : resolveBotLaunchTarget({
              defaultTuiAgent: context.defaultTuiAgent,
              detectedAgents: context.detectedAgents,
              disabledTuiAgents: context.disabledTuiAgents
            })
      },
      readBinding: async (id) => {
        const context = await window.api?.app?.botContext?.(id, { kind: 'status' })
        return {
          taskId: context?.current?.taskId ?? null,
          revision: context?.revision ?? null
        }
      },
      ensureTask: async ({ tabId: id, title: taskTitle, conversation }) => {
        const request = window.api?.app?.botContext
        if (!request) {
          throw new Error('BOT context unavailable')
        }
        const created = await request(id, {
          kind: 'create',
          title: taskTitle,
          ...(conversation ? { conversation } : {})
        })
        const candidates = created.duplicateCandidates ?? []
        if (candidates.length > 0) {
          return { status: 'duplicates', candidates }
        }
        const taskId = created.current?.taskId
        if (!taskId) {
          throw new Error('BOT task binding failed')
        }
        return { status: 'bound', taskId }
      },
      sourceFlushable: (id) => {
        const current = useAppStore.getState()
        const tabEntry = selectBotTabs(current).find((entry) => entry.id === id)
        if (!tabEntry || !isBotTabRunning(current, id) || !botTerminal(id)) {
          return false
        }
        const status = resolveTerminalTabActivityStatus({
          tab: tabEntry,
          agentStatusByPaneKey: current.agentStatusByPaneKey,
          agentStatusEpoch: current.agentStatusEpoch,
          runtimePaneTitlesByTabId: current.runtimePaneTitlesByTabId,
          ptyIdsByTabId: current.ptyIdsByTabId,
          terminalLayout: current.terminalLayoutsByTabId[id]
        })
        // A permission-blocked or crashed agent cannot run the flush turn;
        // degrade to the terminal snapshot instead of typing into it.
        return status !== 'permission' && status !== 'failed' && status !== 'interrupted'
      },
      sendFlushInstruction: ({ tabId: id, taskId }) => {
        const terminal = botTerminal(id)
        if (!terminal) {
          return
        }
        pasteTerminalText(terminal, botRelayFlushInstruction(taskId))
        terminal.input('\r')
      },
      waitForMemoryUpdate: ({ tabId: id, baselineRevision, timeoutMs, signal }) =>
        waitForBotMemoryRevision(id, baselineRevision, timeoutMs, signal),
      terminalExcerpt: (id) => botTerminalExcerpt(id),
      snapshot: async (snapshotTab) => {
        await window.api?.app?.botContext?.(tabId, { kind: 'snapshot' })
        if (snapshotTab) {
          captureBotTabSnapshot(snapshotTab)
        }
      },
      launch: async ({ target, taskId, prompt }) => {
        const context = await resolveBotDirectoriesAndContext()
        return launchResolvedBotTarget(target, {
          cwd: context.cwd,
          taskId,
          ...(prompt ? { prompt } : {})
        })
      },
      releaseTarget: (target) => releaseBotLaunchReservation(target),
      ...(options?.closeSource
        ? { closeSource: true, stopSource: (id: string) => stopBotTab(id) }
        : {})
    }
  })
}
