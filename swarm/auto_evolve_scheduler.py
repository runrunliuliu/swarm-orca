"""Persistent single-writer scheduler, claim reconciliation and breakers (AE-07/08/11).

This module is the cross-task scheduling authority that the per-task lifecycle
ledger cannot provide. It keeps one SQLite database under
``<state-dir>/scheduler/state.sqlite3`` and answers three questions in one
transaction before any external call:

* which task may claim an issue (one active claim per task),
* which attempt holds an execution slot and quota reservation,
* how many starts this night's authorization has consumed.

Occupancy is written and committed *before* the injected launch adapter runs.
A timeout, lost receipt or unknown launch identity therefore leaves the claim,
slot and reservation held: the caller must reconcile against the original
workspace, terminal and delivery evidence instead of sending a second launch
with a new id.

The state machine and occupancy table are reused from
:mod:`auto_evolve_lifecycle` (``EDGES``, ``TERMINAL_STATES``,
``occupancy_for``). Candidate selection and admission reuse
:func:`auto_evolve_plan.build_plan` on a frozen snapshot; this module never
reads the network, starts an Agent or writes to the public repository.

The launch adapter is a callable ``launch(request) -> outcome``. ``request`` is
a plain dict (attempt id, issue, repo, provider identity, agent/profile/model/
pool, authorization version). ``outcome`` may be a normalised mapping with
``status`` in ``started / unconfirmed / unknown / failed / never_started`` or a
raw ``worktree.create`` receipt; :func:`normalize_launch_outcome` turns both
into the same shape. Tests inject a fake adapter; this module contains no RPC.
"""

import contextlib
import fcntl
import json
import os
import sqlite3
import uuid
from pathlib import Path

import auto_evolve_capacity as occupancy
import auto_evolve_emergency as emergency
import auto_evolve_goals as goals_module
import auto_evolve_lifecycle as lifecycle
import auto_evolve_plan as planner
import auto_evolve_recovery as recovery
import auto_evolve_scheduler_fault as scheduler_fault

SCHEMA_VERSION = 4
_HELD = "slot = 'held' OR reservation = 'held'"

STORE_RELATIVE = Path('scheduler') / 'state.sqlite3'
WRITER_BUSY_LOG_NAME = 'writer-busy.jsonl'

DEPENDENCY_STATES_CACHE_NAME = 'dependency-states.json'
DEPENDENCY_STATES_SCHEMA_VERSION = 1
DEPENDENCY_STATE_VALUES = frozenset({'open', 'closed', 'merged', 'unknown'})
TRUSTED_DEPENDENCY_SOURCES = frozenset({
    'scheduler_reconcile',
    'snapshot_issue',
    'snapshot_timeline_pr',
    'prepare_issue',
    'ledger_merge',
    'dependency_refresh',
})
DEPENDENCY_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

# Pilot limits from development-plan.md M2: at most 12 hours and 5 starts per
# explicitly enabled night, whichever comes first. A smaller limit is allowed;
# a larger one is a refused authorization, not a silently clamped one.
AUTHORIZATION_MAX_MS = 12 * 60 * 60 * 1000
DEFAULT_MAX_STARTS = 5
MAX_STARTS = 5

# development-plan.md §3.2 breaker thresholds.
HUMAN_BACKLOG_LIMIT = 3
CONSECUTIVE_FAILURE_LIMIT = 2
RECONCILE_BLOCK_AFTER_MS = 15 * 60 * 1000

STOP_SCOPES = frozenset({'global', 'pool', 'repo', 'path', 'user'})
STOP_CODES = frozenset({
    'human_backlog', 'consecutive_failures', 'duplicate_start',
    'human_activity', 'user_pause', 'authorization_expired', 'config_mismatch',
    'pool_snapshot_missing', 'pool_snapshot_stale', 'pool_snapshot_expired',
    'pool_snapshot_from_future', 'pool_held', 'admission_unverified',
    'quota_skip', 'quota_candidate_ineligible', 'pool_cooldown',
    'takeover_process_unknown', 'reconcile_blocked',
    'window_missing', 'window_unknown', 'window_below_reserve',
    'in_flight_unattributed', 'snapshot_expired', 'snapshot_from_future',
    'outcome_unknown',
})
RUNTIME_MISMATCH_STOP_REASON = 'runtime differs from authorization'

POOL_STOP_CODES = frozenset({
    'pool_snapshot_missing', 'pool_snapshot_stale', 'pool_snapshot_expired',
    'pool_snapshot_from_future', 'pool_held', 'admission_unverified',
    'pool_cooldown',
})

# Stops whose condition is re-derived from the latest quota snapshot every
# round are transient: a fresh snapshot that passes the same admission and
# window checks is the recovery evidence, so tick clears them itself instead
# of pinning the pool until ops.resume. Hard stops (identity/config mismatch,
# takeover, human pause, breakers) are not in these sets and stay fail-closed.
TRANSIENT_POOL_STOP_CODES = POOL_STOP_CODES | frozenset({
    'in_flight_unattributed', 'window_missing', 'window_unknown',
    'window_below_reserve'})
TRANSIENT_GLOBAL_STOP_CODES = frozenset({'snapshot_expired', 'snapshot_from_future'})

# development-plan.md §3.1: every necessary window must satisfy
# `remaining >= user reserve + this launch's buffer`. The pilot's example uses
# 30% reserve and 15/5 point buffers for the 5h/7d windows. A smaller
# authorization scope may override them, but a missing window is a stop, never
# a zero.
DEFAULT_REQUIRED_WINDOWS = ((300, 15), (10080, 5))
DEFAULT_RESERVE_PERCENT = 30.0
DEFAULT_MAX_SNAPSHOT_AGE_MS = 5 * 60 * 1000
CLOCK_SKEW_MS = 60 * 1000

FAILURE_STATES = frozenset({'Failed', 'Rejected'})
SUCCESS_STATES = frozenset({'Accepted', 'ReadyForReview'})
RECONCILE_STATES = frozenset({'Starting', 'Unconfirmed', 'Reconciling', 'Blocked'})

LAUNCH_STATUSES = frozenset({'started', 'unconfirmed', 'unknown', 'failed',
                             'never_started', 'development_completed'})

# Issue #526: ``single`` stays the default; ``mentored`` is an explicit
# operator grant that additionally permits paired Worker/Mentor launches.
LAUNCH_MODES = frozenset({'single', 'mentored'})

# Issue #527: after this many consecutive mentored launch/communication
# failures the policy falls back to single instead of consuming more starts
# on a broken pair. Configurable via authorization scope
# ``mentoredFailureThreshold`` or plan authorization ``mentored.failureThreshold``.
DEFAULT_MENTORED_FAILURE_THRESHOLD = 2
MENTORED_FALLBACK_REASON = 'mentored_circuit_open'

# Issue #566: bounded candidate loop, per-issue cooldown and failure
# classification. At most CANDIDATE_CHECK_MAX distinct candidates are checked
# per round and the check phase never outlives CANDIDATE_ROUND_BUDGET_MS; a
# local-determinate block cools the issue for a capped exponential backoff
# that is never shorter than one scheduling period.
CANDIDATE_CHECK_MAX = 5
CANDIDATE_ROUND_BUDGET_MS = 15 * 60 * 1000
CANDIDATE_COOLDOWN_BASE_MS = 60 * 1000
CANDIDATE_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000
DEFAULT_TICK_PERIOD_MS = 60 * 1000
UNKNOWN_RESULT_STOP_CODE = 'outcome_unknown'

# send-uncertain attempt states: a task_key holding one of these is the only
# kind of live occupancy an unknown-result freeze may bind to a single task.
_UNCERTAIN_STATES = frozenset({'Reserved', 'Starting', 'Unconfirmed', 'Reconciling'})

_TRANSIENT_DRIFT_CODES = frozenset({
    'issue_changed', 'recommendation_changed',
    'quota_recommendation_refused', 'auto_admission_unavailable',
    'invalid_quota_recommendation', 'task_tier_not_honored',
    # The plan's pinned candidate and the quota response disagree: snapshot
    # drift, rechecked next round without cooling the issue.
    'explicit_candidate_unsupported', 'explicit_candidate_mismatch',
    'explicit_candidate_not_selected', 'explicit_candidate_not_admitted',
    'invalid_auto_evolve_candidate'})

_POOL_FAILURE_CODES = POOL_STOP_CODES | frozenset({
    'window_missing', 'window_unknown', 'window_below_reserve',
    'quota_skip', 'quota_candidate_ineligible', 'concurrency_full'})

_GLOBAL_FAILURE_CODES = frozenset({
    'user_pause', 'human_backlog', 'human_activity', 'consecutive_failures',
    'duplicate_start', 'authorization_expired', 'authorization_missing',
    'authorization_changed', 'authorization_identity_mismatch',
    'config_mismatch', 'runtime_identity_mismatch', 'capability_missing',
    'launch_file_required', 'authorization_write_scope_invalid',
    'active_claim_held', 'worktree_scope_incomplete',
    'snapshot_expired', 'snapshot_from_future', 'start_limit_reached',
    'repo_not_authorized', 'schema_not_current',
    # Baseline resolution is shared launch configuration: every candidate
    # fails identically, so the round stops instead of cooling each issue.
    'base_fetch_failed', 'base_resolution_failed', 'base_config_conflict',
    'base_ref_invalid', 'base_ref_cleanup_failed',
    # Launch-file/agent configuration is shared across candidates: every
    # candidate fails identically, so the round stops instead of freezing.
    'single_only', 'startup_prompt_required',
    'distinct_absolute_directories_required', 'agent_authorization_required',
    'invalid_allowed_agents', 'invalid_startup_agent',
    'startup_agent_not_allowed',
    # Unattributed in-flight occupancy is a domain-wide ambiguity, not a
    # pool-scoped limit: the round stops instead of skipping candidates.
    'in_flight_unattributed'})

_LOCAL_BLOCK_CODES = frozenset({
    'already_bound', 'attempt_in_flight', 'manual_takeover', 'retry_not_allowed',
    'process_not_terminated', 'workspace_undisposed', 'unversioned_attempt',
    'claim_held', 'issue_brief_write_failed',
    # A live emergency request holds priority for its issue this round; the
    # candidate is skipped, not frozen (issue #569).
    'emergency_request_pending',
    # The recommended agent is outside this launch's whitelist: a
    # per-candidate refusal — another candidate's agent may be allowed.
    'agent_not_authorized'})

# Identity or shared-storage anomalies always freeze the whole scheduling
# domain; every other unknown freezes the repo unless the single-task proof
# in ``_unknown_freeze_scope`` narrows it to one task_key.
_IDENTITY_OR_STORAGE_CODES = frozenset({
    'repo_identity_mismatch', 'provider_identity_mismatch',
    'task_key_identity_mismatch', 'issue_identity_mismatch',
    'request_identity_mismatch', 'attempt_id_reused',
    'authorization_identity_mismatch', 'schema_not_current'})

MENTORED_DEGRADATION_REASONS = frozenset({
    MENTORED_FALLBACK_REASON,
    'mentor_unavailable_fallback_single',
    'explicit_candidate_forces_single',
    'authorization_single_grant',
})


