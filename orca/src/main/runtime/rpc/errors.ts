// Why: every RPC response needs the same runtimeId envelope, and the
// runtime/browser error allowlists define the contract the CLI relies on to
// format human-facing messages. Centralizing this mapping keeps the allowlist
// auditable in one place instead of spread across per-method branches.
import {
  agentSessionRefusalReference,
  isAgentSessionRefusalError,
  type AgentSessionRefusalError
} from '../../../shared/agent-session-wire-refusals'
import type { RpcEnvelopeMeta, RpcFailure, RpcSuccess } from './core'
import { ORCHESTRATION_SESSION_CALLER_ERROR_CODES } from '../../../shared/orchestration-session-caller-codes'
import { OPERATOR_RECOVERY_ERROR_CODES } from '../../../shared/orchestration-operator-recovery-codes'
import { PEER_TRIAL_ERROR_CODES } from '../../../shared/orchestration-peer-codes'
import { computerUseErrorRecoveryData } from '../../../shared/computer-use-error-recovery'
import { COMPUTER_ERROR_CODES } from '../../../shared/runtime-types'
import { LINEAR_ERROR_CODES } from '../../../shared/linear/agent-access'
import { AGENT_SESSION_RPC_ERROR_CODES } from '../../../shared/agent-session-host-authority'
import { ARTIFACT_SHARING_DISABLED_CODE } from '../../../shared/artifact-sharing-gate'
import { AGENT_SKILL_SHARING_DISABLED_CODE } from '../../../shared/agent-skill-sharing-gate'
import {
  AGENT_SKILL_NOT_SHAREABLE_CODE,
  AGENT_SKILL_SELECTOR_AMBIGUOUS_CODE,
  AGENT_SKILL_SELECTOR_NOT_FOUND_CODE,
  AGENT_SKILL_SHARING_BUSY_CODE,
  AGENT_SKILL_SHARING_UNSUPPORTED_ENVIRONMENT_CODE
} from '../../../shared/agent-skill-sharing-contract'
import {
  SKILL_INSTALL_RPC_ERROR_CODE,
  classifySkillInstallFailureCode
} from '../../../shared/skill-install-failure'
import { GIT_DIFF_TOO_LARGE_CODE } from '../../../shared/git-diff-transport-budget'
import { AUTOMATION_OWNER_CONFLICT_CODES } from '../../../shared/automation-owner-conflict'
import { ARCHIVE_HOOK_FAILED_REMOVAL_CODE } from '../../../shared/worktree/archive-hook-removal-gate'
import { NESTED_WORKER_DEPTH_EXCEEDED_CODE } from '../../../shared/nested-worker-depth'
import { WORKTREE_CREATE_COLLISION_CODE } from '../../../shared/new-workspace/worktree-create-collision'
import { AGENT_LAUNCH_PANE_ALREADY_LIVE_CODE } from '../../../shared/agent-launch-pane-already-live'
import { AGENT_LAUNCH_SESSION_ALREADY_EXISTS_CODE } from '../../../shared/agent-launch-session-already-exists'
import {
  CONTROLLER_IDENTITY_UNRECOVERABLE_CODE,
  CONTROLLER_LAUNCH_UNSUPPORTED_CODE,
  CONTROLLER_REQUIRES_START_GRANT_CODE
} from '../../../shared/controller-launch'

export function successResponse(id: string, meta: RpcEnvelopeMeta, result: unknown): RpcSuccess {
  return {
    id,
    ok: true,
    result,
    _meta: meta
  }
}

export function errorResponse(
  id: string,
  meta: RpcEnvelopeMeta,
  code: string,
  message: string,
  data?: unknown
): RpcFailure {
  return {
    id,
    ok: false,
    error: data === undefined ? { code, message } : { code, message, data },
    _meta: meta
  }
}

