import type { AppState } from '@/store/types'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import {
  hasUnreadAgentCompletionForTerminalTab,
  resolveTerminalTabActivityStatus
} from '../tab-bar/terminal-tab-activity-status'

export type BotTabLifecycle = {
  view: 'mounted' | 'hidden'
  pty: 'spawning' | 'alive' | 'exited'
  agent: 'starting' | 'ready' | 'exited'
  work: 'idle' | 'working' | 'waiting' | 'done' | 'failed' | 'interrupted'
  unread: boolean
}

type BotLifecycleState = Pick<
  AppState,
  | 'ptyIdsByTabId'
  | 'terminalLayoutsByTabId'
  | 'pendingStartupByTabId'
  | 'agentStatusByPaneKey'
  | 'agentStatusEpoch'
  | 'unreadAgentCompletionPanes'
  | 'runtimePaneTitlesByTabId'
>

function tabHasPty(state: BotLifecycleState, tabId: string): boolean {
  if ((state.ptyIdsByTabId[tabId]?.length ?? 0) > 0) {
    return true
  }
  const layout = state.terminalLayoutsByTabId[tabId]
  return Object.values(layout?.ptyIdsByLeafId ?? {}).some((ptyId) => Boolean(ptyId))
}

export function describeBotTabLifecycle(args: {
  tab: Pick<TerminalTab, 'id' | 'title' | 'launchAgent' | 'mirroredPaneTitlesByLeafId'>
  state: BotLifecycleState
  viewMounted: boolean
}): BotTabLifecycle {
  const { tab, state, viewMounted } = args
  const pending = state.pendingStartupByTabId[tab.id] !== undefined
  const alive = tabHasPty(state, tab.id)
  const pty: BotTabLifecycle['pty'] = alive ? 'alive' : pending ? 'spawning' : 'exited'
  const agent: BotTabLifecycle['agent'] = !tab.launchAgent
    ? 'exited'
    : pty === 'exited'
      ? 'exited'
      : pending
        ? 'starting'
        : 'ready'
  const status = resolveTerminalTabActivityStatus({
    tab,
    agentStatusByPaneKey: state.agentStatusByPaneKey,
    agentStatusEpoch: state.agentStatusEpoch,
    runtimePaneTitlesByTabId: state.runtimePaneTitlesByTabId,
    ptyIdsByTabId: state.ptyIdsByTabId,
    terminalLayout: state.terminalLayoutsByTabId[tab.id]
  })
  const unread = hasUnreadAgentCompletionForTerminalTab(
    state.unreadAgentCompletionPanes,
    tab.id
  )
  let work: BotTabLifecycle['work'] = 'idle'
  if (status === 'permission') {
    work = 'waiting'
  } else if (status === 'working' || status === 'monitoring') {
    work = 'working'
  } else if (status === 'failed') {
    work = 'failed'
  } else if (status === 'interrupted') {
    work = 'interrupted'
  } else if (status === 'done' || unread) {
    // A fresh 'done' row and an unacked completion marker both mean the last
    // turn finished; either keeps the check up until the state goes stale.
    work = 'done'
  }
  return {
    view: viewMounted ? 'mounted' : 'hidden',
    pty,
    agent,
    work,
    unread
  }
}
