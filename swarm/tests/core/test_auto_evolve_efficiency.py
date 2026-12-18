"""AE-16 §1 overhead reconstruction: clock-union time, token attribution,
tool counts, retry dedup, unknowns and deterministic replay."""

import copy
import json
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


class TimeAttributionTests(unittest.TestCase):
    """P0-1: turn coverage, tool-call coverage and tool wall clock stay
    separate measurements; the #161 bug was a turn union masquerading as
    tool execution time."""

    def test_turn_interval_not_merged_into_tool_union(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            step(2, 'note', 0,
                 detail={'phase': 'turn', 'durationMs': 1_500_000,
                         'exec': {'start': 0, 'end': 1_500_000,
                                  'clockSource': 'epoch_ms'}}),
            tool(3, 1_000_000, 'exec',
                 exec={'start': 1_000_000, 'end': 1_010_000,
                       'clockSource': 'epoch_ms'}),
            step(4, 'transition', 1_500_000, to='Accepted'),
        ])
        attempt = efficiency.analyze(document)['attempts'][0] \
            ['dimensions']['time']
        self.assertEqual(attempt['toolCallUnionMs']['epoch_ms'], 10_000)
        self.assertEqual(attempt['turnUnionMs'], 1_500_000)
        self.assertEqual(attempt['sessionSpanMs'], 1_500_000)
        self.assertEqual(attempt['nonToolSpanMs'], 1_490_000)
        self.assertEqual(attempt['perSource']['epoch_ms']
                         ['toolCallUnionMs'], 10_000)
        self.assertNotIn('model', json.dumps(attempt).lower())

    def test_tool_wall_clock_is_separate_from_call_latency(self):
        # Call issued→returned spans 1,506s; the tool's own wall clock says 46s.
        document = trace_for([
            step(1, 'attempt-opened', 0),
            tool(2, 1_000, 'exec',
                 exec={'start': 1_000, 'end': 1_507_314,
                       'clockSource': 'epoch_ms'},
                 detail={'toolWallMs': 46_000, 'durationMs': 1_506_314}),
            step(3, 'transition', 1_507_314, to='Accepted'),
        ])
        attempt = efficiency.analyze(document)['attempts'][0] \
            ['dimensions']['time']
        self.assertEqual(attempt['toolCallUnionMs']['epoch_ms'], 1_506_314)
        self.assertEqual(attempt['toolExecutionCumulativeMs'], 46_000)
        self.assertEqual(attempt['toolExecutionUnionEstimateMs']['epoch_ms'], 46_000)
        self.assertEqual(attempt['toolCallCumulativeMs'], 1_506_314)

    def test_same_source_different_clock_id_never_merges(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            tool(2, 0, 'exec',
                 exec={'start': 0, 'end': 10_000, 'clockSource': 'epoch_ms',
                       'clockId': 'host-a'}),
            tool(3, 0, 'exec',
                 exec={'start': 0, 'end': 10_000, 'clockSource': 'epoch_ms',
                       'clockId': 'host-b'}),
            step(4, 'transition', 10_000, to='Accepted'),
        ])
        attempt = efficiency.analyze(document)['attempts'][0] \
            ['dimensions']['time']
        self.assertEqual(attempt['toolCallUnionMs'],
                         {'epoch_ms#host-a': 10_000,
                          'epoch_ms#host-b': 10_000})
        self.assertIsNone(attempt['elapsedMs'])
        self.assertIn('epoch_ms#host-a', attempt['clockSources'])
        self.assertIn('epoch_ms#host-b', attempt['clockSources'])


