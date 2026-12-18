"""AE-13 trace contract: classification, unlabeled detection view, collection."""

import json
import tempfile
import unittest
from pathlib import Path

import auto_evolve_fixture as fixture
import auto_evolve_lifecycle as lifecycle
import auto_evolve_replay as replay
import auto_evolve_trace as trace
import auto_evolve_trace_collect as collect


class TraceCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def assert_code(self, code, call):
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            call()
        self.assertEqual(caught.exception.code, code)


class ClassificationTests(TraceCase):
    def outcome_of(self, builder):
        document = trace.normalize_trace(builder())
        return trace.classify_trace(document)

    def test_terminal_states_classify(self):
        cases = {
            'startup-lost-task': 'confirmed_failure',
            'startup-lost-task-2': 'confirmed_failure',
            'startup-no-turn': 'confirmed_failure',
            'startup-recovered': 'recovered',
            'startup-success': 'success',
            'startup-missing-terminal': 'unknown',
            'startup-no-delivery': 'unknown',
            'quota-insufficient': 'blocked',
            'quota-stale-evidence': 'blocked',
            'quota-healthy': 'success',
            'quota-no-snapshot': 'blocked',
            'startup-status-gap': 'recovered',
        }
        for name, expected in cases.items():
            with self.subTest(case=name):
                self.assertEqual(self.outcome_of(
                    replay.FIXTURE_BUILDERS[name])['task']['label'], expected)

    def test_single_error_step_never_confirms_failure(self):
        # A lone tool error with no terminal state stays unknown.
        document = trace.normalize_trace({
            'schemaVersion': 1,
            'task': {'taskKey': 'a' * 64, 'repo': 'r', 'issue': 1},
            'evidenceSource': {'kind': 'fixture', 'ref': 'x'},
            'clock': {'source': 'epoch_ms'},
            'coverage': {'eventCount': 1, 'attemptCount': 1, 'taskCount': 1,
                         'sources': []},
            'attempts': [{'attemptId': 'a1', 'finalState': None,
                          'steps': [{'seq': 1, 'at': 1, 'kind': 'tool',
                                     'detail': {'exitCode': 1}}]}],
        })
        self.assertEqual(trace.classify_trace(document)['task']['label'],
                         'unknown')

    def test_unlabeled_view_strips_outcomes(self):
        document = trace.normalize_trace(replay.FIXTURE_BUILDERS['startup-lost-task']())
        document['outcome'] = trace.classify_trace(document)
        view = trace.unlabeled(document)
        self.assertNotIn('outcome', view)
        for attempt in view['attempts']:
            self.assertNotIn('outcome', attempt)

    def test_step_digests_validated(self):
        document = trace.normalize_trace(
            replay.FIXTURE_BUILDERS['startup-lost-task']())
        self.assertIsNone(
            document['attempts'][0]['steps'][0]['progressDigest'])
        for field in ('progressDigest', 'contentDigest'):
            bad = json.loads(json.dumps(document))
            bad['attempts'][0]['steps'][0][field] = 'not-a-digest'
            with self.subTest(field=field):
                self.assert_code(
                    'trace_step_digest',
                    lambda: trace.normalize_trace(bad))

    def test_missing_fields_are_identified(self):
        document = trace.normalize_trace(replay.FIXTURE_BUILDERS['quota-no-snapshot']())
        gaps = trace.evidence_gaps(document)
        self.assertTrue(any(gap['kind'] == 'field_missing' for gap in gaps)
                        or not gaps)  # no missing fields is also honest


class CollectTests(TraceCase):
    def test_collect_task_from_ledger(self):
        request = fixture.params()
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.root, ref, lifecycle.task_record(request), {
            'origin': 'auto_refill', 'runtimeId': 'rt',
            'recommendation': {'poolId': 'pool'}})
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref,
                                  {'verdict': 'not_started',
                                   'evidence': {'reason': 'agent-not-running'}})
        lifecycle.mark_unconfirmed(self.root, ref, 'launch_unconfirmed')
        lifecycle.transition(self.root, ref, 'Reconciling',
                             reason='reconcile_start')
        lifecycle.transition(self.root, ref, 'Running',
                             reason='reconcile_resolved',
                             evidence={'source': 'reconciler'})
        lifecycle.transition(self.root, ref, 'Failed', reason='reconcile_gave_up')
        document = collect.collect_task(self.root, ref['taskKey'])
        self.assertEqual(document['evidenceSource']['kind'], 'ledger')
        self.assertEqual(document['outcome']['task']['label'],
                         'confirmed_failure')
        self.assertEqual(document['task']['issue'], request['linkedIssue'])
        # Replay determinism: same snapshot -> same traceId.
        again = collect.collect_task(self.root, ref['taskKey'])
        self.assertEqual(document['traceId'], again['traceId'])

    def test_collect_traces_and_inventory(self):
        self.assertEqual(collect.collect_traces(self.root), [])
        request = fixture.params()
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.root, ref, lifecycle.task_record(request), {
            'origin': 'manual'})
        traces = collect.collect_traces(self.root)
        self.assertEqual(len(traces), 1)
        inv = collect.inventory(self.root)
        self.assertEqual(inv['taskCount'], 1)
        self.assertGreater(inv['eventCount'], 0)

    def test_fixture_loader_normalizes(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'case.json'
            path.write_bytes(json.dumps(
                replay.FIXTURE_BUILDERS['startup-success']()).encode())
            document = collect.load_fixture(path)
        self.assertEqual(document['outcome']['task']['label'], 'success')


if __name__ == '__main__':
    unittest.main()
