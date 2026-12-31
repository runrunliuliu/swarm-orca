import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DevinEmptyResponseRetryTracker,
  DEVIN_EMPTY_RESPONSE_BREAKER_TEXT,
  DEVIN_EMPTY_RESPONSE_RETRY_TEXT,
  resolveDevinEmptyResponseRetryConfig
} from './devin-empty-response-retry'
import type { DevinEmptyResponseRetryConfig } from './devin-empty-response-retry'
import type { TuiAgent } from '../../shared/tui-agent'

// #791: Devin CLI EmptyResponse (`Model returned no response`) auto fast-retry
// with a hard circuit breaker. The tracker is fed normalized PTY chunks; the
// composer-ready screen and tail bottom are injected like the runtime's own
// readLiveTerminalScreenLines / wait-text seams.

const PTY = 'pty-devin-1'
const DEBOUNCE_MS = 100
const QUIET_MS = 5_000

const MARKER =
  '▲ Model returned no response\n' +
  'The model ended its turn without a response. Send a message to continue.\n'

const COMPOSER_LINES = [
  '⠀⣴⣾⣶⡄⠀⠀⠀⠀',
  ' ❭ Ask Devin to build features, fix bugs, or work on your code',
  'SWE-2 Flash Medium    Pro · 33% remaining'
]
const BUSY_LINES = ['⠋ Devin is working…', 'esc to interrupt']

function testConfig(overrides: Partial<DevinEmptyResponseRetryConfig> = {}) {
  return {
    enabled: true,
    maxRetries: 3,
    debounceMs: DEBOUNCE_MS,
    quietMs: QUIET_MS,
    retryText: DEVIN_EMPTY_RESPONSE_RETRY_TEXT,
    breakerText: DEVIN_EMPTY_RESPONSE_BREAKER_TEXT,
    ...overrides
  }
}

function makeTracker(config: DevinEmptyResponseRetryConfig = testConfig()) {
  const writeInput = vi.fn((_ptyId: string, _data: string) => true)
  const screen = { current: COMPOSER_LINES as readonly string[] | null }
  const tail = { current: MARKER as string | null }
  const tracker = new DevinEmptyResponseRetryTracker({
    getConfig: () => config,
    writeInput,
    readScreenLines: () => screen.current,
    readTailBottom: () => tail.current
  })
  return { tracker, writeInput, screen, tail }
}

function emit(
  tracker: DevinEmptyResponseRetryTracker,
  agent: TuiAgent | null,
  ptyId: string,
  text: string
): void {
  tracker.observePtyOutput(ptyId, agent, text)
}