class FailureStatsTests(unittest.TestCase):
    def test_failure_counts_and_consecutive_run(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            tool(2, 0, 'exec', durationMs=100,
                 detail={'outcome': 'failed', 'exitCode': 1,
                         'recordedOutputBytes': 50}),
            tool(3, 100, 'exec', durationMs=200,
                 detail={'outcome': 'failed', 'exitCode': 2,
                         'recordedOutputBytes': 70}),
            tool(4, 300, 'exec', durationMs=50,
                 detail={'outcome': 'ok', 'exitCode': 0}),
            tool(5, 350, 'exec', durationMs=10,
                 detail={'outcome': 'unknown'}),
            step(6, 'transition', 400, to='Accepted'),
        ])
        tools = efficiency.analyze(document)['attempts'][0] \
            ['dimensions']['tools']
        self.assertEqual(tools['failedCalls'], 2)
        self.assertEqual(tools['unknownOutcomeCalls'], 1)
        self.assertEqual(tools['consecutiveFailures'], 2)
        self.assertEqual(tools['failedCallCumulativeMs'], 300)
        self.assertEqual(tools['failedCallOutputBytes'], 120)

    def test_unknown_failure_bytes_stay_none(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            tool(2, 0, 'exec', durationMs=100,
                 detail={'outcome': 'failed', 'exitCode': 1}),
            step(3, 'transition', 100, to='Accepted'),
        ])
        tools = efficiency.analyze(document)['attempts'][0] \
            ['dimensions']['tools']
        self.assertIsNone(tools['failedCallOutputBytes'])


class ObservationCoverageTests(unittest.TestCase):
    def test_field_coverage_and_agent_summary(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            tool(2, 0, 'exec',
                 detail={'recordedOutputBytes': 100, 'outcome': 'ok',
                         'exitCode': 0, 'durationMs': 5,
                         'toolWallMs': 4}),
            tool(3, 5, 'exec'),
            step(4, 'transition', 10, to='Accepted'),
        ])
        report = efficiency.analyze(document)
        coverage = report['observation']['fieldCoverage']
        self.assertEqual(coverage['recordedOutputBytes'],
                         {'known': 1, 'total': 2})
        self.assertEqual(coverage['outcome'], {'known': 1, 'total': 2})
        self.assertEqual(coverage['toolWallMs'], {'known': 1, 'total': 2})
        agent = report['observation']['byAgent']['agent']
        self.assertEqual(agent['attempts'], 1)
        self.assertEqual(agent['fields']['recordedOutputBytes']['known'], 1)

    def test_unknown_outcome_is_not_known_coverage(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            tool(2, 0, 'exec', detail={'outcome': 'ok'}),
            tool(3, 5, 'exec', detail={'outcome': 'unknown'}),
            tool(4, 10, 'exec', detail={'measurementScope': 'inner'}),
            step(5, 'transition', 15, to='Accepted'),
        ])
        report = efficiency.analyze(document)
        coverage = report['observation']['fieldCoverage']
        # 'unknown' is the absence of a verdict, not a measurement.
        self.assertEqual(coverage['outcome'], {'known': 1, 'total': 3})
        # Scope split: the shared-script inner action is its own population —
        # it must not blend into the outer measurable calls' coverage.
        scope = report['observation']['scopeCoverage']['outcome']
        self.assertEqual(scope['call']['total'], 2)
        self.assertEqual(scope['call']['known'], 1)
        self.assertEqual(scope['inner'], {'known': 0, 'total': 1})

    def test_inner_wall_clock_is_cumulative_only(self):
        document = trace_for([
            step(1, 'attempt-opened', 0),
            tool(2, 0, 'exec', durationMs=100,
                 detail={'toolWallMs': 300, 'innerToolWallMs': 227_790}),
            tool(3, 100, 'exec', durationMs=50,
                 detail={'toolWallMs': 200}),
            step(4, 'transition', 150, to='Accepted'),
        ])
        time_dim = efficiency.analyze(document)['attempts'][0] \
            ['dimensions']['time']
        self.assertEqual(time_dim['toolExecutionCumulativeMs'], 500)
        self.assertEqual(time_dim['toolExecutionInnerCumulativeMs'], 227_790)
        # The inner reading is a duration, not an interval — no union is
        # fabricated from it.
        self.assertNotIn('toolExecutionInnerUnionMs', time_dim)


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
