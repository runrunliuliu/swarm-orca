import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterSnapshot
} from '../../shared/auto-evolve-center-types'

const SNAPSHOT_A: AutoEvolveCenterSnapshot = { runs: [], items: [], policies: [] }
const SNAPSHOT_B: AutoEvolveCenterSnapshot = {
  runs: [{ repo: 'repo-b', startsUsed: 1, maxStarts: 2, deadlineAt: 9, paused: false }],
  items: [],
  policies: []
}

const ipc = vi.hoisted(() => ({
  on: new Map<string, (event: unknown) => void>(),
  handle: new Map<string, (event: unknown, request: unknown) => unknown>()
}))
const service = vi.hoisted(() => ({
  execute: vi.fn(),
  parse: vi.fn((request: unknown) => request),
  resolveConfig: vi.fn<() => null | { scriptPath: string }>(() => null)
}))

vi.mock('electron', () => ({
  ipcMain: {
    on: (channel: string, listener: (event: unknown) => void) => ipc.on.set(channel, listener),
    handle: (channel: string, listener: (event: unknown, request: unknown) => unknown) =>
      ipc.handle.set(channel, listener),
    removeHandler: (channel: string) => ipc.handle.delete(channel)
  },
  app: { getPath: () => '/tmp/auto-evolve-userdata', once: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] }
}))

vi.mock('../auto-evolve-center/service', () => ({
  executeAutoEvolveCenterRequest: service.execute,
  disposeAutoEvolveCenterWorker: vi.fn(),
  parseAutoEvolveCenterRequest: service.parse,
  resolveAutoEvolveCenterConfig: service.resolveConfig
}))

vi.mock('../auto-evolve-center/live-config', () => ({
  executeAutoEvolveLiveRequest: vi.fn(async () => ({ status: 'unconfigured' })),
  parseAutoEvolveLiveRequest: vi.fn((request: unknown) => request)
}))

import { registerAutoEvolveCenterHandlers } from './auto-evolve-center'

