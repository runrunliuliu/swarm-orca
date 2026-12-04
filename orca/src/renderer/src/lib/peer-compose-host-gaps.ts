import type { PeerComposeGap, PeerComposeOptionsResult } from '../../../shared/peer-compose'

/**
 * Whether an answered `peerComposeOptions` can carry any draft at all (issue #185).
 *
 * `policy === null` is the case the issue reports: the RPC succeeds and names what is wrong in
 * `gaps`, but the composer installed the answer as `ready`, so the two selects rendered empty and
 * the Review click failed with a message that named neither the gap nor the field. The two
 * capability gaps reported beside it fail every draft the same way, so they are the same state:
 * the form is not offered, and the gap is readable before a human types anything.
 *
 * A policy that parses but approves no preset is deliberately *not* here: it is a usable summary
 * whose empty list needs its own wording, not a host that cannot answer.
 */
export function hostComposeBlocked(options: PeerComposeOptionsResult): boolean {
  return (
    options.policy === null ||
    !options.capabilities.schedulerHandoff ||
    !options.capabilities.controllerLaunch
  )
}

/**
 * A host gap as a blocker line.
 *
 * The code and the field stay in it: the message alone ("this host has no compose policy") does not
 * say which knob or which document a human has to fix, and the blocker list is what the primary
 * action's gate carries when the status is not `ready`.
 */
export function describeHostGapBlocker(gap: PeerComposeGap): string {
  const location = gap.field ? `${gap.code} (${gap.field})` : gap.code
  return `${gap.message} [${location}]`
}
