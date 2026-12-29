"""Lifecycle ledger: state edges, one claim, occupancy settlement and snapshots."""

import json
import unittest
from pathlib import Path
from unittest import mock

import auto_evolve_lifecycle as lifecycle
import auto_evolve_scheduler as scheduler
from auto_evolve_fixture import LifecycleCase, params, snapshot, window


class StateMachineTests(LifecycleCase):
    """The design graph is the contract; an unlisted edge is a refusal."""

    def test_edges_match_the_design_graph_exactly(self):
        expected = {
            'Candidate': {'Eligible'},
            'Eligible': {'Reserved'},
            'Reserved': {'Starting', 'Cancelled'},
            'Starting': {'Running', 'Unconfirmed'},
            'Running': {'Unconfirmed', 'NeedsDecision', 'Validating', 'Failed',
                        'ManualTakeover', 'Cancelled'},
            'Unconfirmed': {'Reconciling', 'ManualTakeover'},
            'Reconciling': {'Running', 'Validating', 'Blocked', 'ManualTakeover', 'Cancelled'},
            'Blocked': {'Reconciling', 'ManualTakeover', 'Cancelled'},
            'NeedsDecision': {'Running', 'Blocked', 'ManualTakeover', 'Cancelled'},
            'Validating': {'ReadyForReview', 'Failed'},
            'ReadyForReview': {'Accepted', 'Rejected'},
            'ManualTakeover': set(), 'Cancelled': set(), 'Failed': set(),
            'Accepted': set(), 'Rejected': set(),
        }
        self.assertEqual({state: set(edges) for state, edges in lifecycle.EDGES.items()},
                         expected)
        self.assertEqual(set(lifecycle.EDGES), set(lifecycle.STATES))
        self.assertEqual(set(lifecycle.TERMINAL_STATES),
                         {'ManualTakeover', 'Cancelled', 'Failed', 'Accepted', 'Rejected'})

    def test_unconfirmed_cannot_cancel_without_reconciliation(self):
        ref = self.reserve()
        lifecycle.starting(self.root, ref)
        lifecycle.transition(self.root, ref, 'Unconfirmed',
                             reason='launch_outcome_unknown')
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'transition_not_allowed'):
            lifecycle.transition(self.root, ref, 'Cancelled', reason='never_started',
                                 termination='never_started', evidence={'proof': 'x'})
        lifecycle.transition(self.root, ref, 'Reconciling', reason='reconcile_started')
        self.assertEqual(lifecycle.transition(self.root, ref, 'Cancelled',
                                              reason='never_started',
                                              termination='never_started',
                                              evidence={'proof': 'x'})['state'], 'Cancelled')

    def test_cancel_needs_a_termination_proof(self):
        ref = self.running()
        for termination, proof in ((None, 'ps'), ('exited', ''), ('unknown', 'ps')):
            with self.subTest(termination=termination, proof=proof), \
                    self.assertRaises(lifecycle.LifecycleError):
                lifecycle.transition(self.root, ref, 'Cancelled', reason='stop',
                                     termination=termination, evidence={'proof': proof})

    def test_cancel_never_started_refused_after_running_history(self):
        ref = self.running()
        lifecycle.transition(self.root, ref, 'NeedsDecision', reason='decision_requested')
        lifecycle.transition(self.root, ref, 'Blocked', reason='decision_expired')
        with self.assertRaisesRegex(lifecycle.LifecycleError,
                                    'started_cannot_be_never_started'):
            lifecycle.transition(self.root, ref, 'Cancelled', reason='stop',
                                 termination='never_started', evidence={'proof': 'audit'})
        self.assertEqual(self.attempt(ref)['state'], 'Blocked')

    def test_terminal_state_absorbs_no_further_transition(self):
        ref = self.running()
        lifecycle.transition(self.root, ref, 'Failed', reason='development_failed')
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'transition_not_allowed'):
            lifecycle.transition(self.root, ref, 'Running', reason='resume')


class ClaimAndOccupancyTests(LifecycleCase):
    def test_claim_is_exclusive_and_survives_a_restart(self):
        first = self.reserve('attempt-1')
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'claim_held'):
            self.reserve('attempt-2')
        holder = json.loads((self.root / 'ledger' / 'tasks' / first['taskKey']
                             / 'claim.json').read_text())
        self.assertEqual(holder['attemptId'], 'attempt-1')
        self.assertEqual(self.attempt(first)['state'], 'Reserved')

    def test_retry_needs_explicit_permission_not_just_a_free_claim(self):
        first = self.running('attempt-1')
        self.unconfirmed(first)
        self.cancelled(first, allow_auto_retry=False)
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'retry_not_allowed'):
            self.reserve('attempt-2')
        lifecycle.release_claim(self.root, first['taskKey'], 'abandon')
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'retry_not_allowed'):
            self.reserve('attempt-3')

    def test_explicit_retry_permission_allows_one_new_attempt(self):
        first = self.running('attempt-1')
        self.unconfirmed(first)
        self.cancelled(first, allow_auto_retry=True)
        second = self.reserve('attempt-2')
        self.assertEqual(self.attempt(second)['state'], 'Reserved')
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'claim_held'):
            self.reserve('attempt-3')

    def test_manual_takeover_blocks_auto_reclaim(self):
        ref = self.running()
        lifecycle.transition(self.root, ref, 'ManualTakeover', reason='human_takeover')
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'manual_hold'):
            self.reserve('attempt-2')


