"""Human operations bridging the per-task ledger and the scheduler store (AE-10).

Every mutating operation touches two stores that share no transaction: the
per-task file ledger (:mod:`auto_evolve_lifecycle` / :mod:`auto_evolve_evidence`)
and the scheduler's SQLite store (:mod:`auto_evolve_scheduler`). The ordering
rule is:

* evidence-gated writes (review, decisions) go **ledger first, scheduler
  mirror second** — the ledger holds the gate (head match, verification), and
  the scheduler settlement evidence is derived from the ledger record;
* occupancy-gated writes (takeover, cancel) go **scheduler first, ledger
  mirror second** — the scheduler holds the stricter proof (termination,
  ``ever_started``, refund).

Both sides are idempotent, so a mid-operation failure leaves a reported
partial state that a repeated command completes: never a second release, a
second claim, a second review transition or a second attempt. A state
divergence between the two stores is reported as ``state_mismatch`` in
``collect_status``/``morning_report``; it is never silently resolved.

This module sends no RPC, creates no worktree and never merges or closes an
issue. ``swarm/`` stays standard-library only.
"""

import json
import sqlite3
from pathlib import Path

import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle
import auto_evolve_plan as planner
import auto_evolve_project_policy as project_policy
import auto_evolve_scheduler as scheduler
import auto_evolve_taskflow as taskflow

SCHEMA_VERSION = 1

# A facts document older than this cannot re-check a resume or a decision.
FACTS_MAX_AGE_MS = 5 * 60 * 1000
CLOCK_SKEW_MS = 60 * 1000

# development-plan.md §3.2 / AE-10: decision waits are timed from the
# NeedsDecision transition and reminders never extend the authorization.
DECISION_REMINDER_MS = 12 * 60 * 60 * 1000
DECISION_ESCALATION_MS = 24 * 60 * 60 * 1000

NEVER_STARTED_LEDGER_STATES = frozenset(
    {'Reserved', 'Starting', 'Unconfirmed', 'Reconciling', 'Blocked'})
DECISION_REASONS = {'decision_resolved': 'Running',
                    'decision_expired': 'Blocked',
                    'decision_conditions_changed': 'Blocked'}
HUMAN_ATTENTION_STATES = frozenset(
    {'ReadyForReview', 'NeedsDecision', 'Blocked'})

REPORT_SECTIONS = (
    ('review', '待审'),
    ('decision', '待决策'),
    ('blocked', '阻塞与对账'),
    ('takeover', '人工接管'),
    ('failed', '失败与终态'),
    ('accepted', '已接受'),
    ('running', '进行中'),
)

_STATE_SECTION = {
    'ReadyForReview': 'review',
    'NeedsDecision': 'decision',
    'Blocked': 'blocked', 'Unconfirmed': 'blocked', 'Reconciling': 'blocked',
    'Starting': 'blocked',
    'ManualTakeover': 'takeover',
    'Failed': 'failed', 'Rejected': 'failed', 'Cancelled': 'failed',
    'Accepted': 'accepted',
    'Running': 'running', 'Validating': 'running', 'Reserved': 'running',
    'Eligible': 'running', 'Candidate': 'running',
}


