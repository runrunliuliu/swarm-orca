"""AE-10 operator bridge: takeover, cancel, decisions, review, report, CLI."""

import contextlib
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import auto_evolve_cli
import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle
import auto_evolve_ops as ops
import auto_evolve_scheduler as scheduler
from auto_evolve_fixture import (LifecycleCase, change, params, snapshot as quota_snapshot,
                                 verification, window)
from auto_evolve_plan_fixture import NOW, issue, snapshot

HOUR = 3_600_000


class OpsCase(LifecycleCase):
    def setUp(self):
        super().setUp()
        self.at = NOW
        data = snapshot(at=NOW, issues=[issue(123)])
        routing = data['quotaDecision']
        routing['decidedAt'] = NOW
        pool = routing['poolSnapshots']['pool']
        pool.update(observedAt=NOW,
                    primaryWindow=window(20, 300, NOW + HOUR, NOW),
                    secondaryWindow=window(60, 10080, NOW + 24 * HOUR, NOW))
        self.identity = data['authorization']['providerIdentity']
        self.store = scheduler.open_store(self.root, clock=lambda: self.at)
        self.auth = self.store.authorize(
            repo='id:repo-test', runtime_id='runtime-test',
            deadline_at=NOW + 12 * HOUR, provider_identity=self.identity)

    def ledger_attempt(self, attempt='attempt-1', number=123, state='Running'):
        request = params(attempt, number)
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.root, ref, lifecycle.task_record(request), {
            'origin': 'auto_refill', 'runtimeId': 'runtime-test',
            'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                               'profile': 'default', 'modelId': 'model',
                               'poolId': 'pool'},
            'quotaOpening': quota_snapshot(window()), 'retryAuthorized': False})
        if state in ('Starting', 'Running'):
            lifecycle.starting(self.root, ref)
        if state == 'Running':
            lifecycle.record_delivery(self.root, ref, {
                'verdict': 'development_started',
                'evidence': {'reason': 'turn-observed'}})
            lifecycle.record_identity(self.root, ref, {
                'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        return ref

    def scheduler_reserve(self, attempt='attempt-1', number=123):
        request = params(attempt, number)
        ref = lifecycle.attempt_ref(request)
        return self.store.reserve(
            attempt_id=attempt,
            request={'repo': 'id:repo-test', 'providerIdentity': self.identity,
                     'runtimeId': 'runtime-test', 'issue': number, 'poolId': 'pool',
                     'attemptId': attempt, 'authId': self.auth['authId']},
            issue=number, task_key=ref['taskKey'], pool_id='pool')

    def paired(self, attempt='attempt-1', number=123, state='Running'):
        """One attempt mirrored on both stores at the same state."""
        ref = self.ledger_attempt(attempt, number, state)
        self.scheduler_reserve(attempt, number)
        self.store.start(attempt)
        if state == 'Running':
            self.store.settle(attempt, 'Running', evidence={
                'delivery': lifecycle.DELIVERY_STARTED,
                'identity': {'status': 'verified', 'poolId': 'pool'}})
        return ref

    def reconcile_facts(self, attempt, process_state='never_started'):
        return {'runtimeId': 'runtime-test', 'attemptId': attempt,
                'workspace': {'matches': True},
                'terminal': {'agentRunning': False},
                'delivery': {'verdict': 'unknown'},
                'process': {'state': process_state, 'proof': 'audit-log'},
                'development': {'completed': False}}

    def review_ready(self, attempt='attempt-1', **change_fields):
        ref = self.paired(attempt)
        evidence.record_change(self.root, ref, change(attempt=attempt, **change_fields))
        evidence.record_verification(self.root, ref, verification())
        evidence.submit_for_review(self.root, ref)
        self.store.settle(attempt, 'Validating', evidence={
            'changeSha': 'c' * 40, 'developmentCompleted': True})
        self.store.settle(attempt, 'ReadyForReview', evidence={
            'verificationPassed': True, 'changeSha': 'c' * 40,
            'verificationSha': 'c' * 40})
        return ref

    def ledger_state(self, ref):
        return self.attempt(ref)['state']

    def scheduler_state(self, attempt):
        return self.store.attempt(attempt)['state']


class TakeoverTests(OpsCase):
    def test_repeated_takeover_releases_once_and_pauses_pool_once(self):
        ref = self.paired()
        attempt = ref['attemptId']
        for _ in range(2):
            result = ops.takeover(self.root, attempt, process='unknown',
                                  reason='operator request', at=self.at)
            self.assertTrue(result['ok'])
        row = self.store.attempt(attempt)
        self.assertEqual((row['claim'], row['slot'], row['reservation']),
                         ('manual', 'released', 'released'))
        self.assertEqual(self.ledger_state(ref), 'ManualTakeover')
        report = lifecycle.status(self.root, ref['taskKey'])
        self.assertIsNotNone(report['manualHold'])
        stops = [s for s in self.store.active_stops()
                 if (s['scope'], s['target']) == ('pool', 'pool')]
        self.assertEqual(len(stops), 1)
        self.assertEqual(self.store.authorization()['startsUsed'], 1)
        transitions = [t for t in self.attempt(ref)['transitions']
                       if t['to'] == 'ManualTakeover']
        self.assertEqual(len(transitions), 1)

    def test_takeover_unknown_attempt_refused(self):
        with self.assertRaises(ops.OpsError) as caught:
            ops.takeover(self.root, 'missing', process='exited',
                         reason='x', at=self.at)
        self.assertEqual(caught.exception.code, 'attempt_not_found')


class RetryApprovalTests(OpsCase):
    """Issue #592: Center-approved single retry across both stores."""

    EVIDENCE = {'process': {'state': 'exited', 'proof': 'handle closed'},
                'workspace': {'disposition': 'archived',
                              'proof': 'worktree.list isArchived'}}

    def failed_pair(self, attempt='attempt-1', number=123):
        ref = self.paired(attempt, number)
        self.store.settle(attempt, 'Failed', reason='development_failed')
        lifecycle.transition(self.root, ref, 'Failed',
                             reason='development_failed')
        return ref

    def authorize(self, ref, attempt='attempt-1', **overrides):
        request = dict(attempt_id=attempt, reason='operator approved retry',
                       actor='operator', at=self.at)
        return ops.authorize_retry(self.root, ref['taskKey'],
                                   **{**request, **overrides})

    def test_authorize_retry_end_to_end_single_generation(self):
        ref = self.failed_pair()
        self.store.record_retry_evidence('attempt-1', **self.EVIDENCE)
        verdict = self.store.retry_authorization(ref['taskKey'])
        self.assertEqual((verdict['eligible'], verdict['reason']), (True, None))
        result = self.authorize(ref)
        self.assertTrue(result['ok'])
        self.assertTrue(result['scheduler']['authorized'])
        self.assertTrue(result['ledger']['authorized'])
        self.assertEqual(self.store.attempt('attempt-1')['allowAutoRetry'], True)
        self.assertIsNotNone(self.attempt(ref)['retryAuthorized'])
        # The next generation reserves on both stores and start() consumes
        # the single-use license.
        self.scheduler_reserve('attempt-2')
        self.store.start('attempt-2')
        self.store.settle('attempt-2', 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        ledger_ref = self.ledger_attempt('attempt-2', state='Running')
        self.assertEqual(ledger_ref['taskKey'], ref['taskKey'])
        licenses = self.store.issue_retries(ref['taskKey'])
        self.assertEqual([row['status'] for row in licenses], ['consumed'])
        # When the retry itself fails terminally, the next reserve is denied
        # on both stores — approval never becomes a permanent auto-retry.
        self.store.settle('attempt-2', 'Failed', reason='development_failed')
        lifecycle.transition(self.root, ledger_ref, 'Failed',
                             reason='development_failed')
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self.scheduler_reserve('attempt-3')
        self.assertEqual(caught.exception.code, 'retry_not_allowed')
        request = params('attempt-3')
        ref3 = lifecycle.attempt_ref(request)
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'retry_not_allowed'):
            lifecycle.reserve(self.root, ref3, lifecycle.task_record(request), {
                'origin': 'auto_refill', 'runtimeId': 'runtime-test',
                'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                                   'profile': 'default', 'modelId': 'model',
                                   'poolId': 'pool'},
                'quotaOpening': quota_snapshot(window()),
                'retryAuthorized': False})

    def test_authorize_retry_refuses_without_evidence_and_writes_nothing(self):
        ref = self.failed_pair()
        with self.assertRaises(ops.OpsError) as caught:
            self.authorize(ref)
        self.assertEqual(caught.exception.code, 'process_not_terminated')
        # The read-only precheck refuses before either store is written: no
        # audit event, no flipped permission.
        self.assertIsNone(self.attempt(ref)['retryAuthorized'])
        self.assertFalse(self.store.attempt('attempt-1')['allowAutoRetry'])
        self.assertEqual(self.store.retry_authorization(ref['taskKey'])['reason'],
                         'process_not_terminated')

    def test_authorize_retry_rejects_stale_attempt(self):
        ref = self.failed_pair()
        self.store.record_retry_evidence('attempt-1', **self.EVIDENCE)
        with self.assertRaises(ops.OpsError) as caught:
            self.authorize(ref, attempt='attempt-stale')
        self.assertEqual(caught.exception.code, 'stale_attempt')
        self.assertFalse(self.store.attempt('attempt-1')['allowAutoRetry'])
        self.assertIsNone(self.attempt(ref)['retryAuthorized'])

    def test_ledger_refusal_leaves_scheduler_admission_closed(self):
        # Diverged stores: the scheduler row is an eligible Failed attempt but
        # the ledger's latest terminal is a ManualTakeover. The ledger audit
        # write runs before the scheduler flip, so its refusal must leave
        # allow_auto_retry untouched.
        ref = self.paired()
        lifecycle.transition(self.root, ref, 'ManualTakeover',
                             reason='human_takeover')
        self.store.settle('attempt-1', 'Failed', reason='development_failed')
        self.store.record_retry_evidence('attempt-1', **self.EVIDENCE)
        self.assertTrue(self.store.retry_authorization(ref['taskKey'])['eligible'])
        with self.assertRaises(ops.OpsError) as caught:
            self.authorize(ref)
        self.assertEqual(caught.exception.code, 'retry_state_not_allowed')
        self.assertFalse(self.store.attempt('attempt-1')['allowAutoRetry'])

    def test_scheduler_refusal_after_ledger_audit_still_closes_admission(self):
        ref = self.failed_pair()
        self.store.record_retry_evidence('attempt-1', **self.EVIDENCE)
        with patch.object(scheduler.SchedulerStore, 'authorize_retry',
                          side_effect=scheduler.SchedulerError('retry_not_allowed')):
            with self.assertRaises(scheduler.SchedulerError):
                self.authorize(ref)
        # The ledger audit event exists but is audit-only: reserve still
        # refuses because the scheduler row never flipped.
        self.assertIsNotNone(self.attempt(ref)['retryAuthorized'])
        self.assertFalse(self.store.attempt('attempt-1')['allowAutoRetry'])
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self.scheduler_reserve('attempt-2')
        self.assertEqual(caught.exception.code, 'retry_not_allowed')
        # Re-running completes the partial write: ledger duplicate + flip.
        result = self.authorize(ref)
        self.assertTrue(result['scheduler']['authorized'])
        self.assertTrue(result['ledger']['duplicate'])

    def test_authorize_retry_is_idempotent(self):
        ref = self.failed_pair()
        self.store.record_retry_evidence('attempt-1', **self.EVIDENCE)
        self.authorize(ref)
        again = self.authorize(ref)
        self.assertTrue(again['scheduler']['duplicate'])
        self.assertTrue(again['ledger']['duplicate'])

    def test_authorize_retry_fails_closed_without_ledger_task(self):
        # Scheduler-only Failed attempt: eligible on the scheduler but with
        # no ledger task the approval must refuse before either store is
        # written — no audit-less authorization may exist.
        task_key = lifecycle.attempt_ref(params('attempt-1'))['taskKey']
        self.scheduler_reserve('attempt-1')
        self.store.start('attempt-1')
        self.store.settle('attempt-1', 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        self.store.settle('attempt-1', 'Failed', reason='development_failed')
        self.store.record_retry_evidence('attempt-1', **self.EVIDENCE)
        self.assertTrue(self.store.retry_authorization(task_key)['eligible'])
        with self.assertRaises(ops.OpsError) as caught:
            ops.authorize_retry(self.root, task_key, attempt_id='attempt-1',
                                reason='operator approved retry',
                                actor='operator', at=self.at)
        self.assertEqual(caught.exception.code, 'task_not_found')
        self.assertFalse(self.store.attempt('attempt-1')['allowAutoRetry'])

    def test_authorize_retry_refuses_when_ledger_has_newer_active_attempt(self):
        # Diverged stores: the ledger already runs attempt-2 (auto-retry
        # occupancy, no scheduler row) while the scheduler still shows
        # attempt-1 as latest. Authorizing attempt-1 must refuse as stale.
        ref = self.ledger_attempt('attempt-1')
        self.scheduler_reserve('attempt-1')
        self.store.start('attempt-1')
        self.store.settle('attempt-1', 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        self.store.settle('attempt-1', 'Failed', reason='development_failed')
        lifecycle.transition(self.root, ref, 'Failed',
                             reason='development_failed', allow_auto_retry=True)
        self.store.record_retry_evidence('attempt-1', **self.EVIDENCE)
        self.ledger_attempt('attempt-2', state='Reserved')
        with self.assertRaises(ops.OpsError) as caught:
            self.authorize(ref)
        self.assertEqual(caught.exception.code, 'retry_not_latest')
        self.assertFalse(self.store.attempt('attempt-1')['allowAutoRetry'])
        self.assertIsNone(self.attempt(ref)['retryAuthorized'])

    def test_reserve_requires_ledger_event_alongside_scheduler_flag(self):
        ref = self.failed_pair()
        self.store.record_retry_evidence('attempt-1', **self.EVIDENCE)
        # Flip the scheduler row directly: the admission bit is set but the
        # ledger audit event is missing, so reserve must still refuse.
        self.store.authorize_retry(ref['taskKey'], attempt_id='attempt-1',
                                   reason='direct flip', actor='operator',
                                   at=self.at)
        request = params('attempt-2')
        ref2 = lifecycle.attempt_ref(request)
        attempt = {'origin': 'auto_refill', 'runtimeId': 'runtime-test',
                   'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                                      'profile': 'default', 'modelId': 'model',
                                      'poolId': 'pool'},
                   'quotaOpening': quota_snapshot(window()),
                   'retryAuthorized': False}
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'retry_not_allowed'):
            lifecycle.reserve(self.root, ref2, lifecycle.task_record(request),
                              attempt)
        # ops.authorize_retry completes the missing ledger event; the
        # scheduler flip is then an idempotent duplicate and reserve passes.
        result = self.authorize(ref)
        self.assertTrue(result['ledger']['authorized'])
        self.assertTrue(result['scheduler']['duplicate'])
        reserved = lifecycle.reserve(self.root, ref2,
                                     lifecycle.task_record(request), attempt)
        self.assertEqual(reserved['state'], 'Reserved')


class CancelTests(OpsCase):
    def test_cancel_requires_proof_and_facts(self):
        ref = self.paired('attempt-1', state='Starting')
        with self.assertRaises(ops.OpsError) as caught:
            ops.cancel(self.root, 'attempt-1', termination='exited', proof='',
                       reason='stop', at=self.at)
        self.assertEqual(caught.exception.code, 'termination_proof_required')
        with self.assertRaises(ops.OpsError) as caught:
            ops.cancel(self.root, 'attempt-1', termination='never_started',
                       proof='audit', reason='stop', at=self.at)
        self.assertEqual(caught.exception.code, 'reconcile_facts_required')
        self.assertEqual(self.scheduler_state('attempt-1'), 'Starting')
        self.assertEqual(self.ledger_state(ref), 'Starting')

    def test_cancel_exited_settles_both_sides_once(self):
        ref = self.paired()
        result = ops.cancel(self.root, 'attempt-1', termination='exited',
                            proof='exit-receipt', reason='operator stop',
                            at=self.at)
        self.assertTrue(result['cancelled'])
        self.assertEqual(self.scheduler_state('attempt-1'), 'Cancelled')
        self.assertEqual(self.ledger_state(ref), 'Cancelled')
        row = self.store.attempt('attempt-1')
        self.assertEqual(row['allowAutoRetry'], False)
        self.assertEqual(self.store.authorization()['startsUsed'], 1)
        releases = list((self.root / 'ledger' / 'tasks' / ref['taskKey']
                         / 'releases').glob('*.json'))
        self.assertEqual(len(releases), 1)

        again = ops.cancel(self.root, 'attempt-1', termination='exited',
                           proof='exit-receipt', reason='operator stop',
                           at=self.at)
        self.assertTrue(again['cancelled'])
        self.assertEqual(len(list((self.root / 'ledger' / 'tasks'
                                   / ref['taskKey'] / 'releases').glob('*.json'))), 1)
        with self.assertRaises(ops.OpsError) as caught:
            ops.cancel(self.root, 'attempt-1', termination='exited',
                       proof='exit-receipt', reason='operator stop',
                       allow_auto_retry=True, at=self.at)
        self.assertEqual(caught.exception.code, 'cancel_conflict')

        with self.assertRaises(scheduler.SchedulerError) as caught:
            self.scheduler_reserve('attempt-2')
        self.assertEqual(caught.exception.code, 'retry_not_allowed')

    def test_cancel_never_started_refunds_and_still_requires_readmission(self):
        ref = self.paired('attempt-1', number=123, state='Starting')
        result = ops.cancel(self.root, 'attempt-1', termination='never_started',
                            proof='audit-log', reason='launch never sent',
                            facts=self.reconcile_facts('attempt-1'), at=self.at)
        self.assertTrue(result['cancelled'])
        self.assertEqual(self.scheduler_state('attempt-1'), 'Cancelled')
        self.assertEqual(self.ledger_state(ref), 'Cancelled')
        self.assertTrue(self.store.attempt('attempt-1')['refunded'])
        self.assertEqual(self.store.authorization()['startsUsed'], 0)

        # Default allowAutoRetry=False blocks automatic re-admission.
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self.scheduler_reserve('attempt-2')
        self.assertEqual(caught.exception.code, 'retry_not_allowed')

    def test_explicit_retry_permission_still_passes_full_admission(self):
        ref = self.paired('attempt-1', number=124)
        ops.cancel(self.root, 'attempt-1', termination='exited',
                   proof='exit-receipt', reason='operator stop',
                   allow_auto_retry=True, at=self.at)
        row = self.scheduler_reserve('attempt-2', number=124)
        self.assertEqual(row['state'], 'Reserved')
        self.assertEqual(self.store.authorization()['startsUsed'], 2)

    def test_cancel_unconfirmed_requires_reconcile_proof(self):
        ref = self.paired('attempt-1', state='Starting')
        lifecycle.transition(self.root, ref, 'Unconfirmed',
                             reason='launch_outcome_unknown')
        self.store.settle('attempt-1', 'Unconfirmed',
                          reason='launch_outcome_unknown')
        # exited facts cannot prove never_started and vice versa.
        with self.assertRaises(ops.OpsError) as caught:
            ops.cancel(self.root, 'attempt-1', termination='never_started',
                       proof='audit', reason='stop',
                       facts=self.reconcile_facts('attempt-1', 'exited'),
                       at=self.at)
        self.assertEqual(caught.exception.code, 'termination_contradicted')
        self.assertEqual(self.scheduler_state('attempt-1'), 'Unconfirmed')
        self.assertEqual(self.ledger_state(ref), 'Unconfirmed')


    def test_never_started_cancel_refused_after_started_history(self):
        ref = self.paired()
        ops.request_decision(self.root, 'attempt-1', question='q?', at=self.at)
        lifecycle.transition(self.root, ref, 'Blocked', reason='decision_expired')
        self.store.settle('attempt-1', 'Blocked', reason='decision_expired')
        with self.assertRaises(ops.OpsError) as caught:
            ops.cancel(self.root, 'attempt-1', termination='never_started',
                       proof='audit-log', reason='stop',
                       facts=self.reconcile_facts('attempt-1'), at=self.at)
        self.assertEqual(caught.exception.code, 'termination_contradicted')
        self.assertEqual(self.scheduler_state('attempt-1'), 'Blocked')
        self.assertEqual(self.ledger_state(ref), 'Blocked')
        self.assertEqual(self.store.authorization()['startsUsed'], 1)

    def test_never_started_cancel_refuses_running_facts_before_mutation(self):
        ref = self.paired('attempt-1', state='Starting')
        facts = self.reconcile_facts('attempt-1')
        facts['terminal']['agentRunning'] = True
        with self.assertRaises(ops.OpsError) as caught:
            ops.cancel(self.root, 'attempt-1', termination='never_started',
                       proof='audit-log', reason='stop', facts=facts, at=self.at)
        self.assertEqual(caught.exception.code, 'termination_contradicted')
        self.assertEqual(self.scheduler_state('attempt-1'), 'Starting')
        self.assertEqual(self.ledger_state(ref), 'Starting')

    def test_never_started_cancel_refuses_verified_identity_facts(self):
        ref = self.paired('attempt-1', state='Starting')
        facts = self.reconcile_facts('attempt-1')
        facts['delivery']['identity'] = {'status': 'verified', 'poolId': 'pool'}
        with self.assertRaises(ops.OpsError) as caught:
            ops.cancel(self.root, 'attempt-1', termination='never_started',
                       proof='audit-log', reason='stop', facts=facts, at=self.at)
        self.assertEqual(caught.exception.code, 'termination_contradicted')
        self.assertEqual(self.scheduler_state('attempt-1'), 'Starting')
        self.assertEqual(self.ledger_state(ref), 'Starting')

    def test_exited_cancel_refuses_completed_development_before_mutation(self):
        ref = self.paired('attempt-1', state='Starting')
        facts = self.reconcile_facts('attempt-1', process_state='exited')
        facts['delivery']['identity'] = {'status': 'verified', 'poolId': 'pool'}
        facts['development']['completed'] = True
        with self.assertRaises(ops.OpsError) as caught:
            ops.cancel(self.root, 'attempt-1', termination='exited',
                       proof='audit-log', reason='stop', facts=facts, at=self.at)
        self.assertEqual(caught.exception.code, 'cancel_state_not_allowed')
        self.assertEqual(self.scheduler_state('attempt-1'), 'Starting')
        self.assertEqual(self.ledger_state(ref), 'Starting')


class DecisionTests(OpsCase):
    def test_decide_resumes_only_the_original_stage(self):
        ref = self.paired()
        ops.request_decision(self.root, 'attempt-1', question='which approach?',
                             options=['a', 'b'], valid_until=NOW + HOUR, at=self.at)
        self.assertEqual(self.scheduler_state('attempt-1'), 'NeedsDecision')
        self.assertEqual(self.ledger_state(ref), 'NeedsDecision')
        pending = self.attempt(ref)['transitions'][-1]
        self.assertEqual(pending['detail']['question'], 'which approach?')
        self.assertTrue(pending['detail']['conditions']['authId'])

        ops.decide(self.root, 'attempt-1', choice='a', decided_by='operator', at=self.at)
        self.assertEqual(self.scheduler_state('attempt-1'), 'Running')
        self.assertEqual(self.ledger_state(ref), 'Running')
        self.assertEqual(len(self.store.attempts()), 1)
        self.assertEqual(len(lifecycle.read_attempts(self.root, ref['taskKey'])), 1)

        # Repeating the decision is an idempotent completion, not a new stage.
        ops.decide(self.root, 'attempt-1', choice='a', decided_by='operator', at=self.at)
        self.assertEqual(self.ledger_state(ref), 'Running')
        self.assertEqual(len(lifecycle.read_attempts(self.root, ref['taskKey'])), 1)

    def test_repeated_decision_request_requires_same_options_and_card(self):
        self.paired()
        card = {'type': 'technical', 'impact': 'two tasks', 'recommended': 'a',
                'consequence': 'stays blocked', 'evidence': 'tests',
                'rollback': 'revert', 'reversibility': 'reversible',
                'comparison': {option: {'benefit': 'b', 'cost': 'c', 'risk': 'r'}
                               for option in ('a', 'b')}}
        kwargs = dict(question='which?', options=['a', 'b'], valid_until=NOW + HOUR,
                      card=card, at=self.at)
        ops.request_decision(self.root, 'attempt-1', **kwargs)
        repeat = ops.request_decision(self.root, 'attempt-1', **kwargs)
        self.assertTrue(repeat['ledger']['duplicate'])
        with self.assertRaisesRegex(ops.OpsError, 'decision_pending'):
            ops.request_decision(self.root, 'attempt-1', **{
                **kwargs, 'options': ['a', 'c'],
                'card': {**card, 'comparison': {'a': card['comparison']['a'],
                                               'c': card['comparison']['a']}}})
        with self.assertRaisesRegex(ops.OpsError, 'decision_pending'):
            ops.request_decision(self.root, 'attempt-1', **{
                **kwargs, 'card': {**card, 'impact': 'one task'}})

    def test_expired_decision_falls_back_to_blocked(self):
        ref = self.paired()
        ops.request_decision(self.root, 'attempt-1', question='q?',
                             valid_until=NOW + 1000, at=self.at)
        ops.decide(self.root, 'attempt-1', choice='a', decided_by='operator',
                   at=NOW + 2000)
        self.assertEqual(self.scheduler_state('attempt-1'), 'Blocked')
        self.assertEqual(self.ledger_state(ref), 'Blocked')
        last = self.attempt(ref)['transitions'][-1]
        self.assertEqual(last['reason'], 'decision_expired')

    def test_changed_conditions_fall_back_to_blocked(self):
        ref = self.paired()
        ops.request_decision(self.root, 'attempt-1', question='q?', at=self.at)
        self.at += 13 * HOUR
        self.store.authorize(repo='id:repo-test', runtime_id='runtime-test',
                             deadline_at=self.at + HOUR,
                             provider_identity=self.identity)
        ops.decide(self.root, 'attempt-1', choice='a', decided_by='operator',
                   at=self.at)
        self.assertEqual(self.scheduler_state('attempt-1'), 'Blocked')
        self.assertEqual(self.ledger_state(ref), 'Blocked')
        last = self.attempt(ref)['transitions'][-1]
        self.assertEqual(last['reason'], 'decision_conditions_changed')

    def test_condition_absent_at_request_then_appearing_blocks(self):
        other = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, other)
        request = params('attempt-1', 123)
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(other, ref, lifecycle.task_record(request), {
            'origin': 'auto_refill', 'runtimeId': 'runtime-test',
            'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                               'profile': 'default', 'modelId': 'model',
                               'poolId': 'pool'},
            'quotaOpening': quota_snapshot(window()), 'retryAuthorized': False})
        lifecycle.starting(other, ref)
        lifecycle.record_delivery(other, ref, {
            'verdict': 'development_started',
            'evidence': {'reason': 'turn-observed'}})
        lifecycle.record_identity(other, ref, {
            'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        ops.request_decision(other, 'attempt-1', question='q?', at=self.at)
        recorded = lifecycle.read_attempts(other, ref['taskKey'])[0]
        self.assertIsNone(
            recorded['transitions'][-1]['detail']['conditions']['authId'])
        scheduler.open_store(other, clock=lambda: self.at).authorize(
            repo='id:repo-test', runtime_id='runtime-test',
            deadline_at=NOW + 12 * HOUR, provider_identity=self.identity)
        ops.decide(other, 'attempt-1', choice='a', decided_by='operator', at=self.at)
        recorded = lifecycle.read_attempts(other, ref['taskKey'])[0]
        self.assertEqual(recorded['state'], 'Blocked')
        self.assertEqual(recorded['transitions'][-1]['reason'],
                         'decision_conditions_changed')

    def test_decide_without_pending_decision_refused(self):
        self.paired()
        with self.assertRaises(ops.OpsError) as caught:
            ops.decide(self.root, 'attempt-1', choice='a', decided_by='operator',
                       at=self.at)
        self.assertEqual(caught.exception.code, 'decision_state_invalid')


class ReviewTests(OpsCase):
    def test_review_settles_once_and_rejects_conflicts(self):
        ref = self.review_ready()
        result = ops.record_review(self.root, 'attempt-1', verdict='accepted',
                                   reviewer='reviewer', reviewed_head='c' * 40,
                                   at=self.at)
        self.assertTrue(result['ok'])
        self.assertEqual(self.scheduler_state('attempt-1'), 'Accepted')
        self.assertEqual(self.ledger_state(ref), 'Accepted')
        row = self.store.attempt('attempt-1')
        self.assertEqual((row['slot'], row['reservation']), ('released', 'settled'))
        self.assertEqual(row['claim'], 'held')

        again = ops.record_review(self.root, 'attempt-1', verdict='accepted',
                                  reviewer='reviewer', reviewed_head='c' * 40,
                                  at=self.at)
        self.assertTrue(again['ok'])
        with self.assertRaises(ops.OpsError) as caught:
            ops.record_review(self.root, 'attempt-1', verdict='rejected',
                              reviewer='reviewer', reviewed_head='c' * 40, at=self.at)
        self.assertEqual(caught.exception.code, 'review_conflict')
        accepted = [t for t in self.attempt(ref)['transitions']
                    if t['to'] == 'Accepted']
        self.assertEqual(len(accepted), 1)
        self.assertEqual(len(self.store.attempts()), 1)

    def test_review_rejected_releases_slot(self):
        ref = self.review_ready()
        ops.record_review(self.root, 'attempt-1', verdict='rejected',
                          reviewer='reviewer', reviewed_head='c' * 40, at=self.at)
        self.assertEqual(self.scheduler_state('attempt-1'), 'Rejected')
        self.assertEqual(self.ledger_state(ref), 'Rejected')
        row = self.store.attempt('attempt-1')
        self.assertEqual((row['claim'], row['slot'], row['reservation']),
                         ('released', 'released', 'released'))


class ReviewDeliveryHintTests(OpsCase):
    POLICY = {
        'restartRules': [{
            'id': 'ui-runtime',
            'paths': ['ui/'],
            'restartScope': 'ui-restart',
            'restartLevel': 'required',
            'e2eLevel': 'required',
            'afterMerge': True,
            'targets': ['ui'],
            'hint': '重启 UI 并实机复核',
            'checklist': ['重启 UI', '实机复核'],
        }],
    }

    def hinted_review_ready(self):
        ref = self.paired('attempt-1')
        evidence.record_change(
            self.root, ref, change(changedPaths=[{'path': 'ui/app.tsx'}]),
            policy=self.POLICY)
        evidence.record_verification(self.root, ref, verification())
        evidence.submit_for_review(self.root, ref, policy=self.POLICY)
        self.store.settle('attempt-1', 'Validating', evidence={
            'changeSha': 'c' * 40, 'developmentCompleted': True})
        self.store.settle('attempt-1', 'ReadyForReview', evidence={
            'verificationPassed': True, 'changeSha': 'c' * 40,
            'verificationSha': 'c' * 40})
        return ref

    def test_ready_for_review_status_and_report_show_restart_hint(self):
        ref = self.hinted_review_ready()
        status = ops.collect_status(self.root, policy=self.POLICY)
        entry = next(row for row in status['tasks'] if row['taskKey'] == ref['taskKey'])
        self.assertEqual(entry['restartScope'], 'ui-restart')
        self.assertEqual(entry['deliveryHint']['ruleIds'], ['ui-runtime'])
        report = ops.morning_report(self.root, at=self.at, status=status)
        self.assertIn('离线验证已过，合并后交付提示', report)
        self.assertIn('重启 UI 并实机复核', report)
        self.assertIn('清单：重启 UI；实机复核', report)

    def test_accepted_report_and_review_evidence_keep_delivery_hint(self):
        ref = self.hinted_review_ready()
        result = ops.record_review(
            self.root, 'attempt-1', verdict='accepted', reviewer='reviewer',
            reviewed_head='c' * 40, at=self.at, policy=self.POLICY)
        self.assertTrue(result['ok'])
        report = ops.morning_report(self.root, at=self.at, policy=self.POLICY)
        self.assertIn('交付提示：重启 UI 并实机复核', report)
        accepted = [event['detail'] for event in self.store.events()
                    if event.get('kind') == 'settled'
                    and event.get('detail', {}).get('toState') == 'Accepted']
        self.assertTrue(accepted)
        detail = accepted[-1]
        self.assertEqual(detail['evidence']['restartScope'], 'ui-restart')
        self.assertEqual(detail['evidence']['deliveryHint']['checklist'],
                         ['重启 UI', '实机复核'])

    def test_morning_report_uses_live_policy_and_omits_default_none_noise(self):
        ref = self.paired('attempt-1')
        evidence.record_change(
            self.root, ref, change(changedPaths=[{'path': 'ui/app.tsx'}]))
        evidence.record_verification(self.root, ref, verification())
        evidence.submit_for_review(self.root, ref)
        self.store.settle('attempt-1', 'Validating', evidence={
            'changeSha': 'c' * 40, 'developmentCompleted': True})
        self.store.settle('attempt-1', 'ReadyForReview', evidence={
            'verificationPassed': True, 'changeSha': 'c' * 40,
            'verificationSha': 'c' * 40})
        default_report = ops.morning_report(self.root, at=self.at)
        self.assertNotIn('restartScope=none', default_report)
        live_report = ops.morning_report(self.root, at=self.at, policy=self.POLICY)
        self.assertIn('重启 UI 并实机复核', live_report)

    def test_cli_loads_state_dir_policy_for_non_swarm_repo(self):
        import contextlib
        import io
        import auto_evolve_cli as cli
        import auto_evolve_project_policy as project_policy

        custom = {
            'docsOnlyRoots': ['guides/'],
            'emptySelection': {'exitCode': 5, 'commandContains': ['pytest', '--collect-only']},
            'restartRules': [{
                'id': 'svc', 'paths': ['svc/'], 'restartScope': 'svc-restart',
                'restartLevel': 'required', 'afterMerge': True,
                'hint': '重启服务', 'checklist': ['重启服务'],
            }],
        }
        project_policy.save_for_state_dir(self.root, custom)
        ref = self.paired('attempt-1')
        evidence.record_change(
            self.root, ref, change(changedPaths=[{'path': 'guides/intro.md'}]),
            policy=custom)
        evidence.record_verification(
            self.root, ref,
            verification(command='pytest --collect-only', exitCode=5, passed=False))
        evidence.submit_for_review(self.root, ref, policy=custom)
        self.store.settle('attempt-1', 'Validating', evidence={
            'changeSha': 'c' * 40, 'developmentCompleted': True})
        self.store.settle('attempt-1', 'ReadyForReview', evidence={
            'verificationPassed': True, 'changeSha': 'c' * 40,
            'verificationSha': 'c' * 40})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(['review', '--state-dir', str(self.root),
                             '--attempt-id', 'attempt-1', '--verdict', 'accepted',
                             '--reviewer', 'op', '--reviewed-head', 'c' * 40,
                             '--at', str(self.at)])
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(out.getvalue())['ok'])


class PauseResumeTests(OpsCase):
    def test_resume_requires_fresh_matching_facts(self):
        self.store.pause(scope='global', code='user_pause',
                         reason='operator request', at=self.at)
        facts = ops.collect_facts(self.root, at=self.at)
        stale = dict(facts, authorization={'repo': 'id:other', 'runtimeId': 'x'})
        with self.assertRaises(ops.OpsError) as caught:
            ops.resume(self.root, scope='global', actor='op', reason='checked',
                       recovery_basis='fresh read', facts=stale, at=self.at)
        self.assertEqual(caught.exception.code, 'resume_facts_mismatch')
        with self.assertRaises(ops.OpsError) as caught:
            ops.resume(self.root, scope='global', actor='op', reason='checked',
                       recovery_basis='fresh read', facts=facts,
                       at=self.at + ops.FACTS_MAX_AGE_MS + 1)
        self.assertEqual(caught.exception.code, 'facts_stale')
        result = ops.resume(self.root, scope='global', actor='op',
                            reason='checked', recovery_basis='fresh read',
                            facts=facts, at=self.at)
        self.assertTrue(result['resumed'])
        self.assertEqual(self.store.active_stops(), [])

    def test_pause_dedupes_and_persists_across_restart(self):
        first = ops.pause(self.root, scope='pool', target='pool',
                          reason='operator request', at=self.at)
        second = ops.pause(self.root, scope='pool', target='pool',
                           reason='operator request', at=self.at)
        self.assertFalse(first['duplicate'])
        self.assertTrue(second['duplicate'])
        reopened = scheduler.open_store(self.root, clock=lambda: self.at)
        self.assertEqual(len(reopened.active_stops()), 1)


class StatusReportTests(OpsCase):
    def test_launch_fields_drops_stale_reason_when_not_degraded(self):
        fields = ops.launch_fields({'ledger': {
            'launchMode': 'single', 'degradedToSingle': False,
            'degradationReason': 'stale_reason'}})
        self.assertEqual(fields['launchMode'], 'single')
        self.assertIs(fields['degradedToSingle'], False)
        self.assertIsNone(fields['degradationReason'])

    def test_status_merges_both_stores_and_reports_mismatch(self):
        ref = self.paired()
        status = ops.collect_status(self.root)
        entry = next(row for row in status['tasks']
                     if row['taskKey'] == ref['taskKey'])
        self.assertEqual(entry['state'], 'Running')
        self.assertFalse(entry['stateMismatch'])
        # A ledger-only attempt surfaces without a state mismatch.
        self.ledger_attempt('attempt-9', number=125)
        merged = ops.collect_status(self.root)['tasks']
        self.assertTrue(any(row['ledgerState'] is not None
                            and row['schedulerState'] is None for row in merged))
        self.assertFalse(any(row.get('stateMismatch') for row in merged))

    def test_report_lists_sections_and_pr_only_when_linked(self):
        self.review_ready()
        report = ops.morning_report(self.root, at=self.at)
        self.assertIn('## 待审（1）', report)
        self.assertIn('验证 `passed`', report)
        self.assertIn('验证证据 `ledger/tasks/', report)
        self.assertIn('变更证据 `ledger/tasks/', report)
        self.assertIn('已开工 1/', report)
        self.assertNotIn('[PR #', report)

        linked = snapshot(at=NOW, pullRequests=[{
            'number': 7, 'title': 'Fix', 'state': 'open',
            'url': 'https://github.com/example/project/pull/7',
            'linkedIssues': [123]}])
        report = ops.morning_report(self.root, snapshot=linked, at=self.at)
        self.assertIn('[PR #7](https://github.com/example/project/pull/7)', report)

    def test_report_includes_cockpit_section_with_counts(self):
        self.review_ready()
        report = ops.morning_report(self.root, at=self.at)
        self.assertIn('## 运行座舱（24h 窗口 · 对比 7d 基线）', report)
        self.assertIn('Issue 吞吐：24h 完成（Accepted）**0** 项', report)
        self.assertIn('任务失败率（24h）：**—（0/0）**', report)

    def test_decision_wait_reminders_never_extend_authorization(self):
        ref = self.paired()
        ops.request_decision(self.root, 'attempt-1', question='q?', at=self.at)
        early = ops.morning_report(self.root, at=NOW + 13 * HOUR)
        self.assertIn('≥12小时', early)
        self.assertNotIn('≥24小时', early)
        late = ops.morning_report(self.root, at=NOW + 25 * HOUR)
        self.assertIn('≥24小时', late)

        # A reopened store (process restart) keeps waiting and the deadline.
        reopened = scheduler.open_store(self.root, clock=lambda: NOW + 37 * HOUR)
        self.assertEqual(reopened.attempt('attempt-1')['state'], 'NeedsDecision')
        later = ops.morning_report(self.root, at=NOW + 37 * HOUR)
        self.assertIn('≥24小时', later)
        authorization = reopened.status()['authorization']
        self.assertEqual(authorization['deadlineAt'], NOW + 12 * HOUR)
        self.assertEqual(self.ledger_state(ref), 'NeedsDecision')

        ops.decide(self.root, 'attempt-1', choice='a', decided_by='operator',
                   at=self.at)
        with self.assertRaises(ops.OpsError) as caught:
            ops.decide(self.root, 'attempt-1', choice='b', decided_by='operator',
                       at=self.at)
        self.assertEqual(caught.exception.code, 'decision_conflict')

    def test_report_handles_scheduler_only_ready_for_review(self):
        self.scheduler_reserve()
        self.store.start('attempt-1')
        self.store.settle('attempt-1', 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        self.store.settle('attempt-1', 'Validating', evidence={
            'changeSha': 'c' * 40, 'developmentCompleted': True})
        self.store.settle('attempt-1', 'ReadyForReview', evidence={
            'verificationPassed': True, 'changeSha': 'c' * 40,
            'verificationSha': 'c' * 40})
        status = ops.collect_status(self.root)
        entry = status['tasks'][0]
        self.assertIsNone(entry['ledgerState'])
        self.assertEqual(entry['schedulerState'], 'ReadyForReview')
        report = ops.morning_report(self.root, at=self.at)
        self.assertIn('#123', report)
        self.assertIn('账本记录缺失', report)

    def test_report_without_scheduler_store_is_ledger_only(self):
        other = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, other)
        request = params('attempt-1', 123)
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(other, ref, lifecycle.task_record(request), {
            'origin': 'auto_refill', 'runtimeId': 'runtime-test',
            'recommendation': {'poolId': 'pool'},
            'quotaOpening': quota_snapshot(window()),
            'retryAuthorized': False})
        lifecycle.starting(other, ref)
        status = ops.collect_status(other)
        self.assertFalse(status['scheduler']['present'])
        entry = status['tasks'][0]
        self.assertEqual(entry['state'], entry['ledgerState'])
        self.assertIsNone(entry['schedulerState'])
        report = ops.morning_report(other, at=self.at)
        self.assertIn('# Auto Evolve · 晨报', report)
        self.assertIn('授权：无活动授权', report)


class CliTests(OpsCase):
    def run_cli(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = auto_evolve_cli.main(argv)
        return code, out.getvalue(), err.getvalue()

    def test_cli_status_takeover_report_and_error(self):
        ref = self.paired()
        code, out, _ = self.run_cli(['status', '--state-dir', str(self.root)])
        self.assertEqual(code, 0)
        status = json.loads(out)
        self.assertTrue(status['scheduler']['present'])
        self.assertTrue(any(row['taskKey'] == ref['taskKey']
                            for row in status['tasks']))

        code, out, err = self.run_cli([
            'takeover', '--state-dir', str(self.root),
            '--attempt-id', 'attempt-1', '--process', 'exited',
            '--reason', 'operator', '--at', str(self.at)])
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(out)['ok'])
        self.assertEqual(self.ledger_state(ref), 'ManualTakeover')

        code, out, _ = self.run_cli(['report', '--state-dir', str(self.root),
                                     '--at', str(self.at)])
        self.assertEqual(code, 0)
        self.assertIn('# Auto Evolve · 晨报', out)
        self.assertIn('## 人工接管（1）', out)

        code, _, err = self.run_cli([
            'decide', '--state-dir', str(self.root), '--attempt-id', 'attempt-1',
            '--choice', 'a', '--decided-by', 'operator', '--at', str(self.at)])
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(err)['ok'], False)

    def test_ops_and_cli_rebind_runtime_and_revoke_authorization(self):
        auth = self.store.authorization()
        self.store.pause(scope='global', code='config_mismatch',
                         reason='runtime differs from authorization', at=self.at)

        # Mismatched provider identity fails closed via ops.rebind_runtime.
        with self.assertRaisesRegex(scheduler.SchedulerError, 'provider_identity_mismatch'):
            ops.rebind_runtime(
                self.root,
                runtime_id='runtime-restarted',
                actor='operator',
                reason='orca restarted',
                expected_repo=auth['repo'],
                expected_provider_identity={**auth['providerIdentity'], 'owner': 'wrong'},
                at=self.at + 100,
            )
        self.assertEqual(self.store.authorization()['runtimeId'], 'runtime-test')

        # CLI rebind-runtime succeeds and clears the runtime-mismatch stop.
        code, out, err = self.run_cli([
            'rebind-runtime', '--state-dir', str(self.root),
            '--runtime-id', 'runtime-restarted',
            '--actor', 'operator',
            '--reason', 'orca restarted',
            '--expected-repo', auth['repo'],
            '--expected-provider-identity', json.dumps(auth['providerIdentity']),
            '--at', str(self.at + 200),
        ])
        self.assertEqual(code, 0, err)
        rebound = json.loads(out)
        self.assertTrue(rebound['rebound'])
        self.assertTrue(rebound['stopCleared'])
        self.assertEqual(rebound['runtimeId'], 'runtime-restarted')
        self.assertEqual(rebound['deadlineAt'], auth['deadlineAt'])
        self.assertEqual(rebound['startsUsed'], auth['startsUsed'])
        self.assertEqual(self.store.active_stops(), [])

        # CLI revoke-authorization revokes active auth and allows issuing a new one.
        code, out, err = self.run_cli([
            'revoke-authorization', '--state-dir', str(self.root),
            '--auth-id', auth['authId'],
            '--actor', 'operator',
            '--reason', 'rotate authorization',
            '--at', str(self.at + 300),
        ])
        self.assertEqual(code, 0, err)
        revoked = json.loads(out)
        self.assertTrue(revoked['revoked'])
        self.assertIsNone(self.store.authorization())


