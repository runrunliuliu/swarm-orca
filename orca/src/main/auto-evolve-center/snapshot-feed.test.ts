import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterDiagnosticsContext,
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot
} from '../../shared/auto-evolve-center-types'
import {
  AutoEvolveCenterSnapshotFeed,
  type AutoEvolveCenterFeedFetch
} from './snapshot-feed'

const SNAPSHOT: AutoEvolveCenterSnapshot = { runs: [], items: [], policies: [] }

function ok(snapshot: AutoEvolveCenterSnapshot = SNAPSHOT): AutoEvolveCenterResult {
  return { status: 'ok', snapshot }
}

type FetchCall = {
  resolve: (value: { result: AutoEvolveCenterResult; configVersion: string }) => void
  reject: (error: Error) => void
}

function deferredFetch(): {
  fetchSnapshot: () => Promise<{ result: AutoEvolveCenterResult; configVersion: string }>
  calls: FetchCall[]
} {
  const calls: FetchCall[] = []
  return {
    calls,
    fetchSnapshot: () =>
      new Promise((resolve, reject) => {
        calls.push({ resolve, reject })
      })
  }
}

function makeFeed(
  fetchSnapshot: () => Promise<{ result: AutoEvolveCenterResult; configVersion: string }>,
  configVersion: () => string = () => 'cfg-1'
): AutoEvolveCenterSnapshotFeed {
  return new AutoEvolveCenterSnapshotFeed({
    fetchSnapshot,
    configVersion,
    now: () => 1_700_000_000_000,
    pollIntervalMs: 60_000
  })
}

function collect(): {
  messages: AutoEvolveCenterFeedMessage[]
  sender: (message: AutoEvolveCenterFeedMessage) => void
} {
  const messages: AutoEvolveCenterFeedMessage[] = []
  return { messages, sender: (message) => messages.push(message) }
}

