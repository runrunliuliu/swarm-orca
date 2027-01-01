// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotProposal } from '../../../../shared/native-chat-bot-proposal'

const mocks = vi.hoisted(() => ({
  botContext: vi.fn(),
  createBotTab: vi.fn(),
  launch: vi.fn()
}))

vi.mock('@/store', () => ({
  useAppStore: (select: (state: unknown) => unknown) =>
    select({ repos: [{ id: 'r', displayName: 'project', path: '/project' }] })
}))
vi.mock('@/runtime/runtime-rpc-client', () => ({ callRuntimeRpc: mocks.launch }))
vi.mock('@/components/bot/bot-tab-actions', () => ({
  createBotTab: mocks.createBotTab
}))

import { BotProposalCard } from './BotProposalCard'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const SAVE: BotProposal = {
  kind: 'save-task',
  title: 'Fix login redirect',
  goal: 'Unify OIDC callback'
}
const NEW_TAB: BotProposal = {
  kind: 'new-tab',
  topic: 'Design the migration plan',
  boundTask: 'Billing docs'
}

let root: Root | null = null
let container: HTMLDivElement | null = null

function render(proposal: BotProposal, tabId = 'bot-tab-1'): void {
  if (!container) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  act(() => {
    root!.render(<BotProposalCard proposal={proposal} tabId={tabId} />)
  })
}

async function clickButton(label: string): Promise<void> {
  const button = Array.from(container!.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(label)
  )
  expect(button, label).toBeDefined()
  await act(async () => {
    button!.click()
    await Promise.resolve()
  })
}

beforeEach(() => {
  mocks.botContext.mockReset()
  mocks.botContext.mockResolvedValue({ current: null })
  mocks.createBotTab.mockReset()
  mocks.createBotTab.mockResolvedValue({ status: 'created', tab: { id: 'bot-tab-2' } })
  Reflect.set(window, 'api', { app: { botContext: mocks.botContext } })
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
  Reflect.deleteProperty(window, 'api')
})

describe('BotProposalCard', () => {
  it('renders the save-task suggestion and binds on confirm', async () => {
    render(SAVE)
    const card = container!.querySelector('[data-bot-proposal-card="save-task"]')!
    expect(card.textContent).toContain('Task suggestion')
    expect(card.textContent).toContain('Fix login redirect')
    expect(card.textContent).toContain('Unify OIDC callback')

    await clickButton('Save as task')
    expect(mocks.botContext).toHaveBeenCalledWith('bot-tab-1', {
      kind: 'create',
      title: 'Fix login redirect',
      goal: 'Unify OIDC callback'
    })
    expect(container!.textContent).toContain('Saved as task')
    expect(container!.querySelector('[data-bot-proposal-card]')).toBeNull()
  })

  it('collapses without writing when dismissed', async () => {
    render(SAVE)
    await clickButton('Not now')
    expect(mocks.botContext).not.toHaveBeenCalled()
    expect(container!.textContent).toContain('dismissed')
  })

  it('opens a clean tab for a new-tab proposal', async () => {
    render(NEW_TAB)
    const card = container!.querySelector('[data-bot-proposal-card="new-tab"]')!
    expect(card.textContent).toContain('Avoid cross-talk')
    expect(card.textContent).toContain('Billing docs')
    expect(card.textContent).toContain('Design the migration plan')

    await clickButton('Open clean tab')
    expect(mocks.createBotTab).toHaveBeenCalledWith({ prompt: 'Design the migration plan' })
    expect(mocks.botContext).not.toHaveBeenCalled()
    expect(container!.textContent).toContain('Opened a clean tab')
  })

  it('surfaces a launch failure instead of collapsing', async () => {
    mocks.createBotTab.mockResolvedValue({ status: 'unavailable', target: { kind: 'unavailable' } })
    render(NEW_TAB)
    await clickButton('Open clean tab')
    expect(container!.textContent).toContain('No agent could launch')
    expect(container!.querySelector('[data-bot-proposal-card]')).not.toBeNull()
  })
})

it('blocks unknown repositories and keeps a created worktree visible if linking fails', async () => {
  const proposal = { kind: 'dispatch-worktree', repo: 'unknown', brief: 'Fix login' } as const
  render(proposal)
  expect(container!.querySelector('[role=alert]')).toBeTruthy()
  await clickButton('Create worktree')
  expect(mocks.launch).not.toHaveBeenCalled()
  render({ ...proposal, repo: 'project' })
  mocks.launch.mockResolvedValueOnce({ worktreeId: 'r::/new', prompt: { outcome: 'journaled' } })
  mocks.botContext
    .mockResolvedValueOnce({ current: null })
    .mockRejectedValueOnce(new Error('Task binding changed'))
  await clickButton('Create worktree')
  expect(container!.textContent).toContain('r::/new')
  expect(container!.textContent).toContain('Task binding changed')
  expect(container!.querySelector('button')).toBeNull()
})
