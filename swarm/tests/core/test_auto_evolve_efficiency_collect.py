"""AE-16 read-only collection: parsed session records and retrospective
facts normalize into the shared trace contract without invented values."""

import tempfile
import unittest
from pathlib import Path

import auto_evolve_efficiency_collect as collect
import auto_evolve_efficiency_detect as detect
import auto_evolve_trace as trace
from session_adapters import parse_agy
from session_fixtures import WORKTREE, iso, write_jsonl


def session(**overrides):
    base = {
        'agent': 'pi', 'contract': 'pi/1', 'session_id': 'sess-1',
        'path': '/fake/transcript.jsonl', 'sha256': 'a' * 64,
        'first_at': '2026-12-01T10:00:00Z',
        'last_at': '2026-12-01T10:10:00Z',
        'turns': [{'index': 1, 'started_at': '2026-12-01T10:00:00Z',
                   'ended_at': '2026-12-01T10:05:00Z', 'duration_s': 300.0,
                   'line': 3}],
        'tool_calls': [
            {'line': 4, 'index': 1, 'kind': 'read', 'name': 'Read',
             'call_id': 'c1', 'command': None,
             'timestamp': '2026-12-01T10:00:10Z',
             'result_at': '2026-12-01T10:00:11Z',
             'exit_code': 0, 'ok': True,
             'read_target': {'path': 'src/x.py', 'start': 1, 'end': 40,
                             'source': 'arguments'},
             'search_terms': [], 'test_scope': None},
            {'line': 5, 'index': 2, 'kind': 'read', 'name': 'Read',
             'call_id': 'c2', 'command': None,
             'timestamp': '2026-12-01T10:01:00Z',
             'result_at': '2026-12-01T10:01:01Z',
             'exit_code': 0, 'ok': True,
             'read_target': {'path': 'src/x.py', 'start': 1, 'end': 40,
                             'source': 'arguments'},
             'search_terms': [], 'test_scope': None},
        ],
        'tool_calls_by_kind': {'read': 2},
        'usage': {'known': True, 'counter_semantics': 'per_response_delta',
                  'total_tokens': 1234, 'input': 1000, 'cached_input': 100,
                  'output': 134, 'reasoning': 0, 'cost_known': True},
        'exit_code_coverage': {'results': 2, 'with_verdict': 2},
        'gaps': [],
    }
    base.update(overrides)
    return base


