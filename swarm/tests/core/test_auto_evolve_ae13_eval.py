"""AE-13 stage-4 evaluation: holdout split by task, quality metrics with
denominators, recurrence window and the promotion gate."""

import unittest

import auto_evolve_ae13_eval as evaluate
import auto_evolve_lifecycle as lifecycle


def row(task, outcome, detector='startup_delivery', hit=False, review=None):
    return {'taskKey': task, 'outcome': outcome,
            'detections': {detector: {'status': 'hit' if hit else 'miss'}},
            'review': review or {}}


class SplitTests(unittest.TestCase):
    def test_split_keeps_task_groups_together(self):
        rows = [row('t%d' % i, 'confirmed_failure') for i in range(20)]
        # Retries of one task must never straddle dev/holdout.
        rows.append(row('t0', 'confirmed_failure'))
        split = evaluate.split_holdout(rows, dev_ratio=0.5)
        dev_keys = {r['taskKey'] for r in split['dev']}
        hold_keys = {r['taskKey'] for r in split['holdout']}
        self.assertFalse(dev_keys & hold_keys)
        self.assertEqual(split['devTasks'] + split['holdoutTasks'], 20)

    def test_split_is_deterministic(self):
        rows = [row('task-%d' % i, 'success') for i in range(10)]
        self.assertEqual(evaluate.split_holdout(rows),
                         evaluate.split_holdout(rows))


class MetricTests(unittest.TestCase):
    def test_precision_recall_pending_and_empty_denominators(self):
        rows = [
            row('f1', 'confirmed_failure', hit=True),
            row('f2', 'confirmed_failure', hit=True),
            row('f3', 'confirmed_failure', hit=False),
            row('s1', 'success', hit=True),       # definitive non-failure hit
            row('u1', 'unknown', hit=True),       # pending, not wrong
        ]
        labels = {r['taskKey']: r['outcome'] for r in rows}
        metrics = evaluate.evaluate(rows, labels,
                                    detector_id='startup_delivery')
        # Definitive hits: f1,f2 (failure) + s1 (success); u1 pending.
        self.assertEqual(metrics['precision']['numerator'], 2)
        self.assertEqual(metrics['precision']['denominator'], 3)
        self.assertEqual(metrics['precision']['pending'], 1)
        self.assertAlmostEqual(metrics['precision']['value'], 2 / 3)
        self.assertEqual(metrics['recall']['numerator'], 2)
        self.assertEqual(metrics['recall']['denominator'], 3)
        # No reviews -> pass/unknown rates have no denominator, value None.
        self.assertIsNone(metrics['rootCausePassRate']['value'])
        self.assertIsNone(metrics['unknownRate']['value'])

    def test_recurrence_window_gate(self):
        fixed = [{'fingerprint': 'fp1'}, {'fingerprint': 'fp2'}]
        hits = [{'fingerprint': 'fp1'}]
        metric = evaluate.recurrence_rate(fixed, hits)
        self.assertEqual(metric['value'], 0.5)
        unknown = evaluate.recurrence_rate(fixed, hits,
                                           window_sufficient=False)
        self.assertIsNone(unknown['value'])
        self.assertEqual(unknown['pending'], 2)

    def test_issue_effectiveness_counts_pending(self):
        metric = evaluate.issue_effectiveness(
            [{'confirmedValid': True}, {'confirmedValid': False},
             {'confirmedValid': None}])
        self.assertEqual(metric['numerator'], 1)
        self.assertEqual(metric['denominator'], 3)
        self.assertEqual(metric['pending'], 1)


class PromotionGateTests(unittest.TestCase):
    def metrics(self, precision):
        return {'precision': {'value': precision}, 'recall': {'value': 1.0},
                'rootCausePassRate': {'value': 1.0},
                'unknownRate': {'value': 0.0}}

    def test_gates_required(self):
        result = evaluate.promotion_gate({}, self.metrics(0.5),
                                         self.metrics(0.5))
        self.assertFalse(result['promotable'])
        self.assertIn('security_review_required', result['reasons'])
        self.assertIn('isolated_validation_required', result['reasons'])

    def test_holdout_regression_blocks(self):
        result = evaluate.promotion_gate(
            {}, self.metrics(0.9), self.metrics(0.4),
            security_review='passed', isolated_validation='passed')
        self.assertFalse(result['promotable'])
        self.assertIn('holdout_regressed:precision', result['reasons'])

    def test_unknown_rate_lower_is_better(self):
        before = self.metrics(0.9)
        after = self.metrics(0.9)
        after['unknownRate'] = {'value': 0.5}
        result = evaluate.promotion_gate(
            {}, before, after,
            security_review='passed', isolated_validation='passed')
        self.assertFalse(result['promotable'])
        self.assertIn('holdout_regressed:unknownRate', result['reasons'])

    def test_full_pass_promotes(self):
        result = evaluate.promotion_gate(
            {}, self.metrics(0.9), self.metrics(0.9),
            security_review='passed', isolated_validation='passed')
        self.assertTrue(result['promotable'])


if __name__ == '__main__':
    unittest.main()
