"""Verified historical turn-end evidence (issue #433).

`turn_end_evidence` is the pure verdict behind `terminal.agentTurnEvidence`:
it binds the host's newest hook row to the attempt's recorded live-turn
baseline and answers ended/hold. Every hold reason is a distinct refusal —
none of them may ever read as a settlement.
"""
import unittest

import auto_evolve_completion as completion

AT = 1_700_000_000_000


def row(**overrides):
    evidence = {'handle': 'term', 'paneKey': 'tab:leaf', 'terminalHandle': 'term',
                'worktreeId': 'wt-1', 'agentType': 'codex', 'state': 'done',
                'stateStartedAt': 5_000, 'turnStartedAt': 1_000,
                'receivedAt': 6_000, 'connectionId': None,
                'providerSession': {'key': 'session_id', 'id': 'sess-1'},
                'executionId': 'exec-1', 'prompt': 'fix it'}
    evidence.update(overrides)
    return evidence


BASELINE = {'turnStartedAt': 1_000,
            'providerSession': {'key': 'session_id', 'id': 'sess-1'},
            'executionId': 'exec-1', 'agentType': 'codex',
            'paneKey': 'tab:leaf', 'worktreeId': 'wt-1',
            'terminalHandle': 'term', 'capturedAt': AT - 60_000}


def verdict(evidence, *, baseline=BASELINE, agent='codex', worktree_id='wt-1',
            handle='term'):
    return completion.turn_end_evidence(
        evidence, agent=agent, worktree_id=worktree_id, handle=handle,
        baseline=baseline, at=AT)


