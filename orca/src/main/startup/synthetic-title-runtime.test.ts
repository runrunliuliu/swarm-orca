import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { detectAgentStatusFromTitle } from '../../shared/agent-detection'
import { createTerminalTitleTracker } from '../../shared/terminal-output-side-effects'
import {
  getSyntheticAgentTitleProfile,
  type SyntheticAgentTitleProfile
} from '../../shared/synthetic-agent-title'
import { RuntimeTerminalAgentStatusQuery } from '../runtime/runtime-terminal-agent-status-query'
import type { RuntimePtyWorktreeRecord } from '../runtime/runtime-terminal-state-records'
import {
  driveSyntheticTitleFromHook,
  initializeSyntheticTitleRuntime,
  stopAllSyntheticTitleSpinners
} from './synthetic-title-runtime'

const DEVIN_PROFILE = getSyntheticAgentTitleProfile('devin')
if (!DEVIN_PROFILE) {
  throw new Error('devin synthetic title profile missing')
}
const DEVIN: SyntheticAgentTitleProfile = DEVIN_PROFILE

const h = vi.hoisted(() => {
  const ptyIds = new Map<string, string>()
  const subs = {
    statusDrop: new Set<(paneKey: string) => void>(),
    paneStatusClear: new Set<(clear: { paneKey?: string }) => void>(),
    authorityTransfer: new Set<(transfer: { fromPaneKey: string; toPaneKey: string }) => void>(),
    teardown: new Set<(paneKey: string) => void>()
  }
  const box: { mainWindow: unknown; runtime: unknown; store: unknown } = {
    mainWindow: null,
    runtime: null,
    store: null
  }
  return { ptyIds, subs, box }
})

vi.mock('../ipc/pty', () => ({
  getPtyIdForPaneKey: (paneKey: string) => h.ptyIds.get(paneKey),
  registerPaneKeyTeardownListener: (listener: (paneKey: string) => void) => {
    h.subs.teardown.add(listener)
    return () => h.subs.teardown.delete(listener)
  }
}))

vi.mock('../agent-hooks/server', () => ({
  agentHookServer: {
    subscribeStatusDrop: (listener: (paneKey: string) => void) => {
      h.subs.statusDrop.add(listener)
      return () => h.subs.statusDrop.delete(listener)
    },
    subscribePaneStatusClear: (listener: (clear: { paneKey?: string }) => void) => {
      h.subs.paneStatusClear.add(listener)
      return () => h.subs.paneStatusClear.delete(listener)
    },
    subscribePaneAuthorityTransfer: (listener: (transfer: {
      fromPaneKey: string
      toPaneKey: string
    }) => void) => {
      h.subs.authorityTransfer.add(listener)
      return () => h.subs.authorityTransfer.delete(listener)
    }
  }
}))

vi.mock('./main-process-state', () => ({ mainProcessState: h.box }))
vi.mock('../synthetic-title-frame-routing', () => ({
  shouldCopySyntheticTitleFrameToPtyData: () => false
}))

function makeRuntime() {
  const trackers = new Map<string, ReturnType<typeof createTerminalTitleTracker>>()
  const trackerFor = (ptyId: string) => {
    let tracker = trackers.get(ptyId)
    if (!tracker) {
      tracker = createTerminalTitleTracker({})
      trackers.set(ptyId, tracker)
    }
    return tracker
  }
  return {
    ingestSyntheticTitleFrame: vi.fn((ptyId: string, data: string) => {
      trackerFor(ptyId).applySyntheticTitleFrame(data)
    }),
    getLastTrackedTitleForPty: vi.fn(
      (ptyId: string) => trackers.get(ptyId)?.getLastNormalizedTitle() ?? null
    ),
    feedRealTitle: (ptyId: string, title: string) => {
      trackerFor(ptyId).handleChunk(`\x1b]0;${title}\x07`)
    },
    lastTitle: (ptyId: string) => trackers.get(ptyId)?.getLastNormalizedTitle() ?? null
  }
}
type FakeRuntime = ReturnType<typeof makeRuntime>

let runtime: FakeRuntime

function agentStatusForTitle(ptyId: string) {
  const pty = {
    ptyId,
    connected: true,
    lastOscTitle: runtime.lastTitle(ptyId),
    lastOscTitleAt: 5,
    lastAgentStatus: null,
    lastAgentStatusObservedLive: true,
    title: null,
    titleUpdatedAt: null,
    tailBuffer: [],
    tailPartialLine: '',
    preview: '',
    waitBlockedAt: null
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the query only reads the title/liveness fields stubbed above; the full PTY record is irrelevant to this path.
  } as unknown as RuntimePtyWorktreeRecord
  const query = new RuntimeTerminalAgentStatusQuery({
    getController: () => null,
    getLivePty: () => ({ pty }),
    getLiveLeaf: () => {
      throw new Error('unexpected leaf lookup')
    },
    getPrimaryLeaf: () => null,
    getTabTitle: () => null,
    getExplicitStatus: () => null,
    getLifecycleStatus: () => null,
    isRunning: async () => false
  })
  return query.getStatus('handle-1')
}

