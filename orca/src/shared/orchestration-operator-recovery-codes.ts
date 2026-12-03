/**
 * Refusals of the audited operator deadline fallback (issue #148). Each is a decision the caller
 * must be able to act on, so each has its own code rather than one flattened `runtime_error`.
 */
export const OPERATOR_RECOVERY_ERROR_CODES = {
  /** `--actor` / `--reason` missing or blank: this path records both, so neither may be empty. */
  auditRequired: 'operator_audit_required',
  /** The request carries no Run/Dispatch scope at all. */
  scopeInvalid: 'operator_scope_invalid',
  /** The caller holds a Run role (Coordinator or member) or spent the scope on another method. */
  scopeViolation: 'operator_scope_violation',
  /** The pinned Coordinator is still the live owner; its own lifecycle verbs are the path. */
  ownerLive: 'operator_owner_live',
  /** The Dispatch belongs to a different Run than the one named. */
  runMismatch: 'operator_run_mismatch',
  /** Ordinary (non granted/strict) Runs keep `worker-stop` / `worker-release`. */
  notApplicable: 'operator_not_applicable',
  /** A retired Run accepts no stop or release; retirement settled its Dispatches first. */
  runRetired: 'operator_run_retired',
  dispatchNotFound: 'operator_dispatch_not_found',
  /** Cross-runtime takeover is out of scope for this path. */
  federatedUnsupported: 'operator_federated_unsupported'
} as const
