import { describe, expect, it } from 'vitest'
import { peerGatePrimaryAction, peerGatePrimaryDisabled, peerGateState } from './peer-compose-gate'

function peer(overrides: Partial<Parameters<typeof peerGateState>[0]> = {}) {
  return {
    status: 'ready',
    blockers: [],
    review: null,
    reviewing: false,
    confirming: false,
    ...overrides
  }
}

describe('Peer composer gate', () => {
  it('lets the first click start a review when the draft is valid but nothing was reviewed yet', () => {
    // The regression this exists for: gating on "has a composition" made this permanently false.
    expect(peerGateState(peer())).toBe('review')
    expect(peerGatePrimaryDisabled(peer())).toBe(false)
    expect(peerGatePrimaryAction(peer())).toBe('begin_review')
  })

  it('asks nothing of the host while a field is invalid or the host is unreadable', () => {
    expect(peerGatePrimaryDisabled(peer({ blockers: ['task is empty'] }))).toBe(true)
    expect(peerGatePrimaryDisabled(peer({ status: 'unsupported' }))).toBe(true)
    expect(peerGatePrimaryDisabled(peer({ status: 'loading' }))).toBe(true)
  })

  it('hands the action to the confirm panel once a review is open', () => {
    expect(peerGateState(peer({ review: {} }))).toBe('confirm_open')
    expect(peerGatePrimaryDisabled(peer({ review: {} }))).toBe(true)
    expect(peerGatePrimaryAction(peer({ review: {} }))).toBe('none')
  })

  it('stays busy while a review or confirmation is in flight', () => {
    expect(peerGatePrimaryDisabled(peer({ reviewing: true }))).toBe(true)
    expect(peerGatePrimaryDisabled(peer({ confirming: true }))).toBe(true)
  })

  it('returns to review after a failure drops the review', () => {
    // A failed confirmation clears the review, so this state must be launchable again.
    expect(peerGateState(peer({ review: null, blockers: [] }))).toBe('review')
  })
})
