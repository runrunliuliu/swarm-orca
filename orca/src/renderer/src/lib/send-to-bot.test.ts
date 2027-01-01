// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../shared/terminal-tab-types'
import type { Worktree } from '../../../shared/worktree/types'
import type { Repo } from '../../../shared/repo-types'
import { PASTE_TERMINAL_TEXT_EVENT, type PasteTerminalTextDetail } from '@/constants/terminal'

const mocks = vi.hoisted(() => {
  const state: {
    repos: Repo[]
    worktreesByRepo: Record<string, Worktree[]>
    tabsByWorktree: Record<string, TerminalTab[]>
    activeTabIdByWorktree: Record<string, string | null>
    groupsByWorktree: Record<string, unknown[]>
    activeGroupIdByWorktree: Record<string, string | null>
    unifiedTabsByWorktree: Record<string, unknown[]>
    openBotPage: () => void
  } = {
    repos: [],
    worktreesByRepo: {},
    tabsByWorktree: {},
    activeTabIdByWorktree: {},
    groupsByWorktree: {},
    activeGroupIdByWorktree: {},
    unifiedTabsByWorktree: {},
    openBotPage: vi.fn()
  }
  return {
    state,
    deliverLaunchPromptToAgentTab: vi.fn(),
    createBotTab: vi.fn(),
    activateBotTab: vi.fn(),
    resolveBotActiveTabId: vi.fn((): string | null => null),
    selectBotTabs: vi.fn((): TerminalTab[] => []),
    getBotTabLaunchInfo: vi.fn(() => null),
    getIndexedWorktreeById: vi.fn((): Worktree | undefined => undefined)
  }
})

vi.mock('@/store', () => {
  const useAppStore = Object.assign(
    (selector: (state: typeof mocks.state) => unknown) => selector(mocks.state),
    { getState: () => mocks.state }
  )
  return { useAppStore }
})
vi.mock('@/lib/agent-launch-prompt-delivery', () => ({
  deliverLaunchPromptToAgentTab: mocks.deliverLaunchPromptToAgentTab
}))
vi.mock('@/components/bot/bot-tab-actions', () => ({
  activateBotTab: mocks.activateBotTab,
  createBotTab: mocks.createBotTab,
  resolveBotActiveTabId: mocks.resolveBotActiveTabId,
  selectBotTabs: mocks.selectBotTabs
}))
vi.mock('@/components/bot/bot-tab-launch-info', () => ({
  getBotTabLaunchInfo: mocks.getBotTabLaunchInfo
}))
vi.mock('@/store/worktree-repo-index', () => ({
  getIndexedWorktreeById: mocks.getIndexedWorktreeById
}))

import { formatSendToBotPayload, sendToBotPayload } from './send-to-bot'

function repo(overrides: Partial<Repo> = {}): Repo {
  return {
    id: 'repo-1',
    path: '/repo',
    displayName: 'swarm-orca',
    badgeColor: '#000000',
    addedAt: 1,
    ...overrides
  }
}

function worktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'repo-1::/repo/worktree',
    repoId: 'repo-1',
    path: '/repo/worktree',
    head: 'abc123',
    branch: 'feature/send-to-bot',
    isBare: false,
    isMainWorktree: false,
    displayName: 'send-to-bot',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 1,
    ...overrides
  }
}

function botTab(overrides: Partial<TerminalTab> = {}): TerminalTab {
  return {
    id: 'bot-1',
    ptyId: null,
    worktreeId: '__orca_bot__',
    title: 'BOT',
    customTitle: null,
    color: null,
    sortOrder: 0,
    createdAt: 1,
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.state.repos = []
  mocks.state.worktreesByRepo = {}
  mocks.deliverLaunchPromptToAgentTab.mockResolvedValue(true)
  mocks.createBotTab.mockResolvedValue({ status: 'created', tab: botTab({ id: 'bot-new' }) })
  mocks.selectBotTabs.mockReturnValue([])
  mocks.resolveBotActiveTabId.mockReturnValue(null)
  mocks.getBotTabLaunchInfo.mockReturnValue(null)
  mocks.getIndexedWorktreeById.mockReturnValue(undefined)
})

