"""Scheduler attempt lifecycle: reservations, launches, settlement, reconcile, takeover and retry licensing."""
import sqlite3
import auto_evolve_capacity as occupancy
import auto_evolve_lifecycle as lifecycle
import auto_evolve_plan as planner
from auto_evolve_scheduler_common import (
    DEFAULT_MAX_SNAPSHOT_AGE_MS,
    DEPENDENCY_STATE_VALUES,
    MENTORED_FALLBACK_REASON,
    RECONCILE_BLOCK_AFTER_MS,
    RECONCILE_STATES,
    SCHEMA_VERSION,
    SchedulerError,
    UNKNOWN_RESULT_STOP_CODE,
    _IDENTITY_OR_STORAGE_CODES,
    _UNCERTAIN_STATES,
    _at,
    _integer,
    _issue_evidence_digest,
    _json,
    _load,
    _mentored_failure_threshold,
    _text,
    _window_reasons,
    normalize_launch_outcome,
    require,
)
from auto_evolve_scheduler_store import (
    _attempt_row,
    authorization_policy,
)


def _row_occupancy(row):
    """The three occupancy answers a stored attempts row currently holds."""
    return {'issueClaim': row['claim'], 'executionSlot': row['slot'],
            'reservation': row['reservation']}


class _AttemptMethods:
    """SchedulerStore methods for the scheduler attempt lifecycle layer."""

    @staticmethod
    def _launch_worktree(connection, attempt_id):
        event = connection.execute(
            "SELECT detail FROM events WHERE attempt_id = ? AND kind = 'launch-receipt' "
            "ORDER BY seq LIMIT 1", (attempt_id,)).fetchone()
        receipt = (_load(event['detail']).get('outcome') or {}) if event else {}
        return receipt.get('worktree')

    def _parallel_constraint(self, connection, held, pool_id):
        if not held or not pool_id:
            return None
        launches = []
        handles = set()
        for row in held:
            if (row['poolId'] != pool_id or row['state'] != 'Running'
                    or row['identityStatus'] != 'verified'):
                return None
            original = self._launch_worktree(connection, row['attemptId'])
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

    def _mentor_window_reasons(self, connection, held, pool, scope, at, max_age, pool_id):
        # The unrestricted host read has no Worker launch echo. Count only
        # live Mentors traceable to a verified pair's original receipt.
        handles = set()
        for row in held:
            request = row.get('request') or {}
            tree = row.get('worktree') or {}
            mentor = tree.get('mentor') or {}
            if (row['state'] != 'Running' or row['identityStatus'] != 'verified'
                    or request.get('launchMode') != 'mentored'
                    or (request.get('mentor') or {}).get('poolId') != pool_id
                    or not isinstance(mentor, dict) or mentor.get('status') != 'active'
                    or mentor.get('mentorPoolId') != pool_id or mentor.get('mentorClosed')
                    or (tree.get('mentorRecycle') or {}).get('closed')):
                continue
            handle = mentor.get('mentorHandle')
            original = self._launch_worktree(connection, row['attemptId'])
            # The watch loop updates workerTask after launch. Only the pair
            # identity and active status must match the original receipt.
            initial = original.get('mentor') if isinstance(original, dict) else None
            identity = ('status', 'runId', 'mentorHandle', 'mentorPoolId',
                        'mentorCandidateId', 'workerHandle')
            if (not isinstance(handle, str) or not handle or handle in handles
                    or handle == tree.get('agentTerminalHandle')
                    or mentor.get('workerHandle') != tree.get('agentTerminalHandle')
                    or not isinstance(initial, dict) or not original.get('id')
                    or original['id'] != tree.get('id')
                    or any(not initial.get(k) or initial[k] != mentor.get(k) for k in identity)):
                return [{'code': 'in_flight_unattributed'}]
            handles.add(handle)
        count = len(handles)
        reasons = _window_reasons(pool, scope, at, max_age, pool_id=pool_id,
                                  mentor_count=count)
        if count and not reasons:
            limit = pool.get('maxConcurrency')
            if (pool.get('source') != 'live_quota' or pool.get('poolId') != pool_id
                    or type(limit) is not int):
                return [{'code': 'in_flight_unattributed'}]
            if count >= min(limit, scope.get('poolConcurrency', {}).get(pool_id, limit)):
                return [{'code': 'pool_held', 'detail': 'mentor_capacity'}]
        return reasons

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
                        'pool_snapshot_missing', {'mentorPool': mentor_pool})
                scope = _load(auth['scope'])
                reasons = self._mentor_window_reasons(
                    connection, held, mentor_pool_snapshot, scope, at, max_age, mentor_pool)
                if reasons:
                    raise SchedulerError(reasons[0]['code'],
                                         {'mentorPool': mentor_pool, 'reasons': reasons})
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
                and request.get('agent') != 'trae'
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

    def attempts(self):
        with self._transaction() as connection:
            rows = connection.execute(
                'SELECT * FROM attempts ORDER BY rowid').fetchall()
            return [_attempt_row(row) for row in rows]

    def release_blocked_slot(self, attempt_id, *, reason, evidence=None, at=None):
        """Free a reconcile-blocked attempt's execution slot and reservation.

        The attempt keeps its ``Blocked`` state, its issue claim and its whole
        audit trail: only the two occupied resources move to the occupancy a
        verified, review-pending attempt holds, so the pool stops paying for a
        round that has already finished (issue #857). Idempotent — a second
        call for an already released row is a duplicate, never a second write.
        """
        reason = _text(reason, 'release_reason_required')
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            row = self._attempt_locked(connection, attempt_id)
            require(row['state'] == 'Blocked', 'release_state_not_allowed',
                    row['state'])
            if row['slot'] != 'held' and row['reservation'] != 'held':
                return {'attemptId': attempt_id, 'state': row['state'],
                        'occupancy': _row_occupancy(row), 'duplicate': True}
            occupancy = lifecycle.occupancy_for('ReadyForReview')
            connection.execute(
                '''UPDATE attempts SET slot = ?, reservation = ?, last_reason = ?,
                       updated_at = ? WHERE attempt_id = ?''',
                (occupancy['executionSlot'], occupancy['reservation'],
                 reason, at, attempt_id))
            self._event(connection, 'slot-released', attempt_id=attempt_id, at=at,
                        reason=reason, evidence=evidence or {})
            released = self._attempt_locked(connection, attempt_id)
            return {'attemptId': attempt_id, 'state': released['state'],
                    'occupancy': _row_occupancy(released),
                    'duplicate': False}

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