class RetryAuthorizationTests(LifecycleCase):
    """Issue #592: the ledger 'retry-authorized' event is audit only."""

    def failed(self, attempt='attempt-1', allow_auto_retry=False):
        ref = self.running(attempt)
        lifecycle.transition(self.root, ref, 'Failed',
                             reason='development_failed',
                             allow_auto_retry=allow_auto_retry)
        return ref

    def test_event_is_recorded_but_never_authorizes_a_reserve_alone(self):
        ref = self.failed()
        result = lifecycle.authorize_retry(
            self.root, ref, reason='operator approved', actor='operator')
        self.assertEqual((result['authorized'], result['duplicate']), (True, False))
        self.assertEqual(self.attempt(ref)['retryAuthorized']['reason'],
                         'operator approved')
        # No scheduler row vouches for this ledger-only state dir, so the
        # audit event must not open admission by itself.
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'retry_not_allowed'):
            self.reserve('attempt-2')
        again = lifecycle.authorize_retry(
            self.root, ref, reason='again', actor='operator')
        self.assertEqual(again['duplicate'], True)
        self.assertEqual(again['reason'], 'already_recorded')

    def test_authorize_retry_binds_latest_terminal_and_state(self):
        # allow_auto_retry lets a second attempt reserve on the same task.
        ref = self.failed(allow_auto_retry=True)
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'retry_not_latest'):
            lifecycle.authorize_retry(
                self.root, {'taskKey': ref['taskKey'], 'attemptId': 'other'},
                reason='x')
        second = self.running('attempt-2')
        lifecycle.transition(self.root, second, 'ManualTakeover',
                             reason='human_takeover')
        # ManualTakeover is the latest terminal now: attempt-1 is stale.
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'retry_not_latest'):
            lifecycle.authorize_retry(self.root, ref, reason='x')
        with self.assertRaisesRegex(lifecycle.LifecycleError,
                                    'retry_state_not_allowed'):
            lifecycle.authorize_retry(self.root, second, reason='x')

    def test_authorize_retry_refuses_while_newer_attempt_is_active(self):
        # allow_auto_retry occupancy lets attempt-2 reserve without operator
        # approval; authorizing attempt-1 now is stale even when the
        # scheduler row has not caught up with the newer ledger attempt.
        ref = self.failed(allow_auto_retry=True)
        active = self.reserve('attempt-2')
        self.assertEqual(self.attempt(active)['state'], 'Reserved')
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'retry_not_latest'):
            lifecycle.authorize_retry(self.root, ref, reason='x')

    def test_occupancy_table(self):
        held = {'issueClaim': 'held', 'executionSlot': 'held', 'reservation': 'held',
                'allowAutoRetry': None}
        for state in ('Reserved', 'Starting', 'Running', 'Unconfirmed', 'Reconciling',
                      'Blocked', 'NeedsDecision', 'Validating'):
            with self.subTest(state=state):
                self.assertEqual(lifecycle.occupancy_for(state), held)
        for state in ('Candidate', 'Eligible'):
            with self.subTest(state=state):
                self.assertEqual(lifecycle.occupancy_for(state)['issueClaim'], 'none')
        for state in ('ReadyForReview', 'Accepted'):
            with self.subTest(state=state):
                self.assertEqual(lifecycle.occupancy_for(state), {
                    'issueClaim': 'held', 'executionSlot': 'released',
                    'reservation': 'settled', 'allowAutoRetry': None})
        self.assertEqual(lifecycle.occupancy_for('ManualTakeover'), {
            'issueClaim': 'manual', 'executionSlot': 'released',
            'reservation': 'released', 'allowAutoRetry': None})
        for state in ('Cancelled', 'Failed', 'Rejected'):
            with self.subTest(state=state):
                self.assertEqual(lifecycle.occupancy_for(state), {
                    'issueClaim': 'released', 'executionSlot': 'released',
                    'reservation': 'released', 'allowAutoRetry': False})

    def test_duplicate_terminal_transition_is_idempotent(self):
        ref = self.running()
        lifecycle.transition(self.root, ref, 'Failed', reason='development_failed')
        duplicate = lifecycle.transition(self.root, ref, 'Failed', reason='development_failed')
        self.assertIs(duplicate['duplicate'], True)
        with self.assertRaisesRegex(lifecycle.LifecycleError,
                                    'duplicate_transition_conflict'):
            lifecycle.transition(self.root, ref, 'Failed', reason='another_reason')

    def test_claim_release_is_a_receipt_not_a_counter(self):
        ref = self.running()
        lifecycle.transition(self.root, ref, 'Failed', reason='development_failed')
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        self.assertFalse((task_dir / 'claim.json').exists())
        receipt = task_dir / 'releases' / 'attempt-1.json'
        self.assertTrue(receipt.exists())
        before = receipt.read_bytes()
        self.assertEqual(lifecycle.release_claim(self.root, ref['taskKey'], 'again'),
                         {'released': False, 'reason': 'claim_absent'})
        self.assertEqual(receipt.read_bytes(), before)

    def test_release_claim_returns_the_release_result(self):
        ref = self.reserve()
        result = lifecycle.release_claim(self.root, ref['taskKey'], 'manual')
        self.assertIs(result['released'], True)
        self.assertTrue(Path(result['receipt']).is_file())
        self.assertFalse((self.root / 'ledger' / 'tasks' / ref['taskKey']
                          / 'claim.json').exists())