describe('formatSendToBotPayload', () => {
  it('formats terminal context as a fenced draft without flattening newlines', () => {
    const text = [
      'error: build failed',
      'quote "double" `backtick` $(rm -rf /tmp/example)',
      'next line'
    ].join('\n')
    const formatted = formatSendToBotPayload({
      kind: 'terminal-selection',
      tabId: 'term-1',
      paneId: 2,
      worktreeId: 'repo-1::/repo/worktree',
      repoName: 'swarm-orca',
      repoPath: '/repo',
      worktreePath: '/repo/worktree',
      branch: 'feature/send-to-bot',
      text
    })

    expect(formatted).toContain('source: terminal selection')
    expect(formatted).toContain('terminal tab: term-1')
    expect(formatted).toContain('repo: swarm-orca')
    expect(formatted).toContain('worktree path: /repo/worktree')
    expect(formatted).toContain('branch: feature/send-to-bot')
    expect(formatted).toContain('```text\nerror: build failed')
    expect(formatted).toContain('$(rm -rf /tmp/example)')
    expect(formatted).toContain('Do not run commands or submit automatically.')
  })

  it('truncates oversized pasted content with an explicit marker', () => {
    const formatted = formatSendToBotPayload({
      kind: 'terminal-selection',
      tabId: 'term-1',
      text: 'x'.repeat(20_001)
    })
    expect(formatted).toContain('[truncated]')
    expect(formatted).toContain(`${'x'.repeat(20_000)}\n… [truncated]`)
    expect(formatted).not.toContain('x'.repeat(20_001))
  })
})

describe('sendToBotPayload', () => {
  it('pastes into an existing plain BOT tab through the bracketed-paste event', async () => {
    const tab = botTab()
    const events: PasteTerminalTextDetail[] = []
    const listener = (event: Event): void => {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: PASTE_TERMINAL_TEXT_EVENT only carries PasteTerminalTextDetail.
      events.push((event as CustomEvent<PasteTerminalTextDetail>).detail)
    }
    window.addEventListener(PASTE_TERMINAL_TEXT_EVENT, listener)
    mocks.selectBotTabs.mockReturnValue([tab])
    mocks.resolveBotActiveTabId.mockReturnValue(tab.id)
    mocks.getIndexedWorktreeById.mockReturnValue(worktree())
    mocks.state.repos = [repo()]

    try {
      const result = await sendToBotPayload({
        kind: 'terminal-selection',
        tabId: 'term-1',
        worktreeId: 'repo-1::/repo/worktree',
        text: 'line one\nline two'
      })

      expect(result).toEqual({ status: 'delivered', tabId: tab.id })
      expect(mocks.state.openBotPage).toHaveBeenCalledTimes(1)
      expect(mocks.activateBotTab).toHaveBeenCalledWith(tab.id)
      expect(events).toHaveLength(1)
      expect(events[0]?.tabId).toBe(tab.id)
      expect(events[0]?.text).toContain('repo: swarm-orca')
      expect(events[0]?.text).toContain('worktree path: /repo/worktree')
      expect(events[0]?.text).toContain('line one\nline two')
      expect(mocks.createBotTab).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener(PASTE_TERMINAL_TEXT_EVENT, listener)
    }
  })

  it('delivers to an agent BOT tab as an unsubmitted draft', async () => {
    const tab = botTab({ launchAgent: 'claude' })
    mocks.selectBotTabs.mockReturnValue([tab])
    mocks.resolveBotActiveTabId.mockReturnValue(tab.id)

    const result = await sendToBotPayload({
      kind: 'issue-or-pr',
      provider: 'github',
      number: 776,
      title: 'Send to BOT',
      url: 'https://github.com/runrunliuliu/swarm-orca/issues/776',
      repoId: 'repo-1'
    })

    expect(result).toEqual({ status: 'delivered', tabId: tab.id })
    expect(mocks.deliverLaunchPromptToAgentTab).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: tab.id,
        agent: 'claude',
        submit: false,
        forcePaste: true,
        content: expect.stringContaining('https://github.com/runrunliuliu/swarm-orca/issues/776')
      })
    )
    expect(mocks.state.openBotPage).toHaveBeenCalledTimes(1)
  })

  it('creates a BOT tab with the formatted draft when none exists', async () => {
    const createdTab = botTab({ id: 'bot-new', launchAgent: 'claude' })
    mocks.createBotTab.mockResolvedValue({ status: 'created', tab: createdTab })

    const result = await sendToBotPayload(
      {
        kind: 'file-or-diff',
        path: '/repo/src/file.ts',
        worktreeId: 'repo-1::/repo/worktree',
        excerpt: 'const answer = 42'
      },
      { cwd: '/repo/worktree' }
    )

    expect(result).toEqual({ status: 'created', tabId: 'bot-new' })
    expect(mocks.state.openBotPage).toHaveBeenCalledTimes(1)
    expect(mocks.createBotTab).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/repo/worktree',
        prompt: expect.stringContaining('path: /repo/src/file.ts')
      })
    )
    expect(mocks.deliverLaunchPromptToAgentTab).not.toHaveBeenCalled()
  })

  it('reports failure when BOT creation is unavailable', async () => {
    mocks.createBotTab.mockResolvedValue({
      status: 'unavailable',
      target: { kind: 'unavailable', reason: 'no-agent', detail: null }
    })

    const result = await sendToBotPayload({
      kind: 'auto-evolve-decision',
      key: 'decision-1',
      question: 'Ship it?',
      type: 'technical'
    })

    expect(result).toEqual({ status: 'failed', reason: 'bot-unavailable' })
  })
})
