"""Exercise the decision center against real temporary M2 ledgers and stores."""

import json
import os
from unittest.mock import patch

import auto_evolve_center as center
import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle
import auto_evolve_ops as ops
import auto_evolve_record as record
from auto_evolve_fixture import change, verification
from auto_evolve_plan_fixture import NOW
from core.test_auto_evolve_ops import OpsCase


class CenterTests(OpsCase):
    def call(self, action='snapshot', **request):
        return center.execute(getattr(self, 'roots', [self.root]), dict(request, action=action),
                              now=lambda: self.at)

    def pending(self, case=None):
        case = case or self
        ops.request_decision(case.root, 'attempt-1', question='Which design?',
                             options=['a', 'b'], valid_until=NOW + 1000, at=self.at)

    def ledger_review_ready(self, attempt='attempt-1', **change_fields):
        """A ReadyForReview attempt that exists only in the ledger."""
        ref = self.ledger_attempt(attempt, state='Running')
        lifecycle.record_worktree(self.root, ref, {'result': {'worktree': {
            'id': 'wt-%s' % attempt, 'path': '/tmp/wt-%s' % attempt,
            'branch': 'b', 'head': 'd' * 40}}})
        evidence.record_change(self.root, ref, change(attempt=attempt, **change_fields))
        evidence.record_verification(self.root, ref, verification())
        evidence.submit_for_review(self.root, ref)
        return ref

    def confirm(self, scope, **overrides):
        request = dict(scope=scope, choice='a', confirmed=True,
                       ids=[item['id'] for item in self.call()['items']])
        return self.call('decide', **{**request, **overrides})

    def test_goals_save_refuses_invalid_goals_with_ops_error(self):
        # An unsupported goals payload must surface as the stable OpsError code,
        # never a NameError from the action handler.
        with self.assertRaisesRegex(ops.OpsError, 'goals_repo_required'):
            self.call('goals-save', goals=[])
        with self.assertRaisesRegex(ops.OpsError, 'project_not_found'):
            self.call('goals-save', repo='id:unknown', goals=[])

    def test_group_rechecks_each_head_and_rejects_replayed_preview(self):
        other = OpsCase()
        other.setUp()
        self.addCleanup(other.doCleanups)
        self.roots = [self.root, other.root]
        self.paired()
        ref = other.paired()
        self.pending()
        self.pending(other)
        items = self.call()['items']
        self.assertEqual(len({i['decision']['key'] for i in items}), 1)
        ids = [i['id'] for i in items]
        lifecycle.record_worktree(other.root, ref, {'result': {'worktree': {'head': 'd' * 40}}})
        view = self.confirm('all', ids=ids)
        self.assertEqual([i['state'] for i in view['items']], ['Running', 'NeedsDecision'])
        with self.assertRaisesRegex(ops.OpsError, 'stale_decision'):
            self.confirm('all', ids=ids)
        self.assertEqual(len(self.call()['policies']), 1)

    def test_partial_apply_still_records_history(self):
        other = OpsCase()
        other.setUp()
        self.addCleanup(other.doCleanups)
        self.roots = [self.root, other.root]
        self.paired()
        other.paired()
        self.pending()
        self.pending(other)
        ids = [item['id'] for item in self.call()['items']]
        original = ops.decide
        calls = []

        def decide_once(root, attempt_id, **kwargs):
            calls.append(attempt_id)
            if len(calls) == 2:
                raise ops.OpsError('transition_not_allowed')
            return original(root, attempt_id, **kwargs)

        with patch.object(ops, 'decide', side_effect=decide_once):
            view = self.confirm('all', ids=ids)
        self.assertEqual(sorted(item['state'] for item in view['items']),
                         ['NeedsDecision', 'Running'])
        self.assertEqual(len(view['policies']), 1)

    def test_project_policy_applies_only_until_revoked(self):
        self.paired()
        self.pending()
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            self.confirm('project', confirmed=False)
        policy = self.confirm('project')['policies'][0]
        self.pending()
        self.assertEqual(self.call('recheck')['items'][0]['state'], 'Running')
        self.pending()
        old = self.call()['items'][0]['id']
        self.call('revoke', id=policy['id'])
        with self.assertRaisesRegex(ops.OpsError, 'stale_decision'):
            self.confirm('once', ids=[old])
        self.assertEqual(self.call('recheck')['items'][0]['state'], 'NeedsDecision')

    def test_deny_never_resumes_and_once_does_not_persist_permission(self):
        self.paired()
        self.pending()
        self.confirm('deny')
        with self.assertRaisesRegex(ops.OpsError, 'policy_denied'):
            self.confirm('once')
        self.assertEqual(self.confirm('once', choice='b')['items'][0]['state'], 'Running')
        self.pending()
        self.assertEqual(self.call('recheck')['items'][0]['state'], 'NeedsDecision')

    def test_pause_and_expiry_fail_closed(self):
        self.paired()
        self.pending()
        preview = self.call()['items'][0]
        self.call('pause')
        with self.assertRaises(ops.OpsError):
            self.confirm('all', ids=[preview['id']])
        self.at += 1000
        self.assertEqual(self.call()['items'][0]['kind'], 'notification')
        self.assertEqual(self.scheduler_state('attempt-1'), 'NeedsDecision')

    def test_verified_low_risk_review_is_not_a_merge(self):
        self.review_ready(risk='low')
        item = self.call()['items'][0]
        self.assertEqual(item['kind'], 'review')
        result = self.call('review', id=item['id'], verdict='accepted')
        accepted = result['items'][0]
        self.assertEqual((accepted['state'], accepted['kind'], accepted['merged']),
                         ('Accepted', 'delivery', None))
        delivery = accepted['delivery']
        url = 'https://github.com/example/project/pull/42'
        (self.root / 'auto-evolve-center.json').write_text(json.dumps({
            'schemaVersion': 1, 'scriptPath': center.__file__, 'stateDirs': [str(self.root)]}))
        with patch.dict(os.environ, {'ORCA_USER_DATA_PATH': str(self.root)}, clear=True):
            record._run(record._parser().parse_args([
                'record-merge', '--task-key', delivery['taskKey'], '--attempt-id',
                delivery['attemptId'], '--reviewed-head', delivery['reviewedHead'],
                '--commit', 'd' * 40, '--pr-url', url]))
        merged = self.call()['items'][0]
        self.assertEqual((merged['merged'], merged['mergePrUrl'], merged['mergeCommit']),
                         (True, url, 'd' * 40))

    def test_missing_risk_is_not_low(self):
        self.review_ready()
        self.assertEqual(self.call()['items'][0]['kind'], 'notification')

    def test_snapshot_carries_display_fields_and_per_pool_stops(self):
        ref = self.review_ready(risk='low')
        ops.record_review(self.root, 'attempt-1', verdict='accepted',
                          reviewer='operator', reviewed_head='c' * 40, at=self.at)
        evidence.record_merge(self.root, ref, {'merged': True, 'commit': 'd' * 40},
                              at=self.at)
        self.store.pause(scope='pool', target='pool', code='admission_unverified',
                         reason='admission check failed', at=self.at)
        self.store.pause(scope='pool', target='other-pool', code='pool_cooldown',
                         reason='cooling down', at=self.at)
        view = self.call()
        item = view['items'][0]
        self.assertEqual(item['project'], 'example/project')
        self.assertEqual(item['poolId'], 'pool')
        self.assertEqual(item['agent'], 'pi')
        self.assertEqual(item['modelId'], 'model')
        self.assertTrue(item['issueUrl'].endswith('/issues/123'))
        self.assertIsNotNone(item['activityAt'])
        self.assertIsNotNone(item['durationMs'])
        self.assertIs(item['merged'], True)
        self.assertEqual(item['mergeCommit'], 'd' * 40)
        self.assertEqual(view['runs'][0]['project'], 'example/project')
        stops = {(stop['scope'], stop['target'], stop['code']) for stop in view['stops']}
        self.assertIn(('pool', 'pool', 'admission_unverified'), stops)
        self.assertIn(('pool', 'other-pool', 'pool_cooldown'), stops)
        pool_stop = next(stop for stop in view['stops'] if stop['target'] == 'pool')
        self.assertEqual(pool_stop['reason'], 'admission check failed')
        self.assertIsNotNone(pool_stop['triggeredAt'])
        self.assertIn('晨报', view['report']['reports'][0]['markdown'])
        self.assertEqual(view['report']['reports'][0]['project'], 'example/project')

    def test_changed_evidence_cannot_be_reviewed_from_an_old_card(self):
        ref = self.review_ready(risk='low')
        preview = self.call()['items'][0]
        verification = self.attempt(ref)['evidence']['verification'][-1]
        path = self.root / 'ledger' / 'tasks' / ref['taskKey'] / verification['path']
        path.write_text('{}')
        with self.assertRaisesRegex(ops.OpsError, 'stale_review'):
            self.call('review', id=preview['id'], verdict='accepted')
        self.assertEqual(self.scheduler_state('attempt-1'), 'ReadyForReview')

    def test_ledger_only_ready_for_review_enters_review_stream(self):
        self.ledger_review_ready(risk='low')
        item = self.call()['items'][0]
        self.assertEqual(item['kind'], 'review')
        self.assertEqual(item['verificationCommand'], 'tests/run_offline.sh')

    def test_ledger_only_review_accept_reaches_delivery(self):
        ref = self.ledger_review_ready(risk='low')
        item = self.call()['items'][0]
        accepted = self.call('review', id=item['id'], verdict='accepted')['items'][0]
        self.assertEqual((accepted['state'], accepted['kind']), ('Accepted', 'delivery'))
        delivery = accepted['delivery']
        self.assertEqual(delivery['taskKey'], ref['taskKey'])
        self.assertEqual(delivery['attemptId'], 'attempt-1')
        self.assertEqual(delivery['worktreeId'], 'wt-attempt-1')
        self.assertEqual(delivery['reviewedHead'], 'c' * 40)

    def test_ledger_only_review_reject_returns_attempt(self):
        ref = self.ledger_review_ready(risk='low')
        item = self.call()['items'][0]
        rejected = self.call('review', id=item['id'], verdict='rejected')['items'][0]
        self.assertEqual(rejected['state'], 'Rejected')
        self.assertEqual(self.ledger_state(ref), 'Rejected')

    def test_ledger_only_review_blocked_by_foreign_scheduler_row(self):
        self.ledger_review_ready(risk='low')
        # A scheduler row for a different attempt on the same task, even at the
        # same state, must not lend its pairing to the ledger-only attempt.
        self.scheduler_reserve('attempt-2', 123)
        self.store.start('attempt-2')
        self.store.settle('attempt-2', 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        self.store.settle('attempt-2', 'Validating', evidence={
            'changeSha': 'c' * 40, 'developmentCompleted': True})
        self.store.settle('attempt-2', 'ReadyForReview', evidence={
            'verificationPassed': True, 'changeSha': 'c' * 40,
            'verificationSha': 'c' * 40})
        item = self.call()['items'][0]
        self.assertEqual(item['kind'], 'notification')

    def test_ledger_only_review_blocked_by_state_mismatch(self):
        self.ledger_review_ready(risk='low')
        self.scheduler_reserve('attempt-2', 123)
        item = self.call()['items'][0]
        self.assertEqual((item['kind'], item['reason']), ('notification', 'state_mismatch'))

    def test_ledger_only_needs_decision_stays_notification(self):
        self.ledger_attempt('attempt-1', state='Running')
        self.pending()
        item = self.call()['items'][0]
        self.assertEqual((item['state'], item['kind']), ('NeedsDecision', 'notification'))

    def test_snapshot_exposes_tick_activity_and_sanitizes_paths(self):
        self.paired()
        self.store.record_tick_event({
            'action': 'paused',
            'reason': 'pool_cooldown',
            'at': self.at + 10,
            'plan': {'status': 'blocked', 'launchable': 0,
                     'recommended': {'issue': 365, 'poolId': 'pool-a'}},
            'stop': {'scope': 'pool', 'target': 'pool-a',
                     'code': 'pool_cooldown', 'reason': 'cooldown'},
            'settled': [{'attemptId': 'attempt-1', 'state': 'Running'}],
        }, mode='execute')
        self.store.record_tick_event({
            'action': 'reconciled',
            'reason': 'reconcile_only',
            'at': self.at + 20,
        }, mode='reconcile-only', reconciliation=[{'attemptId': 'attempt-1', 'error': None}])

        view = self.call()
        ticks = view['ticks']
        self.assertGreaterEqual(len(ticks), 2)
        newest, second = ticks[0], ticks[1]
        self.assertEqual((newest['mode'], newest['action'], newest['reason']),
                         ('reconcile-only', 'reconciled', 'reconcile_only'))
        self.assertEqual(newest['reconcileSummary'], '1 reconciled')
        self.assertEqual((second['mode'], second['action'], second['reason']),
                         ('execute', 'paused', 'pool_cooldown'))
        self.assertEqual(second['issue'], 365)
        self.assertEqual(second['poolId'], 'pool-a')
        self.assertEqual(second['reconcileSummary'], '1 settled')
        self.assertNotIn('stateDir', second['detail'])

    def test_tick_log_tail_uses_only_trusted_path_and_sanitizes_json(self):
        # Unconfigured returns configured=False even if request tries to inject a path.
        unconfigured = center.execute(
            [self.root], {'action': 'tick-log', 'path': '/etc/passwd'}, now=lambda: self.at)
        self.assertFalse(unconfigured['configured'])
        self.assertEqual(unconfigured['entries'], [])

        log_file = self.root / 'tick.log'
        log_file.write_text('\n'.join([
            'plain line 1',
            json.dumps({'mode': 'execute', 'result': {'action': 'no_launch', 'reason': 'no_candidate'},
                        'snapshotPath': '/secret/state/snapshot-1.json'}),
            json.dumps({'mode': 'execute', 'result': {'action': 'paused', 'reason': 'pool_cooldown'}}),
        ]) + '\n')

        tailed = center.execute(
            [self.root], {'action': 'tick-log', 'lines': 2},
            now=lambda: self.at, tick_log_path=str(log_file))
        self.assertTrue(tailed['configured'])
        self.assertTrue(tailed['available'])
        self.assertTrue(tailed['truncated'])
        self.assertEqual(len(tailed['entries']), 2)
        self.assertEqual(tailed['entries'][0]['parsed']['result']['action'], 'no_launch')
        self.assertNotIn('snapshotPath', tailed['entries'][0]['parsed'])
        self.assertEqual(tailed['entries'][1]['parsed']['result']['reason'], 'pool_cooldown')

        # Symlink tick log is refused.
        link = self.root / 'tick-link.log'
        os.symlink(log_file, link)
        refused = center.execute(
            [self.root], {'action': 'tick-log'},
            now=lambda: self.at, tick_log_path=str(link))
        self.assertEqual(refused['error'], 'tick_log_symlink_refused')
        self.assertFalse(refused['available'])

    def test_resume_pool_requires_confirmation_and_admitted_snapshot(self):
        self.paired()
        self.store.pause(scope='pool', target='pool-a', code='pool_cooldown',
                         reason='cooldown active', at=self.at)

        # Without a snapshot showing pool-a admitted, stop is marked not admitted and resume fails.
        view = self.call()
        stop = next(s for s in view['stops'] if s['target'] == 'pool-a')
        self.assertIs(stop['poolAdmitted'], False)
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            self.call('resume-pool', repo=stop['repo'], poolId='pool-a',
                      reason='recovered', confirmed=False)
        with self.assertRaisesRegex(ops.OpsError, 'pool_not_admitted'):
            self.call('resume-pool', repo=stop['repo'], poolId='pool-a',
                      reason='recovered', confirmed=True)

        # Stale admitted snapshot is still refused.
        snap_path = self.root / 'snapshot-001.json'
        snap_path.write_text(json.dumps({
            'snapshot': {
                'at': self.at,
                'quotaDecision': {
                    'poolSnapshots': {
                        'pool-a': {'poolId': 'pool-a', 'observedAt': self.at,
                                   'isStale': True, 'admission': {'status': 'admitted'}},
                    },
                },
            },
        }))
        with self.assertRaisesRegex(ops.OpsError, 'pool_not_admitted'):
            self.call('resume-pool', repo=stop['repo'], poolId='pool-a',
                      reason='recovered', confirmed=True)

        # Fresh admitted snapshot unlocks controlled resume via collect_facts + ops.resume.
        snap_path.write_text(json.dumps({
            'snapshot': {
                'at': self.at,
                'quotaDecision': {
                    'poolSnapshots': {
                        'pool-a': {'poolId': 'pool-a', 'observedAt': self.at,
                                   'isStale': False, 'admission': {'status': 'admitted'}},
                    },
                },
            },
        }))
        ready_view = self.call()
        ready_stop = next(s for s in ready_view['stops'] if s['target'] == 'pool-a')
        self.assertIs(ready_stop['poolAdmitted'], True)
        self.assertEqual(ready_stop['poolObservedAt'], self.at)

        resumed_view = self.call('resume-pool', repo=stop['repo'], poolId='pool-a',
                                 reason='pool quota recovered', confirmed=True)
        self.assertEqual([s for s in resumed_view['stops'] if s['target'] == 'pool-a'], [])
        self.assertTrue(any(ev['action'] == 'resumed' and ev['poolId'] == 'pool-a'
                            for ev in resumed_view['ticks']))

    def test_rebind_runtime_requires_confirmation_trusted_inputs_and_active_stop(self):
        auth = self.store.authorization()
        # Without an active runtime-mismatch stop, rebind-runtime is refused.
        with self.assertRaisesRegex(ops.OpsError, 'runtime_mismatch_stop_not_active'):
            center.execute(
                [self.root],
                {'action': 'rebind-runtime', 'repo': auth['repo'],
                 'reason': 'restarted', 'confirmed': True},
                now=lambda: self.at,
                runtime_id='runtime-new',
                expected_provider_identity=auth['providerIdentity'],
            )

        self.store.pause(scope='global', code='config_mismatch',
                         reason='runtime differs from authorization', at=self.at)
        view = self.call()
        stop = next(s for s in view['stops'] if s['code'] == 'config_mismatch')
        self.assertIs(stop['rebindable'], True)

        # Renderer cannot omit confirmation or inject runtimeId into request JSON.
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            center.execute(
                [self.root],
                {'action': 'rebind-runtime', 'repo': auth['repo'],
                 'reason': 'restarted', 'confirmed': False},
                now=lambda: self.at,
                runtime_id='runtime-new',
                expected_provider_identity=auth['providerIdentity'],
            )
        for untrusted in (
            {'runtimeId': 'forged'},
            {'runtime_id': 'forged'},
            {'expectedProviderIdentity': auth['providerIdentity']},
            {'expected_provider_identity': auth['providerIdentity']},
        ):
            with self.assertRaisesRegex(ops.OpsError, 'untrusted_rebind_input'):
                center.execute(
                    [self.root],
                    {'action': 'rebind-runtime', 'repo': auth['repo'],
                     'reason': 'restarted', 'confirmed': True, **untrusted},
                    now=lambda: self.at,
                    runtime_id='runtime-new',
                    expected_provider_identity=auth['providerIdentity'],
                )
        with self.assertRaisesRegex(ops.OpsError, 'runtime_identity_required'):
            center.execute(
                [self.root],
                {'action': 'rebind-runtime', 'repo': auth['repo'],
                 'reason': 'restarted', 'confirmed': True},
                now=lambda: self.at,
                runtime_id=None,
                expected_provider_identity=auth['providerIdentity'],
            )

        rebound_view = center.execute(
            [self.root],
            {'action': 'rebind-runtime', 'repo': auth['repo'],
             'reason': 'orca restarted', 'confirmed': True},
            now=lambda: self.at + 100,
            runtime_id='runtime-new',
            expected_provider_identity=auth['providerIdentity'],
        )
        self.assertEqual(rebound_view['stops'], [])
        self.assertEqual(self.store.authorization()['runtimeId'], 'runtime-new')
        self.assertTrue(any(
            ev['action'] == 'resumed' and ev['reason'] == 'runtime_rebound'
            for ev in rebound_view['ticks']
        ))

    def test_snapshot_omits_rebindable_when_another_global_stop_is_active(self):
        self.store.pause(scope='global', code='config_mismatch',
                         reason='runtime differs from authorization', at=self.at)
        self.store.pause(scope='global', target='operator', code='user_pause',
                         reason='manual hold', at=self.at + 10)
        view = self.call()
        mismatch = next(s for s in view['stops'] if s['code'] == 'config_mismatch')
        self.assertNotIn('rebindable', mismatch)

    def test_decision_records_distinguish_plan_recommendation_skip_and_actual_launch(self):
        plan_snapshot = {
            'snapshot': {'at': self.at - 20},
            'plan': {
                'status': 'ready',
                'at': self.at - 20,
                'planDigest': 'digest-plan-1',
                'recommended': {
                    'issue': 101,
                    'title': 'Fix quota routing',
                    'agent': 'codex',
                    'poolId': 'pool-a',
                    'reason': 'highest_priority_fifo_with_admitted_agent',
                },
                'items': [
                    {'issue': 101, 'title': 'Fix quota routing', 'state': 'eligible', 'reasons': []},
                    {
                        'issue': 102,
                        'title': 'Blocked by label',
                        'state': 'excluded',
                        'reasons': [{'code': 'excluded_label', 'detail': 'wontfix'}],
                    },
                    {
                        'issue': 103,
                        'title': 'Assigned human task',
                        'state': 'waiting',
                        'reasons': [{'code': 'assigned_to_human', 'detail': ['alice']}],
                    },
                ],
                'duplicates': [
                    {'issue': 104, 'title': 'Dup issue', 'duplicateOf': 101, 'reason': 'duplicate_candidate'},
                ],
            },
        }
        (self.root / 'snapshot-plan1.json').write_text(json.dumps(plan_snapshot))
        self.store.record_tick_event(
            {
                'action': 'launched',
                'reason': 'launched',
                'plan': {'status': 'ready', 'recommended': {'issue': 101, 'poolId': 'pool-a'}},
                'at': self.at,
            },
            mode='execute',
        )

        view = self.call()
        records = view['decisionRecords']
        plan_rec = next(r for r in records if r['source'] == 'plan' and r['issue'] == 101)
        self.assertEqual(plan_rec['action'], 'plan_recommended')
        self.assertEqual(plan_rec['reasonCode'], 'highest_priority_fifo_with_admitted_agent')
        self.assertEqual(plan_rec['evidenceRef']['kind'], 'plan')
        self.assertEqual(plan_rec['evidenceRef']['snapshotName'], 'snapshot-plan1.json')
        self.assertNotIn(str(self.root), json.dumps(plan_rec))

        skipped = next(r for r in records if r['source'] == 'plan' and r['issue'] == 102)
        self.assertEqual(skipped['action'], 'skipped')
        self.assertEqual(skipped['reasonCode'], 'excluded_label')

        waiting = next(r for r in records if r['source'] == 'plan' and r['issue'] == 103)
        self.assertEqual(waiting['action'], 'waiting')
        self.assertEqual(waiting['reasonCode'], 'assigned_to_human')

        dup = next(r for r in records if r['source'] == 'plan' and r['issue'] == 104)
        self.assertEqual(dup['action'], 'skipped')
        self.assertEqual(dup['reasonCode'], 'duplicate_candidate')

        launched = next(r for r in records if r['source'] == 'scheduler' and r['issue'] == 101)
        self.assertEqual(launched['action'], 'launched')
        self.assertEqual(launched['evidenceRef']['kind'], 'tick')

    def test_decision_records_summary_only_legacy_snapshot_reports_unknown_without_guessing(self):
        legacy_snapshot = {
            'snapshot': {'at': self.at - 10},
            'plan': {
                'status': 'empty',
                'at': self.at - 10,
                'counts': {'authorized': 3, 'excluded': 2, 'waiting': 1, 'eligible': 0, 'launchable': 0},
            },
        }
        (self.root / 'snapshot-legacy.json').write_text(json.dumps(legacy_snapshot))
        view = self.call()
        plan_records = [r for r in view['decisionRecords'] if r['source'] == 'plan']
        self.assertEqual(len(plan_records), 1)
        self.assertEqual(plan_records[0]['action'], 'unknown')
        self.assertEqual(plan_records[0]['reasonCode'], 'summary_only_unknown')
        self.assertIsNone(plan_records[0]['issue'])

    def test_decision_records_are_bounded_and_ignore_symlink_snapshots(self):
        target = self.root / 'outside.json'
        target.write_text(json.dumps({
            'plan': {
                'status': 'ready',
                'at': self.at,
                'items': [{'issue': 999, 'title': 'Symlinked', 'state': 'excluded',
                           'reasons': [{'code': 'excluded_label'}]}],
            }
        }))
        (self.root / 'snapshot-symlink.json').symlink_to(target)
        many_items = [
            {'issue': i, 'title': 'Issue %d' % i, 'state': 'excluded',
             'reasons': [{'code': 'excluded_label'}]}
            for i in range(1, 160)
        ]
        (self.root / 'snapshot-many.json').write_text(json.dumps({
            'plan': {'status': 'empty', 'at': self.at - 5, 'items': many_items},
        }))
        view = self.call()
        self.assertLessEqual(len(view['decisionRecords']), center.DEFAULT_DECISION_RECORDS_LIMIT)
        self.assertFalse(any(r['issue'] == 999 for r in view['decisionRecords']))
