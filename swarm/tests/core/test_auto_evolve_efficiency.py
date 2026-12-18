"""AE-16 §1 overhead reconstruction: clock-union time, token attribution,
tool counts, retry dedup, unknowns and deterministic replay."""

import copy
import unittest

import auto_evolve_efficiency as efficiency
import auto_evolve_efficiency_replay as replay
import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace


def trace_for(steps, attempts=None, task_extra=None):
    attempts = attempts if attempts is not None else [
        {'attemptId': 'att-1', 'origin': 'agent', 'finalState': 'Accepted',
         'steps': steps,
         'humanInterventions': {'count': 0, 'durationSeconds': 0.0,
                                'source': 'recorded'},
         'evidenceRefs': []}]
    task = {'taskKey': 't' * 64, 'repo': 'id:repo', 'issue': 1,
            'baselineSha': 'b' * 40, 'authorizationVersion': 'a1'}
    task.update(task_extra or {})
    document = {
        'schemaVersion': trace.TRACE_SCHEMA_VERSION,
        'task': task,
        'evidenceSource': {'kind': 'fixture', 'ref': 'test',
                           'snapshotDigest': 'd' * 64},
        'clock': {'source': 'epoch_ms'},
        'coverage': {'eventCount': sum(len(a['steps']) for a in attempts),
                     'attemptCount': len(attempts), 'taskCount': 1,
                     'sources': [{'kind': 'fixture', 'ref': 'test',
                                  'records': 1, 'truncated': 0,
                                  'missing': []}],
                     'truncated': False},
        'attempts': attempts,
    }
    normalized = trace.normalize_trace(document)
    normalized['outcome'] = trace.classify_trace(normalized)
    return normalized


def step(seq, kind, at, **fields):
    value = {'seq': seq, 'at': at, 'kind': kind,
             'clockSource': 'epoch_ms', 'missing': [], 'detail': {}}
    value.update(fields)
    return value


def tool(seq, at, name, **fields):
    detail = fields.pop('detail', {}) or {}
    detail.setdefault('canonicalKind', fields.pop('canonical', 'exec_other'))
    for key in ('exec', 'durationMs'):
        if key in fields:
            detail[key] = fields.pop(key)
    return step(seq, 'tool', at, tool=name, detail=detail, **fields)


class DeterminismTests(unittest.TestCase):
    def test_same_input_same_report(self):
        document = replay.fixture_dataset()[0]['trace']
        first = efficiency.analyze(document)
        second = efficiency.analyze(copy.deepcopy(document))
        self.assertEqual(lifecycle.canonical(first), lifecycle.canonical(second))


class TimeUnionTests(unittest.TestCase):
    def test_parallel_overlap_elapsed_vs_cumulative(self):
        # The §1 acceptance case: two parallel 10s steps fully overlapping.
        document = trace_for([
            step(1, 'attempt-opened', 0),
            tool(2, 0, 'test', durationMs=10_000,
                 exec={'start': 0, 'end': 10_000, 'clockSource': 'epoch_ms'}),
            tool(3, 0, 'build', durationMs=10_000,
                 exec={'start': 0, 'end': 10_000, 'clockSource': 'epoch_ms'}),
            step(4, 'transition', 10_000, to='Accepted'),
        ])
        report = efficiency.analyze(document)
        attempt = report['attempts'][0]['dimensions']['time']
        self.assertEqual(attempt['executionUnionMs']['epoch_ms'], 10_000)
        self.assertEqual(attempt['executionCumulativeMs'], 20_000)
        self.assertEqual(attempt['perSource']['epoch_ms']['executionUnionMs'],
                         10_000)

    def test_cross_clock_elapsed_unknown_per_source_kept(self):
        document = trace_for([
            step(1, 'attempt-opened', 1_000, clockSource='epoch_ms'),
            step(2, 'tool', 1_100, tool='wait', clockSource='epoch_ms',
                 detail={'query': True}),
            step(3, 'tool', 50.0, tool='wait', clockSource='monotonic',
                 detail={'query': True}),
            step(4, 'transition', 1_200, to='Accepted',
                 clockSource='epoch_ms'),
        ])
        report = efficiency.analyze(document)
        attempt = report['attempts'][0]['dimensions']['time']
        self.assertIsNone(attempt['elapsedMs'])
        self.assertEqual(sorted(attempt['clockSources']),
                         ['epoch_ms', 'monotonic'])
        self.assertEqual(attempt['incomparableClocks'],
                         ['epoch_ms', 'monotonic'])
        self.assertIn('epoch_ms', attempt['perSource'])
        self.assertIn('monotonic', attempt['perSource'])
        self.assertEqual(report['dimensions']['time']['status'], 'partial')


