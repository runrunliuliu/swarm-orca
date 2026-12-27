"""Controlled refill rounds with a real temporary ledger and no live launch."""

import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import auto_evolve_lifecycle as lifecycle
import auto_evolve_scheduler as scheduler
from auto_evolve_fixture import LifecycleCase, delivered_attempt, window
from auto_evolve_plan_fixture import NOW, issue, snapshot


def queue(*numbers, at=NOW):
    data = snapshot(at=at, issues=[issue(n) for n in numbers])
    routing = data['quotaDecision']
    routing['decidedAt'] = at
    pool = routing['poolSnapshots']['pool']
    pool.update(observedAt=at,
                primaryWindow=window(20, 300, at + 3_600_000, at),
                secondaryWindow=window(60, 10080, at + 86_400_000, at))
    return data


class SchedulerTests(LifecycleCase):
    def setUp(self):
        super().setUp()
        self.calls = []
        self.at = NOW
        self.data = queue(1, 2)
        self.grant = dict(repo='id:repo-test', runtime_id='runtime-test',
                          deadline_at=NOW + 12 * 3_600_000,
                          provider_identity=self.data['authorization']['providerIdentity'])
        self.store().authorize(**self.grant)

    def store(self):
        return scheduler.open_store(self.root, clock=lambda: self.at)

    def launch(self, request):
        self.calls.append(request)
        candidate = request.get('autoEvolveCandidate')
        identity = ({**candidate, 'status': 'verified'} if candidate
                    else {'status': 'verified', 'poolId': 'pool'})
        return {'status': 'started',
                **({'launchReceipt': candidate} if candidate else {}),
                'identity': identity,
                'delivery': {'verdict': 'development_started'}}

    def tick(self, **kwargs):
        return self.store().tick(lambda: self.data, runtime_id='runtime-test',
                                 launch=kwargs.pop('launch', self.launch), **kwargs)

    def test_pilot_bounds(self):
        for invalid in [dict(max_starts=6), dict(deadline_at=self.grant['deadline_at'] + 1),
                        dict(launch_mode='swarm')]:
            with self.subTest(invalid=invalid), self.assertRaises(scheduler.SchedulerError):
                scheduler.open_store(self.root / 'invalid', clock=lambda: NOW).authorize(
                    **{**self.grant, **invalid})

    def _tick_fresh_case(self, name, mutate=None):
        root = self.root / name
        data = queue(1, 2)
        pool = data['quotaDecision']['poolSnapshots']['pool']
        if mutate is not None:
            mutate(pool)
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': 'pool'},
                    'delivery': {'verdict': 'development_started'}}

        result = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        return result, calls, store

    def _active_stop_keys(self, store):
        return {(stop['scope'], stop['target'], stop['code']) for stop in store.active_stops()}

    def test_attribution_gate_accepts_missing_key_and_explicit_true(self):
        missing = object()
        for name, value in (('missing', missing), ('explicit-true', True)):
            with self.subTest(attribution=name):
                def mutate(pool, value=value):
                    pool.pop('observationIsAttributed', None)
                    if value is not missing:
                        pool['observationIsAttributed'] = value

                result, calls, store = self._tick_fresh_case(name, mutate)
                self.assertEqual(result['action'], 'launched')
                self.assertEqual(len(calls), 1)
                self.assertEqual(self._active_stop_keys(store), set())

    def test_attribution_gate_rejects_explicit_invalid_and_untrusted_snapshots(self):
        cases = (
            ('null', lambda pool: pool.update(observationIsAttributed=None)),
            ('zero', lambda pool: pool.update(observationIsAttributed=0)),
            ('one', lambda pool: pool.update(observationIsAttributed=1)),
            ('string-false', lambda pool: pool.update(observationIsAttributed='false')),
            ('explicit-false', lambda pool: pool.update(observationIsAttributed=False)),
            ('active-in-flight', lambda pool: pool.update(activeInFlight=1)),
            ('unknown-source', lambda pool: pool.update(source='unknown')),
        )
        for name, mutate in cases:
            with self.subTest(case=name):
                result, calls, store = self._tick_fresh_case(name, mutate)
                self.assertEqual((result['action'], result['reason']),
                                 ('paused', 'in_flight_unattributed'))
                self.assertEqual(calls, [])
                self.assertIn(('pool', 'pool', 'in_flight_unattributed'),
                              self._active_stop_keys(store))

    @staticmethod
    def _local_budget_pool(pool, **overrides):
        pool.update({'source': 'local_budget', 'primaryWindow': None,
                     'secondaryWindow': None, 'localBudgetUsedPercent': 24.72,
                     'localBudgetFreshness': 'fresh', **overrides})

    def test_local_budget_pool_launches_when_fresh_and_within_reserve(self):
        result, calls, store = self._tick_fresh_case(
            'local-budget-ok', self._local_budget_pool)
        self.assertEqual(result['action'], 'launched')
        self.assertEqual(len(calls), 1)
        self.assertEqual(self._active_stop_keys(store), set())

    def test_local_budget_pool_fail_closed_cases(self):
        cases = (
            ('stale-freshness', lambda pool: self._local_budget_pool(
                pool, localBudgetFreshness='stale'), 'window_unknown'),
            ('unverified-freshness', lambda pool: self._local_budget_pool(
                pool, localBudgetFreshness='unverified'), 'window_unknown'),
            ('missing-freshness', lambda pool: (
                self._local_budget_pool(pool), pool.pop('localBudgetFreshness')),
             'window_unknown'),
            ('missing-used', lambda pool: self._local_budget_pool(
                pool, localBudgetUsedPercent=None), 'window_unknown'),
            ('invalid-used', lambda pool: self._local_budget_pool(
                pool, localBudgetUsedPercent='high'), 'window_unknown'),
            ('out-of-range-used', lambda pool: self._local_budget_pool(
                pool, localBudgetUsedPercent=101), 'window_unknown'),
            ('bool-used', lambda pool: self._local_budget_pool(
                pool, localBudgetUsedPercent=True), 'window_unknown'),
            ('over-reserve', lambda pool: self._local_budget_pool(
                pool, localBudgetUsedPercent=80.0), 'window_below_reserve'),
            ('active-in-flight', lambda pool: self._local_budget_pool(
                pool, activeInFlight=1), 'in_flight_unattributed'),
            ('unattributed', lambda pool: self._local_budget_pool(
                pool, observationIsAttributed=False), 'in_flight_unattributed'),
        )
        for name, mutate, code in cases:
            with self.subTest(case=name):
                result, calls, store = self._tick_fresh_case(name, mutate)
                # Issue #566: pool/window limits skip the candidate and report
                # all_candidates_blocked; unattributed in-flight occupancy is a
                # domain-wide ambiguity and still pauses the round.
                expected = (('paused', code) if code == 'in_flight_unattributed'
                            else ('no_launch', 'all_candidates_blocked'))
                self.assertEqual((result['action'], result['reason']), expected)
                self.assertEqual(calls, [])
                self.assertIn(('pool', 'pool', code), self._active_stop_keys(store))

    def test_local_budget_buffer_tightens_reserve(self):
        root = self.root / 'local-budget-buffer'
        data = queue(1)
        self._local_budget_pool(data['quotaDecision']['poolSnapshots']['pool'],
                                localBudgetUsedPercent=40.0)
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant, scope={'localBudgetBuffer': 40})
        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': 'pool'},
                    'delivery': {'verdict': 'development_started'}}

        result = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertEqual((result['action'], result['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        self.assertEqual(calls, [])

    def test_held_or_missing_admission_blocks_in_plan_with_pool_stop(self):
        cases = (
            ('held', lambda pool: pool.update(
                admission={'status': 'held', 'reason': 'manual_activity'}), 'pool_held'),
            ('missing-admission', lambda pool: pool.pop('admission', None),
             'admission_unverified'),
        )
        for name, mutate, code in cases:
            with self.subTest(case=name):
                result, calls, store = self._tick_fresh_case(name, mutate)
                self.assertEqual(result['action'], 'no_launch')
                self.assertEqual(calls, [])
                self.assertIn(('pool', 'pool', code), self._active_stop_keys(store))

    def test_transient_pool_stop_auto_recovers_on_readmitted_snapshot(self):
        cases = (
            ('held', lambda pool: pool.update(
                admission={'status': 'held', 'reason': 'manual_activity'}), 'pool_held'),
            ('expired', lambda pool: pool.update(observedAt=NOW - 400_000),
             'pool_snapshot_expired'),
        )
        for name, mutate, code in cases:
            with self.subTest(case=name):
                root = self.root / ('transient-' + name)
                data = queue(1, 2)
                mutate(data['quotaDecision']['poolSnapshots']['pool'])
                store = scheduler.open_store(root, clock=lambda: self.at)
                store.authorize(**self.grant)
                calls = []

                def launch(request):
                    calls.append(request)
                    return {'status': 'started',
                            'identity': {'status': 'verified', 'poolId': 'pool'},
                            'delivery': {'verdict': 'development_started'}}

                held = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
                self.assertEqual(held['action'], 'no_launch')
                self.assertEqual(calls, [])
                self.assertIn(('pool', 'pool', code), self._active_stop_keys(store))

                # The transient condition ends: the next snapshot admits the pool
                # and the same tick launches without ops.resume.
                self.at += 60_000
                data = queue(1, 2, at=self.at)
                recovered = store.tick(lambda: data, runtime_id='runtime-test',
                                       launch=launch)
                self.assertEqual(recovered['action'], 'launched')
                self.assertEqual(len(calls), 1)
                self.assertEqual(store.active_stops(), [])
                events = [e for e in store.events()
                          if e['kind'] == 'stop-auto-recovered']
                self.assertEqual(len(events), 1)
                self.assertEqual(events[0]['detail']['code'], code)
                self.assertEqual(events[0]['detail']['scope'], 'pool')
                self.assertEqual(events[0]['detail']['target'], 'pool')
                connection = sqlite3.connect(str(store.path))
                try:
                    row = connection.execute(
                        'SELECT cleared_by, clear_reason FROM stops').fetchone()
                finally:
                    connection.close()
                self.assertEqual(row, ('auto_recovery',
                                       'fresh snapshot no longer reports the condition'))

    def test_transient_stop_survives_while_snapshot_still_reports_condition(self):
        root = self.root / 'transient-held'
        data = queue(1, 2)
        data['quotaDecision']['poolSnapshots']['pool']['admission'] = {
            'status': 'held', 'reason': 'manual_activity'}
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': 'pool'},
                    'delivery': {'verdict': 'development_started'}}

        store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertIn(('pool', 'pool', 'pool_held'), self._active_stop_keys(store))
        # Still held on the next round: the stop must not auto-clear.
        self.at += 60_000
        data = queue(1, 2, at=self.at)
        data['quotaDecision']['poolSnapshots']['pool']['admission'] = {
            'status': 'held', 'reason': 'manual_cooldown'}
        result = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertEqual(result['action'], 'no_launch')
        self.assertEqual(calls, [])
        self.assertIn(('pool', 'pool', 'pool_held'), self._active_stop_keys(store))

    def test_hard_pool_stop_is_not_auto_recovered(self):
        self.store().pause(scope='pool', target='pool', code='config_mismatch',
                           reason='launch identity mismatch')
        result = self.tick()
        # Issue #566: the pool-scoped stop skips the only candidate; the stop
        # itself persists and is never auto-recovered.
        self.assertEqual((result['action'], result['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        self.assertFalse(self.calls)
        self.assertIn(('pool', 'pool', 'config_mismatch'), self._active_stop_keys(self.store()))

    def test_global_snapshot_freshness_stop_auto_recovers(self):
        stale = queue(1, 2)
        stale['at'] = self.at - 400_000
        paused = self.store().tick(lambda: stale, runtime_id='runtime-test',
                                   launch=self.launch)
        self.assertEqual((paused['action'], paused['reason']),
                         ('paused', 'snapshot_expired'))
        self.assertIn(('global', '', 'snapshot_expired'), self._active_stop_keys(self.store()))
        self.data = queue(1, 2, at=self.at)
        recovered = self.tick()
        self.assertEqual(recovered['action'], 'launched')
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.store().active_stops(), [])

    def test_restart_and_negative_recheck_cannot_clear_pause(self):
        self.store().pause(scope='global', code='user_pause', reason='operator request')
        resume = dict(scope='global', actor='operator', reason='checked',
                      recovery_basis='fresh observation')
        for recheck in (None, lambda: {'ok': False}):
            with self.assertRaises(scheduler.SchedulerError):
                self.store().resume(**resume, recheck=recheck)
        self.tick()
        self.assertFalse(self.calls)
        self.store().resume(**resume, recheck=lambda: {'ok': True})
        self.tick()
        self.assertEqual(len(self.calls), 1)

    def test_resume_stop_id_pins_the_judged_stop_against_replacement(self):
        self.store().pause(scope='global', code='user_pause', reason='operator request')
        original = self.store().active_stops()[0]
        self.store().resume(scope='global', actor='operator', reason='cleared',
                            recovery_basis='fresh observation',
                            recheck=lambda: True, stop_id=original['stopId'])
        replacement = self.store().pause(scope='global', code='config_mismatch',
                                         reason='runtime differs from authorization')
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self.store().resume(scope='global', actor='operator', reason='checked',
                                recovery_basis='fresh observation',
                                recheck=lambda: True, stop_id=original['stopId'])
        self.assertEqual(caught.exception.code, 'resume_stop_changed')
        self.assertEqual([s['stopId'] for s in self.store().active_stops()],
                         [replacement['stopId']])

    def test_concurrent_triggers_and_restart_do_not_resend(self):
        gate = Barrier(2)

        def trigger():
            gate.wait(timeout=5)
            self.tick()

        with ThreadPoolExecutor(max_workers=2) as workers:
            futures = [workers.submit(trigger) for _ in range(2)]
            for result in futures:
                result.result(timeout=10)
        self.assertEqual(len(self.calls), 1)
        self.data = queue(3)
        self.tick()
        self.assertEqual(len(self.calls), 1)

    def test_missing_or_insufficient_long_window(self):
        for secondary in [None, window(66, 10080, NOW + 86_400_000, NOW)]:
            with self.subTest(secondary=secondary):
                self.data['quotaDecision']['poolSnapshots']['pool']['secondaryWindow'] = secondary
                # Issue #566: the window limit skips the candidate; the pool
                # stop is still persisted for the operator to resume.
                self.assertEqual(self.tick()['action'], 'no_launch')
                self.assertFalse(self.calls)
                self.store().resume(scope='pool', target='pool', actor='operator',
                                    reason='check again', recovery_basis='new pool facts',
                                    recheck=lambda: True)

    def test_expiration_with_fresh_candidates(self):
        self.at += 12 * 3_600_000
        self.data = queue(2, at=self.at)
        self.tick()
        self.assertFalse(self.calls)

    def test_lost_receipt_keeps_every_reservation(self):
        def timeout(request):
            self.calls.append(request)
            self.pre_launch, = self.store().attempts()
            raise TimeoutError

        self.tick(launch=timeout)
        self.assertEqual(self.pre_launch['state'], 'Starting')
        self.data = queue(3)
        self.tick()
        self.assertEqual(len(self.calls), 1)
        row, = self.store().attempts()
        self.assertEqual([row[k] for k in ('claim', 'slot', 'reservation')], ['held'] * 3)
        self.assertEqual(self.store().authorization()['startsUsed'], 1)

    def test_takeover_keeps_manual_claim_and_pauses_unknown_process(self):
        self.tick()
        attempt, = self.store().attempts()
        for _ in range(2):
            self.store().takeover(attempt['attemptId'], process='unknown', reason='operator')
        row, = self.store().attempts()
        self.assertEqual((row['claim'], row['slot'], row['reservation']),
                         ('manual', 'released', 'released'))
        self.assertEqual(self.store().authorization()['startsUsed'], 1)
        self.data = queue(2)
        self.tick()
        self.assertEqual(len(self.calls), 1)
        self.assertIn(('pool', 'pool'), [(s['scope'], s['target'])
                                         for s in self.store().active_stops()])

    def pending(self, number):
        store = self.store()
        repo = self.grant['repo']
        identity = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, identity, number)
        attempt = 'attempt-%d' % (len(store.attempts()) + 1)
        request = dict(repo=repo, providerIdentity=identity, runtimeId='runtime-test',
                       issue=number, poolId='pool', attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=number, task_key=key,
                      pool_id='pool')
        store.start(attempt)
        store.settle(attempt, 'Unconfirmed', reason='lost_receipt')
        store.settle(attempt, 'Reconciling')
        return attempt

    def test_refund_requires_proof_and_is_idempotent(self):
        attempt = self.pending(1)
        cancel = dict(reason='never_started', termination='never_started')
        with self.assertRaises(scheduler.SchedulerError):
            self.store().settle(attempt, 'Cancelled', **cancel)
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'never_started_requires_reconciliation'):
            self.store().settle(attempt, 'Cancelled', evidence={'proof': 'audit'}, **cancel)
        with self.assertRaisesRegex(scheduler.SchedulerError, 'reconcile_identity_mismatch'):
            self.store().reconcile(attempt, {
                'runtimeId': 'other-runtime', 'attemptId': attempt,
                'process': {'state': 'never_started', 'proof': 'audit'}})
        self.store().reconcile(attempt, {
            'runtimeId': 'runtime-test', 'attemptId': attempt,
            'process': {'state': 'never_started'}})
        self.assertEqual(self.store().authorization()['startsUsed'], 1)
        self.assertEqual(self.store().attempt(attempt)['slot'], 'held')
        self.store().reconcile(attempt, {
            'runtimeId': 'runtime-test', 'attemptId': attempt,
            'process': {'state': 'never_started', 'proof': 'audit'}})
        self.assertEqual(self.store().authorization()['startsUsed'], 0)
        self.assertTrue(self.store().attempt(attempt)['refunded'])
        for _ in range(2):
            self.store().settle(attempt, 'Cancelled', evidence={'proof': 'audit'}, **cancel)
        self.assertEqual(self.store().authorization()['startsUsed'], 0)
        with self.assertRaisesRegex(scheduler.SchedulerError, 'retry_not_allowed'):
            self.pending(1)

    def test_reconcile_never_started_refused_when_facts_prove_start(self):
        attempt = self.pending(1)
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'started_cannot_be_never_started'):
            self.store().reconcile(attempt, {
                'runtimeId': 'runtime-test', 'attemptId': attempt,
                'workspace': {'matches': True},
                'terminal': {'agentRunning': True},
                'process': {'state': 'never_started', 'proof': 'audit'}})
        self.assertEqual(self.store().attempt(attempt)['state'], 'Reconciling')
        self.assertEqual(self.store().authorization()['startsUsed'], 1)

    def test_reconcile_never_started_refused_when_identity_verified(self):
        attempt = self.pending(1)
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'started_cannot_be_never_started'):
            self.store().reconcile(attempt, {
                'runtimeId': 'runtime-test', 'attemptId': attempt,
                'workspace': {'matches': True},
                'delivery': {'identity': {'status': 'verified', 'poolId': 'pool'}},
                'process': {'state': 'never_started', 'proof': 'audit'}})
        self.assertEqual(self.store().attempt(attempt)['state'], 'Reconciling')
        self.assertEqual(self.store().authorization()['startsUsed'], 1)

    def test_takeover_cannot_refund_an_unconfirmed_launch(self):
        attempt = self.pending(1)
        with self.assertRaises(scheduler.SchedulerError):
            self.store().settle(attempt, 'ManualTakeover', termination='never_started')
        self.assertEqual(self.store().authorization()['startsUsed'], 1)

    def test_five_exited_attempts_exhaust_grant(self):
        for number in range(1, 6):
            attempt = self.pending(number)
            self.store().settle(attempt, 'Cancelled', reason='stopped', termination='exited',
                                evidence={'proof': 'exit receipt'})
        self.assertEqual(self.store().authorization()['startsUsed'], 5)
        with self.assertRaisesRegex(scheduler.SchedulerError, 'start_limit_reached'):
            self.pending(6)

    def test_foreign_runtime_cannot_release_or_confirm_attempt(self):
        attempt = self.pending(1)
        for runtime, original in [('other', attempt), ('runtime-test', 'other')]:
            with self.subTest(runtime=runtime, original=original):
                with self.assertRaises(scheduler.SchedulerError):
                    self.store().reconcile(attempt, {
                        'runtimeId': runtime, 'attemptId': original,
                        'process': {'state': 'never_started', 'proof': 'foreign audit'}})
                self.assertEqual(self.store().attempt(attempt)['slot'], 'held')
        self.store().reconcile(attempt, {
            'runtimeId': 'runtime-test', 'attemptId': attempt,
            'workspace': {'found': True, 'matches': True},
            'terminal': {'agentRunning': True},
            'delivery': {'verdict': 'development_started',
                         'identity': {'status': 'verified', 'poolId': 'pool'}}})
        self.assertEqual(self.store().attempt(attempt)['state'], 'Running')
        with self.assertRaises(scheduler.SchedulerError):
            self.store().settle(attempt, 'Cancelled', reason='contradiction',
                                termination='never_started', evidence={'proof': 'audit'})

    def test_review_releases_slot_but_keeps_claim(self):
        attempt = self.pending(1)
        self.store().settle(attempt, 'Validating', evidence={
            'developmentCompleted': True, 'changeSha': 'c' * 40})
        for _ in range(2):
            self.store().settle(attempt, 'ReadyForReview', evidence={
                'verificationPassed': True, 'changeSha': 'c' * 40, 'verificationSha': 'c' * 40})
        with self.assertRaisesRegex(scheduler.SchedulerError, 'claim_held'):
            self.pending(1)
        self.pending(2)
        self.assertEqual(self.store().attempt(attempt)['reservation'], 'settled')

    def test_settlement_precedes_refresh_and_backlog_is_distinct(self):
        attempt = self.pending(1)
        self.store().settle(attempt, 'Validating', evidence={
            'developmentCompleted': True, 'changeSha': 'c' * 40})

        def refresh():
            self.assertEqual(self.store().attempt(attempt)['state'], 'ReadyForReview')
            return self.data

        facts = {'settlements': [dict(attemptId=attempt, to='ReadyForReview', evidence={
            'changeSha': 'c' * 40, 'verificationSha': 'c' * 40, 'verificationPassed': True})],
            'humanBacklog': [1, 1, 3, {'kind': 'notification', 'issue': 4}]}
        self.store().tick(refresh, launch=self.launch, facts=facts, runtime_id='runtime-test')
        self.assertEqual([r['issue'] for r in self.calls], [2])
        self.tick(facts={'humanBacklog': [3, 4]})
        self.assertEqual(self.store().active_stops()[0]['code'], 'human_backlog')

    def test_duplicate_start_trips_global_breaker_across_restart(self):
        self.tick(facts={'duplicateStart': True})
        self.assertEqual(self.tick()['reason'], 'duplicate_start')
        self.assertFalse(self.calls)

    def test_failure_streak_requires_explicit_recovery(self):
        for number in (1, 2):
            attempt = self.pending(number)
            self.store().settle(attempt, 'Running', evidence={'source': 'verified'})
            self.store().settle(attempt, 'Failed', reason='test failed')
        self.data = queue(3)
        self.assertEqual(self.tick()['reason'], 'consecutive_failures')
        self.store().resume(scope='global', actor='operator', reason='reviewed failures',
                            recovery_basis='new candidate', recheck=lambda: True)
        self.tick()
        self.assertEqual(len(self.calls), 1)

    def test_crash_after_intent_recovers_only_original_attempt(self):
        def crash(request):
            self.calls.append(request)
            raise SystemExit

        with self.assertRaises(SystemExit):
            self.tick(launch=crash)
        request, = self.calls
        attempt = request['attemptId']
        facts = {'attemptId': attempt, 'runtimeId': request['runtimeId'],
                 'workspace': {'found': True, 'matches': True},
                 'terminal': {'agentRunning': True}}
        self.tick(facts={'attempts': {attempt: facts}})
        self.assertEqual(self.store().attempt(attempt)['state'], 'Reconciling')
        facts['delivery'] = {'verdict': 'development_started',
                             'identity': {'status': 'verified', 'poolId': 'pool'}}
        self.tick(facts={'attempts': {attempt: facts}})
        self.assertEqual(self.store().attempt(attempt)['state'], 'Running')
        self.assertEqual(len(self.calls), 1)

    def test_receipt_binds_workspace_and_terminal(self):
        result = self.tick(launch=lambda _: {'ok': True, 'result': {
            'worktree': {'id': 'repo-test::/fixture'}, 'agentTerminalHandle': 'fixture',
            'delivery': {'verdict': 'development_started'}}})
        self.assertEqual(result['state'], 'Unconfirmed')
        attempt = result['attemptId']
        facts = {'runtimeId': 'runtime-test', 'attemptId': attempt,
                 'workspace': {'id': 'repo-test::/fixture'}, 'terminal': {'handle': 'other'},
                 'process': {'state': 'exited', 'proof': 'other process'}}
        with self.assertRaisesRegex(scheduler.SchedulerError, 'terminal_identity_mismatch'):
            self.store().reconcile(attempt, facts)
        self.assertEqual(self.store().attempt(attempt)['slot'], 'held')

    def terminal_gone_blocked_attempt(self, root=None, identity=None):
        if root is None:
            store = self.store()
        else:
            store = scheduler.open_store(root, clock=lambda: self.at)
            store.authorize(**self.grant)
        repo = self.grant['repo']
        provider = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, provider, 1)
        attempt = 'attempt-1'
        request = dict(repo=repo, providerIdentity=provider, runtimeId='runtime-test',
                       issue=1, poolId='pool', attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=1,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        store.settle(attempt, 'Unconfirmed', reason='lost_receipt')
        store.settle(attempt, 'Reconciling')
        outcome = {'status': 'unconfirmed',
                   'worktree': {'id': 'repo-test::/fixture',
                                'agentTerminalHandle': 'fixture'}}
        if identity is not None:
            outcome['identity'] = identity
        store.record_launch(attempt, outcome)
        store.settle(attempt, 'Blocked', reason='reconcile_blocked')
        return store, attempt

    def test_terminal_gone_completion_settles_blocked_attempt_without_identity(self):
        store, attempt = self.terminal_gone_blocked_attempt()
        outcome = store.reconcile(attempt, {
            'runtimeId': 'runtime-test', 'attemptId': attempt,
            'workspace': {'id': 'repo-test::/fixture'},
            'terminal': {'handle': 'fixture', 'gone': True},
            'development': {'completed': True, 'changeSha': 'c' * 40}})
        self.assertEqual(outcome['state'], 'Validating')
        self.assertEqual([(a['from'], a['to']) for a in outcome['actions']],
                         [('Blocked', 'Reconciling'), ('Reconciling', 'Validating')])
        self.assertEqual(store.attempt(attempt)['identityStatus'], None)
        store.settle(attempt, 'Failed', reason='verification_failed')
        row = store.attempt(attempt)
        self.assertEqual((row['claim'], row['slot'], row['reservation']),
                         ('released', 'released', 'released'))

    def test_terminal_gone_without_completion_or_with_conflict_stays_blocked(self):
        cases = (
            ('no-completion', {}, {'identity': {}}),
            ('identity-mismatch', {'completed': True, 'changeSha': 'c' * 40},
             {'identity': {'status': 'mismatch'}}),
            ('field-contradiction', {'completed': True, 'changeSha': 'c' * 40},
             {'identity': {'status': 'pending', 'poolId': 'other'}}),
            ('running-process', {'completed': True, 'changeSha': 'c' * 40},
             {'process': {'state': 'running'}}),
        )
        for name, development, extra in cases:
            with self.subTest(case=name):
                store, attempt = self.terminal_gone_blocked_attempt(
                    self.root / ('gone-' + name))
                facts = {
                    'runtimeId': 'runtime-test', 'attemptId': attempt,
                    'workspace': {'id': 'repo-test::/fixture'},
                    'terminal': {'handle': 'fixture', 'gone': True},
                    **extra}
                if development:
                    facts['development'] = development
                store.reconcile(attempt, facts)
                row = store.attempt(attempt)
                self.assertEqual(row['state'], 'Blocked')
                self.assertEqual(row['slot'], 'held')

    def test_recorded_identity_mismatch_survives_a_later_unknown_receipt(self):
        store, attempt = self.terminal_gone_blocked_attempt(
            self.root / 'sticky-mismatch', identity={'status': 'mismatch'})
        store.record_launch(attempt, {
            'status': 'unconfirmed', 'identity': {'status': 'unknown'},
            'worktree': {'id': 'repo-test::/fixture',
                         'agentTerminalHandle': 'fixture'}})
        self.assertEqual(store.attempt(attempt)['identityStatus'], 'mismatch')
        store.reconcile(attempt, {
            'runtimeId': 'runtime-test', 'attemptId': attempt,
            'workspace': {'id': 'repo-test::/fixture'},
            'terminal': {'handle': 'fixture', 'gone': True},
            'development': {'completed': True, 'changeSha': 'c' * 40}})
        self.assertEqual(store.attempt(attempt)['state'], 'Blocked')

    def test_terminal_gone_does_not_settle_explicit_candidate_without_verification(self):
        selection = dict(candidateId='a', agent='codex', profile='fast',
                         modelId='example-fast', poolId='pool')
        quota = self.data['quotaDecision']
        quota['rankedCandidates'][0].update(selection)
        quota['autoEvolveCandidate'] = self.data['authorization']['explicitCandidate'] = selection

        def launch(request):
            self.calls.append(request)
            return {'ok': True, 'result': {'launchReceipt': selection},
                    'identity': {'status': 'pending'},
                    'delivery': {'verdict': 'development_started'}}

        attempt = self.tick(launch=launch)['attemptId']
        self.store().record_launch(attempt, {
            'status': 'unconfirmed',
            'worktree': {'id': 'repo-test::/fixture',
                         'agentTerminalHandle': 'fixture'}})
        self.store().settle(attempt, 'Reconciling', reason='reconcile_started')
        self.store().settle(attempt, 'Blocked', reason='reconcile_blocked')
        self.store().reconcile(attempt, {
            'runtimeId': 'runtime-test', 'attemptId': attempt,
            'workspace': {'id': 'repo-test::/fixture'},
            'terminal': {'handle': 'fixture', 'gone': True},
            'development': {'completed': True, 'changeSha': 'c' * 40}})
        self.assertEqual(self.store().attempt(attempt)['state'], 'Blocked')
        self.assertEqual(self.store().attempt(attempt)['slot'], 'held')

    def test_explicit_recovery_needs_original_receipt_and_full_identity(self):
        selection = dict(candidateId='a', agent='codex', profile='fast',
                         modelId='example-fast', poolId='pool')
        quota = self.data['quotaDecision']
        quota['rankedCandidates'][0].update(selection)
        quota['autoEvolveCandidate'] = self.data['authorization']['explicitCandidate'] = selection

        def launch(request):
            self.calls.append(request)
            return {'ok': True, 'result': {'launchReceipt': selection},
                    'identity': {'status': 'verified', 'poolId': 'pool'},
                    'delivery': {'verdict': 'development_started'}}

        result = self.tick(launch=launch)
        self.assertEqual(self.calls[0]['autoEvolveCandidate'], selection)
        self.assertEqual(result['state'], 'Unconfirmed')
        self.assertEqual(self.tick()['action'], 'paused')
        self.assertEqual(len(self.calls), 1)
        attempt = result['attemptId']
        facts = dict(runtimeId='runtime-test', attemptId=attempt, launchReceipt=selection,
                     terminal={'agentRunning': True}, identity={'status': 'verified', 'poolId': 'pool'})
        self.assertEqual(self.store().reconcile(attempt, facts)['state'], 'Reconciling')
        facts['identity'].update(selection)
        self.assertEqual(self.store().reconcile(attempt, facts)['state'], 'Running')

    def test_explicit_pending_identity_reconciles_without_pausing_the_pool(self):
        selection = dict(candidateId='a', agent='codex', profile='fast',
                         modelId='example-fast', poolId='pool')
        quota = self.data['quotaDecision']
        quota['rankedCandidates'][0].update(selection)
        quota['autoEvolveCandidate'] = self.data['authorization']['explicitCandidate'] = selection

        def launch(request):
            self.calls.append(request)
            return {'ok': True, 'result': {'launchReceipt': selection},
                    'identity': {'status': 'pending'},
                    'delivery': {'verdict': 'development_started'}}

        result = self.tick(launch=launch)
        self.assertEqual(result['state'], 'Unconfirmed')
        attempt = result['attemptId']
        # Pending evidence is not a verdict: no pause, the attempt keeps
        # reconciling until the status row lands (issue #317).
        facts = dict(runtimeId='runtime-test', attemptId=attempt, launchReceipt=selection,
                     terminal={'agentRunning': True}, identity={'status': 'pending'})
        self.assertEqual(self.store().reconcile(attempt, facts)['state'], 'Reconciling')
        self.assertEqual(self.store().active_stops(), [])
        facts['identity'] = dict(selection, status='verified')
        self.assertEqual(self.store().reconcile(attempt, facts)['state'], 'Running')

    def test_explicit_pending_with_contradicting_receipt_still_pauses_the_pool(self):
        selection = dict(candidateId='a', agent='codex', profile='fast',
                         modelId='example-fast', poolId='pool')
        quota = self.data['quotaDecision']
        quota['rankedCandidates'][0].update(selection)
        quota['autoEvolveCandidate'] = self.data['authorization']['explicitCandidate'] = selection

        def launch(request):
            self.calls.append(request)
            return {'ok': True, 'result': {'launchReceipt': selection},
                    'identity': {'status': 'pending'},
                    'delivery': {'verdict': 'development_started'}}

        attempt = self.tick(launch=launch)['attemptId']
        # A receipt that contradicts the original is independent evidence of a
        # configuration problem; pending identity cannot excuse it.
        facts = dict(runtimeId='runtime-test', attemptId=attempt,
                     launchReceipt=dict(selection, modelId='other'),
                     terminal={'agentRunning': True}, identity={'status': 'pending'})
        self.assertEqual(self.store().reconcile(attempt, facts)['state'], 'Reconciling')
        self.assertEqual([stop['code'] for stop in self.store().active_stops()],
                         ['config_mismatch'])

    def test_explicit_recovery_cannot_substitute_a_facts_receipt(self):
        selection = dict(candidateId='a', agent='codex', profile='fast',
                         modelId='example-fast', poolId='pool')
        quota = self.data['quotaDecision']
        quota['rankedCandidates'][0].update(selection)
        quota['autoEvolveCandidate'] = self.data['authorization']['explicitCandidate'] = selection

        def launch(request):
            self.calls.append(request)
            return {'ok': True, 'result': {}, 'identity': dict(selection, status='verified'),
                    'delivery': {'verdict': 'development_started'}}

        result = self.tick(launch=launch)
        self.assertEqual(result['state'], 'Unconfirmed')
        attempt = result['attemptId']
        facts = dict(runtimeId='runtime-test', attemptId=attempt, launchReceipt=selection,
                     terminal={'agentRunning': True},
                     identity=dict(selection, status='verified'))
        self.assertEqual(self.store().reconcile(attempt, facts)['state'], 'Reconciling')

    def test_human_activity_stops_selected_pool_across_restart(self):
        self.tick(facts={'humanActivity': {'active': True, 'scope': 'pool', 'target': 'pool'}})
        result = self.tick()
        self.assertEqual(result['reason'], 'all_candidates_blocked')
        self.assertIn(('pool', 'pool', 'human_activity'),
                      self._active_stop_keys(self.store()))
        self.assertFalse(self.calls)

    def test_skipped_candidate_does_not_pause_pool(self):
        self.data['quotaDecision']['rankedCandidates'][1].update(
            eligible=False, skipReasons=['quota_exhausted'])
        result = self.tick()
        self.assertEqual(result['action'], 'launched')
        self.assertEqual(self.store().active_stops(), [])

    def test_path_scoped_stop_matches_only_its_path(self):
        self.store().pause(scope='path', target='/some/worktree', code='config_mismatch',
                           reason='path mismatch')
        self.assertEqual(self.tick()['action'], 'launched')
        self.assertEqual(len(self.calls), 1)

    def test_repo_scoped_stop_targets_authorized_repo(self):
        self.store().pause(scope='repo', target='id:other-repo', code='config_mismatch',
                           reason='other repo')
        self.assertEqual(self.tick()['action'], 'launched')

    def test_new_night_authorization_replaces_expired_stop(self):
        self.at += 12 * 3_600_000
        self.data = queue(2, at=self.at)
        self.assertEqual(self.tick()['reason'], 'authorization_missing')
        self.assertTrue(any(stop['code'] == 'authorization_expired'
                            for stop in self.store().active_stops()))
        self.store().authorize(**{**self.grant, 'deadline_at': self.at + 3_600_000})
        self.assertTrue(self.store().authorization())
        self.tick()
        self.assertEqual(len(self.calls), 1)
        self.assertFalse(any(stop['code'] == 'authorization_expired'
                             for stop in self.store().active_stops()))

    def test_backlog_count_is_scoped_to_authorized_repo(self):
        store = self.store()
        auth_id = store.authorization()['authId']
        identity = self.grant['provider_identity']
        rows = [('id:repo-test', 1), ('id:repo-test', 2), ('id:other-repo', 3)]
        connection = sqlite3.connect(str(store.path))
        try:
            for index, (repo, issue) in enumerate(rows):
                key = scheduler.task_key_for(repo, identity, issue)
                connection.execute(
                    '''INSERT INTO attempts(
                           attempt_id, auth_id, task_key, issue, repo, origin, state,
                           claim, slot, reservation, counted, refunded, ever_started,
                           pool_id, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, 'auto_refill', 'ReadyForReview',
                               'held', 'released', 'settled', 1, 0, 0, 'pool', ?, ?)''',
                    ('hist-%d' % index, auth_id, key, issue, repo, NOW, NOW))
            connection.commit()
        finally:
            connection.close()
        self.data = queue(1, 2, 4)
        result = self.tick(facts={'humanBacklog': []})
        # Two pending tasks in the authorized repo stay below the limit of 3;
        # the third pending task belongs to another repo and is not counted.
        self.assertEqual(result['action'], 'launched')
        self.assertFalse(any(stop['code'] == 'human_backlog'
                             for stop in self.store().active_stops()))

    def test_revoke_authorization_allows_reauthorize_and_records_audit_event(self):
        store = self.store()
        active = store.authorization()
        with self.assertRaisesRegex(scheduler.SchedulerError, 'authorization_active'):
            store.authorize(**{**self.grant, 'runtime_id': 'runtime-next'})
        with self.assertRaisesRegex(scheduler.SchedulerError, 'authorization_id_mismatch'):
            store.revoke_authorization('wrong-id', actor='operator', reason='restart')

        revoked = store.revoke_authorization(
            active['authId'], actor='operator', reason='orca redeploy', at=self.at + 1000)
        self.assertTrue(revoked['revoked'])
        self.assertEqual(revoked['status'], 'revoked')
        self.assertIsNone(store.authorization())

        events = [e for e in store.events() if e['kind'] == 'authorization_revoked']
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]['detail']['authId'], active['authId'])
        self.assertEqual(events[0]['detail']['actor'], 'operator')
        self.assertEqual(events[0]['detail']['reason'], 'orca redeploy')

        with self.assertRaisesRegex(scheduler.SchedulerError, 'authorization_not_active'):
            store.revoke_authorization(actor='operator', reason='repeat')

        fresh = store.authorize(
            **{**self.grant, 'runtime_id': 'runtime-next', 'at': self.at + 2000})
        self.assertEqual(fresh['runtimeId'], 'runtime-next')
        self.assertEqual(store.authorization()['authId'], fresh['authId'])

    def test_rebind_runtime_updates_runtime_preserves_limits_and_clears_mismatch_stop(self):
        # Consume 1 start first so we can verify startsUsed and deadlineAt are preserved.
        first = self.tick()
        self.assertEqual(first['action'], 'launched')
        store = self.store()
        store.settle(first['attemptId'], 'Validating',
                     evidence={'changeSha': 'c' * 40, 'developmentCompleted': True},
                     at=self.at + 300)
        store.settle(first['attemptId'], 'ReadyForReview',
                     evidence={'verificationPassed': True, 'changeSha': 'c' * 40,
                               'verificationSha': 'c' * 40},
                     at=self.at + 400)
        store.settle(first['attemptId'], 'Accepted', reason='done',
                     evidence={'verdict': 'accepted', 'reviewedHeadSha': 'c' * 40,
                               'changeSha': 'c' * 40, 'verificationPassed': True},
                     at=self.at + 500)
        before = store.authorization()
        self.assertEqual(before['startsUsed'], 1)

        # Simulate Orca restart generating a new runtimeId.
        paused = store.tick(
            self.data, launch=lambda request: {'ok': True, 'result': {}},
            runtime_id='runtime-after-restart', facts={}, attempt_id='a-restart')
        self.assertEqual(paused['action'], 'paused')
        self.assertEqual(paused['reason'], 'runtime_identity_mismatch')

        # An unrelated pool stop must not block rebind and must stay active.
        store.pause(scope='pool', target='pool-other', code='pool_cooldown',
                    reason='other pool cooling', at=self.at + 600)

        rebound = store.rebind_runtime(
            runtime_id='runtime-after-restart',
            actor='operator',
            reason='orca restarted after local build',
            expected_repo=self.grant['repo'],
            expected_provider_identity=self.grant['provider_identity'],
            at=self.at + 1000,
        )
        self.assertTrue(rebound['rebound'])
        self.assertTrue(rebound['stopCleared'])
        self.assertEqual(rebound['previousRuntimeId'], 'runtime-test')
        self.assertEqual(rebound['runtimeId'], 'runtime-after-restart')
        self.assertEqual(rebound['deadlineAt'], before['deadlineAt'])
        self.assertEqual(rebound['startsUsed'], 1)

        after = store.authorization()
        self.assertEqual(after['runtimeId'], 'runtime-after-restart')
        self.assertEqual(after['deadlineAt'], before['deadlineAt'])
        self.assertEqual(after['startsUsed'], 1)

        # Runtime mismatch global stop is cleared with audit columns; pool stop stays active.
        active_stops = store.active_stops()
        self.assertEqual([(s['scope'], s['target']) for s in active_stops],
                         [('pool', 'pool-other')])
        connection = sqlite3.connect(str(store.path))
        try:
            connection.row_factory = sqlite3.Row
            cleared = connection.execute(
                "SELECT cleared_by, clear_reason, active FROM stops "
                "WHERE scope = 'global' AND code = 'config_mismatch'"
            ).fetchone()
            self.assertEqual(cleared['active'], 0)
            self.assertEqual(cleared['cleared_by'], 'operator')
            self.assertEqual(cleared['clear_reason'], 'runtime_rebound')
        finally:
            connection.close()

        rebound_events = [e for e in store.events()
                          if e['kind'] == 'authorization_runtime_rebound']
        self.assertEqual(len(rebound_events), 1)
        self.assertEqual(rebound_events[0]['detail']['previousRuntimeId'], 'runtime-test')
        self.assertEqual(rebound_events[0]['detail']['runtimeId'], 'runtime-after-restart')
        self.assertTrue(rebound_events[0]['detail']['stopCleared'])

        # Next tick on the new runtimeId launches cleanly.
        self.at += 2000
        self.data = queue(2, at=self.at)
        resumed_tick = store.tick(
            self.data, launch=lambda request: {'ok': True, 'result': {}},
            runtime_id='runtime-after-restart', facts={}, attempt_id='a-after')
        self.assertEqual(resumed_tick['action'], 'launched')

    def test_rebind_runtime_fail_closed_on_mismatch_expiry_or_other_global_stop(self):
        store = self.store()
        store.pause(scope='global', code='config_mismatch',
                    reason='runtime differs from authorization', at=self.at + 100)

        with self.assertRaisesRegex(scheduler.SchedulerError, 'authorization_repo_mismatch'):
            store.rebind_runtime(
                runtime_id='runtime-new', actor='operator', reason='restart',
                expected_repo='id:other-repo',
                expected_provider_identity=self.grant['provider_identity'],
                at=self.at + 200)

        with self.assertRaisesRegex(scheduler.SchedulerError, 'provider_identity_mismatch'):
            store.rebind_runtime(
                runtime_id='runtime-new', actor='operator', reason='restart',
                expected_repo=self.grant['repo'],
                expected_provider_identity={**self.grant['provider_identity'], 'repo': 'other'},
                at=self.at + 200)

        # Runtime & stop remain untouched after refusals.
        self.assertEqual(store.authorization()['runtimeId'], 'runtime-test')
        self.assertEqual(len(store.active_stops()), 1)

        # Unrelated global stop (e.g. user_pause) causes fail-closed refusal without clearing it.
        store.resume(scope='global', actor='operator', reason='reset',
                     recovery_basis='test', recheck=lambda: True, at=self.at + 250)
        store.pause(scope='global', code='user_pause', reason='operator pause',
                    at=self.at + 300)
        with self.assertRaisesRegex(scheduler.SchedulerError, 'blocking_global_stop'):
            store.rebind_runtime(
                runtime_id='runtime-new', actor='operator', reason='restart',
                expected_repo=self.grant['repo'],
                expected_provider_identity=self.grant['provider_identity'],
                at=self.at + 350)
        self.assertEqual(store.authorization()['runtimeId'], 'runtime-test')
        self.assertEqual([s['code'] for s in store.active_stops()], ['user_pause'])

        # Expired authorization is refused and does not clear stops.
        with self.assertRaisesRegex(scheduler.SchedulerError, 'authorization_not_active'):
            store.rebind_runtime(
                runtime_id='runtime-new', actor='operator', reason='restart',
                expected_repo=self.grant['repo'],
                expected_provider_identity=self.grant['provider_identity'],
                at=self.at + 12 * 3_600_000)
        self.assertEqual([s['code'] for s in store.active_stops()], ['user_pause'])

    def _ledger_snapshots(self, root, issue_number):
        import auto_evolve_lifecycle as lifecycle
        key = lifecycle.task_key(self.grant['repo'], self.grant['provider_identity'], issue_number)
        task_dir = root / 'ledger' / 'tasks' / key
        if not task_dir.is_dir():
            return []
        return [e for e in lifecycle._events(task_dir) if e['kind'] == 'snapshot']

    def test_launch_and_quota_blocked_paths_record_ledger_snapshots_idempotently(self):
        # 1. Launch path records opening snapshot in the ledger.
        self.data['quotaDecision']['poolSnapshots']['pool']['observationIsAttributed'] = True
        launched = self.tick()
        self.assertEqual(launched['action'], 'launched')
        opening_events = self._ledger_snapshots(self.root, 1)
        self.assertEqual(len(opening_events), 1)
        self.assertEqual(opening_events[0]['phase'], 'opening')
        snap = opening_events[0]['snapshot']
        self.assertIs(snap['isStale'], False)
        self.assertEqual(snap['observedAt'], self.at)
        self.assertIs(snap['observationIsAttributed'], True)
        self.assertEqual(snap['activeInFlight'], 0)
        self.assertEqual(len(snap['windows']), 2)

        # Settling the launched attempt with a fresh snapshot records a closing snapshot.
        self.at += 10_000
        self.data = queue(1, 2, at=self.at)
        self.data['quotaDecision']['poolSnapshots']['pool']['observationIsAttributed'] = True
        self.tick(facts={'settlements': [{
            'attemptId': launched['attemptId'], 'to': 'Failed', 'reason': 'boom'}]})
        all_events = self._ledger_snapshots(self.root, 1)
        self.assertEqual([e['phase'] for e in all_events], ['opening', 'closing'])

        # 2. Quota-blocked path (window_below_reserve) records closing snapshot without
        #    acquiring claim.json, and replaying the same blocked tick is idempotent.
        blocked_root = self.root / 'blocked-reserve'
        blocked_data = queue(1, 2, at=self.at)
        pool = blocked_data['quotaDecision']['poolSnapshots']['pool']
        pool['observationIsAttributed'] = True
        pool['primaryWindow'] = window(75, 300, self.at + 3_600_000, self.at)
        store = scheduler.open_store(blocked_root, clock=lambda: self.at)
        store.authorize(**self.grant)
        first = store.tick(lambda: blocked_data, runtime_id='runtime-test', launch=self.launch)
        after_first = self._ledger_snapshots(blocked_root, 1)
        second = store.tick(lambda: blocked_data, runtime_id='runtime-test', launch=self.launch)
        after_second = self._ledger_snapshots(blocked_root, 1)
        self.assertEqual((first['action'], first['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        self.assertEqual((second['action'], second['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        # Issue #566: each checked pool records its own closing snapshot;
        # replaying the same blocked tick must not append new events.
        self.assertTrue(after_first)
        self.assertTrue(all(event['phase'] == 'closing' for event in after_first))
        self.assertEqual(after_second, after_first)
        import auto_evolve_lifecycle as lifecycle
        key = lifecycle.task_key(self.grant['repo'], self.grant['provider_identity'], 1)
        self.assertFalse((blocked_root / 'ledger' / 'tasks' / key / 'claim.json').exists())

        # 3. Plan-level stale snapshot also records closing snapshot and stays idempotent.
        stale_root = self.root / 'blocked-stale'
        stale_data = queue(1, 2, at=self.at)
        stale_data['quotaDecision']['poolSnapshots']['pool']['isStale'] = True
        stale_store = scheduler.open_store(stale_root, clock=lambda: self.at)
        stale_store.authorize(**self.grant)
        stale_first = stale_store.tick(lambda: stale_data, runtime_id='runtime-test', launch=self.launch)
        stale_second = stale_store.tick(lambda: stale_data, runtime_id='runtime-test', launch=self.launch)
        self.assertEqual(stale_first['action'], 'no_launch')
        self.assertEqual(stale_second['action'], 'no_launch')
        stale_events = self._ledger_snapshots(stale_root, 1)
        self.assertEqual(len(stale_events), 1)
        self.assertEqual(stale_events[0]['phase'], 'closing')
        self.assertIs(stale_events[0]['snapshot']['isStale'], True)

        # 4. Missing poolSnapshot never fabricates a snapshot event.
        missing_root = self.root / 'missing-snapshot'
        missing_data = queue(1, 2, at=self.at)
        missing_data['quotaDecision']['poolSnapshots'].pop('pool')
        missing_store = scheduler.open_store(missing_root, clock=lambda: self.at)
        missing_store.authorize(**self.grant)
        missing_store.tick(lambda: missing_data, runtime_id='runtime-test', launch=self.launch)
        self.assertEqual(self._ledger_snapshots(missing_root, 1), [])

    def test_record_launch_keeps_runtime_recovery_on_receipt_update(self):
        store = self.store()
        launched = store.tick(
            self.data, runtime_id='runtime-test',
            launch=lambda request: {
                'status': 'started',
                'identity': {'status': 'verified', 'poolId': 'pool'},
                'worktree': {'id': 'wt-1', 'agentTerminalHandle': 'term-1'},
                'delivery': {'verdict': 'development_started'},
            })
        aid = launched['attemptId']
        store.rebind_runtime(
            runtime_id='runtime-next', actor='operator', reason='restart',
            expected_repo=self.grant['repo'],
            expected_provider_identity=self.grant['provider_identity'],
            at=self.at + 100)
        store.record_runtime_recovery(
            aid, runtime_id='runtime-next', previous_runtime_id='runtime-test',
            evidence={'workspace': 'wt-1'}, at=self.at + 200)
        store.record_launch(
            aid, {'status': 'unconfirmed', 'identity': {'status': 'unconfirmed'},
                  'worktree': {'id': 'wt-1', 'agentTerminalHandle': 'term-1'}},
            at=self.at + 300)
        row = store.attempt(aid)
        self.assertEqual(row['identityStatus'], 'unconfirmed')
        self.assertEqual(row['worktree']['runtimeRecovery']['runtimeId'], 'runtime-next')
        self.assertEqual(
            row['worktree']['runtimeRecovery']['previousRuntimeId'], 'runtime-test')

    @staticmethod
    def _devin_pool(at=NOW, *, primary_used=20, secondary_used=40,
                    admission_windows=True, **overrides):
        pool = {
            'poolId': 'devin_code_plan',
            'observedAt': at,
            'source': 'live_quota',
            'isStale': False,
            'observationIsAttributed': True,
            'activeInFlight': 0,
            'admission': {'status': 'admitted'},
            'primaryWindow': window(primary_used, 1440, at + 3_600_000, at),
            'secondaryWindow': window(secondary_used, 10080, at + 86_400_000, at),
        }
        if admission_windows is True:
            pool['admissionWindows'] = [
                {'windowMinutes': 1440, 'userReservePercent': 30, 'taskBufferPercent': 15},
                {'windowMinutes': 10080, 'userReservePercent': 30, 'taskBufferPercent': 5},
            ]
        elif admission_windows is not None:
            pool['admissionWindows'] = admission_windows
        pool.update(overrides)
        return pool

    def _multi_pool_snapshot(self, *numbers, selected='devin', at=NOW,
                             devin_pool=None, codex_pool=None):
        data = queue(*numbers, at=at)
        routing = data['quotaDecision']
        codex_snapshot = codex_pool if codex_pool is not None else {
            **routing['poolSnapshots']['pool'],
            'poolId': 'codex_primary',
            'admissionWindows': [
                {'windowMinutes': 300, 'userReservePercent': 30, 'taskBufferPercent': 15},
                {'windowMinutes': 10080, 'userReservePercent': 30, 'taskBufferPercent': 5},
            ],
        }
        devin_snapshot = devin_pool if devin_pool is not None else self._devin_pool(at=at)
        routing['poolSnapshots'] = {
            'codex_primary': codex_snapshot,
            'devin_code_plan': devin_snapshot,
        }
        routing['rankedCandidates'] = [
            {'candidateId': 'devin:default', 'agent': 'devin', 'profile': 'default',
             'modelId': 'swe-1.5', 'poolId': 'devin_code_plan', 'eligible': True,
             'skipReasons': []},
            {'candidateId': 'codex:default', 'agent': 'codex', 'profile': 'default',
             'modelId': 'gpt-5.4', 'poolId': 'codex_primary', 'eligible': True,
             'skipReasons': []},
        ]
        routing['selectedCandidateId'] = ('devin:default' if selected == 'devin'
                                          else 'codex:default')
        return data

    def test_devin_1440_10080_and_codex_300_10080_coexist_via_declared_admission_windows(self):
        root = self.root / 'multi-pool-declared'
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': request['poolId']},
                    'delivery': {'verdict': 'development_started'}}

        # First round selects devin_code_plan (1440/10080) under default scope.
        devin_snap = self._multi_pool_snapshot(1, 2, selected='devin', at=self.at)
        first = store.tick(lambda: devin_snap, runtime_id='runtime-test', launch=launch)
        self.assertEqual(first['action'], 'launched')
        self.assertEqual(calls[0]['poolId'], 'devin_code_plan')
        self.assertEqual(calls[0]['reservation'], {'1440': 15.0, '10080': 5.0})
        self.assertEqual(self._active_stop_keys(store), set())

        # Settle attempt 1 so the slot is free, then second round selects codex_primary (300/10080)
        # under the exact same authorization.
        store.settle(first['attemptId'], 'Validating',
                     evidence={'changeSha': 'c' * 40, 'developmentCompleted': True},
                     at=self.at + 100)
        store.settle(first['attemptId'], 'ReadyForReview',
                     evidence={'verificationPassed': True, 'changeSha': 'c' * 40,
                               'verificationSha': 'c' * 40},
                     at=self.at + 200)
        store.settle(first['attemptId'], 'Accepted', reason='done',
                     evidence={'verdict': 'accepted', 'reviewedHeadSha': 'c' * 40,
                               'changeSha': 'c' * 40, 'verificationPassed': True},
                     at=self.at + 300)

        self.at += 1000
        codex_snap = self._multi_pool_snapshot(2, selected='codex', at=self.at)
        second = store.tick(lambda: codex_snap, runtime_id='runtime-test', launch=launch)
        self.assertEqual(second['action'], 'launched')
        self.assertEqual(calls[1]['poolId'], 'codex_primary')
        self.assertEqual(calls[1]['reservation'], {'300': 15.0, '10080': 5.0})
        self.assertEqual(self._active_stop_keys(store), set())

    def test_multi_pool_coexists_via_per_pool_scope_override_without_snapshot_rules(self):
        root = self.root / 'multi-pool-scope-override'
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(
            **self.grant,
            scope={
                'pools': {
                    'devin_code_plan': {
                        'requiredWindows': [1440, 10080],
                        'buffers': {'1440': 15, '10080': 5},
                    }
                }
            },
        )
        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': request['poolId']},
                    'delivery': {'verdict': 'development_started'}}

        # Neither pool carries admissionWindows; devin uses scope.pools override,
        # codex falls back to the default 300/10080 scope.
        devin_pool = self._devin_pool(at=self.at, admission_windows=None)
        codex_pool = {
            **queue(1, at=self.at)['quotaDecision']['poolSnapshots']['pool'],
            'poolId': 'codex_primary',
        }
        snap_devin = self._multi_pool_snapshot(
            1, 2, selected='devin', at=self.at, devin_pool=devin_pool, codex_pool=codex_pool)
        first = store.tick(lambda: snap_devin, runtime_id='runtime-test', launch=launch)
        self.assertEqual(first['action'], 'launched')
        self.assertEqual(calls[0]['poolId'], 'devin_code_plan')
        self.assertEqual(calls[0]['reservation'], {'1440': 15.0, '10080': 5.0})

        store.settle(first['attemptId'], 'Validating',
                     evidence={'changeSha': 'c' * 40, 'developmentCompleted': True},
                     at=self.at + 100)
        store.settle(first['attemptId'], 'ReadyForReview',
                     evidence={'verificationPassed': True, 'changeSha': 'c' * 40,
                               'verificationSha': 'c' * 40},
                     at=self.at + 200)
        store.settle(first['attemptId'], 'Accepted', reason='done',
                     evidence={'verdict': 'accepted', 'reviewedHeadSha': 'c' * 40,
                               'changeSha': 'c' * 40, 'verificationPassed': True},
                     at=self.at + 300)

        self.at += 1000
        devin_pool2 = self._devin_pool(at=self.at, admission_windows=None)
        codex_pool2 = {
            **queue(2, at=self.at)['quotaDecision']['poolSnapshots']['pool'],
            'poolId': 'codex_primary',
        }
        snap_codex = self._multi_pool_snapshot(
            2, selected='codex', at=self.at, devin_pool=devin_pool2, codex_pool=codex_pool2)
        second = store.tick(lambda: snap_codex, runtime_id='runtime-test', launch=launch)
        self.assertEqual(second['action'], 'launched')
        self.assertEqual(calls[1]['poolId'], 'codex_primary')
        self.assertEqual(calls[1]['reservation'], {'300': 15.0, '10080': 5.0})

    def test_devin_1440_10080_fail_closed_cases_and_auto_recovery(self):
        cases = (
            ('missing-daily',
             lambda p: p.update(primaryWindow=None), 'window_missing'),
            ('missing-weekly',
             lambda p: p.update(secondaryWindow=None), 'window_missing'),
            ('no-windows',
             lambda p: p.update(primaryWindow=None, secondaryWindow=None), 'window_missing'),
            ('stale-daily-window',
             lambda p: p.update(primaryWindow=window(20, 1440, NOW + 3_600_000, NOW - 400_000)),
             'window_unknown'),
            ('expired-reset',
             lambda p: p.update(primaryWindow=window(20, 1440, NOW - 1, NOW)),
             'window_unknown'),
            ('daily-below-reserve-plus-buffer',
             lambda p: p.update(primaryWindow=window(56, 1440, NOW + 3_600_000, NOW)),
             'window_below_reserve'),
            ('weekly-below-reserve-plus-buffer',
             lambda p: p.update(secondaryWindow=window(66, 10080, NOW + 86_400_000, NOW)),
             'window_below_reserve'),
            ('empty-admission-windows',
             lambda p: p.update(admissionWindows=[]), 'window_unknown'),
            ('malformed-admission-windows',
             lambda p: p.update(admissionWindows=[{'windowMinutes': 0}]), 'window_unknown'),
            ('missing-admission-window-fields',
             lambda p: p.update(admissionWindows=[{'windowMinutes': 1440}]), 'window_unknown'),
            ('duplicate-admission-windows',
             lambda p: p.update(admissionWindows=[
                 {'windowMinutes': 1440, 'userReservePercent': 30, 'taskBufferPercent': 15},
                 {'windowMinutes': 1440, 'userReservePercent': 30, 'taskBufferPercent': 5},
             ]), 'window_unknown'),
            ('no-declared-rules-falls-back-to-300',
             lambda p: p.pop('admissionWindows', None), 'window_missing'),
        )
        for name, mutate, expected_code in cases:
            with self.subTest(case=name):
                root = self.root / ('devin-fail-' + name)
                store = scheduler.open_store(root, clock=lambda: self.at)
                store.authorize(**self.grant)
                devin = self._devin_pool(at=self.at)
                mutate(devin)
                snap = self._multi_pool_snapshot(1, selected='devin', at=self.at, devin_pool=devin)
                calls = []
                result = store.tick(lambda: snap, runtime_id='runtime-test',
                                    launch=lambda r: calls.append(r))
                # Issue #566: the broken devin pool is skipped and the same
                # issue falls back to the healthy codex_primary candidate;
                # the devin pool stop is still persisted for operators.
                self.assertEqual(result['action'], 'launched')
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0]['poolId'], 'codex_primary')
                self.assertIn(('pool', 'devin_code_plan', expected_code),
                              self._active_stop_keys(store))

        # Verify transient window_missing on devin_code_plan auto-recovers once
        # a fresh snapshot restores the declared 1440/10080 windows. The codex
        # pool is broken in the first snapshot too so no fallback can launch.
        root = self.root / 'devin-recover'
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        missing_daily = self._devin_pool(at=self.at, primaryWindow=None)
        broken_codex = {
            'poolId': 'codex_primary', 'observedAt': self.at,
            'source': 'live_quota', 'isStale': False,
            'observationIsAttributed': True, 'activeInFlight': 0,
            'admission': {'status': 'admitted'},
            'primaryWindow': None,
            'secondaryWindow': window(40, 10080, self.at + 86_400_000, self.at),
            'admissionWindows': [
                {'windowMinutes': 300, 'userReservePercent': 30,
                 'taskBufferPercent': 15},
                {'windowMinutes': 10080, 'userReservePercent': 30,
                 'taskBufferPercent': 5},
            ],
        }
        snap_missing = self._multi_pool_snapshot(1, selected='devin', at=self.at,
                                                 devin_pool=missing_daily,
                                                 codex_pool=broken_codex)
        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': request['poolId']},
                    'delivery': {'verdict': 'development_started'}}

        paused = store.tick(lambda: snap_missing, runtime_id='runtime-test', launch=launch)
        self.assertEqual((paused['action'], paused['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        self.assertEqual(calls, [])

        self.at += 60_000
        snap_healthy = self._multi_pool_snapshot(1, selected='devin', at=self.at)
        recovered = store.tick(lambda: snap_healthy, runtime_id='runtime-test', launch=launch)
        self.assertEqual(recovered['action'], 'launched')
        self.assertEqual(len(calls), 1)
        self.assertEqual(store.active_stops(), [])

    def test_dependency_state_cache_persists_across_restart_and_enforces_bounds(self):
        root = self.root / 'dep-cache'
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        repo = self.grant['repo']

        # Persist via scheduler reconciliation facts and snapshot observations.
        store.record_dependency_states(repo, [
            {'issue': 439, 'state': 'closed', 'source': 'scheduler_reconcile',
             'observedAt': self.at, 'detail': 'attempt-439'},
            {'issue': 438, 'state': 'merged', 'source': 'snapshot_timeline_pr',
             'observedAt': self.at, 'detail': 'pr#463'},
            # Untrusted source and unknown state must never be trusted.
            {'issue': 500, 'state': 'closed', 'source': 'issue_body',
             'observedAt': self.at},
            {'issue': 501, 'state': 'unknown', 'source': 'scheduler_reconcile',
             'observedAt': self.at},
        ])
        # Simulate restart with a fresh SchedulerStore instance.
        restarted = scheduler.open_store(root, clock=lambda: self.at)
        self.assertEqual(restarted.dependency_states(repo, now=self.at),
                         {'439': 'closed', '438': 'merged'})
        self.assertEqual(restarted.dependency_states('id:other-repo', now=self.at), {})

        # Fail-closed on expiry and future timestamps.
        expired_now = self.at + scheduler.DEPENDENCY_CACHE_TTL_MS + 1
        self.assertEqual(restarted.dependency_states(repo, now=expired_now), {})
        past_now = self.at - scheduler.CLOCK_SKEW_MS - 1
        self.assertEqual(restarted.dependency_states(repo, now=past_now), {})

        # Snapshot extraction skips open issues even if a merged PR mentions them.
        obs = scheduler.extract_snapshot_dependency_observations({
            'at': self.at,
            'issues': [issue(10, state='open'), issue(11, state='closed')],
            'pullRequests': [
                {'number': 70, 'state': 'merged', 'linkedIssues': [10, 12]},
                {'number': 71, 'state': 'open', 'linkedIssues': [13]},
            ],
        })
        by_issue = {row['issue']: row for row in obs}
        self.assertEqual(by_issue[10]['state'], 'open')
        self.assertEqual(by_issue[11]['state'], 'closed')
        self.assertEqual(by_issue[12]['state'], 'merged')
        self.assertNotIn(13, by_issue)

    def test_dependency_state_cache_unblocks_downstream_issue_in_tick(self):
        root = self.root / 'dep-unblock'
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        downstream = issue(440, body='Depends on: #439\n\nAcceptance:\n- done')

        def make_snap():
            data = queue(440, at=self.at)
            data['issues'] = [downstream]
            return data

        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': request['poolId']},
                    'delivery': {'verdict': 'development_started'}}

        # Without cache or authorization entry, #440 stays waiting/dependency_unverified.
        first = store.tick(make_snap, runtime_id='runtime-test', launch=launch)
        self.assertEqual(first['action'], 'no_launch')
        self.assertEqual(first['plan']['status'], 'waiting')
        self.assertEqual(calls, [])

        # Reconciliation observes #439 closed; persist and reopen store (restart).
        store.tick(make_snap, runtime_id='runtime-test', launch=launch,
                   facts={'issueStates': {'439': 'closed'}})
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]['issue'], 440)

        # Verify the persisted cache survives restart on disk.
        restarted = scheduler.open_store(root, clock=lambda: self.at)
        self.assertEqual(restarted.dependency_states(self.grant['repo'], now=self.at),
                         {'439': 'closed', '440': 'open'})

    def test_plan_dependency_states_drops_stale_open_keeps_resolved(self):
        # #534: a cached `open` for an issue absent from the open listing is
        # unverifiable TTL residue — only resolved states may be injected.
        states = scheduler.plan_dependency_states(
            {'439': 'open', '438': 'closed', '437': 'merged', '436': 'closed'},
            [issue(436), issue(435, state='closed')])
        self.assertEqual(states, {'438': 'closed', '437': 'merged'})
        self.assertEqual(scheduler.plan_dependency_states(None, [issue(1)]), {})
        self.assertEqual(scheduler.plan_dependency_states({}, [issue(1)]), {})

    def test_stale_cached_open_dependency_retries_refresh_then_unblocks(self):
        # #534 end to end at the scheduler layer: round 1 cached `open` for a
        # prerequisite that has since left the open listing; the stale entry
        # must not pin the downstream issue on `dependency_open`. Once the
        # collect round's `github.workItem` refresh records `closed`, the
        # next tick launches.
        root = self.root / 'dep-stale-open'
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        repo = self.grant['repo']
        store.record_dependency_states(repo, [
            {'issue': 439, 'state': 'open', 'source': 'snapshot_issue',
             'observedAt': self.at}], at=self.at)
        data = queue(440, at=self.at)
        data['issues'] = [issue(440, body='Depends on: #439\n\nAcceptance:\n- done')]

        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': request['poolId']},
                    'delivery': {'verdict': 'development_started'}}

        first = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertEqual(first['action'], 'no_launch')
        self.assertEqual(first['plan']['status'], 'waiting')
        self.assertEqual(calls, [])

        # The collect round's bounded probe observed the real `closed` state.
        store.record_dependency_states(repo, [
            {'issue': 439, 'state': 'closed', 'source': 'dependency_refresh',
             'observedAt': self.at}], at=self.at)
        second = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertEqual(second['action'], 'launched')
        self.assertEqual(calls[0]['issue'], 440)

    # ------------------------------------------------- issue #565 retry gate

    def terminal_attempt(self, number, *, allow_auto_retry=True, launched=True,
                         retry_evidence=None):
        """A Cancelled(exited) attempt on its own task key, fully settled."""
        store = self.store()
        repo = self.grant['repo']
        identity = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, identity, number)
        attempt = 'attempt-%d' % (len(store.attempts()) + 1)
        request = dict(repo=repo, providerIdentity=identity,
                       runtimeId='runtime-test', issue=number, poolId='pool',
                       attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=number,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        if launched:
            store.record_launch(attempt, {
                'status': 'started',
                'worktree': {'id': 'wt-%s' % attempt,
                             'agentTerminalHandle': 'term-%s' % attempt}})
        store.settle(attempt, 'Unconfirmed', reason='lost_receipt')
        store.settle(attempt, 'Reconciling')
        evidence = {'proof': 'audit'}
        if retry_evidence:
            evidence.update(retry_evidence)
        store.settle(attempt, 'Cancelled', reason='operator_cancel',
                     evidence=evidence, termination='exited',
                     allow_auto_retry=allow_auto_retry)
        return attempt

    def gate_key(self, number):
        return scheduler.task_key_for(self.grant['repo'],
                                      self.grant['provider_identity'], number)

    def test_retry_gate_first_attempt_is_eligible(self):
        gate = self.store().retry_gate(self.gate_key(7))
        self.assertEqual((gate['allowed'], gate['reason']), (True, 'no_prior_attempt'))

    def test_retry_gate_denies_in_flight_and_unlicensed_terminal(self):
        store = self.store()
        pending = self.pending(1)
        gate = store.retry_gate(self.gate_key(1))
        self.assertEqual((gate['allowed'], gate['reason']),
                         (False, 'attempt_in_flight'))
        self.assertEqual(gate['prevAttemptId'], pending)
        # Free the slot, then a terminal attempt without retry permission is
        # an explicit exclusion.
        store.settle(pending, 'Cancelled', reason='gone',
                     evidence={'proof': 'audit'}, termination='exited',
                     allow_auto_retry=True)
        cancelled = self.terminal_attempt(2, allow_auto_retry=False)
        gate = store.retry_gate(self.gate_key(2))
        self.assertEqual((gate['allowed'], gate['reason']),
                         (False, 'retry_not_allowed'))
        self.assertEqual(gate['prevAttemptId'], cancelled)

    def test_retry_gate_manual_takeover(self):
        store = self.store()
        attempt = self.pending(3)
        store.settle(attempt, 'Blocked', reason='needs_operator')
        store.takeover(attempt, reason='operator', process='exited')
        gate = store.retry_gate(self.gate_key(3))
        self.assertEqual((gate['allowed'], gate['reason']),
                         (False, 'manual_takeover'))

    def test_retry_gate_reconcile_required(self):
        store = self.store()
        unresolved = self.pending(4)
        store.settle(unresolved, 'Cancelled', reason='gone',
                     evidence={'proof': 'audit'}, termination='exited',
                     allow_auto_retry=True)
        # A generation still awaiting reconciliation is reconcile-only even
        # though its attempt row already settled terminal.
        with store._transaction(write=True) as connection:
            connection.execute(
                "UPDATE issue_generations SET send_status = 'pending_reconcile' "
                'WHERE task_key = ?', (self.gate_key(4),))
        gate = store.retry_gate(self.gate_key(4))
        self.assertEqual((gate['allowed'], gate['reason']),
                         (False, 'reconcile_required'))

    def test_retry_gate_requires_process_and_workspace_proof_for_sent(self):
        store = self.store()
        attempt = self.terminal_attempt(5, retry_evidence=None)
        gate = store.retry_gate(self.gate_key(5))
        # termination='exited' proves the process; the workspace disposition
        # is still missing, so only fresh evidence may satisfy the gate.
        self.assertEqual((gate['allowed'], gate['reason']),
                         (False, 'workspace_undisposed'))
        store.record_retry_evidence(
            attempt, workspace={'disposition': 'archived',
                                'proof': 'worktree.list isArchived'})
        gate = store.retry_gate(self.gate_key(5))
        self.assertEqual((gate['allowed'], gate['reason']), (True, 'eligible'))
        self.assertEqual(gate['generation'], 1)

    def test_retry_gate_never_started_needs_no_disposition(self):
        store = self.store()
        repo = self.grant['repo']
        identity = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, identity, 6)
        attempt = 'attempt-%d' % (len(store.attempts()) + 1)
        request = dict(repo=repo, providerIdentity=identity,
                       runtimeId='runtime-test', issue=6, poolId='pool',
                       attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=6,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        store.settle(attempt, 'Unconfirmed', reason='lost_receipt')
        store.settle(attempt, 'Reconciling')
        store.reconcile(attempt, {
            'runtimeId': 'runtime-test', 'attemptId': attempt,
            'process': {'state': 'never_started', 'proof': 'audit'}},
            allow_auto_retry=True)
        gate = store.retry_gate(key)
        self.assertEqual((gate['allowed'], gate['reason']), (True, 'eligible'))

    def test_record_retry_evidence_validation(self):
        store = self.store()
        attempt = self.terminal_attempt(8)
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'retry_evidence_invalid'):
            store.record_retry_evidence(
                attempt, workspace={'disposition': 'archived'})
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'retry_evidence_invalid'):
            store.record_retry_evidence(
                attempt, workspace={'disposition': 'deleted',
                                    'proof': 'guess'})
        live = self.pending(9)
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'retry_evidence_state_not_allowed'):
            store.record_retry_evidence(
                live, workspace={'disposition': 'removed', 'proof': 'audit'})

    # --------------------------------------------- issue #592 retry approval

    def failed_attempt(self, number, *, retry_evidence=None, launched=True,
                       runtime_id='runtime-test'):
        """A Failed attempt on its own task key, settled without retry rights."""
        store = self.store()
        repo = self.grant['repo']
        identity = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, identity, number)
        attempt = 'attempt-%d' % (len(store.attempts()) + 1)
        request = dict(repo=repo, providerIdentity=identity,
                       runtimeId=runtime_id, issue=number, poolId='pool',
                       attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=number,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        if launched:
            store.record_launch(attempt, {
                'status': 'started',
                'worktree': {'id': 'wt-%s' % attempt,
                             'agentTerminalHandle': 'term-%s' % attempt}})
        store.settle(attempt, 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        store.settle(attempt, 'Failed', reason='development_failed')
        if retry_evidence:
            store.record_retry_evidence(attempt, **retry_evidence)
        return attempt, key

    FULL_EVIDENCE = {'process': {'state': 'exited', 'proof': 'handle closed'},
                     'workspace': {'disposition': 'archived',
                                   'proof': 'worktree.list isArchived'}}

    def test_authorize_retry_requires_recorded_isolation_proofs(self):
        store = self.store()
        attempt, key = self.failed_attempt(11)
        verdict = store.retry_authorization(key)
        self.assertEqual((verdict['eligible'], verdict['reason'],
                          verdict['authorized']),
                         (False, 'process_not_terminated', False))
        self.assertEqual(verdict['attemptId'], attempt)
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'process_not_terminated'):
            store.authorize_retry(key, attempt_id=attempt, reason='operator',
                                  actor='operator', at=self.at)
        store.record_retry_evidence(
            attempt, process=self.FULL_EVIDENCE['process'])
        verdict = store.retry_authorization(key)
        self.assertEqual(verdict['reason'], 'workspace_undisposed')
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'workspace_undisposed'):
            store.authorize_retry(key, attempt_id=attempt, reason='operator',
                                  actor='operator', at=self.at)
        store.record_retry_evidence(
            attempt, workspace=self.FULL_EVIDENCE['workspace'])
        verdict = store.retry_authorization(key)
        self.assertEqual((verdict['eligible'], verdict['reason']), (True, None))

    def test_authorize_retry_flips_gate_and_is_idempotent(self):
        store = self.store()
        attempt, key = self.failed_attempt(
            12, retry_evidence=self.FULL_EVIDENCE)
        result = store.authorize_retry(key, attempt_id=attempt,
                                       reason='old workspace archived',
                                       actor='operator', at=self.at)
        self.assertEqual((result['authorized'], result['duplicate']),
                         (True, False))
        gate = store.retry_gate(key)
        self.assertEqual((gate['allowed'], gate['reason']), (True, 'eligible'))
        again = store.authorize_retry(key, attempt_id=attempt, reason='again',
                                      actor='operator', at=self.at)
        self.assertEqual(again['duplicate'], True)
        self.assertEqual(store.attempt(attempt)['allowAutoRetry'], True)

    def test_authorize_retry_rejects_stale_and_ineligible(self):
        store = self.store()
        attempt, key = self.failed_attempt(13, retry_evidence=self.FULL_EVIDENCE)
        with self.assertRaisesRegex(scheduler.SchedulerError, 'stale_attempt'):
            store.authorize_retry(key, attempt_id='attempt-other',
                                  reason='stale click', actor='operator',
                                  at=self.at)
        live = self.pending(14)
        live_key = self.gate_key(14)
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'attempt_in_flight'):
            store.authorize_retry(live_key, attempt_id=live, reason='x',
                                  actor='operator', at=self.at)
        store.settle(live, 'Cancelled', reason='gone',
                     evidence={'proof': 'audit'}, termination='exited',
                     allow_auto_retry=True)
        # ManualTakeover is never retry-authorizable.
        takeover = self.pending(15)
        store.settle(takeover, 'Blocked', reason='needs_operator')
        store.takeover(takeover, reason='operator', process='exited')
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'retry_state_not_allowed'):
            store.authorize_retry(self.gate_key(15), attempt_id=takeover,
                                  reason='x', actor='operator', at=self.at)
        # A generation awaiting reconciliation stays reconcile-only.
        pending_reconcile = self.pending(16)
        store.settle(pending_reconcile, 'Cancelled', reason='gone',
                     evidence={'proof': 'audit'}, termination='exited',
                     allow_auto_retry=False)
        with store._transaction(write=True) as connection:
            connection.execute(
                "UPDATE issue_generations SET send_status = 'pending_reconcile' "
                'WHERE task_key = ?', (self.gate_key(16),))
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'reconcile_required'):
            store.authorize_retry(self.gate_key(16),
                                  attempt_id=pending_reconcile, reason='x',
                                  actor='operator', at=self.at)

    def test_authorize_retry_never_started_needs_no_proofs(self):
        store = self.store()
        repo = self.grant['repo']
        identity = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, identity, 17)
        attempt = 'attempt-%d' % (len(store.attempts()) + 1)
        request = dict(repo=repo, providerIdentity=identity,
                       runtimeId='runtime-test', issue=17, poolId='pool',
                       attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=17,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        store.settle(attempt, 'Unconfirmed', reason='lost_receipt')
        store.settle(attempt, 'Reconciling')
        store.reconcile(attempt, {
            'runtimeId': 'runtime-test', 'attemptId': attempt,
            'process': {'state': 'never_started', 'proof': 'audit'}},
            allow_auto_retry=False)
        result = store.authorize_retry(key, attempt_id=attempt, reason='retry',
                                       actor='operator', at=self.at)
        self.assertTrue(result['authorized'])
        self.assertEqual(store.retry_gate(key)['reason'], 'eligible')

    def test_retry_evidence_pending_lists_only_gap_rows_newest_first(self):
        store = self.store()
        first, _ = self.failed_attempt(18)  # no evidence -> pending
        second, _ = self.failed_attempt(
            19, retry_evidence=self.FULL_EVIDENCE)  # complete -> skipped
        pending = store.retry_evidence_pending(limit=8)
        self.assertEqual([item['attemptId'] for item in pending], [first])
        self.assertEqual(pending[0]['reason'], 'process_not_terminated')
        self.assertEqual(pending[0]['runtimeId'], 'runtime-test')
        limited = store.retry_evidence_pending(limit=1)
        self.assertEqual(len(limited), 1)

    def renew_authorization(self, store):
        auth = store.authorization()
        return store.renew_authorization(
            previous_auth_id=auth['authId'], repo=auth['repo'],
            provider_identity=auth['providerIdentity'],
            runtime_id=auth['runtimeId'], deadline_at=auth['deadlineAt'],
            max_starts=auth['maxStarts'], launch_mode=auth['launchMode'],
            write_scope=auth['writeScope'], budget=auth['budget'],
            scope=auth['scope'], at=self.at)

    def test_retry_evidence_pending_scopes_runtime_before_limit_and_rotates(self):
        store = self.store()
        # Foreign-runtime rows can only exist under a rebound authorization;
        # reserve pins request.runtimeId to the active auth's runtime.
        store.rebind_runtime(
            runtime_id='runtime-other', actor='operator', reason='test rebind',
            expected_repo=self.grant['repo'],
            expected_provider_identity=self.grant['provider_identity'],
            at=self.at)
        foreign = [self.failed_attempt(number, runtime_id='runtime-other')[0]
                   for number in (30, 31, 32)]
        store.rebind_runtime(
            runtime_id='runtime-test', actor='operator', reason='test rebind',
            expected_repo=self.grant['repo'],
            expected_provider_identity=self.grant['provider_identity'],
            at=self.at)
        self.renew_authorization(store)
        mine, _ = self.failed_attempt(40)
        attempts = [mine] + [self.failed_attempt(number)[0]
                             for number in (41, 42, 43)]
        # limit=2 with three newer foreign rows pending: scoping happens
        # before the bound, so the page holds only this runtime's rows.
        first = store.retry_evidence_pending(limit=2, runtime_id='runtime-test')
        second = store.retry_evidence_pending(limit=2, runtime_id='runtime-test')
        self.assertEqual(len(first), 2)
        served = {item['attemptId'] for item in first + second}
        self.assertEqual(served, set(attempts))
        self.assertFalse(served & set(foreign))
        self.assertTrue(all(item['runtimeId'] == 'runtime-test'
                            for item in first + second))

    def test_retry_gate_denies_non_current_schema(self):
        store = self.store()
        self.terminal_attempt(
            10, retry_evidence={
                'workspace': {'disposition': 'archived', 'proof': 'wt archived'},
                'process': {'state': 'exited', 'proof': 'handle closed'}})
        key = self.gate_key(10)
        self.assertEqual(store.retry_gate(key)['reason'], 'eligible')
        # Simulate a store an older writer could still open: v2 rows keep
        # their history but carry no generation/license tables.
        import sqlite3 as _sqlite3
        with _sqlite3.connect(store.path) as connection:
            connection.execute('DROP TABLE issue_retries')
            connection.execute('DROP TABLE issue_generations')
            connection.execute(
                "UPDATE meta SET value = '2' WHERE key = 'schemaVersion'")
            connection.execute(
                'ALTER TABLE attempts DROP COLUMN generation')
        gate = store.retry_gate(key)
        self.assertEqual((gate['allowed'], gate['reason']),
                         (False, 'schema_not_current'))

    def test_reserve_refuses_unresolved_generation_inside_transaction(self):
        store = self.store()
        attempt = self.pending(1)
        # Release the claim artificially so the generation guard — not
        # claim_held — is what refuses the next reserve.
        with store._transaction(write=True) as connection:
            connection.execute(
                "UPDATE attempts SET claim = 'released', slot = 'released', "
                "reservation = 'released' WHERE attempt_id = ?", (attempt,))
            connection.execute(
                "UPDATE issue_generations SET send_status = 'pending_reconcile' "
                'WHERE task_key = ?', (self.gate_key(1),))
        request = dict(repo=self.grant['repo'],
                       providerIdentity=self.grant['provider_identity'],
                       runtimeId='runtime-test', issue=1, poolId='pool',
                       attemptId='attempt-2')
        with self.assertRaisesRegex(scheduler.SchedulerError, 'reconcile_required'):
            store.reserve(attempt_id='attempt-2', request=request, issue=1,
                          task_key=self.gate_key(1), pool_id='pool')
        self.assertEqual(store.attempt('attempt-2'), None)

    FULL_RETRY_EVIDENCE = {
        'workspace': {'disposition': 'archived', 'proof': 'wt archived'},
        'process': {'state': 'exited', 'proof': 'handle closed'}}

    def retry_request(self, number, attempt_id):
        return dict(repo=self.grant['repo'],
                    providerIdentity=self.grant['provider_identity'],
                    runtimeId='runtime-test', issue=number, poolId='pool',
                    attemptId=attempt_id)

    def test_retry_license_single_use_under_concurrent_reserve(self):
        store = self.store()
        previous = self.terminal_attempt(
            20, retry_evidence=self.FULL_RETRY_EVIDENCE)
        key = self.gate_key(20)
        barrier = Barrier(4)

        def reserve(number):
            barrier.wait(timeout=5)
            attempt_id = 'retry-%d' % number
            try:
                row = store.reserve(
                    attempt_id=attempt_id,
                    request=self.retry_request(20, attempt_id), issue=20,
                    task_key=key, pool_id='pool')
                return row['attemptId']
            except scheduler.SchedulerError as error:
                return error.code

        with ThreadPoolExecutor(4) as workers:
            results = list(workers.map(reserve, range(4)))
        winners = [row for row in results if isinstance(row, str)
                   and row.startswith('retry-')]
        self.assertEqual(len(winners), 1)
        self.assertTrue(all(row in ('claim_held', 'concurrency_full',
                                    'reconcile_required', 'start_limit_reached')
                            for row in results if row != winners[0]))
        licenses = store.issue_retries(key)
        self.assertEqual(len(licenses), 1)
        self.assertEqual((licenses[0]['prevAttemptId'], licenses[0]['status']),
                         (previous, 'claimed'))
        # A duplicate start returns early and never re-consumes the license.
        store.start(winners[0])
        store.start(winners[0])
        self.assertEqual(store.issue_retries(key)[0]['status'], 'consumed')
        self.assertEqual(store.issue_retries(key)[0]['consumedAt'], self.at)

    def test_post_start_never_sent_reconcile_releases_quota_once(self):
        # Crash point 4a: SQLite start committed, the RPC was never sent.
        store = self.store()
        self.terminal_attempt(40, retry_evidence=self.FULL_RETRY_EVIDENCE)
        key = self.gate_key(40)
        attempt = 'attempt-40-retry'
        store.reserve(attempt_id=attempt,
                      request=self.retry_request(40, attempt), issue=40,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        self.assertEqual(store.issue_retries(key)[0]['status'], 'consumed')
        # Reconcile proves never-started: terminal Cancelled, quota refunded
        # exactly once, the consumed license is never released or re-claimed.
        result = store.reconcile(attempt, {
            'runtimeId': 'runtime-test', 'attemptId': attempt,
            'process': {'state': 'never_started', 'proof': 'audit'}},
            allow_auto_retry=True)
        self.assertEqual(result['state'], 'Cancelled')
        # A repeated reconcile is refused: settlement happens exactly once.
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'reconcile_state_not_allowed'):
            store.reconcile(attempt, {
                'runtimeId': 'runtime-test', 'attemptId': attempt,
                'process': {'state': 'never_started', 'proof': 'audit'}},
                allow_auto_retry=True)
        row = store.attempt(attempt)
        self.assertEqual((row['termination'], row['refunded']),
                         ('never_started', True))
        self.assertEqual(store.authorization()['startsUsed'], 1)
        self.assertEqual([item['status'] for item in store.issue_retries(key)],
                         ['consumed'])
        # The next generation is eligible and claims a fresh license.
        gate = store.retry_gate(key)
        self.assertEqual(gate['reason'], 'eligible')
        second = 'attempt-40-retry-2'
        store.reserve(attempt_id=second,
                      request=self.retry_request(40, second), issue=40,
                      task_key=key, pool_id='pool')
        self.assertEqual([item['status'] for item in store.issue_retries(key)],
                         ['consumed', 'claimed'])

    def test_post_start_sent_reconcile_is_terminal_and_read_only(self):
        # Crash point 4b/5: the send happened; only read-only facts settle it.
        store = self.store()
        self.terminal_attempt(41, retry_evidence=self.FULL_RETRY_EVIDENCE)
        key = self.gate_key(41)
        attempt = 'attempt-41-retry'
        store.reserve(attempt_id=attempt,
                      request=self.retry_request(41, attempt), issue=41,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        store.record_launch(attempt, {
            'status': 'started',
            'worktree': {'id': 'wt-41', 'agentTerminalHandle': 'term-41'}})
        facts = {'runtimeId': 'runtime-test', 'attemptId': attempt,
                 'workspace': {'id': 'wt-41'},
                 'terminal': {'handle': 'term-41', 'agentRunning': False,
                              'exited': True},
                 'process': {'state': 'exited', 'proof': 'audit'}}
        result = store.reconcile(attempt, facts, allow_auto_retry=True)
        self.assertEqual(result['state'], 'Cancelled')
        row = store.attempt(attempt)
        self.assertEqual((row['termination'], row['refunded']), ('exited', False))
        self.assertEqual(store.authorization()['startsUsed'], 2)
        self.assertEqual(store.issue_retries(key)[0]['status'], 'consumed')
        # Occupancy released but the workspace disposition is still unproven:
        # the gate denies until fresh evidence records archived/removed.
        gate = store.retry_gate(key)
        self.assertEqual(gate['reason'], 'workspace_undisposed')
        store.record_retry_evidence(
            attempt, workspace={'disposition': 'removed', 'proof': 'wt deleted'})
        self.assertEqual(store.retry_gate(key)['reason'], 'eligible')
        # A repeated reconcile of the same facts is refused, never re-settled.
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'reconcile_state_not_allowed'):
            store.reconcile(attempt, facts, allow_auto_retry=True)

    def test_unversioned_attempt_disables_new_generation_retry(self):
        # An attempts row without a generation can only come from a pre-v3
        # writer; new-generation retry stays off while it cannot be excluded.
        store = self.store()
        self.terminal_attempt(42, retry_evidence=self.FULL_RETRY_EVIDENCE)
        key = self.gate_key(42)
        self.assertEqual(store.retry_gate(key)['reason'], 'eligible')
        with store._transaction(write=True) as connection:
            connection.execute(
                'UPDATE attempts SET generation = NULL WHERE task_key = ?',
                (key,))
        self.assertEqual(store.retry_gate(key)['reason'], 'unversioned_attempt')
        with self.assertRaisesRegex(scheduler.SchedulerError,
                                    'unversioned_attempt'):
            store.reserve(attempt_id='attempt-42-old-writer',
                          request=self.retry_request(42, 'attempt-42-old-writer'),
                          issue=42, task_key=key, pool_id='pool')

    def test_terminal_settle_closes_generation_and_merges_evidence(self):
        store = self.store()
        attempt = self.terminal_attempt(
            11, retry_evidence={
                'workspace': {'disposition': 'removed', 'proof': 'wt deleted'},
                'process': {'state': 'exited', 'proof': 'handle closed'}})
        row = store.attempt(attempt)
        self.assertEqual(row['state'], 'Cancelled')
        evidence = row['worktree']['retryEvidence']
        self.assertEqual(evidence['workspace']['disposition'], 'removed')
        self.assertEqual(evidence['process']['state'], 'exited')
        generation = store.issue_generation(self.gate_key(11))
        self.assertEqual(generation['sendStatus'], 'reconciled')

    # ------------------------------------------------- issue #566 acceptance

    @staticmethod
    def _issue_refusing_prepare(allowed):
        """A prepare-stage refusal for every issue outside ``allowed``."""
        def prepare(request, _authorization, _recommended):
            if request.get('issue') not in allowed:
                raise scheduler.SchedulerError('already_bound')
            return None
        return prepare

    def _fresh_store(self, name, data):
        store = scheduler.open_store(self.root / name, clock=lambda: self.at)
        store.authorize(**self.grant)
        return store

    def test_candidate_loop_launches_next_eligible_after_local_block(self):
        # Acceptance: A locally blocked, B eligible in the same round — only
        # B is launched and A's skip is recorded with its own reason.
        data = queue(1, 2)
        store = self._fresh_store('dual-candidate', data)
        result = store.tick(lambda: data, runtime_id='runtime-test',
                            launch=self.launch,
                            prepare=self._issue_refusing_prepare({2}))
        self.assertEqual(result['action'], 'launched')
        self.assertEqual([call['issue'] for call in self.calls], [2])
        self.assertEqual(
            [(check['issue'], check['category'], check['reason'])
             for check in result['candidateChecks']],
            [(1, 'local', 'already_bound')])
        states = store.candidate_check_states(
            self.grant['repo'], data['issues'], at=self.at)
        self.assertTrue(states[1]['cooled'])
        self.assertEqual(states[1]['skipCount'], 1)
        self.assertNotIn(2, states)

    def test_all_candidates_blocked_reports_bounded_per_item_reasons(self):
        data = queue(1, 2)
        store = self._fresh_store('all-blocked', data)
        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': 'pool'},
                    'delivery': {'verdict': 'development_started'}}

        result = store.tick(lambda: data, runtime_id='runtime-test',
                            launch=launch,
                            prepare=self._issue_refusing_prepare({3}))
        self.assertEqual((result['action'], result['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        self.assertEqual(calls, [])
        checks = result['candidateChecks']
        self.assertLessEqual(len(checks), scheduler.CANDIDATE_CHECK_MAX)
        self.assertEqual({check['issue'] for check in checks}, {1, 2})
        self.assertTrue(all(check['category'] == 'local'
                            and check['reason'] == 'already_bound'
                            for check in checks))
        states = store.candidate_check_states(
            self.grant['repo'], data['issues'], at=self.at)
        self.assertTrue(all(states[number]['cooled'] for number in (1, 2)))

    def test_candidate_cooldown_rotates_past_bound_and_readmits_p0(self):
        # Acceptance: >5 candidates advance across rounds through cooldown;
        # a new P0 is not starved; an evidence change rechecks early.
        data = queue(*range(1, 8))
        store = self._fresh_store('candidate-rotation', data)
        allowed = set()

        def prepare(request, _authorization, _recommended):
            if request.get('issue') not in allowed:
                raise scheduler.SchedulerError('already_bound')
            return None

        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': 'pool'},
                    'delivery': {'verdict': 'development_started'}}

        def tick():
            return store.tick(lambda: data, runtime_id='runtime-test',
                              launch=launch, prepare=prepare)

        first = tick()
        self.assertEqual((first['action'], first['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        self.assertEqual([check['issue'] for check in first['candidateChecks']],
                         [1, 2, 3, 4, 5])

        # Round 2 at the same instant: issues 1-5 are cooled out, so the
        # bounded loop reaches the previously unchecked 6 and 7.
        second = tick()
        self.assertEqual((second['action'], second['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        self.assertEqual({check['issue'] for check in second['candidateChecks']},
                         {6, 7})
        self.assertEqual(calls, [])

        # A new P0 candidate is eligible immediately — cooldown never
        # outranks priority — and launches while the rest stay cooled.
        data['issues'].append(issue(8, labels=['agent-ready', 'p0']))
        allowed.add(8)
        third = tick()
        self.assertEqual(third['action'], 'launched')
        self.assertEqual([call['issue'] for call in calls], [8])

        # Settle the launched attempt and close its issue so the slot is
        # free; mutating issue 1's frozen facts is then the
        # early-invalidation signal: its cooldown clears and the very next
        # round rechecks it even though next_check_at has not expired.
        store.settle(third['attemptId'], 'Cancelled', reason='stopped',
                     termination='exited', evidence={'proof': 'exit receipt'})
        data['issues'] = [item for item in data['issues']
                          if item['number'] != 8]
        for item in data['issues']:
            if item['number'] == 1:
                item['title'] = 'Issue 1 retitled'
        fourth = tick()
        self.assertEqual((fourth['action'], fourth['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        self.assertEqual([check['issue'] for check in fourth['candidateChecks']],
                         [1])

    def test_transient_drift_skips_candidate_without_cooldown(self):
        # Acceptance: issue_changed-class drift rechecks next round — the
        # persisted row exists but next_check_at is not in the future.
        data = queue(1, 2)
        store = self._fresh_store('transient-drift', data)

        def prepare(request, _authorization, _recommended):
            if request.get('issue') == 1:
                raise scheduler.SchedulerError('issue_changed')
            return None

        result = store.tick(lambda: data, runtime_id='runtime-test',
                            launch=self.launch, prepare=prepare)
        self.assertEqual(result['action'], 'launched')
        self.assertEqual(self.calls[-1]['issue'], 2)
        self.assertEqual(
            [(check['issue'], check['category'], check['reason'])
             for check in result['candidateChecks']],
            [(1, 'transient', 'issue_changed')])
        states = store.candidate_check_states(
            self.grant['repo'], data['issues'], at=self.at)
        self.assertFalse(states[1]['cooled'])
        self.assertEqual(states[1]['category'], 'transient')

    def test_unknown_candidate_failure_freezes_affected_domain(self):
        # Acceptance: an unclassifiable refusal freezes the repo domain;
        # an identity/storage code freezes globally — never a silent skip.
        for code, scope in (('mystery_injected', 'repo'),
                            ('attempt_id_reused', 'global')):
            with self.subTest(code=code):
                data = queue(1)
                store = self._fresh_store('unknown-' + code, data)
                calls = []

                def prepare(_request, _authorization, _recommended):
                    raise scheduler.SchedulerError(code)

                result = store.tick(
                    lambda: data, runtime_id='runtime-test',
                    launch=lambda request: calls.append(request),
                    prepare=prepare)
                self.assertEqual((result['action'], result['reason']),
                                 ('paused', 'outcome_unknown'))
                self.assertEqual(calls, [])
                stop = result['stop']
                self.assertEqual(stop['scope'], scope)
                self.assertIn((scope, stop['target'], 'outcome_unknown'),
                              self._active_stop_keys(store))

    def test_tick_event_carries_watchdog_fields(self):
        # Acceptance: the persisted tick event exposes repo/domain, round
        # timing, per-item skips, available slots and the configured period.
        data = queue(1, 2)
        store = self._fresh_store('tick-event', data)
        store.tick(lambda: data, runtime_id='runtime-test', launch=self.launch,
                   prepare=self._issue_refusing_prepare(set()),
                   expected_period_ms=120_000)
        events = [event for event in store.events() if event['kind'] == 'tick']
        self.assertEqual(len(events), 1)
        detail = events[0]['detail']
        self.assertEqual(detail['repo'], self.grant['repo'])
        self.assertEqual(detail['domain'], str(store.directory))
        self.assertEqual(detail['runtimeId'], 'runtime-test')
        self.assertEqual(detail['expectedPeriodMs'], 120_000)
        self.assertEqual(detail['action'], 'no_launch')
        self.assertEqual(detail['reason'], 'all_candidates_blocked')
        self.assertEqual({check['issue'] for check in detail['candidateChecks']},
                         {1, 2})
        self.assertEqual(detail['slots']['maxActive'], 1)
        self.assertEqual(detail['slots']['currentActive'], 0)
        self.assertEqual(detail['slots']['available'], 1)
        self.assertIsNotNone(detail['roundStartedAt'])
        self.assertIsNotNone(detail['roundFinishedAt'])
        self.assertEqual(detail['roundDurationMs'],
                         detail['roundFinishedAt'] - detail['roundStartedAt'])


class DependencyBackfillTests(LifecycleCase):
    """#473: cold-start seeding of dependency-states.json from local ledger
    terminal evidence — Accepted attempts with a proven merge record."""

    def setUp(self):
        super().setUp()
        self.at = NOW
        self.repo = 'id:repo-test'

    def store(self):
        return scheduler.open_store(self.root, clock=lambda: self.at)

    def test_cold_start_seeds_only_proven_merges_once(self):
        delivered_attempt(self.root, issue=439, attempt='a-439', at=self.at)
        # Accepted but explicitly unmerged, Accepted with no merge record,
        # and a merged delivery for another repo are all not evidence.
        delivered_attempt(self.root, issue=438, attempt='a-438',
                          merged=False, at=self.at)
        delivered_attempt(self.root, issue=437, attempt='a-437',
                          merged=None, at=self.at)
        delivered_attempt(self.root, issue=436, attempt='a-436',
                          repo='id:other-repo', at=self.at)
        cache = self.root / 'dependency-states.json'
        self.assertFalse(cache.exists())

        states = self.store().dependency_states(self.repo, now=self.at)
        self.assertEqual(states, {'439': 'merged'})
        document = json.loads(cache.read_text())
        entry = document['repos'][self.repo]['439']
        self.assertEqual((entry['state'], entry['source'], entry['observedAt']),
                         ('merged', 'ledger_merge', self.at))
        self.assertEqual(document['backfill'][self.repo], self.at)

        # Idempotent: the second read neither rewrites the file nor rescans —
        # evidence recorded after the marker is not picked up.
        before = cache.read_bytes()
        self.assertEqual(self.store().dependency_states(self.repo, now=self.at), states)
        self.assertEqual(cache.read_bytes(), before)
        delivered_attempt(self.root, issue=435, attempt='a-435', at=self.at)
        self.assertEqual(self.store().dependency_states(self.repo, now=self.at), states)

    def test_backfill_never_rolls_back_a_fresher_cache_entry(self):
        # The ledger merge predates the cached live observation, so the
        # fresher 'open' survives the cold-start merge.
        delivered_attempt(self.root, issue=439, attempt='a-439',
                          at=self.at - 1000)
        store = self.store()
        store.record_dependency_states(self.repo, [
            {'issue': 439, 'state': 'open', 'source': 'snapshot_issue',
             'observedAt': self.at}], at=self.at)
        self.assertEqual(store.dependency_states(self.repo, now=self.at),
                         {'439': 'open'})
        # A newer ledger merge does supersede an older cached entry.
        store2_root = self.root / 'newer'
        delivered_attempt(store2_root, issue=440, attempt='a-440', at=self.at)
        store2 = scheduler.open_store(store2_root, clock=lambda: self.at)
        store2.record_dependency_states(self.repo, [
            {'issue': 440, 'state': 'closed', 'source': 'snapshot_issue',
             'observedAt': self.at - 2000}], at=self.at)
        self.assertEqual(store2.dependency_states(self.repo, now=self.at),
                         {'440': 'merged'})

    def test_ledger_backfill_unblocks_downstream_issue_in_tick(self):
        root = self.root / 'dep-seed'
        delivered_attempt(root, issue=439, attempt='a-439', at=self.at)
        store = scheduler.open_store(root, clock=lambda: self.at)
        data = queue(440, at=self.at)
        data['issues'] = [issue(440, body='Depends on: #439\n\nAcceptance:\n- done')]
        store.authorize(repo='id:repo-test',
                        provider_identity=data['authorization']['providerIdentity'],
                        runtime_id='runtime-test',
                        deadline_at=NOW + 12 * 3_600_000)

        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': request['poolId']},
                    'delivery': {'verdict': 'development_started'}}

        result = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertEqual(result['action'], 'launched')
        self.assertEqual(calls[0]['issue'], 440)

    def test_semantically_corrupt_ledger_task_is_skipped_not_fatal(self):
        # A decodable task whose folded events violate the expected shape
        # (a list quota window) must not abort the whole cold-start scan.
        delivered_attempt(self.root, issue=439, attempt='a-439', at=self.at)
        ref = self.reserve('a-corrupt')
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        lifecycle._append_event(task_dir, 'snapshot', {
            'attemptId': ref['attemptId'], 'phase': 'closing',
            'snapshot': ['not', 'a', 'window']})

        states = self.store().dependency_states(self.repo, now=self.at)
        self.assertEqual(states, {'439': 'merged'})


class PoolConcurrencyTests(LifecycleCase):
    def setUp(self):
        super().setUp()
        self.data = queue(1, 2, 3, 4)
        self.data['authorization'].pop('concurrency')
        self.data['authorization']['maxLaunchable'] = 5
        self.grant = {
            'repo': self.data['authorization']['repo'],
            'provider_identity': self.data['authorization']['providerIdentity'],
            'runtime_id': 'runtime-test',
            'deadline_at': NOW + 60_000,
        }

    def open(self, name, scope=None, **limits):
        store = scheduler.open_store(self.root / name, clock=lambda: NOW)
        store.authorize(**self.grant, scope=scope, **limits)
        return store

    @staticmethod
    def launch(request):
        aid = request['attemptId']
        return {'status': 'started',
                'worktree': {'id': 'worktree-' + aid, 'agentTerminalHandle': 'term-' + aid},
                'identity': {'status': 'verified', 'poolId': request['poolId']}}

    def tick(self, store, attempt_id=None, prepare=None):
        return store.tick(self.data, launch=self.launch, runtime_id='runtime-test',
                          attempt_id=attempt_id, prepare=prepare)

    def pool(self, *attempt_ids):
        pool = self.data['quotaDecision']['poolSnapshots']['pool']
        pool.update(activeInFlight=len(attempt_ids), maxConcurrency=2, autoEvolveInFlight=[
            {'clientMutationId': aid, 'terminalHandle': 'term-' + aid}
            for aid in sorted(attempt_ids)])
        return pool

    def reserve(self, store, number, attempt_id, snapshot=None, pool='pool'):
        auth = store.authorization()
        recommendation = {'poolId': pool}
        return store.reserve(
            attempt_id=attempt_id, issue=number, pool_id=pool,
            request=scheduler.build_launch_request(auth, recommendation, number, attempt_id),
            task_key=scheduler.task_key_for(auth['repo'], auth['providerIdentity'], number),
            pool_snapshot=snapshot)

    def settle_ready(self, store, aid, *, already_validated=False):
        if not already_validated:
            store.settle(aid, 'Validating', evidence={
                'developmentCompleted': True, 'changeSha': 'c' * 40})
        return store.settle(aid, 'ReadyForReview', evidence={
            'verificationPassed': True, 'changeSha': 'c' * 40, 'verificationSha': 'c' * 40})

    def test_grant_is_opt_in_and_validates_limits_and_pool_ids(self):
        for invalid in (None, [], {'pool': True}, {'pool': 0}, {'pool': -1},
                        {'pool': 1.5}, {'pool': '2'}, {' ': 2}, {'pool name': 2}):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(
                    scheduler.SchedulerError, 'authorization_scope_invalid'):
                self.open('invalid', {'poolConcurrency': invalid})
        for i, scope in enumerate((None, {'poolConcurrency': {}},
                                   {'poolConcurrency': {'pool2': 2}})):
            with self.subTest(scope=scope):
                store = self.open(f'default-{i}', scope)
                self.pool()
                self.assertEqual(self.tick(store, 'a')['state'], 'Running')
                self.pool('a')
                self.assertEqual(self.tick(store)['reason'], 'concurrency_full')
                self.assertEqual(store.authorization()['startsUsed'], 1)

    def test_two_rounds_same_pool_and_no_cross_pool_or_third_start(self):
        store = self.open('two', {'poolConcurrency': {'pool': 2}}, max_starts=3)
        self.assertEqual(self.tick(store, 'a')['state'], 'Running')
        self.assertEqual(len(store.attempts()), 1)
        self.pool('a')
        limits = self.data['authorization']['concurrency'] = {'maxActive': 1}
        self.assertEqual(self.tick(store)['reason'], 'concurrency_full')
        limits['maxActive'] = 2
        self.data['quotaDecision']['selectedCandidateId'] = 'b'
        self.assertEqual(self.tick(store)['reason'], 'in_flight_unattributed')
        with self.assertRaisesRegex(scheduler.SchedulerError, 'concurrency_full'):
            self.reserve(store, 2, 'cross', pool='pool2')
        self.data['quotaDecision']['selectedCandidateId'] = 'a'
        self.assertEqual(self.tick(store, 'b')['state'], 'Running')
        self.assertEqual([row['slotNumber'] for row in store.attempts()], [1, 2])
        self.assertEqual([row['issue'] for row in store.attempts()], [1, 2])
        self.assertEqual(self.tick(store)['reason'], 'concurrency_full')
        self.assertEqual(store.authorization()['startsUsed'], 2)

        self.settle_ready(store, 'a')
        self.assertTrue(self.settle_ready(store, 'a', already_validated=True)['duplicate'])
        self.assertEqual(store.status()['concurrency']['currentActive'], 1)
        self.pool('b')
        self.assertEqual(self.tick(store, 'c')['state'], 'Running')
        self.assertEqual([row['slotNumber'] for row in store.attempts()], [1, 2, 1])
        self.assertEqual(self.tick(store)['reason'], 'start_limit_reached')
        self.assertEqual(store.attempt('b')['state'], 'Running')

    def test_unlisted_pool_holds_global_capacity_and_recovery_is_per_attempt(self):
        store = self.open('cross-and-recovery', {'poolConcurrency': {'pool': 2}})
        quota = self.data['quotaDecision']
        quota['poolSnapshots']['pool2'] = {**self.pool(), 'poolId': 'pool2'}
        quota['selectedCandidateId'] = 'b'
        self.assertEqual(self.tick(store, 'different-pool')['state'], 'Running')
        quota['selectedCandidateId'] = 'a'
        self.assertEqual(self.tick(store)['reason'], 'concurrency_full')
        self.settle_ready(store, 'different-pool')

        self.tick(store, 'a')
        self.pool('a')
        self.assertEqual(self.tick(store, 'b')['state'], 'Running')
        pending = {'runtimeId': 'runtime-test', 'attemptId': 'a',
                   'workspace': {'id': 'worktree-a'}, 'terminal': {'handle': 'term-a'}}
        store.settle('a', 'Unconfirmed', reason='identity_pending')
        self.assertEqual(store.reconcile('a', {**pending, 'unresolved': True})['state'], 'Blocked')
        self.settle_ready(store, 'b')
        resumed = store.reconcile('a', {
            **pending, 'process': {'state': 'running'},
            'identity': {'status': 'verified', 'poolId': 'pool'},
        })
        self.assertEqual(resumed['state'], 'Running')
        self.assertEqual(store.attempt('a')['worktree']['agentTerminalHandle'], 'term-a')
        self.assertEqual(store.attempt('b')['worktree']['agentTerminalHandle'], 'term-b')
        self.assertEqual(store.attempt('b')['state'], 'ReadyForReview')
        self.assertEqual(store.status()['concurrency']['currentActive'], 1)

    def test_reservation_only_still_holds_slot_after_shrink(self):
        store = self.open('shrink', {'poolConcurrency': {'pool': 2}})
        self.tick(store, 'a')
        self.pool('a')
        self.tick(store, 'b')
        old = store.authorization()
        store.renew_authorization(
            previous_auth_id=old['authId'], **self.grant, max_starts=2, launch_mode='single',
            write_scope='worktree', budget=None, scope={'poolConcurrency': {'pool': 1}})
        self.settle_ready(store, 'a')
        with sqlite3.connect(store.path) as connection:
            connection.execute("UPDATE attempts SET slot = 'released' WHERE attempt_id = 'b'")
        self.assertEqual(store.status()['occupancy']['heldSlots'], 0)
        self.assertEqual(self.tick(store)['reason'], 'concurrency_full')
        self.assertEqual(store.authorization()['startsUsed'], 0)
        self.settle_ready(store, 'b')
        self.pool()
        self.assertEqual(self.tick(store, 'c')['state'], 'Running')

    def test_reserve_rechecks_latest_proof_and_contending_last_slot_atomically(self):
        store = self.open('race', {'poolConcurrency': {'pool': 2}})
        self.tick(store, 'a')
        pool = self.pool('a')
        with self.assertRaisesRegex(scheduler.SchedulerError, 'claim_held'):
            self.reserve(store, 1, 'duplicate', pool)
        with self.assertRaisesRegex(scheduler.SchedulerError, 'in_flight_unattributed'):
            self.reserve(store, 2, 'unverified', {**pool, 'autoEvolveInFlight': []})
        barrier = Barrier(2)

        def reserve(number):
            barrier.wait(timeout=5)
            try:
                return self.reserve(store, number, f'contender-{number}', pool)['slotNumber']
            except scheduler.SchedulerError as error:
                return error.code

        with ThreadPoolExecutor(2) as workers:
            self.assertCountEqual(list(workers.map(reserve, (2, 3))), [2, 'concurrency_full'])
        self.assertEqual(store.authorization()['startsUsed'], 2)

    def test_reserve_refuses_a_budget_drop_since_planning_without_spending_a_start(self):
        store = self.open('prepare-drift', {'poolConcurrency': {'pool': 2}})
        self.tick(store, 'a')
        pool = self.pool('a')

        def prepare(_request, _authorization, _recommended):
            return {**pool, 'primaryWindow': window(65, 300, NOW + 3_600_000, NOW)}

        result = self.tick(store, 'b', prepare=prepare)
        # Issue #566: the reserve-stage window refusal skips the candidate.
        self.assertEqual(result['reason'], 'all_candidates_blocked')
        self.assertIsNone(store.attempt('b'))
        self.assertEqual(store.authorization()['startsUsed'], 1)

    def test_budget_projection_and_auto_resume_use_the_same_attribution(self):
        store = self.open('budget', {'poolConcurrency': {'pool': 2}})
        self.tick(store, 'a')
        pool = self.pool('a')
        pool.update(source='local_budget', localBudgetFreshness='fresh',
                    localBudgetUsedPercent=65, localBudgetProjectedUsedPercent=75)
        self.assertEqual(self.tick(store)['reason'], 'all_candidates_blocked')
        pool.update(localBudgetUsedPercent=30, localBudgetProjectedUsedPercent=40)
        proof = pool.pop('autoEvolveInFlight')
        # Plan-level in_flight_unattributed leaves no candidate; the persisted
        # pool stop still surfaces as the paused reason (pre-#566 ordering).
        self.assertEqual(self.tick(store)['reason'], 'window_below_reserve')
        self.assertTrue(store.active_stops())
        pool['autoEvolveInFlight'] = proof
        self.assertEqual(self.tick(store, 'b')['state'], 'Running')
        self.assertFalse(store.active_stops())

    def test_v1_backfill_is_idempotent_and_conflicting_occupancy_rolls_back(self):
        source = self.open('source')
        self.tick(source, 'a')

        for conflict in (False, True):
            with self.subTest(conflict=conflict):
                root = self.root / f'legacy-{conflict}'
                path = root / scheduler.STORE_RELATIVE
                path.parent.mkdir(parents=True)
                with sqlite3.connect(path) as connection:
                    connection.executescript(scheduler._SCHEMA.replace('    slot_number INTEGER,\n', '')
                        + """
                        INSERT INTO meta VALUES ('schemaVersion', '1');
                        CREATE UNIQUE INDEX one_held_slot ON attempts(slot) WHERE slot = 'held';
                        CREATE UNIQUE INDEX one_held_reservation ON attempts(reservation)
                            WHERE reservation = 'held';
                        """)
                    connection.execute('ATTACH DATABASE ? AS original', (str(source.path),))
                    for table in ('authorizations', 'events'):
                        connection.execute(f'INSERT INTO {table} SELECT * FROM original.{table}')
                    columns = ','.join(row[1] for row in connection.execute(
                        'PRAGMA table_info(attempts)'))
                    connection.execute(
                        f"INSERT INTO attempts SELECT {columns} FROM original.attempts")
                    if conflict:
                        connection.execute("UPDATE attempts SET reservation = 'released'")
                        fields = dict(zip(columns.split(','), connection.execute(
                            'SELECT * FROM attempts').fetchone()))
                        fields.update(attempt_id='b', task_key='different', issue=2,
                                      slot='released', reservation='held')
                        placeholders = ','.join('?' for _ in fields)
                        connection.execute(f'INSERT INTO attempts VALUES ({placeholders})',
                                           tuple(fields.values()))
                read_only = scheduler.SchedulerStore(root, read_only=True)
                self.assertEqual(read_only.status()['schemaVersion'], 1)
                if conflict:
                    before = path.read_bytes()
                    with self.assertRaises(sqlite3.IntegrityError):
                        scheduler.open_store(root)
                    self.assertEqual(path.read_bytes(), before)
                else:
                    for _ in range(2):
                        migrated = scheduler.open_store(root, clock=lambda: NOW)
                        self.assertEqual(migrated.status()['schemaVersion'],
                                         scheduler.SCHEMA_VERSION)
                        self.assertEqual(migrated.attempt('a'), source.attempt('a'))
                        self.assertEqual(migrated.authorization(), source.authorization())
                        self.assertEqual(migrated.events(), source.events())


class MentoredSchedulerTests(SchedulerTests):
    """Issue #526: an explicit mentored grant plus the plan's per-item mode."""

    def setUp(self):
        LifecycleCase.setUp(self)
        self.calls = []
        self.at = NOW
        self.data = queue(1, 2)
        self.grant = dict(repo='id:repo-test', runtime_id='runtime-test',
                          deadline_at=NOW + 12 * 3_600_000,
                          provider_identity=self.data['authorization']['providerIdentity'])
        self.store().authorize(**{**self.grant, 'launch_mode': 'mentored'})

    def mentored_data(self, *numbers, at=NOW):
        data = queue(*numbers, at=at)
        data['authorization']['mentored'] = {'tiers': ['standard']}
        data['issues'] = [issue(n, taskTier={'tier': 'standard', 'source': 'label'})
                          for n in numbers]
        pool2 = data['quotaDecision']['poolSnapshots']['pool2']
        pool2.update(observedAt=at,
                     primaryWindow=window(20, 300, at + 3_600_000, at),
                     secondaryWindow=window(60, 10080, at + 86_400_000, at))
        return data

    def test_mentored_plan_launches_paired_request(self):
        data = self.mentored_data(1)
        result = self.store().tick(lambda: data, runtime_id='runtime-test',
                                   launch=self.launch)
        self.assertEqual(result['action'], 'launched')
        request, = self.calls
        self.assertEqual(request['launchMode'], 'mentored')
        self.assertEqual((request['agent'], request['poolId']), ('pi', 'pool'))
        self.assertEqual(request['mentor'], {
            'candidateId': 'b', 'agent': 'codex', 'profile': 'default',
            'modelId': 'model2', 'poolId': 'pool2'})

    def test_mentored_grant_keeps_unmarked_item_single(self):
        result = self.tick()
        self.assertEqual(result['action'], 'launched')
        request, = self.calls
        self.assertEqual(request['launchMode'], 'single')
        self.assertNotIn('mentor', request)

    def test_single_grant_degrades_mentored_plan_to_single(self):
        store = scheduler.open_store(self.root / 'single', clock=lambda: self.at)
        store.authorize(**self.grant)
        data = self.mentored_data(1)
        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': 'pool'},
                    'delivery': {'verdict': 'development_started'}}

        result = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertEqual(result['action'], 'launched')
        request, = calls
        self.assertEqual(request['launchMode'], 'single')
        self.assertNotIn('mentor', request)

    def test_mentor_pool_window_failure_pauses_before_reserve(self):
        data = self.mentored_data(1)
        pool2 = data['quotaDecision']['poolSnapshots']['pool2']
        pool2['primaryWindow'] = window(99, 300, self.at + 3_600_000, self.at)
        result = self.store().tick(lambda: data, runtime_id='runtime-test',
                                   launch=self.launch)
        # Issue #566: the mentor pool limit skips pool2 before any reservation;
        # the plan's documented mentored fallback then launches the worker
        # candidate as single on the healthy pool.
        self.assertEqual(result['action'], 'launched')
        self.assertEqual(len(self.calls), 1)
        self.assertNotIn('mentor', self.calls[0])
        self.assertEqual(self.calls[0]['launchMode'], 'single')
        self.assertIn(('pool', 'pool2', 'window_below_reserve'),
                      self._active_stop_keys(self.store()))

    def test_mentor_pool_in_flight_pauses_before_reserve(self):
        data = self.mentored_data(1)
        data['quotaDecision']['poolSnapshots']['pool2']['activeInFlight'] = 3
        result = self.store().tick(lambda: data, runtime_id='runtime-test',
                                   launch=self.launch)
        self.assertEqual(result['action'], 'paused')
        self.assertEqual(result['reason'], 'in_flight_unattributed')
        self.assertFalse(self.calls)

    def test_mentor_pool_stop_blocks_round(self):
        self.store().pause(scope='pool', target='pool2', code='user_pause',
                           reason='mentor pool paused')
        data = self.mentored_data(1)
        result = self.store().tick(lambda: data, runtime_id='runtime-test',
                                   launch=self.launch)
        # Issue #566: the pool-scoped mentor stop excludes pool2 and the
        # plan's mentored fallback launches the worker as single; the stop
        # itself stays active.
        self.assertEqual(result['action'], 'launched')
        self.assertEqual(len(self.calls), 1)
        self.assertNotIn('mentor', self.calls[0])
        self.assertIn(('pool', 'pool2', 'user_pause'),
                      self._active_stop_keys(self.store()))

    def _breaker_store(self, threshold, suffix=None):
        store = scheduler.open_store(
            self.root / ('mentored-breaker-%s%s' % (threshold, suffix or '')),
            clock=lambda: self.at)
        store.authorize(**{**self.grant, 'launch_mode': 'mentored',
                           'max_starts': 5,
                           'scope': {'mentoredFailureThreshold': threshold}})
        return store

    def _breaker_data(self, number):
        return self.mentored_data(number)

    @staticmethod
    def _started(request):
        candidate = request.get('autoEvolveCandidate')
        identity = ({**candidate, 'status': 'verified'} if candidate
                    else {'status': 'verified', 'poolId': 'pool'})
        return {'status': 'started',
                **({'launchReceipt': candidate} if candidate else {}),
                'identity': identity,
                'delivery': {'verdict': 'development_started'}}

    def _seed_mentored_attempt(self, store, auth_id, issue, attempt_id, state,
                               *, ever_started=0, mentor=None):
        task_key = lifecycle.task_key('id:repo-test',
                                      self.grant['provider_identity'], issue)
        request = {'attemptId': attempt_id, 'launchMode': 'mentored',
                   'repo': 'id:repo-test', 'issue': issue, 'agent': 'pi',
                   'profile': 'default', 'modelId': 'model', 'poolId': 'pool',
                   'runtimeId': 'runtime-test', 'mentor': {
                       'candidateId': 'b', 'agent': 'codex',
                       'profile': 'default', 'modelId': 'model2',
                       'poolId': 'pool2'}}
        worktree = {'mentor': mentor} if isinstance(mentor, dict) else None
        with store._transaction(write=True) as connection:
            connection.execute(
                '''INSERT INTO attempts(
                       attempt_id, auth_id, task_key, issue, repo, origin, state,
                       claim, slot, reservation, allow_auto_retry, counted, refunded,
                       ever_started, termination, identity_status, launch_reason,
                       last_reason, pool_id, worktree, slot_number, request,
                       created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                           ?, ?, ?, ?)''',
                (attempt_id, auth_id, task_key, issue, 'id:repo-test', 'auto_refill',
                 state, 'released', 'released', 'released', 1, 0, 0,
                 int(ever_started), None, 'verified', None, state.casefold(),
                 'pool', None if worktree is None else json.dumps(worktree),
                 None, json.dumps(request), self.at, self.at))

    def test_consecutive_mentored_failures_fall_back_to_single_without_blocking(self):
        data = self._breaker_data(3)
        store = self._breaker_store(2)
        auth_id = store.authorization()['authId']
        self._seed_mentored_attempt(store, auth_id, 1, 'fail-1', 'Unconfirmed')
        self._seed_mentored_attempt(store, auth_id, 2, 'fail-2', 'Unconfirmed')
        calls = []

        def succeed(request):
            calls.append(request)
            return self._started(request)

        third = store.tick(lambda: data, runtime_id='runtime-test', launch=succeed)
        self.assertEqual(third['action'], 'launched')
        request, = calls
        self.assertEqual(request['launchMode'], 'single')
        self.assertNotIn('mentor', request)
        self.assertIs(request['degradedToSingle'], True)
        self.assertEqual(request['degradationReason'], 'mentored_circuit_open')
        self.assertEqual(request['workerPool'], 'pool')
        self.assertEqual(request['mentorPool'], 'pool2')
        fallback_events = [event for event in store.events()
                           if event.get('kind') == 'mentored-fallback']
        self.assertTrue(fallback_events)
        self.assertEqual(fallback_events[-1]['detail']['reason'],
                         'mentored_circuit_open')
        self.assertEqual(fallback_events[-1]['detail']['consecutiveFailures'], 2)
        self.assertFalse([stop for stop in store.active_stops()
                          if stop['scope'] == 'global'])

    def test_rejected_mentored_attempt_breaks_failure_streak(self):
        data = self._breaker_data(3)
        store = self._breaker_store(2)
        auth_id = store.authorization()['authId']
        self._seed_mentored_attempt(store, auth_id, 1, 'fail-1', 'Unconfirmed')
        self._seed_mentored_attempt(
            store, auth_id, 2, 'rejected-2', 'Rejected', ever_started=1,
            mentor={'status': 'active', 'reason': None, 'mentorPoolId': 'pool2'})
        calls = []

        def record_started(request):
            calls.append(request)
            return self._started(request)

        third = store.tick(lambda: data, runtime_id='runtime-test',
                           launch=record_started)
        self.assertEqual(third['action'], 'launched')
        self.assertEqual(calls[-1]['launchMode'], 'mentored')
        self.assertIsNot(calls[-1].get('degradedToSingle'), True)

    def test_cancelled_mentored_attempt_is_ignored_by_failure_streak(self):
        data = self._breaker_data(3)
        store = self._breaker_store(2)
        auth_id = store.authorization()['authId']
        self._seed_mentored_attempt(store, auth_id, 1, 'fail-1', 'Unconfirmed')
        self._seed_mentored_attempt(
            store, auth_id, 2, 'cancelled-2', 'Cancelled', ever_started=1,
            mentor={'status': 'active', 'reason': None, 'mentorPoolId': 'pool2'})
        calls = []

        def record_started(request):
            calls.append(request)
            return self._started(request)

        third = store.tick(lambda: data, runtime_id='runtime-test',
                           launch=record_started)
        self.assertEqual(third['action'], 'launched')
        self.assertEqual(calls[-1]['launchMode'], 'mentored')
        self.assertIsNot(calls[-1].get('degradedToSingle'), True)

    def test_new_mentored_authorization_resets_failure_streak(self):
        data = self._breaker_data(2)
        store = self._breaker_store(1)
        old = store.authorization()
        self._seed_mentored_attempt(store, old['authId'], 1, 'fail-1',
                                    'Unconfirmed')
        store.revoke_authorization(old['authId'], actor='operator',
                                   reason='replace failed mentored grant')
        new = store.authorize(**{**self.grant, 'launch_mode': 'mentored',
                                 'max_starts': 5,
                                 'scope': {'mentoredFailureThreshold': 1}})
        self.assertNotEqual(new['authId'], old['authId'])
        calls = []

        def record_started(request):
            calls.append(request)
            return self._started(request)

        second = store.tick(lambda: data, runtime_id='runtime-test',
                            launch=record_started)
        self.assertEqual(second['action'], 'launched')
        self.assertEqual(calls[-1]['launchMode'], 'mentored')
        self.assertIsNot(calls[-1].get('degradedToSingle'), True)

    def test_mentor_pool_held_falls_back_to_single(self):
        data = self.mentored_data(1)
        data['quotaDecision']['poolSnapshots']['pool2']['admission'] = {
            'status': 'held', 'reason': 'operator_hold'}
        result = self.store().tick(lambda: data, runtime_id='runtime-test',
                                   launch=self.launch)
        self.assertEqual(result['action'], 'launched')
        request, = self.calls
        self.assertEqual(request['launchMode'], 'single')
        self.assertNotIn('mentor', request)

    def _reserve(self, store, request, **kwargs):
        data = self.mentored_data(1)
        pools = data['quotaDecision']['poolSnapshots']
        return store.reserve(
            attempt_id=request['attemptId'], request=request, issue=1,
            task_key=lifecycle.task_key('id:repo-test',
                                        self.grant['provider_identity'], 1),
            pool_id='pool', pool_snapshot=pools['pool'],
            mentor_pool_snapshot=pools['pool2'], **kwargs)

    def _request(self, **overrides):
        request = {'attemptId': 'mentor-reserve', 'repo': 'id:repo-test',
                   'providerIdentity': self.grant['provider_identity'],
                   'runtimeId': 'runtime-test', 'issue': 1, 'agent': 'pi',
                   'profile': 'default', 'modelId': 'model', 'poolId': 'pool',
                   'launchMode': 'mentored',
                   'mentor': {'candidateId': 'b', 'agent': 'codex',
                              'profile': 'default', 'modelId': 'model2',
                              'poolId': 'pool2'}}
        request.update(overrides)
        return request

    def test_reserve_accepts_valid_mentored_request(self):
        row = self._reserve(self.store(), self._request())
        self.assertEqual(row['state'], 'Reserved')
        self.assertEqual(row['request']['launchMode'], 'mentored')

    def test_reserve_requires_mentor_pool_snapshot(self):
        data = self.mentored_data(1)
        pools = data['quotaDecision']['poolSnapshots']
        request = self._request()
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self.store().reserve(
                attempt_id=request['attemptId'], request=request, issue=1,
                task_key=lifecycle.task_key('id:repo-test',
                                            self.grant['provider_identity'], 1),
                pool_id='pool', pool_snapshot=pools['pool'])
        self.assertEqual(caught.exception.code, 'pool_snapshot_missing')

    def test_reserve_rejects_shared_mentor_pool(self):
        request = self._request(mentor={**self._request()['mentor'], 'poolId': 'pool'})
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self._reserve(self.store(), request)
        self.assertEqual(caught.exception.code, 'mentor_pool_shared')

    def test_reserve_rejects_mentor_on_single_request(self):
        request = self._request(launchMode='single')
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self._reserve(self.store(), request)
        self.assertEqual(caught.exception.code, 'mentor_candidate_unexpected')

    def test_reserve_rejects_mentored_without_mentor(self):
        request = self._request()
        del request['mentor']
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self._reserve(self.store(), request)
        self.assertEqual(caught.exception.code, 'mentor_candidate_invalid')

    def test_reserve_rejects_held_mentor_pool(self):
        data = self.mentored_data(1)
        data['quotaDecision']['poolSnapshots']['pool2']['admission'] = {
            'status': 'held', 'reason': 'operator_hold'}
        pools = data['quotaDecision']['poolSnapshots']
        request = self._request()
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self.store().reserve(
                attempt_id=request['attemptId'], request=request, issue=1,
                task_key=lifecycle.task_key('id:repo-test',
                                            self.grant['provider_identity'], 1),
                pool_id='pool', pool_snapshot=pools['pool'],
                mentor_pool_snapshot=pools['pool2'])
        self.assertEqual(caught.exception.code, 'pool_held')