class OpsError(ValueError):
    """A refused operator action; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise OpsError(code, detail)


def _text(value, code):
    require(isinstance(value, str) and bool(value.strip()), code, value)
    return value


def _resolve_at(value):
    return lifecycle.now_ms() if value is None else int(value)


def state_root(value):
    root = Path(value)
    lifecycle.require(root.is_absolute(), 'absolute_state_dir_required')
    return root.resolve()


def _store(root, *, required=False, at=None):
    """Open the scheduler store only when its database already exists.

    Read paths must not fabricate an empty scheduler database beside a
    ledger-only state directory; mutating paths that need stops pass
    ``required=True`` and fail with ``scheduler_store_missing``.
    """
    database = root / scheduler.STORE_RELATIVE
    if not database.is_file():
        if required:
            raise OpsError('scheduler_store_missing', str(database))
        return None
    moment = _resolve_at(at)
    return scheduler.open_store(root, clock=lambda: moment)


def _ledger_keys(root):
    tasks_root = root / 'ledger' / 'tasks'
    if not tasks_root.is_dir():
        return []
    return [path.name for path in sorted(tasks_root.iterdir())
            if path.is_dir() and lifecycle.TASK_KEY.fullmatch(path.name)]


def _ledger_reports(root, policy=None):
    return {key: lifecycle.status_cached(root, key, policy=policy)
            for key in _ledger_keys(root)}


def _ledger_attempt(root, attempt_id, task_key=None):
    """(task_key, folded attempt) for one attempt id, or (None, None).

    Ledger corruption propagates: a damaged event chain fails closed rather
    than letting an operator act on a partial view.
    """
    keys = [task_key] if task_key is not None else _ledger_keys(root)
    for key in keys:
        try:
            attempts = lifecycle.read_attempts(root, key)
        except lifecycle.LifecycleError as error:
            if error.code == 'task_not_found':
                continue
            raise
        for record in attempts:
            if record['attemptId'] == attempt_id:
                return key, record
    return None, None


def _resolve(root, store, attempt_id, task_key=None):
    attempt_id = _text(attempt_id, 'attempt_id_required')
    row = store.attempt(attempt_id) if store is not None else None
    if task_key is not None and row is not None \
            and row['taskKey'] != task_key:
        raise OpsError('task_key_mismatch',
                       {'scheduler': row['taskKey'], 'given': task_key})
    ledger_key, ledger_attempt = _ledger_attempt(root, attempt_id, task_key)
    if row is not None and ledger_key is not None and row['taskKey'] != ledger_key:
        raise OpsError('task_key_mismatch',
                       {'scheduler': row['taskKey'], 'ledger': ledger_key})
    key = task_key or (row['taskKey'] if row is not None else ledger_key)
    require(row is not None or ledger_attempt is not None,
            'attempt_not_found', attempt_id)
    return {'store': store, 'scheduler': row, 'taskKey': key,
            'ledgerKey': ledger_key, 'ledger': ledger_attempt}


def _ref(task_key, attempt_id):
    return {'taskKey': task_key, 'attemptId': attempt_id}


def _outcome(attempt_id, ctx, *, ledger=None, scheduler_result=None, **extra):
    return {'ok': True, 'attemptId': attempt_id, 'taskKey': ctx['taskKey'],
            'ledger': ledger, 'scheduler': scheduler_result, **extra}


# ------------------------------------------------------------------ takeover


def takeover(state_dir, attempt_id, *, process, reason, detail=None,
             task_key=None, at=None):
    """Hand the attempt to a human on both stores.

    The scheduler settles ``ManualTakeover`` first (releasing the slot and
    reservation, keeping the claim ``manual`` and pausing the pool when the
    original process is not proven exited); the ledger then records the same
    terminal state and its ``manual-hold.json``. Repeating the command is a
    duplicate on both sides and never releases twice.
    """
    require(process in ('running', 'exited', 'unknown'), 'takeover_process_invalid',
            process)
    reason = _text(reason, 'takeover_reason_required')
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, at=at)
    ctx = _resolve(root, store, attempt_id, task_key)

    row = ctx['scheduler']
    if row is not None:
        require(row['state'] == 'ManualTakeover'
                or 'ManualTakeover' in lifecycle.EDGES.get(row['state'], ()),
                'transition_not_allowed', '%s->ManualTakeover' % row['state'])
    lattempt = ctx['ledger']
    if lattempt is not None and lattempt['state'] != 'ManualTakeover':
        require('ManualTakeover' in lifecycle.EDGES.get(lattempt['state'], ()),
                'transition_not_allowed',
                '%s->ManualTakeover' % lattempt['state'])

    scheduler_result = None
    if row is not None:
        scheduler_result = store.takeover(
            attempt_id, reason=reason, process=process,
            evidence={'detail': detail} if detail else None, at=at)
    ledger_result = None
    if lattempt is not None:
        if lattempt['state'] == 'ManualTakeover':
            ledger_result = {'state': 'ManualTakeover', 'duplicate': True}
        else:
            ledger_result = lifecycle.transition(
                root, _ref(ctx['taskKey'], attempt_id), 'ManualTakeover',
                reason=reason, detail=detail, at=at)
    return _outcome(attempt_id, ctx, ledger=ledger_result,
                    scheduler_result=scheduler_result, process=process)


# ------------------------------------------------------------- retry approval


def authorize_retry(state_dir, task_key, *, attempt_id, reason, actor='operator',
                    at=None):
    """Approve one new generation for a terminal Failed/Cancelled attempt.

    Order is precheck → ledger audit → scheduler flip, and the ledger task
    must exist: a missing ledger fails closed before either store is
    written. The scheduler row is the admission authority and its
    ``allow_auto_retry`` flip commits *last*: a ledger failure therefore
    leaves admission closed, and a scheduler refusal after the ledger event
    leaves only an audit record that ``reserve`` never honors on its own —
    ``reserve`` now demands both the flipped scheduler row and the matching
    ledger ``retry-authorized`` event. Both sides are idempotent, so
    re-running after a partial write completes it.
    """
    task_key = _text(task_key, 'task_key_required')
    attempt_id = _text(attempt_id, 'retry_attempt_required')
    reason = _text(reason, 'retry_reason_required')
    actor = _text(actor, 'retry_actor_required')
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, required=True, at=at)
    verdict = store.retry_authorization(task_key, attempt_id=attempt_id)
    # ``authorized`` alone is not enough: a stale attemptId or a later
    # evidence gap still carries a refusal reason that must surface.
    require(verdict['eligible']
            or (verdict['authorized'] and verdict['reason'] is None),
            verdict['reason'] or 'retry_not_allowed', verdict['attemptId'])
    ctx = {'store': store, 'taskKey': task_key, 'scheduler': None,
           'ledgerKey': task_key, 'ledger': None}
    try:
        ledger_result = lifecycle.authorize_retry(
            root, _ref(task_key, attempt_id), reason=reason, actor=actor, at=at)
    except lifecycle.LifecycleError as error:
        raise OpsError(error.code, error.detail) from error
    scheduler_result = store.authorize_retry(
        task_key, attempt_id=attempt_id, reason=reason, actor=actor, at=at)
    return _outcome(attempt_id, ctx, ledger=ledger_result,
                    scheduler_result=scheduler_result)


# ------------------------------------------------------------------- cancel


def _path_to_cancelled(state):
    """Ordered ledger targets ending at Cancelled, or a refusal.

    ``Unconfirmed``/``Reconciling`` are the reconciliation hops the design
    graph requires before a cancellation is proven; greedy preference for
    ``Reconciling`` then ``Unconfirmed`` matches every reachable state.
    """
    if state == 'Cancelled':
        return []
    if state in lifecycle.TERMINAL_STATES:
        raise OpsError('cancel_state_not_allowed', state)
    path, current, seen = [], state, {state}
    while current != 'Cancelled':
        edges = lifecycle.EDGES.get(current, ())
        following = 'Cancelled' if 'Cancelled' in edges else next(
            (target for target in ('Reconciling', 'Unconfirmed')
             if target in edges), None)
        if following is None:
            raise OpsError('cancel_state_not_allowed', '%s->Cancelled' % state)
        path.append(following)
        current = following
        if current in seen:
            raise OpsError('cancel_state_not_allowed', state)
        seen.add(current)
    return path


def _cancel_preflight(ctx, termination, allow_auto_retry):
    """Prove both stores can reach Cancelled before either is mutated.

    An attempt already ``Cancelled`` on a side is an idempotent duplicate
    only when the recorded termination and retry permission match the
    request; a different request is a ``cancel_conflict``, never a silent
    second settlement.
    """
    row, lattempt = ctx['scheduler'], ctx['ledger']
    if termination == 'never_started':
        require(row is None or (not row.get('everStarted')
                                and row.get('identityStatus') != 'verified'
                                and not row.get('worktree')),
                'termination_contradicted', 'scheduler')
        require(lattempt is None or not lifecycle.attempt_proven_started(lattempt),
                'termination_contradicted', 'ledger')
    sched_action = None
    if row is not None:
        state = row['state']
        if state == 'Cancelled':
            require(row.get('termination') == termination
                    and bool(row.get('allowAutoRetry')) == allow_auto_retry,
                    'cancel_conflict',
                    {'termination': row.get('termination'),
                     'allowAutoRetry': row.get('allowAutoRetry')})
        elif state == 'Reserved':
            require(termination == 'never_started', 'termination_contradicted',
                    termination)
            sched_action = 'abort'
        elif termination == 'never_started':
            require(state in scheduler.RECONCILE_STATES,
                    'cancel_state_not_allowed', state)
            sched_action = 'reconcile'
        elif state in ('Starting', 'Unconfirmed'):
            sched_action = 'reconcile'
        elif 'Cancelled' in lifecycle.EDGES.get(state, ()):
            sched_action = 'settle'
        else:
            raise OpsError('cancel_state_not_allowed', '%s->Cancelled' % state)
    ledger_path = None
    if lattempt is not None:
        state = lattempt['state']
        if state == 'Cancelled':
            last = _last_transition(lattempt, 'Cancelled') or {}
            recorded = last.get('termination')
            recorded_retry = (lattempt.get('occupancy') or {}).get('allowAutoRetry')
            require((recorded is None or recorded == termination)
                    and (recorded_retry is None
                         or bool(recorded_retry) == allow_auto_retry),
                    'cancel_conflict',
                    {'termination': recorded, 'allowAutoRetry': recorded_retry})
            ledger_path = []
        else:
            if termination == 'never_started':
                require(state in NEVER_STARTED_LEDGER_STATES,
                        'cancel_state_not_allowed', state)
            if state == 'Reserved':
                require(termination == 'never_started',
                        'termination_contradicted', termination)
            ledger_path = _path_to_cancelled(state)
    return sched_action, ledger_path


def _reconcile_facts(row, facts, termination):
    require(isinstance(facts, dict), 'reconcile_facts_required')
    for key in ('workspace', 'terminal', 'delivery', 'process', 'development'):
        require(isinstance(facts.get(key), dict), 'reconcile_facts_required', key)
    process = facts['process']
    observed = process.get('state')
    require(observed in ('exited', 'never_started'),
            'reconcile_facts_required', observed)
    require(observed == termination, 'termination_contradicted',
            {'requested': termination, 'observed': observed})
    require(isinstance(process.get('proof'), str) and process['proof'].strip(),
            'termination_proof_required')
    if facts['terminal'].get('agentRunning') is True:
        raise OpsError('termination_contradicted', 'agentRunning')
    if facts['development'].get('completed') is True:
        if termination == 'never_started':
            raise OpsError('termination_contradicted', 'completed')
        raise OpsError('cancel_state_not_allowed', 'development_completed')
    if termination == 'never_started':
        if facts['delivery'].get('verdict') == lifecycle.DELIVERY_STARTED:
            raise OpsError('termination_contradicted', 'delivery')
        identity = facts['delivery'].get('identity') or facts.get('identity') or {}
        if isinstance(identity, dict) and identity.get('status') == 'verified':
            raise OpsError('termination_contradicted', 'identity')
        if facts['workspace'].get('agentStarted') is True:
            raise OpsError('termination_contradicted', 'agentStarted')
    merged = dict(facts)
    expected = {'attemptId': row['attemptId'],
                'runtimeId': (row.get('request') or {}).get('runtimeId')}
    for key, value in expected.items():
        if key in merged:
            require(merged[key] == value, 'reconcile_identity_mismatch', key)
        merged[key] = value
    return merged


def _cancel_scheduler(store, row, *, termination, proof, reason, detail,
                      allow_auto_retry, facts, at):
    state = row['state']
    if state == 'Reserved':
        return store.abort_reservation(row['attemptId'], reason=reason, proof=proof,
                                       allow_auto_retry=allow_auto_retry, at=at)
    if termination == 'never_started' or state in ('Starting', 'Unconfirmed'):
        return store.reconcile(row['attemptId'],
                               _reconcile_facts(row, facts, termination),
                               allow_auto_retry=allow_auto_retry, at=at)
    return store.settle(row['attemptId'], 'Cancelled', reason=reason, detail=detail,
                        evidence={'proof': proof}, termination=termination,
                        allow_auto_retry=allow_auto_retry, at=at)


def _cancel_ledger(root, ref, state, *, termination, proof, reason, detail,
                   allow_auto_retry, at):
    result = None
    for target in _path_to_cancelled(state):
        if target == 'Cancelled':
            result = lifecycle.transition(
                root, ref, 'Cancelled', reason=reason, detail=detail,
                evidence={'proof': proof}, termination=termination,
                allow_auto_retry=allow_auto_retry, at=at)
        elif target == 'Unconfirmed':
            result = lifecycle.transition(
                root, ref, 'Unconfirmed', reason='launch_outcome_unknown', at=at)
        else:
            result = lifecycle.transition(
                root, ref, 'Reconciling', reason='reconcile_started', at=at)
    return result or {'state': 'Cancelled', 'duplicate': True}


def cancel(state_dir, attempt_id, *, termination, proof, reason,
           allow_auto_retry=False, facts=None, task_key=None, at=None):
    """Cancel one attempt only with proven termination or never-started.

    ``exited`` needs ``--proof``; ``never_started`` additionally needs
    ``--facts`` (the reconcile document naming the original runtime/attempt
    and ``process.state``/``proof``). The scheduler refunds a verified
    never-started start; ``allow_auto_retry`` stays ``False`` unless the
    operator passes it explicitly, and a later start still passes full
    admission. Releasing the claim never triggers a retry by itself.
    """
    require(termination in ('exited', 'never_started'),
            'termination_unproven', termination)
    proof = _text(proof, 'termination_proof_required')
    reason = _text(reason, 'cancel_reason_required')
    require(type(allow_auto_retry) is bool, 'retry_authorization_invalid')
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, at=at)
    ctx = _resolve(root, store, attempt_id, task_key)
    sched_action, ledger_path = _cancel_preflight(ctx, termination,
                                                allow_auto_retry)
    if sched_action == 'reconcile':
        require(isinstance(facts, dict), 'reconcile_facts_required')
        facts = _reconcile_facts(ctx['scheduler'], facts, termination)

    scheduler_result = None
    if ctx['scheduler'] is not None and sched_action is not None:
        scheduler_result = _cancel_scheduler(
            store, ctx['scheduler'], termination=termination, proof=proof,
            reason=reason, detail=None, allow_auto_retry=allow_auto_retry,
            facts=facts, at=at)
    elif ctx['scheduler'] is not None:
        scheduler_result = {'attemptId': attempt_id, 'state': 'Cancelled',
                            'duplicate': True}
    if scheduler_result is not None:
        require(scheduler_result.get('state') == 'Cancelled',
                'cancel_not_confirmed', scheduler_result.get('state'))
    cancelled = scheduler_result is None \
        or scheduler_result.get('state') == 'Cancelled'

    ledger_result = None
    if cancelled and ctx['ledger'] is not None:
        if ctx['ledger']['state'] == 'Cancelled':
            ledger_result = {'state': 'Cancelled', 'duplicate': True}
        else:
            ledger_result = _cancel_ledger(
                root, _ref(ctx['taskKey'], attempt_id), ctx['ledger']['state'],
                termination=termination, proof=proof, reason=reason, detail=None,
                allow_auto_retry=allow_auto_retry, at=at)
    return _outcome(attempt_id, ctx, ledger=ledger_result,
                    scheduler_result=scheduler_result, cancelled=cancelled,
                    termination=termination, allowAutoRetry=allow_auto_retry)


# ------------------------------------------------------------------ review


def _latest_verification_entry(attempt, head_sha):
    latest = None
    evidence_block = (attempt or {}).get('evidence') or {}
    for entry in evidence_block.get('verification') or []:
        if (entry.get('summary') or {}).get('headSha') == head_sha:
            latest = entry
    return latest


def _latest_verification_summary(attempt, head_sha):
    entry = _latest_verification_entry(attempt, head_sha)
    return (entry or {}).get('summary')


def summary_delivery_hint(summary):
    """The stored project delivery hint of a change summary, else the default."""
    if isinstance(summary, dict):
        hint = summary.get('deliveryHint')
        if isinstance(hint, dict) and isinstance(hint.get('restartScope'), str):
            return hint
    return project_policy.delivery_hint([])


def _change_delivery_hint(root, task_key, attempt, policy=None):
    change = ((attempt or {}).get('evidence') or {}).get('change') or {}
    summary = change.get('summary') or {}
    if policy is None:
        return summary_delivery_hint(summary)
    if root is not None and task_key and change.get('path'):
        try:
            value = json.loads((Path(root) / 'ledger' / 'tasks' / task_key
                                / change['path']).read_text())
            paths = value.get('changedPaths')
            if isinstance(paths, list):
                return project_policy.delivery_hint(paths, policy)
        except (OSError, ValueError, TypeError):
            pass
    return summary_delivery_hint(summary)


def _delivery_hint_text(hint):
    if not isinstance(hint, dict):
        return ''
    parts = []
    if hint.get('hint'):
        parts.append(str(hint['hint']))
    elif hint.get('ruleIds') or (hint.get('restartScope')
                                 and hint.get('restartScope') != 'none'):
        parts.append('restartScope=%s' % hint.get('restartScope', 'none'))
    if hint.get('e2eLevel') and hint.get('e2eLevel') != 'not-required':
        parts.append('隔离E2E=%s' % hint['e2eLevel'])
    if hint.get('checklist'):
        parts.append('清单：' + '；'.join(str(item) for item in hint['checklist']))
    return '；'.join(parts)


def _review_evidence(attempt, verdict, reviewed_head, hint=None, policy=None):
    change = attempt['evidence']['change']
    summary = (change or {}).get('summary') or {}
    change_sha = summary.get('headSha')
    entries = [entry for entry in ((attempt.get('evidence') or {})
                                   .get('verification') or [])
               if ((entry.get('summary') or {}).get('headSha') == change_sha)] \
        if change_sha else []
    positions = lifecycle.latest_verification_positions(
        [entry.get('summary') or {} for entry in entries])
    effective = [entries[position].get('summary') or {} for position in positions]
    verification_passed = bool(effective) and all(
        lifecycle.verification_satisfied(
            bool(summary.get('docsOnly')), run, policy=policy)
        for run in effective)
    evidence_doc = {'verdict': verdict, 'reviewedHeadSha': reviewed_head,
                    'changeSha': change_sha,
                    'verificationPassed': verification_passed}
    if hint is not None:
        evidence_doc['restartScope'] = hint['restartScope']
        evidence_doc['deliveryHint'] = hint
    return evidence_doc


def record_review(state_dir, attempt_id, *, verdict, reviewer, reviewed_head,
                  notes=None, task_key=None, at=None, policy=None):
    """Register an Accepted/Rejected review on both stores, once.

    The ledger gate (current head, latest verification still passed) runs
    first; the scheduler settlement evidence is derived from the ledger
    record, never from caller-supplied claims. A second call is refused by
    the ledger state — or, after a partial first call, completes only the
    scheduler side for the identical verdict and head.
    """
    require(verdict in evidence.VERDICTS, 'review_verdict_required', verdict)
    reviewer = _text(reviewer, 'review_reviewer_required')
    reviewed_head = _text(reviewed_head, 'review_head_required')
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, at=at)
    ctx = _resolve(root, store, attempt_id, task_key)
    require(ctx['ledger'] is not None, 'ledger_attempt_required', attempt_id)
    target = 'Accepted' if verdict == 'accepted' else 'Rejected'
    row = ctx['scheduler']
    lattempt = ctx['ledger']
    if lattempt['state'] in ('Accepted', 'Rejected'):
        review = lattempt['evidence']['review'] or {}
        summary = review.get('summary') or {}
        require(summary.get('verdict') == verdict
                and summary.get('reviewedHeadSha') == reviewed_head,
                'review_conflict', lattempt['state'])
        ledger_result = {'state': lattempt['state'], 'duplicate': True}
    else:
        if row is not None:
            require(row['state'] == target
                    or target in lifecycle.EDGES.get(row['state'], ()),
                    'transition_not_allowed', '%s->%s' % (row['state'], target))
        ledger_result = evidence.record_review(
            root, _ref(ctx['taskKey'], attempt_id),
            {'verdict': verdict, 'reviewer': reviewer,
             'reviewedHeadSha': reviewed_head, 'at': at, 'notes': notes},
            at=at, policy=policy)
        _, lattempt = _ledger_attempt(root, attempt_id, ctx['taskKey'])

    scheduler_result = None
    if row is not None:
        if row['state'] == target:
            scheduler_result = {'attemptId': attempt_id, 'state': target,
                                'duplicate': True}
        else:
            hint = _change_delivery_hint(root, ctx['taskKey'], lattempt, policy)
            scheduler_result = store.settle(
                attempt_id, target, reason='review_' + verdict,
                evidence=_review_evidence(lattempt, verdict, reviewed_head, hint,
                                          policy),
                at=at)
    return _outcome(attempt_id, ctx, ledger=ledger_result,
                    scheduler_result=scheduler_result, verdict=verdict)


# ----------------------------------------------------------- task flow (#623)


def _taskflow_call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except taskflow.TaskflowError as error:
        raise OpsError(error.code, error.detail) from error


def task_reverify(state_dir, task_key, *, at=None, policy=None, actor='operator',
                  terminal=None):
    """「重新验收」: read-only re-assessment of a Failed task's bound worktree.

    A ``Blocked`` attempt is admitted only through the controlled exit of
    issue #857: ``terminal`` must be the host's own observation of that
    attempt's agent terminal, every blocker must be clear, and an assessment
    that is not ``ready`` is refused instead of recorded. A ready re-verify of
    a blocked attempt also frees its execution slot and reservation.
    """
    root = state_root(state_dir)
    at = _resolve_at(at)
    store = _store(root, at=at)
    row = None
    if store is not None:
        rows = [item for item in store.attempts() if item.get('taskKey') == task_key]
        row = rows[-1] if rows else None
    blocked = isinstance(row, dict) and row.get('state') == 'Blocked'
    result = _taskflow_call(taskflow.reverify_task, root, task_key, at=at,
                            policy=policy, actor=actor,
                            allow_blocked_source=blocked,
                            terminal=terminal, scheduler_row=row)
    if blocked:
        result['release'] = store.release_blocked_slot(
            result['attemptId'], reason='reverify_ready',
            evidence={'verdict': 'ready'}, at=at)
    return result


def task_review(state_dir, task_key, review, *, at=None, policy=None,
                actor='operator'):
    """Task-level review verdict bound to a ready reverify's head."""
    return _taskflow_call(taskflow.record_task_review, state_root(state_dir),
                          task_key, review, at=at, policy=policy, actor=actor)


