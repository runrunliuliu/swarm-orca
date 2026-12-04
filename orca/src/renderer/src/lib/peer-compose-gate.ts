/**
 * The Peer mode gate, extracted so the modal's decision is testable without rendering the whole
 * composer (issue #168 review).
 *
 * The rule is deliberately not "a composition exists yet": a Peer draft starts with no review, and
 * gating the first click on one makes the button permanently disabled — which is exactly the bug
 * this helper exists to keep out. The first click asks the host for a review; once a review is open,
 * the confirm panel owns the action, so the composer button must not start a second one.
 */
export type PeerGateState = 'review' | 'confirm_open' | 'blocked'

export type PeerGateInput = {
  status: string
  blockers: readonly string[]
  review: unknown
  reviewing: boolean
  confirming: boolean
}

export function peerGateState(peer: PeerGateInput): PeerGateState {
  if (peer.status !== 'ready') {
    return 'blocked'
  }
  if (peer.review !== null && peer.review !== undefined) {
    return 'confirm_open'
  }
  if (peer.blockers.length > 0 || peer.reviewing || peer.confirming) {
    return 'blocked'
  }
  return 'review'
}

export function peerGatePrimaryDisabled(peer: PeerGateInput): boolean {
  return peerGateState(peer) !== 'review'
}

/** What the primary action does; `blocked` is shown, never clicked. */
export function peerGatePrimaryAction(peer: PeerGateInput): 'begin_review' | 'none' {
  return peerGateState(peer) === 'review' ? 'begin_review' : 'none'
}