class SnapshotTests(LifecycleCase):
    def test_window_reset_invalidates_the_delta_and_task_cost(self):
        opening = snapshot(window(used=50, minutes=300, resets=1_000_000))
        ref = self.reserve(quota=opening)
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref, {'verdict': 'development_started'})
        lifecycle.record_identity(self.root, ref, {
            'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        lifecycle.record_snapshot(self.root, ref, 'closing', snapshot(
            window(used=20, minutes=300, resets=1_000_000 + 300 * 60_000,
                   observed=1_000_000 + 1)))
        quota = self.attempt(ref)['quota']
        self.assertEqual(quota['comparison']['status'], 'reset')
        self.assertIsNone(quota['comparison']['windows'][0]['change'])
        self.assertIsNone(quota['comparison']['taskCost']['value'])
        self.assertEqual(quota['comparison']['taskCost']['reason'],
                         'window_delta_not_attributable')

    def test_same_window_delta_is_a_window_change_only(self):
        opening = snapshot(window(used=50, minutes=300, resets=1_000_000, observed=1000))
        closing = snapshot(window(used=55, minutes=300, resets=1_000_000, observed=2000))
        comparison = lifecycle.compare_windows(lifecycle.normalize_snapshot(opening),
                                               lifecycle.normalize_snapshot(closing))
        self.assertEqual(comparison['status'], 'same')
        self.assertEqual(comparison['windows'][0]['change']['deltaPercent'], 5)
        self.assertEqual(comparison['windows'][0]['change']['interpretation'],
                         'window_change_only')
        self.assertIsNone(comparison['taskCost']['value'])

    def test_missing_window_and_freshness_stay_unknown(self):
        normalized = lifecycle.normalize_snapshot({'poolId': 'pool'})
        self.assertTrue(normalized['windowsMissing'])
        self.assertEqual(normalized['windows'], [])
        for field in ('observedAt', 'isStale', 'localBudgetUsedPercent', 'activeInFlight'):
            self.assertIsNone(normalized[field], field)
        comparison = lifecycle.compare_windows(normalized, None)
        self.assertEqual(comparison['status'], 'unknown')
        self.assertIsNone(comparison['taskCost']['value'])

    def test_opening_snapshot_keeps_window_bounds_and_freshness(self):
        ref = self.reserve(quota=snapshot(window(used=50, minutes=300, resets=1_000_000,
                                                 observed=1000)))
        opening = self.attempt(ref)['quota']['opening']
        self.assertEqual(opening['windows'][0]['startAt'], 1_000_000 - 300 * 60_000)
        self.assertEqual(opening['windows'][0]['endAt'], 1_000_000)
        self.assertIs(opening['isStale'], False)

    def test_record_snapshot_is_idempotent_for_duplicate_and_if_absent(self):
        ref = self.reserve()
        first_snap = snapshot(window(used=20, minutes=300, resets=1_000_000, observed=1000))
        first = lifecycle.record_snapshot(self.root, ref, 'opening', first_snap, at=1000)
        dup = lifecycle.record_snapshot(self.root, ref, 'opening', first_snap, at=1001)
        self.assertTrue(first['recorded'])
        self.assertFalse(first['duplicate'])
        self.assertFalse(dup['recorded'])
        self.assertTrue(dup['duplicate'])
        different_snap = snapshot(window(used=35, minutes=300, resets=1_000_000, observed=2000))
        skipped = lifecycle.record_snapshot(
            self.root, ref, 'opening', different_snap, at=2000, if_absent=True)
        self.assertFalse(skipped['recorded'])
        self.assertTrue(skipped['duplicate'])
        updated = lifecycle.record_snapshot(self.root, ref, 'opening', different_snap, at=2000)
        self.assertTrue(updated['recorded'])
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        snap_events = [e for e in lifecycle._events(task_dir) if e['kind'] == 'snapshot']
        self.assertEqual(len(snap_events), 2)

    def test_boolean_values_are_not_numbers(self):
        normalized = lifecycle.normalize_snapshot(snapshot(
            window(used=True, minutes=True, resets=True)))
        window_row = normalized['windows'][0]
        self.assertIsNone(window_row['startAt'])
        self.assertIsNone(window_row['endAt'])
        self.assertIsNone(window_row['usedPercent'])
        self.assertIsNone(window_row['windowMinutes'])
        self.assertIsNone(window_row['resetsAt'])
        comparison = lifecycle.compare_windows(
            lifecycle.normalize_snapshot(snapshot(window(used=True, minutes=300, resets=1000))),
            lifecycle.normalize_snapshot(snapshot(window(used=True, minutes=300, resets=1000))))
        self.assertIsNone(comparison['windows'][0]['change'])
        ref = self.reserve()
        lifecycle.record_intervention(self.root, ref, {
            'at': 1, 'kind': 'review', 'durationSeconds': True, 'source': 'recorded'})
        human = self.attempt(ref)['humanInterventions']
        self.assertIsNone(human['durationSeconds'])
        self.assertEqual(human['unknownEntries'], 1)
        self.assertIs(human['complete'], False)


