import type { PasteTerminalTextDetail } from '@/constants/terminal'
import { PASTE_TERMINAL_TEXT_EVENT } from '@/constants/terminal'
import { deliverLaunchPromptToAgentTab } from '@/lib/agent-launch-prompt-delivery'
import { useAppStore } from '@/store'
import {
  activateBotTab,
  createBotTab,
  resolveBotActiveTabId,
  selectBotTabs
} from '@/components/bot/bot-tab-actions'
import { getBotTabLaunchInfo } from '@/components/bot/bot-tab-launch-info'
import { getIndexedWorktreeById } from '@/store/worktree-repo-index'
import type { AppState } from '@/store/types'
import type { Repo } from '../../../shared/repo-types'
import type { Worktree } from '../../../shared/worktree/types'

export type SendToBotContextFields = {
  repoName?: string
  repoPath?: string
  worktreePath?: string
  branch?: string
  anchor?: string
}

export type SendToBotPayload = SendToBotContextFields &
  (
    | {
        kind: 'terminal-selection'
        tabId: string
        paneId?: number
        worktreeId?: string
        title?: string
        text: string
      }
    | {
        kind: 'file-or-diff'
        path: string
        worktreeId?: string
        repoId?: string
        displayPath?: string
        excerpt?: string
      }
    | {
        kind: 'issue-or-pr'
        provider: 'github' | 'gitlab' | 'gitea' | 'linear' | 'jira'
        number: number
        title: string
        url: string
        repoId?: string
      }
    | {
        kind: 'auto-evolve-decision'
        key: string
        question: string
        consequence?: string
        type?: string
      }
  )

export type SendToBotResult =
  | { status: 'delivered'; tabId: string }
  | { status: 'created'; tabId: string }
  | { status: 'failed'; reason: string; tabId?: string }

function sourceLabel(payload: SendToBotPayload): string {
  switch (payload.kind) {
    case 'terminal-selection':
      return 'terminal selection'
    case 'file-or-diff':
      return 'file or diff'
    case 'issue-or-pr':
      return `${payload.provider} ${payload.number > 0 ? `#${payload.number}` : ''}`.trim()
    case 'auto-evolve-decision':
      return 'Auto Evolve decision'
  }
}

function payloadBody(payload: SendToBotPayload): string[] {
  switch (payload.kind) {
    case 'terminal-selection':
      return [
        `terminal tab: ${payload.tabId}`,
        payload.paneId !== undefined ? `pane: ${payload.paneId}` : null,
        payload.worktreeId ? `worktree: ${payload.worktreeId}` : null,
        payload.title ? `title: ${payload.title}` : null
      ].filter((line): line is string => line !== null)
    case 'file-or-diff':
      return [
        `path: ${payload.path}`,
        payload.displayPath && payload.displayPath !== payload.path
          ? `display path: ${payload.displayPath}`
          : null,
        payload.worktreeId ? `worktree: ${payload.worktreeId}` : null,
        payload.repoId ? `repo: ${payload.repoId}` : null
      ].filter((line): line is string => line !== null)
    case 'issue-or-pr':
      return [
        `provider: ${payload.provider}`,
        `number: ${payload.number}`,
        `title: ${payload.title}`,
        `url: ${payload.url}`,
        payload.repoId ? `repo: ${payload.repoId}` : null
      ].filter((line): line is string => line !== null)
    case 'auto-evolve-decision':
      return [
        `key: ${payload.key}`,
        payload.type ? `type: ${payload.type}` : null,
        `question: ${payload.question}`,
        payload.consequence ? `consequence: ${payload.consequence}` : null
      ].filter((line): line is string => line !== null)
  }
}

function payloadContent(payload: SendToBotPayload): string | null {
  switch (payload.kind) {
    case 'terminal-selection':
      return payload.text
    case 'file-or-diff':
      return payload.excerpt ?? null
    case 'issue-or-pr':
    case 'auto-evolve-decision':
      return null
  }
}

function contextLines(payload: SendToBotPayload): string[] {
  return [
    payload.repoName ? `repo: ${payload.repoName}` : null,
    payload.repoPath ? `repo path: ${payload.repoPath}` : null,
    payload.worktreePath ? `worktree path: ${payload.worktreePath}` : null,
    payload.branch ? `branch: ${payload.branch}` : null,
    payload.anchor ? `anchor: ${payload.anchor}` : null
  ].filter((line): line is string => line !== null)
}

const MAX_SEND_TO_BOT_CONTENT_CHARS = 20_000
const TRUNCATED_CONTENT_MARKER = '\n… [truncated]'

function boundedContent(content: string): string {
  if (content.length <= MAX_SEND_TO_BOT_CONTENT_CHARS) {
    return content
  }
  return `${content.slice(0, MAX_SEND_TO_BOT_CONTENT_CHARS)}${TRUNCATED_CONTENT_MARKER}`
}