class TurnEndEvidenceTests(unittest.TestCase):
    def test_done_matching_baseline_ends(self):
        result = verdict(row())
        self.assertTrue(result['ended'])
        self.assertIsNone(result['reason'])
        self.assertEqual(result['endedAt'], 5_000)
        self.assertEqual(result['turnStartedAt'], 1_000)
        self.assertFalse(result['interrupted'])

    def test_interrupted_done_still_ends(self):
        result = verdict(row(interrupted=True))
        self.assertTrue(result['ended'])
        self.assertTrue(result['interrupted'])

    def test_live_rows_report_baseline_and_hold(self):
        for state, reason in (('working', 'turn_running'),
                              ('blocked', 'permission_wait'),
                              ('waiting', 'permission_wait')):
            with self.subTest(state=state):
                result = verdict(row(state=state, stateStartedAt=1_100,
                                     receivedAt=1_200))
                self.assertFalse(result['ended'])
                self.assertEqual(result['reason'], reason)
                self.assertEqual(result['baseline']['turnStartedAt'], 1_000)
                self.assertEqual(result['baseline']['providerSession']['id'], 'sess-1')
                self.assertEqual(result['baseline']['executionId'], 'exec-1')

    def test_newer_live_turn_is_not_the_baseline_turn(self):
        result = verdict(row(state='working', turnStartedAt=2_000,
                             stateStartedAt=2_100, receivedAt=2_200))
        self.assertFalse(result['ended'])
        self.assertEqual(result['reason'], 'newer_turn')
        self.assertNotIn('baseline', result)

    def test_done_of_a_newer_turn_holds(self):
        result = verdict(row(turnStartedAt=2_000))
        self.assertFalse(result['ended'])
        self.assertEqual(result['reason'], 'turn_mismatch')

    def test_done_without_baseline_holds(self):
        for baseline in (None, {}, {'turnStartedAt': 'soon'}):
            with self.subTest(baseline=baseline):
                result = verdict(row(), baseline=baseline)
                self.assertFalse(result['ended'])
                self.assertEqual(result['reason'], 'turn_unbound')

    def test_done_without_turn_clock_holds(self):
        result = verdict(row(turnStartedAt=None))
        self.assertFalse(result['ended'])
        self.assertEqual(result['reason'], 'turn_unbound')

    def test_session_boundary_is_not_a_turn_end(self):
        result = verdict(row(sessionBoundary=True))
        self.assertFalse(result['ended'])
        self.assertEqual(result['reason'], 'session_boundary')

    def test_provider_session_mismatch_holds(self):
        result = verdict(row(providerSession={'key': 'session_id', 'id': 'sess-2'}))
        self.assertFalse(result['ended'])
        self.assertEqual(result['reason'], 'session_mismatch')

    def test_provider_session_appearing_late_still_binds_by_turn(self):
        # The baseline row carried no session id; the done row gaining one is
        # late metadata, not a different session — the turn clock still binds.
        baseline = {**BASELINE, 'providerSession': None}
        result = verdict(row(), baseline=baseline)
        self.assertTrue(result['ended'])

    def test_process_incarnation_mismatch_holds(self):
        result = verdict(row(executionId='exec-2'))
        self.assertFalse(result['ended'])
        self.assertEqual(result['reason'], 'process_mismatch')

    def test_remote_and_restored_rows_are_unusable(self):
        for overrides, reason in (
                ({'connectionId': 'ssh-1'}, 'remote_row'),
                ({'restoredUnconfirmed': True}, 'unusable_row'),
                ({'providerSessionOnly': True}, 'unusable_row'),
                ({'state': 'exploded'}, 'unusable_row')):
            with self.subTest(overrides=overrides):
                result = verdict(row(**overrides))
                self.assertFalse(result['ended'])
                self.assertEqual(result['reason'], reason)

    def test_identity_binding_holds(self):
        cases = [
            ({'agentType': None}, {}, 'agent_unverifiable'),
            ({'agentType': 'claude'}, {}, 'agent_mismatch'),
            ({'worktreeId': None}, {}, 'worktree_unbound'),
            ({'worktreeId': 'wt-2'}, {}, 'worktree_mismatch'),
            ({'terminalHandle': 'term-2'}, {}, 'terminal_mismatch'),
            ({}, {'worktree_id': 'wt-2'}, 'worktree_mismatch'),
            ({}, {'handle': 'term-2'}, None),
        ]
        for overrides, kwargs, reason in cases:
            with self.subTest(overrides=overrides, kwargs=kwargs):
                result = verdict(row(**overrides), **kwargs)
                self.assertFalse(result['ended'])
                if reason:
                    self.assertEqual(result['reason'], reason)

    def test_missing_worktree_context_is_unbound(self):
        result = verdict(row(), worktree_id=None)
        self.assertFalse(result['ended'])
        self.assertEqual(result['reason'], 'worktree_unbound')

    def test_incomplete_event_chain_holds(self):
        for overrides in ({'receivedAt': 4_000},          # received < stateStarted
                          {'turnStartedAt': 7_000},        # turn after receipt
                          {'stateStartedAt': 'soon'},
                          {'receivedAt': None}):
            with self.subTest(overrides=overrides):
                result = verdict(row(**overrides))
                self.assertFalse(result['ended'])
                self.assertEqual(result['reason'], 'chain_incomplete')

    def test_turn_clock_missing_on_live_row(self):
        result = verdict(row(state='working', turnStartedAt=None,
                             stateStartedAt=1_100, receivedAt=1_200))
        self.assertFalse(result['ended'])
        self.assertEqual(result['reason'], 'turn_clock_missing')

    def test_missing_row_is_no_record(self):
        for evidence in (None, 'done', 42):
            with self.subTest(evidence=evidence):
                result = verdict(evidence)
                self.assertFalse(result['ended'])
                self.assertEqual(result['reason'], 'no_hook_record')

    def test_optional_agent_check_weakened_only_when_unset(self):
        # No requested agent -> the row's own agentType is the only identity;
        # worktree/session/turn bindings still apply.
        result = verdict(row(agentType='other'), agent=None)
        self.assertTrue(result['ended'])


if __name__ == '__main__':
    unittest.main()
