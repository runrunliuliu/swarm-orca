import type { AgentLaunchResult } from './agent-launch-intent'
import type { BotBriefing } from './bot-briefing-types'
import type { BotContext, BotTask } from './bot-context'
import type { BotWorkspaceDirectories } from './ui-chrome-types'
import type { AgentStatusState } from './agent-status-types'
import type { TuiAgent } from './tui-agent'

/** Remote (paired web / mobile) view of one host BOT session tab. */
export type BotRemoteTabStatus = {
  tabId: string
  kind: 'agent-session' | 'terminal' | 'other'
  title: string | null
  agent: string | null
  /** Provider model reported by the tab's agent-status feed, when present. */
  model: string | null
  /** Latest agent-status state ('working' | 'blocked' | 'waiting' | 'done'),
   *  when the host status feed covers this tab. */
  state: AgentStatusState | null
  isActive: boolean
  /** Bound BOT task for this tab, when the host context store has one. */
  task: BotTask | null
}

export type BotStatusResult = {
  worktreeId: string
  activeTabId: string | null
  tabs: BotRemoteTabStatus[]
}

export type BotAgentsResult = {
  /** TUI agents detected and enabled on the host. */
  agents: TuiAgent[]
  defaultAgent: TuiAgent | null
  /** Host quota-routing recommendation for a fresh BOT launch, when one exists. */
  recommended: {
    tier: 'heavy' | 'standard'
    agent: TuiAgent
    model: string | null
  } | null
  /** Why the heavy tier could not be served, when it could not. */
  degradedReason: string | null
}

/** Shared outcome for host-mediated BOT tab mutations (restart/relay/close). */
export type BotTabActionResult =
  | { status: 'ok'; tabId?: string }
  | { status: 'created'; tabId: string }
  | { status: 'unavailable'; detail?: string }
  | { status: 'task-conflict' }
  | { status: 'failed'; reason?: string; detail?: string }

export type BotProposalConfirmResult =
  | { kind: 'save-task'; context: BotContext }
  | { kind: 'new-tab'; tabId: string }
  | { kind: 'dispatch-worktree'; result: AgentLaunchResult }

export type BotWorkspaceResult = BotWorkspaceDirectories

export type BotBriefingResult = BotBriefing | null

/** Frames emitted by `bot.events.subscribe`. */
export type BotEventFrame =
  | { type: 'bot-context-changed'; tabId: string }
  | { type: 'bot-briefing-changed'; generatedAt: number; date: string }
  | { type: 'end' }
