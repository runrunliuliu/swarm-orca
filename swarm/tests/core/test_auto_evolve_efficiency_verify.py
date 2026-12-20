"""AE-16 §4 before/after verification: comparable sets, quality gate,
absolute/relative deltas, zero denominators and unknown costs."""

import unittest

import auto_evolve_efficiency_verify as verify

POLICY = {'primaryMetric': 'time', 'unit': 'seconds', 'floor': 1}


def side(tasks, group=None, basis='measured'):
    return {'comparableGroup': group, 'basis': basis, 'tasks': tasks}


def task(key, metrics, quality=None, comparable=True):
    quality = quality or {'acceptancePassed': True, 'fixedTestsPassed': True,
                          'firstPass': True, 'reworkCount': 0,
                          'regressionCount': 0}
    return {'taskKey': key, 'metrics': metrics, 'quality': quality,
            'comparable': comparable}


FULL_METRICS = {'endToEndMs': 60_000, 'tokens': 10_000, 'toolCalls': 40,
                'humanSeconds': 300}


class DeltaTests(unittest.TestCase):
    def test_absolute_and_relative_change(self):
        before = side([task('t1', dict(FULL_METRICS))])
        after_metrics = dict(FULL_METRICS, endToEndMs=30_000, toolCalls=20)
        after = side([task('t1', after_metrics)])
        result = verify.verify_impact(before, after, policy=POLICY,
                                      new_costs={'analysis': {'value': 1},
                                                 'review': {'value': 1},
                                                 'maintenance': {'value': 1}})
        delta = result['deltas']['endToEndMs']
        self.assertEqual(delta['absolute'], -30_000)
        self.assertEqual(delta['relative'], -0.5)
        self.assertEqual(result['deltas']['toolCalls']['relative'], -0.5)
        self.assertEqual(result['verdict'], 'verified')
        self.assertEqual(result['claim'], 'net_benefit_verified')

    def test_zero_denominator_ratio_not_computable(self):
        before = side([task('t1', dict(FULL_METRICS, endToEndMs=0))])
        after = side([task('t1', dict(FULL_METRICS, endToEndMs=0))])
        result = verify.verify_impact(before, after, policy=POLICY,
                                      new_costs={'analysis': {'value': 1},
                                                 'review': {'value': 1},
                                                 'maintenance': {'value': 1}})
        self.assertEqual(result['deltas']['endToEndMs']['relativeStatus'],
                         'not_computable')
        self.assertEqual(result['verdict'], 'unverified')
        self.assertIn('no_measurable_improvement', result['reasons'])


class QualityGateTests(unittest.TestCase):
    def _pair(self, after_quality):
        before = side([task('t1', dict(FULL_METRICS))])
        after = side([task('t1', dict(FULL_METRICS, endToEndMs=30_000),
                           quality=after_quality)])
        return verify.verify_impact(before, after, policy=POLICY,
                                    new_costs={'analysis': {'value': 1},
                                               'review': {'value': 1},
                                               'maintenance': {'value': 1}})

    def test_faster_but_quality_regressed_fails(self):
        # The §4 counterexample: time halves but rework increases → fail.
        quality = {'acceptancePassed': True, 'fixedTestsPassed': True,
                   'firstPass': True, 'reworkCount': 2, 'regressionCount': 0}
        result = self._pair(quality)
        self.assertEqual(result['verdict'], 'quality_failed')
        flags = [f['flag'] for f in result['quality']['failures']]
        self.assertIn('reworkCount', flags)

    def test_first_pass_rate_drop_fails(self):
        before = side([task('t1', dict(FULL_METRICS)),
                       task('t2', dict(FULL_METRICS))])
        after = side([task('t1', dict(FULL_METRICS, endToEndMs=30_000),
                           quality={'acceptancePassed': True,
                                    'fixedTestsPassed': True,
                                    'firstPass': True, 'reworkCount': 0,
                                    'regressionCount': 0}),
                      task('t2', dict(FULL_METRICS, endToEndMs=30_000),
                           quality={'acceptancePassed': True,
                                    'fixedTestsPassed': True,
                                    'firstPass': False, 'reworkCount': 1,
                                    'regressionCount': 0})])
        result = verify.verify_impact(before, after, policy=POLICY,
                                      new_costs={'analysis': {'value': 1},
                                                 'review': {'value': 1},
                                                 'maintenance': {'value': 1}})
        self.assertEqual(result['verdict'], 'quality_failed')
        self.assertIn('first_pass_rate',
                      [f['flag'] for f in result['quality']['failures']])

    def test_missing_quality_evidence_is_unverified_not_failed(self):
        quality = {'acceptancePassed': None, 'fixedTestsPassed': True,
                   'firstPass': True, 'reworkCount': 0, 'regressionCount': 0}
        result = self._pair(quality)
        self.assertEqual(result['verdict'], 'unverified')
        self.assertIn('quality_evidence_incomplete', result['reasons'])


    def test_missing_first_pass_evidence_is_unverified_not_failed(self):
        quality = {'acceptancePassed': True, 'fixedTestsPassed': True,
                   'firstPass': None, 'reworkCount': 0, 'regressionCount': 0}
        result = self._pair(quality)
        self.assertEqual(result['verdict'], 'unverified')
        self.assertIn('quality_evidence_incomplete', result['reasons'])
        self.assertIn('firstPass',
                      [u.get('flag') for u in result['quality']['unknowns']])
        self.assertEqual(result['quality']['firstPassRate']['status'],
                         'unknown')


