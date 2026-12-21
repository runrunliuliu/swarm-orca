/**
 * The preload feed bridge (#392): subscribe/unsubscribe are fire-and-forget
 * `send`s paired with `ipcMain.on` in main, refresh/request stay `invoke`.
 * A channel or verb rename on either side must fail here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutoEvolveCenterFeedMessage } from '../shared/auto-evolve-center-types'

type SendFn = (channel: string) => void
type FeedListener = (event: unknown, message: AutoEvolveCenterFeedMessage) => void

const invoke = vi.fn<(channel: string, request?: unknown) => Promise<unknown>>()
const send = vi.fn<SendFn>()
const on = vi.fn<(channel: string, listener: FeedListener) => void>()
const removeListener = vi.fn<(channel: string, listener: FeedListener) => void>()

vi.mock('electron', () => ({
  ipcRenderer: {
    invoke: (channel: string, request?: unknown) => invoke(channel, request),
    send: (channel: string) => send(channel),
    on: (channel: string, listener: FeedListener) => on(channel, listener),
    removeListener: (channel: string, listener: FeedListener) =>
      removeListener(channel, listener)
  }
}))

const { autoEvolveCenterApi } = await import('./api/auto-evolve-center-bridge')

function feedMessage(version: number): AutoEvolveCenterFeedMessage {
  return {
    version,
    configVersion: 'cfg-1',
    status: 'ok',
    snapshot: { runs: [], items: [], policies: [] },
    fetchedAt: 1,
    error: null,
    stale: false
  }
}

function feedListener(): FeedListener {
  const call = on.mock.calls.find(([channel]) => channel === 'autoEvolveCenter:feed')
  if (!call) {
    throw new Error('feed channel listener was not registered')
  }
  return call[1]
}

beforeEach(() => {
  invoke.mockReset()
  send.mockReset()
  on.mockReset()
  removeListener.mockReset()
})

describe('autoEvolveCenter preload feed bridge', () => {
  it('sends subscribe once for many listeners and unsubscribes on last release', () => {
    const first = vi.fn()
    const second = vi.fn()
    const releaseFirst = autoEvolveCenterApi.subscribeFeed(first)
    const releaseSecond = autoEvolveCenterApi.subscribeFeed(second)

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('autoEvolveCenter:feed-subscribe')
    expect(on).toHaveBeenCalledWith('autoEvolveCenter:feed', expect.any(Function))

    feedListener()(null, feedMessage(1))
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ version: 1 }))
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ version: 1 }))

    releaseFirst()
    expect(send).toHaveBeenCalledTimes(1)
    feedListener()(null, feedMessage(2))
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(2)

    releaseSecond()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith('autoEvolveCenter:feed-unsubscribe')
    expect(removeListener).toHaveBeenCalledWith(
      'autoEvolveCenter:feed',
      expect.any(Function)
    )
  })

  it('resubscribes after a full release and keeps refresh/request on invoke', async () => {
    invoke.mockResolvedValue({ status: 'unconfigured' })
    const release = autoEvolveCenterApi.subscribeFeed(vi.fn())
    release()
    autoEvolveCenterApi.subscribeFeed(vi.fn())()

    expect(send.mock.calls.map(([channel]) => channel)).toEqual([
      'autoEvolveCenter:feed-subscribe',
      'autoEvolveCenter:feed-unsubscribe',
      'autoEvolveCenter:feed-subscribe',
      'autoEvolveCenter:feed-unsubscribe'
    ])

    await autoEvolveCenterApi.refreshFeed()
    await autoEvolveCenterApi.request({ action: 'snapshot' })
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      'autoEvolveCenter:feed-refresh',
      'autoEvolveCenter:request'
    ])
  })
})
