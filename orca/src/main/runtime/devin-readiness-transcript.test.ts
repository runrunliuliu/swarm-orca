import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { extractLastOscTitle } from '../../shared/osc-title-extraction'
import { readRuntimeFixture, replayTranscript } from './agent-transcript-replay-test-harness'
import { isDevinComposerReady } from './devin-terminal-readiness'
import { isQuietReadyScreenBody } from './terminal-wait-detection'
import { evaluateTuiIdle, type TuiIdleEvaluationInput } from './tui-idle-evidence'
import { RuntimeTerminalIdlePolls } from './runtime-terminal-idle-polls'
import { RuntimeTerminalWait } from './runtime-terminal-wait'
import { RuntimeTerminalWaiterRegistry } from './runtime-terminal-waiter-registry'
import { makeTuiIdlePty, errorMessage } from './tui-idle-wait-test-harness'

// #465: Devin's OSC title `devin: <cwd>` classifies idle from exec, so a cold start that
// stays quiet past the quiescence window used to satisfy tui-idle before the composer
// mounted — and the startup prompt was pasted into a TUI that discarded it. The captured
// transcript (devin-composer-ready.txt, devin 3000.16.16) is the evidence for what "the
// composer is up" looks like.

const QUIESCENCE_MS = 3000
const POLL_INTERVAL_MS = 2000
const HANDLE = 'terminal-1'

const COMPOSER_SCREEN = [
  '⠀⣴⣾⣶⡄⠀⠀⠀⠀',
  '⠀⠛⠿⠟⠻⣶⣾⣶⡄  Devin CLI',
  '⠀⣤⣶⣦⣴⠿⢿⠿⠃  v3000.16.16',
  '⠀⠻⢿⠿⠃⠀⠀⠀⠀',
  '',
  ' ❭ Ask Devin to build features, fix bugs, or work on your code',
  '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  'SWE-2 Flash Medium                                                                                     Pro · 33% remaining (resets in 4d 4h)'
]

const STARTUP_SCREEN = ['⠀⣴⣾⣶⡄⠀⠀⠀⠀', '⠀⠛⠿⠟⠻⣶⣾⣶⡄  Devin CLI', '⠀⣤⣶⣦⣴⠿⢿⠿⠃  v3000.16.16', '⠀⠻⢿⠿⠃⠀⠀⠀⠀']

function idleInput(overrides: Partial<TuiIdleEvaluationInput> = {}): TuiIdleEvaluationInput {
  return {
    record: {
      lastAgentStatus: 'idle',
      lastOutputAt: Date.now() - QUIESCENCE_MS * 2,
      lastOscTitle: 'devin: scratch'
    },
    readTailBlockedReason: () => null,
    readPositiveBodyEvidence: () => false,
    readQuietReadyBodyEvidence: () => false,
    agent: 'devin',
    firstPartyStatus: null,
    quiescenceMs: QUIESCENCE_MS,
    ...overrides
  }
}

describe('captured Devin 3000.16.16 startup', () => {
  it('titles the pane with a name-only `devin: <cwd>` before the composer paints', () => {
    const title = extractLastOscTitle(readRuntimeFixture('devin-composer-ready'))
    expect(title).toMatch(/^devin: /)
  })

  it('reports the composer only once its placeholder row is on screen', async () => {
    let sawComposer = false
    let framesAfterComposer = 0
    for await (const frame of replayTranscript(
      readRuntimeFixture('devin-composer-ready'),
      120,
      40
    )) {
      const ready = isDevinComposerReady(frame.screenLines)
      if (ready) {
        sawComposer = true
        framesAfterComposer += 1
      } else {
        // Why: a composer seen and then lost would mean the rule fires on a transient frame.
        expect(sawComposer).toBe(false)
      }
      // The tier-1b body evidence must agree with the screen rule frame by frame.
      expect(isQuietReadyScreenBody(frame.waitText, 'devin', () => frame.screenLines)).toBe(ready)
    }
    expect(sawComposer).toBe(true)
    expect(framesAfterComposer).toBeGreaterThan(0)
  })

  it('does not report a composer on the banner-only startup screen', () => {
    expect(isDevinComposerReady(STARTUP_SCREEN)).toBe(false)
    expect(isDevinComposerReady(null)).toBe(false)
    expect(isDevinComposerReady(COMPOSER_SCREEN)).toBe(true)
    expect(isDevinComposerReady([' ❭ Ask Devin to build features…'])).toBe(true)
  })
})

