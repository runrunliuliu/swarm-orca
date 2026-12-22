"""The offline replay's claim, pinned: both strategies settle identically.

Issue #338's acceptance asks for an offline event replay comparing scheduled
queries with event waiting across fast/slow tasks, settled-before-wait,
mid-run questions, heartbeats, timeouts, lost notifications, duplicate
delivery, reconnects and missing event capability - with no missed handling,
no duplicate side effects and no wrong settlement. These tests run that
replay and assert the invariants per scenario, plus the cost direction the
issue cares about (event waits must not cost more observes than polling).
"""

import unittest

import supervised_wait_replay as replay


class ReplayInvariantTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.report = replay.run_all()
        cls.by_name = {s['scenario']: s for s in cls.report['scenarios']}

    def test_every_scenario_holds_every_invariant(self):
        self.assertTrue(self.report['all_invariants_hold'])
        for name, scenario in self.by_name.items():
            self.assertTrue(scenario['invariants_hold'], name)

    def test_event_strategy_never_costs_more_observes(self):
        for name, scenario in self.by_name.items():
            event_observes = scenario['event']['ledger']['observes']
            poll_observes = scenario['poll']['ledger']['observes']
            self.assertLessEqual(event_observes, poll_observes, name)

    def test_heartbeats_are_delivered_without_settling(self):
        scenario = self.by_name['necessary_heartbeats']
        event = scenario['event']
        self.assertEqual(event['settlement'], 'complete')
        # Six heartbeats plus start/done all handled exactly once. The event
        # strategy sees each row twice (wake payload + cumulative observe) and
        # suppresses the second delivery - that is the dedup working, not loss.
        self.assertEqual(event['handled_count'], 8)
        self.assertGreaterEqual(event['ledger']['duplicates_suppressed'], 8)
        self.assertEqual(scenario['poll']['ledger']['duplicates_suppressed'], 0)

    def test_question_during_execution_settles_as_question(self):
        scenario = self.by_name['question_during_execution']
        for side in ('poll', 'event'):
            self.assertEqual(scenario[side]['outcome'], 'settled')
            self.assertEqual(scenario[side]['settlement'], 'question')

    def test_deadline_timeout_is_not_completion(self):
        scenario = self.by_name['deadline_timeout']
        for side in ('poll', 'event'):
            self.assertEqual(scenario[side]['outcome'], 'deadline')
            self.assertIsNone(scenario[side]['settlement'])

    def test_lost_notification_recovered_by_bounded_observe(self):
        scenario = self.by_name['lost_notification']
        event = scenario['event']
        self.assertEqual(event['outcome'], 'settled')
        self.assertEqual(event['settlement'], 'complete')
        self.assertIn('silent', str(event['handled_keys']))
        # The silent event's id is 'ev-silent'; handled once despite no wake.
        self.assertTrue(any('ev-silent' in k for k in event['handled_keys']))

    def test_duplicate_delivery_handled_once(self):
        scenario = self.by_name['duplicate_delivery']
        for side in ('poll', 'event'):
            report = scenario[side]
            self.assertEqual(report['settlement'], 'complete')
            self.assertGreaterEqual(report['ledger']['duplicates_suppressed'], 1)
            self.assertEqual(report['handled_count'], 2)

    def test_reconnect_recovers_and_settles(self):
        scenario = self.by_name['reconnect_recovery']
        event = scenario['event']
        self.assertEqual(event['outcome'], 'settled')
        self.assertGreater(event['ledger']['transport_errors'], 0)
        self.assertGreaterEqual(event['ledger']['reconnects'], 1)

    def test_cursor_invalidation_rebaselines_once(self):
        scenario = self.by_name['cursor_invalidation']
        self.assertEqual(scenario['event']['outcome'], 'settled')
        self.assertGreaterEqual(scenario['event']['ledger']['cursor_resets'], 1)

    def test_unsupported_notifications_degrade_with_reason(self):
        scenario = self.by_name['unsupported_notifications']
        event = scenario['event']
        self.assertEqual(event['strategy_effective'], 'poll')
        self.assertTrue(event['degraded'])
        self.assertEqual(event['degraded_reason'], 'no_event_entry')
        self.assertEqual(event['outcome'], 'settled')

    def test_settled_before_wait_costs_zero_waits(self):
        scenario = self.by_name['settled_before_wait']
        self.assertEqual(scenario['event']['ledger']['waits'], 0)
        self.assertEqual(scenario['poll']['ledger']['observes'], 1)

    def test_cost_columns_separate_wait_from_observation(self):
        scenario = self.by_name['slow_task']
        for side in ('poll', 'event'):
            ledger = scenario[side]['ledger']
            # wait_blocked_ms overlaps task time; observe_active_ms is the
            # supervisor's own query cost. They must be separately reported.
            self.assertIn('wait_blocked_ms', ledger)
            self.assertIn('observe_active_ms', ledger)
            self.assertIsNotNone(ledger['tokens'])


class ImpactVerificationTests(unittest.TestCase):
    """The #335 verify_impact contract applied to the replay pair."""

    @classmethod
    def setUpClass(cls):
        cls.verification = replay.run_all()['impact_verification']

    def test_verdict_is_honestly_unverified(self):
        # New analysis/review/maintenance costs are unknown offline, so the
        # contract must never claim net benefit.
        self.assertEqual(self.verification['verdict'], 'unverified')
        self.assertEqual(self.verification['claim'], 'not_verified')
        self.assertEqual(self.verification['reasons'],
                         ['maintenance_or_analysis_cost_unknown'])
        self.assertTrue(all(v == 'unknown' for v in
                            self.verification['newCostStatus'].values()))

    def test_same_task_set_and_pre_registered_primary_metric(self):
        self.assertTrue(self.verification['comparable'])
        self.assertEqual(self.verification['taskKeys']['before'],
                         self.verification['taskKeys']['after'])
        self.assertEqual(self.verification['preregistered']['primaryMetric'],
                         'time')
        self.assertIn('benefitFloorMs',
                      self.verification['preregistered'])

    def test_event_strategy_reduces_tool_calls_and_tokens(self):
        deltas = self.verification['deltas']
        self.assertLess(deltas['toolCalls']['absolute'], 0)
        self.assertLess(deltas['tokens']['absolute'], 0)
        # The primary metric's honest direction is reported, floor assessed -
        # not hidden: a lost notification can make event waiting detect later.
        self.assertIn(self.verification['preregistered']['floorAssessment'],
                      ('met', 'not_met', 'not_evaluable'))

    def test_unmeasured_metrics_stay_unknown(self):
        self.assertEqual(
            self.verification['deltas']['humanSeconds']['relativeStatus'],
            'unknown')


if __name__ == '__main__':
    unittest.main()