describe('DevinEmptyResponseRetryTracker', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('auto-sends one continue after a single EmptyResponse, then resets on a resolved turn', () => {
    const { tracker, writeInput, tail } = makeTracker(testConfig({ maxRetries: 1 }))
    emit(tracker, 'devin', PTY, `working…\n${MARKER}`)
    vi.advanceTimersByTime(DEBOUNCE_MS)
    expect(writeInput).toHaveBeenCalledTimes(1)
    expect(writeInput).toHaveBeenLastCalledWith(PTY, `${DEVIN_EMPTY_RESPONSE_RETRY_TEXT}\r`)

    // Turn resolves: real output streams, then quiet past the outcome window.
    tail.current = 'assistant reply line\n ❭ Ask Devin to build features'
    emit(tracker, 'devin', PTY, 'assistant reply line\n')
    emit(tracker, 'devin', PTY, 'more output\n')
    vi.advanceTimersByTime(QUIET_MS + 1)

    // A later, unrelated EmptyResponse starts a fresh streak and retries again.
    tail.current = MARKER
    emit(tracker, 'devin', PTY, MARKER)
    vi.advanceTimersByTime(DEBOUNCE_MS)
    expect(writeInput).toHaveBeenCalledTimes(2)
    tracker.dispose()
  })

  it('hard-stops after maxRetries consecutive EmptyResponses', () => {
    const { tracker, writeInput } = makeTracker(testConfig({ maxRetries: 2 }))
    for (let cycle = 0; cycle < 4; cycle += 1) {
      emit(tracker, 'devin', PTY, MARKER)
      vi.advanceTimersByTime(DEBOUNCE_MS)
    }
    expect(writeInput).toHaveBeenCalledTimes(2)
    expect(writeInput).toHaveBeenNthCalledWith(1, PTY, `${DEVIN_EMPTY_RESPONSE_RETRY_TEXT}\r`)
    expect(writeInput).toHaveBeenNthCalledWith(2, PTY, `${DEVIN_EMPTY_RESPONSE_RETRY_TEXT}\r`)
    vi.advanceTimersByTime(QUIET_MS * 2)
    expect(writeInput).toHaveBeenCalledTimes(2)
    tracker.dispose()
  })

  it('uses the breaker prompt on the final allowed attempt when maxRetries >= 3', () => {
    const { tracker, writeInput } = makeTracker(testConfig({ maxRetries: 3 }))
    for (let cycle = 0; cycle < 3; cycle += 1) {
      emit(tracker, 'devin', PTY, MARKER)
      vi.advanceTimersByTime(DEBOUNCE_MS)
    }
    expect(writeInput).toHaveBeenCalledTimes(3)
    expect(writeInput).toHaveBeenNthCalledWith(3, PTY, `${DEVIN_EMPTY_RESPONSE_BREAKER_TEXT}\r`)
    emit(tracker, 'devin', PTY, MARKER)
    vi.advanceTimersByTime(DEBOUNCE_MS * 3)
    expect(writeInput).toHaveBeenCalledTimes(3)
    tracker.dispose()
  })

  it('counts a marker split across chunks exactly once', () => {
    const { tracker, writeInput } = makeTracker()
    emit(tracker, 'devin', PTY, 'work\n▲ Model returned no res')
    emit(
      tracker,
      'devin',
      PTY,
      'ponse\nThe model ended its turn without a response. Send a message to continue.\n'
    )
    vi.advanceTimersByTime(DEBOUNCE_MS)
    expect(writeInput).toHaveBeenCalledTimes(1)
    tracker.dispose()
  })

  it('does not retrigger on retained tail text or partial marker fragments', () => {
    const { tracker, writeInput } = makeTracker()
    emit(tracker, 'devin', PTY, MARKER)
    vi.advanceTimersByTime(DEBOUNCE_MS)
    expect(writeInput).toHaveBeenCalledTimes(1)
    // Ordinary output keeps flowing; neither the remembered marker nor a lone
    // phrase fragment in new chunks may arm another retry.
    emit(tracker, 'devin', PTY, 'The model ended its turn\n')
    emit(tracker, 'devin', PTY, 'model returned no\n')
    emit(tracker, 'devin', PTY, 'ordinary output\n')
    vi.advanceTimersByTime(DEBOUNCE_MS * 4)
    expect(writeInput).toHaveBeenCalledTimes(1)
    tracker.dispose()
  })

  it('cancels the pending retry when the user types or hits Ctrl-C', () => {
    const { tracker, writeInput } = makeTracker()
    emit(tracker, 'devin', PTY, MARKER)
    vi.advanceTimersByTime(DEBOUNCE_MS / 2)
    tracker.observePtyInput(PTY)
    vi.advanceTimersByTime(DEBOUNCE_MS * 4)
    expect(writeInput).not.toHaveBeenCalled()
    tracker.dispose()
  })

  it('ignores non-devin agents entirely', () => {
    const { tracker, writeInput } = makeTracker()
    for (const agent of ['codex', 'claude', null] as const) {
      emit(tracker, agent, PTY, MARKER)
    }
    vi.advanceTimersByTime(QUIET_MS * 2)
    expect(writeInput).not.toHaveBeenCalled()
    expect(tracker.trackedPtyCount).toBe(0)
    tracker.dispose()
  })

  it('cleans up timers and state when the PTY exits mid-debounce', () => {
    const { tracker, writeInput } = makeTracker()
    emit(tracker, 'devin', PTY, MARKER)
    tracker.observePtyExit(PTY)
    vi.advanceTimersByTime(QUIET_MS * 2)
    expect(writeInput).not.toHaveBeenCalled()
    expect(tracker.trackedPtyCount).toBe(0)
    expect(tracker.activeTimerCount).toBe(0)
    tracker.dispose()
  })

  it('never injects while a modal owns the screen, then retries on a fresh marker', () => {
    const { tracker, writeInput, screen } = makeTracker()
    screen.current = BUSY_LINES
    emit(tracker, 'devin', PTY, MARKER)
    // Past every bounded readiness re-check: the pending send is dropped.
    vi.advanceTimersByTime(DEBOUNCE_MS * 10)
    expect(writeInput).not.toHaveBeenCalled()
    // A new EmptyResponse after the composer returns arms a fresh retry.
    screen.current = COMPOSER_LINES
    emit(tracker, 'devin', PTY, MARKER)
    vi.advanceTimersByTime(DEBOUNCE_MS * 2)
    expect(writeInput).toHaveBeenCalledTimes(1)
    tracker.dispose()
  })

  it('sends once the composer read becomes ready inside the re-check window', () => {
    const { tracker, writeInput, screen } = makeTracker()
    screen.current = BUSY_LINES
    emit(tracker, 'devin', PTY, MARKER)
    // Fires at +100 (busy, wait 1) and +200 (busy, wait 2); flip to ready at +250.
    vi.advanceTimersByTime(DEBOUNCE_MS * 2 + 50)
    screen.current = COMPOSER_LINES
    emit(tracker, 'devin', PTY, 'repaint\n')
    vi.advanceTimersByTime(DEBOUNCE_MS * 2)
    expect(writeInput).toHaveBeenCalledTimes(1)
    expect(writeInput).toHaveBeenLastCalledWith(PTY, `${DEVIN_EMPTY_RESPONSE_RETRY_TEXT}\r`)
    tracker.dispose()
  })

  it('does not send when the tail no longer ends in the EmptyResponse error', () => {
    const { tracker, writeInput, tail } = makeTracker()
    emit(tracker, 'devin', PTY, MARKER)
    tail.current = 'self-recovered assistant output\n ❭ Ask Devin to build features'
    emit(tracker, 'devin', PTY, 'recovered on its own\n')
    vi.advanceTimersByTime(DEBOUNCE_MS * 3)
    expect(writeInput).not.toHaveBeenCalled()
    tracker.dispose()
  })

  it('sends nothing while disabled', () => {
    const { tracker, writeInput } = makeTracker(testConfig({ enabled: false }))
    emit(tracker, 'devin', PTY, MARKER)
    vi.advanceTimersByTime(QUIET_MS * 2)
    expect(writeInput).not.toHaveBeenCalled()
    tracker.dispose()
  })
})

describe('resolveDevinEmptyResponseRetryConfig', () => {
  const ENV_KEYS = [
    'ORCA_DEVIN_EMPTY_RESPONSE_RETRY',
    'ORCA_DEVIN_EMPTY_RESPONSE_MAX_RETRIES'
  ] as const
  const saved = new Map<string, string | undefined>()

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved.set(key, process.env[key])
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key)
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  })

  it('defaults to enabled with 3 retries', () => {
    const config = resolveDevinEmptyResponseRetryConfig()
    expect(config.enabled).toBe(true)
    expect(config.maxRetries).toBe(3)
  })

  it('honors the disable switch and retry cap', () => {
    process.env.ORCA_DEVIN_EMPTY_RESPONSE_RETRY = '0'
    process.env.ORCA_DEVIN_EMPTY_RESPONSE_MAX_RETRIES = '5'
    const disabled = resolveDevinEmptyResponseRetryConfig()
    expect(disabled.enabled).toBe(false)
    delete process.env.ORCA_DEVIN_EMPTY_RESPONSE_RETRY
    const capped = resolveDevinEmptyResponseRetryConfig()
    expect(capped.enabled).toBe(true)
    expect(capped.maxRetries).toBe(5)
  })
})