class LaunchMetadataTests(LifecycleCase):
    """Issue #527: ledger attempts record launch shape, dual pools and degradation."""

    def test_new_attempt_records_launch_metadata(self):
        from auto_evolve_fixture import params as make_params
        request = make_params('attempt-mentored', issue=527)
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.root, ref, lifecycle.task_record(
            request, authorization={'version': 1, 'source': 'test',
                                    'launchMode': 'mentored', 'writeScope': 'worktree',
                                    'budget': None, 'deadline': None}), {
            'origin': 'auto_refill', 'runtimeId': 'rt',
            'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                               'profile': 'default', 'modelId': 'm', 'poolId': 'worker-pool'},
            'launchMode': 'mentored', 'workerPool': 'worker-pool',
            'mentorPool': 'mentor-pool', 'workerAgent': 'pi', 'mentorAgent': 'codex'})
        attempt = self.attempt(ref)
        self.assertEqual(attempt['launchMode'], 'mentored')
        self.assertEqual(attempt['workerPool'], 'worker-pool')
        self.assertEqual(attempt['mentorPool'], 'mentor-pool')
        self.assertIs(attempt['degradedToSingle'], False)
        self.assertIsNone(attempt['degradationReason'])
        self.assertEqual(attempt['workerAgent'], 'pi')
        self.assertEqual(attempt['mentorAgent'], 'codex')
        stale = lifecycle.normalize_launch_metadata({
            'launchMode': 'single', 'degradedToSingle': False,
            'degradationReason': 'stale_reason'})
        self.assertIsNone(stale['degradationReason'])

    def test_launch_metadata_updates_degradation_without_losing_worktree(self):
        from auto_evolve_fixture import params as make_params
        request = make_params('attempt-degraded', issue=528)
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.root, ref, lifecycle.task_record(
            request, authorization={'version': 1, 'source': 'test',
                                    'launchMode': 'mentored', 'writeScope': 'worktree',
                                    'budget': None, 'deadline': None}), {
            'origin': 'auto_refill', 'runtimeId': 'rt',
            'launchMode': 'mentored', 'workerPool': 'worker-pool',
            'mentorPool': 'mentor-pool'})
        lifecycle.record_worktree(self.root, ref, {'result': {'worktree': {
            'id': 'wt-1', 'path': '/tmp/wt-1', 'branch': 'b', 'head': 'a' * 40}}})
        lifecycle.record_launch_metadata(self.root, ref, {
            'launchMode': 'mentored', 'workerPool': 'worker-pool',
            'mentorPool': 'mentor-pool', 'degradedToSingle': True,
            'degradationReason': 'run_create_refused'})
        attempt = self.attempt(ref)
        self.assertEqual(attempt['worktree']['worktreeId'], 'wt-1')
        self.assertIs(attempt['degradedToSingle'], True)
        self.assertEqual(attempt['degradationReason'], 'run_create_refused')
        self.assertEqual(attempt['mentorPool'], 'mentor-pool')

    def test_legacy_ledger_event_without_launch_fields_folds_honestly(self):
        legacy = {'schemaVersion': 1, 'seq': 1, 'kind': 'attempt-opened',
                  'prev': None, 'attemptId': 'legacy-1', 'at': 1,
                  'origin': 'manual', 'runtimeId': 'rt',
                  'authorization': {'launchMode': 'single'},
                  'recommendation': {'poolId': 'pool'}}
        folded = lifecycle._fold(self.root, [legacy], 'legacy-1')
        self.assertEqual(folded['launchMode'], 'single')
        self.assertEqual(folded['workerPool'], 'pool')
        self.assertIsNone(folded['mentorPool'])
        self.assertIs(folded['degradedToSingle'], False)
        self.assertIsNone(folded['degradationReason'])

        bare = {'schemaVersion': 1, 'seq': 1, 'kind': 'attempt-opened',
                'prev': None, 'attemptId': 'legacy-2', 'at': 1}
        folded_bare = lifecycle._fold(self.root, [bare], 'legacy-2')
        self.assertEqual(folded_bare['launchMode'], 'unknown')
        self.assertIs(folded_bare['degradedToSingle'], False)

        degraded = {'schemaVersion': 1, 'seq': 2, 'kind': 'worktree',
                    'prev': None, 'attemptId': 'legacy-1', 'at': 2,
                    'worktree': {'worktreeId': 'wt', 'mentor': {
                        'status': 'degraded', 'reason': 'agent_not_ready',
                        'mentorPoolId': 'mentor-pool'}}}
        folded_degraded = lifecycle._fold(self.root, [legacy, degraded], 'legacy-1')
        self.assertIs(folded_degraded['degradedToSingle'], True)
        self.assertEqual(folded_degraded['degradationReason'], 'agent_not_ready')
        self.assertEqual(folded_degraded['mentorPool'], 'mentor-pool')


