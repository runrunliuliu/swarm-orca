"""#487 before/after efficiency comparison: quantiles, attribution buckets,
fail-closed insufficient_evidence and the JSON/text output contract."""

import json
import os
import tempfile
import unittest

import auto_evolve_efficiency_compare as compare
import auto_evolve_trace as trace


def sess(span_ms, steps=8, clock='epoch_ms', segments=(), first_outcome=None):
    """One normalized session record: span, measured steps, attribution."""
    record = {
        'sessionSpanMs': span_ms,
        'measuredSteps': steps,
        'clockSource': clock,
        'segments': [{'cause': cause, 'durationMs': ms,
                      'clockSource': clock}
                     for cause, ms in segments],
    }
    if first_outcome:
        record['firstOutcome'] = first_outcome
    return record


def side(spans, *, steps=8, clock='epoch_ms', segments=None,
         outcomes=None):
    """A document (list of items); ``segments`` is one shared segment list."""
    segs = segments if segments is not None else [
        ('poll_series', 30_000), ('model_or_unattributed', 20_000)]
    items = [sess(span, steps=steps, clock=clock, segments=segs,
                  first_outcome=outcome)
             for span, outcome in zip(
                 spans, outcomes or [None] * len(spans))]
    return items


class CompareTests(unittest.TestCase):
    def test_normal_comparison_deltas_and_shares(self):
        before = side([100_000, 200_000, 300_000, 400_000],
                      segments=[('poll_series', 30_000),
                                ('delegated_agent_wait', 10_000),
                                ('explicit_sleep_wait', 20_000),
                                ('model_or_unattributed', 40_000)])
        after = side([50_000, 100_000, 150_000, 200_000],
                     segments=[('poll_series', 10_000),
                               ('model_or_unattributed', 30_000)])
        report = compare.compare(before, after, min_samples=2)
        self.assertEqual(report['status'], 'compared')
        self.assertEqual(report['gaps'], [])
        b_span = report['before']['metrics']['sessionSpanMs']
        a_span = report['after']['metrics']['sessionSpanMs']
        self.assertEqual(b_span['p50'], 250_000)
        self.assertEqual(b_span['p90'], 370_000)
        self.assertEqual(a_span['p50'], 125_000)
        self.assertEqual(a_span['p90'], 185_000)
        # poll_series 30k of 100k -> 10k of 40k
        b_share = report['before']['metrics']['attribution']['share']
        a_share = report['after']['metrics']['attribution']['share']
        self.assertAlmostEqual(b_share['poll_series'], 0.3)
        self.assertAlmostEqual(b_share['long_wait'], 0.2)
        self.assertAlmostEqual(a_share['poll_series'], 0.25)
        delta = report['delta']['sessionSpanMs']['p50']
        self.assertEqual(delta['delta'], -125_000)
        self.assertAlmostEqual(delta['deltaPct'], -50.0)
        share_delta = report['delta']['attributionShare']['poll_series']
        self.assertAlmostEqual(share_delta['deltaShare'], -0.05)

    def test_small_samples_are_insufficient_not_zero(self):
        report = compare.compare(side([100_000, 200_000]),
                                 side([50_000, 60_000]), min_samples=3)
        self.assertEqual(report['status'], 'insufficient_evidence')
        for name in ('before', 'after'):
            span = report[name]['metrics']['sessionSpanMs']
            self.assertEqual(span['status'], 'insufficient_evidence')
            self.assertIsNone(span['p50'])
            self.assertEqual(span['samples'], 2)
        self.assertTrue(any(g.startswith('before.sessionSpanMs')
                            for g in report['gaps']))
        self.assertIsNone(report['delta'])

    def test_missing_attribution_fields_fail_closed(self):
        bare = [{'sessionSpanMs': 100_000, 'measuredSteps': 5,
                 'clockSource': 'epoch_ms'} for _ in range(4)]
        report = compare.compare(bare, bare, min_samples=2)
        self.assertEqual(report['status'], 'insufficient_evidence')
        attr = report['before']['metrics']['attribution']
        self.assertEqual(attr['status'], 'insufficient_evidence')
        self.assertEqual(attr['samples'], 0)
        self.assertIsNone(attr['share'])

    def test_incomparable_clock_sources_fail_closed(self):
        before = side([100_000] * 4, clock='host-a')
        after = side([50_000] * 4, clock='host-b')
        report = compare.compare(before, after, min_samples=2)
        self.assertEqual(report['status'], 'insufficient_evidence')
        self.assertFalse(report['clockSourcesComparable'])
        self.assertTrue(any('clock_sources_incomparable' in g
                            for g in report['gaps']))
        # Timed deltas must not be fabricated across incomparable clocks;
        # only clock-independent counts/rates may still delta.
        delta = report['delta'] or {}
        self.assertNotIn('sessionSpanMs', delta)
        self.assertNotIn('attributionShare', delta)
        self.assertIn('measuredSteps', delta)

    def test_mixed_or_missing_clock_roots_are_not_comparable(self):
        mixed = (side([100_000] * 2, clock='epoch_ms')
                 + side([100_000] * 2, clock='monotonic'))
        report = compare.compare(mixed, side([50_000] * 4), min_samples=2)
        self.assertFalse(report['clockSourcesComparable'])
        self.assertEqual(report['status'], 'insufficient_evidence')
        no_clock = [{'sessionSpanMs': 100_000, 'measuredSteps': 5,
                     'segments': []} for _ in range(4)]
        report2 = compare.compare(no_clock, side([50_000] * 4),
                                  min_samples=2)
        self.assertFalse(report2['clockSourcesComparable'])
        self.assertEqual(report2['status'], 'insufficient_evidence')

    def test_attribution_keys_normalize_into_buckets(self):
        # Raw detector causes and the 'long_wait' bucket name must merge into
        # ALL_BUCKETS; shares always sum to 1 over recorded durations.
        attribution = {'long_wait': 5_000, 'explicit_sleep_wait': 3_000,
                       'poll_series': 2_000}
        items = []
        for _ in range(4):
            record = sess(100_000, segments=())
            record.pop('segments')
            record['attribution'] = dict(attribution)
            items.append(record)
        report = compare.compare(items, items, min_samples=2)
        attr = report['before']['metrics']['attribution']
        self.assertEqual(attr['status'], 'ok')
        self.assertEqual(attr['bucketMs']['long_wait'], 32_000)
        self.assertEqual(attr['bucketMs']['poll_series'], 8_000)
        self.assertNotIn('explicit_sleep_wait', attr['bucketMs'])
        self.assertAlmostEqual(sum(attr['share'].values()), 1.0)
        self.assertEqual(report['status'], 'compared')

    def test_multi_clock_session_is_excluded_not_pooled(self):
        record = sess(100_000)
        record['clockSources'] = ['epoch_ms', 'monotonic']
        report = compare.compare([record] * 4, [record] * 4, min_samples=2)
        span = report['before']['metrics']['sessionSpanMs']
        self.assertEqual(span['status'], 'insufficient_evidence')
        self.assertEqual(span['excludedNoClock'], 4)
        self.assertEqual(span['samples'], 0)

    def test_first_acceptance_rate_and_not_provided(self):
        before = side([100_000] * 4,
                      outcomes=['success', 'success', 'recovered',
                                'confirmed_failure'])
        after = side([50_000] * 4,
                     outcomes=['success', 'success', 'success', 'unknown'])
        report = compare.compare(before, after, min_samples=2)
        b_acc = report['before']['metrics']['firstAcceptance']
        a_acc = report['after']['metrics']['firstAcceptance']
        self.assertEqual(b_acc['rate'], 0.75)
        self.assertEqual(a_acc['rate'], 0.75)
        self.assertEqual(report['delta']['firstAcceptanceRate']
                         ['deltaShare'], 0.0)
        bare = side([100_000] * 4)
        report2 = compare.compare(bare, bare, min_samples=2)
        self.assertEqual(report2['before']['metrics']['firstAcceptance']
                         ['status'], 'not_provided')
        # 'not_provided' is optional evidence: it must not fail the report.
        self.assertEqual(report2['status'], 'compared')

    def test_unknown_outcome_label_is_not_accepted_or_zeroed(self):
        items = side([100_000] * 4, outcomes=['bogus_label'] * 4)
        report = compare.compare(items, items, min_samples=2)
        acc = report['before']['metrics']['firstAcceptance']
        self.assertEqual(acc['status'], 'insufficient_evidence')
        self.assertEqual(acc['unrecognizedOutcomes'], 4)
        self.assertIsNone(acc['rate'])
        # Provided-but-unverifiable outcomes are a real gap, not 'compared'.
        self.assertEqual(report['status'], 'insufficient_evidence')
        self.assertTrue(any(g.startswith('before.firstAcceptance')
                            for g in report['gaps']))

    def test_unrecognized_item_raises(self):
        with self.assertRaises(Exception):
            compare.compare([{'foo': 'bar'}], side([1]), min_samples=1)

    def test_text_render_contract(self):
        report = compare.compare(side([100_000] * 4), side([50_000] * 4),
                                 min_samples=2)
        text = compare.render_text(report)
        self.assertIn('status: compared', text)
        self.assertIn('sessionSpanMs p50=', text)
        self.assertIn('attributionShare.poll_series', text)
        self.assertIn('gaps:', compare.render_text(
            compare.compare(side([1]), side([1]), min_samples=3)))


