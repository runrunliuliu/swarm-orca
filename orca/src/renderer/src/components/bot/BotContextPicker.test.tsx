// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Repo } from '../../../../shared/repo-types'
import type { Worktree } from '../../../../shared/worktree/types'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'

const mocks = vi.hoisted(() => {
  const state: {
    repos: Repo[]
    worktreesByRepo: Record<string, Worktree[]>
  } = {
    repos: [],
    worktreesByRepo: {}
  }
  return {
    state,
    deliverBotDraftText: vi.fn(),
    createBotTab: vi.fn(),
    getBotTabLaunchInfo: vi.fn(() => null)
  }
})

vi.mock('@/store', () => {
  const useAppStore = (selector: (state: typeof mocks.state) => unknown) => selector(mocks.state)
  return { useAppStore }
})
vi.mock('@/lib/send-to-bot', () => ({
  deliverBotDraftText: mocks.deliverBotDraftText
}))
vi.mock('./bot-tab-actions', () => ({
  createBotTab: mocks.createBotTab
}))
vi.mock('./bot-tab-launch-info', () => ({
  getBotTabLaunchInfo: mocks.getBotTabLaunchInfo
}))

import { BotContextPicker } from './BotContextPicker'

function repo(overrides: Partial<Repo> = {}): Repo {
  return {
    id: 'repo-1',
    path: '/repos/swarm-orca',
    displayName: 'swarm-orca',
    badgeColor: '#000000',
    addedAt: 1,
    ...overrides
  }
}

function worktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'repo-1::/repos/swarm-orca-worktrees/issue-776',
    repoId: 'repo-1',
    path: '/repos/swarm-orca-worktrees/issue-776',
    head: 'abc123',
    branch: 'runrunliuliu/issue-776',
    isBare: false,
    isMainWorktree: false,
    displayName: 'issue-776-context',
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

function createdTab(launchAgent: TerminalTab['launchAgent']): TerminalTab {
  return {
    id: 'bot-new',
    ptyId: null,
    worktreeId: '__orca_bot__',
    title: 'BOT',
    customTitle: null,
    color: null,
    launchAgent,
    sortOrder: 0,
    createdAt: 1
  }
}

async function openPicker(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Choose BOT context' }))
  return screen.findByTestId('bot-context-picker')
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.state.repos = [repo()]
  mocks.state.worktreesByRepo = { 'repo-1': [worktree()] }
  mocks.deliverBotDraftText.mockResolvedValue({ status: 'delivered', tabId: 'bot-1' })
  mocks.createBotTab.mockResolvedValue({ status: 'created', tab: createdTab('claude') })
})

afterEach(() => {
  cleanup()
})

describe('BotContextPicker', () => {
  it('lists repos and active worktrees, filters by search, and drafts the chosen path', async () => {
    render(<BotContextPicker />)
    const picker = await openPicker()

    expect(picker.textContent).toContain('swarm-orca')
    expect(picker.textContent).toContain('issue-776-context')

    fireEvent.change(screen.getByLabelText('Search repos and worktrees'), {
      target: { value: 'issue-776' }
    })
    expect(picker.textContent).toContain('issue-776-context')
    expect(picker.textContent).not.toContain('swarm-orca-worktrees')

    fireEvent.click(screen.getByRole('button', { name: /issue-776-context/ }))
    await waitFor(() => {
      expect(mocks.deliverBotDraftText).toHaveBeenCalledWith(
        '@/repos/swarm-orca-worktrees/issue-776'
      )
    })
  })

  it('creates a BOT tab with the selected directory as cwd', async () => {
    render(<BotContextPicker />)
    await openPicker()

    fireEvent.click(
      screen.getByRole('button', {
        name: 'New BOT tab at /repos/swarm-orca-worktrees/issue-776'
      })
    )

    await waitFor(() => {
      expect(mocks.createBotTab).toHaveBeenCalledWith({
        prompt: 'Use /repos/swarm-orca-worktrees/issue-776 as BOT context.',
        cwd: '/repos/swarm-orca-worktrees/issue-776'
      })
    })
    expect(mocks.deliverBotDraftText).not.toHaveBeenCalled()
  })
})