// Why: the OrcaRuntimeService throws plain Error objects whose `message` is
// actually a stable error code. This allowlist is the contract the CLI relies
// on — expanding or renaming entries without updating the CLI would silently
// change user-visible error codes.
const RUNTIME_PASSTHROUGH_CODES: ReadonlySet<string> = new Set([
  WORKTREE_CREATE_COLLISION_CODE,
  AGENT_LAUNCH_PANE_ALREADY_LIVE_CODE,
  AGENT_LAUNCH_SESSION_ALREADY_EXISTS_CODE,
  'agent_launch_replay_unsupported',
  'runtime_unavailable',
  'selector_not_found',
  'selector_ambiguous',
  'terminal_handle_stale',
  'terminal_not_writable',
  'terminal_exited',
  'terminal_gone',
  'terminal_tab_close_timeout',
  'terminal_tab_not_found',
  'terminal_tab_pinned',
  'agent_prompt_blocked',
  'agent_prompt_stalled',
  'no_active_terminal',
  'repo_not_found',
  'timeout',
  'invalid_limit',
  'request_aborted',
  'remote_update_manual_required',
  'remote_update_not_available',
  'remote_update_not_downloaded',
  ...AGENT_SESSION_RPC_ERROR_CODES
])

const COMPUTER_PASSTHROUGH_CODES: ReadonlySet<string> = new Set(Object.values(COMPUTER_ERROR_CODES))
const LINEAR_PASSTHROUGH_CODES: ReadonlySet<string> = new Set(LINEAR_ERROR_CODES)
const STRUCTURED_RUNTIME_PASSTHROUGH_CODES: ReadonlySet<string> = new Set([
  // Why `not_found` is structured: a client asking for one row must tell "that row is gone" apart from
  // "the transport or the host failed". Flattened to `runtime_error` the only signal left is prose.
  'not_found',
  'strict_coordinator_required',
  'strict_continuity_required',
  // Controller launch identity: a host too old to mint the role must fail closed rather than
  // spawn a bare shell; a controller bound by a grant must not use the strict entry point; and a
  // registration whose recovery tuple no longer matches must name that rather than look ordinary.
  CONTROLLER_LAUNCH_UNSUPPORTED_CODE,
  CONTROLLER_REQUIRES_START_GRANT_CODE,
  CONTROLLER_IDENTITY_UNRECOVERABLE_CODE,
  // Start-grant refusals are decisions the caller must tell apart — "expired" retries with a new
  // mint, "revoked" stops, "objective mismatch" means the wrong objective was passed. Flattened to
  // `runtime_error` a client could only pattern-match the message text.
  'start_grant_unknown',
  'start_grant_invalid_record',
  'start_grant_expired',
  'start_grant_revoked',
  'start_grant_objective_mismatch',
  'start_grant_already_bound',
  'start_grant_record_conflict',
  'start_grant_required',
  'start_grant_worker_limit',
  'start_grant_repo_not_granted',
  'start_grant_remote_unsupported',
  // The Board-configuration record refusals are decisions too, and the Board's fail-closed admission
  // depends on a client seeing them: `invalid` means "the persisted approval is unreadable" (retry after
  // an operator repairs or re-snapshots the database, and do not read it as Board-off), `mismatch` means
  // "the same caller asked for a different configuration" (a client bug, not a transient failure), and
  // `required` means "this grant predates the Board extension". Flattened to `runtime_error` the only
  // signal left is prose, which is why the reference doc's refusal section promises them by name.
  'start_grant_board_config_invalid',
  'start_grant_board_config_mismatch',
  'start_grant_board_config_required',
  // `start_grant_self_minted` is intentionally absent: the check is gated on an open owner decision,
  // so there is no code path to forward yet. Add it here in the same change that enables the check.
  // Native Board refusals (M0 §5.6) are decisions, not transport failures: a quota refusal is retryable
  // after its `retryAt`, a revoked member stops, a stale snapshot needs a fresh traversal, and a caller
  // that is neither the pinned owner nor the Run's bound coordinator must not read "try again".
  // Flattened to `runtime_error` the only signal left is prose.
  'board_disabled',
  'board_run_mismatch',
  'board_closed',
  'board_member_revoked',
  'board_quota_exceeded',
  'board_rate_limited',
  'board_snapshot_stale',
  'board_observer_required',
  'board_replay_unavailable',
  'board_capability_missing',
  'board_owner_required',
  'administrative_history_quarantined',
  WORKTREE_CREATE_COLLISION_CODE,
  'worktree_id_requires_full_path',
  'run_not_found',
  'run_required',
  'stable_pane_required',
  'consumer_fenced',
  'task_not_found',
  'task_not_startable',
  'inject_rejected',
  'dispatch_not_found',
  'dispatch_run_mismatch',
  'terminal_not_found',
  // A handle that names a live agent session with no terminal. Distinct from
  // `terminal_handle_stale`, which claims the handle went dead — nothing went stale here.
  'terminal_unsupported_for_agent_session',
  'recipient_ambiguous',
  'recipient_run_mismatch',
  'dispatch_inactive',
  'worker_identity_changed',
  'cursor_invalid',
  'cursor_dispatch_mismatch',
  'source_changed',
  'transcript_required',
  'server_required',
  'worktree_not_found_on_server',
  'resource_server_mismatch',
  'peer_changed',
  'remote_runtime_unavailable',
  'runtime_timeout',
  'invalid_runtime_response',
  'capability_unsupported',
  'relay_quota_exceeded',
  'dispatch_capability_invalid',
  'agent_unconfigured',
  'worker_prompt_too_large',
  'terminal_worktree_mismatch',
  'terminal_is_coordinator',
  'request_mismatch',
  'mutation_ledger_full',
  'legacy_read_only',
  'orchestration_migration_required',
  'operation_unknown',
  'dispatch_preamble_undelivered',
  'question_not_found',
  'answer_conflict',
  'stale_delivery',
  'waiter_exists',
  'invalid_argument',
  // Why (#19334): "your archive hook failed, nothing was deleted" is a distinct decision — retry,
  // waive, or skip the hook. Flattened to runtime_error a caller can only pattern-match the text.
  ARCHIVE_HOOK_FAILED_REMOVAL_CODE,
  // Why here and not only on the transport: a method that admits paired clients only refuses
  // with the same code the mobile-allowlist check does, so a caller reads one answer either way.
  'forbidden',
  NESTED_WORKER_DEPTH_EXCEEDED_CODE,
  GIT_DIFF_TOO_LARGE_CODE,
  ARTIFACT_SHARING_DISABLED_CODE,
  AGENT_SKILL_SHARING_DISABLED_CODE,
  AGENT_SKILL_NOT_SHAREABLE_CODE,
  AGENT_SKILL_SELECTOR_AMBIGUOUS_CODE,
  AGENT_SKILL_SELECTOR_NOT_FOUND_CODE,
  AGENT_SKILL_SHARING_BUSY_CODE,
  AGENT_SKILL_SHARING_UNSUPPORTED_ENVIRONMENT_CODE,
  SKILL_INSTALL_RPC_ERROR_CODE,
  // Why: an owner conflict is a distinct client decision (reload the host, re-adopt,
  // stop offering the action) — flattened to runtime_error it can only be guessed at.
  ...Object.values(AUTOMATION_OWNER_CONFLICT_CODES),
  ...Object.values(ORCHESTRATION_SESSION_CALLER_ERROR_CODES),
  // Why (issue #148): each operator-fallback refusal is a different next move — drive the live
  // owner, fix the Run/Dispatch scope, supply the audit fields, or use the ordinary worker verb.
  ...Object.values(OPERATOR_RECOVERY_ERROR_CODES),
  // Why (issue #147): each Peer bridge refusal is a different next move — negotiate a newer host,
  // fix the plan or its hash, use another idempotency key, or supply the controller role.
  ...Object.values(PEER_TRIAL_ERROR_CODES)
])