# --- trace-document input: the real analyze + long_session_span pipeline ---

def _span_doc(attempts):
    """Minimal normalized trace carrying session_open/turn/exec intervals."""
    docs = []
    for spec in attempts:
        steps = [{
            'seq': 1, 'at': spec.get('opened_at', 0), 'kind': 'attempt-opened',
            'clockSource': 'epoch_ms', 'missing': [],
            'detail': {'phase': 'session_open',
                       'agent': spec.get('agent', 'agent'),
                       'sessionId': spec.get('session_id'),
                       'parentThreadId': spec.get('parent_thread_id'),
                       'threadSource': spec.get('thread_source')}}]
        seq = 2
        for start, end in spec.get('turns') or []:
            steps.append({'seq': seq, 'at': start, 'kind': 'note',
                          'clockSource': 'epoch_ms', 'missing': [],
                          'detail': {'phase': 'turn',
                                     'durationMs': end - start,
                                     'exec': {'start': start, 'end': end,
                                              'clockSource': 'epoch_ms'}}})
            seq += 1
        for tool in spec.get('tools') or []:
            start, end = tool['exec']
            detail = {'canonicalKind': 'exec_other',
                      'exec': {'start': start, 'end': end,
                               'clockSource': 'epoch_ms'}}
            detail.update(tool.get('detail') or {})
            steps.append({'seq': seq, 'at': start, 'kind': 'tool',
                          'tool': tool.get('tool', 'exec'),
                          'object': tool.get('object'),
                          'clockSource': 'epoch_ms', 'missing': [],
                          'detail': detail})
            seq += 1
        if spec.get('last_at') is not None:
            steps.append({'seq': seq, 'at': spec['last_at'], 'kind': 'note',
                          'clockSource': 'epoch_ms', 'missing': [],
                          'detail': {'phase': 'usage'}})
        docs.append({'attemptId': spec['attempt_id'],
                     'origin': spec.get('agent', 'agent'),
                     'finalState': spec.get('final_state', 'Accepted'),
                     'steps': steps,
                     'humanInterventions': {'count': 0,
                                            'durationSeconds': 0.0,
                                            'source': 'recorded'},
                     'evidenceRefs': []})
    document = {
        'schemaVersion': trace.TRACE_SCHEMA_VERSION,
        'task': {'taskKey': 'e' * 64, 'repo': 'id:repo', 'issue': 487,
                 'baselineSha': 'b' * 40, 'authorizationVersion': 'a1'},
        'evidenceSource': {'kind': 'fixture', 'ref': 'compare-test',
                           'snapshotDigest': 'd' * 64},
        'clock': {'source': 'epoch_ms'},
        'coverage': {'eventCount': 0, 'attemptCount': len(docs),
                     'taskCount': 1,
                     'sources': [{'kind': 'fixture', 'ref': 'compare-test',
                                  'records': len(docs), 'truncated': 0,
                                  'missing': []}],
                     'truncated': False},
        'attempts': docs,
    }
    normalized = trace.normalize_trace(document)
    normalized['outcome'] = trace.classify_trace(normalized)
    return normalized


