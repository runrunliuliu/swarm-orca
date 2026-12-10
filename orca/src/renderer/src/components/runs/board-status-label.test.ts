import { describe, expect, it } from 'vitest'
import { boardStatusLabel } from './board-status-label'
import type { BoardObservation } from './RunBoardPanel'

function observation(overrides: Partial<BoardObservation> = {}): BoardObservation {
  return {
    runId: 'run-1',
    presentation: 'posts',
    postCount: 2,
    stale: false,
    observedAt: '2026-01-01T00:00:00.000Z',
    closedAt: null,
    ...overrides
  }
}

describe('board observation label', () => {
  it('prefers the closure fact over the post count, including an empty Board', () => {
    expect(boardStatusLabel(observation({ closedAt: '2026-01-01T14:05:00Z' }))).toBe('Closed')
    expect(
      boardStatusLabel(
        observation({ presentation: 'empty', postCount: 0, closedAt: '2026-01-01T14:05:00Z' })
      )
    ).toBe('Closed')
    expect(boardStatusLabel(observation({ presentation: 'empty', postCount: 0 }))).toBe(
      'Open · no posts'
    )
  })
})
