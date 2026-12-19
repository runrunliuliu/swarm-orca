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
