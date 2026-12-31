// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotContext, BotContextAction, BotTask } from '../../../../shared/bot-context'

vi.mock('@/runtime/sync-runtime-graph/graph-state', () => ({
  findRegisteredTerminalTab: () => undefined
}))

import { BotTasks } from './BotTasks'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const UNBOUND: BotContext = {
  current: null,
  tasks: [],
  lastSnapshotAt: null,
  revision: null,
  conflict: false
}

const BOUND_TASK: BotTask = {
  taskId: '20261230-fix-login-a1b2c3d4',
  title: 'Fix login redirect',
  status: 'active',
  updatedAt: 1_700_000_000_000
}

const mocks = vi.hoisted(() => {
  const context: { current: BotContext | null } = { current: null }
  const changedListener: {
    current: ((event: { tabId: string }) => void) | null
  } = { current: null }
  return { context, botContext: vi.fn(), changedListener }
})

let root: Root | null = null
let container: HTMLDivElement | null = null

function render(): void {
  if (!container) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  act(() => {
    root!.render(<BotTasks tabId="t1" defaultTitle="claude" />)
  })
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

beforeEach(() => {
  mocks.context.current = UNBOUND
  mocks.changedListener.current = null
  mocks.botContext.mockReset()
  mocks.botContext.mockImplementation(async (_tabId: string, action: BotContextAction) => {
    const current = mocks.context.current
    if (action.kind === 'list') {
      return { ...current, tasks: current?.tasks ?? [] }
    }
    return current
  })
  Reflect.set(window, 'api', {
    app: {
      botContext: mocks.botContext,
      onBotContextChanged: (callback: (event: { tabId: string }) => void) => {
        mocks.changedListener.current = callback
        return () => {
          mocks.changedListener.current = null
        }
      }
    }
  })
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
  Reflect.deleteProperty(window, 'api')
})

describe('BotTasks', () => {
  it('refreshes the pill on bot-context:changed without waiting for the poll', async () => {
    render()
    await flush()
    const pill = () => container!.querySelector('button')!
    expect(pill().textContent).toContain('Unbound')

    mocks.context.current = {
      current: BOUND_TASK,
      tasks: [BOUND_TASK],
      lastSnapshotAt: Date.now(),
      revision: 'rev-1',
      conflict: false
    }
    const callsBefore = mocks.botContext.mock.calls.length
    await act(async () => {
      mocks.changedListener.current?.({ tabId: 't1' })
      await Promise.resolve()
    })

    expect(mocks.botContext.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(mocks.botContext).toHaveBeenLastCalledWith('t1', { kind: 'status' })
    expect(pill().textContent).toContain('Fix login redirect')
    expect(pill().textContent).toContain('Synced')
  })

  it('keeps typed title input when a background list refresh lands', async () => {
    render()
    await flush()
    // Open the popover and type into the title input.
    await act(async () => {
      container!.querySelector('button')!.click()
      await Promise.resolve()
    })
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Task title"]')
    if (!input) {
      throw new Error('Task title input not rendered')
    }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, 'typed title')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    expect(input.value).toBe('typed title')

    await act(async () => {
      mocks.changedListener.current?.({ tabId: 'other-tab' })
      await Promise.resolve()
    })
    expect(mocks.botContext).toHaveBeenLastCalledWith('t1', { kind: 'list' })
    expect(input.value).toBe('typed title')
  })
})
