/**
 * Refusals of the versioned Peer bridge (`orchestration.peer.v1`, issue #147).
 *
 * M0 §8.3 froze this list, and each code is a different next move for the caller: negotiate a newer
 * host, fix the request, fix the plan, use a different idempotency key, or drive the controller role
 * instead. Flattened into `runtime_error` none of those distinctions would survive the wire.
 */
export const PEER_TRIAL_ERROR_CODES = {
  /** This host does not advertise `orchestration.peer.v1`, or cannot supply its supervised entry. */
  capabilityMissing: 'peer_capability_missing',
  /** Unknown `schemaVersion` or an unknown member on the request envelope. */
  schemaUnsupported: 'peer_schema_unsupported',
  /** The plan body, the directories or the authorization refs are not usable as submitted. */
  planInvalid: 'peer_plan_invalid',
  /** `planSha256` does not name the submitted plan, or an idempotency key replayed a different one. */
  planHashMismatch: 'peer_plan_hash_mismatch',
  /** An active launch already covers this plan; stop it before launching the same plan again. */
  launchExists: 'peer_launch_exists',
  launchNotFound: 'peer_launch_not_found',
  /** No recorded scheduler process identity can be signalled: nothing to stop, and no pretence. */
  stopUnavailable: 'peer_stop_unavailable',
  /** N1's controller role is missing, so the trial could only run headless shells; refuse it. */
  controllerUnsupported: 'peer_controller_unsupported'
} as const

export type PeerTrialErrorCode =
  (typeof PEER_TRIAL_ERROR_CODES)[keyof typeof PEER_TRIAL_ERROR_CODES]
