"""SchedulerStore authorization, pause/resume, stop scopes and runtime rebind tests."""
import json
import sqlite3
import auto_evolve_scheduler as scheduler
from auto_evolve_plan_fixture import NOW, issue
from auto_evolve_scheduler_fixture import (
    SchedulerCase,
    queue,
)

class AuthorizationTests(SchedulerCase):
    """SchedulerStore authorization, pause/resume, stop scopes and runtime rebind tests"""

    def test_pilot_bounds(self):
        for invalid in [dict(max_starts=6), dict(deadline_at=self.grant['deadline_at'] + 1),
                        dict(launch_mode='swarm')]:
            with self.subTest(invalid=invalid), self.assertRaises(scheduler.SchedulerError):
                scheduler.open_store(self.root / 'invalid', clock=lambda: NOW).authorize(
                    **{**self.grant, **invalid})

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

    def test_expiration_with_fresh_candidates(self):
        self.at += 12 * 3_600_000
        self.data = queue(2, at=self.at)
        self.tick()
        self.assertFalse(self.calls)

    def test_five_exited_attempts_exhaust_grant(self):
        for number in range(1, 6):
            attempt = self.pending(number)
            self.store().settle(attempt, 'Cancelled', reason='stopped', termination='exited',
                                evidence={'proof': 'exit receipt'})
        self.assertEqual(self.store().authorization()['startsUsed'], 5)
        with self.assertRaisesRegex(scheduler.SchedulerError, 'start_limit_reached'):
            self.pending(6)

    def test_human_activity_stops_selected_pool_across_restart(self):
        self.tick(facts={'humanActivity': {'active': True, 'scope': 'pool', 'target': 'pool'}})
        result = self.tick()
        self.assertEqual(result['reason'], 'all_candidates_blocked')
        self.assertIn(('pool', 'pool', 'human_activity'),
                      self._active_stop_keys(self.store()))
        self.assertFalse(self.calls)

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

    def test_renewal_supersedes_and_resolve_follows_the_audited_chain(self):
        store = self.store()
        first = store.authorization()
        renewed = self.renew_authorization(store)
        self.assertNotEqual(renewed['authId'], first['authId'])
        self.assertEqual(store.resolve_authorization(first['authId'])['authId'],
                         renewed['authId'])
        self.assertEqual(store.resolve_authorization(renewed['authId'])['authId'],
                         renewed['authId'])
        # A second renewal extends the chain; every older id still resolves.
        third = self.renew_authorization(store)
        for auth_id in (first['authId'], renewed['authId'], third['authId']):
            with self.subTest(auth_id=auth_id):
                self.assertEqual(store.resolve_authorization(auth_id)['authId'],
                                 third['authId'])
        events = [e for e in store.events()
                  if e['kind'] == 'authorization_superseded']
        self.assertEqual(len(events), 2)
        self.assertEqual(events[-1]['detail']['authId'], renewed['authId'])
        self.assertEqual(events[-1]['detail']['supersededBy'], third['authId'])
        self.assertEqual(events[-1]['detail']['previousRuntimeId'],
                         renewed['runtimeId'])

    def test_resolve_authorization_fails_closed_on_tamper_revoke_and_expiry(self):
        store = self.store()
        first = store.authorization()
        renewed = self.renew_authorization(store)
        self.assertIsNone(store.resolve_authorization('missing'))
        self.assertIsNone(store.resolve_authorization(None))
        # A superseded link that does not name a real successor fails closed.
        with store._transaction(write=True) as db:
            row = db.execute(
                "SELECT seq, detail FROM events "
                "WHERE kind = 'authorization_superseded'").fetchone()
            broken = dict(json.loads(row['detail']), supersededBy='missing')
            db.execute('UPDATE events SET detail = ? WHERE seq = ?',
                       (json.dumps(broken), row['seq']))
        self.assertIsNone(store.resolve_authorization(first['authId']))
        self.assertEqual(store.resolve_authorization(renewed['authId'])['authId'],
                         renewed['authId'])
        # Revoking the active grant breaks the whole chain, including the
        # superseded rows that pointed at it.
        store.revoke_authorization(actor='operator', reason='stop', at=self.at)
        self.assertIsNone(store.resolve_authorization(renewed['authId']))
        self.assertIsNone(store.resolve_authorization(first['authId']))

    def test_resolve_authorization_expired_grant_fails_closed(self):
        store = self.store()
        first = store.authorization()
        renewed = self.renew_authorization(store)
        self.at += 13 * 3_600_000
        self.assertIsNone(store.authorization())
        self.assertIsNone(store.resolve_authorization(first['authId']))
        self.assertIsNone(store.resolve_authorization(renewed['authId']))

    def test_renewal_refuses_boundary_widening(self):
        store = self.store()
        auth = store.authorization()
        # single -> mentored widens the launch shape; scope/budget parameter
        # changes are allowed (audited, re-checked live) but the identity
        # boundary is not.
        for kwargs in ({'launch_mode': 'mentored'},
                       {'provider_identity': {**self.grant['provider_identity'],
                                              'repo': 'other'}}):
            with self.subTest(kwargs=kwargs):
                with self.assertRaisesRegex(scheduler.SchedulerError,
                                            'authorization_boundary_widened'):
                    store.renew_authorization(
                        previous_auth_id=auth['authId'], repo=auth['repo'],
                        provider_identity=kwargs.get(
                            'provider_identity', auth['providerIdentity']),
                        runtime_id='runtime-new',
                        deadline_at=self.at + 3_600_000,
                        max_starts=auth['maxStarts'],
                        launch_mode=kwargs.get('launch_mode', auth['launchMode']),
                        write_scope=auth['writeScope'],
                        budget={'dailyTokens': 1}, scope=auth['scope'], at=self.at)
        self.assertEqual(store.authorization()['authId'], auth['authId'])

    def test_authorization_runtime_ok_follows_rebind_and_renewal_hops(self):
        store = self.store()
        attempt = self.pending(1)
        first = store.authorization()
        store.rebind_runtime(
            runtime_id='rt2', actor='operator', reason='restart',
            expected_repo=self.grant['repo'],
            expected_provider_identity=self.grant['provider_identity'],
            at=self.at)
        store.renew_authorization(
            previous_auth_id=first['authId'], repo=first['repo'],
            provider_identity=first['providerIdentity'],
            runtime_id='runtime-new',
            deadline_at=self.at + 3_600_000, max_starts=first['maxStarts'],
            launch_mode=first['launchMode'], write_scope=first['writeScope'],
            budget=first['budget'], scope=first['scope'], at=self.at)
        active = store.authorization()
        self.assertEqual(active['runtimeId'], 'runtime-new')
        self.assertTrue(store.authorization_runtime_ok(
            attempt, 'runtime-test', first['authId'], active))
        self.assertFalse(store.authorization_runtime_ok(
            attempt, 'runtime-test', 'missing', active))
        self.assertFalse(store.authorization_runtime_ok(
            attempt, 'runtime-test', first['authId'], None))
        store.revoke_authorization(actor='operator', reason='stop', at=self.at)
        self.assertFalse(store.authorization_runtime_ok(
            attempt, 'runtime-test', first['authId'], store.authorization()))

