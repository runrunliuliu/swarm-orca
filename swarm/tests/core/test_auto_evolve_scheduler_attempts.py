"""SchedulerStore attempt lifecycle, reconcile, takeover, retry and reserve tests."""
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import auto_evolve_lifecycle as lifecycle
import auto_evolve_scheduler as scheduler
from auto_evolve_fixture import LifecycleCase, window
from auto_evolve_plan_fixture import NOW, issue, snapshot
from auto_evolve_scheduler_fixture import (
    SchedulerCase,
    queue,
)

class AttemptTests(SchedulerCase):
    """SchedulerStore attempt lifecycle, reconcile, takeover, retry and reserve tests"""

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

    def test_release_blocked_slot_refuses_a_row_that_is_not_blocked(self):
        # Issue #857: the release is only ever the reconcile-blocked exit, so a
        # live row keeps every reservation it holds.
        attempt = self.tick()['attemptId']
        with self.assertRaises(scheduler.SchedulerError) as caught:
            self.store().release_blocked_slot(attempt, reason='reverify_ready',
                                              at=self.at)
        self.assertEqual(caught.exception.code, 'release_state_not_allowed')
        row = self.store().attempt(attempt)
        self.assertEqual((row['slot'], row['reservation']), ('held', 'held'))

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


class MentoredSchedulerTests(SchedulerCase):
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

