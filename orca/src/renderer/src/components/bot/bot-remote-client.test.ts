// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { toWebTerminalSurfaceTabId } from '../../runtime/web-terminal-surface-id'

const mocks = vi.hoisted(() => ({
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the empty literal is widened to the store slice shape the tests seed.
  state: { tabsByWorktree: {} as Record<string, TerminalTab[]> },
  callRuntimeResult: vi.fn()
}))

vi.mock('@/store', () => {
  const useAppStore = (selector: (state: Record<string, unknown>) => unknown) =>
    selector(mocks.state)
  useAppStore.getState = () => mocks.state
  return { useAppStore }
})

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

vi.mock('../../web/preload-api/web-runtime-calls', () => ({
  callRuntimeResult: mocks.callRuntimeResult
}))

import { toHostBotTabId, waitForMirroredBotTab } from './bot-remote-client'

function mirroredTab(id: string): TerminalTab {
  return {
    id,
    ptyId: null,
    worktreeId: BOT_WORKTREE_ID,
    title: 'BOT tab',
    customTitle: null,
    color: null,
    sortOrder: 0,
    createdAt: 1
  }
}

describe('toHostBotTabId', () => {
  beforeEach(() => {
    Reflect.set(globalThis, '__ORCA_WEB_CLIENT__', true)
  })

  afterEach(() => {
    Reflect.deleteProperty(globalThis, '__ORCA_WEB_CLIENT__')
  })

  it('strips the ::leaf surface suffix so bot.* params pass botTabId validation', () => {
    // Mirrored web terminal tabs carry `parentTabId::leafId` inside their local
    // surface id; every bot.* schema only accepts the parent id.
    const localId = toWebTerminalSurfaceTabId('parent-tab::leaf-1')
    expect(toHostBotTabId(localId)).toBe('parent-tab')
  })

  it('passes agent-session and unprefixed ids through unchanged', () => {
    expect(toHostBotTabId('bot-tab-1')).toBe('bot-tab-1')
    expect(toHostBotTabId(toWebTerminalSurfaceTabId('plain-parent'))).toBe('plain-parent')
  })

  it('returns the input untouched on non-web clients', () => {
    Reflect.deleteProperty(globalThis, '__ORCA_WEB_CLIENT__')
    const localId = toWebTerminalSurfaceTabId('parent-tab::leaf-1')
    expect(toHostBotTabId(localId)).toBe(localId)
  })
})

describe('waitForMirroredBotTab', () => {
  beforeEach(() => {
    mocks.state.tabsByWorktree = {}
  })

  it('matches a mirrored terminal leaf by its parent host tab id', async () => {
    mocks.state.tabsByWorktree = {
      [BOT_WORKTREE_ID]: [mirroredTab(toWebTerminalSurfaceTabId('host-tab::leaf-9'))]
    }
    const tab = await waitForMirroredBotTab('host-tab')
    expect(tab?.id).toBe(toWebTerminalSurfaceTabId('host-tab::leaf-9'))
  })

  it('matches an agent-session mirror whose local id is the host tab id', async () => {
    mocks.state.tabsByWorktree = { [BOT_WORKTREE_ID]: [mirroredTab('host-tab')] }
    const tab = await waitForMirroredBotTab('host-tab')
    expect(tab?.id).toBe('host-tab')
  })
})
