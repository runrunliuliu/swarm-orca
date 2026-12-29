// @vitest-environment happy-dom

import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  refreshAutoEvolveGoalsIndex,
  useAutoEvolveGoalsIndex
} from './auto-evolve-goals-index'

type CapturedRequest = { action: string }
type CapturedContext = { requestId: string; trigger: string }

function installApi(): { triggers: string[] } {
  const triggers: string[] = []
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      autoEvolveCenter: {
        request: vi.fn(async (request: CapturedRequest, context: CapturedContext) => {
          triggers.push(context.trigger)
          return request.action === 'goals-index'
            ? { status: 'ok', goalsIndex: [] }
            : { status: 'unconfigured' }
        })
      }
    }
  })
  return { triggers }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('auto-evolve goals index polling', () => {
  it('marks automatic fetches as background-poll, not page-action (#690)', async () => {
    vi.useFakeTimers()
    const { triggers } = installApi()
    renderHook(() => useAutoEvolveGoalsIndex())

    await vi.advanceTimersByTimeAsync(0)
    expect(triggers).toEqual(['background-poll'])

    await vi.advanceTimersByTimeAsync(60_000)
    expect(triggers).toEqual(['background-poll', 'background-poll'])

    refreshAutoEvolveGoalsIndex()
    await vi.advanceTimersByTimeAsync(0)
    expect(triggers).toEqual([
      'background-poll',
      'background-poll',
      'page-action'
    ])
  })
})