function emitStatusDrop(paneKey: string): void {
  for (const listener of h.subs.statusDrop) {
    listener(paneKey)
  }
}

function emitAuthorityTransfer(fromPaneKey: string, toPaneKey: string): void {
  for (const listener of h.subs.authorityTransfer) {
    listener({ fromPaneKey, toPaneKey })
  }
}

beforeAll(() => {
  initializeSyntheticTitleRuntime()
})

beforeEach(() => {
  vi.useFakeTimers()
  h.ptyIds.clear()
  runtime = makeRuntime()
  h.box.runtime = runtime
  h.box.mainWindow = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    webContents: { send: vi.fn() }
  }
  h.box.store = { getSettings: () => ({}) }
  stopAllSyntheticTitleSpinners()
})

afterEach(() => {
  stopAllSyntheticTitleSpinners()
  vi.useRealTimers()
})

describe('synthetic title spinner authority lifecycle (#632)', () => {
  it('stops ticking and clears the frozen working title when the status row is dropped', async () => {
    h.ptyIds.set('pane-a', 'pty-1')

    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)
    vi.advanceTimersByTime(160)

    expect(detectAgentStatusFromTitle(runtime.lastTitle('pty-1') ?? '')).toBe('working')
    await expect(agentStatusForTitle('pty-1')).resolves.toMatchObject({
      isRunningAgent: true,
      status: 'working'
    })

    const callsBeforeDrop = runtime.ingestSyntheticTitleFrame.mock.calls.length
    emitStatusDrop('pane-a')

    // The forced idle frame replaced the frozen braille title; nothing keeps ticking.
    expect(runtime.lastTitle('pty-1')).toBe('Devin ready')
    expect(detectAgentStatusFromTitle(runtime.lastTitle('pty-1') ?? '')).toBe('idle')
    vi.advanceTimersByTime(2_000)
    expect(runtime.ingestSyntheticTitleFrame.mock.calls.length).toBe(callsBeforeDrop + 1)
    await expect(agentStatusForTitle('pty-1')).resolves.toMatchObject({
      isRunningAgent: true,
      status: 'idle'
    })
  })

  it('retires the spinner on a pane-scoped status clear the same way', () => {
    h.ptyIds.set('pane-a', 'pty-1')
    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)

    for (const listener of h.subs.paneStatusClear) {
      listener({ paneKey: 'pane-a' })
    }

    expect(runtime.lastTitle('pty-1')).toBe('Devin ready')
    vi.advanceTimersByTime(1_000)
    const lastCall = runtime.ingestSyntheticTitleFrame.mock.calls.at(-1)
    expect(lastCall?.[1]).toBe('\x1b]0;Devin ready\x07')
  })

  it('never overwrites a real OSC title that landed after the last spinner frame', () => {
    h.ptyIds.set('pane-a', 'pty-1')
    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)
    vi.advanceTimersByTime(80)
    runtime.feedRealTitle('pty-1', 'Devin - reviewing the diff')

    const callsBeforeDrop = runtime.ingestSyntheticTitleFrame.mock.calls.length
    emitStatusDrop('pane-a')

    expect(runtime.ingestSyntheticTitleFrame.mock.calls.length).toBe(callsBeforeDrop)
    expect(runtime.lastTitle('pty-1')).toBe('Devin - reviewing the diff')
  })

  it('keeps PTY teardown on the plain stop path — no title frame is fabricated', () => {
    h.ptyIds.set('pane-a', 'pty-1')
    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)

    for (const listener of h.subs.teardown) {
      listener('pane-a')
    }

    expect(runtime.lastTitle('pty-1')).not.toBe('Devin ready')
    vi.advanceTimersByTime(500)
    const frames = runtime.ingestSyntheticTitleFrame.mock.calls.map((call) => call[1])
    expect(frames.every((frame) => frame.includes('Devin'))).toBe(true)
    expect(frames.some((frame) => frame.includes('ready'))).toBe(false)
  })

  it('migrates the spinner to the new pane key on same-PTY authority transfer', () => {
    h.ptyIds.set('pane-a', 'pty-1')
    h.ptyIds.set('pane-b', 'pty-1')
    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)
    vi.advanceTimersByTime(80)

    emitAuthorityTransfer('pane-a', 'pane-b')
    const callsAfterTransfer = runtime.ingestSyntheticTitleFrame.mock.calls.length
    vi.advanceTimersByTime(160)

    // The spinner kept animating under the destination key on the same PTY.
    expect(runtime.ingestSyntheticTitleFrame.mock.calls.length).toBeGreaterThan(
      callsAfterTransfer
    )
    expect(detectAgentStatusFromTitle(runtime.lastTitle('pty-1') ?? '')).toBe('working')

    // A `done` hook on the new key now reaches the migrated entry and stops it for good.
    driveSyntheticTitleFromHook('pane-b', 'done', DEVIN)
    const callsAfterDone = runtime.ingestSyntheticTitleFrame.mock.calls.length
    vi.advanceTimersByTime(2_000)
    expect(runtime.ingestSyntheticTitleFrame.mock.calls.length).toBe(callsAfterDone)
    expect(runtime.lastTitle('pty-1')).toBe('Devin ready')
  })

  it('retires the spinner on the original PTY when the transfer destination is another PTY', () => {
    h.ptyIds.set('pane-a', 'pty-1')
    h.ptyIds.set('pane-b', 'pty-2')
    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)

    emitAuthorityTransfer('pane-a', 'pane-b')

    // Our frozen frame is cleared on pty-1; pty-2 is never touched.
    expect(runtime.lastTitle('pty-1')).toBe('Devin ready')
    expect(runtime.lastTitle('pty-2')).toBeNull()
    expect(runtime.ingestSyntheticTitleFrame.mock.calls.every((call) => call[0] === 'pty-1')).toBe(
      true
    )
    vi.advanceTimersByTime(1_000)
    const spinnerFrames = runtime.ingestSyntheticTitleFrame.mock.calls.filter(
      (call) => call[1].includes('Devin') && !call[1].includes('ready')
    )
    expect(spinnerFrames.length).toBeLessThanOrEqual(2) // initial frame + first tick only
  })

  it('clears the frozen title when the pane mapping disappears under a live spinner', () => {
    h.ptyIds.set('pane-a', 'pty-1')
    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)
    h.ptyIds.delete('pane-a')

    vi.advanceTimersByTime(80)

    expect(runtime.lastTitle('pty-1')).toBe('Devin ready')
    vi.advanceTimersByTime(1_000)
    const frames = runtime.ingestSyntheticTitleFrame.mock.calls.map((call) => call[1])
    expect(frames.at(-1)).toBe('\x1b]0;Devin ready\x07')
  })

  it('retires the frozen frame on the old PTY when the pane remaps before the next tick', () => {
    h.ptyIds.set('pane-a', 'pty-1')
    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)
    vi.advanceTimersByTime(80)
    const callsBeforeRemap = runtime.ingestSyntheticTitleFrame.mock.calls.length

    // The pane→pty map moves to a different live PTY before the next 80ms tick.
    h.ptyIds.set('pane-a', 'pty-2')
    vi.advanceTimersByTime(160)

    // No stale tick may reach pty-2, and pty-1's frozen frame is cleared, not abandoned.
    const postRemapCalls = runtime.ingestSyntheticTitleFrame.mock.calls.slice(callsBeforeRemap)
    expect(postRemapCalls.every((call) => call[0] === 'pty-1')).toBe(true)
    expect(runtime.lastTitle('pty-1')).toBe('Devin ready')
    expect(runtime.lastTitle('pty-2')).toBeNull()
    vi.advanceTimersByTime(1_000)
    expect(
      runtime.ingestSyntheticTitleFrame.mock.calls
        .slice(callsBeforeRemap)
        .every((call) => call[0] === 'pty-1')
    ).toBe(true)
  })

  it('clears the old PTY frame when a replacement working hook arrives after a remap', () => {
    h.ptyIds.set('pane-a', 'pty-1')
    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)
    vi.advanceTimersByTime(80)

    h.ptyIds.set('pane-a', 'pty-2')
    driveSyntheticTitleFromHook('pane-a', 'working', DEVIN)

    // The stale entry was retired on pty-1 and rebuilt bound to pty-2.
    expect(runtime.lastTitle('pty-1')).toBe('Devin ready')
    expect(runtime.lastTitle('pty-2')).toMatch(/Devin/)
    vi.advanceTimersByTime(160)
    const pty2Frames = runtime.ingestSyntheticTitleFrame.mock.calls.filter(
      (call) => call[0] === 'pty-2'
    )
    expect(pty2Frames.length).toBeGreaterThan(1)
  })
})