class SessionCollectionTests(unittest.TestCase):
    def test_session_becomes_attempt_with_verifiable_fields(self):
        document = collect.collect_sessions(
            [session()], task_key='t' * 64, repo='id:repo', issue=7,
            evidence_ref='test-sessions')
        self.assertEqual(document['schemaVersion'], trace.TRACE_SCHEMA_VERSION)
        attempt = document['attempts'][0]
        kinds = [step['kind'] for step in attempt['steps']]
        self.assertIn('attempt-opened', kinds)
        self.assertIn('tool', kinds)
        self.assertIn('note', kinds)
        reads = [s for s in attempt['steps'] if s['kind'] == 'tool']
        self.assertEqual(len(reads), 2)
        self.assertEqual(reads[0]['readScope']['path'], 'src/x.py')
        self.assertEqual(reads[0]['readScope']['selector'], '1-40')
        self.assertEqual(reads[0]['clockSource'], 'epoch_ms')
        # Content digest is not stored by the source: named missing, never 0.
        self.assertIn('contentDigest', reads[0]['missing'])
        # An exit code alone is not progress evidence: without an attributable
        # output digest the progress digest stays unknown.
        self.assertIsNone(reads[0]['progressDigest'])
        self.assertIn('progressDigest', reads[0]['missing'])
        self.assertEqual(reads[0]['detail']['progressBasis'],
                         'recorded_outcome')
        # Session usage lands once, session-scoped, recorded.
        usage_steps = [s for s in attempt['steps']
                       if (s.get('detail') or {}).get('phase') == 'usage']
        self.assertEqual(len(usage_steps), 1)
        self.assertEqual(usage_steps[0]['tokens']['value'], 1234)
        self.assertEqual(usage_steps[0]['tokens']['attribution'], 'recorded')
        self.assertEqual(usage_steps[0]['detail']['tokenScope'], 'session')

    def test_turn_interval_and_tool_duration_recorded(self):
        document = collect.collect_sessions(
            [session()], task_key='t' * 64)
        attempt = document['attempts'][0]
        turn = next(s for s in attempt['steps']
                    if (s.get('detail') or {}).get('phase') == 'turn')
        self.assertEqual(turn['detail']['durationMs'], 300_000)
        self.assertEqual(turn['detail']['exec']['end']
                         - turn['detail']['exec']['start'], 300_000)
        read = next(s for s in attempt['steps']
                    if s['kind'] == 'tool')
        self.assertEqual(read['detail']['durationMs'], 1_000)

    def test_transcript_gaps_mark_writes_uncovered(self):
        document = collect.collect_sessions(
            [session(gaps=[{'kind': 'malformed_line', 'line': 9}])],
            task_key='t' * 64)
        reads = [s for s in document['attempts'][0]['steps']
                 if s['kind'] == 'tool']
        self.assertFalse(reads[0]['writes']['covered'])
        # Two identical reads without content digest → pending, not hit.
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'pending_verification')

    def test_paired_output_digest_feeds_content_and_progress(self):
        digest = 'd' * 64
        calls = [dict(call, output_digest=digest)
                 for call in session()['tool_calls']]
        document = collect.collect_sessions(
            [session(tool_calls=calls)], task_key='t' * 64)
        reads = [s for s in document['attempts'][0]['steps']
                 if s['kind'] == 'tool']
        self.assertEqual(reads[0]['contentDigest'], digest)
        self.assertEqual(reads[1]['contentDigest'], digest)
        self.assertIsNotNone(reads[0]['progressDigest'])
        self.assertNotIn('contentDigest', reads[0]['missing'])
        self.assertNotIn('progressDigest', reads[0]['missing'])
        self.assertEqual(reads[0]['detail']['progressBasis'],
                         'recorded_output')
        # Two identical reads, same digest, no write → verified duplicate.
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'hit')

    def test_agy_full_results_make_matching_reads_a_verified_duplicate(self):
        compact = [{'type': 'USER_INPUT', 'step_index': 0, 'created_at': iso(1000)}]
        full = compact.copy()
        for index in (1, 3):
            planner = {'type': 'PLANNER_RESPONSE', 'step_index': index, 'created_at': iso(1010 + index),
                       'tool_calls': [{'name': 'read_file',
                                       'args': {'Path': 'src/x.py', 'start_line': 1, 'end_line': 3}}]}
            result = {'type': 'GENERIC', 'step_index': index + 1,
                      'created_at': iso(1011 + index), 'status': 'DONE', 'exit_code': 0}
            compact.extend((planner, dict(result, content=f'preview {index}')))
            full.extend((planner, dict(result, content='same file contents')))
        with tempfile.TemporaryDirectory() as directory:
            logs = Path(directory) / 'brain' / 'conv-1' / '.system_generated' / 'logs'
            path = write_jsonl(logs / 'transcript.jsonl', compact)
            write_jsonl(logs / 'transcript_full.jsonl', full)
            parsed = parse_agy(str(path), workspace=WORKTREE)
        document = collect.collect_sessions([parsed], task_key='t' * 64)
        reads = [step for step in document['attempts'][0]['steps'] if step['kind'] == 'tool']
        self.assertEqual([read['contentDigest'] for read in reads],
                         [call['output_digest'] for call in parsed['tool_calls']])
        self.assertEqual(detect.detect('duplicate_read', document)['status'], 'hit')

    def test_shared_output_call_keeps_digests_unknown(self):
        calls = [dict(call, shared_output=True, output_digest=None,
                      exit_code=None, ok=None, result_at=None)
                 for call in session()['tool_calls']]
        document = collect.collect_sessions(
            [session(tool_calls=calls)], task_key='t' * 64)
        reads = [s for s in document['attempts'][0]['steps']
                 if s['kind'] == 'tool']
        self.assertTrue(all(s['detail']['sharedOutput'] for s in reads))
        self.assertTrue(all(s['contentDigest'] is None for s in reads))
        self.assertTrue(all(s['progressDigest'] is None for s in reads))
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'pending_verification')

    def test_poll_object_backfills_step_object(self):
        calls = [dict(session()['tool_calls'][0], kind='exec_other',
                      name='wait', command=None, read_target=None,
                      poll_object='cell-9', output_digest='e' * 64)]
        document = collect.collect_sessions(
            [session(tool_calls=calls)], task_key='t' * 64)
        step = next(s for s in document['attempts'][0]['steps']
                    if s['kind'] == 'tool')
        self.assertEqual(step['object'], 'cell-9')
        self.assertTrue(step['detail']['query'])
        self.assertIsNotNone(step['progressDigest'])

    def test_usage_unknown_when_not_recorded(self):
        document = collect.collect_sessions(
            [session(usage={'known': False, 'total_tokens': None})],
            task_key='t' * 64)
        usage_step = next(s for s in document['attempts'][0]['steps']
                          if (s.get('detail') or {}).get('phase') == 'usage')
        self.assertIsNone(usage_step['tokens']['value'])
        self.assertEqual(usage_step['tokens']['attribution'], 'unrecorded')

    def test_iso_parsing_and_missing_times(self):
        self.assertEqual(collect.iso_to_ms('2026-12-01T10:00:00Z'),
                         1796119200000)
        self.assertIsNone(collect.iso_to_ms('not-a-date'))
        self.assertIsNone(collect.iso_to_ms(None))
        document = collect.collect_sessions(
            [session(first_at=None, last_at=None,
                     tool_calls=[], turns=[])], task_key='t' * 64)
        opened = document['attempts'][0]['steps'][0]
        self.assertIn('at', opened['missing'])
        self.assertEqual(opened['clockSource'], 'unknown')