def task_sync_delivery(state_dir, task_key, *, at=None, policy=None,
                       actor='operator', repo_dir=None, target_branch=None,
                       head_sha=None, merge_commit=None, pr=None,
                       remote_probe=None):
    """「同步交付状态」: record a proven merge fact, or refuse with a reason."""
    return _taskflow_call(
        taskflow.sync_task_delivery, state_root(state_dir), task_key,
        at=at, policy=policy, actor=actor, repo_dir=repo_dir,
        target_branch=target_branch, head_sha=head_sha,
        merge_commit=merge_commit, pr=pr, remote_probe=remote_probe)


def task_mentor_fix(state_dir, task_key, *, at=None, policy=None,
                    actor='operator', dispatch=None, max_rounds=None,
                    reason=None):
    """「让 Mentor 继续修复」: open a bounded mentor fix campaign (#830).

    The click is the repair authorization; without an injected ``dispatch``
    channel the campaign records ``requested`` and the background sweep
    performs the actual mentor contact.
    """
    kwargs = {'at': at, 'policy': policy, 'actor': actor, 'reason': reason}
    if dispatch is not None:
        kwargs['dispatch'] = dispatch
    if max_rounds is not None:
        kwargs['max_rounds'] = max_rounds
    return _taskflow_call(taskflow.request_mentor_fix,
                          state_root(state_dir), task_key, **kwargs)


def task_sync_pending(state_dir, *, at=None, policy=None,
                      actor='system:reconcile', limit=16):
    """Bounded background sweep; dry-run callers must not invoke this."""
    return taskflow.sync_pending(state_root(state_dir), at=at, policy=policy,
                                 actor=actor, limit=limit)


# --------------------------------------------------------------- decisions


def _decision_conditions(root, ctx):
    """Ledger-recorded facts a later ``decide`` re-checks for drift."""
    attempt = ctx['ledger'] or {}
    change = attempt.get('evidence', {}).get('change') or {}
    worktree = attempt.get('worktree') or {}
    baseline = attempt.get('baseline') or {}
    auth = ctx['store'].authorization() if ctx['store'] is not None else None
    return {'changeHeadSha': (change.get('summary') or {}).get('headSha'),
            'worktreeHead': worktree.get('head'),
            'baselineSha': baseline.get('sha'),
            'authId': auth['authId'] if auth else None}


def _last_transition(attempt, to=None):
    found = None
    for event in attempt.get('transitions') or []:
        if to is None or event.get('to') == to:
            found = event
    return found


