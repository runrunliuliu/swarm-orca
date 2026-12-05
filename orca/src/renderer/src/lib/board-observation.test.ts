import { describe, expect, it } from 'vitest'
import {
  boardCoverage,
  boardFailureCopy,
  boardFailureGroup,
  boardFailureHidesContent,
  boardFailureKind,
  boardPresentation,
  boardShowsContent,
  boardStatusTone
} from './board-observation'

describe('board failure states', () => {
  it('distinguishes a disabled Board from an empty one', () => {
    expect(boardFailureKind({ code: 'board_disabled' })).toBe('board_disabled')
    expect(boardFailureCopy('board_disabled')).toContain('not an empty Board')
  })

  it('distinguishes a stale snapshot, quota and revocation by the bridge code', () => {
    expect(boardFailureKind({ code: 'board_snapshot_stale' })).toBe('board_snapshot_stale')
    expect(boardFailureKind({ code: 'board_quota_exceeded' })).toBe('board_quota_exceeded')
    expect(boardFailureKind({ code: 'board_member_revoked' })).toBe('board_member_revoked')
  })

  it('reads a missing capability as unavailable, not as an error with data', () => {
    expect(boardFailureKind({ code: 'method_not_found' })).toBe('unavailable')
    expect(boardFailureKind({ code: 'capability_missing' })).toBe('unavailable')
    expect(boardFailureKind(new Error('boom'))).toBe('error')
  })

  it('hides content for every refusal and only for a refusal', () => {
    expect(boardFailureHidesContent('board_disabled')).toBe(true)
    expect(boardFailureHidesContent('forbidden')).toBe(true)
    expect(boardFailureHidesContent('board_observer_required')).toBe(true)
    expect(boardFailureHidesContent('unavailable')).toBe(true)
    expect(boardFailureHidesContent('board_quota_exceeded')).toBe(false)
    expect(boardFailureHidesContent('board_rate_limited')).toBe(false)
    expect(boardFailureHidesContent('error')).toBe(false)
  })

  it('keeps configuration, denial, capability and transport failure in different groups', () => {
    expect(boardFailureGroup('board_disabled')).toBe('configuration')
    expect(boardFailureGroup('forbidden')).toBe('denied')
    expect(boardFailureGroup('board_observer_required')).toBe('denied')
    expect(boardFailureGroup('unavailable')).toBe('unsupported')
    expect(boardFailureGroup('board_quota_exceeded')).toBe('error')
    expect(boardFailureGroup('board_rate_limited')).toBe('error')
    expect(boardFailureGroup('error')).toBe('error')
    expect(boardFailureKind({ code: 'board_rate_limited' })).toBe('board_rate_limited')
  })
})

describe('board presentation matrix', () => {
  const base = { loading: false, failure: null, hasReply: false, postCount: null } as const

  it('is loading, then empty or posts only after a successful reply', () => {
    expect(boardPresentation({ ...base, loading: true })).toBe('loading')
    expect(boardPresentation({ ...base, hasReply: true, postCount: 0 })).toBe('empty')
    expect(boardPresentation({ ...base, hasReply: true, postCount: 2 })).toBe('posts')
    // A reload in flight keeps showing the reply it already has.
    expect(
      boardPresentation({ ...base, loading: true, hasReply: true, postCount: 2 })
    ).toBe('posts')
  })

  it('never turns a failure into a zero-post Board', () => {
    expect(boardPresentation({ ...base, failure: 'error' })).toBe('failed')
    expect(boardPresentation({ ...base, failure: 'board_disabled' })).toBe('disabled')
    expect(boardPresentation({ ...base, failure: 'forbidden' })).toBe('denied')
    expect(boardPresentation({ ...base, failure: 'unavailable' })).toBe('unsupported')
  })

  it('keeps a retained reply only for a transport failure, as stale', () => {
    expect(
      boardPresentation({ ...base, failure: 'board_quota_exceeded', hasReply: true, postCount: 1 })
    ).toBe('stale')
    // Access denial and unsupported capability hide the earlier reply instead of labelling it.
    expect(
      boardPresentation({ ...base, failure: 'forbidden', hasReply: true, postCount: 1 })
    ).toBe('denied')
    expect(
      boardPresentation({ ...base, failure: 'unavailable', hasReply: true, postCount: 1 })
    ).toBe('unsupported')
    expect(
      boardPresentation({ ...base, failure: 'board_disabled', hasReply: true, postCount: 1 })
    ).toBe('disabled')
  })

  it('says which presentations may render content and how they are toned', () => {
    expect(boardShowsContent('posts')).toBe(true)
    expect(boardShowsContent('empty')).toBe(true)
    expect(boardShowsContent('stale')).toBe(true)
    expect(boardShowsContent('disabled')).toBe(false)
    expect(boardShowsContent('denied')).toBe(false)
    expect(boardShowsContent('unsupported')).toBe(false)
    expect(boardShowsContent('failed')).toBe(false)
    expect(boardStatusTone('disabled', null)).toBe('neutral')
    expect(boardStatusTone('stale', null)).toBe('stale')
    expect(boardStatusTone('failed', null)).toBe('error')
    expect(boardStatusTone('posts', null)).toBe('live')
    expect(boardStatusTone('posts', '2026-01-01T00:00:00Z')).toBe('neutral')
  })

  it('only calls coverage complete when the cursor and the reported total both agree', () => {
    expect(boardCoverage(2, 2, false).complete).toBe(true)
    expect(boardCoverage(2, 5, false).complete).toBe(false)
    expect(boardCoverage(2, 5, true).complete).toBe(false)
    expect(boardCoverage(2, null, false).complete).toBe(false)
    expect(boardCoverage(0, 0, false)).toEqual({ loaded: 0, total: 0, hasMore: false, complete: true })
  })
})