export function mapRuntimeError(id: string, meta: RpcEnvelopeMeta, error: unknown): RpcFailure {
  const message = error instanceof Error ? error.message : String(error)
  if (isAgentSessionRefusalError(error)) {
    return agentSessionRefusalErrorResponse(id, meta, error)
  }
  if (
    error instanceof Error &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string' &&
    COMPUTER_PASSTHROUGH_CODES.has((error as { code: string }).code)
  ) {
    const code = (error as { code: string }).code
    return errorResponse(id, meta, code, message, computerErrorData(code, message))
  }
  if (
    error instanceof Error &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('LINEAGE_')
  ) {
    return errorResponse(
      id,
      meta,
      (error as { code: string }).code,
      message,
      (error as { data?: unknown }).data
    )
  }
  if (
    error instanceof Error &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string' &&
    LINEAR_PASSTHROUGH_CODES.has((error as { code: string }).code)
  ) {
    return errorResponse(
      id,
      meta,
      (error as { code: string }).code,
      message,
      (error as { data?: unknown }).data
    )
  }
  if (
    error instanceof Error &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string' &&
    STRUCTURED_RUNTIME_PASSTHROUGH_CODES.has((error as { code: string }).code)
  ) {
    return errorResponse(
      id,
      meta,
      (error as { code: string }).code,
      message,
      (error as { data?: unknown }).data
    )
  }
  if (RUNTIME_PASSTHROUGH_CODES.has(message)) {
    return errorResponse(id, meta, message, message)
  }
  const skillInstallFailure = classifySkillInstallFailureCode(message)
  if (skillInstallFailure) {
    return errorResponse(
      id,
      meta,
      SKILL_INSTALL_RPC_ERROR_CODE,
      skillInstallFailure.code,
      skillInstallFailure
    )
  }
  if (message === 'invalid_terminal_send') {
    return errorResponse(id, meta, 'invalid_argument', 'Missing terminal send payload')
  }
  return errorResponse(id, meta, 'runtime_error', message)
}