def _decision_expired(detail, at):
    valid_until = (detail or {}).get('validUntil')
    return _number(valid_until) and at >= valid_until


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _conditions_changed(root, ctx, conditions, at):
    """True when a captured condition no longer matches the ledger/store."""
    if not conditions:
        return False
    current = _decision_conditions(root, ctx)
    for key in ('changeHeadSha', 'worktreeHead', 'baselineSha'):
        if current.get(key) != conditions.get(key):
            return True
    if current.get('authId') != conditions.get('authId'):
        # A renewal supersedes the captured grant without changing the
        # attempt's authority: the ids differ but resolve to the same active
        # authorization through the audited superseded chain (#719).
        store = ctx.get('store')
        resolved = (store.resolve_authorization(conditions.get('authId'))
                    if store is not None else None)
        if resolved is None or resolved['authId'] != current.get('authId'):
            return True
    return False


def previous_card(detail):
    return detail.get('card')


def request_decision(state_dir, attempt_id, *, question, options=None,
                     valid_until=None, task_key=None, at=None, card=None):
    """Move Running -> NeedsDecision and record the pending question.

    The transition detail captures the question, options, a validity bound
    and the ledger-recorded conditions (change head, worktree head, baseline,
    authorization id) that ``decide`` re-checks. Entering the state is what
    starts the cross-session wait shown by the morning report.
    """
    question = _text(question, 'decision_question_required')
    if options is not None:
        require(isinstance(options, list)
                and all(isinstance(item, str) and item.strip() for item in options),
                'decision_options_invalid')
    if valid_until is not None:
        require(type(valid_until) is int and valid_until > 0,
                'decision_valid_until_invalid')
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, at=at)
    ctx = _resolve(root, store, attempt_id, task_key)
    require(ctx['ledger'] is not None, 'ledger_attempt_required', attempt_id)

    row = ctx['scheduler']
    lattempt = ctx['ledger']
    state = lattempt['state']
    detail = {'question': question, 'options': options or [],
              'conditions': _decision_conditions(root, ctx),
              'validUntil': valid_until, 'requestedAt': at}
    if card is not None:
        require(isinstance(card, dict) and card.get('recommended') in (options or [])
                and isinstance(card.get('comparison'), dict), 'decision_card_invalid')
        for field in ('type', 'impact', 'consequence', 'evidence', 'rollback', 'reversibility'):
            _text(card.get(field), 'decision_card_invalid')
        for option in options:
            comparison = card['comparison'].get(option)
            require(isinstance(comparison, dict), 'decision_card_invalid')
            for field in ('benefit', 'cost', 'risk'):
                _text(comparison.get(field), 'decision_card_invalid')
        detail['card'] = card
    if state == 'NeedsDecision':
        prior = (_last_transition(lattempt, 'NeedsDecision') or {}).get('detail') or {}
        require(prior.get('question') == question
                and (prior.get('options') or []) == detail['options']
                and previous_card(prior) == detail.get('card'), 'decision_pending',
                prior.get('question'))
        ledger_result = {'state': state, 'duplicate': True}
    else:
        require(state == 'Running', 'decision_state_invalid', state)
        if row is not None:
            require(row['state'] == 'NeedsDecision'
                    or 'NeedsDecision' in lifecycle.EDGES.get(row['state'], ()),
                    'transition_not_allowed',
                    '%s->NeedsDecision' % row['state'])
        ledger_result = lifecycle.transition(
            root, _ref(ctx['taskKey'], attempt_id), 'NeedsDecision',
            reason='decision_requested', detail=detail, at=at)

    scheduler_result = None
    if row is not None:
        if row['state'] == 'Running':
            scheduler_result = store.settle(
                attempt_id, 'NeedsDecision', reason='decision_requested',
                detail=detail, at=at)
        else:
            scheduler_result = {'state': row['state'], 'duplicate': True}
    return _outcome(attempt_id, ctx, ledger=ledger_result,
                    scheduler_result=scheduler_result)


def _load_facts(value):
    if isinstance(value, dict):
        document = value
    else:
        document = json.loads(Path(value).read_text())
    require(isinstance(document, dict), 'facts_object_required')
    return document


def _check_facts(document, at):
    require(document.get('schemaVersion') == SCHEMA_VERSION,
            'facts_schema_unsupported', document.get('schemaVersion'))
    collected = document.get('collectedAt')
    require(type(collected) is int, 'facts_collected_at_required')
    age = at - collected
    require(-CLOCK_SKEW_MS <= age <= FACTS_MAX_AGE_MS, 'facts_stale', age)
    return lifecycle.digest(lifecycle.canonical(document))


def _facts_recheck(authorization, document, at):
    digest_value = _check_facts(document, at)
    doc_auth = document.get('authorization')
    if authorization is None:
        matched = doc_auth is None
    else:
        matched = isinstance(doc_auth, dict) \
            and doc_auth.get('repo') == authorization['repo'] \
            and doc_auth.get('runtimeId') == authorization['runtimeId']
    require(matched, 'resume_facts_mismatch')
    return {'ok': True, 'collectedAt': document['collectedAt'],
            'factsDigest': digest_value}


# Blocker codes no resume path can clear for this attempt: the recorded grant
# was revoked or lost, superseded by an incompatible grant, or its runtime
# lineage cannot be audited. An expired grant is NOT here — it stays
# renewable through ``renew_authorization``, so it blocks resume but never
# justifies takeover. Transient codes (paused pools, runtime_changed)
# stay recoverable and never suggest takeover.
DECISION_BLOCKER_UNRECOVERABLE = frozenset({
    'authorization_inactive', 'ownership_mismatch',
    'runtime_rebind_unverified', 'pair_binding_mismatch', 'pool_identity'})


def mentor_resume_blocker_details(store, row, attempt, detail, auth, stops, at, runtime_id):
    """Coded resume blockers; ``mentor_resume_blockers`` keeps the messages."""
    from auto_evolve_tick_rpc import blocking_stops

    blockers = []
    request = row.get('request') or {}
    known = row.get('worktree') or {}
    pair = known.get('mentor') or {}
    binding = attempt.get('worktree') or {}
    context = detail['card'].get('context') or {}
    captured = detail.get('conditions') or {}
    original = attempt.get('runtimeId')

    def add(code, message):
        blockers.append({'code': code, 'message': message})

    if not auth or auth.get('status') != 'active' or auth['deadlineAt'] <= at:
        # No usable active grant: an expired lineage can still be renewed
        # (``renew_authorization`` supersedes it and the chain resolves), so
        # only a revoked/missing/tampered recorded grant is unrecoverable.
        recorded = [auth_id for auth_id in
                    (row.get('authId'), captured.get('authId')) if auth_id]
        renewable = False
        if store is not None and recorded:
            try:
                renewable = all(store.authorization_renewable(auth_id)
                                for auth_id in recorded)
            except (ValueError, OSError, sqlite3.Error):
                renewable = False
        if renewable:
            add('authorization_expired',
                'Authorization expired. Renew the original grant to resume.')
        else:
            add('authorization_inactive',
                'Authorization inactive or expired. Verify and renew the original grant.')
    else:
        # The attempt's grant and the grant captured at decision time may be
        # older rows: both must resolve through audited superseded links to the
        # active authorization, so a revoked/expired grant or a widened
        # boundary still fails closed (#719).
        resolved_row = (store.resolve_authorization(row.get('authId'))
                        if store is not None else None)
        resolved_captured = (store.resolve_authorization(captured.get('authId'))
                             if store is not None else None)
        if not (resolved_row is not None and resolved_captured is not None
                and resolved_row['authId'] == auth['authId']
                and resolved_captured['authId'] == auth['authId']
                and auth['repo'] == row.get('repo')
                and auth.get('providerIdentity') == request.get('providerIdentity')
                and auth.get('providerIdentity')
                and all(request.get(k) == row.get(k) for k in
                        ('authId', 'repo', 'taskKey', 'issue', 'attemptId'))
                and row.get('attemptId') == attempt.get('attemptId')
                and original and original == request.get('runtimeId')):
            add('ownership_mismatch',
                'Attempt ownership mismatch. Verify the original grant, repo and provider.')
        elif runtime_id is not None and auth['runtimeId'] != runtime_id:
            add('runtime_changed',
                'Runtime changed. Verify the host and rebind the authorization.')
        elif auth['runtimeId'] != original:
            # NeedsDecision is outside active reconciliation, so a restart while
            # paused can have an audited rebind but no per-attempt adoption yet.
            recovery = known.get('runtimeRecovery') or {}
            adopted = (isinstance(recovery, dict)
                       and recovery.get('previousRuntimeId') == original
                       and recovery.get('runtimeId') == auth['runtimeId'])
            try:
                verified = adopted or (store is not None
                                       and store.authorization_runtime_ok(
                                           row['attemptId'], original,
                                           row.get('authId'), auth))
            except (ValueError, OSError, sqlite3.Error):
                verified = False
            if not verified:
                add('runtime_rebind_unverified',
                    'Runtime rebind unverified. Check the rebind history or take over manually.')
    if not (pair.get('status') == 'active' and request.get('launchMode') == 'mentored'
            and known.get('id') and known['id'] == binding.get('worktreeId') == context.get('worktreeId')
            and known.get('agentTerminalHandle') and known['agentTerminalHandle']
            == binding.get('terminalHandle') == context.get('workerHandle')
            == pair.get('workerHandle') == context.get('terminalHandle')
            and pair.get('runId') and pair['runId'] == context.get('mentorRunId')
            and pair.get('mentorHandle') and pair['mentorHandle'] == context.get('mentorHandle')):
        add('pair_binding_mismatch',
            'Pair binding mismatch. Verify the worktree, Run and both terminals before takeover.')
    worker = request.get('poolId')
    candidate = request.get('mentor')
    mentor = candidate.get('poolId') if isinstance(candidate, dict) else None
    if not (isinstance(worker, str) and worker.strip()
            and worker == row.get('poolId') == request.get('workerPool')
            and isinstance(mentor, str) and mentor.strip()
            and mentor == pair.get('mentorPoolId') == request.get('mentorPool')):
        add('pool_identity',
            'Pool identity missing or inconsistent. Verify both launch pools.')
    else:
        for stop in blocking_stops(stops, request):
            scope = stop['scope']
            if scope == 'pool':
                scope += ' ' + stop['target']
            add('paused',
                f"Paused ({scope}, {stop['code']}). Resolve the stop and resume scheduling.")
    return blockers


