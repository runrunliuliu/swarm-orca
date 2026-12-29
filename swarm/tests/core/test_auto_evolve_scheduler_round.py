"""SchedulerStore tick engine: planning, stop recovery, candidate loop and ledger snapshots."""
import sqlite3
import auto_evolve_lifecycle as lifecycle
import auto_evolve_scheduler as scheduler
from auto_evolve_fixture import window
from auto_evolve_plan_fixture import NOW, issue, snapshot
from auto_evolve_scheduler_fixture import (
    SchedulerCase,
    queue,
)

class RoundTests(SchedulerCase):
    """SchedulerStore tick engine: planning, stop recovery, candidate loop and ledger snapshots"""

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

    def test_skipped_candidate_does_not_pause_pool(self):
        self.data['quotaDecision']['rankedCandidates'][1].update(
            eligible=False, skipReasons=['quota_exhausted'])
        result = self.tick()
        self.assertEqual(result['action'], 'launched')
        self.assertEqual(self.store().active_stops(), [])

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