function repoForPayload(
  state: Pick<AppState, 'repos'>,
  payload: SendToBotPayload,
  worktree: Worktree | undefined
): Repo | undefined {
  const repoId = ('repoId' in payload ? payload.repoId : undefined) ?? worktree?.repoId ?? undefined
  return repoId ? state.repos.find((repo) => repo.id === repoId) : undefined
}

function enrichSendToBotPayload(
  payload: SendToBotPayload,
  state: Pick<AppState, 'repos' | 'worktreesByRepo'>
): SendToBotPayload {
  const worktreeId = 'worktreeId' in payload ? payload.worktreeId : undefined
  const worktree = worktreeId
    ? getIndexedWorktreeById(state.worktreesByRepo, worktreeId)
    : undefined
  const repo = repoForPayload(state, payload, worktree)
  return {
    repoName: repo?.displayName || repo?.path,
    repoPath: repo?.path,
    worktreePath: worktree?.path,
    branch: worktree?.branch || undefined,
    ...payload
  }
}

export function formatSendToBotPayload(payload: SendToBotPayload): string {
  const lines = [
    '[Orca Send to BOT]',
    `source: ${sourceLabel(payload)}`,
    ...payloadBody(payload),
    ...contextLines(payload)
  ]
  const content = payloadContent(payload)
  if (content) {
    lines.push('', 'content:', '```text', boundedContent(content), '```')
  }
  lines.push('', 'Review this context as draft input. Do not run commands or submit automatically.')
  return lines.join('\n')
}

function pasteDraftTextToTerminalTab(tabId: string, text: string): void {
  const detail: PasteTerminalTextDetail = { tabId, text }
  window.dispatchEvent(new CustomEvent(PASTE_TERMINAL_TEXT_EVENT, { detail }))
}

async function deliverBotContentToTab(tabId: string, content: string): Promise<boolean> {
  const tab = selectBotTabs(useAppStore.getState()).find((entry) => entry.id === tabId)
  const agent = tab?.launchAgent ?? (tabId ? getBotTabLaunchInfo(tabId)?.agent : null) ?? null
  if (agent) {
    return deliverLaunchPromptToAgentTab({
      tabId,
      agent,
      content,
      submit: false,
      forcePaste: true
    })
  }
  if (tab) {
    pasteDraftTextToTerminalTab(tabId, content)
    return true
  }
  return false
}

export async function sendToBotPayload(
  payload: SendToBotPayload,
  options?: { cwd?: string }
): Promise<SendToBotResult> {
  const state = useAppStore.getState()
  state.openBotPage()
  const content = formatSendToBotPayload(enrichSendToBotPayload(payload, state))
  const tabs = selectBotTabs(state)
  const activeTabId = resolveBotActiveTabId(state)
  const tab = tabs.find((entry) => entry.id === activeTabId) ?? tabs[0] ?? null

  if (!tab) {
    const created = await createBotTab({
      prompt: content,
      ...(options?.cwd ? { cwd: options.cwd } : {})
    })
    if (created.status === 'created') {
      const agent = created.tab.launchAgent ?? getBotTabLaunchInfo(created.tab.id)?.agent ?? null
      if (!agent) {
        pasteDraftTextToTerminalTab(created.tab.id, content)
      }
      return { status: 'created', tabId: created.tab.id }
    }
    return { status: 'failed', reason: 'bot-unavailable' }
  }

  activateBotTab(tab.id)
  const delivered = await deliverBotContentToTab(tab.id, content)
  return delivered
    ? { status: 'delivered', tabId: tab.id }
    : { status: 'failed', reason: 'bot-delivery-failed', tabId: tab.id }
}

export async function deliverBotDraftText(
  text: string,
  options?: { cwd?: string }
): Promise<SendToBotResult> {
  const state = useAppStore.getState()
  state.openBotPage()
  const tabs = selectBotTabs(state)
  const activeTabId = resolveBotActiveTabId(state)
  const tab = tabs.find((entry) => entry.id === activeTabId) ?? tabs[0] ?? null
  if (!tab) {
    const created = await createBotTab({
      prompt: text,
      ...(options?.cwd ? { cwd: options.cwd } : {})
    })
    if (created.status !== 'created') {
      return { status: 'failed', reason: 'bot-unavailable' }
    }
    const agent = created.tab.launchAgent ?? getBotTabLaunchInfo(created.tab.id)?.agent ?? null
    if (!agent) {
      pasteDraftTextToTerminalTab(created.tab.id, text)
    }
    return { status: 'created', tabId: created.tab.id }
  }
  activateBotTab(tab.id)
  const delivered = await deliverBotContentToTab(tab.id, text)
  return delivered
    ? { status: 'delivered', tabId: tab.id }
    : { status: 'failed', reason: 'bot-delivery-failed', tabId: tab.id }
}