def mentor_resume_blockers(store, row, attempt, detail, auth, stops, at, runtime_id):
    """Shared by the decision preview and the final ledger write."""
    return [blocker['message'] for blocker in mentor_resume_blocker_details(
        store, row, attempt, detail, auth, stops, at, runtime_id)]


def decide(state_dir, attempt_id, *, choice, decided_by, facts=None,
           task_key=None, at=None, runtime_id=None):
    """Resolve a pending decision: resume Running or fall back to Blocked.

    The decision only ever returns the attempt to ``Running`` (the stage it
    paused from) — it never creates a second attempt. An expired validity or
    a changed recorded condition (head, baseline, authorization) resolves to
    ``Blocked`` instead, where reconciliation or takeover takes over.
    """
    choice = _text(choice, 'decision_choice_required')
    decided_by = _text(decided_by, 'decision_decided_by_required')
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, at=at)
    ctx = _resolve(root, store, attempt_id, task_key)
    require(ctx['ledger'] is not None, 'ledger_attempt_required', attempt_id)
    facts_digest = _check_facts(_load_facts(facts), at) if facts is not None else None

    lattempt = ctx['ledger']
    state = lattempt['state']
    row = ctx['scheduler']
    resolution = None
    if state == 'NeedsDecision':
        request = _last_transition(lattempt, 'NeedsDecision') or {}
        request_detail = request.get('detail') or {}
        expired = _decision_expired(request_detail, at)
        changed = _conditions_changed(root, ctx, request_detail.get('conditions'), at)
        if (request_detail.get('card') or {}).get('type') == 'mentor_escalate':
            require(row and row['state'] == 'NeedsDecision' and choice == 'continue'
                    and request_detail.get('options') == ['continue']
                    and (lattempt.get('baseline') or {}).get('sha')
                    and not decided_by.startswith('policy:') and not expired and not changed,
                    'decision_not_ready')
            auth = store.authorization()
            blockers = mentor_resume_blockers(store, row, lattempt, request_detail, auth,
                                              store.active_stops(), at, runtime_id)
            require(not blockers and auth['budget'] is None and auth['startsUsed'] <= auth['maxStarts']
                    and row['reservation'] == 'held' and row['counted'], 'decision_not_ready', blockers)
        if expired:
            target, reason = 'Blocked', 'decision_expired'
        elif changed:
            target, reason = 'Blocked', 'decision_conditions_changed'
        else:
            target, reason = 'Running', 'decision_resolved'
        decision = {'choice': choice, 'decidedBy': decided_by,
                    'question': request_detail.get('question'),
                    'checks': {'expired': expired, 'conditionsChanged': changed},
                    'factsDigest': facts_digest, 'at': at}
        if row is not None:
            require(row['state'] == target
                    or target in lifecycle.EDGES.get(row['state'], ()),
                    'transition_not_allowed', '%s->%s' % (row['state'], target))
        ledger_result = lifecycle.transition(
            root, _ref(ctx['taskKey'], attempt_id), target, reason=reason,
            detail=decision, at=at)
        resolution = (target, reason, decision)
    else:
        last = (lattempt.get('transitions') or [None])[-1]
        if last is not None and last.get('reason') in DECISION_REASONS:
            prior = last.get('detail') or {}
            require(prior.get('choice') == choice, 'decision_conflict',
                    {'recorded': prior.get('choice'), 'given': choice})
            resolution = (DECISION_REASONS[last['reason']], last['reason'], prior)
            ledger_result = {'state': state, 'duplicate': True,
                             'resolution': resolution[0]}
        else:
            raise OpsError('decision_state_invalid', state)

    scheduler_result = None
    if row is not None and resolution is not None:
        target, reason, detail = resolution
        if row['state'] == target:
            scheduler_result = {'attemptId': attempt_id, 'state': target,
                                'duplicate': True}
        else:
            scheduler_result = store.settle(
                attempt_id, target, reason=reason, detail=detail, at=at)
    return _outcome(attempt_id, ctx, ledger=ledger_result,
                    scheduler_result=scheduler_result, choice=choice)


# ------------------------------------------------------------ pause / resume


def pause(state_dir, *, scope, target='', code='user_pause', reason,
          evidence=None, recovery_basis=None, at=None):
    """Persist a scheduler stop; the first trigger wins, repeats dedupe."""
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, required=True, at=at)
    return store.pause(scope=scope, target=target or '', code=code, reason=reason,
                       evidence=evidence, recovery_basis=recovery_basis, at=at)


def resume(state_dir, *, scope, target='', actor, reason, recovery_basis,
           facts, stop_id=None, at=None):
    """Clear one stop only after a fresh facts re-read.

    ``facts`` must be a document produced by :func:`collect_facts` moments
    ago; the recheck verifies freshness and that the authorization's repo and
    runtime still match. ``stop_id``, when given, pins the exact row the
    caller judged resumable so a stop that replaced it is not cleared.
    Clearing a stop never extends the authorization — the next ``tick``
    re-runs every admission check regardless.
    """
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, required=True, at=at)
    document = _load_facts(facts)
    authorization = store.authorization()

    def recheck():
        return _facts_recheck(authorization, document, at)

    return store.resume(scope=scope, target=target or '', actor=actor,
                        reason=reason, recovery_basis=recovery_basis,
                        recheck=recheck, stop_id=stop_id, at=at)


def revoke_authorization(state_dir, *, auth_id=None, actor, reason, at=None):
    """Revoke the active scheduler authorization before its deadline."""
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, required=True, at=at)
    return store.revoke_authorization(auth_id=auth_id, actor=actor,
                                      reason=reason, at=at)


def rebind_runtime(state_dir, *, runtime_id, actor, reason, expected_repo,
                   expected_provider_identity, at=None):
    """Rebind the active authorization to a new runtimeId after an Orca restart.

    Delegates to :meth:`SchedulerStore.rebind_runtime`, keeping repo and
    providerIdentity fail-closed, preserving deadlineAt/startsUsed, and
    clearing only an active runtime-mismatch global stop in the same txn.
    """
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, required=True, at=at)
    return store.rebind_runtime(
        runtime_id=runtime_id,
        actor=actor,
        reason=reason,
        expected_repo=expected_repo,
        expected_provider_identity=expected_provider_identity,
        at=at,
    )


# --------------------------------------------------------- read-only views


def collect_facts(state_dir, *, at=None, policy=None):
    """A fresh read-only snapshot for resume rechecks and operator review."""
    at = _resolve_at(at)
    root = state_root(state_dir)
    store = _store(root, at=at)
    scheduler_status = store.status() if store is not None else None
    return {'schemaVersion': SCHEMA_VERSION, 'collectedAt': at,
            'stateDir': str(root),
            'authorization': (scheduler_status or {}).get('authorization'),
            'scheduler': {'present': store is not None,
                          'status': scheduler_status},
            'ledger': {'present': bool(_ledger_keys(root)),
                       'tasks': _ledger_reports(root, policy)}}


def collect_status(state_dir, *, policy=None, at=None):
    """Merge scheduler attempts and ledger tasks into one honest view.

    ``state`` prefers the scheduler row (the scheduling authority); when both
    stores know the attempt and disagree, ``stateMismatch`` is set and the
    divergence is listed in ``diagnostics`` instead of being papered over.
    ``at`` is the caller's clock for takeover-required evaluation; it defaults
    to the wall clock like every other read in this view.
    """
    moment = _resolve_at(at)
    root = state_root(state_dir)
    scheduler_status = (scheduler.SchedulerStore(root, read_only=True).status()
                        if (root / scheduler.STORE_RELATIVE).is_file() else None)
    reports = _ledger_reports(root, policy)

    by_task = {}
    for row in (scheduler_status or {}).get('attempts') or []:
        by_task.setdefault(row['taskKey'], []).append(row)

    keys = sorted(set(by_task) | set(reports))
    entries, diagnostics = [], []
    for key in keys:
        rows = by_task.get(key, [])
        srow = rows[-1] if rows else None
        report = reports.get(key) or {}
        lattempts = report.get('attempts') or []
        lattempt = lattempts[-1] if lattempts else None
        task = report.get('task') or {}
        scheduler_state = srow['state'] if srow else None
        ledger_state = lattempt['state'] if lattempt else None
        mismatch = scheduler_state is not None and ledger_state is not None \
            and scheduler_state != ledger_state
        if mismatch:
            diagnostics.append({'code': 'state_mismatch', 'taskKey': key,
                                'scheduler': scheduler_state,
                                'ledger': ledger_state})
        for item in report.get('diagnostics') or []:
            diagnostics.append({'taskKey': key, **item})
        hint = _change_delivery_hint(root, key, lattempt, policy) \
            if lattempt is not None else None
        entries.append({
            'taskKey': key,
            'taskFlow': _task_flow(report, lattempt),
            # AD6 (issue #701): the delivery-queue fold rides each entry so the
            # Center can project one consistent stage across every entry point.
            'deliveryQueue': report.get('deliveryQueue'),
            'issue': (srow or {}).get('issue', task.get('issue')),
            'repo': (srow or {}).get('repo', task.get('repo')),
            'title': task.get('title'),
            'issueUrl': task.get('issueUrl'),
            'providerIdentity': ((srow or {}).get('request') or {}).get('providerIdentity')
                               or task.get('providerIdentity'),
            'state': scheduler_state if srow is not None else ledger_state,
            'schedulerState': scheduler_state,
            'ledgerState': ledger_state,
            'stateMismatch': mismatch,
            'scheduler': srow,
            'ledger': lattempt,
            'occupancy': ({'issueClaim': srow['claim'],
                           'executionSlot': srow['slot'],
                           'reservation': srow['reservation']}
                          if srow is not None else (lattempt or {}).get('occupancy')),
            'attemptCount': {'scheduler': len(rows), 'ledger': len(lattempts)},
            **({'deliveryHint': hint, 'restartScope': hint['restartScope']}
               if hint else {}),
        })
        entries[-1].update(launch_fields(entries[-1]))
    _mark_takeover_required(root, entries, scheduler_status, at=moment)
    return {'schemaVersion': SCHEMA_VERSION, 'stateDir': str(root),
            'scheduler': {'present': scheduler_status is not None,
                          'status': scheduler_status},
            'ledger': {'present': bool(reports), 'tasks': reports},
            'tasks': entries, 'diagnostics': diagnostics}