/**
 * A thrown agent-session refusal, mapped before any `'code' in error` passthrough so no other
 * subsystem's code set can claim it. Wire code and message are exactly what the bare `Error(code)`
 * it replaced produced — released clients classify both — and the refusal's details ride only in
 * `data`, which they ignore.
 */
function agentSessionRefusalErrorResponse(
  id: string,
  meta: RpcEnvelopeMeta,
  error: AgentSessionRefusalError
): RpcFailure {
  const { code } = error.refusal
  return errorResponse(
    id,
    meta,
    RUNTIME_PASSTHROUGH_CODES.has(code) ? code : 'runtime_error',
    code,
    { refusal: agentSessionRefusalReference(error.refusal) }
  )
}

export const computerErrorData = computerUseErrorRecoveryData

// Why: browser errors carry a structured .code property (BrowserError from
// cdp-bridge.ts) that maps directly to agent-facing error codes. We forward
// that code rather than falling back to the runtime allowlist, because the
// browser surface area uses its own code namespace (browser_no_tab, etc.).
export function mapBrowserError(id: string, meta: RpcEnvelopeMeta, error: unknown): RpcFailure {
  if (
    error instanceof Error &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string'
  ) {
    return errorResponse(id, meta, (error as { code: string }).code, error.message)
  }
  return mapRuntimeError(id, meta, error)
}

// Why: same as browser — emulator errors (EmulatorError) carry .code (emulator_no_active etc.)
// so we forward the structured code instead of generic runtime_error.
export function mapEmulatorError(id: string, meta: RpcEnvelopeMeta, error: unknown): RpcFailure {
  if (
    error instanceof Error &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string'
  ) {
    return errorResponse(id, meta, (error as { code: string }).code, error.message)
  }
  return mapRuntimeError(id, meta, error)
}
