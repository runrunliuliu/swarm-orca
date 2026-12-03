import {
  RUNTIME_CAPABILITIES,
  type RuntimeCapability
} from '../../../../../../shared/protocol-version'
import { CONTROLLER_LAUNCH_RUNTIME_CAPABILITY } from '../../../../../../shared/controller-launch'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import type { PeerJournalSeams } from './peer-journal'
import type { PeerOverviewSeams } from './peer-overview-projection'
import type { PeerPolicySeams } from './peer-policy'
import type { PeerSupervisorSeams } from './peer-process-identity'
import { peerRefusal } from './peer-refusal'

/**
 * N1 is a code capability dependency, not a runtime deployment fact (M0 §9, issue #147): a peer
 * trial needs a controller role to hold each Run, and a host that cannot mint one would run the
 * trial with bare shells that hold no orchestration identity. The launch is refused by name rather
 * than degraded, so nobody discovers the substitution later.
 */
export function assertPeerControllerRoleAvailable(
  capabilities: readonly (RuntimeCapability | string)[] = RUNTIME_CAPABILITIES
): void {
  if (capabilities.includes(CONTROLLER_LAUNCH_RUNTIME_CAPABILITY)) {
    return
  }
  peerRefusal(
    CODES.controllerUnsupported,
    'This Orca host does not implement the controller role ' +
      `(${CONTROLLER_LAUNCH_RUNTIME_CAPABILITY}), so a Peer trial could only run headless shells ` +
      'that hold no orchestration identity. No trial was started; update Orca on the execution host.',
    { missing: CONTROLLER_LAUNCH_RUNTIME_CAPABILITY }
  )
}

/** The seams a test replaces to drive the bridge without a live host or a live scheduler. */
export type PeerBridgeSeams = {
  policy?: Partial<PeerPolicySeams>
  supervisor?: Partial<PeerSupervisorSeams>
  journal?: Partial<PeerJournalSeams>
  /** The D7 Overview projection files (`members.v1.json`, `evaluation.v1.json`). */
  overview?: Partial<PeerOverviewSeams>
  /** Wall clock in milliseconds, for the deadline rule only. */
  now?: () => number
}
