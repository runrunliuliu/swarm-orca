import { describe, expect, it } from 'vitest'
import { createTerminalStartupQueueActions } from './terminal-startup-queues'
import type { TerminalSlice } from './terminal-state'

type QueueActions = Pick<TerminalSlice, 'queueTabStartupCommand' | 'consumeTabStartupCommand'>

function makeActions() {
  let state: { pendingStartupByTabId: Record<string, unknown> } = {
    pendingStartupByTabId: {}
  }
  const set = (updater: (s: typeof state) => Partial<typeof state>) => {
    state = { ...state, ...updater(state) }
  }
  const get = () => state
  const actions = createTerminalStartupQueueActions(
    set as never,
    get as never
  ) as unknown as QueueActions
  return { actions, getState: () => state }
}

describe('queueTabStartupCommand orchestrate default (#237)', () => {
  it('marks an agent startup orchestrated', () => {
    const { actions, getState } = makeActions()
    actions.queueTabStartupCommand('tab_1', { command: 'codex', launchAgent: 'codex' })
    expect(getState().pendingStartupByTabId.tab_1).toMatchObject({ orchestrate: true })
  })

  it('leaves a plain shell startup untouched', () => {
    const { actions, getState } = makeActions()
    actions.queueTabStartupCommand('tab_1', { command: 'ls' })
    expect(getState().pendingStartupByTabId.tab_1).not.toHaveProperty('orchestrate')
  })

  it('honours an explicit orchestrate: false opt-out', () => {
    const { actions, getState } = makeActions()
    actions.queueTabStartupCommand('tab_1', {
      command: 'codex',
      launchAgent: 'codex',
      orchestrate: false
    })
    const pending = getState().pendingStartupByTabId.tab_1 as Record<string, unknown>
    expect(pending.orchestrate).toBe(false)
  })
})