class SchedulerError(ValueError):
    """A refused scheduler operation; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise SchedulerError(code, detail)


def _at(value, clock):
    return clock() if value is None else int(value)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _integer(value, code, *, minimum=None, maximum=None):
    require(type(value) is int, code, value)
    if minimum is not None:
        require(value >= minimum, code, value)
    if maximum is not None:
        require(value <= maximum, code, value)
    return value


def _normalize_scope_entry(value, *, default_windows, default_reserve,
                           default_buffers, default_local_buffer):
    require(isinstance(value, dict), 'authorization_scope_invalid')
    windows = value.get('requiredWindows', default_windows)
    require(isinstance(windows, list) and windows, 'authorization_scope_invalid')
    normalized_windows = [_integer(item, 'authorization_scope_invalid', minimum=1)
                          for item in windows]
    reserve = value.get('reservePercent', default_reserve)
    require(_number(reserve) and 0 <= reserve <= 100, 'authorization_scope_invalid', reserve)
    buffers = value.get('buffers', {})
    require(isinstance(buffers, dict), 'authorization_scope_invalid')
    normalized_buffers = {}
    for minutes in normalized_windows:
        buffer = buffers.get(str(minutes), buffers.get(minutes))
        if buffer is None:
            buffer = default_buffers.get(str(minutes),
                                         dict(DEFAULT_REQUIRED_WINDOWS).get(minutes, 0))
        require(_number(buffer) and 0 <= buffer <= 100, 'authorization_scope_invalid', buffer)
        normalized_buffers[str(minutes)] = float(buffer)
    local_buffer = value.get('localBudgetBuffer', default_local_buffer)
    require(_number(local_buffer) and 0 <= local_buffer <= 100,
            'authorization_scope_invalid', local_buffer)
    return {'requiredWindows': normalized_windows, 'reservePercent': float(reserve),
            'localBudgetBuffer': float(local_buffer),
            'buffers': normalized_buffers}


def _normalize_scope(value):
    """The authorization's window/buffer policy; defaults are the pilot's."""
    default_windows = [minutes for minutes, _ in DEFAULT_REQUIRED_WINDOWS]
    default_buffers = {str(minutes): float(buffer)
                       for minutes, buffer in DEFAULT_REQUIRED_WINDOWS}
    if value is None:
        return {'requiredWindows': default_windows,
                'reservePercent': DEFAULT_RESERVE_PERCENT,
                'localBudgetBuffer': 0.0,
                'buffers': default_buffers}
    normalized = _normalize_scope_entry(
        value,
        default_windows=default_windows,
        default_reserve=DEFAULT_RESERVE_PERCENT,
        default_buffers=default_buffers,
        default_local_buffer=0.0,
    )
    pools = value.get('pools')
    if pools is not None:
        require(isinstance(pools, dict), 'authorization_scope_invalid')
        normalized_pools = {}
        for pool_id, entry in pools.items():
            pool_key = _text(pool_id, 'authorization_scope_invalid')
            normalized_pools[pool_key] = _normalize_scope_entry(
                entry,
                default_windows=normalized['requiredWindows'],
                default_reserve=normalized['reservePercent'],
                default_buffers=normalized['buffers'],
                default_local_buffer=normalized['localBudgetBuffer'],
            )
        normalized['pools'] = normalized_pools
    if 'poolConcurrency' in value:
        concurrency = value['poolConcurrency']
        require(isinstance(concurrency, dict), 'authorization_scope_invalid')
        for pool_id, limit in concurrency.items():
            require(isinstance(pool_id, str) and 0 < len(pool_id) <= 256
                    and pool_id.isprintable() and not any(c.isspace() for c in pool_id),
                    'authorization_scope_invalid', pool_id)
            _integer(limit, 'authorization_scope_invalid', minimum=1)
        normalized['poolConcurrency'] = dict(concurrency)
    if 'mentoredFailureThreshold' in value:
        normalized['mentoredFailureThreshold'] = _integer(
            value['mentoredFailureThreshold'], 'authorization_scope_invalid', minimum=1)
    return normalized


def _text(value, code):
    require(isinstance(value, str) and bool(value.strip()), code, value)
    return value


def _private_dir(path):
    path = Path(path)
    require(not path.is_symlink(), 'scheduler_symlink_refused', str(path))
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def _fsync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _json(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False)


def _load(value):
    if value is None:
        return None
    return json.loads(value)


def _provider_identity(value):
    require(isinstance(value, dict), 'authorization_provider_identity_invalid')
    return {key: _text(value.get(key), 'authorization_provider_identity_invalid')
            for key in ('provider', 'host', 'owner', 'repo')}


def task_key_for(repo, provider_identity, issue):
    return lifecycle.task_key(repo, provider_identity, issue)


def normalize_launch_outcome(value):
    """One shape for a fake adapter, a raw RPC receipt or an exception result.

    The mapping never invents a successful start. A raw ``ok:false`` receipt is
    ``failed`` but still retains occupancy; a receipt without delivery evidence
    is ``unconfirmed``; an adapter that raised is ``unknown``. ``never_started``
    is only returned when the adapter explicitly says so *and* carries proof.
    """
    if value is None:
        return {'status': 'unknown', 'reason': 'launch_outcome_unknown',
                'worktree': None, 'identity': None, 'delivery': None,
                'proof': None, 'evidence': None}
    require(isinstance(value, dict), 'launch_outcome_invalid')
    if 'status' in value:
        status = value.get('status')
        require(status in LAUNCH_STATUSES, 'launch_outcome_invalid', status)
        outcome = {'status': status,
                   'reason': value.get('reason'),
                   'worktree': value.get('worktree'),
                   'identity': value.get('identity'),
                   'delivery': value.get('delivery'),
                   'proof': value.get('proof'),
                   'evidence': value.get('evidence'),
                   **({'launchReceipt': value['launchReceipt']} if 'launchReceipt' in value else {})}
        if status == 'never_started':
            require(isinstance(outcome['proof'], str) and outcome['proof'].strip(),
                    'never_started_proof_required')
        return outcome
    if value.get('ok') is False:
        error = value.get('error') or {}
        return {'status': 'failed', 'reason': error.get('code') or 'workspace_create_failed',
                'worktree': None, 'identity': None, 'delivery': None,
                'proof': None, 'evidence': value}
    result = value.get('result')
    if not isinstance(result, dict):
        return {'status': 'unknown', 'reason': 'launch_outcome_unknown',
                'worktree': None, 'identity': None, 'delivery': None,
                'proof': None, 'evidence': value}
    worktree = result.get('worktree') if isinstance(result.get('worktree'), dict) else None
    if worktree and result.get('agentTerminalHandle'):
        worktree = {**worktree, 'agentTerminalHandle': result['agentTerminalHandle']}
    delivery = value.get('delivery')
    if delivery is None:
        delivery = result.get('delivery')
    verdict = delivery.get('verdict') if isinstance(delivery, dict) else None
    identity = value.get('identity')
    if identity is None:
        identity = result.get('identity')
    identity = identity if isinstance(identity, dict) else None
    status = 'started' if verdict == 'development_started' else 'unconfirmed'
    delivery = delivery if isinstance(delivery, dict) else {}
    return {'status': status, 'reason': (delivery or {}).get('reason'),
            'worktree': worktree, 'identity': identity, 'delivery': delivery,
            'proof': None, 'evidence': value,
            **({'launchReceipt': result['launchReceipt']} if 'launchReceipt' in result else {})}


def _issue_evidence_digest(issue):
    """Digest of the frozen issue facts a candidate check actually compared.

    Any change to these fields is the early-invalidation signal that clears a
    persisted cooldown before ``next_check_at`` (issue #566).
    """
    return lifecycle.digest(lifecycle.canonical({
        key: issue.get(key) for key in
        ('number', 'url', 'title', 'labels', 'state', 'assignees')}))


def classify_candidate_failure(code, *, stop=None):
    """Map one candidate-check refusal to its blast radius (issue #566).

    Returns one of ``local`` (determinate, cool the issue), ``pool`` (pool or
    path-scoped limit, skip the pool and continue), ``transient`` (snapshot
    drift, recheck next round), ``global`` (stop the round) or ``unknown``
    (conservative freeze of the affected scheduling domain). An
    unrecognized code is ``unknown``, never silently local.
    """
    if isinstance(stop, dict):
        scope = stop.get('scope')
        if scope in ('global', 'user'):
            return 'global'
        if scope == 'pool':
            return 'pool'
        if scope == 'repo':
            # A persisted repo stop is a determinate block, not an unknown
            # result: it stops this round's domain without freezing it.
            return 'global'
        if scope == 'path':
            return 'local'
        return 'unknown'
    if code in _TRANSIENT_DRIFT_CODES:
        return 'transient'
    if code in _POOL_FAILURE_CODES:
        return 'pool'
    if code in _GLOBAL_FAILURE_CODES:
        return 'global'
    if code in _LOCAL_BLOCK_CODES:
        return 'local'
    return 'unknown'


def _cooldown_ms(skip_count, *, period_ms):
    """Capped exponential backoff, floored at one scheduling period."""
    floor = period_ms if type(period_ms) is int and period_ms > 0 \
        else DEFAULT_TICK_PERIOD_MS
    backoff = CANDIDATE_COOLDOWN_BASE_MS * (2 ** min(max(skip_count - 1, 0), 10))
    return min(CANDIDATE_COOLDOWN_MAX_MS, max(floor, backoff))


def build_launch_request(authorization, recommended, issue, attempt_id):
    """The plain request handed to the injected launch adapter."""
    require(isinstance(authorization, dict), 'authorization_missing')
    require(isinstance(recommended, dict), 'recommended_candidate_missing')
    issue = _integer(issue, 'issue_required', minimum=1)
    # Issue #526: the plan's per-item launchMode decides the execution shape;
    # a mentored recommendation only survives an explicit mentored grant —
    # anything else degrades to the single launch the worker candidate already
    # describes, never to an unauthorized pair. A grant alone never promotes
    # an item the plan left unmarked.
    planned_mode = recommended.get('launchMode')
    launch_mode = ('mentored' if planned_mode == 'mentored'
                   and authorization['launchMode'] == 'mentored' else 'single')
    mentor = recommended.get('mentor')
    if launch_mode == 'mentored':
        require(isinstance(mentor, dict)
                and all(isinstance(mentor.get(key), str) and mentor[key].strip()
                        for key in planner.CANDIDATE_FIELDS),
                'mentor_candidate_invalid')
    # Issue #527: keep the planned/actual shape, dual pools and any explicit
    # degradation decision on the request so both stores can record it.
    degraded = False
    degradation_reason = None
    if planned_mode == 'mentored' and authorization['launchMode'] != 'mentored':
        degraded = True
        degradation_reason = 'authorization_single_grant'
    elif planned_mode == 'single':
        reason_code = ((recommended.get('launchModeReason') or {})
                       .get('code') if isinstance(recommended.get('launchModeReason'), dict)
                       else None)
        if reason_code in MENTORED_DEGRADATION_REASONS:
            degraded = True
            degradation_reason = reason_code
    planned_mentor = mentor if isinstance(mentor, dict) \
        else (recommended.get('plannedMentor')
              if isinstance(recommended.get('plannedMentor'), dict) else None)
    return {
        'attemptId': attempt_id,
        'taskKey': lifecycle.task_key(authorization['repo'],
                                      authorization['providerIdentity'], issue),
        'repo': authorization['repo'],
        'providerIdentity': authorization['providerIdentity'],
        'runtimeId': authorization['runtimeId'],
        'issue': issue,
        'title': recommended.get('title'),
        'url': recommended.get('url'),
        # Issue #561: a mentored launch's top-level fields are the plan's Worker
        # candidate, which the host's own ranking need not have picked — pin it
        # through the same verified autoEvolveCandidate binding an explicit
        # selection uses, or admission would re-rank to a different candidate.
        **({'autoEvolveCandidate': {key: recommended[key] for key in planner.CANDIDATE_FIELDS}}
           if recommended.get('selection') in ('explicit', 'pool_fallback')
           or launch_mode == 'mentored' else {}),
        'agent': recommended.get('agent'),
        'profile': recommended.get('profile'),
        'modelId': recommended.get('modelId'),
        'poolId': recommended.get('poolId'),
        # AE-14: the goals version/match active at launch, for per-version
        # outcome statistics. Absent when no goals config was compared.
        **({'goal': recommended['goal']}
           if isinstance(recommended.get('goal'), dict) else {}),
        'launchMode': launch_mode,
        'workerPool': recommended.get('poolId'),
        'mentorPool': (planned_mentor or {}).get('poolId'),
        'degradedToSingle': degraded,
        'degradationReason': degradation_reason,
        'workerAgent': recommended.get('agent'),
        'mentorAgent': (planned_mentor or {}).get('agent'),
        **({'mentor': {key: mentor[key] for key in planner.CANDIDATE_FIELDS}}
           if launch_mode == 'mentored' and isinstance(mentor, dict) else {}),
        'authorizationVersion': authorization.get('version'),
        'authId': authorization['authId'],
        'origin': 'auto_refill',
    }


def _max_snapshot_age(snapshot):
    authorization = snapshot.get('authorization') or {}
    value = authorization.get('maxSnapshotAgeMs', DEFAULT_MAX_SNAPSHOT_AGE_MS)
    return value if _number(value) and value > 0 else DEFAULT_MAX_SNAPSHOT_AGE_MS


def _backlog_count(connection, items, repo=None):
    # Count pending local work even when the caller's inbox is incomplete.
    # Scope local attempts to one repo so issue numbers from another repository
    # neither collide with nor inflate this authorization's backlog.
    query = ("SELECT issue, task_key FROM attempts WHERE state IN "
             "('ReadyForReview', 'NeedsDecision', 'Blocked')")
    params = ()
    if repo is not None:
        query += ' AND repo = ?'
        params = (repo,)
    rows = connection.execute(query, params)
    local = {row['issue']: row['task_key'] for row in rows}
    keys = set(local.values())
    require(isinstance(items, list), 'human_backlog_invalid')
    for item in items:
        if isinstance(item, dict):
            if item.get('notification') is True or item.get('kind') == 'notification':
                continue
            item = item.get('taskKey') or item.get('task') or item.get('issue')
        require(type(item) in (str, int) and bool(item), 'human_backlog_invalid')
        keys.add(local.get(item, item))
    return len(keys)


def _pool_windows(pool):
    if isinstance(pool.get('windows'), list):
        return pool['windows']
    normalized = lifecycle.normalize_snapshot(pool)
    return (normalized or {}).get('windows') or []


def _pool_snapshot(snapshot, pool_id):
    # Issue #561: a mentored heavy Worker is ranked under the stepped-down
    # workerQuotaDecision, so its pool snapshot can live there instead of (or
    # fresher than) the issue-tier quotaDecision.
    for key in ('quotaDecision', 'workerQuotaDecision'):
        quota = snapshot.get(key) or {}
        pools = quota.get('poolSnapshots') or {}
        if not isinstance(pools, dict):
            continue
        value = pools.get(pool_id)
        if isinstance(value, dict):
            return value
    return None


def _plan_summary(plan):
    return {'status': plan.get('status'), 'launchable': plan.get('launchable'),
            'recommended': plan.get('recommended'),
            'reasons': plan.get('reasons'), 'concurrency': plan.get('concurrency')}


def _mentored_failure_threshold(snapshot_auth, scope):
    """Configured consecutive-failure threshold for mentored fallback."""
    values = []
    if isinstance(scope, dict):
        values.append(scope.get('mentoredFailureThreshold'))
        values.append(scope.get('mentoredFailureLimit'))
    if isinstance(snapshot_auth, dict):
        values.append(snapshot_auth.get('mentoredFailureThreshold'))
        values.append(snapshot_auth.get('mentoredFailureLimit'))
        mentored = snapshot_auth.get('mentored')
        if isinstance(mentored, dict):
            values.append(mentored.get('failureThreshold'))
            values.append(mentored.get('maxConsecutiveFailures'))
    for value in values:
        if type(value) is int and value >= 1:
            return value
    return DEFAULT_MENTORED_FAILURE_THRESHOLD


def _pool_scope(scope, pool, pool_id=None):
    pools = scope.get('pools')
    if not isinstance(pools, dict):
        return None
    target = pool_id or (pool.get('poolId') if isinstance(pool, dict) else None)
    if isinstance(target, str) and target in pools and isinstance(pools[target], dict):
        return pools[target]
    return None


def _resolve_window_rules(pool, scope, pool_id=None):
    """Resolve `(windowMinutes, reservePercent, bufferPercent)` rules for one pool.

    Precedence:
    1. Explicit per-pool override in `scope['pools'][pool_id]`.
    2. Pool-declared `admissionWindows` carried on the runtime snapshot (fail-closed
       if present but empty or malformed).
    3. Global `scope['requiredWindows']` fallback.
    """
    pool_scope = _pool_scope(scope, pool, pool_id=pool_id)
    if pool_scope is not None:
        reserve = pool_scope['reservePercent']
        buffers = pool_scope['buffers']
        return [(minutes, reserve, buffers[str(minutes)])
                for minutes in pool_scope['requiredWindows']], None
    raw_rules = pool.get('admissionWindows')
    if raw_rules is not None:
        if not isinstance(raw_rules, list) or not raw_rules:
            return None, {'code': 'window_unknown', 'detail': 'admission_windows_invalid'}
        rules = []
        seen = set()
        scope_reserve = scope['reservePercent']
        scope_buffers = scope['buffers']
        for entry in raw_rules:
            if not isinstance(entry, dict):
                return None, {'code': 'window_unknown', 'detail': 'admission_windows_invalid'}
            minutes = entry.get('windowMinutes')
            if type(minutes) is not int or minutes < 1 or minutes in seen:
                return None, {'code': 'window_unknown', 'detail': 'admission_windows_invalid'}
            seen.add(minutes)
            rule_reserve = entry.get('userReservePercent')
            if (not _number(rule_reserve) or not 0 <= rule_reserve <= 100):
                return None, {'code': 'window_unknown',
                              'detail': 'admission_windows_invalid'}
            reserve = max(scope_reserve, float(rule_reserve))
            rule_buffer = entry.get('taskBufferPercent')
            if (not _number(rule_buffer) or not 0 <= rule_buffer <= 100):
                return None, {'code': 'window_unknown',
                              'detail': 'admission_windows_invalid'}
            scope_buffer = scope_buffers.get(str(minutes))
            if scope_buffer is not None:
                buffer = max(float(scope_buffer), float(rule_buffer))
            else:
                buffer = float(rule_buffer)
            rules.append((minutes, reserve, buffer))
        return rules, None
    reserve = scope['reservePercent']
    buffers = scope['buffers']
    return [(minutes, reserve, buffers[str(minutes)])
            for minutes in scope['requiredWindows']], None


def _reservation_buffers(pool, scope, pool_id=None):
    scope = scope or _normalize_scope(None)
    if isinstance(pool, dict) and pool.get('source') == 'live_quota':
        rules, error = _resolve_window_rules(pool, scope, pool_id=pool_id)
        if error is None and rules:
            return {str(minutes): buffer for minutes, _, buffer in rules}
    pool_scope = _pool_scope(scope, pool, pool_id=pool_id)
    return (pool_scope or scope)['buffers']


def _local_budget_reasons(pool, scope, *, pool_id=None, constraint=None):
    """Fail-closed check for `local_budget` pools: no subscription windows, only
    a fresh local usage scan behind `localBudgetUsedPercent`."""
    reasons = []
    in_flight = pool.get('activeInFlight')
    if not occupancy.in_flight_verified(pool, constraint):
        reasons.append({'code': 'in_flight_unattributed', 'activeInFlight': in_flight})
    if pool.get('localBudgetFreshness') != 'fresh':
        reasons.append({'code': 'window_unknown', 'detail': 'local_budget_freshness'})
    used = pool.get('localBudgetUsedPercent')
    projected = pool.get('localBudgetProjectedUsedPercent') if constraint else used
    if (not _number(used) or not 0 <= used <= 100
            or not _number(projected) or not used <= projected):
        reasons.append({'code': 'window_unknown', 'detail': 'local_budget_used_percent'})
    else:
        effective_scope = _pool_scope(scope, pool, pool_id=pool_id) or scope
        remaining = 100 - projected
        required = effective_scope['reservePercent'] + effective_scope.get('localBudgetBuffer', 0)
        if remaining < required:
            reasons.append({'code': 'window_below_reserve',
                            'remainingPercent': remaining,
                            'requiredPercent': required})
    return reasons


def _window_reasons(pool, scope, at, max_age, *, pool_id=None, constraint=None):
    """Per-pool necessary-window check, independent of the plan's admission."""
    require(isinstance(pool, dict), 'pool_snapshot_invalid')
    scope = scope or _normalize_scope(None)
    reasons = []
    if pool.get('isStale') is not False:
        reasons.append({'code': 'pool_snapshot_stale'})
    observed = pool.get('observedAt')
    if not _number(observed):
        reasons.append({'code': 'pool_snapshot_missing'})
    else:
        if observed > at:
            reasons.append({'code': 'pool_snapshot_from_future', 'observedAt': observed})
        elif at - observed > max_age:
            reasons.append({'code': 'pool_snapshot_expired', 'observedAt': observed})
    cooldown = pool.get('cooldownUntil')
    if _number(cooldown) and cooldown > at:
        reasons.append({'code': 'pool_cooldown', 'cooldownUntil': cooldown})
    host_limit = pool.get('maxConcurrency')
    if constraint and (type(host_limit) is not int
                       or host_limit <= len(constraint['launches'])):
        reasons.append({'code': 'in_flight_unattributed', 'detail': 'host_capacity'})
    admission = pool.get('admission')
    if not isinstance(admission, dict):
        reasons.append({'code': 'admission_unverified'})
    elif admission.get('status') == 'held':
        reasons.append({'code': 'pool_held', 'detail': admission.get('reason')})
    elif admission.get('status') != 'admitted':
        reasons.append({'code': 'admission_unverified'})
    if pool.get('source') == 'local_budget':
        return reasons + _local_budget_reasons(pool, scope, pool_id=pool_id,
                                               constraint=constraint)
    in_flight = pool.get('activeInFlight')
    # Older hosts omit observationIsAttributed on first-party live_quota pools;
    # only an absent key is inferred as True, while any explicit non-bool value
    # is refused. Non-live sources are never accepted as attributed against
    # in-flight activity; admission failures are already reported above.
    if (pool.get('source') != 'live_quota'
            or not occupancy.in_flight_verified(pool, constraint)):
        reasons.append({'code': 'in_flight_unattributed', 'activeInFlight': in_flight})
    windows = _pool_windows(pool)
    by_minutes = {}
    duplicate_minutes = set()
    for row in windows:
        if not isinstance(row, dict):
            continue
        minutes = row.get('windowMinutes')
        if minutes in by_minutes:
            duplicate_minutes.add(minutes)
        else:
            by_minutes[minutes] = row
    rules, rules_error = _resolve_window_rules(pool, scope, pool_id=pool_id)
    if rules_error is not None:
        reasons.append(rules_error)
        return reasons
    for minutes, reserve, buffer in rules:
        row = None if minutes in duplicate_minutes else by_minutes.get(minutes)
        if row is None:
            reasons.append({'code': 'window_missing', 'windowMinutes': minutes})
            continue
        used = row.get('usedPercent')
        observed = row.get('observedAt')
        resets = row.get('resetsAt')
        if (not _number(used) or not 0 <= used <= 100 or not _number(observed)
                or not 0 <= at - observed <= max_age or not _number(resets) or resets <= at):
            reasons.append({'code': 'window_unknown', 'windowMinutes': minutes})
            continue
        remaining = 100 - used
        required = reserve + buffer
        if constraint:
            required += len(constraint['launches']) * buffer
        if remaining < required:
            reasons.append({'code': 'window_below_reserve', 'windowMinutes': minutes,
                            'remainingPercent': remaining,
                            'requiredPercent': required})
    return reasons


def _emergency_issue_ok(evidence, permit, issue):
    """Live issue re-verification shared by refusal pre-check and dispatch.

    The issue must still be open, not manually rejected or closed, carry the
    unchanged body digest and baseline the permit bound, and stay bound to
    the registry entry for this fingerprint: every registry key present must
    match, and at least one must be present — a mismatched ``registryIssue``
    can never be rescued by a matching ``registryFingerprint`` (or vice
    versa).
    """
    registry_issue = evidence.get('registryIssue')
    registry_fingerprint = evidence.get('registryFingerprint')
    bound = (registry_issue is None or registry_issue == issue) \
        and (registry_fingerprint is None
             or registry_fingerprint == permit['fault_fingerprint']) \
        and (registry_issue is not None or registry_fingerprint is not None)
    return (evidence.get('open') is True
            and evidence.get('rejected') is not True
            and evidence.get('closed') is not True
            and evidence.get('bodyDigest') == permit['body_digest']
            and evidence.get('baselineSha') == permit['baseline_sha']
            and bound)


class SchedulerStore:
    """One private SQLite store; every mutating method is a single transaction."""

    def __init__(self, state_dir, *, clock=lifecycle.now_ms, read_only=False):
        self.state_dir = Path(state_dir)
        require(self.state_dir.is_absolute(), 'absolute_state_dir_required')
        self.state_dir = self.state_dir.resolve()
        self.clock = clock
        self.read_only = read_only
        self.directory = self.state_dir / STORE_RELATIVE.parent
        require(not self.directory.is_symlink(), 'scheduler_symlink_refused')
        if not read_only:
            _private_dir(self.directory)
        self.path = self.directory / STORE_RELATIVE.name
        require(not self.path.is_symlink(), 'scheduler_symlink_refused', str(self.path))
        if not read_only:
            self._initialize()

    # ------------------------------------------------------------------ store

    def _connect(self):
        target = self.path.as_uri() + '?mode=ro' if self.read_only else str(self.path)
        connection = sqlite3.connect(target, uri=self.read_only, timeout=2.0, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute('PRAGMA busy_timeout = 2000')
        connection.execute('PRAGMA foreign_keys = ON')
        connection.execute('PRAGMA synchronous = FULL')
        return connection

    def _check_existing_schema_ro(self):
        """Read-only schemaVersion gate before any DDL or write transaction."""
        conn = sqlite3.connect(self.path.as_uri() + '?mode=ro', uri=True,
                               timeout=2.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            table = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='meta'"
            ).fetchone()
            if table is None:
                return
            row = conn.execute(
                "SELECT value FROM meta WHERE key = 'schemaVersion'"
            ).fetchone()
            if row is not None:
                require(row['value'] in ('1', '2', '3', str(SCHEMA_VERSION)),
                        'scheduler_schema_unsupported', row['value'])
        finally:
            conn.close()

    def _initialize(self):
        existed = self.path.exists()
        if existed:
            self._check_existing_schema_ro()
        with self._transaction(write=True) as connection:
            # Execute the DDL in the same transaction as the backfill and index swap.
            for statement in _SCHEMA.split(';'):
                if statement.strip():
                    connection.execute(statement)
            row = connection.execute(
                'SELECT value FROM meta WHERE key = ?', ('schemaVersion',)).fetchone()
            version = row['value'] if row is not None else None
            if version == '1':
                connection.execute('ALTER TABLE attempts ADD COLUMN slot_number INTEGER')
                # A v1 store could represent only one occupied attempt. A split
                # slot/reservation is contradictory and fails the unique backfill.
                connection.execute(
                    f'UPDATE attempts SET slot_number = 1 WHERE {_HELD}')
                connection.execute('DROP INDEX one_held_slot')
                connection.execute('DROP INDEX one_held_reservation')
                version = '2'
            if version == '2':
                # v3 makes each attempt's generation authoritative and adds the
                # single-use retry license. Existing rows keep their history:
                # generations are backfilled in (created_at, attempt_id) order
                # and unresolved sends are marked for reconciliation, never
                # silently retried.
                columns = {item[1] for item in connection.execute(
                    'PRAGMA table_info(attempts)')}
                if 'generation' not in columns:
                    connection.execute(
                        'ALTER TABLE attempts ADD COLUMN generation INTEGER')
                connection.execute(
                    '''UPDATE attempts SET generation = (
                        SELECT COUNT(*) FROM attempts older
                        WHERE older.task_key = attempts.task_key
                          AND (older.created_at < attempts.created_at
                               OR (older.created_at = attempts.created_at
                                   AND older.attempt_id <= attempts.attempt_id)))''')
                now = self.clock()
                for task_key_value, in connection.execute(
                        'SELECT DISTINCT task_key FROM attempts').fetchall():
                    latest = connection.execute(
                        '''SELECT attempt_id, state, repo, issue, request,
                                  created_at FROM attempts
                           WHERE task_key = ?
                           ORDER BY created_at DESC, attempt_id DESC LIMIT 1''',
                        (task_key_value,)).fetchone()
                    generation = connection.execute(
                        'SELECT MAX(generation) FROM attempts WHERE task_key = ?',
                        (task_key_value,)).fetchone()[0]
                    terminal = latest['state'] in lifecycle.TERMINAL_STATES
                    connection.execute(
                        '''INSERT INTO issue_generations(
                               task_key, repo, issue, generation, current_attempt_id,
                               intent_digest, send_status, created_at, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                        (task_key_value, latest['repo'], latest['issue'],
                         generation, latest['attempt_id'],
                         lifecycle.digest(lifecycle.canonical(_load(latest['request']))),
                         'reconciled' if terminal else 'pending_reconcile',
                         latest['created_at'], now))
                version = '3'
            if version == '3':
                # v4 adds per-issue candidate-check cooldown/fairness state
                # (issue #566). Existing stores start with an empty table:
                # no candidate is cooled until a real check records a skip.
                connection.execute(
                    '''CREATE TABLE IF NOT EXISTS candidate_checks (
                           task_key TEXT PRIMARY KEY,
                           repo TEXT NOT NULL,
                           issue INTEGER NOT NULL,
                           category TEXT NOT NULL,
                           reason TEXT NOT NULL,
                           next_check_at INTEGER NOT NULL,
                           skip_count INTEGER NOT NULL DEFAULT 0,
                           first_blocked_at INTEGER NOT NULL,
                           evidence_digest TEXT,
                           updated_at INTEGER NOT NULL)''')
                version = '4'
            if version is None:
                connection.execute('INSERT INTO meta(key, value) VALUES (?, ?)',
                                   ('schemaVersion', str(SCHEMA_VERSION)))
            else:
                require(version == str(SCHEMA_VERSION),
                        'scheduler_schema_unsupported', version)
                if row['value'] != str(SCHEMA_VERSION):
                    connection.execute(
                        "UPDATE meta SET value = ? WHERE key = 'schemaVersion'",
                        (str(SCHEMA_VERSION),))
            connection.execute(
                f'CREATE UNIQUE INDEX IF NOT EXISTS occupied_slot_number '
                f'ON attempts(slot_number) WHERE {_HELD}')
            for action in ('INSERT', 'UPDATE'):
                connection.execute(
                    f"""CREATE TRIGGER IF NOT EXISTS occupied_slot_required_{action.lower()}
                    BEFORE {action} ON attempts
                    WHEN (NEW.slot = 'held' OR NEW.reservation = 'held')
                        AND (typeof(NEW.slot_number) != 'integer' OR NEW.slot_number < 1)
                    BEGIN SELECT RAISE(ABORT, 'occupied slot number required'); END""")
        if not existed:
            _fsync_dir(self.directory)
            _fsync_dir(self.directory.parent)

    @contextlib.contextmanager
    def _transaction(self, write=False):
        connection = self._connect()
        try:
            connection.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
            try:
                yield connection
            except BaseException:
                connection.execute('ROLLBACK')
                raise
            connection.execute('COMMIT')
        finally:
            connection.close()

    def _event(self, connection, kind, *, attempt_id=None, at=None, **detail):
        connection.execute(
            'INSERT INTO events(at, kind, attempt_id, detail) VALUES (?, ?, ?, ?)',
            (_at(at, self.clock), kind, attempt_id, _json(detail)))

    # ----------------------------------------------------------- authorization

    def _active_authorization(self, connection):
        return connection.execute(
            'SELECT * FROM authorizations WHERE status = ? ORDER BY granted_at DESC LIMIT 1',
            ('active',)).fetchone()

    def _expire_due(self, connection, at):
        row = self._active_authorization(connection)
        if row is not None and at >= row['deadline_at']:
            connection.execute(
                'UPDATE authorizations SET status = ?, updated_at = ? WHERE auth_id = ?',
                ('expired', at, row['auth_id']))
            self._event(connection, 'authorization-expired', at=at,
                        authId=row['auth_id'], deadlineAt=row['deadline_at'])
            return True
        return False

    def _prepare_authorization(self, *, repo, provider_identity, runtime_id, deadline_at,
                               max_starts, version, source, launch_mode, write_scope,
                               budget, scope, at):
        repo = _text(repo, 'authorization_repo_required')
        require(repo.startswith('id:') and len(repo) > 3, 'explicit_repo_id_required', repo)
        identity = _provider_identity(provider_identity)
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        at = _at(at, self.clock)
        deadline_at = _integer(deadline_at, 'authorization_deadline_required', minimum=0)
        require(deadline_at > at, 'authorization_deadline_in_past', deadline_at)
        require(deadline_at - at <= AUTHORIZATION_MAX_MS,
                'authorization_too_long', deadline_at - at)
        max_starts = _integer(max_starts, 'authorization_max_starts_invalid',
                              minimum=1, maximum=MAX_STARTS)
        require(launch_mode in LAUNCH_MODES, 'authorization_launch_mode_invalid',
                launch_mode)
        require(write_scope == 'worktree', 'authorization_write_scope_invalid', write_scope)
        normalized_scope = _normalize_scope(scope)
        value = {
            'authId': uuid.uuid4().hex, 'version': version, 'source': source, 'repo': repo,
            'providerIdentity': identity, 'runtimeId': runtime_id,
            'launchMode': launch_mode, 'writeScope': write_scope, 'budget': budget,
            'grantedAt': at, 'deadlineAt': deadline_at, 'maxStarts': max_starts,
            'startsUsed': 0, 'scope': normalized_scope,
        }
        return at, value

    def _insert_authorization(self, connection, value, at):
        connection.execute(
            '''INSERT INTO authorizations(
                   auth_id, version, source, repo, provider_identity, runtime_id,
                   launch_mode, write_scope, budget, granted_at, deadline_at,
                   max_starts, starts_used, status, scope, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?, ?)''',
            (value['authId'], value['version'], value['source'], value['repo'],
             _json(value['providerIdentity']), value['runtimeId'],
             value['launchMode'], value['writeScope'],
             None if value['budget'] is None else _json(value['budget']),
             at, value['deadlineAt'], value['maxStarts'], _json(value['scope']), at, at))
        connection.execute(
            '''UPDATE stops SET active = 0, cleared_at = ?, cleared_by = 'authorize',
                   clear_reason = 'new explicit authorization', clear_evidence = ?
               WHERE scope = 'global' AND code = 'authorization_expired' AND active = 1''',
            (at, _json({'authId': value['authId']})))
        self._event(connection, 'authorized', at=at, **value)

    def authorize(self, *, repo, provider_identity, runtime_id, deadline_at,
                  max_starts=DEFAULT_MAX_STARTS, version=None, source='operator',
                  launch_mode='single', write_scope='worktree', budget=None, scope=None,
                  at=None):
        """Record one explicit night authorization; never renews an old one.

        ``launch_mode`` defaults to ``single``; only an explicit ``mentored``
        grant additionally permits paired Worker/Mentor launches (issue #526).
        Any other mode is refused rather than recorded as a different
        execution shape. ``runtime_id`` binds the night to the original runtime
        so a later tick cannot silently run on another one.
        """
        at, value = self._prepare_authorization(
            repo=repo, provider_identity=provider_identity, runtime_id=runtime_id,
            deadline_at=deadline_at, max_starts=max_starts, version=version,
            source=source, launch_mode=launch_mode, write_scope=write_scope,
            budget=budget, scope=scope, at=at)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            if self._active_authorization(connection) is not None:
                raise SchedulerError('authorization_active', value['authId'])
            self._insert_authorization(connection, value, at)
        return value

    def renew_authorization(self, *, previous_auth_id, repo, provider_identity, runtime_id,
                            deadline_at, max_starts, launch_mode, write_scope, budget,
                            scope, at=None, before_commit=None):
        """Replace a renewable authorization in one transaction.

        ``previous_auth_id`` must still be the active row, or none may be
        active (the previous row expired). An optional ``before_commit``
        callback runs inside the transaction; if it raises, the revoke and
        insert roll back together so a failed side effect leaves the prior
        authorization intact.
        """
        at, value = self._prepare_authorization(
            repo=repo, provider_identity=provider_identity, runtime_id=runtime_id,
            deadline_at=deadline_at, max_starts=max_starts, version=None,
            source='operator', launch_mode=launch_mode, write_scope=write_scope,
            budget=budget, scope=scope, at=at)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._active_authorization(connection)
            if row is not None:
                require(row['auth_id'] == previous_auth_id,
                        'authorization_changed', row['auth_id'])
                connection.execute(
                    'UPDATE authorizations SET status = ?, updated_at = ? WHERE auth_id = ?',
                    ('revoked', at, row['auth_id']))
                self._event(
                    connection, 'authorization_revoked', at=at,
                    authId=row['auth_id'], repo=row['repo'],
                    runtimeId=row['runtime_id'], actor='operator',
                    reason='authorization renewal confirmed')
            self._insert_authorization(connection, value, at)
            if before_commit is not None:
                before_commit(value)
        return value

    def authorization(self):
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._active_authorization(connection)
            return _authorization_row(row) if row is not None else None

    def latest_authorization(self, *, repo=None):
        """Latest authorization row for ``repo`` (or the store), any status.

        Read-only stores never expire rows; writable stores expire the active
        authorization first so a past-deadline row reports ``expired``.
        """
        at = self.clock()
        with self._transaction(write=not self.read_only) as connection:
            if not self.read_only:
                self._expire_due(connection, at)
            sql = 'SELECT * FROM authorizations'
            params = []
            if repo is not None:
                sql += ' WHERE repo = ?'
                params.append(repo)
            sql += ' ORDER BY granted_at DESC, rowid DESC LIMIT 1'
            row = connection.execute(sql, params).fetchone()
            return _authorization_row(row) if row is not None else None

    def revoke_authorization(self, auth_id=None, *, actor, reason, at=None):
        """Explicitly revoke the active authorization before its deadline.

        Marks the active authorization ``status = 'revoked'`` and records an
        ``authorization_revoked`` audit event so an operator can issue a fresh
        authorization without waiting for natural expiry or editing SQLite.
        """
        actor = _text(actor, 'revoke_actor_required')
        reason = _text(reason, 'revoke_reason_required')
        if auth_id is not None:
            auth_id = _text(auth_id, 'authorization_id_required')
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._active_authorization(connection)
            require(row is not None, 'authorization_not_active', auth_id)
            if auth_id is not None:
                require(row['auth_id'] == auth_id, 'authorization_id_mismatch',
                        {'expected': auth_id, 'actual': row['auth_id']})
            connection.execute(
                'UPDATE authorizations SET status = ?, updated_at = ? WHERE auth_id = ?',
                ('revoked', at, row['auth_id']))
            self._event(
                connection, 'authorization_revoked', at=at,
                authId=row['auth_id'], repo=row['repo'],
                runtimeId=row['runtime_id'], actor=actor, reason=reason)
            return {
                'revoked': True,
                'authId': row['auth_id'],
                'repo': row['repo'],
                'providerIdentity': _load(row['provider_identity']),
                'runtimeId': row['runtime_id'],
                'actor': actor,
                'reason': reason,
                'revokedAt': at,
                'status': 'revoked',
            }

    def rebind_runtime(self, *, runtime_id, actor, reason, expected_repo,
                       expected_provider_identity, at=None):
        """Rebind the active authorization to a new process runtimeId.

        Fail-closed: requires an active, non-expired authorization whose
        ``repo`` and ``provider_identity`` exactly match the caller's live
        ``expected_repo`` and ``expected_provider_identity``, and refuses if
        any unrelated active global stop exists. Never extends ``deadline_at``
        or resets ``starts_used``. If an active global ``config_mismatch``
        stop with reason ``runtime differs from authorization`` is present, it
        is cleared in the same transaction with ``clear_reason = 'runtime_rebound'``.
        """
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        actor = _text(actor, 'rebind_actor_required')
        reason = _text(reason, 'rebind_reason_required')
        expected_repo = _text(expected_repo, 'authorization_repo_required')
        require(expected_repo.startswith('id:') and len(expected_repo) > 3,
                'explicit_repo_id_required', expected_repo)
        expected_identity = _provider_identity(expected_provider_identity)
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._active_authorization(connection)
            require(row is not None and row['deadline_at'] > at,
                    'authorization_not_active')
            require(row['repo'] == expected_repo, 'authorization_repo_mismatch',
                    {'expected': expected_repo, 'actual': row['repo']})
            actual_identity = _load(row['provider_identity'])
            require(actual_identity == expected_identity,
                    'provider_identity_mismatch',
                    {'expected': expected_identity, 'actual': actual_identity})
            global_stops = connection.execute(
                "SELECT * FROM stops WHERE scope = 'global' AND active = 1 ORDER BY stop_id"
            ).fetchall()
            mismatch_stop_ids = []
            for stop in global_stops:
                if (stop['code'] == 'config_mismatch'
                        and stop['reason'] == RUNTIME_MISMATCH_STOP_REASON):
                    mismatch_stop_ids.append(stop['stop_id'])
                else:
                    raise SchedulerError(
                        'blocking_global_stop',
                        {'code': stop['code'], 'reason': stop['reason']})
            previous_runtime_id = row['runtime_id']
            connection.execute(
                'UPDATE authorizations SET runtime_id = ?, updated_at = ? WHERE auth_id = ?',
                (runtime_id, at, row['auth_id']))
            stop_cleared = False
            if mismatch_stop_ids:
                clear_evidence = _json({
                    'authId': row['auth_id'],
                    'previousRuntimeId': previous_runtime_id,
                    'runtimeId': runtime_id,
                    'reason': reason,
                })
                connection.execute(
                    '''UPDATE stops
                          SET active = 0, cleared_at = ?, cleared_by = ?,
                              clear_reason = 'runtime_rebound', clear_evidence = ?
                        WHERE scope = 'global'
                          AND code = 'config_mismatch'
                          AND reason = ?
                          AND active = 1''',
                    (at, actor, clear_evidence, RUNTIME_MISMATCH_STOP_REASON))
                stop_cleared = True
            self._event(
                connection, 'authorization_runtime_rebound', at=at,
                authId=row['auth_id'], repo=row['repo'],
                providerIdentity=expected_identity,
                previousRuntimeId=previous_runtime_id, runtimeId=runtime_id,
                actor=actor, reason=reason, stopCleared=stop_cleared)
            updated = _authorization_row(self._active_authorization(connection))
            return {
                'rebound': True,
                'authId': updated['authId'],
                'repo': updated['repo'],
                'providerIdentity': updated['providerIdentity'],
                'previousRuntimeId': previous_runtime_id,
                'runtimeId': updated['runtimeId'],
                'deadlineAt': updated['deadlineAt'],
                'startsUsed': updated['startsUsed'],
                'maxStarts': updated['maxStarts'],
                'actor': actor,
                'reason': reason,
                'reboundAt': at,
                'stopCleared': stop_cleared,
            }

    def record_runtime_recovery(self, attempt_id, *, runtime_id,
                                previous_runtime_id, evidence=None, at=None):
        """Adopt one in-flight attempt after an authorization runtime rebind.

        Fail-closed inside one transaction: the attempt must be non-terminal,
        belong to the *active* authorization that now runs on ``runtime_id``
        (same ``auth_id``, repo and provider identity), and its persisted
        request must still name ``previous_runtime_id``. The original
        ``request`` JSON is never rewritten; the recovery decision and its
        evidence ride on the ``worktree`` receipt as ``runtimeRecovery`` and
        an ``runtime_recovery`` event, so a later tick or restart can re-derive
        the adoption without trusting caller claims. Occupancy is untouched:
        adoption only lets the current runtime keep observing the recorded
        workspace/terminal — settlement still goes through the normal gates.
        """
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        previous_runtime_id = _text(previous_runtime_id, 'runtime_identity_required')
        require(previous_runtime_id != runtime_id, 'runtime_recovery_not_needed')
        evidence = evidence if isinstance(evidence, dict) else {}
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._attempt_locked(connection, attempt_id)
            require(row['state'] not in lifecycle.TERMINAL_STATES,
                    'attempt_terminal', row['state'])
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            require(auth['runtime_id'] == runtime_id,
                    'runtime_recovery_runtime_mismatch',
                    {'authorized': auth['runtime_id'], 'observed': runtime_id})
            require(row['auth_id'] == auth['auth_id'], 'authorization_changed')
            require(auth['repo'] == row['repo'], 'repo_not_authorized', row['repo'])
            request = _load(row['request']) or {}
            require(request.get('runtimeId') == previous_runtime_id,
                    'runtime_recovery_previous_mismatch',
                    {'expected': previous_runtime_id,
                     'actual': request.get('runtimeId')})
            require(request.get('providerIdentity') == _load(auth['provider_identity']),
                    'provider_identity_mismatch')
            known = _load(row['worktree']) or {}
            require(known.get('id') and known.get('agentTerminalHandle'),
                    'launch_binding_missing')
            recovery = known.get('runtimeRecovery') or {}
            duplicate = (recovery.get('runtimeId') == runtime_id
                         and recovery.get('previousRuntimeId') == previous_runtime_id)
            if not duplicate:
                connection.execute(
                    'UPDATE attempts SET worktree = ?, updated_at = ? '
                    'WHERE attempt_id = ?',
                    (_json({**known, 'runtimeRecovery': {
                        'runtimeId': runtime_id,
                        'previousRuntimeId': previous_runtime_id,
                        'at': at, 'evidence': evidence}}), at, attempt_id))
            self._event(connection, 'runtime_recovery', attempt_id=attempt_id, at=at,
                        runtimeId=runtime_id, previousRuntimeId=previous_runtime_id,
                        state=row['state'], duplicate=duplicate, evidence=evidence)
            return {'attemptId': attempt_id, 'adopted': True, 'duplicate': duplicate,
                    'state': row['state'], 'runtimeId': runtime_id,
                    'previousRuntimeId': previous_runtime_id}

    # ------------------------------------------------------------- stops

    def _pause_locked(self, connection, *, scope, target='', code, reason,
                      evidence=None, recovery_basis=None, at=None):
        existing = connection.execute(
            'SELECT * FROM stops WHERE scope = ? AND target = ? AND active = 1',
            (scope, target)).fetchone()
        if existing is not None:
            if existing['code'] != code:
                self._event(connection, 'additional-stop', scope=scope, target=target,
                            code=code, reason=reason, evidence=evidence, at=at)
            return {**_stop_row(existing), 'duplicate': True}
        cursor = connection.execute(
            '''INSERT INTO stops(scope, target, code, reason, evidence,
                                 recovery_basis, active, triggered_at)
               VALUES (?, ?, ?, ?, ?, ?, 1, ?)''',
            (scope, target, code, reason, None if evidence is None else _json(evidence),
             recovery_basis, at))
        stop = connection.execute('SELECT * FROM stops WHERE stop_id = ?',
                                  (cursor.lastrowid,)).fetchone()
        self._event(connection, 'paused', at=at, stop=_stop_row(stop))
        return {**_stop_row(stop), 'duplicate': False}

    def pause(self, *, scope, target='', code, reason, evidence=None,
              recovery_basis=None, at=None):
        """Persist a stop. The first trigger is kept; repeats are duplicates."""
        require(scope in STOP_SCOPES, 'stop_scope_invalid', scope)
        require(code in STOP_CODES, 'stop_code_invalid', code)
        reason = _text(reason, 'stop_reason_required')
        target = target or ''
        if scope != 'global':
            require(bool(target), 'stop_target_required', scope)
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            return self._pause_locked(connection, scope=scope, target=target, code=code,
                                      reason=reason, evidence=evidence,
                                      recovery_basis=recovery_basis, at=at)

    def resume(self, *, scope, target='', actor, reason, recovery_basis,
               recheck, stop_id=None, at=None):
        """Clear one stop only after an explicit actor and a positive re-read.

        ``recheck`` is required and must return ``True`` or a mapping whose
        ``ok`` is exactly ``True``. A raw fact mapping, ``{'ok': False}`` or an
        elapsed time is not recovery evidence. When ``stop_id`` is given, the
        stop cleared inside the transaction must be that exact row: a stop
        that replaced it after the caller's eligibility check is refused.
        """
        require(scope in STOP_SCOPES, 'stop_scope_invalid', scope)
        require(callable(recheck), 'resume_recheck_required', scope)
        actor = _text(actor, 'resume_actor_required')
        reason = _text(reason, 'resume_reason_required')
        recovery_basis = _text(recovery_basis, 'resume_recovery_basis_required')
        if stop_id is not None:
            require(type(stop_id) is int, 'resume_stop_id_invalid', stop_id)
        target = target or ''
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            stop = connection.execute(
                'SELECT * FROM stops WHERE scope = ? AND target = ? AND active = 1',
                (scope, target)).fetchone()
            if stop is None:
                return {'resumed': False, 'reason': 'no_active_stop',
                        'scope': scope, 'target': target}
            require(stop_id is None or stop['stop_id'] == stop_id,
                    'resume_stop_changed', scope)
            evidence = recheck()
            require(evidence is True or (isinstance(evidence, dict)
                                         and evidence.get('ok') is True),
                    'resume_recheck_failed', scope)
            connection.execute(
                '''UPDATE stops SET active = 0, cleared_at = ?, cleared_by = ?,
                       clear_reason = ?, clear_evidence = ?, recovery_basis = ?
                   WHERE stop_id = ?''',
                (at, actor, reason,
                 None if evidence is True else _json(evidence), recovery_basis,
                 stop['stop_id']))
            self._event(connection, 'resumed', at=at, code=stop['code'], scope=scope, target=target,
                        stopId=stop['stop_id'], actor=actor, reason=reason,
                        recoveryBasis=recovery_basis, recheck=evidence)
            return {'resumed': True, 'scope': scope, 'target': target,
                    'actor': actor, 'recoveryBasis': recovery_basis,
                    'recheck': evidence}

    def active_stops(self):
        with self._transaction() as connection:
            rows = connection.execute(
                'SELECT * FROM stops WHERE active = 1 ORDER BY stop_id').fetchall()
            return [_stop_row(row) for row in rows]

    def _blocking_stop(self, connection, *, pool_id=None, repo=None, path=None):
        rows = connection.execute(
            'SELECT * FROM stops WHERE active = 1 ORDER BY stop_id').fetchall()
        for row in rows:
            if row['scope'] == 'global':
                return _stop_row(row)
            if row['scope'] == 'user':
                return _stop_row(row)
            if row['scope'] == 'pool' and pool_id is not None and row['target'] == pool_id:
                return _stop_row(row)
            if row['scope'] == 'repo' and repo is not None and row['target'] == repo:
                return _stop_row(row)
            if row['scope'] == 'path' and path is not None and row['target'] == path:
                return _stop_row(row)
        return None

    # --------------------------------------------------- claim / slot / start

    def _attempt_locked(self, connection, attempt_id):
        row = connection.execute('SELECT * FROM attempts WHERE attempt_id = ?',
                                 (attempt_id,)).fetchone()
        require(row is not None, 'attempt_not_found', attempt_id)
        return row

    def _latest_terminal_locked(self, connection, task_key):
        placeholders = ','.join('?' for _ in lifecycle.TERMINAL_STATES)
        return connection.execute(
            'SELECT * FROM attempts WHERE task_key = ? AND state IN (%s) '
            'ORDER BY rowid DESC LIMIT 1' % placeholders,
            (task_key, *sorted(lifecycle.TERMINAL_STATES))).fetchone()

    def _held_locked(self, connection):
        return [_attempt_row(row) for row in connection.execute(
            f'SELECT * FROM attempts WHERE {_HELD} ORDER BY attempt_id')]

    def _live_emergency_request_locked(self, connection, task_key, at):
        """A pending emergency request that still holds dispatch priority.

        "Live" means pending, unexpired, bound to an issued unexpired permit
        and to an active unexpired emergency authorization. Anything less has
        already lost its priority and must not block ordinary scheduling
        (issue #569: expired requests revoke priority).
        """
        rows = connection.execute(
            "SELECT * FROM emergency_requests WHERE task_key = ? "
            "AND status = 'pending'", (task_key,)).fetchall()
        for row in rows:
            if row['expires_at'] <= at:
                continue
            permit = connection.execute(
                "SELECT 1 FROM triage_permits WHERE permit_id = ? "
                "AND status = 'issued' AND expires_at > ?",
                (row['triage_permit_id'], at)).fetchone()
            grant = connection.execute(
                'SELECT 1 FROM emergency_authorizations '
                "WHERE emergency_auth_id = ? AND status = 'active' "
                'AND deadline_at > ?',
                (row['emergency_auth_id'], at)).fetchone()
            if permit is not None and grant is not None:
                return row
        return None

    def _parallel_constraint(self, connection, held, pool_id):
        if not held or not pool_id:
            return None
        launches = []
        handles = set()
        for row in held:
            if (row['poolId'] != pool_id or row['state'] != 'Running'
                    or row['identityStatus'] != 'verified'):
                return None
            event = connection.execute(
                "SELECT detail FROM events WHERE attempt_id = ? AND kind = 'launch-receipt' "
                "ORDER BY seq LIMIT 1", (row['attemptId'],)).fetchone()
            receipt = (_load(event['detail']).get('outcome') or {}) if event else {}
            original = receipt.get('worktree')
            current = row['worktree']
            if not isinstance(original, dict) or not isinstance(current, dict):
                return None
            handle = original.get('agentTerminalHandle')
            if (not original.get('id') or original['id'] != current.get('id')
                    or not isinstance(handle, str) or not handle or handle in handles
                    or handle != current.get('agentTerminalHandle')):
                return None
            handles.add(handle)
            launches.append({'clientMutationId': row['attemptId'], 'terminalHandle': handle})
        return {'poolId': pool_id, 'launches': launches}

    def _mentored_failure_streak(self, connection, auth_id=None):
        """Consecutive latest mentored attempts that failed launch/pair setup.

        Counted failures are a degraded mentor receipt or a startup-stage
        failure (Unconfirmed/Failed with ever_started == 0). Rejected means
        the pair ran through review and resets the streak; Cancelled is a
        manual stop and is ignored. Scoped to the current authorization's
        auth_id, so a fresh explicit mentored grant starts from a clean streak.
        """
        if auth_id is None:
            return 0, None
        count = 0
        last_reason = None
        for row in connection.execute(
                'SELECT * FROM attempts WHERE auth_id = ? ORDER BY rowid DESC',
                (auth_id,)):
            request = _load(row['request']) or {}
            if request.get('launchMode') != 'mentored':
                continue
            state = row['state']
            if state == 'Cancelled':
                # Manual cancellation is not a mentored startup/comm failure.
                continue
            if state == 'Rejected':
                # The pair ran through review; a rejection is not a launch
                # failure and breaks the consecutive-launch-failure streak.
                break
            worktree = _load(row['worktree']) or {}
            mentor = worktree.get('mentor') if isinstance(worktree, dict) else None
            mentor_status = mentor.get('status') if isinstance(mentor, dict) else None
            if mentor_status == 'degraded':
                count += 1
                last_reason = mentor.get('reason') or row['last_reason'] \
                    or 'mentor_degraded'
                continue
            if mentor_status == 'active':
                break
            if state in ('Unconfirmed', 'Failed'):
                if not bool(row['ever_started']):
                    count += 1
                    last_reason = row['last_reason'] or row['launch_reason'] or state
                    continue
                break
            if state in ('Running', 'Validating', 'ReadyForReview', 'Accepted'):
                break
            # Reserved/Starting/Reconciling/Blocked/ManualTakeover: neither a
            # proven launch/communication failure nor proof the pair works.
        return count, last_reason

    def _record_mentored_fallback(self, auth, fallback, *, at):
        if not isinstance(fallback, dict) or fallback.get('active') is not True:
            return None
        with self._transaction(write=True) as connection:
            for row in connection.execute(
                    "SELECT detail FROM events WHERE kind = 'mentored-fallback' "
                    'ORDER BY seq DESC LIMIT 20'):
                detail = _load(row['detail']) or {}
                if (detail.get('authId') == auth['authId']
                        and detail.get('reason') == fallback.get('reason')
                        and detail.get('consecutiveFailures')
                        == fallback.get('consecutiveFailures')):
                    return None
            self._event(connection, 'mentored-fallback', at=at,
                        authId=auth['authId'], reason=fallback.get('reason'),
                        consecutiveFailures=fallback.get('consecutiveFailures'),
                        threshold=fallback.get('threshold'),
                        lastReason=fallback.get('lastReason'),
                        detail=fallback.get('detail'))
            return fallback

    def planning_policy(self, snapshot_auth, *, blocked=False, retry_authorized=False,
                        runtime_id=None):
        with self._transaction() as connection:
            auth = self._active_authorization(connection)
            attempts = [_attempt_row(row) for row in connection.execute(
                'SELECT * FROM attempts ORDER BY rowid')]
            held = sorted(occupancy.held_attempts(attempts), key=lambda row: row['attemptId'])
            scope = _load(auth['scope']) if auth is not None else {}
            limits = planner.concurrency_limits(snapshot_auth)
            capacity = occupancy.capacity(scope, held, limits, blocked=blocked)
            if auth is None:
                capacity['reason'] = 'authorization_missing'
            elif runtime_id is not None and auth['runtime_id'] != runtime_id:
                capacity['reason'] = 'runtime_identity_mismatch'
            elif (auth['repo'] != snapshot_auth.get('repo')
                  or _load(auth['provider_identity']) != snapshot_auth.get('providerIdentity')):
                capacity['reason'] = 'authorization_identity_mismatch'
            elif not auth['granted_at'] <= self.clock() < auth['deadline_at']:
                capacity['reason'] = 'authorization_expired'
            elif auth['starts_used'] >= auth['max_starts']:
                capacity['reason'] = 'start_limit_reached'
            capacity['poolLimits'] = {
                pool_id: occupancy.capacity(scope, [], limits, pool_id=pool_id)['maxActive']
                for pool_id in (scope or {}).get('poolConcurrency', {})
            }
            constraint = None
            if held and not capacity['reason']:
                constraint = self._parallel_constraint(connection, held, capacity['poolId'])
                if constraint is None:
                    capacity['reason'] = 'in_flight_unattributed'
            policy = authorization_policy(snapshot_auth, attempts, repo=snapshot_auth.get('repo'),
                                          retry_authorized=retry_authorized)
            policy.pop('mentoredFallback', None)
            fallback = None
            if auth is not None and isinstance(snapshot_auth.get('mentored'), dict):
                threshold = _mentored_failure_threshold(snapshot_auth, scope)
                streak, last_reason = self._mentored_failure_streak(
                    connection, auth_id=auth['auth_id'])
                if streak >= threshold:
                    fallback = {
                        'active': True, 'reason': MENTORED_FALLBACK_REASON,
                        'consecutiveFailures': streak, 'threshold': threshold,
                        'lastReason': last_reason,
                        'detail': {'consecutiveFailures': streak,
                                   'threshold': threshold,
                                   'lastReason': last_reason},
                    }
            return {**policy, 'schedulerCapacity': capacity,
                    'parallelConstraint': constraint,
                    **({'mentoredFallback': fallback} if fallback else {})}

    def _check_capacity(self, connection, auth, pool_id, limits, at, *,
                        pool_snapshot=None, max_age=None):
        held = self._held_locked(connection)
        scope = _load(auth['scope'])
        capacity = occupancy.capacity(scope, held, limits, pool_id=pool_id)
        require(not capacity['reason'], capacity['reason'], capacity)
        constraint = self._parallel_constraint(connection, held, pool_id)
        require(not held or (constraint is not None and pool_snapshot is not None),
                'in_flight_unattributed', capacity)
        if pool_snapshot is not None:
            reasons = _window_reasons(pool_snapshot, scope, at, max_age,
                                     pool_id=pool_id, constraint=constraint)
            require(not reasons, reasons[0]['code'] if reasons else None, reasons)
        return held

    def reserve(self, *, attempt_id, request, issue, task_key, pool_id,
                origin='auto_refill', retry_authorized=False, at=None,
                limits=None, pool_snapshot=None, max_age=DEFAULT_MAX_SNAPSHOT_AGE_MS,
                mentor_pool_snapshot=None):
        """Atomically claim the issue, a global slot and the reservation.

        The transaction commits before the caller may launch. Contending tasks
        share the effective capacity, a second attempt cannot take the claim, and the
        start counter increments in the same commit. ``retry_authorized`` only
        overrides a previous terminal attempt's missing ``allowAutoRetry``; it
        never bypasses an active claim.
        """
        attempt_id = _text(attempt_id, 'attempt_id_required')
        require(isinstance(request, dict), 'launch_request_required')
        require(type(retry_authorized) is bool, 'retry_authorization_invalid')
        issue = _integer(issue, 'issue_required', minimum=1)
        task_key = _text(task_key, 'task_key_required')
        require(lifecycle.TASK_KEY.fullmatch(task_key), 'invalid_task_key', task_key)
        pool_id = _text(pool_id, 'pool_id_required')
        if 'autoEvolveCandidate' in request:
            explicit = request['autoEvolveCandidate']
            require(isinstance(explicit, dict) and set(explicit) == planner.CANDIDATE_KEYS
                    and all(isinstance(v, str) and v.strip() for v in explicit.values())
                    and all(explicit[k] == request.get(k)
                            for k in ('agent', 'profile', 'modelId', 'poolId')),
                    'request_identity_mismatch')
        # Issue #526: a mentored request carries the mentor candidate and must
        # name a different pool; a single request must not carry one at all.
        mentor = request.get('mentor')
        if request.get('launchMode') == 'mentored':
            require(isinstance(mentor, dict)
                    and all(isinstance(mentor.get(key), str) and mentor[key].strip()
                            for key in planner.CANDIDATE_FIELDS),
                    'mentor_candidate_invalid')
        elif mentor is not None:
            require(False, 'mentor_candidate_unexpected')
        at = _at(at, self.clock)
        repo = _text(request.get('repo'), 'launch_repo_required')
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            if at >= auth['deadline_at']:
                raise SchedulerError('authorization_expired', auth['deadline_at'])
            if auth['starts_used'] >= auth['max_starts']:
                raise SchedulerError('start_limit_reached', auth['starts_used'])
            require(auth['repo'] == repo, 'repo_not_authorized', repo)
            authorized_identity = _load(auth['provider_identity'])
            require(request.get('authId', auth['auth_id']) == auth['auth_id']
                    and request.get('runtimeId') == auth['runtime_id']
                    and request.get('attemptId') == attempt_id
                    and request.get('poolId') == pool_id, 'request_identity_mismatch')
            require(not connection.execute('SELECT 1 FROM attempts WHERE attempt_id = ?',
                                           (attempt_id,)).fetchone(), 'attempt_id_reused')
            require(request.get('providerIdentity') == authorized_identity,
                    'provider_identity_mismatch')
            require(request.get('issue', issue) == issue, 'issue_identity_mismatch')
            expected_task_key = lifecycle.task_key(auth['repo'], authorized_identity, issue)
            require(task_key == expected_task_key, 'task_key_identity_mismatch',
                    {'expected': expected_task_key, 'observed': task_key})
            stop = self._blocking_stop(connection, pool_id=pool_id, repo=repo)
            if stop is not None:
                raise SchedulerError('scheduler_paused', stop)
            if mentor is not None:
                mentor_stop = self._blocking_stop(connection, pool_id=mentor['poolId'],
                                                  repo=repo)
                if mentor_stop is not None:
                    raise SchedulerError('scheduler_paused', mentor_stop)
            held = self._check_capacity(connection, auth, pool_id, limits, at,
                                        pool_snapshot=pool_snapshot, max_age=max_age)
            if mentor is not None:
                # The mentor is read-only and holds no execution slot, but its
                # pool must pass the same freshness/admission/window checks —
                # including pool_held — before the pair may reserve (issue #526).
                mentor_pool = mentor['poolId']
                require(mentor_pool != pool_id, 'mentor_pool_shared', mentor_pool)
                require(isinstance(mentor_pool_snapshot, dict),
                        'pool_snapshot_missing', mentor_pool)
                scope = _load(auth['scope'])
                reasons = _window_reasons(mentor_pool_snapshot, scope, at, max_age,
                                          pool_id=mentor_pool)
                require(not reasons, reasons[0]['code'] if reasons else None, reasons)
            used_slots = {row['slotNumber'] for row in held}
            slot_number = next(number for number in range(1, len(held) + 2)
                               if number not in used_slots)
            claim = connection.execute(
                "SELECT attempt_id FROM attempts WHERE task_key = ? "
                "AND claim IN ('held', 'manual') LIMIT 1", (task_key,)).fetchone()
            if claim is not None:
                raise SchedulerError('claim_held', claim['attempt_id'])
            # Issue #569: a live emergency request holds priority for its
            # issue inside this same transaction; whichever side commits
            # first owns the claim, and an expired request has already lost
            # its priority so ordinary scheduling proceeds.
            pending_emergency = self._live_emergency_request_locked(
                connection, task_key, at)
            if pending_emergency is not None:
                raise SchedulerError('emergency_request_pending',
                                     pending_emergency['request_id'])
            # The generation pointer is authoritative inside this transaction
            # too: an unresolved send ('reserved'/'started'/'pending_reconcile')
            # must be reconciled before any new generation may reserve, even
            # when the caller skipped the read-only gate (issue #565).
            generation_row = connection.execute(
                'SELECT send_status FROM issue_generations WHERE task_key = ?',
                (task_key,)).fetchone()
            if (generation_row is not None
                    and generation_row['send_status'] in (
                        'reserved', 'started', 'pending_reconcile')):
                raise SchedulerError('reconcile_required',
                                     generation_row['send_status'])
            # A row without a generation can only come from a pre-v3 writer
            # still holding this store; new-generation retry stays off while
            # such coexistence cannot be excluded (issue #565).
            unversioned = connection.execute(
                'SELECT attempt_id FROM attempts WHERE task_key = ? '
                'AND generation IS NULL LIMIT 1', (task_key,)).fetchone()
            if unversioned is not None:
                raise SchedulerError('unversioned_attempt', unversioned['attempt_id'])
            terminal = self._latest_terminal_locked(connection, task_key)
            if (terminal is not None and not retry_authorized
                    and not terminal['allow_auto_retry']):
                raise SchedulerError('retry_not_allowed', terminal['attempt_id'])
            generation = connection.execute(
                'SELECT COALESCE(MAX(generation), 0) + 1 FROM attempts '
                'WHERE task_key = ?', (task_key,)).fetchone()[0]
            intent_digest = lifecycle.digest(lifecycle.canonical(request))
            connection.execute(
                '''INSERT INTO attempts(
                       attempt_id, auth_id, task_key, issue, repo, origin, state,
                       claim, slot, reservation, allow_auto_retry, counted, refunded,
                       ever_started, slot_number, generation, pool_id, request,
                       created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, 'Reserved', 'held', 'held', 'held',
                           NULL, 1, 0, 0, ?, ?, ?, ?, ?, ?)''',
                (attempt_id, auth['auth_id'], task_key, issue, repo, origin, slot_number,
                 generation, pool_id, _json(request), at, at))
            if terminal is not None:
                # The retry license binds the previous terminal attempt, this
                # target generation, the authorization and the terminal
                # evidence. reserve claims it; start() consumes it permanently.
                evidence_digest = lifecycle.digest(lifecycle.canonical({
                    'attemptId': terminal['attempt_id'], 'state': terminal['state'],
                    'allowAutoRetry': terminal['allow_auto_retry'],
                    'updatedAt': terminal['updated_at']}))
                connection.execute(
                    '''INSERT INTO issue_retries(
                           retry_id, task_key, prev_attempt_id, target_generation,
                           authorization_id, authorization_version, evidence_digest,
                           status, claimed_attempt_id, created_at, consumed_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, NULL)''',
                    ('retry:' + attempt_id, task_key, terminal['attempt_id'],
                     generation, auth['auth_id'], auth['version'], evidence_digest,
                     attempt_id, at))
            connection.execute(
                '''INSERT INTO issue_generations(
                       task_key, repo, issue, generation, current_attempt_id,
                       intent_digest, send_status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, NULL, ?, 'reserved', ?, ?)
                   ON CONFLICT(task_key) DO UPDATE SET
                       generation = excluded.generation,
                       intent_digest = excluded.intent_digest,
                       send_status = 'reserved',
                       updated_at = excluded.updated_at''',
                (task_key, repo, issue, generation, intent_digest, at, at))
            connection.execute(
                'UPDATE authorizations SET starts_used = starts_used + 1, '
                'updated_at = ? WHERE auth_id = ?', (at, auth['auth_id']))
            self._event(connection, 'reserved', attempt_id=attempt_id, at=at,
                        taskKey=task_key, issue=issue, poolId=pool_id,
                        authId=auth['auth_id'])
            return _attempt_row(self._attempt_locked(connection, attempt_id))

    def start(self, attempt_id, *, at=None):
        """Re-check authorization and stops, then move Reserved -> Starting.

        The reservation already consumed a start, but the launch call must not
        proceed if the night expired, the runtime/repo changed or a breaker was
        persisted between reserve and start. The held occupancy is left for the
        caller to settle; it is not released here.
        """
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            row = self._attempt_locked(connection, attempt_id)
            if row['state'] == 'Starting':
                return {**_attempt_row(row), 'duplicate': True}
            require(row['state'] == 'Reserved', 'transition_not_allowed',
                    '%s->Starting' % row['state'])
            self._expire_due(connection, at)
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            require(row['auth_id'] == auth['auth_id'], 'authorization_changed')
            require(at >= auth['granted_at'], 'authorization_not_yet_active')
            require(at < auth['deadline_at'], 'authorization_expired',
                    auth['deadline_at'])
            require(auth['starts_used'] <= auth['max_starts'],
                    'start_limit_reached', auth['starts_used'])
            require(auth['repo'] == row['repo'], 'repo_not_authorized', row['repo'])
            stop = self._blocking_stop(connection, pool_id=row['pool_id'],
                                       repo=row['repo'])
            if stop is not None:
                raise SchedulerError('scheduler_paused', stop)
            connection.execute(
                "UPDATE attempts SET state = 'Starting', last_reason = ?, "
                'updated_at = ? WHERE attempt_id = ?',
                ('intent_recorded', at, attempt_id))
            # The generation pointer advances and the retry license is
            # consumed in the same commit that grants send rights; a repeated
            # start() returns duplicate above and never re-consumes.
            connection.execute(
                '''UPDATE issue_generations SET send_status = 'started',
                       current_attempt_id = ?, updated_at = ?
                   WHERE task_key = ?''',
                (attempt_id, at, row['task_key']))
            connection.execute(
                '''UPDATE issue_retries SET status = 'consumed', consumed_at = ?
                   WHERE claimed_attempt_id = ? AND status = 'claimed' ''',
                (at, attempt_id))
            self._event(connection, 'started', attempt_id=attempt_id, at=at,
                        reason='intent_recorded', authId=auth['auth_id'])
            return {**_attempt_row(self._attempt_locked(connection, attempt_id)),
                    'duplicate': False}

    def abort_reservation(self, attempt_id, *, reason, proof, allow_auto_retry=None,
                          at=None):
        """Release a reservation whose launch was never sent.

        ``Reserved -> Cancelled`` exists in the design graph only for a proven
        ``never_started``; a plain ``settle`` still cannot refund the counted
        start, so this scheduler-level abort is the path that releases
        claim/slot/reservation *and* refunds it. When ``start`` re-checks a
        newly persisted stop or an expired authorization, the launch call was
        not made, so this abort applies. It is only valid in Reserved and
        records the proof; it never applies to an attempt with a launch
        receipt.
        """
        reason = _text(reason, 'abort_reason_required')
        proof = _text(proof, 'abort_proof_required')
        require(allow_auto_retry is None or type(allow_auto_retry) is bool,
                'retry_authorization_invalid')
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            row = self._attempt_locked(connection, attempt_id)
            require(row['state'] == 'Reserved', 'abort_state_not_allowed', row['state'])
            require(not row['ever_started'], 'abort_after_start_refused')
            occupancy = lifecycle.occupancy_for('Cancelled', allow_auto_retry)
            connection.execute(
                '''UPDATE attempts SET state = 'Cancelled', claim = 'released',
                       slot = 'released', reservation = 'released',
                       allow_auto_retry = ?, termination = 'never_started',
                       last_reason = ?, updated_at = ?
                   WHERE attempt_id = ?''',
                (None if allow_auto_retry is None else int(bool(allow_auto_retry)),
                 reason, at, attempt_id))
            refunded = False
            if row['counted'] and not row['refunded']:
                connection.execute(
                    'UPDATE authorizations SET starts_used = '
                    'CASE WHEN starts_used > 0 THEN starts_used - 1 ELSE 0 END, '
                    'updated_at = ? WHERE auth_id = ?', (at, row['auth_id']))
                connection.execute('UPDATE attempts SET refunded = 1 '
                                   'WHERE attempt_id = ?', (attempt_id,))
                refunded = True
            # The start was never counted against a send, so the retry license
            # is released independently of the start refund.
            connection.execute(
                '''UPDATE issue_retries SET status = 'released'
                   WHERE claimed_attempt_id = ? AND status = 'claimed' ''',
                (attempt_id,))
            connection.execute(
                '''UPDATE issue_generations SET send_status = 'aborted',
                       updated_at = ?
                   WHERE task_key = ? AND generation = (
                       SELECT generation FROM attempts WHERE attempt_id = ?)''',
                (at, row['task_key'], attempt_id))
            self._event(connection, 'aborted', attempt_id=attempt_id, at=at,
                        reason=reason, proof=proof, refunded=refunded)
            return {'attemptId': attempt_id, 'state': 'Cancelled',
                    'occupancy': occupancy, 'refunded': refunded,
                    'duplicate': False}

    # ------------------------------------------------------------- settlement

    @staticmethod
    def _retry_evidence_from(evidence):
        """The only proofs the retry gate accepts (issue #565).

        ``workspace`` must name an ``archived`` or ``removed`` disposition with
        a non-empty proof; ``process`` must be an ``exited`` state with a proof.
        Handle expiry, a missing workspace row, timeouts, cancel requests and
        file age are deliberately not representable here.
        """
        evidence = evidence or {}
        workspace = evidence.get('workspace')
        process = evidence.get('process')
        recorded = {}
        if (isinstance(workspace, dict)
                and workspace.get('disposition') in ('archived', 'removed')
                and isinstance(workspace.get('proof'), str)
                and workspace['proof'].strip()):
            recorded['workspace'] = {'disposition': workspace['disposition'],
                                     'proof': workspace['proof']}
        if (isinstance(process, dict) and process.get('state') == 'exited'
                and isinstance(process.get('proof'), str)
                and process['proof'].strip()):
            recorded['process'] = {'state': 'exited', 'proof': process['proof']}
        return recorded or None

    def _close_generation_locked(self, connection, row, at):
        """Mark the attempt's generation reconciled once it settles terminal."""
        if 'generation' not in row.keys() or row['generation'] is None:
            return
        try:
            connection.execute(
                '''UPDATE issue_generations SET send_status = 'reconciled',
                       updated_at = ? WHERE task_key = ? AND generation = ?''',
                (at, row['task_key'], row['generation']))
        except sqlite3.OperationalError:
            pass

    def _merge_retry_evidence_locked(self, connection, row, evidence):
        recorded = self._retry_evidence_from(evidence)
        if recorded is None:
            return
        worktree = _load(row['worktree']) or {}
        merged = dict(worktree.get('retryEvidence') or {})
        merged.update(recorded)
        worktree['retryEvidence'] = merged
        connection.execute(
            'UPDATE attempts SET worktree = ? WHERE attempt_id = ?',
            (_json(worktree), row['attempt_id']))

    def _settle_locked(self, connection, attempt_id, to, *, reason=None, detail=None,
                       evidence=None, allow_auto_retry=None, termination=None, at=None,
                       refund_verified=False, launch_verified=False):
        row = self._attempt_locked(connection, attempt_id)
        current = row['state']
        require(allow_auto_retry is None or type(allow_auto_retry) is bool,
                'retry_authorization_invalid')
        if current == to:
            if (row['last_reason'] == reason and row['termination'] == termination
                    and row['allow_auto_retry'] == allow_auto_retry):
                return {'attemptId': attempt_id, 'from': current, 'state': to,
                        'occupancy': lifecycle.occupancy_for(
                            to, row['allow_auto_retry']),
                        'refunded': False, 'duplicate': True}
            raise SchedulerError('duplicate_transition_conflict',
                                 '%s->%s' % (current, to))
        require(to in lifecycle.EDGES.get(current, ()), 'transition_not_allowed',
                '%s->%s' % (current, to))
        if (current in ('Starting', 'Reconciling') and to in ('Running', 'Validating')
                and _load(row['request']).get('autoEvolveCandidate')):
            require(launch_verified, 'explicit_launch_evidence_required')
        # A termination proof belongs to Cancelled only. Accepting it on
        # ManualTakeover/Failed/Rejected used to reach the refund branch without
        # the Cancelled evidence gate.
        require(termination is None or to == 'Cancelled',
                'termination_only_for_cancelled', to)
        require(termination != 'never_started' or refund_verified,
                'never_started_requires_reconciliation', attempt_id)
        try:
            lifecycle._guard(current, to, evidence, termination, reason)
        except lifecycle.LifecycleError as error:
            raise SchedulerError(error.code, error.detail) from error
        occupancy = lifecycle.occupancy_for(to, allow_auto_retry)
        started = bool(row['ever_started']) or to in ('Running', 'Validating') or (
            (evidence or {}).get('delivery') == lifecycle.DELIVERY_STARTED)
        if to == 'Cancelled' and termination == 'never_started' and started:
            # A confirmed start cannot be refunded as "never started", even if a
            # caller supplies that termination later.
            raise SchedulerError('started_cannot_be_never_started', attempt_id)
        identity = (evidence or {}).get('identity')
        identity_status = (identity or {}).get('status') if isinstance(identity, dict) else None
        if row['identity_status'] == 'mismatch' and identity_status != 'verified':
            identity_status = 'mismatch'
        connection.execute(
            '''UPDATE attempts SET state = ?, claim = ?, slot = ?, reservation = ?,
                   allow_auto_retry = ?, ever_started = ?, termination = ?,
                   identity_status = COALESCE(?, identity_status),
                   launch_reason = ?, last_reason = ?, updated_at = ?
               WHERE attempt_id = ?''',
            (to, occupancy['issueClaim'], occupancy['executionSlot'],
             occupancy['reservation'],
             None if allow_auto_retry is None else int(bool(allow_auto_retry)),
             int(started), termination, identity_status,
             reason if to in {'Unconfirmed', 'Failed', 'Cancelled', 'Rejected',
                              'Blocked'} else row['launch_reason'],
             reason, at, attempt_id))
        if to in lifecycle.TERMINAL_STATES:
            self._close_generation_locked(connection, row, at)
            self._merge_retry_evidence_locked(connection, row, evidence)
        refunded = False
        if (to == 'Cancelled' and termination == 'never_started'
                and not started and row['counted'] and not row['refunded']):
            connection.execute(
                'UPDATE authorizations SET starts_used = '
                'CASE WHEN starts_used > 0 THEN starts_used - 1 ELSE 0 END, '
                'updated_at = ? WHERE auth_id = ?', (at, row['auth_id']))
            connection.execute('UPDATE attempts SET refunded = 1 WHERE attempt_id = ?',
                               (attempt_id,))
            refunded = True
        self._event(connection, 'settled', attempt_id=attempt_id, at=at,
                    fromState=current, toState=to, reason=reason, detail=detail,
                    evidence=evidence or {}, termination=termination,
                    occupancy=occupancy, refunded=refunded)
        return {'attemptId': attempt_id, 'from': current, 'state': to,
                'occupancy': occupancy, 'refunded': refunded, 'duplicate': False}

    def settle(self, attempt_id, to, *, reason=None, detail=None, evidence=None,
               allow_auto_retry=None, termination=None, at=None):
        """Idempotent occupancy settlement; the second identical call is a no-op."""
        require(to in lifecycle.STATES, 'unknown_state', to)
        require(to != 'Starting', 'use_start_with_authorization_check')
        if to == 'ManualTakeover':
            require(termination is None, 'termination_only_for_cancelled')
            return self.takeover(attempt_id, reason=reason, process='unknown',
                                 evidence=evidence, at=at)
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            return self._settle_locked(
                connection, attempt_id, to, reason=reason, detail=detail,
                evidence=evidence, allow_auto_retry=allow_auto_retry,
                termination=termination, at=at)

    def record_launch(self, attempt_id, outcome, *, at=None):
        """Keep the workspace/identity receipt and mark a confirmed start.

        ``everStarted`` only ever moves to true. A workspace receipt means the
        attempt is not proven never-started, so a later ``never_started`` refund
        is refused rather than reclassifying the launch.
        """
        normalized = normalize_launch_outcome(outcome)
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            row = self._attempt_locked(connection, attempt_id)
            identity = normalized.get('identity')
            identity_status = (identity or {}).get('status') \
                if isinstance(identity, dict) else row['identity_status']
            if row['identity_status'] == 'mismatch' and identity_status != 'verified':
                # A recorded identity conflict is sticky: a later absent or
                # unknown observation must never erase it into a settleable
                # state (cross-restart recovery, #474).
                identity_status = 'mismatch'
            worktree = normalized.get('worktree')
            known = _load(row['worktree']) or {}
            if known and worktree and any(
                    known.get(key) and worktree.get(key) != known[key]
                    for key in ('id', 'agentTerminalHandle')):
                self._pause_locked(connection, scope='global', code='duplicate_start',
                                   reason='conflicting launch receipts',
                                   evidence={'attemptId': attempt_id}, at=at)
                return _attempt_row(self._attempt_locked(connection, attempt_id))
            if isinstance(worktree, dict) and isinstance(
                    known.get('runtimeRecovery'), dict):
                # A later receipt update must not erase the recorded recovery
                # decision/evidence that rides beside the launch binding.
                worktree = {**worktree, 'runtimeRecovery': known['runtimeRecovery']}
            started = bool(row['ever_started']) or normalized['status'] in (
                'started', 'development_completed') or identity_status == 'verified' \
                or isinstance(worktree, dict)
            connection.execute(
                '''UPDATE attempts SET worktree = COALESCE(?, worktree),
                       identity_status = COALESCE(?, identity_status),
                       launch_reason = COALESCE(?, launch_reason),
                       ever_started = ?, updated_at = ? WHERE attempt_id = ?''',
                (None if worktree is None else _json(worktree), identity_status,
                 normalized.get('reason'), int(started), at, attempt_id))
            connection.execute(
                '''UPDATE issue_generations SET send_status = 'receipt_recorded',
                       updated_at = ?
                   WHERE task_key = ? AND generation = (
                       SELECT generation FROM attempts WHERE attempt_id = ?)''',
                (at, row['task_key'], attempt_id))
            self._event(connection, 'launch-receipt', attempt_id=attempt_id, at=at,
                        outcome=normalized)
            return _attempt_row(self._attempt_locked(connection, attempt_id))

    # --------------------------------------------------------- reconciliation

    def reconcile(self, attempt_id, facts, *, allow_auto_retry=None, at=None):
        """Fold read-only evidence tied to the original runtime and attempt.

        ``allow_auto_retry`` is only forwarded to a resulting ``Cancelled``
        transition; it records the operator's explicit retry permission and
        never bypasses the next admission round.
        """
        require(isinstance(facts, dict), 'reconcile_facts_invalid')
        require(allow_auto_retry is None or type(allow_auto_retry) is bool,
                'retry_authorization_invalid')
        workspace, terminal, delivery, process, development = (
            facts.get(key, {}) for key in
            ('workspace', 'terminal', 'delivery', 'process', 'development'))
        require(all(isinstance(v, dict) for v in
                    (workspace, terminal, delivery, process, development)),
                'reconcile_facts_invalid')
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            row = self._attempt_locked(connection, attempt_id)
            require(row['state'] in RECONCILE_STATES, 'reconcile_state_not_allowed')
            request = _load(row['request'])
            require(facts.get('runtimeId') == request['runtimeId']
                    and facts.get('attemptId') == attempt_id
                    and workspace.get('matches') is not False,
                    'reconcile_identity_mismatch')
            known = _load(row['worktree']) or {}
            for source in (workspace, terminal, delivery, process, development):
                require(source.get('attemptId', attempt_id) == attempt_id and
                        source.get('runtimeId', request['runtimeId']) == request['runtimeId'],
                        'reconcile_identity_mismatch')
            if known.get('id'):
                require(workspace.get('id') == known['id'], 'workspace_identity_mismatch')
            if known.get('agentTerminalHandle'):
                require(terminal.get('handle') == known['agentTerminalHandle'],
                        'terminal_identity_mismatch')
            identity = delivery.get('identity') or facts.get('identity') or {}
            require(isinstance(identity, dict), 'reconcile_facts_invalid')
            receipt = facts.get('launchReceipt')
            if request.get('autoEvolveCandidate'):
                # An explicit launch is confirmed only by the receipt recorded on
                # the original launch; reconciliation cannot supply a missing one.
                recorded = connection.execute(
                    "SELECT detail FROM events WHERE attempt_id = ? AND kind = 'launch-receipt' "
                    "ORDER BY seq LIMIT 1", (attempt_id,)).fetchone()
                original = None
                if recorded:
                    outcome = _load(recorded['detail']).get('outcome') or {}
                    original = outcome.get('launchReceipt')
                if original is None:
                    receipt = None
                elif receipt is not None and receipt != original:
                    receipt = None
                else:
                    receipt = original
            verified = self._verify_identity(connection, row, identity, at, receipt)
            delivered = delivery.get('verdict') == lifecycle.DELIVERY_STARTED
            completed = development.get('completed') is True
            termination = process.get('state')
            proof = process.get('proof')
            running = terminal.get('agentRunning') is True or termination == 'running'
            identity_verified = identity.get('status') == 'verified'
            # A complete binding-scoped listing reported the recorded terminal
            # gone or the host reported its process exited. Combined with
            # deterministic completion evidence and no identity conflict, that
            # is enough to reach the normal evidence-gated settlement even when
            # the lost handle can no longer answer a live identity probe
            # (cross-restart recovery). Explicit candidate launches keep
            # requiring full identity verification.
            identity_conflict = identity.get('status') == 'mismatch' or any(
                key in identity and identity[key] != request.get(key)
                for key in ('agent', 'profile', 'modelId', 'poolId'))
            terminal_gone_settle = (
                (terminal.get('gone') is True or terminal.get('exited') is True)
                and completed and not running and not identity_conflict
                and row['identity_status'] != 'mismatch'
                and not request.get('autoEvolveCandidate'))
            started = (row['ever_started'] or running or delivered or completed
                       or identity_verified or bool(known)
                       or workspace.get('agentStarted') is True)
            if termination == 'never_started' and started:
                # A start is already proven by the store or these facts; never
                # reclassify it as a proven never-started cancellation.
                raise SchedulerError('started_cannot_be_never_started', attempt_id)
            if started:
                connection.execute('UPDATE attempts SET ever_started = 1 WHERE attempt_id = ?',
                                   (attempt_id,))
            state = row['state']
            actions = []

            def go(to, reason, **kwargs):
                nonlocal state
                self._settle_locked(connection, attempt_id, to, reason=reason, at=at,
                                    launch_verified=verified, **kwargs)
                actions.append({'from': state, 'to': to, 'reason': reason})
                state = to

            can_cancel = (isinstance(proof, str) and proof.strip() and not running
                          and (termination == 'exited' or
                               (termination == 'never_started' and not started)))
            if state == 'Starting':
                go('Unconfirmed', 'launch_outcome_unknown')
            if state == 'Unconfirmed' or (state == 'Blocked' and
                                          (can_cancel or terminal_gone_settle
                                           or (verified and started))):
                go('Reconciling', 'reconcile_started')
            if state == 'Reconciling' and (verified or terminal_gone_settle) and completed:
                go('Validating', 'development_completed', evidence={
                    'changeSha': development.get('changeSha'), 'developmentCompleted': True})
            elif state == 'Reconciling' and can_cancel and not completed:
                go('Cancelled', termination, evidence={'proof': proof},
                   termination=termination, refund_verified=True,
                   allow_auto_retry=allow_auto_retry)
            elif state == 'Reconciling' and verified and (running or delivered):
                go('Running', 'reconcile_confirmed',
                   evidence={'source': 'original attempt', 'identity': identity})
            elif state == 'Reconciling' and (facts.get('unresolved') is True or
                                             at - row['updated_at'] >= RECONCILE_BLOCK_AFTER_MS):
                if isinstance(facts.get('startupFollowup'), dict):
                    # The host's delivery-phase record names which stage failed
                    # (issue #498), including records persisted across restarts.
                    go('Blocked', 'reconcile_blocked',
                       evidence={'startupFollowup': facts['startupFollowup']})
                else:
                    go('Blocked', 'reconcile_blocked')
            result = _attempt_row(self._attempt_locked(connection, attempt_id))
            outcome = {**result, 'actions': actions}
        observed = facts.get('issueState')
        if observed is None and isinstance(facts.get('issue'), dict):
            observed = facts['issue'].get('state')
        if isinstance(observed, str) and observed.strip().casefold() in DEPENDENCY_STATE_VALUES:
            self.record_dependency_states(
                outcome['repo'],
                [{'issue': outcome['issue'], 'state': observed.strip().casefold(),
                  'source': 'scheduler_reconcile', 'observedAt': at,
                  'detail': attempt_id}],
                at=at)
        return outcome

    def _verify_identity(self, connection, row, identity, at, receipt):
        request = _load(row['request']) or {}
        explicit = request.get('autoEvolveCandidate')
        if explicit:
            if (receipt == explicit and identity.get('status') == 'verified'
                    and all(identity.get(key) == value for key, value in explicit.items())):
                return True
            if not (receipt == explicit and identity.get('status') == 'pending'):
                # `pending` with the original matching receipt is absent evidence,
                # not a verdict: keep reconciling instead of pausing the pool on a
                # not-yet-landed status row. A contradicting or missing receipt is
                # independent evidence, so it still pauses even while pending.
                self._pause_locked(connection, scope='pool', target=row['pool_id'],
                                   code='config_mismatch', reason='explicit launch not verified',
                                   evidence={'launchReceipt': receipt, 'identity': identity}, at=at)
            return False
        if identity.get('status') == 'mismatch' or any(
                key in identity and identity[key] != request.get(key)
                for key in ('agent', 'profile', 'modelId', 'poolId')):
            self._pause_locked(connection, scope='pool', target=row['pool_id'],
                               code='config_mismatch', reason='launch identity mismatch',
                               evidence=identity, at=at)
            return False
        return identity.get('status') == 'verified' and identity.get('poolId') == row['pool_id']

    def takeover(self, attempt_id, *, reason, process, pool_id=None, evidence=None,
                 at=None):
        """Hand the attempt to a human; an unknown original process pauses its pool."""
        require(process in ('running', 'exited', 'unknown'), 'takeover_process_invalid',
                process)
        reason = _text(reason, 'takeover_reason_required')
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            row = self._attempt_locked(connection, attempt_id)
            require(pool_id in (None, row['pool_id']), 'pool_identity_mismatch')
            result = self._settle_locked(
                connection, attempt_id, 'ManualTakeover', reason=reason,
                evidence=evidence, at=at)
            paused = None
            if process != 'exited' and not result['duplicate']:
                paused = self._pause_locked(
                    connection, scope='pool', target=row['pool_id'],
                    code='takeover_process_unknown' if process == 'unknown' else 'human_activity',
                    reason='manual takeover: ' + process, evidence=evidence, at=at)
            return {**result, 'process': process, 'stop': paused}

    # ------------------------------------------------------------- round

    def _consecutive_failures_locked(self, connection):
        count = 0
        decided = set()
        for row in connection.execute(
                "SELECT attempt_id, kind, detail FROM events WHERE kind IN ('settled','resumed') "
                "ORDER BY seq DESC"):
            detail = _load(row['detail'])
            if row['kind'] == 'resumed':
                if detail.get('code') == 'consecutive_failures':
                    break
                continue
            if row['attempt_id'] in decided:
                continue
            state = detail.get('toState')
            if state in SUCCESS_STATES:
                break
            if state in FAILURE_STATES:
                decided.add(row['attempt_id'])
                count += 1
                if count >= CONSECUTIVE_FAILURE_LIMIT:
                    break
        return count

    def _evaluate_stops(self, facts, *, at, repo=None):
        with self._transaction(write=True) as connection:
            if facts.get('duplicateStart') is True:
                self._pause_locked(connection, scope='global', code='duplicate_start',
                                   reason='duplicate start observed',
                                   evidence=facts.get('duplicateStartEvidence'), at=at)
            backlog = facts.get('humanBacklog', [])
            count = _backlog_count(connection, backlog, repo=repo)
            if count >= HUMAN_BACKLOG_LIMIT:
                self._pause_locked(
                    connection, scope='global', code='human_backlog',
                    reason='human backlog %d >= %d' % (count, HUMAN_BACKLOG_LIMIT),
                    evidence=backlog, at=at)
            failures = self._consecutive_failures_locked(connection)
            if failures >= CONSECUTIVE_FAILURE_LIMIT:
                self._pause_locked(
                    connection, scope='global', code='consecutive_failures',
                    reason='%d consecutive failures/rejections' % failures, at=at)
            activity = facts.get('humanActivity') or {}
            if isinstance(activity, dict) and activity.get('active') is True:
                scope = activity.get('scope') if activity.get('scope') in STOP_SCOPES \
                    else 'global'
                target = activity.get('target') or ''
                if scope != 'global' and not target:
                    scope, target = 'global', ''
                self._pause_locked(
                    connection, scope=scope, target=target, code='human_activity',
                    reason=activity.get('reason') or 'human activity', evidence=activity,
                    at=at)
            user = facts.get('userPause') or {}
            if isinstance(user, dict) and user.get('active') is True:
                scope = user.get('scope') if user.get('scope') in STOP_SCOPES else 'user'
                target = user.get('target') or ''
                if scope != 'global' and not target:
                    scope, target = 'user', 'operator'
                self._pause_locked(
                    connection, scope=scope, target=target, code='user_pause',
                    reason=user.get('reason') or 'user paused refill', evidence=user,
                    at=at)
            mismatch = facts.get('configMismatch')
            if mismatch:
                scope = 'path' if isinstance(mismatch, dict) and mismatch.get('target') \
                    else 'global'
                target = mismatch.get('target') if scope == 'path' else ''
                self._pause_locked(
                    connection, scope=scope, target=target, code='config_mismatch',
                    reason='actual launch configuration mismatch', evidence=mismatch,
                    at=at)

    def _evaluate_plan_stops(self, plan, *, at):
        with self._transaction(write=True) as connection:
            for reason in plan.get('reasons') or []:
                code = reason.get('code')
                if code in ('snapshot_expired', 'snapshot_from_future', 'authorization_expired'):
                    self._pause_locked(connection, scope='global', code=code,
                                       reason=code, evidence=reason, at=at)
            for agent in plan.get('agents') or []:
                pool_id = agent.get('poolId')
                if not pool_id:
                    continue
                for reason in agent.get('reasons') or []:
                    code = reason.get('code')
                    if code in POOL_STOP_CODES:
                        self._pause_locked(
                            connection, scope='pool', target=pool_id, code=code,
                            reason=code, evidence=reason, at=at)
                        break

    def _recover_transient_stops(self, fresh, auth, *, at, max_age):
        """Clear snapshot-derived stops the fresh snapshot now disproves.

        Pool stops written from plan/window admission reasons and the global
        snapshot-freshness stops record one observation, not a verified fault.
        A pool stop clears only when occupancy and its own snapshot pass the
        same checks the launch path applies. A global freshness
        stop clears only when ``quotaDecision.decidedAt`` is fresh again. The
        clearing row keeps ``cleared_by='auto_recovery'`` and the snapshot
        evidence. Anything that cannot be proven healthy stays active.
        """
        pool_codes = sorted(TRANSIENT_POOL_STOP_CODES)
        global_codes = sorted(TRANSIENT_GLOBAL_STOP_CODES)
        quota = fresh.get('quotaDecision')
        decided = quota.get('decidedAt') if isinstance(quota, dict) else None
        global_healthy = (_number(decided)
                          and 0 <= at - decided <= max_age)
        cleared = []
        with self._transaction(write=True) as connection:
            current = self._active_authorization(connection)
            if current is None or current['auth_id'] != auth['authId']:
                return cleared
            rows = connection.execute(
                'SELECT * FROM stops WHERE active = 1 AND ('
                "(scope = 'pool' AND code IN (%s)) OR "
                "(scope = 'global' AND code IN (%s)))" % (
                    ','.join('?' for _ in pool_codes),
                    ','.join('?' for _ in global_codes)),
                (*pool_codes, *global_codes)).fetchall()
            held = self._held_locked(connection)
            for row in rows:
                if row['scope'] == 'global':
                    if not global_healthy:
                        continue
                    evidence = {'decidedAt': decided}
                else:
                    pool_snapshot = _pool_snapshot(fresh, row['target'])
                    if pool_snapshot is None:
                        continue
                    capacity = occupancy.capacity(
                        auth.get('scope'), held, planner.concurrency_limits(fresh['authorization']),
                        pool_id=row['target'], blocked=fresh.get('schedulerOccupancyBlocked') is True)
                    constraint = self._parallel_constraint(connection, held, row['target'])
                    if (capacity['reason'] or (held and constraint is None)) or _window_reasons(
                            pool_snapshot, auth.get('scope'), at, max_age,
                            pool_id=row['target'], constraint=constraint):
                        continue
                    evidence = {'poolId': row['target'],
                                'observedAt': pool_snapshot.get('observedAt'),
                                'admission': pool_snapshot.get('admission')}
                connection.execute(
                    '''UPDATE stops SET active = 0, cleared_at = ?,
                           cleared_by = 'auto_recovery',
                           clear_reason = 'fresh snapshot no longer reports the condition',
                           clear_evidence = ? WHERE stop_id = ?''',
                    (at, _json(evidence), row['stop_id']))
                self._event(connection, 'stop-auto-recovered', at=at,
                            scope=row['scope'], target=row['target'], code=row['code'],
                            evidence=evidence)
                cleared.append({'scope': row['scope'], 'target': row['target'],
                                'code': row['code']})
        return cleared

    def _settle_phase(self, facts, *, at):
        settled = []
        attempt_facts = facts.get('attempts') or {}
        require(isinstance(attempt_facts, dict), 'attempt_facts_invalid')
        for attempt_id, value in attempt_facts.items():
            row = self.attempt(attempt_id)
            if row is None or row['state'] not in RECONCILE_STATES:
                continue
            settled.append(self.reconcile(attempt_id, value, at=at))
        settlements = facts.get('settlements') or []
        require(isinstance(settlements, list), 'settlements_invalid')
        for item in settlements:
            require(isinstance(item, dict) and item.get('attemptId') and item.get('to'),
                    'settlement_invalid', item)
            settled.append(self.settle(
                item['attemptId'], item['to'], reason=item.get('reason'),
                detail=item.get('detail'), evidence=item.get('evidence'),
                allow_auto_retry=item.get('allowAutoRetry'),
                termination=item.get('termination'), at=item.get('at', at)))
        return settled

    def _recover_reserved(self, *, at):
        """Abort Reserved attempts a crash left before the SQLite start commit.

        ``start()`` is the only commit that grants send rights, so a Reserved
        row proves the launch was never sent. The abort refunds the counted
        start and releases the retry license; a partially committed ledger
        reservation is cancelled with the same never-started proof. Anything
        past Reserved stays for ``reconcile`` — it may already be sent.
        """
        recovered = []
        with self._transaction() as connection:
            rows = connection.execute(
                "SELECT * FROM attempts WHERE state = 'Reserved' "
                'ORDER BY rowid').fetchall()
        for row in rows:
            attempt_id = row['attempt_id']
            self._cancel_ledger_reserved(row['task_key'], attempt_id, at=at)
            try:
                recovered.append(self.abort_reservation(
                    attempt_id, reason='reserved_crash_recovery',
                    proof='state_reserved_launch_never_sent',
                    allow_auto_retry=True, at=at))
            except SchedulerError:
                continue
        return recovered

    def _cancel_ledger_reserved(self, task_key, attempt_id, *, at):
        """Cancel a ledger-side Reserved attempt a pre-start abort orphaned.

        The ledger claim is what actually blocks the next reservation, so a
        SQLite-only abort would leave it held forever. Only ``Reserved`` is
        cancellable here: anything later may already be sent.
        """
        try:
            ref = {'taskKey': task_key, 'attemptId': attempt_id}
            if lifecycle.attempt_state(self.state_dir, ref) == 'Reserved':
                try:
                    lifecycle.transition(
                        self.state_dir, ref, 'Cancelled',
                        reason='reserved_aborted',
                        evidence={'proof': 'scheduler_reserved_never_sent'},
                        termination='never_started',
                        allow_auto_retry=True, at=at)
                except lifecycle.LifecycleError:
                    pass
        except lifecycle.LifecycleError:
            pass

    def _record_ledger_snapshot(self, *, auth, recommended, attempt_id, phase,
                                pool_snapshot, at, if_absent=False):
        """Record a normalized pool snapshot in the per-task ledger.

        Never fabricates a snapshot when ``pool_snapshot`` is not a dict, and
        never acquires ``claim.json`` or appends state transitions.
        """
        if not isinstance(pool_snapshot, dict) or not isinstance(recommended, dict):
            return None
        issue = recommended.get('issue')
        if type(issue) is not int or issue < 1:
            return None
        task_key = lifecycle.task_key(auth['repo'], auth['providerIdentity'], issue)
        ref = {'taskKey': task_key, 'attemptId': attempt_id}
        task = {
            'schemaVersion': lifecycle.SCHEMA_VERSION,
            'taskKey': task_key,
            'repo': auth['repo'],
            'issue': issue,
            'issueUrl': recommended.get('url'),
            'title': recommended.get('title'),
            'projectId': None,
            'hostId': 'local',
            'providerIdentity': dict(auth['providerIdentity']),
            'authorization': {
                'version': auth.get('version'),
                'source': auth.get('source', 'operator'),
                'launchMode': auth.get('launchMode', 'single'),
                'writeScope': auth.get('writeScope', 'worktree'),
                'budget': auth.get('budget'),
                'deadline': auth.get('deadlineAt'),
            },
            'baseline': None,
            'createdAt': at,
        }
        recommendation = (
            {key: recommended[key] for key in planner.CANDIDATE_FIELDS
             if key in recommended}
            if recommended.get('poolId') else None
        )
        mentor = recommended.get('mentor') if isinstance(recommended.get('mentor'), dict) else {}
        reason_code = ((recommended.get('launchModeReason') or {}).get('code')
                       if isinstance(recommended.get('launchModeReason'), dict) else None)
        lifecycle.ensure_task_attempt(
            self.state_dir, ref, task, {
                'origin': 'auto_refill',
                'runtimeId': auth['runtimeId'],
                'recommendation': recommendation,
                'explicitCandidate': recommended.get('selection') == 'explicit',
                'launchMode': recommended.get('launchMode') or auth.get('launchMode') or 'unknown',
                'workerPool': recommended.get('poolId'),
                'mentorPool': mentor.get('poolId'),
                'degradedToSingle': reason_code in MENTORED_DEGRADATION_REASONS,
                'degradationReason': reason_code if reason_code in MENTORED_DEGRADATION_REASONS else None,
                'workerAgent': recommended.get('agent'),
                'mentorAgent': mentor.get('agent'),
            }, at=at)
        return lifecycle.record_snapshot(
            self.state_dir, ref, phase, pool_snapshot, at=at, if_absent=if_absent)

    def _record_plan_blocked_snapshot(self, fresh, plan, auth, *, stop=None, at):
        """Record a closing snapshot when quota/pool admission blocks an eligible task."""
        recommended = plan.get('recommended')
        target_item = recommended if isinstance(recommended, dict) else next(
            (item for item in plan.get('items') or []
             if isinstance(item, dict) and item.get('state') == 'eligible'),
            None)
        if target_item is None:
            return None
        pool_id = None
        if isinstance(recommended, dict) and recommended.get('poolId'):
            pool_id = recommended['poolId']
        elif isinstance(stop, dict) and stop.get('scope') == 'pool' and stop.get('target'):
            pool_id = stop['target']
        else:
            agents = plan.get('agents') or []
            selected_id = (plan.get('quota') or {}).get('selectedCandidateId')
            selected = next(
                (agent for agent in agents
                 if isinstance(agent, dict) and agent.get('candidateId') == selected_id
                 and any((r or {}).get('code') in POOL_STOP_CODES
                         for r in agent.get('reasons') or [])),
                None)
            if selected is None:
                selected = next(
                    (agent for agent in agents
                     if isinstance(agent, dict)
                     and any((r or {}).get('code') in POOL_STOP_CODES
                             for r in agent.get('reasons') or [])),
                    None)
            if selected is not None:
                pool_id = selected.get('poolId')
        if not pool_id:
            return None
        pool_snapshot = _pool_snapshot(fresh, pool_id)
        if not isinstance(pool_snapshot, dict):
            return None
        return self._record_ledger_snapshot(
            auth=auth, recommended=target_item,
            attempt_id='quota-blocked:%s:%s' % (auth['authId'], pool_id),
            phase='closing', pool_snapshot=pool_snapshot, at=at)

    def _record_settled_snapshots(self, fresh, settled, *, at):
        """Record closing snapshots for attempts settled to terminal/review/blocked states."""
        closing_states = lifecycle.TERMINAL_STATES | {'ReadyForReview', 'Blocked'}
        for item in settled:
            if not isinstance(item, dict) or not item.get('attemptId'):
                continue
            if item.get('state') not in closing_states:
                continue
            row = self.attempt(item['attemptId'])
            if row is None or not row.get('poolId'):
                continue
            closing_snapshot = _pool_snapshot(fresh, row['poolId'])
            if not isinstance(closing_snapshot, dict):
                continue
            task_dir = self.state_dir / 'ledger' / 'tasks' / row['taskKey']
            if task_dir.is_dir():
                lifecycle.record_snapshot(
                    self.state_dir,
                    {'taskKey': row['taskKey'], 'attemptId': row['attemptId']},
                    'closing', closing_snapshot, at=at)

    def _blocking_stop_for(self, pool_id, repo=None):
        with self._transaction() as connection:
            return self._blocking_stop(connection, pool_id=pool_id, repo=repo)

    def _apply_outcome(self, attempt_id, outcome, *, at):
        status = outcome['status']
        if status in ('started', 'development_completed'):
            identity = outcome.get('identity')
            identity = identity if isinstance(identity, dict) else {}
            receipt = outcome.get('launchReceipt')
            with self._transaction(write=True) as connection:
                row = self._attempt_locked(connection, attempt_id)
                verified = self._verify_identity(connection, row, identity, at, receipt)
                if verified:
                    self._settle_locked(connection, attempt_id, 'Running', at=at,
                                        reason='launch_confirmed', launch_verified=True,
                                        evidence={'delivery': lifecycle.DELIVERY_STARTED,
                                                  'identity': identity})
            if not verified:
                return self.settle(
                    attempt_id, 'Unconfirmed', reason='identity_unverified',
                    detail=identity.get('status'),
                    evidence={'identity': identity, 'launchReceipt': receipt}, at=at)
            if status == 'development_completed':
                evidence = outcome.get('evidence') or {}
                change_sha = evidence.get('changeSha') if isinstance(evidence, dict) \
                    else None
                require(isinstance(change_sha, str) and lifecycle.SHA.fullmatch(change_sha),
                        'change_evidence_required')
                return self.settle(
                    attempt_id, 'Validating', reason='development_completed',
                    evidence={'changeSha': change_sha,
                              'developmentCompleted': True}, at=at)
            return {'attemptId': attempt_id, 'state': 'Running', 'refunded': False,
                    'occupancy': lifecycle.occupancy_for('Running')}
        if status == 'never_started':
            row = self.attempt(attempt_id)
            if row['everStarted']:
                return self.settle(attempt_id, 'Unconfirmed',
                                   reason='never_started_contradicted', at=at)
            self.settle(attempt_id, 'Unconfirmed', reason='launch_outcome_unknown', at=at)
            self.settle(attempt_id, 'Reconciling', reason='reconcile_started', at=at)
            with self._transaction(write=True) as connection:
                return self._settle_locked(
                    connection, attempt_id, 'Cancelled', reason='never_started',
                    evidence={'proof': outcome['proof']}, termination='never_started',
                    at=at, refund_verified=True)
        reason = outcome.get('reason') or {
            'unconfirmed': 'launch_unconfirmed', 'unknown': 'launch_outcome_unknown',
            'failed': 'workspace_create_failed'}.get(status, 'launch_outcome_unknown')
        return self.settle(attempt_id, 'Unconfirmed', reason=reason,
                           evidence={'delivery': outcome.get('delivery')}, at=at)

    def tick(self, snapshot, *, launch, runtime_id, facts=None, attempt_id=None,
             retry_authorized=False, prepare=None, commit=None, finalize=None,
             expected_period_ms=None, reconciliation=None):
        # The writer lease spans fact collection and delivery. A second trigger
        # must not settle an in-progress call as never-started. Process exit
        # releases the lease, while SQLite retains all uncertain reservations.
        fd = os.open(self.directory / 'writer.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
                     0o600)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return {'action': 'no_launch', 'reason': 'writer_busy'}
            round_started = self.clock()
            result = self._round(snapshot, launch, runtime_id, facts, attempt_id,
                                 retry_authorized, prepare, commit, finalize,
                                 expected_period_ms)
            round_finished = self.clock()
            result.setdefault('roundStartedAt', round_started)
            result['roundFinishedAt'] = round_finished
            result['roundDurationMs'] = round_finished - round_started
            result.setdefault('expectedPeriodMs', expected_period_ms)
            self.record_tick_event(result, mode='execute',
                                   reconciliation=reconciliation)
            return result
        finally:
            os.close(fd)

    def record_tick_event(self, result, *, mode='execute', reconciliation=None):
        """Persist a bounded summary of one scheduler tick in the events table."""
        if not isinstance(result, dict):
            return
        at = result.get('at')
        if not isinstance(at, int) or isinstance(at, bool):
            at = self.clock()
        plan = result.get('plan') if isinstance(result.get('plan'), dict) else {}
        recommended = plan.get('recommended') if isinstance(plan.get('recommended'), dict) else {}
        stop = result.get('stop') if isinstance(result.get('stop'), dict) else {}
        settled = result.get('settled') if isinstance(result.get('settled'), list) else []
        reconcile_rows = reconciliation if isinstance(reconciliation, list) else []
        issue = recommended.get('issue') if isinstance(recommended.get('issue'), int) else None
        pool_id = recommended.get('poolId') or (
            stop.get('target') if stop.get('scope') == 'pool' else None)
        detail = {
            'mode': mode,
            'action': result.get('action') or 'no_launch',
            'reason': result.get('reason') or '',
            'issue': issue,
            'poolId': pool_id,
            'state': result.get('state'),
            'planStatus': plan.get('status'),
            'launchable': plan.get('launchable'),
            'stop': ({key: stop.get(key) for key in ('scope', 'target', 'code', 'reason')}
                     if stop else None),
            'settledCount': len(settled),
            'settled': [
                {'attemptId': item.get('attemptId'), 'state': item.get('state')}
                for item in settled[:10] if isinstance(item, dict)
            ],
            'reconciledCount': len(reconcile_rows),
            'reconciled': [
                {
                    'attemptId': item.get('attemptId'),
                    'error': item.get('error'),
                    'actions': item.get('actions'),
                    'recovery': ({
                        key: recovery[key]
                        for key in ('verdict', 'reason', 'runtimeId',
                                    'previousRuntimeId', 'duplicate')
                        if key in recovery
                    } if isinstance(recovery := item.get('recovery'), dict)
                       else None),
                    'completion': (
                        {'verdict': (item.get('completion') or {}).get('verdict'),
                         'reason': (item.get('completion') or {}).get('reason'),
                         'settled': (item.get('completion') or {}).get('settled')}
                        if isinstance(item.get('completion'), dict) else None
                    ),
                }
                for item in reconcile_rows[:10] if isinstance(item, dict)
            ],
        }
        if result.get('candidateSupply') is not None:
            detail['candidateSupply'] = result['candidateSupply']
        # Issue #566 §4: fields the independent watchdog consumes. ``repo``
        # is the authorized repository identity; ``domain`` is this store's
        # scheduling-domain root (one scheduler store = one domain), so a
        # watchdog can keep per-domain cursors without parsing paths.
        # ``expectedPeriodMs`` stays null when the external schedule does
        # not configure a period — heartbeat loss is then "unknown", never
        # inferred. Missing round/slot fields read as unknown, not zero.
        auth = self.authorization()
        detail['repo'] = auth['repo'] if auth is not None else None
        detail['domain'] = str(self.directory)
        detail['runtimeId'] = auth['runtimeId'] if auth is not None else None
        detail['roundStartedAt'] = result.get('roundStartedAt')
        detail['roundFinishedAt'] = result.get('roundFinishedAt')
        detail['roundDurationMs'] = result.get('roundDurationMs')
        detail['expectedPeriodMs'] = result.get('expectedPeriodMs')
        checks = result.get('candidateChecks')
        if isinstance(checks, list):
            detail['candidateChecks'] = checks[:CANDIDATE_CHECK_MAX]
        concurrency = plan.get('concurrency')
        if isinstance(concurrency, dict):
            detail['slots'] = {key: concurrency.get(key)
                               for key in ('maxActive', 'currentActive',
                                           'available')}
        with self._transaction(write=True) as connection:
            self._event(connection, 'tick', attempt_id=result.get('attemptId'),
                        at=at, **detail)

    def _round(self, snapshot, launch, runtime_id, facts, attempt_id,
               retry_authorized, prepare, commit=None, finalize=None,
               expected_period_ms=None):
        """One refill round: settle, refresh, re-check, then launch at most one.

        ``snapshot`` may be a frozen mapping or a callable returning one; a
        callable is invoked *after* settlement so the plan is rebuilt from fresh
        facts. ``facts`` may also be a callable. The round verifies the real
        clock against the snapshot's ``at``, the authorization's original
        repo/provider/runtime, the 5h/7d windows and buffers, and every persisted
        stop before reserving. ``launch`` is the injected adapter; this module
        never sends RPC itself.
        """
        require(callable(launch), 'launch_adapter_required')
        facts = facts() if callable(facts) else (facts or {})
        require(isinstance(facts, dict), 'tick_facts_invalid')
        auth = self.authorization()
        if auth and runtime_id != auth['runtimeId']:
            stop = self.pause(scope='global', code='config_mismatch',
                              reason=RUNTIME_MISMATCH_STOP_REASON)
            return {'action': 'paused', 'reason': 'runtime_identity_mismatch', 'stop': stop}
        settled = self._settle_phase(facts, at=self.clock())
        settled += self._recover_reserved(at=self.clock())
        self._record_facts_dependency_states(
            facts, repo=auth['repo'] if auth else facts.get('repo'), at=self.clock())
        self._evaluate_stops(facts, at=self.clock(), repo=auth['repo'] if auth else None)

        fresh = snapshot() if callable(snapshot) else snapshot
        require(isinstance(fresh, dict), 'snapshot_required')
        now = self.clock()
        snapshot_at = fresh.get('at')
        require(type(snapshot_at) is int and snapshot_at >= 0, 'snapshot_time_required')
        max_age = _max_snapshot_age(fresh)
        at = now
        if snapshot_at > now + CLOCK_SKEW_MS or now - snapshot_at > max_age:
            code = 'snapshot_expired' if now > snapshot_at else 'snapshot_from_future'
            stop = self.pause(scope='global', code=code, reason=code, at=at)
            return {'action': 'paused', 'reason': code, 'stop': stop, 'settled': settled}
        if auth is None:
            stop = self.pause(scope='global', code='authorization_expired',
                              reason='no active authorization', at=at)
            return {'action': 'paused', 'reason': 'authorization_missing',
                    'stop': stop, 'settled': settled, 'at': at}
        snapshot_auth = fresh.get('authorization') or {}
        if (snapshot_auth.get('repo') != auth['repo']
                or snapshot_auth.get('providerIdentity') != auth['providerIdentity']):
            stop = self.pause(
                scope='global', code='config_mismatch',
                reason='snapshot repo/provider differs from authorization',
                evidence={'snapshot': snapshot_auth, 'authorization': auth}, at=at)
            return {'action': 'paused', 'reason': 'authorization_identity_mismatch',
                    'stop': stop, 'settled': settled, 'at': at}
        if at < auth['grantedAt'] or at >= auth['deadlineAt']:
            stop = self.pause(scope='global', code='authorization_expired',
                              reason='night authorization expired', at=at)
            return {'action': 'paused', 'reason': 'authorization_expired',
                    'stop': stop, 'settled': settled, 'at': at}
        self._recover_transient_stops(fresh, auth, at=at, max_age=max_age)
        self._record_settled_snapshots(fresh, settled, at=at)
        snapshot_observations = extract_snapshot_dependency_observations(fresh, at=snapshot_at)
        if snapshot_observations:
            self.record_dependency_states(auth['repo'], snapshot_observations, at=snapshot_at)
        if auth['startsUsed'] >= auth['maxStarts']:
            return {'action': 'no_launch', 'reason': 'start_limit_reached',
                    'settled': settled, 'at': at}

        # Keep claimed issues in the dependency graph, but never let one
        # permanently hide the next eligible item in the queue.
        policy = self.planning_policy(snapshot_auth,
                                      blocked=fresh.get('schedulerOccupancyBlocked') is True,
                                      retry_authorized=retry_authorized)
        # AE-14/AE-G3: goals annotate the plan and stamp the launch request;
        # they never widen admission. The collect round already read
        # goals.json once and froze that document into the snapshot, so the
        # tier selection, ranking and this launch all bind one version.
        # Snapshots without the annotation (older captures, test doubles)
        # fall back to a fresh single read.
        if 'goalsDocument' in fresh or 'goalsError' in fresh:
            goals_doc = fresh.get('goalsDocument')
            goals_error = fresh.get('goalsError')
        else:
            goals_doc, goals_error = goals_module.load_for_plan(
                self.state_dir, repo=auth['repo'])
        cached_states = plan_dependency_states(
            self.dependency_states(auth['repo'], now=now), fresh.get('issues'))
        plan_snapshot = {**fresh, 'at': now, 'authorization': policy}
        if cached_states:
            plan_snapshot['dependencyStates'] = merge_dependency_states(
                fresh.get('dependencyStates'), cached_states)
        # Issue #566: persisted per-issue cooldowns and fairness hints shape
        # the first plan; the candidate loop below extends the exclusion sets.
        check_states = self.candidate_check_states(
            auth['repo'], fresh.get('issues'), at=at)
        cooled_issues = {number for number, state in check_states.items()
                         if state['cooled']}
        fairness = {number: {'waitedMs': state['waitedMs'],
                             'skipCount': state['skipCount']}
                    for number, state in check_states.items()}
        plan = planner.build_plan(
            plan_snapshot, goals=goals_doc, goals_error=goals_error,
            exclude_issues=cooled_issues or None, fairness=fairness or None)
        fallback = policy.get('mentoredFallback')
        if isinstance(fallback, dict) and fallback.get('active') is True:
            self._record_mentored_fallback(auth, fallback, at=at)
        self._evaluate_plan_stops(plan, at=at)
        recommended = plan.get('recommended')
        plan_ready = (plan.get('status') == 'ready'
                      and plan.get('launchable', 0) > 0
                      and isinstance(recommended, dict))
        if not plan_ready:
            # With no candidate to iterate, an existing stop is still the more
            # informative signal — preserve the pre-#566 paused-first order.
            pool_id = (recommended['poolId'] if isinstance(recommended, dict)
                       else plan['concurrency'].get('poolId'))
            stop = self._blocking_stop_for(pool_id, repo=auth['repo'])
            if stop is not None:
                if stop.get('scope') == 'pool':
                    self._record_plan_blocked_snapshot(
                        fresh, plan, auth, stop=stop, at=at)
                return {'action': 'paused', 'reason': stop['code'], 'stop': stop,
                        'plan': _plan_summary(plan), 'settled': settled, 'at': at}
            self._record_plan_blocked_snapshot(fresh, plan, auth, at=at)
            reasons = plan.get('reasons') or []
            return {'action': 'no_launch',
                    'reason': reasons[0]['code'] if reasons else 'no_candidate',
                    **({'candidateSupply': planner.candidate_supply(plan)} if not reasons else {}),
                    'plan': _plan_summary(plan), 'settled': settled, 'at': at}

        # Issue #566: bounded candidate loop on one authorization and one
        # frozen snapshot. Every skip rebuilds the plan with the checked
        # issues and scheduler-excluded pools removed, so ranking, tier and
        # pool admission are re-derived — never patched — each time. At most
        # CANDIDATE_CHECK_MAX candidates or the round budget, first success
        # wins, and only one create request is ever sent.
        issue_records = {item['number']: item for item in fresh.get('issues') or []
                         if isinstance(item, dict)}
        exclude_issues = set(cooled_issues)
        exclude_pools = set()
        checks = []
        round_deadline = at + CANDIDATE_ROUND_BUDGET_MS
        current = plan
        limits = planner.concurrency_limits(snapshot_auth)
        attempt_id_used = False
        last_abort = {}

        def rebuild_plan():
            rebuilt = planner.build_plan(
                plan_snapshot, goals=goals_doc, goals_error=goals_error,
                exclude_issues=exclude_issues or None,
                exclude_pools=exclude_pools or None,
                fairness=fairness or None)
            self._evaluate_plan_stops(rebuilt, at=self.clock())
            return rebuilt

        def record_skip(issue, task_key, category, code, *, pool_to_exclude=None,
                        consumed=False):
            prior = (check_states.get(issue) or {}).get('skipCount', 0)
            skip_count = prior + 1
            period = expected_period_ms
            period = period if type(period) is int and period > 0 \
                else DEFAULT_TICK_PERIOD_MS
            if category == 'local' and not consumed:
                next_at = at + _cooldown_ms(skip_count, period_ms=period)
            else:
                # Pool, transient, unknown and consumed local skips are
                # gated by their own mechanism — the persisted stop or
                # freeze, the fresh snapshot, or the retry license — so the
                # issue stays eligible and nothing is double-penalized.
                next_at = at
            record = issue_records.get(issue) or {}
            self.record_candidate_check(
                repo=auth['repo'], issue=issue, task_key=task_key,
                category=category, reason=code, next_check_at=next_at,
                evidence_digest=_issue_evidence_digest(record), at=self.clock())
            checks.append({'issue': issue, 'taskKey': task_key,
                           'category': category, 'reason': code,
                           'poolId': pool_to_exclude or None})
            if pool_to_exclude:
                # A pool-scoped skip excludes only the pool: the same issue
                # stays eligible and may win on a healthy pool this round.
                exclude_pools.add(pool_to_exclude)
            else:
                exclude_issues.add(issue)

        def candidate_failure(error, *, task_key, issue, pool_id, consumed=False):
            """Classify one refusal; returns ('continue',) or ('return', result)."""
            code = error.code if isinstance(error, SchedulerError) else None
            detail = error.detail if isinstance(error, SchedulerError) else None
            stop = detail if isinstance(detail, dict) and detail.get('scope') \
                else (detail.get('stop') if isinstance(detail, dict) else None)
            category = classify_candidate_failure(code, stop=stop)
            if category == 'transient':
                record_skip(issue, task_key, 'transient', code)
                return 'continue'
            if category == 'local':
                record_skip(issue, task_key, 'local', code, consumed=consumed)
                return 'continue'
            if category == 'pool':
                pool_target = pool_id
                if isinstance(stop, dict) and stop.get('scope') == 'pool':
                    pool_target = stop.get('target') or pool_id
                if (not isinstance(stop, dict) and code in STOP_CODES
                        and pool_target):
                    self.pause(scope='pool', target=pool_target, code=code,
                               reason='candidate pool check failed', at=self.clock())
                record_skip(issue, task_key, 'pool', code,
                            pool_to_exclude=pool_target)
                return 'continue'
            if category == 'global':
                return ('return', {'action': 'no_launch', 'reason': code,
                                   'detail': detail, 'candidateChecks': checks,
                                   'plan': _plan_summary(current),
                                   'settled': settled, 'at': self.clock()})
            if category == 'unknown':
                # Unknown result: conservatively freeze the affected
                # scheduling domain (issue #566). Identity/storage anomalies
                # always freeze globally inside ``_unknown_freeze_scope``; a
                # provably isolated single task may freeze only its own
                # task_key scope and the round continues.
                freeze = self.freeze_unknown_outcome(
                    code=code or 'candidate_check_unknown', task_key=task_key,
                    repo=auth['repo'], reason=code, at=self.clock())
                record_skip(issue, task_key, 'unknown', code,
                            consumed=consumed)
                if freeze.get('scope') == 'path':
                    return 'continue'
                return ('return', {'action': 'paused',
                                   'reason': UNKNOWN_RESULT_STOP_CODE,
                                   'stop': freeze, 'candidateChecks': checks,
                                   'plan': _plan_summary(current),
                                   'settled': settled, 'at': self.clock()})
            # Unreachable while ``classify_candidate_failure`` returns one of
            # the five categories; fail closed with the same freeze anyway.
            freeze = self.freeze_unknown_outcome(
                code=code or 'candidate_check_unknown', task_key=task_key,
                repo=auth['repo'], reason=code, at=self.clock())
            record_skip(issue, task_key, 'unknown',
                        code or 'candidate_check_unknown', consumed=consumed)
            return ('return', {'action': 'paused',
                               'reason': UNKNOWN_RESULT_STOP_CODE,
                               'stop': freeze, 'candidateChecks': checks,
                               'plan': _plan_summary(current),
                               'settled': settled, 'at': self.clock()})

        while len(checks) < CANDIDATE_CHECK_MAX and self.clock() < round_deadline:
            if current is None:
                current = rebuild_plan()
            recommended = current.get('recommended')
            if not isinstance(recommended, dict):
                break
            issue = recommended['issue']
            pool_id = recommended['poolId']
            task_key = lifecycle.task_key(auth['repo'], auth['providerIdentity'], issue)
            candidate_attempt = (attempt_id if attempt_id and not attempt_id_used
                                 else uuid.uuid4().hex)

            stop = self._blocking_stop_for(pool_id, repo=auth['repo'])
            if stop is not None:
                category = classify_candidate_failure(stop.get('code'), stop=stop)
                if category == 'pool':
                    self._record_plan_blocked_snapshot(
                        fresh, current, auth, stop=stop, at=self.clock())
                    record_skip(issue, task_key, 'pool', stop['code'],
                                pool_to_exclude=pool_id)
                    current = None
                    continue
                self._record_plan_blocked_snapshot(
                    fresh, current, auth, stop=stop, at=self.clock())
                return {'action': 'paused', 'reason': stop['code'], 'stop': stop,
                        'candidateChecks': checks, 'plan': _plan_summary(current),
                        'settled': settled, 'at': self.clock()}

            pool_snapshot = _pool_snapshot(fresh, pool_id)
            if pool_snapshot is None:
                self.pause(scope='pool', target=pool_id,
                           code='pool_snapshot_missing',
                           reason='recommended pool snapshot missing',
                           at=self.clock())
                record_skip(issue, task_key, 'pool', 'pool_snapshot_missing',
                            pool_to_exclude=pool_id)
                current = None
                continue
            constraint = policy['parallelConstraint']
            window_reasons = _window_reasons(pool_snapshot, auth['scope'], at,
                                             max_age, pool_id=pool_id,
                                             constraint=constraint)
            if window_reasons:
                code = window_reasons[0]['code']
                stop = self.pause(scope='pool', target=pool_id, code=code,
                                  reason='necessary window/buffer check failed',
                                  evidence={'reasons': window_reasons}, at=self.clock())
                self._record_ledger_snapshot(
                    auth=auth, recommended=recommended,
                    attempt_id='quota-blocked:%s:%s' % (auth['authId'], pool_id),
                    phase='closing', pool_snapshot=pool_snapshot, at=self.clock())
                if classify_candidate_failure(code) == 'global':
                    return {'action': 'paused', 'reason': code, 'stop': stop,
                            'reasons': window_reasons, 'candidateChecks': checks,
                            'plan': _plan_summary(current), 'settled': settled,
                            'at': self.clock()}
                record_skip(issue, task_key, 'pool', code,
                            pool_to_exclude=pool_id)
                current = None
                continue

            # Issue #526: a mentored launch must clear the mentor pool's own
            # snapshot/window/admission checks before any reservation.
            mentor_pool_snapshot = None
            mentor_pool_id = None
            if (auth['launchMode'] == 'mentored'
                    and recommended.get('launchMode') == 'mentored'
                    and isinstance(recommended.get('mentor'), dict)):
                mentor_pool_id = recommended['mentor'].get('poolId')
                mentor_pool_snapshot = _pool_snapshot(fresh, mentor_pool_id)
                if mentor_pool_snapshot is None:
                    self.pause(scope='pool', target=mentor_pool_id,
                               code='pool_snapshot_missing',
                               reason='mentor pool snapshot missing',
                               at=self.clock())
                    record_skip(issue, task_key, 'pool', 'pool_snapshot_missing',
                                pool_to_exclude=mentor_pool_id)
                    current = None
                    continue
                mentor_reasons = _window_reasons(mentor_pool_snapshot, auth['scope'],
                                                 at, max_age, pool_id=mentor_pool_id)
                if mentor_reasons:
                    code = mentor_reasons[0]['code']
                    stop = self.pause(scope='pool', target=mentor_pool_id, code=code,
                                      reason='mentor pool window/buffer check failed',
                                      evidence={'reasons': mentor_reasons},
                                      at=self.clock())
                    if classify_candidate_failure(code) == 'global':
                        return {'action': 'paused', 'reason': code, 'stop': stop,
                                'reasons': mentor_reasons,
                                'candidateChecks': checks,
                                'plan': _plan_summary(current), 'settled': settled,
                                'at': self.clock()}
                    record_skip(issue, task_key, 'pool', code,
                                pool_to_exclude=mentor_pool_id)
                    current = None
                    continue
                mentor_stop = self._blocking_stop_for(mentor_pool_id,
                                                      repo=auth['repo'])
                if mentor_stop is not None:
                    mentor_category = classify_candidate_failure(
                        mentor_stop.get('code'), stop=mentor_stop)
                    if mentor_category == 'pool':
                        record_skip(issue, task_key, 'pool', mentor_stop['code'],
                                    pool_to_exclude=mentor_pool_id)
                        current = None
                        continue
                    return {'action': 'no_launch', 'reason': 'scheduler_paused',
                            'detail': mentor_stop, 'candidateChecks': checks,
                            'plan': _plan_summary(current), 'settled': settled,
                            'at': self.clock()}

            request = build_launch_request(auth, recommended, issue,
                                           candidate_attempt)
            request['reservation'] = _reservation_buffers(
                pool_snapshot, auth['scope'], pool_id=pool_id)
            try:
                # A live adapter can bind quota and validate the handoff under
                # the writer lease. Refusals here consume neither claim nor
                # start; a refusal is a candidate failure, not a round end.
                if prepare is not None:
                    with self._transaction() as connection:
                        current_auth = self._active_authorization(connection)
                        require(current_auth is not None
                                and current_auth['auth_id'] == auth['authId'],
                                'authorization_changed')
                        self._check_capacity(connection, current_auth, pool_id,
                                             limits, at,
                                             pool_snapshot=pool_snapshot,
                                             max_age=max_age)
                    prepared_pool = prepare(request, auth, recommended)
                    if prepared_pool is not None:
                        pool_snapshot = prepared_pool
                    at = self.clock()
                    require(at - snapshot_at <= max_age, 'snapshot_expired')
                self.reserve(attempt_id=candidate_attempt, request=request,
                             issue=issue, task_key=task_key, pool_id=pool_id,
                             retry_authorized=retry_authorized, at=at,
                             limits=limits, pool_snapshot=pool_snapshot,
                             max_age=max_age,
                             mentor_pool_snapshot=mentor_pool_snapshot)
            except SchedulerError as error:
                attempt_id_used = True
                verdict = candidate_failure(
                    error, task_key=task_key, issue=issue, pool_id=pool_id)
                if verdict == 'continue':
                    current = None
                    continue
                return verdict[1]
            attempt_id_used = True
            attempt_id = candidate_attempt
            self.clear_candidate_check(task_key)
            if finalize is not None:
                # Commit preparation (issue brief etc.) runs only for the
                # selected candidate, after reserve and before the ledger
                # commit; a refusal aborts the reservation like commit_refused.
                try:
                    finalize(request, auth=auth, recommended=recommended,
                             attempt_id=attempt_id, pool_snapshot=pool_snapshot)
                except Exception as error:
                    code = getattr(error, 'code', None) or type(error).__name__
                    aborted = self.abort_reservation(
                        attempt_id, reason='finalize_refused',
                        proof='finalize_failed:' + code,
                        allow_auto_retry=True, at=self.clock())
                    last_abort.update(attemptId=attempt_id, aborted=aborted)
                    self._cancel_ledger_reserved(task_key, attempt_id,
                                                 at=self.clock())
                    record_skip(issue, task_key, 'local',
                                'finalize_refused:' + code, consumed=True)
                    current = None
                    continue
            if commit is not None:
                # Crash-consistent order: SQLite reserve -> ledger reserve ->
                # per-attempt intent -> SQLite start -> ledger Starting -> RPC.
                try:
                    commit(request, auth=auth, recommended=recommended,
                           attempt_id=attempt_id, pool_snapshot=pool_snapshot)
                except Exception as error:
                    aborted = self.abort_reservation(
                        attempt_id, reason='commit_refused',
                        proof='ledger_commit_failed:' + (
                            getattr(error, 'code', None) or type(error).__name__),
                        allow_auto_retry=True, at=self.clock())
                    last_abort.update(attemptId=attempt_id, aborted=aborted)
                    self._cancel_ledger_reserved(task_key, attempt_id,
                                                 at=self.clock())
                    verdict = candidate_failure(
                        error if isinstance(error, SchedulerError) else
                        SchedulerError(getattr(error, 'code', None)
                                       or type(error).__name__),
                        task_key=task_key, issue=issue, pool_id=pool_id,
                        consumed=True)
                    if verdict == 'continue':
                        current = None
                        continue
                    return verdict[1]
            try:
                if self.clock() >= (snapshot_auth.get('expiresAt')
                                    or auth['deadlineAt']):
                    raise SchedulerError('authorization_expired')
                started = self.start(attempt_id)
            except SchedulerError as error:
                aborted = self.abort_reservation(
                    attempt_id, reason='start_refused_' + error.code,
                    proof='launch_not_sent:' + error.code, allow_auto_retry=True,
                    at=self.clock())
                last_abort.update(attemptId=attempt_id, aborted=aborted)
                self._cancel_ledger_reserved(task_key, attempt_id, at=self.clock())
                self._record_ledger_snapshot(
                    auth=auth, recommended=recommended, attempt_id=attempt_id,
                    phase='closing', pool_snapshot=pool_snapshot, at=self.clock())
                verdict = candidate_failure(
                    error, task_key=task_key, issue=issue, pool_id=pool_id,
                    consumed=True)
                if verdict == 'continue':
                    current = None
                    continue
                return verdict[1]
            if started.get('duplicate'):
                # A repeated start already granted (or may still hold) send
                # rights; launching again could double-send, so this round
                # does nothing.
                return {'action': 'no_launch', 'reason': 'duplicate_start',
                        'attemptId': attempt_id, 'candidateChecks': checks,
                        'settled': settled, 'at': self.clock()}

            try:
                outcome = launch(request)
            except Exception as error:
                outcome = {'status': 'unknown', 'reason': 'launch_outcome_unknown',
                           'evidence': {'error': type(error).__name__}}
            try:
                normalized = normalize_launch_outcome(outcome)
            except SchedulerError:
                normalized = normalize_launch_outcome(None)
            self.record_launch(attempt_id, normalized, at=self.clock())
            final = self._apply_outcome(attempt_id, normalized, at=self.clock())
            self._record_ledger_snapshot(
                auth=auth, recommended=recommended, attempt_id=attempt_id,
                phase='opening', pool_snapshot=pool_snapshot, at=self.clock(),
                if_absent=True)
            return {'action': 'launched', 'reason': final['state'],
                    'attemptId': attempt_id, 'state': final['state'],
                    'refunded': final.get('refunded', False),
                    'occupancy': final.get('occupancy'), 'launch': normalized,
                    'candidateChecks': checks,
                    'expectedPeriodMs': expected_period_ms,
                    'plan': _plan_summary(current), 'settled': settled,
                    'authorization': self.authorization(), 'at': self.clock()}

        if checks:
            if current is None:
                # The bound/deadline exit can land right after a skip
                # invalidated the plan; rebuild once so the blocked snapshot
                # and summary still describe a real plan.
                current = rebuild_plan()
            self._record_plan_blocked_snapshot(fresh, current, auth, at=self.clock())
            return {'action': 'no_launch', 'reason': 'all_candidates_blocked',
                    'candidateChecks': checks[:CANDIDATE_CHECK_MAX],
                    'expectedPeriodMs': expected_period_ms,
                    **last_abort,
                    'plan': _plan_summary(current), 'settled': settled,
                    'at': self.clock()}
        # Unreachable while the early return above holds (no recommended
        # means no loop iteration); kept fail-closed for direct callers.
        return {'action': 'no_launch', 'reason': 'no_candidate',
                'expectedPeriodMs': expected_period_ms,
                'plan': _plan_summary(current), 'settled': settled,
                'at': self.clock()}

    # ------------------------------------------------- dependency state cache

    def record_dependency_states(self, repo, observations, *, at=None):
        """Persist observed issue dependency states under this store's state_dir."""
        return record_dependency_states(
            self.state_dir, repo, observations, at=_at(at, self.clock))

    def dependency_states(self, repo, *, now=None, max_age_ms=DEPENDENCY_CACHE_TTL_MS):
        """Read unexpired, trusted dependency states for ``repo``.

        The first read for a repo seeds the cache from local terminal
        delivery evidence (see :func:`backfill_dependency_states`); every
        later read is a pure cache lookup.
        """
        return seeded_dependency_states(
            self.state_dir, repo,
            now=_at(now, self.clock), max_age_ms=max_age_ms)

    def _record_facts_dependency_states(self, facts, *, repo, at):
        raw = facts.get('issueStates')
        if not raw or not (isinstance(repo, str) and repo.strip()):
            return
        observations = []
        if isinstance(raw, dict):
            for key, value in raw.items():
                try:
                    number = int(key)
                except (TypeError, ValueError):
                    continue
                if isinstance(value, str):
                    observations.append({
                        'issue': number, 'state': value,
                        'source': 'scheduler_reconcile', 'observedAt': at,
                    })
                elif isinstance(value, dict):
                    observations.append({
                        'issue': number,
                        'state': value.get('state'),
                        'source': value.get('source', 'scheduler_reconcile'),
                        'observedAt': value.get('observedAt', at),
                        **({'detail': value['detail']} if value.get('detail') else {}),
                    })
        elif isinstance(raw, list):
            for item in raw:
                if isinstance(item, dict):
                    observations.append({
                        **item,
                        'source': item.get('source', 'scheduler_reconcile'),
                        'observedAt': item.get('observedAt', at),
                    })
        if observations:
            self.record_dependency_states(repo, observations, at=at)

    # ------------------------------------------- emergency channel (#569)
    #
    # The emergency authorization is a separate table bound to the active
    # normal authorization's id and version; ``authorizations`` and its
    # single-active constraint are untouched. Dispatch shares this store's
    # write transaction, the unique per-task claim, the occupancy accounting
    # and ``_parallel_constraint`` attribution with ordinary scheduling.

    def _active_emergency_authorization(self, connection):
        return connection.execute(
            "SELECT * FROM emergency_authorizations WHERE status = 'active' "
            'ORDER BY created_at DESC LIMIT 1').fetchone()

    def _emergency_authorization_expire(self, connection, at):
        connection.execute(
            "UPDATE emergency_authorizations SET status = 'expired', "
            "updated_at = ? WHERE status = 'active' AND deadline_at <= ?",
            (at, at))

    def _expire_triage_permits(self, connection, at):
        connection.execute(
            "UPDATE triage_permits SET status = 'expired', updated_at = ? "
            "WHERE status = 'issued' AND expires_at <= ?", (at, at))

    def _expire_emergency_requests(self, connection, at):
        connection.execute(
            "UPDATE emergency_requests SET status = 'expired', updated_at = ? "
            "WHERE status = 'pending' AND expires_at <= ?", (at, at))

    def emergency_authorize(self, *, actor, reason, allowed_paths, deadline_at,
                            max_dispatches, budget=None, auto_triage=False,
                            rescue_slot=False, at=None):
        """Grant the independent emergency authorization (issue #569).

        Bound to the *current* active normal authorization: its id and
        version are pinned, its deadline caps the grant, and its provider
        identity must resolve to the trusted ``runrunliuliu/swarm-orca``
        repository. ``allowed_paths`` is validated by the L0 guard — a
        whitelist that could reach a sensitive mechanism is refused at grant
        time, not discovered at dispatch time.
        """
        at = _at(at, self.clock)
        actor = _text(actor, 'emergency_actor_required')
        reason = _text(reason, 'emergency_reason_required')
        paths = emergency.validate_allowed_paths(allowed_paths)
        deadline_at = _integer(deadline_at, 'emergency_deadline_required',
                               minimum=0)
        max_dispatches = _integer(max_dispatches,
                                  'emergency_max_dispatches_invalid',
                                  minimum=1,
                                  maximum=emergency.MAX_DISPATCHES_LIMIT)
        require(type(auto_triage) is bool and type(rescue_slot) is bool,
                'emergency_flags_invalid')
        normalized_budget = emergency.validate_budget(budget)
        require(deadline_at > at, 'emergency_deadline_in_past', deadline_at)
        if normalized_budget and normalized_budget.get('maxDispatches') \
                is not None:
            require(normalized_budget['maxDispatches'] <= max_dispatches,
                    'emergency_budget_invalid')
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            require(deadline_at <= auth['deadline_at'],
                    'emergency_deadline_exceeds_authorization')
            require(self._active_emergency_authorization(connection) is None,
                    'emergency_authorization_active')
            github = emergency.trusted_github_repo(
                _load(auth['provider_identity']))
            require(github is not None, 'emergency_repo_not_allowed')
            emergency_auth_id = 'ea-' + uuid.uuid4().hex
            connection.execute(
                '''INSERT INTO emergency_authorizations(
                       emergency_auth_id, version, auth_id, auth_version,
                       github_repo, allowed_paths, auto_triage, rescue_slot,
                       deadline_at, max_dispatches, dispatches_used, budget,
                       cost_ms_used, status, actor, reason, created_at,
                       updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 'active',
                           ?, ?, ?, ?)''',
                (emergency_auth_id, uuid.uuid4().hex, auth['auth_id'],
                 auth['version'], github, _json(paths), int(auto_triage),
                 int(rescue_slot), deadline_at, max_dispatches,
                 None if normalized_budget is None
                 else _json(normalized_budget),
                 actor, reason, at, at))
            self._event(connection, 'emergency-authorized', at=at,
                        emergencyAuthId=emergency_auth_id,
                        authId=auth['auth_id'], githubRepo=github,
                        maxDispatches=max_dispatches,
                        autoTriage=auto_triage, rescueSlot=rescue_slot,
                        actor=actor, reason=reason)
        return self.emergency_authorization()

    def emergency_authorization(self):
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            row = self._active_emergency_authorization(connection)
            return _emergency_auth_row(row) if row is not None else None

    def emergency_authorizations(self):
        with self._transaction() as connection:
            rows = connection.execute(
                'SELECT * FROM emergency_authorizations ORDER BY rowid'
            ).fetchall()
            return [_emergency_auth_row(row) for row in rows]

    def revoke_emergency_authorization(self, *, actor, reason, at=None):
        """Revoke the active emergency grant and everything bound to it.

        Issued permits are revoked and pending requests cancelled in the same
        transaction — revocation never leaves a dispatchable remnant.
        """
        at = _at(at, self.clock)
        actor = _text(actor, 'emergency_actor_required')
        reason = _text(reason, 'emergency_reason_required')
        with self._transaction(write=True) as connection:
            row = self._active_emergency_authorization(connection)
            if row is None:
                return {'revoked': False,
                        'reason': 'no_active_emergency_authorization'}
            connection.execute(
                "UPDATE emergency_authorizations SET status = 'revoked', "
                'updated_at = ? WHERE emergency_auth_id = ?',
                (at, row['emergency_auth_id']))
            connection.execute(
                "UPDATE triage_permits SET status = 'revoked', "
                'revoked_reason = ?, updated_at = ? '
                "WHERE emergency_auth_id = ? AND status = 'issued'",
                (reason, at, row['emergency_auth_id']))
            connection.execute(
                "UPDATE emergency_requests SET status = 'cancelled', "
                'detail = ?, updated_at = ? '
                "WHERE emergency_auth_id = ? AND status = 'pending'",
                (_json({'revokedReason': reason}), at,
                 row['emergency_auth_id']))
            self._event(connection, 'emergency-authorization-revoked', at=at,
                        emergencyAuthId=row['emergency_auth_id'],
                        actor=actor, reason=reason)
            return {'revoked': True,
                    'emergencyAuthId': row['emergency_auth_id']}

    def issue_triage_permit(self, *, repo, issue, body, baseline_sha,
                            evidence_version, candidate, pass_record,
                            draft_digest, review_store_dir, verifier=None,
                            ttl_ms=emergency.PERMIT_TTL_MS, at=None):
        """Issue one one-shot auto-triage permit (self-healing.md §5.1).

        Requires the separate ``auto_triage`` grant on the active emergency
        authorization *and* the full scheduler_fault evidence chain — the
        trusted detector plus independently replayable structured evidence
        recomputed by ``scheduler_fault_admission`` — plus a persisted
        two-round review PASS re-verified from the ReviewSession store. The
        permit binds repo, issue, body digest, fault fingerprint, baseline,
        permission version and expiry; labels, titles and model output cannot
        mint one, and the ordinary planner never consumes it.
        """
        at = _at(at, self.clock)
        issue = _integer(issue, 'issue_required', minimum=1)
        body = _text(body, 'emergency_body_required')
        baseline_sha = _text(baseline_sha, 'emergency_baseline_required')
        evidence_version = _text(evidence_version,
                                 'emergency_evidence_version_required')
        draft_digest = _text(draft_digest, 'emergency_draft_digest_required')
        require(isinstance(candidate, dict), 'triage_candidate_required')
        require(isinstance(pass_record, dict), 'triage_review_pass_required')
        require(isinstance(review_store_dir, (str, Path)),
                'triage_review_store_required')
        ttl_ms = _integer(ttl_ms, 'emergency_permit_ttl_invalid',
                          minimum=1, maximum=emergency.PERMIT_TTL_MS)
        repo_id = emergency.trusted_repo(repo)
        require(repo_id is not None, 'emergency_repo_not_allowed', repo)
        admission = scheduler_fault.scheduler_fault_admission(
            candidate, verifier=verifier, evidence_version=evidence_version)
        require(admission.get('admitted') is True,
                'triage_admission_refused', admission.get('reasons'))
        fingerprint = admission.get('fingerprint')
        require(fingerprint, 'triage_fingerprint_missing')
        require(emergency.reproduction_baseline(candidate) == baseline_sha,
                'triage_baseline_mismatch',
                {'candidate': emergency.reproduction_baseline(candidate),
                 'permit': baseline_sha})
        review_reasons = scheduler_fault.verify_review_pass(
            review_store_dir, pass_record, draft_digest=draft_digest,
            evidence_version=evidence_version, baseline_sha=baseline_sha)
        require(not review_reasons, 'triage_review_invalid', review_reasons)
        digest = emergency.body_digest(body)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            ea_row = self._active_emergency_authorization(connection)
            require(ea_row is not None, 'emergency_authorization_missing')
            require(bool(ea_row['auto_triage']), 'auto_triage_not_authorized')
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            require(ea_row['auth_id'] == auth['auth_id']
                    and (ea_row['auth_version'] or None)
                    == (auth['version'] or None),
                    'emergency_auth_binding_stale')
            require(ea_row['github_repo'] == repo_id, 'triage_repo_mismatch')
            require(at < ea_row['deadline_at'],
                    'emergency_authorization_expired')
            duplicate = connection.execute(
                'SELECT permit_id FROM triage_permits WHERE repo = ? '
                'AND issue = ? AND fault_fingerprint = ? '
                "AND status = 'issued'",
                (repo_id, issue, fingerprint)).fetchone()
            require(duplicate is None, 'triage_permit_exists',
                    duplicate['permit_id'] if duplicate else None)
            expires_at = min(at + ttl_ms, ea_row['deadline_at'],
                             auth['deadline_at'])
            permission_version = emergency.permit_permission_version(
                ea_row['emergency_auth_id'], ea_row['version'],
                auth['version'])
            review_fingerprint = pass_record.get('reviewFingerprint')
            review_digest = pass_record.get('draftDigest') \
                or pass_record.get('reviewDigest')
            permit_id = 'tp-' + uuid.uuid4().hex
            connection.execute(
                '''INSERT INTO triage_permits(
                       permit_id, emergency_auth_id, repo, issue, body_digest,
                       fault_fingerprint, baseline_sha, permission_version,
                       review_fingerprint, review_digest, evidence_version,
                       issued_at, expires_at, status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued',
                           ?, ?)''',
                (permit_id, ea_row['emergency_auth_id'], repo_id, issue,
                 digest, fingerprint, baseline_sha, permission_version,
                 review_fingerprint if isinstance(review_fingerprint, str)
                 else None,
                 review_digest if isinstance(review_digest, str) else None,
                 evidence_version, at, expires_at, at, at))
            self._event(connection, 'triage-permit-issued', at=at,
                        permitId=permit_id, repo=repo_id, issue=issue,
                        faultFingerprint=fingerprint,
                        emergencyAuthId=ea_row['emergency_auth_id'])
            return _permit_row(connection.execute(
                'SELECT * FROM triage_permits WHERE permit_id = ?',
                (permit_id,)).fetchone())

    def triage_permits(self, *, repo=None, issue=None, status=None):
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_triage_permits(connection, at)
            sql = 'SELECT * FROM triage_permits'
            clauses, params = [], []
            if repo is not None:
                clauses.append('repo = ?')
                params.append(emergency.trusted_repo(repo) or repo)
            if issue is not None:
                clauses.append('issue = ?')
                params.append(_integer(issue, 'issue_required', minimum=1))
            if status is not None:
                clauses.append('status = ?')
                params.append(_text(status, 'triage_status_required'))
            if clauses:
                sql += ' WHERE ' + ' AND '.join(clauses)
            sql += ' ORDER BY rowid'
            return [_permit_row(row) for row in connection.execute(
                sql, params).fetchall()]

    def revoke_triage_permits(self, *, repo=None, issue=None, reason, at=None):
        """Revoke issued permits — manual rejection, edits, closure or an
        already-dispatched development all invalidate the one-shot grant."""
        at = _at(at, self.clock)
        reason = _text(reason, 'triage_revoke_reason_required')
        repo_id = None
        if repo is not None:
            repo_id = emergency.trusted_repo(repo)
            require(repo_id is not None, 'emergency_repo_not_allowed', repo)
        issue = None if issue is None else _integer(
            issue, 'issue_required', minimum=1)
        with self._transaction(write=True) as connection:
            sql = ("UPDATE triage_permits SET status = 'revoked', "
                   'revoked_reason = ?, updated_at = ? '
                   "WHERE status = 'issued'")
            params = [reason, at]
            if repo_id is not None:
                sql += ' AND repo = ?'
                params.append(repo_id)
            if issue is not None:
                sql += ' AND issue = ?'
                params.append(issue)
            cursor = connection.execute(sql, params)
            self._event(connection, 'triage-permits-revoked', at=at,
                        repo=repo_id, issue=issue, reason=reason,
                        count=cursor.rowcount)
            return {'revoked': cursor.rowcount}

    def record_emergency_request(self, *, event_key, domain, issue, issue_kind,
                                 fault_fingerprint, triage_permit_id, severity=0,
                                 declared_paths,
                                 ttl_ms=emergency.REQUEST_TTL_MS, detail=None,
                                 at=None):
        """Persist one emergency request bound to a live triage permit.

        One request per watchdog event (``event_key`` UNIQUE). The same fault
        fingerprint may never auto-dispatch twice: once a request for it was
        dispatched or escalated to manual, no further request is accepted —
        the channel cannot derive a next-layer rescue. The request only
        *points at* a scheduler-fault issue and can never reopen a blocked
        business issue.
        """
        at = _at(at, self.clock)
        event_key = _text(event_key, 'emergency_event_key_required')
        domain = _text(domain, 'emergency_domain_required')
        issue = _integer(issue, 'issue_required', minimum=1)
        require(issue_kind == emergency.ISSUE_KIND,
                'emergency_issue_kind_invalid', issue_kind)
        fingerprint = _text(fault_fingerprint,
                            'emergency_fingerprint_required')
        permit_id = _text(triage_permit_id, 'triage_permit_required')
        severity = _integer(severity, 'emergency_severity_invalid',
                            minimum=0, maximum=emergency.MAX_SEVERITY)
        require(isinstance(declared_paths, (list, tuple))
                and declared_paths, 'emergency_paths_required')
        paths = [emergency.normalize_repo_path(path)
                 for path in declared_paths]
        ttl_ms = _integer(ttl_ms, 'emergency_request_ttl_invalid',
                          minimum=1, maximum=emergency.REQUEST_TTL_MS)
        request_id = 'er-' + uuid.uuid4().hex
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            self._expire_emergency_requests(connection, at)
            permit = connection.execute(
                'SELECT * FROM triage_permits WHERE permit_id = ?',
                (permit_id,)).fetchone()
            require(permit is not None, 'triage_permit_missing', permit_id)
            require(permit['status'] == 'issued' and permit['expires_at'] > at,
                    'triage_permit_not_issued', permit['status'])
            require(permit['issue'] == issue
                    and permit['fault_fingerprint'] == fingerprint,
                    'triage_permit_mismatch')
            ea_row = connection.execute(
                'SELECT * FROM emergency_authorizations '
                'WHERE emergency_auth_id = ?',
                (permit['emergency_auth_id'],)).fetchone()
            require(ea_row is not None and ea_row['status'] == 'active'
                    and ea_row['deadline_at'] > at,
                    'emergency_authorization_missing')
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            require(ea_row['auth_id'] == auth['auth_id']
                    and (ea_row['auth_version'] or None)
                    == (auth['version'] or None),
                    'emergency_auth_binding_stale')
            require(permit['repo'] == ea_row['github_repo'],
                    'triage_repo_mismatch')
            existing = connection.execute(
                'SELECT request_id FROM emergency_requests '
                'WHERE event_key = ?', (event_key,)).fetchone()
            require(existing is None, 'emergency_event_exists',
                    existing['request_id'] if existing else None)
            prior = connection.execute(
                "SELECT request_id FROM emergency_requests "
                "WHERE fault_fingerprint = ? "
                "AND status IN ('dispatched', 'manual')",
                (fingerprint,)).fetchone()
            require(prior is None, 'emergency_recursion_refused',
                    prior['request_id'] if prior else None)
            pending = connection.execute(
                "SELECT request_id FROM emergency_requests "
                "WHERE fault_fingerprint = ? AND status = 'pending'",
                (fingerprint,)).fetchone()
            require(pending is None, 'emergency_duplicate',
                    pending['request_id'] if pending else None)
            task_key = lifecycle.task_key(
                auth['repo'], _load(auth['provider_identity']), issue)
            expires_at = min(at + ttl_ms, permit['expires_at'],
                             ea_row['deadline_at'], auth['deadline_at'])
            connection.execute(
                '''INSERT INTO emergency_requests(
                       request_id, event_key, domain, repo, issue, task_key,
                       fault_fingerprint, triage_permit_id,
                       emergency_auth_id, issue_kind, severity, status,
                       requested_at, expires_at, declared_paths, detail,
                       created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending',
                           ?, ?, ?, ?, ?, ?)''',
                (request_id, event_key, domain, permit['repo'], issue,
                 task_key, fingerprint, permit_id,
                 ea_row['emergency_auth_id'], emergency.ISSUE_KIND, severity,
                 at, expires_at, _json(paths),
                 None if detail is None else _json(detail), at, at))
            self._event(connection, 'emergency-request-recorded', at=at,
                        requestId=request_id, eventKey=event_key,
                        repo=permit['repo'], issue=issue,
                        faultFingerprint=fingerprint,
                        triagePermitId=permit_id, severity=severity)
            return _emergency_request_row(connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone())

    def emergency_requests(self, *, status=None):
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_emergency_requests(connection, at)
            sql = 'SELECT * FROM emergency_requests'
            params = []
            if status is not None:
                sql += ' WHERE status = ?'
                params.append(_text(status, 'emergency_status_required'))
            sql += ' ORDER BY requested_at, request_id'
            return [_emergency_request_row(row) for row in connection.execute(
                sql, params).fetchall()]

    def emergency_request(self, request_id):
        request_id = _text(request_id, 'emergency_request_required')
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_emergency_requests(connection, at)
            row = connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone()
            return _emergency_request_row(row) if row is not None else None

    def pending_emergency_request(self, *, at=None):
        """The next dispatchable emergency request, or ``None``.

        Write transaction so lapsed requests, permits and grants expire
        before selection; the independent executor picks by severity then
        waiting time without waiting for an ordinary tick (issue #569).
        """
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            self._expire_emergency_requests(connection, at)
            rows = [_emergency_request_row(row) for row in connection.execute(
                "SELECT * FROM emergency_requests WHERE status = 'pending' "
                'ORDER BY requested_at, request_id').fetchall()]
            return emergency.next_request(rows, at=at)

    def record_emergency_outcome(self, request_id, *, outcome, cost_ms=None,
                                 reason=None, at=None):
        """Close out an emergency request; failures escalate to manual.

        ``failed`` / ``timeout`` / ``overspend`` / ``unrecovered`` move a
        dispatched request to ``manual`` — the channel never derives a
        next-layer rescue. ``recovered`` resolves it, but is downgraded to
        manual when the recorded cost would exceed the grant's
        ``maxTotalCostMs`` budget. ``cancelled`` only applies while pending.
        """
        at = _at(at, self.clock)
        request_id = _text(request_id, 'emergency_request_required')
        require(outcome in emergency.EMERGENCY_OUTCOMES,
                'emergency_outcome_invalid', outcome)
        if cost_ms is not None:
            cost_ms = _integer(cost_ms, 'emergency_cost_invalid', minimum=0)
        with self._transaction(write=True) as connection:
            row = connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone()
            require(row is not None, 'emergency_request_missing', request_id)
            status = row['status']
            if status == 'pending' and outcome == 'cancelled':
                new_status = 'cancelled'
            elif status == 'dispatched':
                new_status = ('resolved' if outcome == 'recovered'
                              else 'manual')
            else:
                raise SchedulerError('emergency_outcome_invalid',
                                     {'status': status, 'outcome': outcome})
            ea_row = connection.execute(
                'SELECT * FROM emergency_authorizations '
                'WHERE emergency_auth_id = ?',
                (row['emergency_auth_id'],)).fetchone()
            budget = _load(ea_row['budget']) if ea_row is not None else None
            spent = (ea_row['cost_ms_used'] if ea_row is not None else 0) \
                + (cost_ms or 0)
            limit = (budget or {}).get('maxTotalCostMs')
            if outcome == 'overspend' or (new_status == 'resolved'
                                          and type(limit) is int
                                          and spent > limit):
                new_status = 'manual'
                reason = reason or 'budget_exceeded'
            per_dispatch = (budget or {}).get('maxCostMsPerDispatch')
            if (status == 'dispatched' and type(per_dispatch) is int
                    and cost_ms is not None and cost_ms > per_dispatch):
                # A single dispatch that overspends its own cap is an
                # overspend outcome: escalate to manual even when the
                # recovery itself is reported as successful.
                new_status = 'manual'
                reason = reason or 'dispatch_cost_exceeded'
            detail = _load(row['detail'])
            detail = {**(detail if isinstance(detail, dict) else {}),
                      'outcome': outcome, 'reason': reason}
            connection.execute(
                'UPDATE emergency_requests SET status = ?, cost_ms = ?, '
                'detail = ?, updated_at = ? WHERE request_id = ?',
                (new_status,
                 cost_ms if cost_ms is not None else row['cost_ms'],
                 _json(detail), at, request_id))
            if ea_row is not None and cost_ms:
                connection.execute(
                    'UPDATE emergency_authorizations SET cost_ms_used = '
                    'cost_ms_used + ?, updated_at = ? '
                    'WHERE emergency_auth_id = ?',
                    (cost_ms, at, ea_row['emergency_auth_id']))
            self._event(connection, 'emergency-outcome', at=at,
                        requestId=request_id, outcome=outcome,
                        status=new_status, costMs=cost_ms, reason=reason)
            return {'requestId': request_id, 'status': new_status,
                    'outcome': outcome}

    def _emergency_dispatch_refusal(self, *, request_id, issue,
                                    issue_evidence, at):
        """Durably refuse a request whose permit/issue/path checks already fail.

        Runs in its own committed transaction *before* ``reserve_emergency``'s
        dispatch transaction: a refusal raised inside that transaction would
        roll back with the error and leave the request pending forever. Only
        the determinate refusals are marked here — a dead permit, changed
        issue evidence, or an L0 path-guard failure. Everything else returns
        ``None`` and the dispatch transaction re-validates and raises its own
        error, which correctly leaves the request pending.
        """
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            self._expire_emergency_requests(connection, at)
            er = connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone()
            if er is None or er['status'] != 'pending' \
                    or er['expires_at'] <= at:
                return None
            ea_row = connection.execute(
                'SELECT * FROM emergency_authorizations '
                'WHERE emergency_auth_id = ?',
                (er['emergency_auth_id'],)).fetchone()
            if ea_row is None or ea_row['status'] != 'active' \
                    or ea_row['deadline_at'] <= at:
                return None
            auth = self._active_authorization(connection)
            if auth is None or ea_row['auth_id'] != auth['auth_id'] \
                    or (ea_row['auth_version'] or None) \
                    != (auth['version'] or None):
                return None
            permit = connection.execute(
                'SELECT * FROM triage_permits WHERE permit_id = ?',
                (er['triage_permit_id'],)).fetchone()

            def refuse(status, reason, *, revoke_permit=False):
                if revoke_permit and permit is not None:
                    connection.execute(
                        "UPDATE triage_permits SET status = 'revoked', "
                        'revoked_reason = ?, updated_at = ? '
                        'WHERE permit_id = ?',
                        (reason, at, permit['permit_id']))
                connection.execute(
                    'UPDATE emergency_requests SET status = ?, detail = ?, '
                    'updated_at = ? WHERE request_id = ?',
                    (status, _json({'refusedReason': reason}), at,
                     er['request_id']))
                self._event(connection, 'emergency-refused', at=at,
                            requestId=er['request_id'], reason=reason)

            if permit is None or permit['status'] != 'issued' \
                    or permit['expires_at'] <= at:
                refuse('refused', 'triage_permit_not_issued')
                return SchedulerError(
                    'triage_permit_not_issued',
                    permit['status'] if permit else None)
            if not (permit['emergency_auth_id']
                    == ea_row['emergency_auth_id']
                    and permit['repo'] == er['repo']
                    and permit['issue'] == issue
                    and permit['fault_fingerprint']
                    == er['fault_fingerprint']
                    and permit['permission_version']
                    == emergency.permit_permission_version(
                        ea_row['emergency_auth_id'], ea_row['version'],
                        auth['version'])):
                # A binding mismatch is not a refusal: the dispatch
                # transaction reports the precise mismatch error.
                return None
            if not _emergency_issue_ok(issue_evidence, permit, issue):
                refuse('refused', 'emergency_issue_state_invalid',
                       revoke_permit=True)
                return SchedulerError('emergency_issue_state_invalid')
            guard = emergency.guard_paths(
                _load(er['declared_paths']) or [],
                _load(ea_row['allowed_paths']))
            if not guard['ok']:
                sensitive = any(item.get('reason') == 'sensitive_path'
                                for item in guard['refused'])
                status = 'manual' if sensitive else 'refused'
                reason = ('emergency_sensitive_path' if sensitive
                          else 'emergency_path_refused')
                connection.execute(
                    'UPDATE emergency_requests SET status = ?, detail = ?, '
                    'updated_at = ? WHERE request_id = ?',
                    (status, _json({'pathGuard': guard}), at,
                     er['request_id']))
                self._event(connection, 'emergency-refused', at=at,
                            requestId=er['request_id'], reason=reason)
                return SchedulerError(reason, guard['refused'])
            return None

    def reserve_emergency(self, *, request_id, attempt_id, request, issue,
                          task_key, pool_id, runtime_id, issue_evidence,
                          retry_authorized=False, at=None, limits=None,
                          pool_snapshot=None,
                          max_age=DEFAULT_MAX_SNAPSHOT_AGE_MS):
        """Atomically dispatch one emergency request (issue #569).

        Shares ``reserve``'s transaction, unique claim, slot, generation and
        retry rules, but authorizes through the emergency grant: the normal
        authorization must still be active and match the version the grant
        bound. Before occupancy is claimed, the one-shot permit is consumed,
        the live issue evidence is re-verified, the L0 path guard runs on
        the declared fix scope, and every persisted breaker stop is honored —
        the first version has no global fuse exemption. A ``rescue_slot``
        grant may exceed only the pool concurrency limit, never the host
        total, and only inside the pool that already holds occupancy, so
        ``_parallel_constraint`` attribution is unchanged.
        """
        attempt_id = _text(attempt_id, 'attempt_id_required')
        request_id = _text(request_id, 'emergency_request_required')
        require(isinstance(request, dict), 'launch_request_required')
        require(type(retry_authorized) is bool, 'retry_authorization_invalid')
        issue = _integer(issue, 'issue_required', minimum=1)
        task_key = _text(task_key, 'task_key_required')
        require(lifecycle.TASK_KEY.fullmatch(task_key), 'invalid_task_key',
                task_key)
        pool_id = _text(pool_id, 'pool_id_required')
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        require(isinstance(issue_evidence, dict),
                'emergency_issue_evidence_required')
        # Emergency dispatch is single-mode only in this version.
        require(request.get('mentor') is None
                and request.get('launchMode') != 'mentored',
                'emergency_single_only')
        at = _at(at, self.clock)
        layer_state = recovery.layer_stop_state(
            self.state_dir, 'emergency_dispatch')
        if layer_state.get('stopped'):
            raise SchedulerError('layer_stopped', layer_state)
        refusal = self._emergency_dispatch_refusal(
            request_id=request_id, issue=issue, issue_evidence=issue_evidence,
            at=at)
        if refusal is not None:
            raise refusal
        repo = _text(request.get('repo'), 'launch_repo_required')
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            self._expire_emergency_requests(connection, at)
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            if at >= auth['deadline_at']:
                raise SchedulerError('authorization_expired',
                                     auth['deadline_at'])
            if auth['starts_used'] >= auth['max_starts']:
                raise SchedulerError('start_limit_reached',
                                     auth['starts_used'])
            require(auth['repo'] == repo, 'repo_not_authorized', repo)
            require(auth['runtime_id'] == runtime_id,
                    'runtime_identity_mismatch')
            require(request.get('authId', auth['auth_id']) == auth['auth_id']
                    and request.get('runtimeId') == auth['runtime_id']
                    and request.get('attemptId') == attempt_id
                    and request.get('poolId') == pool_id,
                    'request_identity_mismatch')
            require(not connection.execute(
                'SELECT 1 FROM attempts WHERE attempt_id = ?',
                (attempt_id,)).fetchone(), 'attempt_id_reused')
            authorized_identity = _load(auth['provider_identity'])
            require(request.get('providerIdentity') == authorized_identity,
                    'provider_identity_mismatch')
            require(request.get('issue', issue) == issue,
                    'issue_identity_mismatch')
            expected_task_key = lifecycle.task_key(
                auth['repo'], authorized_identity, issue)
            require(task_key == expected_task_key,
                    'task_key_identity_mismatch',
                    {'expected': expected_task_key, 'observed': task_key})
            er = connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone()
            require(er is not None, 'emergency_request_missing', request_id)
            ea_row = connection.execute(
                'SELECT * FROM emergency_authorizations '
                'WHERE emergency_auth_id = ?',
                (er['emergency_auth_id'],)).fetchone()
            require(ea_row is not None and ea_row['status'] == 'active'
                    and at < ea_row['deadline_at'],
                    'emergency_authorization_missing')
            require(ea_row['auth_id'] == auth['auth_id']
                    and (ea_row['auth_version'] or None)
                    == (auth['version'] or None),
                    'emergency_auth_binding_stale')
            require(er['status'] == 'pending',
                    'emergency_request_not_pending', er['status'])
            require(er['expires_at'] > at, 'emergency_request_expired',
                    er['expires_at'])
            require(er['attempt_id'] is None and er['dispatch_count'] == 0,
                    'emergency_already_dispatched')
            require(er['issue'] == issue, 'emergency_issue_mismatch')
            require(er['task_key'] in (None, expected_task_key),
                    'task_key_identity_mismatch')
            github = emergency.github_repo_identity(authorized_identity)
            require(github is not None and github == er['repo']
                    and github == ea_row['github_repo'],
                    'emergency_repo_mismatch')
            # Dispatch count and spent-cost ceilings are enforced bounds,
            # never opaque storage.
            require(ea_row['dispatches_used'] < ea_row['max_dispatches'],
                    'emergency_dispatch_limit')
            budget = _load(ea_row['budget']) or {}
            if budget.get('maxDispatches') is not None:
                require(ea_row['dispatches_used'] < budget['maxDispatches'],
                        'emergency_budget_exhausted')
            if budget.get('maxTotalCostMs') is not None:
                require(ea_row['cost_ms_used'] < budget['maxTotalCostMs'],
                        'emergency_budget_exhausted')
            permit = connection.execute(
                'SELECT * FROM triage_permits WHERE permit_id = ?',
                (er['triage_permit_id'],)).fetchone()

            def refuse_request(reason, *, revoke_permit=False):
                if revoke_permit and permit is not None:
                    connection.execute(
                        "UPDATE triage_permits SET status = 'revoked', "
                        'revoked_reason = ?, updated_at = ? '
                        'WHERE permit_id = ?',
                        (reason, at, permit['permit_id']))
                connection.execute(
                    'UPDATE emergency_requests SET status = ?, detail = ?, '
                    'updated_at = ? WHERE request_id = ?',
                    ('refused', _json({'refusedReason': reason}), at,
                     er['request_id']))

            if permit is None or permit['status'] != 'issued' \
                    or permit['expires_at'] <= at:
                refuse_request('triage_permit_not_issued')
                raise SchedulerError('triage_permit_not_issued',
                                     permit['status'] if permit else None)
            require(permit['emergency_auth_id'] == ea_row['emergency_auth_id']
                    and permit['repo'] == er['repo']
                    and permit['issue'] == issue
                    and permit['fault_fingerprint'] == er['fault_fingerprint'],
                    'triage_permit_mismatch')
            require(permit['permission_version']
                    == emergency.permit_permission_version(
                        ea_row['emergency_auth_id'], ea_row['version'],
                        auth['version']),
                    'triage_permit_binding_stale')
            # Live issue re-verification (self-healing.md §5.1): still open,
            # not manually rejected or closed, unchanged body and baseline,
            # and still the issue the registry binds to this fingerprint.
            if not _emergency_issue_ok(issue_evidence, permit, issue):
                refuse_request('emergency_issue_state_invalid',
                               revoke_permit=True)
                raise SchedulerError('emergency_issue_state_invalid')
            # L0 self-modification boundary on the declared fix scope:
            # sensitive paths escalate to manual, unlisted paths refuse.
            guard = emergency.guard_paths(
                _load(er['declared_paths']) or [],
                _load(ea_row['allowed_paths']))
            if not guard['ok']:
                sensitive = any(item.get('reason') == 'sensitive_path'
                                for item in guard['refused'])
                connection.execute(
                    'UPDATE emergency_requests SET status = ?, detail = ?, '
                    'updated_at = ? WHERE request_id = ?',
                    ('manual' if sensitive else 'refused',
                     _json({'pathGuard': guard}), at, er['request_id']))
                raise SchedulerError(
                    'emergency_sensitive_path' if sensitive
                    else 'emergency_path_refused', guard['refused'])
            # Circuit breakers: user_pause, consecutive_failures,
            # human_backlog, duplicate_start, unknown-outcome freezes and
            # every other persisted stop block emergency dispatch exactly
            # like an ordinary launch — no exemption in this version.
            stop = self._blocking_stop(connection, pool_id=pool_id, repo=repo,
                                       path=task_key)
            if stop is not None:
                raise SchedulerError('scheduler_paused', stop)
            # At most one emergency task per scheduling domain, and never a
            # second automatic dispatch for the same event.
            held_emergency = connection.execute(
                "SELECT COUNT(*) FROM attempts WHERE origin = 'emergency' "
                "AND (slot = 'held' OR reservation = 'held')"
            ).fetchone()[0]
            require(held_emergency == 0, 'emergency_domain_busy',
                    held_emergency)
            if 'autoEvolveCandidate' in request:
                explicit = request['autoEvolveCandidate']
                require(isinstance(explicit, dict)
                        and set(explicit) == planner.CANDIDATE_KEYS
                        and all(isinstance(v, str) and v.strip()
                                for v in explicit.values())
                        and all(explicit[k] == request.get(k)
                                for k in ('agent', 'profile', 'modelId',
                                          'poolId')),
                        'request_identity_mismatch')
            held = self._held_locked(connection)
            scope = _load(auth['scope'])
            capacity = occupancy.capacity(scope, held, limits,
                                          pool_id=pool_id)
            if capacity['reason'] == 'concurrency_full' \
                    and ea_row['rescue_slot']:
                # The rescue slot bypasses only the pool concurrency limit,
                # never the host total, and only inside the pool that
                # already holds occupancy — so _parallel_constraint sees
                # the same single pool and in_flight attribution holds.
                host_limit = (limits or {}).get('maxActive')
                external = (limits or {}).get('currentActive', 0)
                if (capacity['poolId'] == pool_id
                        and type(host_limit) in (int, float)
                        and len(held) + external < host_limit):
                    capacity['reason'] = None
                    capacity['rescueSlot'] = True
            require(not capacity['reason'], capacity['reason'], capacity)
            constraint = self._parallel_constraint(connection, held, pool_id)
            require(not held or (constraint is not None
                                 and pool_snapshot is not None),
                    'in_flight_unattributed', capacity)
            if pool_snapshot is not None:
                reasons = _window_reasons(
                    pool_snapshot, scope, at, max_age, pool_id=pool_id,
                    constraint=constraint)
                require(not reasons,
                        reasons[0]['code'] if reasons else None, reasons)
            used_slots = {row['slotNumber'] for row in held}
            slot_number = next(number for number in range(1, len(held) + 2)
                               if number not in used_slots)
            claim = connection.execute(
                "SELECT attempt_id FROM attempts WHERE task_key = ? "
                "AND claim IN ('held', 'manual') LIMIT 1",
                (task_key,)).fetchone()
            if claim is not None:
                raise SchedulerError('claim_held', claim['attempt_id'])
            pending_emergency = self._live_emergency_request_locked(
                connection, task_key, at)
            if pending_emergency is not None \
                    and pending_emergency['request_id'] != request_id:
                raise SchedulerError('emergency_request_pending',
                                     pending_emergency['request_id'])
            generation_row = connection.execute(
                'SELECT send_status FROM issue_generations WHERE task_key = ?',
                (task_key,)).fetchone()
            if (generation_row is not None
                    and generation_row['send_status'] in (
                        'reserved', 'started', 'pending_reconcile')):
                raise SchedulerError('reconcile_required',
                                     generation_row['send_status'])
            unversioned = connection.execute(
                'SELECT attempt_id FROM attempts WHERE task_key = ? '
                'AND generation IS NULL LIMIT 1', (task_key,)).fetchone()
            if unversioned is not None:
                raise SchedulerError('unversioned_attempt',
                                     unversioned['attempt_id'])
            terminal = self._latest_terminal_locked(connection, task_key)
            if (terminal is not None and not retry_authorized
                    and not terminal['allow_auto_retry']):
                raise SchedulerError('retry_not_allowed',
                                     terminal['attempt_id'])
            generation = connection.execute(
                'SELECT COALESCE(MAX(generation), 0) + 1 FROM attempts '
                'WHERE task_key = ?', (task_key,)).fetchone()[0]
            intent_digest = lifecycle.digest(lifecycle.canonical(request))
            connection.execute(
                '''INSERT INTO attempts(
                       attempt_id, auth_id, task_key, issue, repo, origin,
                       state, claim, slot, reservation, allow_auto_retry,
                       counted, refunded, ever_started, slot_number,
                       generation, pool_id, request, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, 'emergency', 'Reserved', 'held',
                           'held', 'held', NULL, 1, 0, 0, ?, ?, ?, ?, ?, ?)''',
                (attempt_id, auth['auth_id'], task_key, issue, repo,
                 slot_number, generation, pool_id, _json(request), at, at))
            if terminal is not None:
                evidence_digest = lifecycle.digest(lifecycle.canonical({
                    'attemptId': terminal['attempt_id'], 'state': terminal['state'],
                    'allowAutoRetry': terminal['allow_auto_retry'],
                    'updatedAt': terminal['updated_at']}))
                connection.execute(
                    '''INSERT INTO issue_retries(
                           retry_id, task_key, prev_attempt_id,
                           target_generation, authorization_id,
                           authorization_version, evidence_digest, status,
                           claimed_attempt_id, created_at, consumed_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, NULL)''',
                    ('retry:' + attempt_id, task_key, terminal['attempt_id'],
                     generation, auth['auth_id'], auth['version'],
                     evidence_digest, attempt_id, at))
            connection.execute(
                '''INSERT INTO issue_generations(
                       task_key, repo, issue, generation, current_attempt_id,
                       intent_digest, send_status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, NULL, ?, 'reserved', ?, ?)
                   ON CONFLICT(task_key) DO UPDATE SET
                       generation = excluded.generation,
                       intent_digest = excluded.intent_digest,
                       send_status = 'reserved',
                       updated_at = excluded.updated_at''',
                (task_key, repo, issue, generation, intent_digest, at, at))
            # One commit consumes the shared start quota *and* the emergency
            # dispatch count exactly once — a raced loser never reaches here.
            connection.execute(
                'UPDATE authorizations SET starts_used = starts_used + 1, '
                'updated_at = ? WHERE auth_id = ?', (at, auth['auth_id']))
            connection.execute(
                'UPDATE emergency_authorizations SET dispatches_used = '
                'dispatches_used + 1, updated_at = ? '
                'WHERE emergency_auth_id = ?',
                (at, ea_row['emergency_auth_id']))
            connection.execute(
                "UPDATE emergency_requests SET status = 'dispatched', "
                'task_key = ?, dispatched_at = ?, attempt_id = ?, '
                'dispatch_count = 1, updated_at = ? WHERE request_id = ?',
                (task_key, at, attempt_id, at, er['request_id']))
            connection.execute(
                "UPDATE triage_permits SET status = 'consumed', "
                'consumed_by = ?, updated_at = ? WHERE permit_id = ?',
                (er['request_id'], at, permit['permit_id']))
            self._event(connection, 'emergency-dispatched', at=at,
                        requestId=er['request_id'], attemptId=attempt_id,
                        taskKey=task_key, issue=issue, poolId=pool_id,
                        emergencyAuthId=ea_row['emergency_auth_id'],
                        rescueSlot=bool(ea_row['rescue_slot']))
            self._event(connection, 'reserved', attempt_id=attempt_id, at=at,
                        taskKey=task_key, issue=issue, poolId=pool_id,
                        authId=auth['auth_id'], origin='emergency')
            return {**_attempt_row(self._attempt_locked(connection, attempt_id)),
                    'emergency': {'requestId': er['request_id'],
                                  'eventKey': er['event_key'],
                                  'emergencyAuthId': ea_row['emergency_auth_id'],
                                  'rescueSlot': bool(ea_row['rescue_slot'])}}

    def emergency_tick(self, *, launch, runtime_id, recommended=None,
                       issue_evidence=None, limits=None, pool_snapshot=None,
                       max_age=DEFAULT_MAX_SNAPSHOT_AGE_MS, at=None,
                       attempt_id=None):
        """One independent emergency dispatch round (issue #569).

        The emergency executor's only entry point, independent of the
        ordinary refill ``tick``: it shares the same ``writer.lock`` lease —
        ``O_NOFOLLOW`` open plus ``LOCK_EX|LOCK_NB``, busy means
        ``writer_busy`` — so an emergency dispatch and a normal round can
        never overlap. Inside the lease it serializes select ->
        ``reserve_emergency`` -> ``start`` -> ``launch`` ->
        ``record_launch``/``_apply_outcome``. No SQLite transaction is held
        across the launch RPC: ``reserve_emergency`` commits the claim
        before ``launch`` runs, exactly like ``_round``. The request stays
        ``dispatched`` after this call; recording its outcome through
        ``record_emergency_outcome`` is the reconciler's later step, so an
        unknown or failed launch result can never re-dispatch — a dispatched
        request is never pending again and the fault fingerprint refuses
        recursion.

        ``recommended`` is the trusted policy's candidate for the scheduler
        fault issue (dict, or callable ``(request_row) -> dict``);
        ``issue_evidence`` is the freshly read live issue facts (dict or
        callable); ``pool_snapshot`` is the fresh quota snapshot for the
        candidate pool (dict or callable). ``limits`` mirrors ``reserve``'s
        concurrency limits. Everything is re-validated inside
        ``reserve_emergency``'s own transaction.
        """
        require(callable(launch), 'launch_adapter_required')
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        fd = os.open(self.directory / 'writer.lock',
                     os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return {'action': 'no_launch', 'reason': 'writer_busy'}
            round_started = self.clock()
            result = self._emergency_round(
                launch, runtime_id, recommended=recommended,
                issue_evidence=issue_evidence, limits=limits,
                pool_snapshot=pool_snapshot, max_age=max_age, at=at,
                attempt_id=attempt_id)
            round_finished = self.clock()
            result.setdefault('roundStartedAt', round_started)
            result['roundFinishedAt'] = round_finished
            result['roundDurationMs'] = round_finished - round_started
            return result
        finally:
            os.close(fd)

    def _emergency_round(self, launch, runtime_id, *, recommended,
                         issue_evidence, limits, pool_snapshot, max_age,
                         at, attempt_id):
        at = _at(at, self.clock)
        layer_state = recovery.layer_stop_state(
            self.state_dir, 'emergency_dispatch')
        if layer_state.get('stopped'):
            return {'action': 'no_launch', 'reason': 'layer_stopped',
                    'detail': layer_state, 'at': at}
        selected = self.pending_emergency_request(at=at)
        if selected is None:
            return {'action': 'no_launch', 'reason': 'no_emergency_request',
                    'at': at}
        auth = self.authorization()
        if auth is None:
            return {'action': 'no_launch', 'reason': 'authorization_missing',
                    'requestId': selected['requestId'], 'at': at}
        candidate = recommended(selected) if callable(recommended) \
            else recommended
        require(isinstance(candidate, dict), 'emergency_candidate_required')
        evidence = issue_evidence(selected) if callable(issue_evidence) \
            else issue_evidence
        require(isinstance(evidence, dict),
                'emergency_issue_evidence_required')
        snapshot = pool_snapshot(selected) if callable(pool_snapshot) \
            else pool_snapshot
        issue = selected['issue']
        candidate_attempt = attempt_id or uuid.uuid4().hex
        request = build_launch_request(auth, candidate, issue,
                                       candidate_attempt)
        try:
            reserved = self.reserve_emergency(
                request_id=selected['requestId'],
                attempt_id=candidate_attempt, request=request, issue=issue,
                task_key=selected['taskKey'] or request['taskKey'],
                pool_id=request.get('poolId'), runtime_id=runtime_id,
                issue_evidence=evidence, at=at, limits=limits,
                pool_snapshot=snapshot, max_age=max_age)
        except SchedulerError as error:
            return {'action': 'no_launch', 'reason': error.code,
                    'detail': error.detail, 'requestId': selected['requestId'],
                    'at': self.clock()}
        try:
            started = self.start(candidate_attempt, at=self.clock())
        except SchedulerError as error:
            # The launch was never sent: release the reservation like
            # ``_round`` and move the request to manual so the channel does
            # not wait forever on an outcome that can never arrive.
            aborted = self.abort_reservation(
                candidate_attempt, reason='start_refused_' + error.code,
                proof='launch_not_sent:' + error.code, allow_auto_retry=True,
                at=self.clock())
            self.record_emergency_outcome(
                selected['requestId'], outcome='failed',
                reason='start_refused_' + error.code, at=self.clock())
            return {'action': 'no_launch',
                    'reason': 'start_refused_' + error.code,
                    'detail': error.detail, 'attemptId': candidate_attempt,
                    'aborted': aborted, 'requestId': selected['requestId'],
                    'at': self.clock()}
        if started.get('duplicate'):
            return {'action': 'no_launch', 'reason': 'duplicate_start',
                    'attemptId': candidate_attempt,
                    'requestId': selected['requestId'], 'at': self.clock()}
        try:
            outcome = launch(request)
        except Exception as error:
            outcome = {'status': 'unknown', 'reason': 'launch_outcome_unknown',
                       'evidence': {'error': type(error).__name__}}
        try:
            normalized = normalize_launch_outcome(outcome)
        except SchedulerError:
            normalized = normalize_launch_outcome(None)
        self.record_launch(candidate_attempt, normalized, at=self.clock())
        final = self._apply_outcome(candidate_attempt, normalized,
                                    at=self.clock())
        return {'action': 'launched', 'reason': final['state'],
                'attemptId': candidate_attempt, 'state': final['state'],
                'refunded': final.get('refunded', False),
                'occupancy': final.get('occupancy'), 'launch': normalized,
                'requestId': selected['requestId'],
                'emergency': reserved.get('emergency'), 'at': self.clock()}

    # ------------------------------------------------------------- reads

    def attempts(self):
        with self._transaction() as connection:
            rows = connection.execute(
                'SELECT * FROM attempts ORDER BY rowid').fetchall()
            return [_attempt_row(row) for row in rows]

    def attempt(self, attempt_id):
        with self._transaction() as connection:
            row = connection.execute('SELECT * FROM attempts WHERE attempt_id = ?',
                                     (attempt_id,)).fetchone()
            return _attempt_row(row) if row is not None else None

    def issue_generation(self, task_key):
        """The authoritative generation pointer for one task (v3 stores)."""
        with self._transaction() as connection:
            try:
                row = connection.execute(
                    'SELECT * FROM issue_generations WHERE task_key = ?',
                    (task_key,)).fetchone()
            except sqlite3.OperationalError:
                return None
            return None if row is None else {
                'taskKey': row['task_key'], 'repo': row['repo'],
                'issue': row['issue'], 'generation': row['generation'],
                'currentAttemptId': row['current_attempt_id'],
                'intentDigest': row['intent_digest'],
                'sendStatus': row['send_status'],
                'createdAt': row['created_at'], 'updatedAt': row['updated_at'],
            }

    def issue_retries(self, task_key):
        """Retry licenses for one task; empty on pre-v3 stores."""
        with self._transaction() as connection:
            try:
                rows = connection.execute(
                    'SELECT * FROM issue_retries WHERE task_key = ? '
                    'ORDER BY created_at, retry_id', (task_key,)).fetchall()
            except sqlite3.OperationalError:
                return []
            return [{
                'retryId': row['retry_id'], 'taskKey': row['task_key'],
                'prevAttemptId': row['prev_attempt_id'],
                'targetGeneration': row['target_generation'],
                'authorizationId': row['authorization_id'],
                'authorizationVersion': row['authorization_version'],
                'evidenceDigest': row['evidence_digest'],
                'status': row['status'],
                'claimedAttemptId': row['claimed_attempt_id'],
                'createdAt': row['created_at'], 'consumedAt': row['consumed_at'],
            } for row in rows]

    def record_retry_evidence(self, attempt_id, *, workspace=None, process=None,
                              at=None):
        """Attach accepted retry proofs to a terminal attempt (issue #565).

        Only the shapes ``_retry_evidence_from`` accepts are recorded; anything
        else is refused rather than silently stored. proofs live beside the
        launch binding in ``worktree.retryEvidence`` so ``retry_gate`` can
        re-check them without re-observing the host.
        """
        attempt_id = _text(attempt_id, 'attempt_id_required')
        recorded = self._retry_evidence_from({'workspace': workspace,
                                              'process': process})
        require(recorded is not None, 'retry_evidence_invalid')
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            row = self._attempt_locked(connection, attempt_id)
            require(row['state'] in lifecycle.TERMINAL_STATES,
                    'retry_evidence_state_not_allowed', row['state'])
            worktree = _load(row['worktree']) or {}
            merged = dict(worktree.get('retryEvidence') or {})
            merged.update(recorded)
            worktree['retryEvidence'] = merged
            connection.execute(
                'UPDATE attempts SET worktree = ?, updated_at = ? '
                'WHERE attempt_id = ?', (_json(worktree), at, attempt_id))
            self._event(connection, 'retry-evidence', attempt_id=attempt_id,
                        at=at, evidence=recorded)
        return {'attemptId': attempt_id, 'evidence': merged}

    def retry_gate(self, task_key):
        """Read-only eligibility for a new generation on this task (issue #565).

        A new attempt may be reserved only when the latest attempt is terminal,
        its claim and occupancy are released, ``allowAutoRetry`` is set, the
        generation is not awaiting reconciliation, and — when the attempt
        actually started — recorded proof shows the process exited and the old
        workspace was archived or removed. Handle expiry, a missing workspace
        row, timeouts, cancel requests and file age are never accepted as
        proof; missing proofs return a ``workspace_undisposed`` /
        ``process_not_terminated`` verdict the caller may try to satisfy with
        fresh read-only observations.
        """
        task_key = _text(task_key, 'task_key_required')
        require(lifecycle.TASK_KEY.fullmatch(task_key), 'invalid_task_key',
                task_key)
        with self._transaction() as connection:
            try:
                version = connection.execute(
                    "SELECT value FROM meta WHERE key = 'schemaVersion'"
                ).fetchone()
            except sqlite3.OperationalError:
                version = None
            schema_current = (version is not None
                              and version['value'] == str(SCHEMA_VERSION))
            rows = connection.execute(
                'SELECT * FROM attempts WHERE task_key = ? ORDER BY rowid',
                (task_key,)).fetchall()
            try:
                gen = connection.execute(
                    'SELECT * FROM issue_generations WHERE task_key = ?',
                    (task_key,)).fetchone()
            except sqlite3.OperationalError:
                gen = None
        verdict = {'taskKey': task_key, 'allowed': True,
                   'reason': 'no_prior_attempt', 'generation': None,
                   'prevAttemptId': None, 'sendStatus': None}
        if gen is not None:
            verdict.update(generation=gen['generation'],
                           sendStatus=gen['send_status'],
                           prevAttemptId=gen['current_attempt_id'])
        if not rows:
            return verdict
        if not schema_current:
            # A store an older writer could still open cannot vouch for
            # generation pointers or single-use licenses: retry stays off
            # until the schema is current (issue #565).
            return {**verdict, 'allowed': False,
                    'reason': 'schema_not_current', 'state': None}
        latest = _attempt_row(rows[-1])
        verdict.update(prevAttemptId=latest['attemptId'],
                       state=latest['state'],
                       generation=latest.get('generation'))
        if latest.get('generation') is None:
            # Written by a pre-v3 writer that cannot honor licenses or
            # generation pointers: new-generation retry stays disabled.
            return {**verdict, 'allowed': False,
                    'reason': 'unversioned_attempt'}
        if latest['state'] not in lifecycle.TERMINAL_STATES:
            return {**verdict, 'allowed': False, 'reason': 'attempt_in_flight'}
        if gen is not None and gen['send_status'] == 'pending_reconcile':
            return {**verdict, 'allowed': False, 'reason': 'reconcile_required'}
        if latest['state'] == 'ManualTakeover':
            return {**verdict, 'allowed': False, 'reason': 'manual_takeover'}
        if latest.get('allowAutoRetry') is not True:
            return {**verdict, 'allowed': False, 'reason': 'retry_not_allowed'}
        gap = self._retry_evidence_gap(latest)
        if gap is not None:
            return {**verdict, 'allowed': False, 'reason': gap}
        return {**verdict, 'allowed': True, 'reason': 'eligible'}

    @staticmethod
    def _retry_evidence_gap(attempt):
        """The first missing isolation proof for a sent attempt, or None.

        Shared by ``retry_gate`` and the operator retry-authorization checks
        (issue #592) so approval and launch can never disagree about what
        counts as proof. Never-sent attempts need no disposition proof.
        """
        worktree = attempt.get('worktree') or {}
        sent = (bool(attempt.get('everStarted')) or bool(worktree.get('id'))
                or attempt.get('termination') == 'exited')
        if not sent:
            return None
        evidence = worktree.get('retryEvidence') or {}
        process = evidence.get('process') or {}
        if not (attempt.get('termination') == 'exited'
                or process.get('state') == 'exited'):
            return 'process_not_terminated'
        workspace = evidence.get('workspace') or {}
        if (workspace.get('disposition') not in ('archived', 'removed')
                or not str(workspace.get('proof') or '').strip()):
            return 'workspace_undisposed'
        return None

    def _retry_authorization_locked(self, connection, task_key, attempt_id=None):
        """Shared precheck for retry authorization (issue #592).

        Everything ``retry_gate`` demands except ``allowAutoRetry`` itself,
        plus the operator-approval contract: the latest attempt must be a
        ``Failed``/``Cancelled`` terminal with a released claim, no pending
        reconciliation, recorded isolation proofs for sent attempts, and —
        when ``attempt_id`` is given — an exact match with the displayed
        attempt so a stale approval can never land on a newer row.
        """
        verdict = {'taskKey': task_key, 'attemptId': None, 'state': None,
                   'generation': None, 'authorized': False,
                   'eligible': False, 'reason': 'no_prior_attempt'}
        rows = connection.execute(
            'SELECT * FROM attempts WHERE task_key = ? ORDER BY rowid',
            (task_key,)).fetchall()
        if not rows:
            return verdict
        try:
            version = connection.execute(
                "SELECT value FROM meta WHERE key = 'schemaVersion'"
            ).fetchone()
        except sqlite3.OperationalError:
            version = None
        if not (version is not None
                and version['value'] == str(SCHEMA_VERSION)):
            return {**verdict, 'reason': 'schema_not_current'}
        latest = _attempt_row(rows[-1])
        verdict.update(attemptId=latest['attemptId'], state=latest['state'],
                       generation=latest.get('generation'),
                       authorized=latest.get('allowAutoRetry') is True)
        if latest.get('generation') is None:
            return {**verdict, 'reason': 'unversioned_attempt'}
        if attempt_id is not None and attempt_id != latest['attemptId']:
            return {**verdict, 'reason': 'stale_attempt'}
        if latest['state'] not in lifecycle.TERMINAL_STATES:
            return {**verdict, 'reason': 'attempt_in_flight'}
        try:
            gen = connection.execute(
                'SELECT send_status FROM issue_generations WHERE task_key = ?',
                (task_key,)).fetchone()
        except sqlite3.OperationalError:
            gen = None
        if gen is not None and gen['send_status'] == 'pending_reconcile':
            return {**verdict, 'reason': 'reconcile_required'}
        if latest['state'] not in lifecycle.RETRY_AUTHORIZABLE_STATES:
            return {**verdict, 'reason': 'retry_state_not_allowed'}
        if latest['claim'] != 'released':
            return {**verdict, 'reason': 'claim_held'}
        gap = self._retry_evidence_gap(latest)
        if gap is not None:
            return {**verdict, 'reason': gap}
        return {**verdict, 'eligible': True, 'reason': None}

    def retry_authorization(self, task_key, *, attempt_id=None):
        """Read-only operator-approval verdict for one task (issue #592).

        ``eligible`` means a confirmed ``authorize_retry`` would succeed now;
        ``reason`` names the first blocking condition even before approval so
        the Center can show what is missing. ``authorized`` reports whether
        the latest terminal attempt already carries retry permission.
        """
        task_key = _text(task_key, 'task_key_required')
        require(lifecycle.TASK_KEY.fullmatch(task_key), 'invalid_task_key',
                task_key)
        if attempt_id is not None:
            attempt_id = _text(attempt_id, 'attempt_id_required')
        with self._transaction() as connection:
            return self._retry_authorization_locked(
                connection, task_key, attempt_id=attempt_id)

    def authorize_retry(self, task_key, *, attempt_id, reason, actor='operator',
                        at=None):
        """Approve exactly one new generation for a terminal attempt (#592).

        Flips ``allow_auto_retry`` on the latest ``Failed``/``Cancelled``
        attempt and records a ``retry-authorized`` audit event in the same
        commit. This is the only admission switch: ``retry_gate`` still
        demands the recorded isolation proofs, ``reserve`` still mints a
        single-use ``issue_retries`` license, and a repeated call against an
        already-authorized row is an idempotent duplicate.
        """
        task_key = _text(task_key, 'task_key_required')
        require(lifecycle.TASK_KEY.fullmatch(task_key), 'invalid_task_key',
                task_key)
        attempt_id = _text(attempt_id, 'attempt_id_required')
        reason = _text(reason, 'retry_reason_required')
        actor = _text(actor, 'retry_actor_required')
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            verdict = self._retry_authorization_locked(
                connection, task_key, attempt_id=attempt_id)
            # ``authorized`` is also set on early refusals (stale attempt,
            # in-flight, ...); only a fully eligible verdict may duplicate.
            if verdict['authorized'] and verdict['eligible']:
                return {**verdict, 'duplicate': True}
            require(verdict['eligible'], verdict['reason'] or 'retry_not_allowed',
                    verdict['attemptId'])
            connection.execute(
                'UPDATE attempts SET allow_auto_retry = 1, updated_at = ? '
                'WHERE attempt_id = ?', (at, verdict['attemptId']))
            self._event(connection, 'retry-authorized',
                        attempt_id=verdict['attemptId'], at=at,
                        taskKey=task_key, reason=reason, actor=actor)
            return {**verdict, 'authorized': True, 'duplicate': False}

    def retry_evidence_pending(self, limit=8, *, runtime_id=None):
        """Latest Failed/Cancelled attempts still missing retry proofs.

        ``runtime_id`` scopes the page *before* ``limit`` is applied, and a
        persisted cursor rotates the window across calls: a full page of rows
        whose proofs can never be observed cannot starve the tail (issue
        #592).
        """
        limit = _integer(limit, 'retry_probe_limit_invalid', minimum=1,
                         maximum=64)
        if runtime_id is not None:
            runtime_id = _text(runtime_id, 'runtime_id_required')
        with self._transaction(write=True) as connection:
            rows = connection.execute(
                '''SELECT a.*, a.rowid AS sweep_rowid FROM attempts a
                   JOIN (SELECT task_key, MAX(rowid) AS latest_rowid
                         FROM attempts GROUP BY task_key) latest
                     ON latest.task_key = a.task_key
                    AND latest.latest_rowid = a.rowid
                   WHERE a.state IN ('Failed', 'Cancelled')
                   ORDER BY a.rowid DESC''').fetchall()
            pending = []
            for row in rows:
                attempt = _attempt_row(row)
                gap = self._retry_evidence_gap(attempt)
                if gap is None:
                    continue
                request = attempt.get('request') or {}
                if (runtime_id is not None
                        and request.get('runtimeId') != runtime_id):
                    continue
                pending.append({'rowid': row['sweep_rowid'],
                                'taskKey': attempt['taskKey'],
                                'attemptId': attempt['attemptId'],
                                'state': attempt['state'], 'reason': gap,
                                'runtimeId': request.get('runtimeId')})
            cursor_row = connection.execute(
                "SELECT value FROM meta WHERE key = 'retryProbeCursor'"
            ).fetchone()
            cursor = (int(cursor_row['value'])
                      if cursor_row is not None else None)
            start = 0
            if cursor is not None:
                for index, item in enumerate(pending):
                    if item['rowid'] == cursor:
                        start = index + 1
                        break
            else:
                # First call anchors the ring at the newest row.
                start = 0
            page = (pending[start:] + pending[:start])[:limit]
            if page:
                connection.execute(
                    "INSERT OR REPLACE INTO meta(key, value) "
                    "VALUES ('retryProbeCursor', ?)",
                    (str(page[-1]['rowid']),))
            return [{key: item[key] for key in
                     ('taskKey', 'attemptId', 'state', 'reason', 'runtimeId')}
                    for item in page]

    # ------------------------------------------- candidate check cooldowns

    def candidate_check_states(self, repo, issues, *, at):
        """Cooldown/fairness view for this round's candidates (issue #566).

        Returns ``{issue: {'taskKey', 'cooled', 'waitedMs', 'skipCount',
        'category', 'reason'}}`` for every persisted row whose issue is still
        in the snapshot. A row whose stored ``evidence_digest`` no longer
        matches the fresh issue facts is refreshed in place with
        ``next_check_at = at`` — evidence change is the early-invalidation
        mechanism and never waits for the backoff to expire.
        """
        digests = {}
        for issue in issues or []:
            if isinstance(issue, dict) and type(issue.get('number')) is int:
                digests[issue['number']] = _issue_evidence_digest(issue)
        with self._transaction(write=True) as connection:
            try:
                rows = connection.execute(
                    'SELECT * FROM candidate_checks WHERE repo = ?',
                    (repo,)).fetchall()
            except sqlite3.OperationalError:
                return {}
            states = {}
            for row in rows:
                number = row['issue']
                fresh = digests.get(number)
                if fresh is None:
                    continue
                if row['evidence_digest'] != fresh:
                    connection.execute(
                        '''UPDATE candidate_checks SET evidence_digest = ?,
                               next_check_at = ?, updated_at = ?
                           WHERE task_key = ?''',
                        (fresh, at, at, row['task_key']))
                    row = {**dict(row), 'evidence_digest': fresh,
                           'next_check_at': at}
                states[number] = {
                    'taskKey': row['task_key'],
                    'cooled': row['next_check_at'] > at,
                    'waitedMs': max(0, at - row['first_blocked_at']),
                    'skipCount': row['skip_count'],
                    'category': row['category'],
                    'reason': row['reason'],
                }
            return states

    def record_candidate_check(self, *, repo, issue, task_key, category,
                               reason, next_check_at, evidence_digest, at):
        """Upsert one per-issue skip record; ``skip_count`` feeds fairness."""
        with self._transaction(write=True) as connection:
            row = connection.execute(
                'SELECT skip_count, first_blocked_at FROM candidate_checks'
                ' WHERE task_key = ?', (task_key,)).fetchone()
            skip_count = (row['skip_count'] + 1) if row is not None else 1
            first_blocked = (row['first_blocked_at']
                             if row is not None else at)
            connection.execute(
                '''INSERT INTO candidate_checks(
                       task_key, repo, issue, category, reason, next_check_at,
                       skip_count, first_blocked_at, evidence_digest, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(task_key) DO UPDATE SET
                       repo = excluded.repo,
                       issue = excluded.issue,
                       category = excluded.category,
                       reason = excluded.reason,
                       next_check_at = excluded.next_check_at,
                       skip_count = excluded.skip_count,
                       first_blocked_at = excluded.first_blocked_at,
                       evidence_digest = excluded.evidence_digest,
                       updated_at = excluded.updated_at''',
                (task_key, repo, issue, category, reason, next_check_at,
                 skip_count, first_blocked, evidence_digest, at))

    def clear_candidate_check(self, task_key):
        """Drop the skip record once the issue owns an attempt again."""
        with self._transaction(write=True) as connection:
            connection.execute(
                'DELETE FROM candidate_checks WHERE task_key = ?', (task_key,))

    def _unknown_freeze_scope(self, connection, *, code, task_key, repo):
        """Blast radius for an unknown-result failure (issue #566).

        Identity or shared-storage anomalies always freeze the whole domain.
        A single-task freeze is allowed only when the uncertain occupancy is
        provably bound to this one ``task_key``: it holds a send-uncertain
        attempt and no *other* task does — every other task's state is then
        independently known. Anything less freezes the repo domain.
        """
        if code in _IDENTITY_OR_STORAGE_CODES:
            return 'global', ''
        placeholders = ','.join('?' for _ in _UNCERTAIN_STATES)
        mine = connection.execute(
            'SELECT 1 FROM attempts WHERE task_key = ? AND state IN (%s)'
            ' LIMIT 1' % placeholders,
            (task_key, *_UNCERTAIN_STATES)).fetchone()
        others = connection.execute(
            'SELECT DISTINCT task_key FROM attempts'
            ' WHERE state IN (%s) AND task_key != ?' % placeholders,
            (*_UNCERTAIN_STATES, task_key)).fetchall()
        if mine is not None and not others:
            return 'path', task_key
        return 'repo', repo

    def freeze_unknown_outcome(self, *, code, task_key, repo, reason, at):
        """Persist the conservative unknown-result freeze and return the stop."""
        with self._transaction(write=True) as connection:
            scope, target = self._unknown_freeze_scope(
                connection, code=code, task_key=task_key, repo=repo)
            return self._pause_locked(
                connection, scope=scope, target=target,
                code=UNKNOWN_RESULT_STOP_CODE,
                reason=reason or code,
                evidence={'failureCode': code, 'taskKey': task_key}, at=at)

    def events(self):
        with self._transaction() as connection:
            rows = connection.execute('SELECT * FROM events ORDER BY seq').fetchall()
            return [{'seq': row['seq'], 'at': row['at'], 'kind': row['kind'],
                     'attemptId': row['attempt_id'], 'detail': _load(row['detail'])}
                    for row in rows]

    def status(self):
        with self._transaction() as connection:
            version = connection.execute(
                "SELECT value FROM meta WHERE key = 'schemaVersion'").fetchone()
            require(version and version['value'] in ('1', '2', '3', str(SCHEMA_VERSION)),
                    'scheduler_schema_unsupported')
            auth = self._active_authorization(connection)
            attempts = [_attempt_row(row) for row in connection.execute(
                'SELECT * FROM attempts ORDER BY rowid').fetchall()]
            stops = [_stop_row(row) for row in connection.execute(
                'SELECT * FROM stops WHERE active = 1 ORDER BY stop_id').fetchall()]
            emergency_auth = self._active_emergency_authorization(connection)
            emergency_counts = {
                row['status']: row['n'] for row in connection.execute(
                    'SELECT status, COUNT(*) AS n FROM emergency_requests '
                    'GROUP BY status')}
            return {
                'schemaVersion': int(version['value']),
                'store': str(self.path),
                'authorization': _authorization_row(auth) if auth is not None else None,
                'attempts': attempts,
                'stops': stops,
                'occupancy': {
                    'activeClaims': sum(row['claim'] in ('held', 'manual') for row in attempts),
                    'heldSlots': sum(row['slot'] == 'held' for row in attempts),
                    'heldReservations': sum(row['reservation'] == 'held'
                                            for row in attempts),
                },
                'concurrency': occupancy.capacity(
                    _load(auth['scope']) if auth is not None else None,
                    occupancy.held_attempts(attempts)),
                'counts': {
                    'attempts': len(attempts),
                    'terminal': sum(row['state'] in lifecycle.TERMINAL_STATES
                                    for row in attempts),
                },
                'emergency': {
                    'authorization': (_emergency_auth_row(emergency_auth)
                                      if emergency_auth is not None else None),
                    'requests': emergency_counts,
                },
            }


def dependency_states_path(state_dir):
    return Path(state_dir) / DEPENDENCY_STATES_CACHE_NAME


def _empty_dependency_cache():
    return {'schemaVersion': DEPENDENCY_STATES_SCHEMA_VERSION, 'repos': {}}


def load_dependency_states_cache(state_dir):
    """Load the persisted dependency-states cache; corrupt or missing degrades to empty."""
    if not state_dir:
        return _empty_dependency_cache()
    root = Path(state_dir)
    if root.is_symlink() or not root.is_dir():
        return _empty_dependency_cache()
    path = dependency_states_path(root)
    if path.is_symlink() or not path.is_file():
        return _empty_dependency_cache()
    try:
        value = json.loads(path.read_text())
    except (OSError, ValueError, TypeError, RecursionError):
        return _empty_dependency_cache()
    if (not isinstance(value, dict)
            or value.get('schemaVersion') != DEPENDENCY_STATES_SCHEMA_VERSION
            or not isinstance(value.get('repos'), dict)):
        return _empty_dependency_cache()
    return value


def save_dependency_states_cache(state_dir, document):
    """Atomically persist the dependency-states cache inside the private state dir."""
    root = Path(state_dir)
    require(not root.is_symlink() and root.is_dir(), 'state_dir_missing', str(root))
    path = dependency_states_path(root)
    require(not path.is_symlink(), 'scheduler_symlink_refused', str(path))
    temporary = root / ('.%s.%s.%s.tmp' % (path.name, os.getpid(), os.urandom(8).hex()))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(json.dumps(document, ensure_ascii=False, indent=2,
                                    sort_keys=True) + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            temporary.unlink()
        except OSError:
            pass
        raise
    _fsync_dir(root)


def _merge_dependency_observations(entries, observations, at=None):
    """Merge validated observations into ``entries`` in place; returns changed."""
    changed = False
    for item in observations or ():
        if not isinstance(item, dict):
            continue
        issue = item.get('issue')
        state = item.get('state')
        source = item.get('source')
        observed_at = item.get('observedAt', at)
        if (type(issue) is not int or issue < 1
                or not isinstance(state, str) or not state.strip()
                or not isinstance(source, str) or source not in TRUSTED_DEPENDENCY_SOURCES
                or type(observed_at) is not int or observed_at < 0):
            continue
        lowered = state.strip().casefold()
        if lowered not in DEPENDENCY_STATE_VALUES:
            continue
        key = str(issue)
        previous = entries.get(key)
        if isinstance(previous, dict):
            prev_at = previous.get('observedAt')
            prev_state = previous.get('state')
            if type(prev_at) is int and prev_at > observed_at:
                continue
            if (lowered == 'unknown' and isinstance(prev_state, str)
                    and prev_state in DEPENDENCY_STATE_VALUES and prev_state != 'unknown'):
                continue
        record = {'state': lowered, 'source': source, 'observedAt': observed_at}
        detail = item.get('detail')
        if isinstance(detail, str) and detail.strip():
            record['detail'] = detail.strip()
        if entries.get(key) != record:
            entries[key] = record
            changed = True
    return changed


def record_dependency_states(state_dir, repo, observations, *, at=None):
    """Append/merge provable dependency-state observations for ``repo``."""
    if not state_dir or not (isinstance(repo, str) and repo.strip()):
        return {}
    document = load_dependency_states_cache(state_dir)
    repos = document.setdefault('repos', {})
    existing_repo = repos.get(repo)
    entries = dict(existing_repo) if isinstance(existing_repo, dict) else {}
    if _merge_dependency_observations(entries, observations, at=at):
        repos[repo] = entries
        save_dependency_states_cache(state_dir, document)
    return entries


def _read_dependency_entries(entries, now, *, max_age_ms):
    """Filter raw cache entries to unexpired, trusted ``{issue: state}``."""
    result = {}
    for key, entry in entries.items():
        if not isinstance(entry, dict):
            continue
        try:
            number = int(key)
        except (TypeError, ValueError):
            continue
        if number < 1:
            continue
        state = entry.get('state')
        source = entry.get('source')
        observed_at = entry.get('observedAt')
        if (not isinstance(state, str) or not state.strip()
                or not isinstance(source, str) or source not in TRUSTED_DEPENDENCY_SOURCES
                or type(observed_at) is not int or observed_at < 0):
            continue
        lowered = state.strip().casefold()
        if lowered not in DEPENDENCY_STATE_VALUES or lowered == 'unknown':
            continue
        if observed_at > now + CLOCK_SKEW_MS:
            continue
        if max_age_ms is not None and now - observed_at > max_age_ms:
            continue
        result[str(number)] = lowered
    return result


def read_dependency_states(state_dir, repo, *, now, max_age_ms=DEPENDENCY_CACHE_TTL_MS):
    """Return unexpired, trusted ``{issue_str: state}`` observations for ``repo``."""
    if not (isinstance(repo, str) and repo.strip()) or type(now) is not int or now < 0:
        return {}
    document = load_dependency_states_cache(state_dir)
    entries = document.get('repos', {}).get(repo)
    if not isinstance(entries, dict):
        return {}
    return _read_dependency_entries(entries, now, max_age_ms=max_age_ms)


def dependency_terminal_observations(state_dir, repo):
    """Provable terminal issue states from this state dir's local ledger.

    Only an ``Accepted`` attempt whose merge evidence records ``merged``
    counts: review acceptance alone is not proof the issue closed, and an
    explicitly unmerged record is not either. The observation time is the
    merge event's own timestamp, so the usual cache TTL still applies, and
    a corrupt or unrelated task directory never blocks the scan — missing
    evidence simply stays unverified.
    """
    observations = []
    if not (isinstance(repo, str) and repo.strip()):
        return observations
    root = Path(state_dir)
    tasks_root = root / 'ledger' / 'tasks'
    if tasks_root.is_symlink() or not tasks_root.is_dir():
        return observations
    try:
        task_dirs = sorted(tasks_root.iterdir())
    except OSError:
        return observations
    for task_dir in task_dirs:
        if (not task_dir.is_dir() or task_dir.is_symlink()
                or not lifecycle.TASK_KEY.fullmatch(task_dir.name)):
            continue
        task_file = task_dir / 'task.json'
        if task_file.is_symlink() or not task_file.is_file():
            continue
        try:
            task = json.loads(task_file.read_bytes())
        except (OSError, ValueError, TypeError, RecursionError):
            continue
        if not isinstance(task, dict) or task.get('repo') != repo:
            continue
        issue = task.get('issue')
        if type(issue) is not int or issue < 1:
            continue
        try:
            attempts = lifecycle.read_attempts(root, task_dir.name)
        except Exception:
            # Ledger bytes are untrusted: folding a semantically malformed
            # event can raise shape errors (e.g. AttributeError on a list
            # quota window) beyond the parse/validation tuple. One bad task
            # must never abort the whole cold-start scan.
            continue
        latest = None
        for attempt in attempts:
            if attempt.get('state') != 'Accepted':
                continue
            merge = (attempt.get('evidence') or {}).get('merge') or {}
            summary = merge.get('summary')
            observed_at = merge.get('at')
            if (not isinstance(summary, dict) or summary.get('merged') is not True
                    or type(observed_at) is not int or observed_at < 0):
                continue
            if latest is None or observed_at > latest['observedAt']:
                latest = {'issue': issue, 'state': 'merged',
                          'source': 'ledger_merge', 'observedAt': observed_at,
                          'detail': attempt.get('attemptId')}
        # Issue #623: task-level delivery records prove merges the attempt
        # ledger cannot (Failed tasks recovered by manual merge). Only the
        # latest attempt's generation counts — an older generation's merged
        # record must not mark a newer, still-running generation delivered.
        latest_attempt_id = attempts[-1].get('attemptId') if attempts else None
        try:
            records = (lifecycle.status(root, task_dir.name) or {}).get('records') or []
        except Exception:
            records = []
        for record in records:
            if (record.get('recordType') != 'delivery'
                    or record.get('merged') is not True
                    or record.get('sourceAttemptId') not in (None, latest_attempt_id)):
                continue
            observed_at = record.get('at')
            if type(observed_at) is not int or observed_at < 0:
                continue
            if latest is None or observed_at > latest['observedAt']:
                latest = {'issue': issue, 'state': 'merged',
                          'source': 'ledger_task_delivery',
                          'observedAt': observed_at,
                          'detail': record.get('commit') or task_dir.name}
        if latest is not None:
            observations.append(latest)
    return observations


def backfill_dependency_states(state_dir, repo, *, now=None):
    """Seed the dependency-state cache once per repo from local evidence.

    Cold start: the first read for a repo scans ``<state-dir>/ledger`` for
    ``Accepted`` attempts with proven merge records and merges them through
    the same trusted-source rules as live observations, then records a
    ``backfill`` marker so later reads do not rescan. Existing entries are
    never rolled back — an observation only lands when its own
    ``observedAt`` is not older than what the cache already holds, so a
    live ``open`` always wins over stale local history. When the scan finds
    no provable evidence and no cache file exists yet, nothing is written:
    read-only callers keep a clean state dir, and evidence that lands later
    can still seed the cache on the next read.
    """
    if not state_dir or not (isinstance(repo, str) and repo.strip()):
        return {}
    root = Path(state_dir)
    if root.is_symlink() or not root.is_dir():
        return {}
    moment = _at(now, lifecycle.now_ms)
    path = dependency_states_path(root)
    existed = not path.is_symlink() and path.is_file()
    document = load_dependency_states_cache(root)
    backfill = document.get('backfill')
    if not isinstance(backfill, dict):
        backfill = {}
        document['backfill'] = backfill
    if repo in backfill:
        entries = document.get('repos', {}).get(repo)
        return dict(entries) if isinstance(entries, dict) else {}
    observations = dependency_terminal_observations(root, repo)
    repos = document.setdefault('repos', {})
    existing_repo = repos.get(repo)
    entries = dict(existing_repo) if isinstance(existing_repo, dict) else {}
    changed = _merge_dependency_observations(entries, observations, at=moment)
    if changed:
        repos[repo] = entries
    if not changed and not existed:
        return entries
    backfill[repo] = moment
    save_dependency_states_cache(root, document)
    return entries


def seeded_dependency_states(state_dir, repo, *, now,
                             max_age_ms=DEPENDENCY_CACHE_TTL_MS, persist=True):
    """Read dependency states after the one-time local-evidence cold start.

    ``persist=True`` (tick/execute paths) writes the seeded cache and its
    per-repo marker. ``persist=False`` (read-only previews) merges the same
    local evidence in memory without touching ``dependency-states.json``:
    the answer is identical, only the cache file stays untouched.
    """
    if persist:
        backfill_dependency_states(state_dir, repo, now=now)
        return read_dependency_states(state_dir, repo, now=now,
                                      max_age_ms=max_age_ms)
    if not (isinstance(repo, str) and repo.strip()) or type(now) is not int or now < 0:
        return {}
    root = Path(state_dir)
    if root.is_symlink() or not root.is_dir():
        return {}
    document = load_dependency_states_cache(root)
    backfill = document.get('backfill')
    if isinstance(backfill, dict) and repo in backfill:
        entries = document.get('repos', {}).get(repo)
        if isinstance(entries, dict):
            return _read_dependency_entries(entries, now, max_age_ms=max_age_ms)
        return {}
    entries = document.get('repos', {}).get(repo)
    merged = dict(entries) if isinstance(entries, dict) else {}
    _merge_dependency_observations(
        merged, dependency_terminal_observations(root, repo))
    return _read_dependency_entries(merged, now, max_age_ms=max_age_ms)


def plan_dependency_states(cached_states, issues):
    """Cached dependency states safe to inject into a plan snapshot.

    Issue #534: entries for issues visible as ``open`` in the snapshot are
    dropped (the snapshot itself is the fresher observation), and every
    surviving entry names an issue absent from the open listing — so a
    cached ``open`` there is unverifiable residue of the 7-day TTL and must
    not be injected as authoritative. It falls back to
    ``dependency_unverified`` (or the fresh ``dependencyStates`` the collect
    round verified via ``github.workItem``) instead of reporting
    ``dependency_open`` until expiry. Resolved states keep their long TTL.
    """
    if not isinstance(cached_states, dict) or not cached_states:
        return {}
    merged = dict(cached_states)
    for item in issues or []:
        if (isinstance(item, dict) and type(item.get('number')) is int
                and isinstance(item.get('state'), str)
                and item['state'].casefold() == 'open'):
            merged.pop(str(item['number']), None)
    return {key: state for key, state in merged.items()
            if state in planner.RESOLVED_DEPENDENCY_STATES}


def merge_dependency_states(auth_states, cached_states):
    """Merge dependency states: authorization explicit > scheduler cache > unknown."""
    if auth_states is not None and not isinstance(auth_states, dict):
        return auth_states
    merged = {}
    if isinstance(cached_states, dict):
        for key, state in cached_states.items():
            try:
                number = int(key)
            except (TypeError, ValueError):
                continue
            if number > 0 and isinstance(state, str) and state.strip():
                lowered = state.strip().casefold()
                if lowered in DEPENDENCY_STATE_VALUES and lowered != 'unknown':
                    merged[str(number)] = lowered
    if isinstance(auth_states, dict):
        for key, state in auth_states.items():
            try:
                canonical_key = str(int(key))
            except (TypeError, ValueError):
                canonical_key = key
            merged[canonical_key] = state
    return merged


def extract_snapshot_dependency_observations(snapshot, *, at=None):
    """Extract provable issue-state observations from a frozen plan snapshot."""
    if not isinstance(snapshot, dict):
        return []
    observed_at = at if type(at) is int and at >= 0 else snapshot.get('at')
    if type(observed_at) is not int or observed_at < 0:
        return []
    observations = []
    open_issues = set()
    for issue in snapshot.get('issues') or []:
        if not isinstance(issue, dict):
            continue
        number = issue.get('number')
        state = issue.get('state')
        if type(number) is not int or number < 1 or not isinstance(state, str):
            continue
        lowered = state.strip().casefold()
        if lowered not in ('open', 'closed'):
            continue
        if lowered == 'open':
            open_issues.add(number)
        observations.append({
            'issue': number, 'state': lowered,
            'source': 'snapshot_issue', 'observedAt': observed_at,
        })
    for pr in snapshot.get('pullRequests') or []:
        if not isinstance(pr, dict):
            continue
        state = pr.get('state')
        if not isinstance(state, str) or state.strip().casefold() != 'merged':
            continue
        pr_number = pr.get('number')
        detail = 'pr#%d' % pr_number if type(pr_number) is int and pr_number > 0 else None
        for issue_number in pr.get('linkedIssues') or []:
            if type(issue_number) is not int or issue_number < 1 or issue_number in open_issues:
                continue
            observations.append({
                'issue': issue_number, 'state': 'merged',
                'source': 'snapshot_timeline_pr', 'observedAt': observed_at,
                **({'detail': detail} if detail else {}),
            })
    return observations


def authorization_policy(snapshot_auth, attempt_rows, *, repo,
                        retry_authorized=False):
    """Combine authorization exclusions with attempt-derived issue exclusions."""
    latest = {row['issue']: row for row in attempt_rows if row['repo'] == repo}
    excluded = set(snapshot_auth.get('excludeIssues', []))
    excluded.update(number for number, row in latest.items()
                    if row['claim'] != 'released' or
                    not (row['allowAutoRetry'] or retry_authorized))
    return {**snapshot_auth, 'excludeIssues': sorted(excluded)}


# ---------------------------------------------------------------- row shapes

def _authorization_row(row):
    return {
        'authId': row['auth_id'], 'version': row['version'], 'source': row['source'],
        'repo': row['repo'], 'providerIdentity': _load(row['provider_identity']),
        'runtimeId': row['runtime_id'],
        'launchMode': row['launch_mode'], 'writeScope': row['write_scope'],
        'budget': _load(row['budget']), 'grantedAt': row['granted_at'],
        'deadlineAt': row['deadline_at'], 'maxStarts': row['max_starts'],
        'startsUsed': row['starts_used'], 'status': row['status'],
        'scope': _load(row['scope']),
    }


def _stop_row(row):
    return {
        'stopId': row['stop_id'], 'scope': row['scope'], 'target': row['target'],
        'code': row['code'], 'reason': row['reason'], 'evidence': _load(row['evidence']),
        'recoveryBasis': row['recovery_basis'], 'active': bool(row['active']),
        'triggeredAt': row['triggered_at'], 'clearedAt': row['cleared_at'],
        'clearedBy': row['cleared_by'], 'clearReason': row['clear_reason'],
        'clearEvidence': _load(row['clear_evidence']),
    }


def _attempt_row(row):
    return {
        'attemptId': row['attempt_id'], 'authId': row['auth_id'],
        'taskKey': row['task_key'], 'issue': row['issue'], 'repo': row['repo'],
        'origin': row['origin'], 'state': row['state'], 'claim': row['claim'],
        'slot': row['slot'], 'reservation': row['reservation'],
        'slotNumber': row['slot_number'] if 'slot_number' in row.keys() else None,
        'generation': row['generation'] if 'generation' in row.keys() else None,
        'allowAutoRetry': (None if row['allow_auto_retry'] is None
                           else bool(row['allow_auto_retry'])),
        'counted': bool(row['counted']), 'refunded': bool(row['refunded']),
        'everStarted': bool(row['ever_started']), 'termination': row['termination'],
        'identityStatus': row['identity_status'], 'launchReason': row['launch_reason'],
        'lastReason': row['last_reason'], 'poolId': row['pool_id'],
        'worktree': _load(row['worktree']),
        'request': _load(row['request']), 'createdAt': row['created_at'],
        'updatedAt': row['updated_at'],
    }


def _emergency_auth_row(row):
    return {
        'emergencyAuthId': row['emergency_auth_id'],
        'version': row['version'],
        'authId': row['auth_id'], 'authVersion': row['auth_version'],
        'githubRepo': row['github_repo'],
        'allowedPaths': _load(row['allowed_paths']),
        'autoTriage': bool(row['auto_triage']),
        'rescueSlot': bool(row['rescue_slot']),
        'deadlineAt': row['deadline_at'],
        'maxDispatches': row['max_dispatches'],
        'dispatchesUsed': row['dispatches_used'],
        'budget': _load(row['budget']),
        'costMsUsed': row['cost_ms_used'], 'status': row['status'],
        'actor': row['actor'], 'reason': row['reason'],
        'createdAt': row['created_at'], 'updatedAt': row['updated_at'],
    }


def _permit_row(row):
    return {
        'permitId': row['permit_id'],
        'emergencyAuthId': row['emergency_auth_id'],
        'repo': row['repo'], 'issue': row['issue'],
        'bodyDigest': row['body_digest'],
        'faultFingerprint': row['fault_fingerprint'],
        'baselineSha': row['baseline_sha'],
        'permissionVersion': row['permission_version'],
        'reviewFingerprint': row['review_fingerprint'],
        'reviewDigest': row['review_digest'],
        'evidenceVersion': row['evidence_version'],
        'issuedAt': row['issued_at'], 'expiresAt': row['expires_at'],
        'status': row['status'], 'consumedBy': row['consumed_by'],
        'revokedReason': row['revoked_reason'],
        'createdAt': row['created_at'], 'updatedAt': row['updated_at'],
    }


def _emergency_request_row(row):
    return {
        'requestId': row['request_id'], 'eventKey': row['event_key'],
        'domain': row['domain'], 'repo': row['repo'], 'issue': row['issue'],
        'taskKey': row['task_key'],
        'faultFingerprint': row['fault_fingerprint'],
        'triagePermitId': row['triage_permit_id'],
        'emergencyAuthId': row['emergency_auth_id'],
        'issueKind': row['issue_kind'], 'severity': row['severity'],
        'status': row['status'], 'requestedAt': row['requested_at'],
        'expiresAt': row['expires_at'], 'dispatchedAt': row['dispatched_at'],
        'attemptId': row['attempt_id'], 'dispatchCount': row['dispatch_count'],
        'costMs': row['cost_ms'],
        'declaredPaths': _load(row['declared_paths']),
        'detail': _load(row['detail']),
        'createdAt': row['created_at'], 'updatedAt': row['updated_at'],
    }


_SCHEMA = '''
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS authorizations (
    auth_id TEXT PRIMARY KEY,
    version TEXT,
    source TEXT NOT NULL,
    repo TEXT NOT NULL,
    provider_identity TEXT NOT NULL,
    runtime_id TEXT NOT NULL,
    launch_mode TEXT NOT NULL,
    write_scope TEXT NOT NULL,
    budget TEXT,
    granted_at INTEGER NOT NULL,
    deadline_at INTEGER NOT NULL,
    max_starts INTEGER NOT NULL,
    starts_used INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    scope TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_authorization
    ON authorizations(status) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS attempts (
    attempt_id TEXT PRIMARY KEY,
    auth_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    issue INTEGER NOT NULL,
    repo TEXT NOT NULL,
    origin TEXT NOT NULL,
    state TEXT NOT NULL,
    claim TEXT NOT NULL,
    slot TEXT NOT NULL,
    reservation TEXT NOT NULL,
    allow_auto_retry INTEGER,
    counted INTEGER NOT NULL DEFAULT 0,
    refunded INTEGER NOT NULL DEFAULT 0,
    ever_started INTEGER NOT NULL DEFAULT 0,
    termination TEXT,
    identity_status TEXT,
    launch_reason TEXT,
    last_reason TEXT,
    pool_id TEXT,
    worktree TEXT,
    slot_number INTEGER,
    generation INTEGER,
    request TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (auth_id) REFERENCES authorizations(auth_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_claim_per_task
    ON attempts(task_key) WHERE claim IN ('held', 'manual');

CREATE TABLE IF NOT EXISTS issue_generations (
    task_key TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    current_attempt_id TEXT,
    intent_digest TEXT,
    send_status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS issue_retries (
    retry_id TEXT PRIMARY KEY,
    task_key TEXT NOT NULL,
    prev_attempt_id TEXT NOT NULL,
    target_generation INTEGER NOT NULL,
    authorization_id TEXT NOT NULL,
    authorization_version TEXT,
    evidence_digest TEXT NOT NULL,
    status TEXT NOT NULL,
    claimed_attempt_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    consumed_at INTEGER,
    UNIQUE (task_key, target_generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_retry_per_previous
    ON issue_retries(task_key, prev_attempt_id)
    WHERE status IN ('claimed', 'consumed');

CREATE TABLE IF NOT EXISTS stops (
    stop_id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    code TEXT NOT NULL,
    reason TEXT NOT NULL,
    evidence TEXT,
    recovery_basis TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    triggered_at INTEGER NOT NULL,
    cleared_at INTEGER,
    cleared_by TEXT,
    clear_reason TEXT,
    clear_evidence TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_stop
    ON stops(scope, target) WHERE active = 1;

CREATE TABLE IF NOT EXISTS candidate_checks (
    task_key TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    category TEXT NOT NULL,
    reason TEXT NOT NULL,
    next_check_at INTEGER NOT NULL,
    skip_count INTEGER NOT NULL DEFAULT 0,
    first_blocked_at INTEGER NOT NULL,
    evidence_digest TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    attempt_id TEXT,
    detail TEXT NOT NULL
);

-- Issue #569: the emergency channel keeps its own authorization, one-shot
-- triage permits and per-event requests in the same store so dispatch shares
-- the writer transaction, the unique claim and the occupancy accounting with
-- ordinary scheduling. ``authorizations`` keeps its single-active constraint;
-- emergency authorizations bind a normal authorization version instead.
CREATE TABLE IF NOT EXISTS emergency_authorizations (
    emergency_auth_id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    auth_id TEXT NOT NULL,
    auth_version TEXT,
    github_repo TEXT NOT NULL,
    allowed_paths TEXT NOT NULL,
    auto_triage INTEGER NOT NULL DEFAULT 0,
    rescue_slot INTEGER NOT NULL DEFAULT 0,
    deadline_at INTEGER NOT NULL,
    max_dispatches INTEGER NOT NULL,
    dispatches_used INTEGER NOT NULL DEFAULT 0,
    budget TEXT,
    cost_ms_used INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    actor TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_emergency_authorization
    ON emergency_authorizations(status) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS triage_permits (
    permit_id TEXT PRIMARY KEY,
    emergency_auth_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    body_digest TEXT NOT NULL,
    fault_fingerprint TEXT NOT NULL,
    baseline_sha TEXT NOT NULL,
    permission_version TEXT NOT NULL,
    review_fingerprint TEXT,
    review_digest TEXT,
    evidence_version TEXT,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    consumed_by TEXT,
    revoked_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS triage_permits_issue ON triage_permits(repo, issue);

CREATE TABLE IF NOT EXISTS emergency_requests (
    request_id TEXT PRIMARY KEY,
    event_key TEXT NOT NULL UNIQUE,
    domain TEXT NOT NULL,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    task_key TEXT,
    fault_fingerprint TEXT NOT NULL,
    triage_permit_id TEXT,
    emergency_auth_id TEXT,
    issue_kind TEXT NOT NULL,
    severity INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    attempt_id TEXT,
    dispatch_count INTEGER NOT NULL DEFAULT 0,
    cost_ms INTEGER,
    declared_paths TEXT,
    detail TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS emergency_requests_status
    ON emergency_requests(status, requested_at);
'''


def record_writer_busy(directory, *, at=None):
    """Append one lock-free ``writer_busy`` observation line (issue #566).

    A refused tick never held the writer lease, so this record must not
    depend on ``writer.lock`` or a SQLite write: one O_APPEND JSONL line
    under the scheduler directory that an independent watchdog can tail
    while the writer is still busy. ``O_NOFOLLOW`` keeps a planted symlink
    from redirecting the append outside the state directory.
    """
    path = Path(directory) / WRITER_BUSY_LOG_NAME
    line = (_json({'at': at, 'kind': 'writer_busy'}) + '\n').encode('utf-8')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW,
                 0o600)
    try:
        view = memoryview(line)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)
    dir_fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)
    return path


def open_store(state_dir, *, clock=lifecycle.now_ms):
    """Open the private scheduler store; the directory must be absolute."""
    return SchedulerStore(state_dir, clock=clock)