class CockpitStatsTests(unittest.TestCase):
    """Issue #783: windowed cockpit metrics over a collect_status result."""

    DAY = 24 * 3_600_000
    WEEK = 7 * DAY
    AT = 200 * DAY

    def status(self, tasks, entries=None):
        return {'ledger': {'tasks': tasks}, 'tasks': entries or [],
                'diagnostics': []}

    def report(self, issue, attempts):
        return {'task': {'issue': issue, 'repo': 'id:repo-test',
                         'title': 't%d' % issue},
                'attempts': attempts}

    def attempt(self, state, ended, interventions=0, **timeline):
        record = {'state': state,
                  'timeline': {'endedAt': ended, **timeline},
                  'failure': {'code': 'boom', 'detail': 'd', 'at': ended},
                  'humanInterventions': {'count': interventions},
                  'evidence': {}}
        return record

    def test_empty_status_reports_zero_windows_and_seven_days(self):
        stats = ops.cockpit_stats(self.status({}), at=self.AT)
        for window in (stats['day'], stats['week']):
            self.assertEqual(window['delivered'], 0)
            self.assertEqual(window['ended'], 0)
            self.assertEqual(window['failed'], 0)
            self.assertEqual(window['leadTimes'], [])
        self.assertEqual(len(stats['daily']), 7)
        self.assertEqual(stats['topFailures'], [])
        self.assertEqual(stats['attention']['count'], 0)
        self.assertIsNone(stats['attention']['longestWaitMs'])

    def test_window_boundaries_and_failure_accounting(self):
        at = self.AT
        tasks = {
            'k-edge': self.report(1, [
                # Exactly at the 24h boundary counts; one ms older does not.
                self.attempt('Failed', at - self.DAY),
                self.attempt('Failed', at - self.DAY - 1)]),
            'k-old': self.report(2, [
                # Inside the 7d window but outside 24h.
                self.attempt('Failed', at - 3 * self.DAY)]),
            'k-cancel': self.report(3, [
                self.attempt('Cancelled', at - 1000)]),
            'k-takeover': self.report(4, [
                self.attempt('ManualTakeover', at - 2000)]),
        }
        stats = ops.cockpit_stats(self.status(tasks), at=at)
        self.assertEqual(stats['day']['ended'], 3)
        self.assertEqual(stats['day']['failed'], 1)
        self.assertEqual(stats['day']['cancelled'], 1)
        self.assertEqual(stats['day']['takeover'], 1)
        self.assertEqual(stats['week']['ended'], 5)
        self.assertEqual(stats['week']['failed'], 3)

    def test_delivered_zero_touch_and_lead_times(self):
        at = self.AT
        accepted = lambda ended, interventions: self.attempt(
            'Accepted', ended, interventions=interventions,
            startedAt=ended - 3600_000, deliveredAt=ended)
        tasks = {'k1': self.report(10, [
            accepted(at - 3600_000, 0),
            accepted(at - 7200_000, 2),
            accepted(at - 8000_000, None)])}
        stats = ops.cockpit_stats(self.status(tasks), at=at)
        day = stats['day']
        self.assertEqual(day['delivered'], 3)
        self.assertEqual(day['zeroTouch'], 1)
        self.assertEqual(day['assisted'], 1)
        self.assertEqual(day['unknownTouch'], 1)
        self.assertEqual(sorted(day['leadTimes']),
                         [3600_000, 3600_000, 3600_000])
        # An attempt still running is not ended and not delivered.
        tasks['k2'] = self.report(11, [
            {'state': 'Running', 'timeline': {}, 'failure': None,
             'humanInterventions': {'count': None}, 'evidence': {}}])
        stats = ops.cockpit_stats(self.status(tasks), at=at)
        self.assertEqual(stats['day']['ended'], 3)

    def test_top_failures_and_overdue_attention(self):
        at = self.AT
        tasks = {'k1': self.report(20, [
            self.attempt('Failed', at - 3600_000),
            self.attempt('Rejected', at - 7200_000)])}
        entries = [
            {'state': 'NeedsDecision', 'taskKey': 'k9', 'issue': 99,
             'ledger': {'transitions': [
                 {'to': 'NeedsDecision', 'at': at - 13 * 3600_000}]}},
            {'state': 'ReadyForReview', 'taskKey': 'k8', 'issue': 98,
             'ledger': {'transitions': []}},
            {'state': 'Running', 'taskKey': 'k7', 'issue': 97,
             'ledger': {'transitions': []}},
        ]
        stats = ops.cockpit_stats(self.status(tasks, entries), at=at)
        self.assertEqual(stats['topFailures'][0]['code'], 'boom')
        self.assertEqual(stats['topFailures'][0]['count'], 2)
        self.assertEqual(stats['topFailures'][0]['issue'], 20)
        attention = stats['attention']
        self.assertEqual(attention['count'], 2)
        self.assertEqual(attention['overdueCount'], 1)
        self.assertEqual(attention['longestWaitMs'], 13 * 3600_000)
        self.assertEqual(attention['overdue'][0]['issue'], 99)

    def test_daily_buckets_align_oldest_first(self):
        at = self.AT
        tasks = {'k1': self.report(30, [
            self.attempt('Accepted', at - 3600_000,
                         startedAt=at - 2 * 3600_000, deliveredAt=at - 3600_000),
            self.attempt('Failed', at - 5 * self.DAY + 1000)])}
        stats = ops.cockpit_stats(self.status(tasks), at=at)
        daily = stats['daily']
        self.assertEqual([day['delivered'] for day in daily],
                         [0, 0, 0, 0, 0, 0, 1])
        self.assertEqual([day['failed'] for day in daily],
                         [0, 0, 1, 0, 0, 0, 0])
        self.assertEqual(daily[-1]['lead']['p50Ms'], 3600_000)


if __name__ == '__main__':
    unittest.main()
