import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCandidateReason,
  AutoEvolveItem,
  AutoEvolveStop
} from '../../../../shared/auto-evolve-center-types'

export function candidateReasonLabel({ code, count }: AutoEvolveCandidateReason): string {
  switch (code) {
    case 'acceptance_missing':
      return translate(
        'auto.components.auto-evolve-center.candidates.acceptanceMissing',
        'Missing acceptance criteria ({{count}})',
        { count }
      )
    case 'dependency_unverified':
      return translate(
        'auto.components.auto-evolve-center.candidates.dependencyUnverified',
        'Unverified dependencies ({{count}})',
        { count }
      )
    case 'dependency_open':
      return translate(
        'auto.components.auto-evolve-center.candidates.dependencyOpen',
        'Open dependencies ({{count}})',
        { count }
      )
    case 'existing_pull_request':
      return translate(
        'auto.components.auto-evolve-center.candidates.existingPullRequest',
        'Existing pull request ({{count}})',
        { count }
      )
    case 'existing_pull_request_linked_worktree':
      return translate(
        'auto.components.auto-evolve-center.candidates.linkedPullRequest',
        'Worktree linked to a pull request ({{count}})',
        { count }
      )
    default:
      return `${stopCodeLabel(code)} (${count})`
  }
}

/** Where a guardrail stop applies; pool stops name their poolId as the target. */
export function stopScopeLabel(stop: AutoEvolveStop): string {
  const target = stop.target || ''
  switch (stop.scope) {
    case 'pool':
      return target
        ? translate('auto.components.auto-evolve-center.stop.pool', 'Pool {{target}}', {
            target
          })
        : translate('auto.components.auto-evolve-center.stop.poolAny', 'Pool')
    case 'repo':
      return stop.project ||
        target ||
        translate('auto.components.auto-evolve-center.stop.project', 'Project')
    case 'path':
      return target
        ? translate('auto.components.auto-evolve-center.stop.path', 'Path {{target}}', { target })
        : translate('auto.components.auto-evolve-center.stop.pathAny', 'Path')
    case 'user':
      return translate('auto.components.auto-evolve-center.stop.user', 'User')
    case 'global':
      return translate('auto.components.auto-evolve-center.stop.global', 'All projects')
    default:
      return stop.scope || translate('auto.components.auto-evolve-center.stop.any', 'Stop')
  }
}

const STOP_CODE_LABELS: Record<string, string> = {
  human_backlog: 'Human backlog limit',
  consecutive_failures: 'Consecutive failures',
  duplicate_start: 'Duplicate start',
  human_activity: 'Human activity detected',
  user_pause: 'Paused by user',
  authorization_expired: 'Authorization expired',
  config_mismatch: 'Launch config mismatch',
  pool_snapshot_missing: 'Pool snapshot missing',
  pool_snapshot_stale: 'Pool snapshot stale',
  pool_snapshot_expired: 'Pool snapshot expired',
  pool_snapshot_from_future: 'Pool snapshot from future',
  pool_held: 'Pool held',
  admission_unverified: 'Admission unverified',
  quota_skip: 'Quota skip',
  quota_candidate_ineligible: 'Quota candidate ineligible',
  pool_cooldown: 'Pool cooldown',
  takeover_process_unknown: 'Takeover with unknown process',
  reconcile_blocked: 'Reconcile blocked',
  window_missing: 'Quota window missing',
  window_unknown: 'Quota window unknown',
  window_below_reserve: 'Quota window below reserve',
  in_flight_unattributed: 'In-flight unattributed',
  snapshot_expired: 'Snapshot expired',
  snapshot_from_future: 'Snapshot from future'
}

/** Readable stop cause; unknown codes degrade to their underscored text. */
export function stopCodeLabel(code: string): string {
  return STOP_CODE_LABELS[code] ?? code.replace(/_/g, ' ')
}

/** Human-readable option label; permission options carry explicit terminal-action copy. */
export function decisionOptionLabel(decisionType: string, option: string): string {
  if (decisionType === 'permission') {
    if (option === 'continue') {
      return translate(
        'auto.components.auto-evolve-center.permission.optionContinue',
        'continue · I handled it in the terminal, continue'
      )
    }
    if (option === 'keep_waiting') {
      return translate(
        'auto.components.auto-evolve-center.permission.optionKeepWaiting',
        'keep_waiting · Keep waiting for now'
      )
    }
  }
  return option
}