class LedgerDurabilityTests(LifecycleCase):
    def test_event_files_are_private_and_chain_linked(self):
        ref = self.reserve()
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        files = sorted((task_dir / 'events').glob('*.json'))
        self.assertGreaterEqual(len(files), 3)
        previous = None
        for index, path in enumerate(files, 1):
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            event = json.loads(path.read_text())
            self.assertEqual(event['seq'], index)
            self.assertEqual(event['prev'], previous)
            previous = lifecycle.digest(path.read_bytes())
        self.assertEqual((task_dir / 'events').stat().st_mode & 0o777, 0o700)

    def test_corrupt_or_missing_event_fails_closed(self):
        ref = self.reserve()
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        files = sorted((task_dir / 'events').glob('*.json'))
        files[1].write_bytes(b'not-json\n')
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'ledger_corrupt'):
            lifecycle.read_attempts(self.root, ref['taskKey'])
        files[1].unlink()
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'ledger_gap'):
            lifecycle.read_attempts(self.root, ref['taskKey'])

    def test_broken_chain_fails_closed(self):
        ref = self.reserve()
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        files = sorted((task_dir / 'events').glob('*.json'))
        event = json.loads(files[1].read_text())
        event['prev'] = '0' * 64
        files[1].write_text(json.dumps(event))
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'ledger_chain'):
            lifecycle.read_attempts(self.root, ref['taskKey'])


class ReplayScenarioTests(LifecycleCase):
    def test_normal_handoff(self):
        ref = self.running()
        self.assertEqual(self.attempt(ref)['state'], 'Running')
        self.assertEqual(self.attempt(ref)['occupancy']['issueClaim'], 'held')
        self.assertEqual(self.attempt(ref)['identity']['status'], 'verified')
        self.assertEqual(self.attempt(ref)['recommendation']['poolId'], 'pool')

    def test_identity_mismatch_keeps_the_claim(self):
        ref = self.reserve()
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref, {'verdict': 'development_started'})
        self.unconfirmed(ref)
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'Unconfirmed')
        self.assertEqual(attempt['failure']['code'], 'identity_mismatch')
        self.assertEqual(attempt['occupancy'], {
            'issueClaim': 'held', 'executionSlot': 'held', 'reservation': 'held',
            'allowAutoRetry': None})
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'claim_held'):
            self.reserve('attempt-2')

    def test_verified_identity_with_another_pool_is_unconfirmed(self):
        ref = self.reserve()
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref, {'verdict': 'development_started'})
        lifecycle.record_identity(self.root, ref, {
            'ok': True, 'result': {'status': 'verified', 'poolId': 'other'}})
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'Unconfirmed')
        self.assertEqual(attempt['failure']['code'], 'identity_mismatch')
        self.assertIn('pool', attempt['failure']['detail'])

    FULL_IDENTITY = {'candidateId': 'pi:default', 'agent': 'pi', 'profile': 'default',
                     'modelId': 'model', 'poolId': 'pool'}

    def explicit_starting(self, identity):
        ref = self.reserve(explicit=True)
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref,
                                  {'verdict': 'development_started'})
        lifecycle.record_identity(self.root, ref,
                                  {'ok': True, 'result': {'status': 'verified',
                                                          **identity}})
        return self.attempt(ref)

    def test_explicit_candidate_verified_identity_runs(self):
        attempt = self.explicit_starting(dict(self.FULL_IDENTITY))
        self.assertEqual(attempt['state'], 'Running')

    def test_explicit_candidate_missing_model_id_is_unconfirmed(self):
        identity = dict(self.FULL_IDENTITY)
        identity.pop('modelId')
        attempt = self.explicit_starting(identity)
        self.assertEqual(attempt['state'], 'Unconfirmed')
        self.assertEqual(attempt['failure']['code'], 'identity_mismatch')
        self.assertIn('modelId', attempt['failure']['detail'])

    def test_explicit_candidate_missing_profile_is_unconfirmed(self):
        identity = dict(self.FULL_IDENTITY)
        identity.pop('profile')
        attempt = self.explicit_starting(identity)
        self.assertEqual(attempt['state'], 'Unconfirmed')
        self.assertEqual(attempt['failure']['code'], 'identity_mismatch')
        self.assertIn('profile', attempt['failure']['detail'])

    def test_explicit_candidate_missing_pool_is_unconfirmed(self):
        identity = dict(self.FULL_IDENTITY)
        identity.pop('poolId')
        attempt = self.explicit_starting(identity)
        self.assertEqual(attempt['state'], 'Unconfirmed')
        self.assertEqual(attempt['failure']['code'], 'identity_mismatch')
        self.assertIn('poolId', attempt['failure']['detail'])

    def test_explicit_candidate_rejects_a_different_profile(self):
        identity = {**self.FULL_IDENTITY, 'profile': 'other'}
        attempt = self.explicit_starting(identity)
        self.assertEqual(attempt['state'], 'Unconfirmed')
        self.assertEqual(attempt['failure']['code'], 'identity_mismatch')
        self.assertIn('profile', attempt['failure']['detail'])

    def test_launch_unconfirmed_is_recorded_before_the_caller_reports(self):
        ref = self.reserve()
        lifecycle.starting(self.root, ref)
        self.assertEqual(lifecycle.record_delivery(self.root, ref, {
            'verdict': 'launch_unconfirmed',
            'evidence': {'reason': 'no-turn-observed'}})['state'], 'Unconfirmed')
        attempt = self.attempt(ref)
        self.assertEqual(attempt['failure']['code'], 'launch_unconfirmed')
        self.assertEqual(attempt['delivery']['reason'], 'no-turn-observed')

    def test_cross_window_reset_never_becomes_cost(self):
        ref = self.running()
        lifecycle.record_snapshot(self.root, ref, 'closing', snapshot(
            window(used=10, minutes=300, resets=2_000_000, observed=1_500_000)))
        attempt = self.attempt(ref)
        self.assertEqual(attempt['quota']['comparison']['status'], 'reset')
        self.assertIsNone(attempt['quota']['comparison']['taskCost']['value'])
        self.assertIsNone(attempt['completion']['merged'])

    def test_multiple_attempts_have_one_active_claim(self):
        first = self.running('attempt-1')
        self.unconfirmed(first)
        self.cancelled(first, allow_auto_retry=True)
        second = self.reserve('attempt-2')
        self.assertEqual(self.attempt(second)['state'], 'Reserved')
        with self.assertRaisesRegex(lifecycle.LifecycleError, 'claim_held'):
            self.reserve('attempt-3')
        attempts = lifecycle.read_attempts(self.root, first['taskKey'])
        self.assertEqual([row['attemptId'] for row in attempts],
                         ['attempt-1', 'attempt-2'])

    def test_archive_dir_persists_validates_and_defaults_none(self):
        from auto_evolve_fixture import params as make_params
        req = make_params('attempt-with-archive', issue=357)
        ref = lifecycle.attempt_ref(req)
        archive = str(self.root / 'archive' / 'issue-357')
        lifecycle.reserve(self.root, ref, lifecycle.task_record(req),
                          {'origin': 'manual', 'runtimeId': 'rt'},
                          archive_dir=archive)
        attempt = self.attempt(ref)
        self.assertEqual(attempt['archiveDir'], archive)
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        opened = json.loads((task_dir / 'events' / '000001-attempt-opened.json').read_text())
        self.assertEqual(opened['archiveDir'], archive)

        # Default is None when omitted, and legacy events without the key fold to None.
        default_ref = self.reserve('attempt-no-archive')
        self.assertIsNone(self.attempt(default_ref)['archiveDir'])
        legacy_event = {'schemaVersion': 1, 'seq': 1, 'kind': 'attempt-opened',
                        'prev': None, 'attemptId': 'legacy-1', 'at': 1,
                        'origin': 'manual', 'runtimeId': 'rt'}
        folded = lifecycle._fold(task_dir, [legacy_event], 'legacy-1')
        self.assertIsNone(folded['archiveDir'])

        # Non-absolute or blank archive_dir is rejected before any ledger mutation.
        bad_req = make_params('attempt-bad-archive', issue=358)
        bad_ref = lifecycle.attempt_ref(bad_req)
        for bad in ('relative/archive', '', '   ', 123):
            with self.subTest(bad=bad), self.assertRaisesRegex(
                    lifecycle.LifecycleError, 'absolute_archive_dir_required'):
                lifecycle.reserve(self.root, bad_ref, lifecycle.task_record(bad_req),
                                  {'origin': 'manual', 'runtimeId': 'rt'},
                                  archive_dir=bad)
        self.assertFalse((self.root / 'ledger' / 'tasks' / bad_ref['taskKey']).exists())