class RetryAndUsageTests(unittest.TestCase):
    def _attempt(self, attempt_id, token_value, base=0):
        return {'attemptId': attempt_id, 'origin': 'agent',
                'finalState': 'Failed' if 'retry' in attempt_id else 'Accepted',
                'steps': [
                    step(1, 'attempt-opened', base),
                    step(2, 'note', base + 10,
                         tokens={'value': token_value,
                                 'attribution': 'recorded'}),
                    step(3, 'transition', base + 20, to='Accepted'),
                ],
                'humanInterventions': {'count': None, 'durationSeconds': None,
                                       'source': 'unknown'},
                'evidenceRefs': []}

    def test_retry_cost_stays_in_task_and_duplicates_count_once(self):
        attempts = [self._attempt('att-main', 100, base=0),
                    self._attempt('att-retry-1', 50, base=1_000)]
        # att-retry-2 is an exact duplicate report of att-retry-1.
        duplicate = copy.deepcopy(attempts[1])
        duplicate['attemptId'] = 'att-retry-2'
        attempts.append(duplicate)
        report = efficiency.analyze(trace_for([], attempts=attempts))
        self.assertEqual(report['attemptCount'], 2)
        self.assertEqual(report['duplicateReports'], 1)
        totals = report['dimensions']['tokens_cost']['totals']
        self.assertEqual(totals['recorded'], 150)

    def test_missing_usage_stays_unknown(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            step(2, 'note', 10, tokens={'value': None,
                                       'attribution': 'unrecorded'}),
            step(3, 'transition', 20, to='Accepted'),
        ])
        report = efficiency.analyze(document)
        tokens = report['dimensions']['tokens_cost']
        self.assertEqual(tokens['status'], 'unknown')
        self.assertEqual(tokens['totals']['unrecorded'], 0)
        self.assertTrue(all(value == 0 for value in tokens['totals'].values()))

    def test_unattributed_tokens_never_summed_as_recorded(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            step(2, 'note', 10, tokens={'value': 500,
                                       'attribution': 'unattributed'}),
            step(3, 'transition', 20, to='Accepted'),
        ])
        report = efficiency.analyze(document)
        totals = report['dimensions']['tokens_cost']['totals']
        self.assertEqual(totals['unattributed'], 500)
        self.assertEqual(totals['recorded'], 0)
        self.assertEqual(report['dimensions']['tokens_cost']['status'],
                         'unknown')


class DimensionSeparationTests(unittest.TestCase):
    def test_observed_and_inferred_stay_separate(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            step(2, 'transition', 10, to='Running'),
            step(3, 'transition', 20, to='Validating'),
            step(4, 'transition', 30, to='ReadyForReview'),
            step(5, 'transition', 40, to='Accepted'),
        ])
        report = efficiency.analyze(document)
        attempt = report['attempts'][0]['dimensions']
        self.assertEqual(attempt['decisions']['observed']['transitions'], 4)
        self.assertIn('inferred', attempt['decisions'])
        self.assertEqual(attempt['collaboration']['status'], 'unknown')
        self.assertEqual(attempt['human']['status'], 'observed')


if __name__ == '__main__':
    unittest.main()