class FactsCollectionTests(unittest.TestCase):
    def facts(self):
        return {'schema_version': 1, 'issue': 42,
                'worktree': '/fake/wt',
                'completeness': {'verdict': 'complete', 'gaps': []},
                'summary_metrics': {}, 'token_usage_groups': [],
                'sessions': [{
                    'agent': 'pi', 'contract': 'pi/1', 'session_id': 's1',
                    'path': '/fake/t.jsonl', 'sha256': 'b' * 64,
                    'first_at': '2026-12-01T10:00:00Z',
                    'last_at': '2026-12-01T10:10:00Z',
                    'turns': [{'index': 1,
                               'started_at': '2026-12-01T10:00:00Z',
                               'ended_at': '2026-12-01T10:05:00Z',
                               'duration_s': 300.0}],
                    'tool_calls_by_kind': {'read': 3},
                    'usage': {'known': True, 'counter_semantics': 'x',
                              'total_tokens': 500},
                }],
                'anomaly_pointers': []}

    def test_facts_produce_coarse_trace(self):
        document = collect.collect_facts(self.facts())
        self.assertEqual(document['task']['issue'], 42)
        attempt = document['attempts'][0]
        # Per-call evidence is absent by construction: detectors must say so.
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'insufficient_evidence')
        usage = next(s for s in attempt['steps']
                     if (s.get('detail') or {}).get('phase') == 'usage')
        self.assertEqual(usage['tokens']['value'], 500)

    def test_facts_requires_sessions(self):
        facts = self.facts()
        facts['sessions'] = []
        with self.assertRaises(Exception):
            collect.collect_facts(facts)


if __name__ == '__main__':
    unittest.main()