class ManualExplicitLaunchTests(LifecycleCase):
    """A one-shot launch that pinned a model waits for its identity too (issue #358).

    Delivery is recorded before the post-launch identity read, so settling
    Running on delivery alone would leave a later mismatch nothing to correct.
    """

    CANDIDATE = {'candidateId': 'devin:swe-2-flash', 'agent': 'devin',
                 'profile': 'default', 'modelId': 'swe-2-flash-medium',
                 'poolId': 'devin_free_models'}

    def manual_starting(self):
        ref = self.reserve(origin='manual', explicit=True,
                           recommendation=dict(self.CANDIDATE))
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref,
                                  {'verdict': 'development_started'})
        return ref

    def test_delivery_alone_keeps_waiting_for_the_identity(self):
        ref = self.manual_starting()
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'Starting')
        self.assertEqual(attempt['origin'], 'manual')
        self.assertIs(attempt['explicitCandidate'], True)
        lifecycle.record_identity(self.root, ref, {
            'ok': True, 'result': {'status': 'verified', **self.CANDIDATE}})
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'Running')
        self.assertEqual(attempt['identity']['modelId'], 'swe-2-flash-medium')

    def test_identity_mismatch_after_delivery_is_unconfirmed(self):
        ref = self.manual_starting()
        lifecycle.record_identity(self.root, ref, {
            'ok': True, 'result': {'status': 'verified',
                                   **{**self.CANDIDATE, 'poolId': 'devin_code_plan'}}})
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'Unconfirmed')
        self.assertEqual(attempt['failure']['code'], 'identity_mismatch')
        self.assertIn('poolId', attempt['failure']['detail'])
        self.assertEqual(attempt['occupancy']['issueClaim'], 'held')

    def test_manual_launch_without_a_candidate_still_runs_on_delivery(self):
        ref = self.reserve(origin='manual')
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref,
                                  {'verdict': 'development_started'})
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'Running')
        self.assertIsNone(attempt['identity'])