def _task_flow(report, attempt):
    """Derived task-level flow for one status entry (issue #623).

    The live worktree HEAD is read only for terminal attempts — the states
    ``derive_task_flow`` can act on — plus a non-terminal attempt that already
    carries task records, which is how a re-verified reconcile-blocked attempt
    keeps head drift honest (issue #857). So a busy status view never pays a
    git call per live task. A flow failure degrades to ``None`` rather than
    breaking the whole status read.
    """
    if not isinstance(report, dict) or attempt is None:
        return None
    live = None
    attempt_id = attempt.get('attemptId')
    recorded = any(record.get('sourceAttemptId') in (None, attempt_id)
                   for record in report.get('records') or [])
    if attempt.get('state') in lifecycle.TERMINAL_STATES or recorded:
        path = (attempt.get('worktree') or {}).get('path')
        if isinstance(path, str) and path:
            live = taskflow.worktree_head(path)
    try:
        return taskflow.derive_task_flow(report, live_head=live)
    except (ValueError, OSError, KeyError, TypeError):
        return None


def launch_fields(entry):
    """Merged launchMode/pools/degradation facts for one status entry.

    The ledger attempt metadata wins; a scheduler request/mentor receipt fills
    missing fields for older ledgers, and unknown values stay unknown/None.
    """
    entry = entry if isinstance(entry, dict) else {}
    ledger = entry.get('ledger') if isinstance(entry.get('ledger'), dict) else {}
    row = entry.get('scheduler') if isinstance(entry.get('scheduler'), dict) else {}
    request = row.get('request') if isinstance(row.get('request'), dict) else {}
    recommendation = (ledger.get('recommendation')
                      if isinstance(ledger.get('recommendation'), dict) else {})
    worktree = ledger.get('worktree') if isinstance(ledger.get('worktree'), dict) else {}
    if not worktree and isinstance(row.get('worktree'), dict):
        worktree = row.get('worktree')
    mentor = worktree.get('mentor') if isinstance(worktree.get('mentor'), dict) else {}
    request_mentor = request.get('mentor') if isinstance(request.get('mentor'), dict) else {}

    mode = ledger.get('launchMode')
    if mode not in ('single', 'mentored'):
        mode = request.get('launchMode')
    if mode not in ('single', 'mentored'):
        auth = ledger.get('authorization') if isinstance(ledger.get('authorization'), dict) else {}
        mode = auth.get('launchMode')
    if mode not in ('single', 'mentored'):
        mode = 'unknown'

    def _text(value):
        return value if isinstance(value, str) and value.strip() else None

    worker_pool = (_text(ledger.get('workerPool'))
                   or _text(request.get('workerPool'))
                   or _text(request.get('poolId'))
                   or _text(row.get('poolId'))
                   or _text(recommendation.get('poolId')))
    mentor_pool = (_text(ledger.get('mentorPool'))
                   or _text(request.get('mentorPool'))
                   or _text(request_mentor.get('poolId'))
                   or _text(mentor.get('mentorPoolId')))
    degraded = (ledger.get('degradedToSingle') is True
                or request.get('degradedToSingle') is True
                or mentor.get('status') == 'degraded')
    reason = (_text(ledger.get('degradationReason'))
              or _text(request.get('degradationReason'))
              or (_text(mentor.get('reason')) if mentor.get('status') == 'degraded' else None))
    return {
        'launchMode': mode,
        'workerPool': worker_pool,
        'mentorPool': mentor_pool,
        'degradedToSingle': bool(degraded),
        'degradationReason': reason if degraded else None,
    }


def _launch_text(entry):
    fields = launch_fields(entry)
    parts = ['launchMode=%s' % fields['launchMode']]
    if fields['workerPool']:
        parts.append('workerPool=`%s`' % fields['workerPool'])
    if fields['mentorPool']:
        parts.append('mentorPool=`%s`' % fields['mentorPool'])
    if fields['degradedToSingle']:
        parts.append('degradedToSingle=true')
        if fields['degradationReason']:
            parts.append('原因 `%s`' % fields['degradationReason'])
    if fields['launchMode'] == 'unknown' and not fields['workerPool'] \
            and not fields['mentorPool'] and not fields['degradedToSingle']:
        return None
    return '（%s）' % ' · '.join(parts)


def occupied_task_keys(status):
    return {entry['taskKey'] for entry in status['tasks']
            if any((entry['occupancy'] or {}).get(key) == 'held'
                   for key in ('executionSlot', 'reservation'))}


def _mark_takeover_required(root, entries, scheduler_status, *, at):
    """Flag NeedsDecision mentor escalations no resume path can clear (#719).

    A held attempt whose recorded grant was revoked, superseded by an
    incompatible grant or whose runtime lineage cannot be audited keeps its
    slot forever; ``requiresTakeover`` names the unrecoverable blocker codes
    so status readers see takeover/cancel is required instead of a silent
    ``concurrency_full`` spin. Deliberately not a ``diagnostics`` entry:
    diagnostics feed ``unattributed_occupancy``, and this occupancy is
    attributed — it is stuck, not unaccounted for.
    """
    database = root / scheduler.STORE_RELATIVE
    if not database.is_file() or database.is_symlink():
        return
    try:
        store = scheduler.SchedulerStore(root, read_only=True, clock=lambda: at)
    except (ValueError, OSError, KeyError, TypeError, sqlite3.Error):
        return
    auth = (scheduler_status or {}).get('authorization')
    stops = (scheduler_status or {}).get('stops') or []
    for entry in entries:
        if entry.get('state') != 'NeedsDecision':
            continue
        srow, lattempt = entry.get('scheduler'), entry.get('ledger')
        if not srow or not lattempt:
            continue
        detail = (_last_transition(lattempt, 'NeedsDecision') or {}).get('detail') or {}
        if (detail.get('card') or {}).get('type') != 'mentor_escalate':
            continue
        reasons = sorted({blocker['code'] for blocker in mentor_resume_blocker_details(
            store, srow, lattempt, detail, auth, stops, at, None)
            if blocker['code'] in DECISION_BLOCKER_UNRECOVERABLE})
        if reasons:
            entry['requiresTakeover'] = reasons


def unattributed_occupancy(status):
    if status['diagnostics']:
        return True
    occupied = occupied_task_keys(status)
    for entry in status['tasks']:
        scheduler_attempt, ledger_attempt = entry['scheduler'], entry['ledger']
        if entry['taskKey'] in occupied and (
                not scheduler_attempt or not ledger_attempt
                or scheduler_attempt['attemptId'] != ledger_attempt['attemptId']):
            return True
    return False


# ------------------------------------------------------------- morning report


COCKPIT_DAY_MS = 24 * 60 * 60 * 1000
COCKPIT_WEEK_MS = 7 * COCKPIT_DAY_MS
COCKPIT_TOP_FAILURES = 5
COCKPIT_OVERDUE_LIMIT = 5
# Terminal states that count as a failed attempt for the cockpit failure rate;
# Cancelled (operator action) and ManualTakeover (human handoff) end the
# attempt without being a failure, and stay visible as their own counters.
COCKPIT_FAILED_STATES = frozenset({'Failed', 'Rejected'})


def _percentile(sorted_values, q):
    """Nearest-rank percentile of an ascending list; None when empty.

    Half-up rounding matches the renderer's ``Math.round`` so the Markdown
    report and the cockpit UI never disagree on the same samples.
    """
    if not sorted_values:
        return None
    index = min(len(sorted_values) - 1,
                max(0, int(q * (len(sorted_values) - 1) + 0.5)))
    return sorted_values[index]


def _lead_ms(attempt):
    """End-to-end lead time for a delivered attempt, or None when unrecorded."""
    timeline = attempt.get('timeline') or {}
    start = timeline.get('startedAt')
    if not _number(start):
        start = timeline.get('createdAt')
    end = timeline.get('deliveredAt')
    if not _number(end):
        end = timeline.get('endedAt')
    if not (_number(start) and _number(end)) or end < start:
        return None
    return end - start


def _attempt_delivered(attempt):
    return attempt.get('state') == 'Accepted'


def _window_rows(rows, start, end):
    """Ledger rows with a terminal or delivery event in [start, end]."""
    out = []
    for row in rows:
        timeline = (row[2].get('timeline') or {})
        stamps = [timeline.get('endedAt'), timeline.get('deliveredAt')]
        if any(_number(stamp) and start <= stamp <= end for stamp in stamps):
            out.append(row)
    return out