const tick = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve()
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('AutoEvolveCenterSnapshotFeed', () => {
  it('pushes loading then the fetched snapshot to a cold subscriber', async () => {
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot)
    const { messages, sender } = collect()
    feed.subscribe(sender)

    expect(messages.at(-1)?.status).toBe('loading')
    calls[0].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()

    const last = messages.at(-1)
    expect(last?.status).toBe('ok')
    expect(last?.snapshot).toEqual(SNAPSHOT)
    expect(last?.fetchedAt).toBe(1_700_000_000_000)
    expect(last?.stale).toBe(false)
  })

  it('shares one in-flight read across subscribers and releases the timer with the last', async () => {
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot)
    const a = collect()
    const b = collect()
    const offA = feed.subscribe(a.sender)
    const offB = feed.subscribe(b.sender)
    await tick()

    // Both joined before the first fetch resolved: still exactly one read.
    expect(calls).toHaveLength(1)
    calls[0].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()
    expect(a.messages.at(-1)?.status).toBe('ok')
    expect(b.messages.at(-1)?.status).toBe('ok')

    // One window leaving keeps the shared poll alive for the survivor.
    offA()
    vi.advanceTimersByTime(60_000)
    await tick()
    expect(calls).toHaveLength(2)
    calls[1].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()

    // The last unsubscribe releases the timer: no further reads.
    offB()
    vi.advanceTimersByTime(120_000)
    await tick()
    expect(calls).toHaveLength(2)
  })

  it('coalesces refresh calls into the in-flight read plus one follow-up', async () => {
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot)
    const { sender } = collect()
    feed.subscribe(sender)
    await tick()

    const first = feed.refresh()
    const second = feed.refresh()
    const third = feed.refresh()
    await tick()
    expect(calls).toHaveLength(1)

    calls[0].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()
    // Queued refreshes collapse into exactly one follow-up read; the shared
    // promise only settles once that follow-up lands.
    expect(calls).toHaveLength(2)
    calls[1].resolve({ result: ok(), configVersion: 'cfg-1' })
    await Promise.all([first, second, third])
    await tick()
    expect(calls).toHaveLength(2)
  })

  it('records reused-in-flight and follow-up correlation for tagged refreshes', async () => {
    const calls: FetchCall[] = []
    const records: Record<string, unknown>[] = []
    let ids = 0
    const feed = new AutoEvolveCenterSnapshotFeed({
      fetchSnapshot: () =>
        new Promise((resolve, reject) => {
          calls.push({ resolve, reject })
        }),
      configVersion: () => 'cfg-1',
      now: () => 1,
      pollIntervalMs: 60_000,
      createRequestId: () => `req-${(ids += 1)}`,
      reportDiagnostics: (record) => records.push(record)
    })
    const { sender } = collect()
    feed.subscribe(sender)
    await tick()
    expect(calls).toHaveLength(1)

    const caller: AutoEvolveCenterDiagnosticsContext = {
      requestId: 'caller-1',
      trigger: 'manual-refresh'
    }
    const pending = feed.refresh(caller)
    await tick()
    expect(calls).toHaveLength(1)
    expect(records).toEqual([
      expect.objectContaining({
        event: 'refresh-reused-in-flight',
        callerRequestId: 'caller-1',
        trigger: 'manual-refresh',
        executingRequestId: 'req-1'
      })
    ])

    calls[0].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()
    expect(calls).toHaveLength(2)
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'refresh-follow-up',
        callerRequestId: 'caller-1',
        executingRequestId: 'caller-1'
      })
    )
    calls[1].resolve({ result: ok(), configVersion: 'cfg-1' })
    await pending
    await tick()
  })

  it('keeps the last good snapshot marked stale when a refresh fails', async () => {
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot)
    const { messages, sender } = collect()
    feed.subscribe(sender)
    await tick()

    calls[0].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()
    expect(messages.at(-1)?.stale).toBe(false)

    void feed.refresh()
    await tick()
    calls[1].reject(new Error('center down'))
    await tick()

    const last = messages.at(-1)
    expect(last?.status).toBe('error')
    expect(last?.error).toBe('center down')
    expect(last?.snapshot).toEqual(SNAPSHOT)
    expect(last?.fetchedAt).toBe(1_700_000_000_000)
    expect(last?.stale).toBe(true)
  })

  it('reports first-failure as error without a snapshot so a retry is offered', async () => {
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot)
    const { messages, sender } = collect()
    feed.subscribe(sender)
    await tick()

    calls[0].reject(new Error('boom'))
    await tick()

    const last = messages.at(-1)
    expect(last?.status).toBe('error')
    expect(last?.snapshot).toBeNull()
    expect(last?.fetchedAt).toBeNull()
    expect(last?.stale).toBe(false)
  })

  it('clears old-runtime data when the config fingerprint changes', async () => {
    let fingerprint = 'cfg-1'
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot, () => fingerprint)
    const { messages, sender } = collect()
    feed.subscribe(sender)
    await tick()
    calls[0].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()
    expect(messages.at(-1)?.snapshot).toEqual(SNAPSHOT)

    fingerprint = 'cfg-2'
    void feed.refresh()
    await tick()

    // The switch is published before the new fetch resolves: old data is
    // already gone even though the read is still in flight.
    const cleared = messages.at(-1)
    expect(cleared?.configVersion).toBe('cfg-2')
    expect(cleared?.snapshot).toBeNull()
    expect(cleared?.status).toBe('loading')

    calls[1].resolve({ result: ok(), configVersion: 'cfg-2' })
    await tick()
    expect(messages.at(-1)?.status).toBe('ok')
  })

  it('applies a mutation snapshot to every subscriber without a re-read', async () => {
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot)
    const a = collect()
    const b = collect()
    feed.subscribe(a.sender)
    feed.subscribe(b.sender)
    await tick()
    calls[0].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()

    const next: AutoEvolveCenterSnapshot = {
      runs: [{ repo: 'repo-a', startsUsed: 1, maxStarts: 2, deadlineAt: 9, paused: false }],
      items: [],
      policies: []
    }
    feed.applyResult(ok(next))
    expect(a.messages.at(-1)?.snapshot?.runs).toHaveLength(1)
    expect(b.messages.at(-1)?.snapshot?.runs).toHaveLength(1)
    expect(calls).toHaveLength(1)
  })

  it('publishes cleared state when a non-snapshot result lands after a config switch', async () => {
    let fingerprint = 'cfg-1'
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot, () => fingerprint)
    const { messages, sender } = collect()
    feed.subscribe(sender)
    await tick()
    calls[0].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()
    expect(messages.at(-1)?.snapshot).toEqual(SNAPSHOT)

    fingerprint = 'cfg-2'
    feed.applyResult({
      status: 'ok',
      tickLog: { configured: true, available: true, truncated: false, entries: [] }
    })

    const last = messages.at(-1)
    expect(last?.configVersion).toBe('cfg-2')
    expect(last?.snapshot).toBeNull()
    expect(last?.status).toBe('loading')
  })

  it('discards a read that returns after the config switched and re-reads', async () => {
    let fingerprint = 'cfg-1'
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot, () => fingerprint)
    const a = collect()
    const b = collect()
    feed.subscribe(a.sender)
    feed.subscribe(b.sender)
    await tick()

    // Read A is in flight under cfg-1 when the runtime switches to cfg-2.
    fingerprint = 'cfg-2'
    const staleSnapshot: AutoEvolveCenterSnapshot = {
      runs: [{ repo: 'old', startsUsed: 9, maxStarts: 9, deadlineAt: 1, paused: false }],
      items: [],
      policies: []
    }
    calls[0].resolve({ result: ok(staleSnapshot), configVersion: 'cfg-1' })
    await tick()

    // Neither subscriber ever saw the superseded read applied; a follow-up
    // under the live config was issued instead.
    for (const { messages } of [a, b]) {
      expect(messages.some((m) => m.snapshot === staleSnapshot)).toBe(false)
      expect(messages.at(-1)?.configVersion).toBe('cfg-2')
    }
    expect(calls).toHaveLength(2)

    const fresh: AutoEvolveCenterSnapshot = { runs: [], items: [], policies: [] }
    calls[1].resolve({ result: ok(fresh), configVersion: 'cfg-2' })
    await tick()
    expect(a.messages.at(-1)?.snapshot).toEqual(fresh)
    expect(b.messages.at(-1)?.snapshot).toEqual(fresh)
  })

  it('drops an in-flight read superseded by an operation result', async () => {
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot)
    const { messages, sender } = collect()
    feed.subscribe(sender)
    await tick()

    const v1: AutoEvolveCenterSnapshot = {
      runs: [{ repo: 'old', startsUsed: 1, maxStarts: 2, deadlineAt: 9, paused: false }],
      items: [],
      policies: []
    }
    calls[0].resolve({ result: ok(v1), configVersion: 'cfg-1' })
    await tick()

    // A second read is in flight when the operation completes first.
    void feed.refresh()
    await tick()
    expect(calls).toHaveLength(2)
    const v2: AutoEvolveCenterSnapshot = {
      runs: [{ repo: 'new', startsUsed: 1, maxStarts: 2, deadlineAt: 9, paused: false }],
      items: [],
      policies: []
    }
    feed.applyResult(ok(v2), 'cfg-1')
    expect(messages.at(-1)?.snapshot).toEqual(v2)

    // The older read lands last: it must not roll the operation result back.
    calls[1].resolve({ result: ok(v1), configVersion: 'cfg-1' })
    await tick()
    expect(messages.at(-1)?.snapshot).toEqual(v2)
    // The operation result is already newer; no compensating re-read.
    expect(calls).toHaveLength(2)
  })

  it('drops a failure that lands after the config switched', async () => {
    let fingerprint = 'cfg-1'
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot, () => fingerprint)
    const { messages, sender } = collect()
    feed.subscribe(sender)
    await tick()

    fingerprint = 'cfg-2'
    calls[0].reject(new Error('old runtime down'))
    await tick()

    expect(messages.some((m) => m.error === 'old runtime down')).toBe(false)
    expect(calls).toHaveLength(2)
    calls[1].resolve({ result: ok(), configVersion: 'cfg-2' })
    await tick()
    expect(messages.at(-1)?.status).toBe('ok')
  })

  it('drops an operation result issued under a replaced config', async () => {
    const { fetchSnapshot, calls } = deferredFetch()
    const feed = makeFeed(fetchSnapshot)
    const { messages, sender } = collect()
    feed.subscribe(sender)
    await tick()
    calls[0].resolve({ result: ok(), configVersion: 'cfg-1' })
    await tick()
    const before = messages.length

    feed.applyResult(
      ok({
        runs: [{ repo: 'x', startsUsed: 1, maxStarts: 1, deadlineAt: 1, paused: false }],
        items: [],
        policies: []
      }),
      'cfg-old'
    )
    expect(messages).toHaveLength(before)
  })

  it('surfaces unconfigured and hides it again when config appears', async () => {
    let fingerprint = ''
    const fetchSnapshot = vi.fn<AutoEvolveCenterFeedFetch>(async () => ({
      result: { status: 'unconfigured' },
      configVersion: fingerprint
    }))
    const feed = new AutoEvolveCenterSnapshotFeed({
      fetchSnapshot,
      configVersion: () => fingerprint,
      now: () => 1,
      pollIntervalMs: 60_000
    })
    const { messages, sender } = collect()
    feed.subscribe(sender)
    await tick()
    await tick()

    expect(messages.at(-1)?.status).toBe('unconfigured')
    expect(messages.at(-1)?.configVersion).toBe('')

    fingerprint = 'cfg-9'
    fetchSnapshot.mockImplementation(async () => ({ result: ok(), configVersion: 'cfg-9' }))
    await feed.refresh()

    expect(messages.at(-1)?.status).toBe('ok')
    expect(messages.at(-1)?.configVersion).toBe('cfg-9')
  })
})