class LegacyIntentStateTests(LifecycleCase):
    """Issue #565: pre-v3 per-issue intent files are read-only evidence."""

    IDENTITY = {'provider': 'github', 'host': 'github.com', 'owner': 'example',
                'repo': 'project'}

    def legacy_intent(self, bound_attempt='attempt-old', issue=123,
                      new_attempt='attempt-new'):
        """Write the legacy per-issue intent binding ``bound_attempt``."""
        bound = params(bound_attempt, issue)
        new = params(new_attempt, issue)
        key = lifecycle.attempt_ref(new)['taskKey']
        path = self.root / (key + '.json')
        path.write_text(json.dumps({'state': 'intent_outcome_unknown',
                                    'params': bound}))
        return new

    def scheduler_attempt(self, attempt_id='attempt-old', *, allow_auto_retry=True,
                          retry_evidence=None, terminal=True):
        """A scheduler row for the same task/attempt the legacy intent binds."""
        store = scheduler.open_store(self.root, clock=lambda: 1000)
        store.authorize(repo='id:repo-test', provider_identity=self.IDENTITY,
                        runtime_id='runtime-test', deadline_at=10_000_000)
        key = lifecycle.task_key('id:repo-test', self.IDENTITY, 123)
        request = {'repo': 'id:repo-test', 'issue': 123, 'attemptId': attempt_id,
                   'providerIdentity': self.IDENTITY, 'runtimeId': 'runtime-test',
                   'poolId': 'pool'}
        store.reserve(attempt_id=attempt_id, request=request, issue=123,
                      task_key=key, pool_id='pool')
        store.start(attempt_id)
        store.record_launch(attempt_id, {
            'status': 'started',
            'worktree': {'id': 'wt-' + attempt_id,
                         'agentTerminalHandle': 'term-' + attempt_id}})
        store.settle(attempt_id, 'Unconfirmed', reason='lost_receipt')
        store.settle(attempt_id, 'Reconciling')
        if terminal:
            store.settle(attempt_id, 'Cancelled', reason='operator_cancel',
                         evidence={'proof': 'audit', **(retry_evidence or {})},
                         termination='exited', allow_auto_retry=allow_auto_retry)
        return store

    def test_absent_and_corrupt_legacy_intent(self):
        self.assertEqual(lifecycle.legacy_intent_state(
            self.root, params('attempt-new'))['state'], 'absent')
        new = self.legacy_intent()
        key = lifecycle.attempt_ref(new)['taskKey']
        (self.root / (key + '.response.json')).write_text('{not json')
        state = lifecycle.legacy_intent_state(self.root, new)
        self.assertEqual((state['state'], state['reason']),
                         ('ambiguous', 'legacy_evidence_corrupt'))

    def test_never_sent_ledger_attempt_is_retryable(self):
        new = self.legacy_intent()
        ref = self.reserve('attempt-old')
        lifecycle.transition(self.root, ref, 'Cancelled', reason='never_sent',
                             termination='never_started',
                             evidence={'proof': 'audit'}, allow_auto_retry=True)
        state = lifecycle.legacy_intent_state(self.root, new)
        self.assertEqual(state['attemptId'], 'attempt-old')
        self.assertIs(state['retryable'], True)
        self.assertIs(state['excluded'], False)

    def test_sent_ledger_attempt_without_scheduler_row_is_reconcile_only(self):
        new = self.legacy_intent()
        ref = self.running('attempt-old')
        self.cancelled(ref, allow_auto_retry=True)
        state = lifecycle.legacy_intent_state(self.root, new)
        self.assertIs(state['retryable'], False)
        self.assertIs(state['excluded'], False)
        self.assertIs(state['dispositionPending'], True)
        self.assertEqual(state['schedulerState'], None)

    def test_scheduler_terminal_with_full_proof_is_retryable(self):
        new = self.legacy_intent()
        ref = self.running('attempt-old')
        self.cancelled(ref, allow_auto_retry=True)
        self.scheduler_attempt(retry_evidence={
            'workspace': {'disposition': 'archived', 'proof': 'wt archived'},
            'process': {'state': 'exited', 'proof': 'handle closed'}})
        state = lifecycle.legacy_intent_state(self.root, new)
        self.assertEqual(state['schedulerState'], 'Cancelled')
        self.assertIs(state['retryable'], True)
        self.assertIs(state['excluded'], False)

    def test_scheduler_terminal_missing_disposition_is_reconcile_only(self):
        new = self.legacy_intent()
        ref = self.running('attempt-old')
        self.cancelled(ref, allow_auto_retry=True)
        self.scheduler_attempt()
        state = lifecycle.legacy_intent_state(self.root, new)
        self.assertIs(state['retryable'], False)
        self.assertIs(state['excluded'], False)
        self.assertIs(state['dispositionPending'], True)

    def test_scheduler_terminal_without_retry_permission_is_excluded(self):
        new = self.legacy_intent()
        ref = self.running('attempt-old')
        self.cancelled(ref, allow_auto_retry=True)
        self.scheduler_attempt(allow_auto_retry=False, retry_evidence={
            'workspace': {'disposition': 'removed', 'proof': 'wt deleted'},
            'process': {'state': 'exited', 'proof': 'handle closed'}})
        state = lifecycle.legacy_intent_state(self.root, new)
        self.assertIs(state['retryable'], False)
        self.assertIs(state['excluded'], True)
        self.assertEqual(state['excludedReason'], 'retry_not_allowed')

    def test_scheduler_live_attempt_is_reconcile_only(self):
        new = self.legacy_intent()
        ref = self.running('attempt-old')
        self.cancelled(ref, allow_auto_retry=True)
        self.scheduler_attempt(terminal=False)
        state = lifecycle.legacy_intent_state(self.root, new)
        self.assertEqual(state['schedulerState'], 'Reconciling')
        self.assertIs(state['retryable'], False)
        self.assertIs(state['excluded'], False)

    def test_manual_takeover_is_excluded(self):
        new = self.legacy_intent()
        ref = self.running('attempt-old')
        self.unconfirmed(ref)
        lifecycle.transition(self.root, ref, 'Reconciling',
                             reason='reconcile_started')
        lifecycle.transition(self.root, ref, 'ManualTakeover',
                             reason='human_takeover')
        state = lifecycle.legacy_intent_state(self.root, new)
        self.assertIs(state['retryable'], False)
        self.assertIs(state['excluded'], True)
        self.assertEqual(state['excludedReason'], 'manual_takeover')


