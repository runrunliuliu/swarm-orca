"""Scheduler tick engine: candidate rounds, stop evaluation, recovery and ledger snapshots."""
import fcntl
import os
import uuid
import auto_evolve_capacity as occupancy
import auto_evolve_goals as goals_module
import auto_evolve_lifecycle as lifecycle
import auto_evolve_plan as planner
import auto_evolve_recovery as recovery
from auto_evolve_scheduler_common import (
    CANDIDATE_CHECK_MAX,
    CANDIDATE_ROUND_BUDGET_MS,
    CLOCK_SKEW_MS,
    COLLECT_SHORT_CIRCUIT_REASONS,
    CONSECUTIVE_FAILURE_LIMIT,
    DEFAULT_TICK_PERIOD_MS,
    FAILURE_STATES,
    HUMAN_BACKLOG_LIMIT,
    MENTORED_DEGRADATION_REASONS,
    POOL_STOP_CODES,
    RECONCILE_STATES,
    RUNTIME_MISMATCH_STOP_REASON,
    SCHEMA_VERSION,
    STOP_CODES,
    STOP_SCOPES,
    SUCCESS_STATES,
    SchedulerError,
    TRANSIENT_GLOBAL_STOP_CODES,
    TRANSIENT_POOL_STOP_CODES,
    UNKNOWN_RESULT_STOP_CODE,
    _backlog_count,
    _cooldown_ms,
    _issue_evidence_digest,
    _json,
    _load,
    _max_snapshot_age,
    _number,
    _plan_summary,
    _pool_snapshot,
    _reservation_buffers,
    _window_reasons,
    build_launch_request,
    classify_candidate_failure,
    normalize_launch_outcome,
    require,
)
from auto_evolve_scheduler_store import (
    _attempt_row,
    _authorization_row,
    _emergency_auth_row,
    _stop_row,
    extract_snapshot_dependency_observations,
    merge_dependency_states,
    plan_dependency_states,
)

class _RoundMethods:
    """SchedulerStore methods for the scheduler tick engine layer."""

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
                    target = row['target']
                    mentor_quota = fresh.get('mentorQuotaDecision')
                    mentor = (auth.get('launchMode') == 'mentored' and held
                              and target != held[0]['poolId'])
                    pool_snapshot = _pool_snapshot(fresh, target, mentor=mentor)
                    if pool_snapshot is None:
                        continue
                    if mentor:
                        healthy = global_healthy
                        if mentor_quota is not None:
                            decided_at = mentor_quota.get('decidedAt')
                            healthy = _number(decided_at) and 0 <= at - decided_at <= max_age
                        if not healthy or self._mentor_window_reasons(
                                connection, held, pool_snapshot, auth['scope'], at,
                                max_age, target):
                            continue
                    else:
                        capacity = occupancy.capacity(
                            auth.get('scope'), held, planner.concurrency_limits(fresh['authorization']),
                            pool_id=target, blocked=fresh.get('schedulerOccupancyBlocked') is True)
                        constraint = self._parallel_constraint(connection, held, target)
                        if (capacity['reason'] or (held and constraint is None)) or _window_reasons(
                                pool_snapshot, auth.get('scope'), at, max_age,
                                pool_id=target, constraint=constraint):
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
                    **({'traeHook': item['traeHook']} if 'traeHook' in item else {}),
                    # The terminal liveness this round already observed. The
                    # decision center quotes it as host evidence for the
                    # reconcile-blocked exit, so a later operator click never
                    # has to trust its own claim about the agent (issue #857).
                    'terminal': (
                        {key: terminal[key] for key in ('gone', 'exited')
                         if key in terminal}
                        if isinstance(terminal := item.get('terminal'), dict)
                        else None),
                    'agentStatus': (
                        {'isRunningAgent': status.get('isRunningAgent'),
                         'status': status.get('status')}
                        if isinstance(status := item.get('agentStatus'), dict)
                        else None),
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
        if 'traeHook' in plan:
            detail['traeHook'] = plan['traeHook']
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

        # Issue #821: collect proved from local scheduler state alone that
        # this round cannot launch, so it skipped the remote snapshot. The
        # marker reproduces the result the full collect would have reached:
        # an active stop still pauses first, otherwise no_launch.
        short_circuit = fresh.get('schedulerShortCircuit')
        if isinstance(short_circuit, str) \
                and short_circuit in COLLECT_SHORT_CIRCUIT_REASONS:
            capacity = fresh.get('schedulerCapacity')
            capacity = capacity if isinstance(capacity, dict) else {}
            plan_summary = {
                'status': 'waiting', 'launchable': 0, 'recommended': None,
                'reasons': [{'code': short_circuit}],
                'concurrency': {**capacity, 'available': 0},
            }
            stop = self._blocking_stop_for(
                fresh.get('schedulerShortCircuitPool'), repo=auth['repo'])
            if stop is not None:
                return {'action': 'paused', 'reason': stop['code'], 'stop': stop,
                        'plan': plan_summary, 'settled': settled, 'at': at}
            return {'action': 'no_launch', 'reason': short_circuit,
                    'plan': plan_summary, 'settled': settled, 'at': at}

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
                if code in planner.TRAE_HOOK_SKIPS:
                    checks[-1]['nextAction'] = planner.TRAE_HOOK_REPAIR
                return 'continue'
            if category == 'local':
                record_skip(issue, task_key, 'local', code, consumed=consumed)
                return 'continue'
            if category == 'pool':
                pool_target = pool_id
                if isinstance(detail, dict) and detail.get('mentorPool') == mentor_pool_id:
                    pool_target = mentor_pool_id or pool_id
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
                mentor_pool_snapshot = _pool_snapshot(fresh, mentor_pool_id, mentor=True)
                if mentor_pool_snapshot is None:
                    self.pause(scope='pool', target=mentor_pool_id,
                               code='pool_snapshot_missing',
                               reason='mentor pool snapshot missing',
                               at=self.clock())
                    record_skip(issue, task_key, 'pool', 'pool_snapshot_missing',
                                pool_to_exclude=mentor_pool_id)
                    current = None
                    continue
                with self._transaction() as connection:
                    mentor_reasons = self._mentor_window_reasons(
                        connection, self._held_locked(connection), mentor_pool_snapshot,
                        auth['scope'], at, max_age, mentor_pool_id)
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
                    if isinstance(prepared_pool, tuple):
                        prepared_pool, mentor_pool_snapshot = prepared_pool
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
                    **({'nextAction': planner.TRAE_HOOK_REVIEW}
                       if request['agent'] == 'trae' and final['state'] == 'Unconfirmed' else {}),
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

