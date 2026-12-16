import { beforeEach, describe, expect, it, vi } from 'vitest'

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn<
    (
      file: string,
      args: string[],
      options: {
        cwd: string
        cols: number
        rows: number
        env?: Record<string, string | undefined>
      }
    ) => unknown
  >()
}))

vi.mock('node-pty', () => ({
  spawn: spawnMock
}))

import type * as CliCommandResolution from '../../shared/node-cli-command-resolution'

vi.mock('../../shared/node-cli-command-resolution', async (importActual) => {
  const actual = await importActual<typeof CliCommandResolution>()
  return { ...actual, resolveCliCommand: () => 'devin' }
})

import { probeDevinQuotaWindows } from './devin-quota-prober'
import { getActiveHiddenRateLimitPtyCount } from '../rate-limits/hidden-pty-cleanup'

const BANNER = 'Pro · 55% remaining (resets in 4d 18h)'
const PANEL = [
  'Daily   ■■■■■■■■■■■■■■■■■■■■ 35% used · resets in 23h 6m',
  'Weekly  ■■■■■■■■■■■■■■■■■■■■ 45% used · resets in 4d 18h'
].join('\n')

function makeDisposable() {
  return { dispose: vi.fn() }
}

type MockTerm = {
  onData: ReturnType<typeof vi.fn>
  onExit: ReturnType<typeof vi.fn>
  write: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
}

function makeMockTerm(): MockTerm & {
  emitData: (data: string) => void
  emitExit: () => void
} {
  let dataHandler: ((data: string) => void) | null = null
  let exitHandler: (() => void) | null = null
  return {
    onData: vi.fn((handler: (data: string) => void) => {
      dataHandler = handler
      return makeDisposable()
    }),
    onExit: vi.fn((handler: () => void) => {
      exitHandler = handler
      return makeDisposable()
    }),
    write: vi.fn(),
    kill: vi.fn(),
    emitData: (data: string) => dataHandler?.(data),
    emitExit: () => exitHandler?.()
  }
}

describe('probeDevinQuotaWindows', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    spawnMock.mockReset()
  })

  it('waits for the banner, sends /usage, and resolves the parsed panel', async () => {
    const term = makeMockTerm()
    const killMock = term.kill
    spawnMock.mockReturnValue(term)

    const resultPromise = probeDevinQuotaWindows()
    await vi.advanceTimersByTimeAsync(0)
    expect(spawnMock).toHaveBeenCalled()
    const [spawnFile, spawnArgs, spawnOptions] = spawnMock.mock.calls[0] ?? []
    expect(spawnFile).toBe('devin')
    expect(spawnArgs).toEqual(['--respect-workspace-trust=false'])
    expect(spawnOptions?.cols).toBe(120)
    expect(spawnOptions?.cwd).toContain('rate-limit-pty-cwd')

    term.emitData(`\u001b[32m ${BANNER}\u001b[0m\n`)
    expect(term.write).toHaveBeenCalledWith('/usage')
    await vi.advanceTimersByTimeAsync(800)
    expect(term.write).toHaveBeenCalledWith('\r')

    term.emitData(`${PANEL}\n`)
    await vi.advanceTimersByTimeAsync(1_500)

    await expect(resultPromise).resolves.toEqual({
      primaryWindow: expect.objectContaining({ usedPercent: 35, provenance: 'explicit' }),
      secondaryWindow: expect.objectContaining({ usedPercent: 45, provenance: 'explicit' })
    })
    expect(killMock).toHaveBeenCalled()
    expect(getActiveHiddenRateLimitPtyCount()).toBe(0)
  })

  it('sends /usage on the banner fallback when the banner never paints', async () => {
    const term = makeMockTerm()
    spawnMock.mockReturnValue(term)

    const resultPromise = probeDevinQuotaWindows()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(term.write).toHaveBeenCalledWith('/usage')
    await vi.advanceTimersByTimeAsync(800)
    expect(term.write).toHaveBeenCalledWith('\r')

    term.emitData(`${PANEL}\n`)
    await vi.advanceTimersByTimeAsync(1_500)

    await expect(resultPromise).resolves.toMatchObject({
      primaryWindow: { usedPercent: 35 }
    })
  })

  it('resolves null on timeout and still kills the PTY', async () => {
    const term = makeMockTerm()
    const killMock = term.kill
    spawnMock.mockReturnValue(term)

    const resultPromise = probeDevinQuotaWindows()
    await vi.advanceTimersByTimeAsync(0)
    term.emitData('plain shell output, no quota\n')

    await vi.advanceTimersByTimeAsync(45_000)
    await expect(resultPromise).resolves.toBeNull()
    expect(killMock).toHaveBeenCalled()
    expect(getActiveHiddenRateLimitPtyCount()).toBe(0)
  })

  it('resolves whatever parsed when the PTY exits early', async () => {
    const term = makeMockTerm()
    spawnMock.mockReturnValue(term)

    const resultPromise = probeDevinQuotaWindows()
    await vi.advanceTimersByTimeAsync(0)
    term.emitData(`${BANNER}\n${PANEL}\n`)
    term.emitExit()

    await expect(resultPromise).resolves.toMatchObject({
      primaryWindow: { usedPercent: 35 },
      secondaryWindow: { usedPercent: 45 }
    })
  })

  it('resolves null when the spawn itself fails', async () => {
    spawnMock.mockImplementation(() => {
      throw new Error('spawn failed')
    })
    await expect(probeDevinQuotaWindows()).resolves.toBeNull()
  })

  it('kills the PTY and resolves null when the signal aborts', async () => {
    const term = makeMockTerm()
    const killMock = term.kill
    spawnMock.mockReturnValue(term)
    const controller = new AbortController()

    const resultPromise = probeDevinQuotaWindows({ signal: controller.signal })
    await vi.advanceTimersByTimeAsync(0)
    expect(getActiveHiddenRateLimitPtyCount()).toBe(1)

    controller.abort()
    await expect(resultPromise).resolves.toBeNull()
    expect(killMock).toHaveBeenCalled()
    expect(getActiveHiddenRateLimitPtyCount()).toBe(0)
  })
})