class TaskRecordTests(LifecycleCase):
    """Issue #623: task-level recovery/delivery records are audit facts,
    never attempt transitions."""

    def test_record_contract_dedupe_and_status_exposure(self):
        ref = self.running()
        record = {'recordType': 'reverify', 'sourceAttemptId': 'attempt-1',
                  'headSha': 'a' * 40, 'verdict': 'ready', 'actor': 'op'}
        first = lifecycle.record_task_record(self.root, ref['taskKey'],
                                             record, at=10)
        again = lifecycle.record_task_record(self.root, ref['taskKey'],
                                             dict(record), at=11)
        self.assertFalse(first.get('duplicate'))
        self.assertTrue(again.get('duplicate'))
        # A different fact of the same type is a new record, not a conflict.
        newer = lifecycle.record_task_record(self.root, ref['taskKey'], {
            **record, 'headSha': 'b' * 40}, at=12)
        self.assertFalse(newer.get('duplicate'))
        status = lifecycle.status(self.root, ref['taskKey'])
        self.assertEqual(len(status['records']), 2)
        self.assertEqual(status['records'][0]['recordType'], 'reverify')
        self.assertEqual(status['records'][0]['at'], 10)
        # Records never move the attempt.
        self.assertEqual(self.attempt(ref)['state'], 'Running')

    def test_record_refusals(self):
        ref = self.running()
        for bad, code in (
                ({'recordType': 'bogus', 'x': 1}, 'task_record_type_invalid'),
                ({'recordType': 'reverify', 'at': 5}, 'task_record_at_reserved'),
                ('not-a-dict', 'task_record_invalid')):
            with self.assertRaises(lifecycle.LifecycleError) as caught:
                lifecycle.record_task_record(self.root, ref['taskKey'], bad)
            self.assertEqual(caught.exception.code, code)
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            lifecycle.record_task_record(self.root, 'f' * 64,
                                         {'recordType': 'reverify'})
        self.assertEqual(caught.exception.code, 'task_not_found')


class StatusCacheTests(LifecycleCase):
    """status_cached: unchanged ledgers are folded once per process (#690)."""

    def test_hit_skips_the_ledger_read_and_returns_an_independent_copy(self):
        ref = self.reserve()
        key = ref['taskKey']
        first = lifecycle.status_cached(self.root, key)
        second = lifecycle.status_cached(self.root, key)
        self.assertEqual(first, second)
        self.assertIsNot(first, second)
        second['attempts'].clear()
        self.assertTrue(lifecycle.status_cached(self.root, key)['attempts'])

    def test_ledger_append_invalidates_the_entry(self):
        ref = self.reserve()
        key = ref['taskKey']
        lifecycle.status_cached(self.root, key)
        with mock.patch.object(lifecycle, '_events',
                               wraps=lifecycle._events) as spy:
            lifecycle.status_cached(self.root, key)
            self.assertEqual(spy.call_count, 0)
            lifecycle.record_task_record(self.root, key, {'recordType': 'reverify'})
            appended = spy.call_count
            report = lifecycle.status_cached(self.root, key)
            self.assertEqual(spy.call_count, appended + 1)
        self.assertEqual(report['records'][-1]['recordType'], 'reverify')

    def test_in_place_event_edit_invalidates_the_entry(self):
        ref = self.reserve()
        key = ref['taskKey']
        lifecycle.status_cached(self.root, key)
        task_dir = self.root / 'ledger' / 'tasks' / key
        target = sorted((task_dir / 'events').glob('*.json'))[1]
        raw = target.read_bytes()
        target.write_bytes(raw[:-2] + b'xx')
        with self.assertRaises(lifecycle.LifecycleError):
            lifecycle.status_cached(self.root, key)

    def test_policy_is_part_of_the_cache_key(self):
        ref = self.reserve()
        key = ref['taskKey']
        plain = lifecycle.status_cached(self.root, key)
        custom = lifecycle.status_cached(self.root, key, policy={})
        self.assertEqual(plain, custom)
        self.assertEqual(lifecycle.status(self.root, key, policy={}), custom)


if __name__ == '__main__':
    unittest.main()