describe('evaluateTuiIdle devin lane', () => {
  it('holds a quiet name-only title while the composer is not on screen', () => {
    // The #465 regression: `devin: scratch` + silence past quiescence used to be
    // ready-weak, which let the startup follow-up paste into a TUI still booting.
    expect(evaluateTuiIdle(idleInput())).toEqual({
      kind: 'pending',
      quietForeground: 'closed'
    })
  })

  it('settles once the composer screen is up and the stream is quiet', () => {
    expect(evaluateTuiIdle(idleInput({ readQuietReadyBodyEvidence: () => true }))).toEqual({
      kind: 'ready-strong'
    })
  })

  it('keeps waiting while the composer is up but the stream is still hot', () => {
    const verdict = evaluateTuiIdle(
      idleInput({
        record: {
          lastAgentStatus: 'idle',
          lastOutputAt: Date.now(),
          lastOscTitle: 'devin: scratch'
        },
        readQuietReadyBodyEvidence: () => true
      })
    )
    expect(verdict).toEqual({ kind: 'pending', quietForeground: 'closed' })
  })

  it('still settles on the explicit `Devin ready` title without any screen read', () => {
    expect(
      evaluateTuiIdle(
        idleInput({
          record: {
            lastAgentStatus: 'idle',
            lastOutputAt: Date.now(),
            lastOscTitle: 'Devin ready'
          }
        })
      )
    ).toEqual({ kind: 'ready-strong' })
  })

  it('keeps the working and permission semantics even with the composer on screen', () => {
    // Why the composer is present: it stays painted through a turn and behind an approval
    // prompt, so the screen must not outrank a working or permission title.
    const readyScreen = { readQuietReadyBodyEvidence: () => true }
    expect(
      evaluateTuiIdle(
        idleInput({
          record: {
            lastAgentStatus: 'working',
            lastOutputAt: Date.now() - QUIESCENCE_MS * 2,
            lastOscTitle: 'Devin'
          },
          ...readyScreen
        })
      )
    ).toEqual({ kind: 'working' })
    expect(
      evaluateTuiIdle(
        idleInput({
          record: {
            lastAgentStatus: 'permission',
            lastOutputAt: Date.now() - QUIESCENCE_MS * 2,
            lastOscTitle: 'Devin - action required'
          },
          ...readyScreen
        })
      )
    ).toEqual({ kind: 'pending', quietForeground: 'closed' })
  })
})

describe('tui-idle wait over a slow-starting Devin pane', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function createDevinWait(screenLines: () => readonly string[] | null) {
    const waiters = new RuntimeTerminalWaiterRegistry()
    const pty = makeTuiIdlePty({
      lastAgentStatus: 'idle',
      lastOscTitle: 'devin: scratch',
      lastOutputAt: Date.now() - QUIESCENCE_MS * 2
    })
    const polls = new RuntimeTerminalIdlePolls({
      quiescenceMs: QUIESCENCE_MS,
      intervalMs: POLL_INTERVAL_MS,
      getTabTitle: () => null,
      getAdoptedPtyIdleStatus: () => null,
      getPaneAgent: () => 'devin',
      getFirstPartyAgentStatus: () => null,
      readScreenLines: screenLines,
      readVisibleScreen: () => null,
      getForegroundProcess: () => Promise.resolve('devin'),
      hasCommandPainted: () => true,
      getLiveLeaf: (leaf) => leaf,
      resolve: (waiter, result) => waiters.resolve(waiter, result)
    })
    const wait = new RuntimeTerminalWait(
      {
        quiescenceMs: QUIESCENCE_MS,
        getTabTitle: () => null,
        getAdoptedPtyIdleStatus: () => null,
        getPaneAgent: () => 'devin',
        getFirstPartyAgentStatus: () => null,
        readScreenLines: screenLines,
        defaultTimeoutMs: 60_000,
        getLivePty: () => ({ pty }),
        getLiveLeaf: () => {
          throw new Error('leaf path unused')
        },
        startVisibleReadProbe: vi.fn()
      },
      waiters,
      polls
    )
    return { wait }
  }

  function watch(promise: Promise<unknown>) {
    const settled = vi.fn()
    void promise.then(
      (value) => settled({ ok: value }),
      (error) => settled({ error: errorMessage(error) })
    )
    return settled
  }

  it('does not settle on the quiet name-only title, then settles when the composer paints', async () => {
    let screen: readonly string[] | null = STARTUP_SCREEN
    const { wait } = createDevinWait(() => screen)
    const settled = watch(wait.wait(HANDLE, { condition: 'tui-idle', timeoutMs: 60_000 }))

    // Silence well past the quiescence window with no composer on screen: the old
    // ready-weak lane settled here and the startup prompt was lost.
    await vi.advanceTimersByTimeAsync(QUIESCENCE_MS + POLL_INTERVAL_MS * 3)
    expect(settled).not.toHaveBeenCalled()

    screen = COMPOSER_SCREEN
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(settled).toHaveBeenCalledWith({ ok: expect.objectContaining({ satisfied: true }) })
  })
})
