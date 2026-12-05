import { describe, expect, it } from 'vitest'
import { boardStatusChipClass, boardStatusLabel } from './board-status-label'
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

  it('names each non-success case without reusing OFF for it', () => {
    expect(boardStatusLabel(observation({ presentation: 'disabled', postCount: null }))).toBe(
      'OFF for this Run'
    )
    expect(boardStatusLabel(observation({ presentation: 'denied', postCount: null }))).toBe(
      'Access denied'
    )
    expect(boardStatusLabel(observation({ presentation: 'unsupported', postCount: null }))).toBe(
      'Unavailable'
    )
    expect(boardStatusLabel(observation({ presentation: 'failed', postCount: null }))).toBe(
      'Read failed'
    )
    expect(boardStatusLabel(observation({ presentation: 'stale', postCount: 2 }))).toBe(
      'Stale observation'
    )
    expect(boardStatusLabel(observation({ presentation: 'loading', postCount: null }))).toBe(
      'Loading'
    )
  })

  it('tones configuration neutrally and closes out of the live colour', () => {
    const disabled = boardStatusChipClass(observation({ presentation: 'disabled', postCount: null }))
    expect(disabled).not.toContain('destructive')
    expect(disabled).toContain('muted')
    expect(boardStatusChipClass(observation({ closedAt: '2026-01-01T14:05:00Z' }))).not.toContain(
      'status-success'
    )
    expect(boardStatusChipClass(observation())).toContain('status-success')
  })
})