def _window_stats(rows, start, end):
    """Windowed cockpit counters; every rate keeps its raw numerator/denominator."""
    stats = {'delivered': 0, 'merged': 0, 'ended': 0, 'failed': 0,
             'cancelled': 0, 'takeover': 0,
             'zeroTouch': 0, 'assisted': 0, 'unknownTouch': 0,
             'leadTimes': []}
    for _key, _task, attempt in _window_rows(rows, start, end):
        state = attempt.get('state')
        timeline = attempt.get('timeline') or {}
        ended = _number(timeline.get('endedAt'))
        if ended and start <= timeline['endedAt'] <= end:
            stats['ended'] += 1
            if state in COCKPIT_FAILED_STATES:
                stats['failed'] += 1
            elif state == 'Cancelled':
                stats['cancelled'] += 1
            elif state == 'ManualTakeover':
                stats['takeover'] += 1
        if _attempt_delivered(attempt):
            delivered_at = timeline.get('deliveredAt')
            stamp = delivered_at if _number(delivered_at) else timeline.get('endedAt')
            if not (_number(stamp) and start <= stamp <= end):
                continue
            stats['delivered'] += 1
            merge = ((attempt.get('evidence') or {}).get('merge') or {})
            if (merge.get('summary') or {}).get('merged') is True:
                stats['merged'] += 1
            human = attempt.get('humanInterventions') or {}
            count = human.get('count')
            if count == 0:
                stats['zeroTouch'] += 1
            elif _number(count) and count > 0:
                stats['assisted'] += 1
            else:
                stats['unknownTouch'] += 1
            lead = _lead_ms(attempt)
            if lead is not None:
                stats['leadTimes'].append(lead)
    return stats


def _lead_summary(lead_times):
    values = sorted(lead_times)
    return {'p50Ms': _percentile(values, 0.5),
            'meanMs': (sum(values) / len(values)) if values else None,
            'p90Ms': _percentile(values, 0.9),
            'n': len(values)}


def _daily_stats(rows, at):
    """Seven day buckets ending at ``at``, oldest first, for sparklines."""
    days = []
    for index in range(6, -1, -1):
        end = at - index * COCKPIT_DAY_MS
        start = end - COCKPIT_DAY_MS
        stats = _window_stats(rows, start, end)
        days.append({'delivered': stats['delivered'],
                     'ended': stats['ended'],
                     'failed': stats['failed'],
                     'zeroTouch': stats['zeroTouch'],
                     'lead': _lead_summary(stats['leadTimes'])})
    return days


def cockpit_stats(status, *, at=None):
    """Structured cockpit metrics over the unified ledger, for report + Center.

    Pure read over an already-collected ``collect_status`` result: windows are
    ``day`` (24h) and ``week`` (7d) ending at ``at``; ``daily`` holds the seven
    day buckets behind the sparklines; ``topFailures`` and ``attention`` feed
    the exception-first band. Every rate ships its raw counts so callers can
    aggregate across projects without re-deriving percentages.
    """
    at = _resolve_at(at)
    reports = ((status or {}).get('ledger') or {}).get('tasks') or {}
    rows = [(key, report.get('task') or {}, attempt)
            for key, report in reports.items()
            for attempt in (report.get('attempts') or [])]

    week_start = at - COCKPIT_WEEK_MS
    failures = {}
    for key, task, attempt in _window_rows(rows, week_start, at):
        if attempt.get('state') not in COCKPIT_FAILED_STATES:
            continue
        code = ((attempt.get('failure') or {}).get('code')) or 'unknown'
        entry = failures.setdefault(code, {'code': code, 'count': 0,
                                           'issue': None, 'taskKey': None})
        entry['count'] += 1
        if entry['issue'] is None:
            entry['issue'] = task.get('issue')
            entry['taskKey'] = key
    top_failures = sorted(failures.values(),
                          key=lambda item: (-item['count'], item['code']))

    attention_count = 0
    longest_wait = None
    overdue = []
    for entry in (status or {}).get('tasks') or []:
        if entry.get('state') not in HUMAN_ATTENTION_STATES:
            continue
        attention_count += 1
        if entry.get('state') != 'NeedsDecision':
            continue
        request = _last_transition(entry.get('ledger'), 'NeedsDecision') or {}
        entered = request.get('at')
        if not _number(entered):
            continue
        waited = at - entered
        longest_wait = waited if longest_wait is None else max(longest_wait, waited)
        if waited >= DECISION_REMINDER_MS:
            overdue.append({'taskKey': entry.get('taskKey'),
                            'issue': entry.get('issue'),
                            'waitedMs': waited})
    overdue.sort(key=lambda item: -item['waitedMs'])

    return {'generatedAt': at,
            'day': _window_stats(rows, at - COCKPIT_DAY_MS, at),
            'week': _window_stats(rows, week_start, at),
            'daily': _daily_stats(rows, at),
            'topFailures': top_failures[:COCKPIT_TOP_FAILURES],
            'attention': {'count': attention_count,
                          'longestWaitMs': longest_wait,
                          'overdueCount': len(overdue),
                          'overdue': overdue[:COCKPIT_OVERDUE_LIMIT]}}


def _pct(part, whole):
    return '%d%%（%d/%d）' % (round(part * 100 / whole), part, whole) \
        if whole else '—（0/0）'


def _cockpit_duration(ms):
    return _duration(ms) if _number(ms) else '—'


def _cockpit_lines(cockpit):
    """Markdown bullets for the cockpit block; '—' whenever a sample is empty."""
    day, week = cockpit['day'], cockpit['week']
    day_lead = _lead_summary(day['leadTimes'])
    week_lead = _lead_summary(week['leadTimes'])
    lines = ['## 运行座舱（24h 窗口 · 对比 7d 基线）', '']
    lines.append('- Issue 吞吐：24h 完成（Accepted）**%d** 项，7d 合计 %d（日均 %.1f）'
                 % (day['delivered'], week['delivered'], week['delivered'] / 7))
    lines.append('- 任务失败率（24h）：**%s**；7d 基线 %s（结束 %d 中失败 %d）'
                 % (_pct(day['failed'], day['ended']),
                    _pct(week['failed'], week['ended']),
                    week['ended'], week['failed']))
    touch_den = day['zeroTouch'] + day['assisted'] + day['unknownTouch']
    lines.append('- 一次通过率（Zero-touch）：**%s**（交付 %d：零干预 %d · 人工 %d · 未知 %d）；'
                 '人工接管终态 24h %d 次 / 7d %d 次'
                 % (_pct(day['zeroTouch'], touch_den), day['delivered'],
                    day['zeroTouch'], day['assisted'], day['unknownTouch'],
                    day['takeover'], week['takeover']))
    lines.append('- 交付耗时（24h 交付）：P50 %s · 均值 %s · P90 %s（n=%d）；'
                 '7d：P50 %s · 均值 %s · P90 %s（n=%d）'
                 % (_cockpit_duration(day_lead['p50Ms']),
                    _cockpit_duration(day_lead['meanMs']),
                    _cockpit_duration(day_lead['p90Ms']), day_lead['n'],
                    _cockpit_duration(week_lead['p50Ms']),
                    _cockpit_duration(week_lead['meanMs']),
                    _cockpit_duration(week_lead['p90Ms']), week_lead['n']))
    causes = ['`%s` ×%d' % (item['code'], item['count'])
              for item in cockpit['topFailures']]
    attention = cockpit['attention']
    if attention['overdue']:
        causes.append('等待超时 ≥12h ×%d' % attention['overdueCount'])
    if causes:
        lines.append('- 异常归因（7d 窗口）：%s' % ' · '.join(causes))
    lines.append('')
    return lines


def _pull_request_index(document):
    """issue number -> linked pull requests, from a plan snapshot document."""
    if not isinstance(document, dict):
        return {}
    snapshot = document.get('snapshot') \
        if isinstance(document.get('snapshot'), dict) else document
    index = {}
    for pr in snapshot.get('pullRequests') or []:
        if not isinstance(pr, dict):
            continue
        linked = pr.get('linkedIssues')
        if linked is None:
            linked = sorted({int(match.group(1)) for match in
                             planner.PR_REFERENCE.finditer(pr.get('body') or '')})
        for number in linked:
            if type(number) is int and number > 0:
                index.setdefault(number, []).append({
                    'number': pr.get('number'), 'title': pr.get('title'),
                    'url': pr.get('url'), 'state': pr.get('state')})
    return index


def _iso(ms):
    if not _number(ms):
        return '未知'
    import datetime
    return datetime.datetime.fromtimestamp(
        ms / 1000, tz=datetime.timezone.utc).strftime('%Y-%m-%d %H:%M UTC')