def _trace(span, *, polls=True):
    tools = []
    if polls:
        tools = [
            {'exec': (1_000, 61_000), 'object': 'cell-1',
             'detail': {'command': 'sleep 60'}},
            {'exec': (62_000, 70_000), 'object': 'cell-1',
             'detail': {'query': True, 'command': 'orca check'}},
            {'exec': (71_000, 131_000), 'object': 'cell-1',
             'detail': {'command': 'sleep 60'}},
        ]
    return _span_doc([{'attempt_id': 'att-%d' % span,
                       'session_id': 'S%d' % span,
                       'turns': [(0, span)], 'tools': tools,
                       'last_at': span}])


class TraceInputTests(unittest.TestCase):
    def test_trace_documents_flow_through_pipeline(self):
        before = [_trace(140_000) for _ in range(3)]
        after = [_trace(70_000, polls=False) for _ in range(3)]
        report = compare.compare(before, after, min_samples=2)
        self.assertEqual(report['status'], 'compared')
        b_span = report['before']['metrics']['sessionSpanMs']
        a_span = report['after']['metrics']['sessionSpanMs']
        self.assertEqual(b_span['p50'], 140_000)
        self.assertEqual(a_span['p50'], 70_000)
        b_attr = report['before']['metrics']['attribution']
        self.assertEqual(b_attr['status'], 'ok')
        # The 130s sleep/check run attributes to poll_series.
        self.assertGreater(b_attr['bucketMs']['poll_series'], 0)
        # Trace outcome: finalState Accepted -> first acceptance 'success'.
        self.assertEqual(report['before']['metrics']['firstAcceptance']
                         ['rate'], 1.0)

    def test_live_row_analysis_only_is_attribution_insufficient(self):
        row = {'analysis': __import__('auto_evolve_efficiency')
               .analyze(_trace(100_000))}
        rows = [row] * 4
        report = compare.compare(rows, rows, min_samples=2)
        self.assertEqual(report['status'], 'insufficient_evidence')
        self.assertEqual(report['before']['metrics']['attribution']
                         ['status'], 'insufficient_evidence')


class CliTests(unittest.TestCase):
    def test_main_json_and_text(self):
        before = side([100_000] * 4)
        after = side([50_000] * 4)
        with tempfile.TemporaryDirectory() as tmp:
            b_path = os.path.join(tmp, 'b.json')
            a_path = os.path.join(tmp, 'a.json')
            with open(b_path, 'w') as handle:
                json.dump(before, handle)
            with open(a_path, 'w') as handle:
                json.dump(after, handle)
            self.assertEqual(compare.main(
                ['--before', b_path, '--after', a_path,
                 '--min-samples', '2', '--format', 'text']), 0)
            self.assertEqual(compare.main(
                ['--before', b_path, '--after', a_path,
                 '--min-samples', '2']), 0)


if __name__ == '__main__':
    unittest.main()