class MissingPrimaryMetricTests(unittest.TestCase):
    COSTS = {'analysis': {'value': 1}, 'review': {'value': 1},
             'maintenance': {'value': 1}}

    def test_missing_primary_metric_delta_is_unverified(self):
        before = side([task('t1', dict(FULL_METRICS)),
                       task('t2', dict(FULL_METRICS, endToEndMs=None))])
        after = side([task('t1', dict(FULL_METRICS)),
                      task('t2', dict(FULL_METRICS, tokens=5_000))])
        result = verify.verify_impact(before, after, policy=POLICY,
                                      new_costs=self.COSTS)
        self.assertEqual(result['verdict'], 'unverified')
        self.assertIn('primary_metric_unmeasured', result['reasons'])
        delta = result['deltas']['endToEndMs']
        self.assertIsNone(delta['before'])
        self.assertEqual(delta['after'], 120_000)

    def test_amount_primary_metric_is_unverified(self):
        before = side([task('t1', dict(FULL_METRICS))])
        after = side([task('t1', dict(FULL_METRICS, endToEndMs=30_000))])
        result = verify.verify_impact(
            before, after, policy=dict(POLICY, primaryMetric='amount'),
            new_costs=self.COSTS)
        self.assertEqual(result['verdict'], 'unverified')
        self.assertIn('primary_metric_unmeasured', result['reasons'])


class CostAndComparabilityTests(unittest.TestCase):
    def test_missing_maintenance_cost_never_claims_verified(self):
        before = side([task('t1', dict(FULL_METRICS))])
        after = side([task('t1', dict(FULL_METRICS, endToEndMs=30_000))])
        result = verify.verify_impact(before, after, policy=POLICY,
                                      new_costs={'analysis': {'value': 1},
                                                 'review': {'value': 1},
                                                 'maintenance': 'unknown'})
        self.assertEqual(result['verdict'], 'unverified')
        self.assertEqual(result['newCostStatus']['maintenance'], 'unknown')
        self.assertEqual(result['claim'], 'not_verified')

    def test_different_task_sets_need_declared_group(self):
        before = side([task('t1', dict(FULL_METRICS))])
        after = side([task('t2', dict(FULL_METRICS, endToEndMs=30_000))])
        result = verify.verify_impact(before, after, policy=POLICY,
                                      new_costs={'analysis': {'value': 1},
                                                 'review': {'value': 1},
                                                 'maintenance': {'value': 1}})
        self.assertFalse(result['comparable'])
        self.assertEqual(result['verdict'], 'unverified')
        grouped = verify.verify_impact(
            side([task('t1', dict(FULL_METRICS))], group='g1'),
            side([task('t2', dict(FULL_METRICS, endToEndMs=30_000))],
                 group='g1'),
            policy=POLICY,
            new_costs={'analysis': {'value': 1}, 'review': {'value': 1},
                       'maintenance': {'value': 1}})
        self.assertTrue(grouped['comparable'])
        self.assertEqual(grouped['verdict'], 'verified')

    def test_estimated_basis_is_labelled(self):
        before = side([task('t1', dict(FULL_METRICS))], basis='estimated')
        after = side([task('t1', dict(FULL_METRICS, endToEndMs=30_000))],
                     basis='measured')
        result = verify.verify_impact(before, after, policy=POLICY,
                                      new_costs={'analysis': {'value': 1},
                                                 'review': {'value': 1},
                                                 'maintenance': {'value': 1}})
        self.assertTrue(result['estimated'])
        self.assertEqual(result['basis']['before'], 'estimated')

    def test_primary_metric_regression_blocks_verified(self):
        before = side([task('t1', dict(FULL_METRICS))])
        after = side([task('t1', dict(FULL_METRICS, endToEndMs=90_000))])
        result = verify.verify_impact(before, after, policy=POLICY,
                                      new_costs={'analysis': {'value': 1},
                                                 'review': {'value': 1},
                                                 'maintenance': {'value': 1}})
        self.assertEqual(result['verdict'], 'unverified')
        self.assertIn('primary_metric_regressed', result['reasons'])


if __name__ == '__main__':
    unittest.main()