const RETRY_GATE_REASON_LABELS: Record<string, string> = {
  process_not_terminated: 'Original process not proven terminated',
  workspace_undisposed: 'Workspace not proven disposed',
  reconcile_required: 'Reconciliation still pending',
  manual_takeover: 'Attempt was taken over manually',
  unversioned_attempt: 'Attempt predates versioning',
  schema_not_current: 'Store schema not current',
  attempt_in_flight: 'A newer attempt is in flight',
  stale_attempt: 'Displayed attempt is stale',
  claim_held: 'Issue claim still held',
  retry_state_not_allowed: 'Terminal state is not retryable',
  no_prior_attempt: 'No prior attempt'
}

/** Readable retry-gate refusal; unknown codes degrade to their underscored text. */
export function retryGateReasonLabel(reason: string): string {
  return RETRY_GATE_REASON_LABELS[reason] ?? reason.replace(/_/g, ' ')
}

/** Human label for a task state; unknown states pass through unchanged. */
export function itemStateLabel(state: string): string {
  switch (state) {
    case 'Eligible':
    case 'Candidate':
    case 'Reserved':
      return translate('auto.components.auto-evolve-center.state.queued', 'Queued')
    case 'Starting':
    case 'Running':
      return translate('auto.components.auto-evolve-center.state.running', 'Running')
    case 'Validating':
      return translate('auto.components.auto-evolve-center.state.validating', 'Validating')
    case 'ReadyForReview':
      return translate('auto.components.auto-evolve-center.state.readyForReview', 'Awaiting review')
    case 'NeedsDecision':
      return translate('auto.components.auto-evolve-center.state.needsDecision', 'Needs decision')
    case 'Accepted':
      return translate('auto.components.auto-evolve-center.state.accepted', 'Accepted')
    case 'Rejected':
      return translate('auto.components.auto-evolve-center.state.rejected', 'Rejected')
    case 'Failed':
      return translate('auto.components.auto-evolve-center.state.failed', 'Failed')
    case 'Blocked':
      return translate('auto.components.auto-evolve-center.state.blocked', 'Blocked')
    case 'Unconfirmed':
      return translate('auto.components.auto-evolve-center.state.unconfirmed', 'Unconfirmed')
    case 'Reconciling':
      return translate('auto.components.auto-evolve-center.state.reconciling', 'Reconciling')
    case 'ManualTakeover':
      return translate('auto.components.auto-evolve-center.state.manualTakeover', 'Taken over')
    case 'Cancelled':
      return translate('auto.components.auto-evolve-center.state.cancelled', 'Cancelled')
    default:
      return state
  }
}

/** Human label for a derived task-flow state (#623). `merged` is the delivered
 *  state; the pending states name the recovery step still owed. */
export function taskFlowStateLabel(state: string): string {
  switch (state) {
    case 'failed':
      return translate('auto.components.auto-evolve-center.taskFlow.failed', 'Failed')
    case 'pending_reverify':
      return translate(
        'auto.components.auto-evolve-center.taskFlow.pendingReverify',
        'Pending re-verification'
      )
    case 'pending_review':
      return translate(
        'auto.components.auto-evolve-center.taskFlow.pendingReview',
        'Pending review'
      )
    case 'pending_merge':
      return translate(
        'auto.components.auto-evolve-center.taskFlow.pendingMerge',
        'Pending merge'
      )
    case 'merged':
      return translate('auto.components.auto-evolve-center.taskFlow.merged', 'Merged')
    default:
      return state
  }
}

/** Effective status label: a task flow, when present, supersedes the raw
 *  attempt state so a Failed-but-merged task no longer reads as failed. */
export function itemStatusLabel(item: Pick<AutoEvolveItem, 'state' | 'taskFlow'>): string {
  return item.taskFlow ? taskFlowStateLabel(item.taskFlow.state) : itemStateLabel(item.state)
}

const TASK_FLOW_REASON_LABELS: Record<string, string> = {
  head_changed: 'Head changed since review',
  task_review_rejected: 'Task review rejected'
}

/** Readable task-flow reason; unknown codes degrade to their underscored text. */
export function taskFlowReasonLabel(reason: string): string {
  return TASK_FLOW_REASON_LABELS[reason] ?? reason.replace(/_/g, ' ')
}

/** Issue #830: human label for a mentor-fix campaign status. Active statuses
 *  name the step still owed; terminal ones name the outcome. */
export function mentorFixStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'requested':
      return translate(
        'auto.components.auto-evolve-center.mentorFix.requested',
        'Fix requested'
      )
    case 'dispatched':
      return translate(
        'auto.components.auto-evolve-center.mentorFix.dispatched',
        'Fix dispatched to Mentor'
      )
    case 'fixing':
      return translate('auto.components.auto-evolve-center.mentorFix.fixing', 'Mentor fixing')
    case 'reverify':
      return translate(
        'auto.components.auto-evolve-center.mentorFix.reverify',
        'Re-verifying fix'
      )
    case 'passed':
      return translate('auto.components.auto-evolve-center.mentorFix.passed', 'Fix passed')
    case 'manual':
      return translate(
        'auto.components.auto-evolve-center.mentorFix.manual',
        'Fix needs manual handoff'
      )
    default:
      return status ?? ''
  }
}

