import { describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import { runBotSessionRestart, type BotSessionRestartDeps } from './bot-session-restart'
import type { BotLaunchTarget } from './bot-launch-target'

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the restart flow reads only id/title/worktreeId.
const TAB = { id: 't1', title: 'BOT', worktreeId: '__orca_bot__' } as TerminalTab
// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the restart flow reads only id/title/worktreeId.
const NEW_TAB = { id: 't2', title: 'BOT', worktreeId: '__orca_bot__' } as TerminalTab
const AGENT_TARGET: BotLaunchTarget = { kind: 'agent', agent: 'claude' }
const UNAVAILABLE_TARGET: BotLaunchTarget = {
  kind: 'unavailable',
  reason: 'routing-unavailable',
  detail: 'pool cooldown 30s'
}

function deps(overrides: Partial<BotSessionRestartDeps> = {}): {
  deps: BotSessionRestartDeps
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    deps: {
      resolveTarget: vi.fn(async () => {
        calls.push('resolve')
        return AGENT_TARGET
      }),
      snapshot: vi.fn(() => {
        calls.push('snapshot')
      }),
      stopTab: vi.fn(() => {
        calls.push('stop')
      }),
      launch: vi.fn(async () => {
        calls.push('launch')
        return NEW_TAB
      }),
      ...overrides
    }
  }
}

describe('runBotSessionRestart', () => {
  it('runs validate → snapshot → stop → launch in order', async () => {
    const { deps: d, calls } = deps()
    const result = await runBotSessionRestart({ tabId: 't1', tab: TAB, deps: d })
    expect(calls).toEqual(['resolve', 'snapshot', 'stop', 'launch'])
    expect(result).toEqual({ status: 'restarted', tab: NEW_TAB })
    expect(d.snapshot).toHaveBeenCalledWith(TAB)
    expect(d.stopTab).toHaveBeenCalledWith('t1')
  })

  it('never stops the old process when the new target is unavailable', async () => {
    const { deps: d, calls } = deps({
      resolveTarget: vi.fn(async () => {
        calls.push('resolve')
        return UNAVAILABLE_TARGET
      })
    })
    const result = await runBotSessionRestart({ tabId: 't1', tab: TAB, deps: d })
    expect(result.status).toBe('unavailable')
    expect(calls).toEqual(['resolve'])
    expect(d.stopTab).not.toHaveBeenCalled()
    expect(d.launch).not.toHaveBeenCalled()
  })

  it('propagates a resolve failure without touching the session', async () => {
    const { deps: d } = deps({
      resolveTarget: vi.fn(async () => {
        throw new Error('ipc down')
      })
    })
    await expect(runBotSessionRestart({ tabId: 't1', tab: TAB, deps: d })).rejects.toThrow(
      'ipc down'
    )
    expect(d.stopTab).not.toHaveBeenCalled()
  })

  it('reports failed when the validated launch cannot produce a tab', async () => {
    const { deps: d, calls } = deps({
      launch: vi.fn(async () => {
        calls.push('launch')
        return null
      })
    })
    const result = await runBotSessionRestart({ tabId: 't1', tab: TAB, deps: d })
    expect(result.status).toBe('failed')
    // The target validated, so the old PTY was already stopped per the safe order.
    expect(calls).toEqual(['resolve', 'snapshot', 'stop', 'launch'])
  })

  it('releases the target reservation when a post-resolve step throws', async () => {
    const releaseTarget = vi.fn()
    const { deps: d } = deps({
      stopTab: vi.fn(() => {
        throw new Error('pty kill failed')
      }),
      releaseTarget
    })
    await expect(runBotSessionRestart({ tabId: 't1', tab: TAB, deps: d })).rejects.toThrow(
      'pty kill failed'
    )
    expect(releaseTarget).toHaveBeenCalledWith(AGENT_TARGET)
  })

  it('does not release anything when the target is unavailable', async () => {
    const releaseTarget = vi.fn()
    const { deps: d } = deps({
      resolveTarget: vi.fn(async () => UNAVAILABLE_TARGET),
      releaseTarget
    })
    const result = await runBotSessionRestart({ tabId: 't1', tab: TAB, deps: d })
    expect(result.status).toBe('unavailable')
    expect(releaseTarget).not.toHaveBeenCalled()
  })
})

it('keeps the old PTY alive when the durable checkpoint fails asynchronously', async () => {
  const { deps: d } = deps({
    releaseTarget: vi.fn(),
    snapshot: async () => {
      throw new Error('disk full')
    }
  })
  await expect(runBotSessionRestart({ tabId: 't1', tab: TAB, deps: d })).rejects.toThrow(
    'disk full'
  )
  expect(d.stopTab).not.toHaveBeenCalled()
  expect(d.releaseTarget).toHaveBeenCalledWith(AGENT_TARGET)
})
