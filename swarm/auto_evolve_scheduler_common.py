"""Shared constants, errors and pure helpers for the auto-evolve scheduler."""
import json
import os
from pathlib import Path
import auto_evolve_capacity as occupancy
import auto_evolve_lifecycle as lifecycle
import auto_evolve_plan as planner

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


AUTHORIZATION_MAX_MS = 12 * 60 * 60 * 1000


DEFAULT_MAX_STARTS = 5


MAX_STARTS = 5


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


TRANSIENT_POOL_STOP_CODES = POOL_STOP_CODES | frozenset({
    'in_flight_unattributed', 'window_missing', 'window_unknown',
    'window_below_reserve'})


TRANSIENT_GLOBAL_STOP_CODES = frozenset({'snapshot_expired', 'snapshot_from_future'})


# Issue #821: capacity reasons that prove — from local scheduler state alone —
# that this round cannot launch anything, so collect may skip the remote
# snapshot (issue listing, quota recommend, goals judge) entirely.
COLLECT_SHORT_CIRCUIT_REASONS = frozenset({
    'start_limit_reached', 'concurrency_full', 'active_claim_held'})


DEFAULT_REQUIRED_WINDOWS = ((300, 15), (10080, 5))


DEFAULT_RESERVE_PERCENT = 30.0


DEFAULT_MAX_SNAPSHOT_AGE_MS = 5 * 60 * 1000


CLOCK_SKEW_MS = 60 * 1000


FAILURE_STATES = frozenset({'Failed', 'Rejected'})


SUCCESS_STATES = frozenset({'Accepted', 'ReadyForReview'})


RECONCILE_STATES = frozenset({'Starting', 'Unconfirmed', 'Reconciling', 'Blocked'})


LAUNCH_STATUSES = frozenset({'started', 'unconfirmed', 'unknown', 'failed',
                             'never_started', 'development_completed'})


LAUNCH_MODES = frozenset({'single', 'mentored'})


DEFAULT_MENTORED_FAILURE_THRESHOLD = 2


MENTORED_FALLBACK_REASON = 'mentored_circuit_open'


CANDIDATE_CHECK_MAX = 5


CANDIDATE_ROUND_BUDGET_MS = 15 * 60 * 1000


CANDIDATE_COOLDOWN_BASE_MS = 60 * 1000


CANDIDATE_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000


DEFAULT_TICK_PERIOD_MS = 60 * 1000


UNKNOWN_RESULT_STOP_CODE = 'outcome_unknown'


_UNCERTAIN_STATES = frozenset({'Reserved', 'Starting', 'Unconfirmed', 'Reconciling'})


_TRANSIENT_DRIFT_CODES = frozenset({
    'issue_changed', 'recommendation_changed', *planner.TRAE_HOOK_SKIPS,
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


def _pool_snapshot(snapshot, pool_id, *, mentor=False):
    # Issue #561: a mentored heavy Worker is ranked under the stepped-down
    # workerQuotaDecision, so its pool snapshot can live there instead of (or
    # fresher than) the issue-tier quotaDecision.
    keys = ('quotaDecision', 'workerQuotaDecision')
    if mentor:
        keys = ('mentorQuotaDecision', 'quotaDecision')
    for key in keys:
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
            **({'traeHook': plan['traeHook']} if 'traeHook' in plan else {}),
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


def _in_flight_failure_extra(pool):
    failure = occupancy.in_flight_failure(pool)
    return {'autoEvolveInFlightFailure': failure} if failure is not None else {}


def _local_budget_reasons(pool, scope, *, pool_id=None, constraint=None):
    """Fail-closed check for `local_budget` pools: no subscription windows, only
    a fresh local usage scan behind `localBudgetUsedPercent`."""
    reasons = []
    in_flight = pool.get('activeInFlight')
    if not occupancy.in_flight_verified(pool, constraint):
        reasons.append({'code': 'in_flight_unattributed', 'activeInFlight': in_flight,
                        **_in_flight_failure_extra(pool)})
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


def _window_reasons(pool, scope, at, max_age, *, pool_id=None, constraint=None,
                    mentor_count=0):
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
        reasons.append({'code': 'in_flight_unattributed', 'detail': 'host_capacity',
                        **_in_flight_failure_extra(pool)})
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
            or not occupancy.in_flight_verified(pool, constraint, mentor_count=mentor_count)):
        reasons.append({'code': 'in_flight_unattributed', 'activeInFlight': in_flight,
                        **_in_flight_failure_extra(pool)})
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
        required = reserve + (1 + mentor_count) * buffer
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