/** AD6 (issue #701): display bucket for the delivery-queue projection. */
export function deliveryQueueBucketLabel(bucket: string | null | undefined): string {
  switch (bucket) {
    case 'queued':
      return translate('auto.components.auto-evolve-center.deliveryQueue.queued', 'Queued')
    case 'executing':
      return translate('auto.components.auto-evolve-center.deliveryQueue.executing', 'Delivering')
    case 'pending_merge':
      return translate(
        'auto.components.auto-evolve-center.deliveryQueue.pendingMerge',
        'Pending merge'
      )
    case 'closing':
      return translate('auto.components.auto-evolve-center.deliveryQueue.closing', 'Closing')
    case 'delivered':
      return translate('auto.components.auto-evolve-center.deliveryQueue.delivered', 'Delivered')
    case 'blocked':
      return translate('auto.components.auto-evolve-center.deliveryQueue.blocked', 'Blocked')
    case null:
    case undefined:
    default:
      return bucket ?? ''
  }
}

/** AD6 (issue #701): raw queue stage; finer than the bucket (claimed vs
 *  launching vs verifying all read "Delivering" at bucket level). */
export function deliveryQueueStageLabel(stage: string | null | undefined): string {
  switch (stage) {
    case 'pending':
      return translate('auto.components.auto-evolve-center.deliveryStage.pending', 'Pending')
    case 'backlog':
      return translate('auto.components.auto-evolve-center.deliveryStage.backlog', 'Waiting')
    case 'claimed':
      return translate('auto.components.auto-evolve-center.deliveryStage.claimed', 'Claimed')
    case 'launching':
      return translate('auto.components.auto-evolve-center.deliveryStage.launching', 'Launching')
    case 'running':
      return translate('auto.components.auto-evolve-center.deliveryStage.running', 'Running')
    case 'verifying':
      return translate('auto.components.auto-evolve-center.deliveryStage.verifying', 'Verifying')
    case 'pending_merge':
      return translate(
        'auto.components.auto-evolve-center.deliveryStage.pendingMerge',
        'Pending merge'
      )
    case 'closing':
      return translate('auto.components.auto-evolve-center.deliveryStage.closing', 'Closing')
    case 'merged':
    case 'delivered':
      return translate('auto.components.auto-evolve-center.deliveryStage.delivered', 'Delivered')
    case 'blocked':
      return translate('auto.components.auto-evolve-center.deliveryStage.blocked', 'Blocked')
    case 'failed':
      return translate('auto.components.auto-evolve-center.deliveryStage.failed', 'Failed')
    case 'cancelled':
      return translate('auto.components.auto-evolve-center.deliveryStage.cancelled', 'Cancelled')
    case 'superseded':
      return translate(
        'auto.components.auto-evolve-center.deliveryStage.superseded',
        'Superseded'
      )
    case null:
    case undefined:
    default:
      return stage ?? ''
  }
}

const DELIVERY_ATTENTION_LABELS: Record<string, string> = {
  delivery_disabled: 'Delivery disabled by policy',
  delivery_policy_invalid: 'Delivery policy invalid',
  delivery_policy_unreadable: 'Delivery policy unreadable',
  delivery_policy_unknown_version: 'Delivery policy version unsupported',
  delivery_target_missing: 'Delivery target missing',
  delivery_target_mismatch: 'Delivery target mismatch',
  delivery_repo_mismatch: 'Repository mismatch',
  delivery_worktree_mismatch: 'Worktree mismatch',
  delivery_worktree_invalid: 'Worktree invalid',
  delivery_worktree_selector_invalid: 'Worktree selector invalid',
  delivery_agent_mismatch: 'Agent mismatch',
  delivery_model_mismatch: 'Model unavailable',
  delivery_model_agent_mismatch: 'Model does not support the agent',
  delivery_not_authorized: 'Delivery not authorized',
  delivery_request_invalid: 'Delivery request invalid',
  delivery_unknown_version: 'Delivery request version unsupported',
  delivery_agent_unconfigured: 'Agent not configured',
  delivery_archive_dir_missing: 'Verification archive missing',
  delivery_verification_unverifiable: 'Verification result unverifiable'
}

/** Readable human-needed block reason; unknown codes degrade to text. */
export function deliveryAttentionLabel(code: string | null | undefined): string {
  if (!code) {
    return ''
  }
  return DELIVERY_ATTENTION_LABELS[code] ?? code.replace(/_/g, ' ')
}