def _duration(ms):
    if not _number(ms) or ms < 0:
        return '未知'
    minutes = int(ms // 60000)
    days, minutes = divmod(minutes, 24 * 60)
    hours, minutes = divmod(minutes, 60)
    if days:
        return '%d天%d小时' % (days, hours)
    if hours:
        return '%d小时%d分' % (hours, minutes)
    return '%d分' % max(minutes, 1)


def _worktree_text(attempt):
    worktree = (attempt or {}).get('worktree') or {}
    path = worktree.get('path')
    if not path:
        return None
    branch = worktree.get('branch')
    return '`%s`%s' % (path, '（%s）' % branch if branch else '')


def _pr_text(prs, issue):
    links = []
    for pr in (prs or {}).get(issue) or []:
        number, url = pr.get('number'), pr.get('url')
        if not (type(number) is int and isinstance(url, str) and url):
            continue
        state = pr.get('state')
        suffix = '（%s）' % state if state and state != 'open' else ''
        links.append('[PR #%d](%s)%s' % (number, url, suffix))
    return ' · '.join(links) if links else ''


def _issue_text(entry):
    issue, title, url = entry.get('issue'), entry.get('title'), entry.get('issueUrl')
    label = '#%s %s' % (issue, title) if title else '#%s' % issue
    if isinstance(url, str) and url:
        return '[%s](%s)' % (label, url)
    return label


def _attempt_id(entry):
    scheduler_row = entry.get('scheduler') or {}
    ledger = entry.get('ledger') or {}
    attempt_id = scheduler_row.get('attemptId') or ledger.get('attemptId')
    return '`%s`' % attempt_id[:8] if attempt_id else 'attempt 未知'


def _evidence_dir(entry):
    ledger = entry.get('ledger') or {}
    task_key = entry.get('taskKey')
    attempt_id = ledger.get('attemptId')
    change = (ledger.get('evidence') or {}).get('change')
    if not (task_key and attempt_id and change):
        return None
    return 'ledger/tasks/%s/%s' % (task_key, change.get('path', ''))


def _entry_lines(entry, prs, at):
    """One markdown bullet for the entry's current state, or None."""
    state = entry.get('state')
    section = _STATE_SECTION.get(state)
    if section is None:
        return None
    ledger = entry.get('ledger') or {}
    scheduler_row = entry.get('scheduler') or {}
    head = [_issue_text(entry), _attempt_id(entry)]
    launch_text = _launch_text(entry)
    if launch_text:
        head.append(launch_text)
    worktree = _worktree_text(ledger) or _worktree_text(scheduler_row)
    if worktree:
        head.append('工作区 %s' % worktree)
    pr = _pr_text(prs, entry.get('issue'))

    if section == 'review':
        if not ledger:
            return '- %s — 账本记录缺失' % ' · '.join(head)
        change = (ledger.get('evidence') or {}).get('change') or {}
        head_sha = (change.get('summary') or {}).get('headSha')
        verification = _latest_verification_summary(ledger, head_sha)
        verification_entry = _latest_verification_entry(ledger, head_sha)
        evidence_dir = _evidence_dir(entry)
        parts = []
        if verification:
            parts.append('验证 `%s` @ `%s`（%s）' % (
                'passed' if verification.get('passed') else 'failed',
                str(verification.get('headSha') or '')[:12],
                verification.get('command') or '命令未知'))
        if verification_entry and verification_entry.get('path'):
            parts.append('验证证据 `ledger/tasks/%s/%s`' % (
                entry.get('taskKey'), verification_entry['path']))
        if evidence_dir:
            parts.append('变更证据 `%s`' % evidence_dir)
        hint = (entry.get('deliveryHint')
                if isinstance(entry.get('deliveryHint'), dict)
                else summary_delivery_hint(change.get('summary') or {}))
        hint_text = _delivery_hint_text(hint)
        if hint_text:
            parts.append('离线验证已过，合并后交付提示：%s' % hint_text)
        if pr:
            parts.append(pr)
        return '- %s — %s' % (' · '.join(head), ' · '.join(parts))

    if section == 'decision':
        request = _last_transition(ledger, 'NeedsDecision') or {}
        detail = request.get('detail') or {}
        entered = request.get('at')
        waited = at - entered if _number(entered) else None
        parts = ['等待 %s' % _duration(waited)]
        question = detail.get('question')
        parts.append('问题：%s' % question if question else '问题未记录')
        if waited is not None and waited >= DECISION_ESCALATION_MS:
            parts.append('**已等待 ≥24小时：自动推进持续暂停，可接管或安全取消**')
        elif waited is not None and waited >= DECISION_REMINDER_MS:
            parts.append('**已等待 ≥12小时**')
        valid_until = detail.get('validUntil')
        if _number(valid_until):
            parts.append('有效期 %s%s' % (
                _iso(valid_until),
                '（已过，将转 Blocked）' if at >= valid_until else ''))
        if pr:
            parts.append(pr)
        return '- %s — %s' % (' · '.join(head), ' · '.join(parts))

    if section == 'blocked':
        failure = ledger.get('failure') or {}
        reason = failure.get('code') or scheduler_row.get('lastReason') \
            or scheduler_row.get('launchReason')
        detail = failure.get('detail')
        parts = [str(reason) if reason else '原因未知']
        if detail:
            parts.append(str(detail))
        if pr:
            parts.append(pr)
        return '- %s — %s' % (' · '.join(head), ' · '.join(parts))

    if section == 'takeover':
        transition = _last_transition(ledger, 'ManualTakeover') or {}
        reason = transition.get('reason')
        parts = ['人工持有']
        if reason:
            parts.append(str(reason))
        if pr:
            parts.append(pr)
        return '- %s — %s' % (' · '.join(head), ' · '.join(parts))

    if section == 'failed':
        failure = ledger.get('failure') or {}
        parts = []
        if failure.get('code'):
            parts.append('%s：%s' % (failure['state'], failure['code']))
        elif scheduler_row.get('lastReason'):
            parts.append(str(scheduler_row['lastReason']))
        if (ledger.get('occupancy') or {}).get('allowAutoRetry') is False \
                or scheduler_row.get('allowAutoRetry') is False:
            parts.append('allowAutoRetry=false')
        if failure.get('detail'):
            parts.append(str(failure['detail']))
        if pr:
            parts.append(pr)
        return '- %s — %s' % (' · '.join(head), ' · '.join(parts) or '无记录原因')

    if section == 'accepted':
        merge = (ledger.get('evidence') or {}).get('merge') or {}
        merged = (merge.get('summary') or {}).get('merged')
        parts = ['审查已接受']
        if merged is True:
            parts.append('已合并 `%s`' % str((merge.get('summary') or {}).get('commit'))[:12])
        elif merged is False:
            parts.append('未合并')
        change_summary = ((ledger.get('evidence') or {}).get('change') or {}).get('summary') or {}
        hint = (entry.get('deliveryHint')
                if isinstance(entry.get('deliveryHint'), dict)
                else summary_delivery_hint(change_summary))
        hint_text = _delivery_hint_text(hint)
        if hint_text:
            parts.append('交付提示：%s' % hint_text)
        if pr:
            parts.append(pr)
        return '- %s — %s' % (' · '.join(head), ' · '.join(parts))

    # running
    parts = [str(state)]
    pool = scheduler_row.get('poolId') or (ledger.get('recommendation') or {}).get('poolId')
    if pool:
        parts.append('池 `%s`' % pool)
    started = (ledger.get('timeline') or {}).get('startedAt')
    if _number(started):
        parts.append('已运行 %s' % _duration(at - started))
    if pr:
        parts.append(pr)
    return '- %s — %s' % (' · '.join(head), ' · '.join(parts))


def morning_report(state_dir, *, snapshot=None, at=None, status=None, policy=None):
    """Render the Markdown morning report; pure read, no writes.

    ``status`` lets a caller that already ran :func:`collect_status` reuse the
    same read instead of scanning the ledger twice (the decision center does).

    Sections follow development-plan.md AE-10: starts used, pause reasons,
    pending review, pending decisions with cross-session wait and 12h/24h
    reminders, blocked/unconfirmed work, failures and takeovers — each with
    its workspace and verification evidence, and a PR link only when the
    supplied plan snapshot actually links one.
    """
    at = _resolve_at(at)
    status = status if status is not None else collect_status(state_dir, policy=policy)
    prs = _pull_request_index(snapshot)
    grouped = {name: [] for name, _ in REPORT_SECTIONS}
    for entry in status['tasks']:
        section = _STATE_SECTION.get(entry.get('state'))
        if section is None:
            continue
        line = _entry_lines(entry, prs, at)
        if line is not None:
            grouped[section].append(line)

    scheduler_status = ((status.get('scheduler') or {}).get('status')) or {}
    authorization = scheduler_status.get('authorization')
    attention = sum(1 for entry in status['tasks']
                    if entry.get('state') in HUMAN_ATTENTION_STATES)

    lines = ['# Auto Evolve · 晨报', '']
    lines.append('- 生成：%s（state-dir `%s`）' % (_iso(at), status['stateDir']))
    if authorization:
        deadline = authorization.get('deadlineAt')
        deadline_text = _iso(deadline)
        if _number(deadline):
            deadline_text += '（剩余 %s）' % _duration(deadline - at) \
                if at < deadline else '（已过期）'
        lines.append('- 授权：`%s` @ `%s` · 已开工 %s/%s · 截止 %s' % (
            authorization.get('repo'), authorization.get('runtimeId'),
            authorization.get('startsUsed'), authorization.get('maxStarts'),
            deadline_text))
    else:
        lines.append('- 授权：无活动授权')
    occupancy = scheduler_status.get('occupancy')
    if occupancy:
        lines.append('- 占用：认领 %(activeClaims)s，执行槽 %(heldSlots)s，配额预留 %(heldReservations)s'
                     % occupancy)
    stops = scheduler_status.get('stops') or []
    if stops:
        lines.append('- 暂停：%d 项' % len(stops))
        for stop in stops:
            scope = '%s/%s' % (stop.get('scope'), stop.get('target') or '—') \
                if stop.get('target') else stop.get('scope')
            lines.append('  - `%s` %s：%s（触发于 %s，已 %s）' % (
                scope, stop.get('code'), stop.get('reason'),
                _iso(stop.get('triggeredAt')),
                _duration(at - stop['triggeredAt'])
                if _number(stop.get('triggeredAt')) else '未知'))
    else:
        lines.append('- 暂停：无')
    lines.append('- 人工积压：%d/%d（待审 + 待决策 + 阻塞，按任务去重；通知不计入）'
                 % (attention, scheduler.HUMAN_BACKLOG_LIMIT))
    mismatched = [d for d in status['diagnostics']
                  if d.get('code') == 'state_mismatch']
    if mismatched:
        lines.append('- 警告：%d 个任务两侧状态不一致，已在 `status` 中列出' % len(mismatched))
    lines.append('')

    lines.extend(_cockpit_lines(cockpit_stats(status, at=at)))

    for name, title in REPORT_SECTIONS:
        rows = grouped[name]
        lines.append('## %s（%d）' % (title, len(rows)))
        lines.extend(rows or ['- 无'])
        lines.append('')
    return '\n'.join(lines).rstrip() + '\n'