class FakeSender extends EventEmitter {
  destroyed = false
  readonly send = vi.fn<(channel: string, message: AutoEvolveCenterFeedMessage) => void>()
  constructor(readonly id: number) {
    super()
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
}

function feedMessages(sender: FakeSender): AutoEvolveCenterFeedMessage[] {
  return sender.send.mock.calls
    .filter(([channel]) => channel === 'autoEvolveCenter:feed')
    .map(([, message]) => message)
}

function subscribe(sender: FakeSender): void {
  ipc.on.get('autoEvolveCenter:feed-subscribe')!({ sender })
}

function unsubscribe(sender: FakeSender): void {
  ipc.on.get('autoEvolveCenter:feed-unsubscribe')!({ sender })
}

beforeEach(() => {
  vi.useFakeTimers()
  ipc.on.clear()
  ipc.handle.clear()
  service.execute.mockReset()
  service.parse.mockClear()
  service.resolveConfig.mockReset().mockReturnValue(null)
  service.execute.mockImplementation(async (request: { action: string }) =>
    request.action === 'snapshot'
      ? { status: 'ok', snapshot: SNAPSHOT_A }
      : { status: 'ok', snapshot: SNAPSHOT_B }
  )
  registerAutoEvolveCenterHandlers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('autoEvolveCenter feed IPC', () => {
  it('shares one in-flight snapshot read across subscribed senders', async () => {
    let releaseFetch: ((value: unknown) => void) | undefined
    service.execute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFetch = resolve
        })
    )
    const first = new FakeSender(1)
    const second = new FakeSender(2)
    subscribe(first)
    subscribe(second)

    await vi.advanceTimersByTimeAsync(0)
    expect(service.execute).toHaveBeenCalledTimes(1)
    expect(service.execute).toHaveBeenCalledWith(
      { action: 'snapshot' },
      process.env,
      '/tmp/auto-evolve-userdata',
      undefined,
      expect.objectContaining({ trigger: 'feed-poll' })
    )

    await vi.advanceTimersByTimeAsync(0)
    releaseFetch?.({ status: 'ok', snapshot: SNAPSHOT_A })
    await vi.advanceTimersByTimeAsync(0)

    for (const sender of [first, second]) {
      const messages = feedMessages(sender)
      expect(messages.at(-1)?.status).toBe('ok')
      expect(messages.at(-1)?.snapshot).toEqual(SNAPSHOT_A)
    }
  })

  it('keeps polling while subscribed and releases the timer on last unsubscribe', async () => {
    const sender = new FakeSender(1)
    subscribe(sender)
    await vi.advanceTimersByTimeAsync(0)
    expect(service.execute).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(service.execute).toHaveBeenCalledTimes(2)

    unsubscribe(sender)
    expect(sender.listenerCount('destroyed')).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(service.execute).toHaveBeenCalledTimes(2)
  })

  it('replaces a stale subscription on re-subscribe after a renderer reload', async () => {
    const sender = new FakeSender(1)
    subscribe(sender)
    await vi.advanceTimersByTimeAsync(0)
    expect(feedMessages(sender).at(-1)?.snapshot).toEqual(SNAPSHOT_A)
    const before = feedMessages(sender).length

    // Reload: the fresh preload subscribes again; the old context never sent
    // feed-unsubscribe.
    subscribe(sender)
    expect(feedMessages(sender).length).toBeGreaterThan(before)
    expect(feedMessages(sender).at(-1)?.snapshot).toEqual(SNAPSHOT_A)
    expect(sender.listenerCount('destroyed')).toBe(1)

    unsubscribe(sender)
    const reads = service.execute.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(service.execute.mock.calls.length).toBe(reads)
  })

  it('releases a destroyed sender without touching other subscribers', async () => {
    const gone = new FakeSender(1)
    const staying = new FakeSender(2)
    subscribe(gone)
    subscribe(staying)
    await vi.advanceTimersByTimeAsync(0)
    expect(service.execute).toHaveBeenCalledTimes(1)

    gone.destroyed = true
    gone.emit('destroyed')
    await vi.advanceTimersByTimeAsync(15_000)
    // Only the surviving sender keeps the shared read alive.
    expect(service.execute).toHaveBeenCalledTimes(2)
    expect(feedMessages(staying).length).toBeGreaterThan(1)
  })

  it('folds a mutation result into the feed so subscribers re-base without a re-read', async () => {
    const sender = new FakeSender(1)
    subscribe(sender)
    await vi.advanceTimersByTimeAsync(0)
    expect(feedMessages(sender).at(-1)?.snapshot).toEqual(SNAPSHOT_A)
    const readsBefore = service.execute.mock.calls.length

    const request = ipc.handle.get('autoEvolveCenter:request')!
    const result = await request({ sender }, { action: 'pause' })
    expect(result).toEqual({ status: 'ok', snapshot: SNAPSHOT_B })
    // The mutation itself is the only execute call; no extra snapshot read.
    expect(service.execute.mock.calls.length).toBe(readsBefore + 1)
    expect(feedMessages(sender).at(-1)?.snapshot).toEqual(SNAPSHOT_B)
  })

  it('ingests feed-polled snapshots into the attention coordinator (#690)', async () => {
    const reviewSnapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [
        {
          id: 'item-1',
          repo: 'repo-a',
          issue: 1,
          title: 'task',
          state: 'ReadyForReview',
          kind: 'review',
          reason: 'ready',
          head: 'abc123',
          baselineOk: true,
          authorizationOk: true,
          budgetOk: true
        }
      ],
      policies: []
    }
    service.execute.mockImplementation(async (request: { action: string }) =>
      request.action === 'snapshot'
        ? { status: 'ok', snapshot: reviewSnapshot }
        : { status: 'ok', snapshot: SNAPSHOT_B }
    )
    const sender = new FakeSender(1)
    subscribe(sender)
    await vi.advanceTimersByTimeAsync(0)

    const attentionState = ipc.handle.get('autoEvolveCenter:attentionState')!
    expect(attentionState({ sender }, undefined)).toMatchObject({
      alerts: [expect.objectContaining({ kind: 'review_batch' })]
    })
  })

  it('feed-refresh handle triggers a coalesced read for subscribers', async () => {
    const sender = new FakeSender(1)
    subscribe(sender)
    await vi.advanceTimersByTimeAsync(0)
    expect(service.execute).toHaveBeenCalledTimes(1)

    const refresh = ipc.handle.get('autoEvolveCenter:feed-refresh')!
    await refresh({ sender }, undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(service.execute).toHaveBeenCalledTimes(2)
  })
})
