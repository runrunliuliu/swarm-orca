"""AE-16 read-only collection: parsed session records and retrospective
facts normalize into the shared trace contract without invented values."""

import json
import tempfile
import unittest
from pathlib import Path

import auto_evolve_efficiency_collect as collect
import auto_evolve_efficiency_detect as detect
import auto_evolve_trace as trace
import session_adapters as adapters
from session_adapters import parse_agy
from session_fixtures import WORKTREE, iso, pi_session, write_jsonl


def pi_transcript(tool_calls, *, extra_records=()):
    """Real-shape pi v3 transcript: header, user, assistant toolCalls, results."""
    records = [
        {"type": "session", "version": 3, "id": "pi-1",
         "timestamp": iso(1000), "cwd": WORKTREE},
        {"type": "message", "id": "u1", "parentId": None,
         "timestamp": iso(1001),
         "message": {"role": "user",
                     "content": [{"type": "text", "text": "do the task"}]}},
    ]
    for position, (name, arguments, result_text, is_error) in enumerate(tool_calls):
        call_id = "pc%d" % position
        records.append({
            "type": "message", "id": "a%d" % position,
            "parentId": "u1" if position == 0 else "a%d" % (position - 1),
            "timestamp": iso(1010 + position * 2),
            "message": {"role": "assistant",
                        "content": [{"type": "toolCall", "id": call_id,
                                     "name": name, "arguments": arguments}]},
        })
        records.append({
            "type": "message", "id": "t%d" % position,
            "parentId": "a%d" % position,
            "timestamp": iso(1011 + position * 2),
            "message": {"role": "toolResult", "toolCallId": call_id,
                        "toolName": name, "isError": bool(is_error),
                        "content": [{"type": "text", "text": result_text}]},
        })
    records.extend(extra_records)
    return records


def codex_transcript(tool_records):
    records = [
        {"timestamp": iso(1000), "ordinal": 0, "type": "session_meta",
         "payload": {"session_id": "cx-1", "id": "cx-1", "cwd": WORKTREE,
                     "runtime_workspace_roots": [WORKTREE],
                     "originator": "codex", "thread_source": "user",
                     "source": "cli"}},
        {"timestamp": iso(1001), "ordinal": 1, "type": "event_msg",
         "payload": {"type": "task_started", "turn_id": "T",
                     "started_at": 1001}},
    ]
    records.extend(tool_records)
    records.append({"timestamp": iso(1200), "ordinal": 900, "type": "event_msg",
                    "payload": {"type": "task_complete", "turn_id": "T",
                                "duration_ms": 200000, "completed_at": 1200}})
    return records


def codex_call(call_id, name, arguments, output_text, at):
    return [
        {"timestamp": iso(at), "ordinal": at, "type": "response_item",
         "payload": {"type": "function_call", "name": name,
                     "call_id": call_id, "arguments": json.dumps(arguments)}},
        {"timestamp": iso(at + 1), "ordinal": at + 1, "type": "response_item",
         "payload": {"type": "function_call_output", "call_id": call_id,
                     "output": [{"type": "input_text", "text": output_text}]}},
    ]


def running_stdin_output(wall):
    return ("Script running with cell ID 9\nWall time %s seconds\n"
            "Output:\n" % wall)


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

    def test_session_open_passes_thread_link_fields(self):
        document = collect.collect_sessions(
            [session(parent_thread_id='P', thread_source='subagent')],
            task_key='t' * 64)
        detail = document['attempts'][0]['steps'][0]['detail']
        self.assertEqual(detail['parentThreadId'], 'P')
        self.assertEqual(detail['threadSource'], 'subagent')
        # Sources that never recorded the fields stay None — never guessed.
        plain = collect.collect_sessions([session()], task_key='t' * 64)
        detail = plain['attempts'][0]['steps'][0]['detail']
        self.assertIsNone(detail['parentThreadId'])
        self.assertIsNone(detail['threadSource'])

    def test_session_open_phase_markers_from_entry_text(self):
        delivery = collect.collect_sessions(
            [session(user_text='Run the worktree-delivery flow for this '
                              "workspace. Treat this as the operator's "
                              'delivery request.')],
            task_key='t' * 64)
        detail = delivery['attempts'][0]['steps'][0]['detail']
        self.assertEqual(detail['sessionPhase'], 'delivery')
        self.assertEqual(detail['entryMarkers'], ['delivery_instruction'])
        result = detect.detect('long_session_span', delivery)
        self.assertEqual(result['candidates'][0]['phase'], 'delivery')

        development = collect.collect_sessions(
            [session(dispatch_text=[{
                'line': 4,
                'text': '# Frozen issue brief: #509 test\ndo the task'}])],
            task_key='t' * 64)
        detail = development['attempts'][0]['steps'][0]['detail']
        self.assertEqual(detail['sessionPhase'], 'development')

        unknown = collect.collect_sessions([session()], task_key='t' * 64)
        detail = unknown['attempts'][0]['steps'][0]['detail']
        self.assertEqual(detail['sessionPhase'], 'unknown')
        self.assertEqual(detail['entryMarkers'], [])

    def test_phase_isolates_injected_background_before_length_bound(self):
        agents = ("# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\n"
                  + ("repository guidance " * 500)
                  + "\nRead swarm/skills/worktree-delivery/SKILL.md\n"
                  "</INSTRUCTIONS>\n"
                  "<environment_context>worktree-delivery SKILL.md</environment_context>\n")
        cases = (
            ("please fix the typo", 'unknown'),
            ("# Frozen issue brief: #509", 'development'),
            ("Run the worktree-delivery flow for this workspace. Treat this "
             "as the operator's delivery request.", 'delivery'),
        )
        for task, expected in cases:
            with self.subTest(task=task):
                document = collect.collect_sessions(
                    [session(user_text=agents + task)], task_key='t' * 64)
                detail = document['attempts'][0]['steps'][0]['detail']
                self.assertEqual(detail['sessionPhase'], expected)
        # Mentioning the skill path alone is not a delivery entry.
        mention = collect.collect_sessions(
            [session(user_text='Please read swarm/skills/worktree-delivery/'
                              'SKILL.md before reviewing this change.')],
            task_key='t' * 64)
        self.assertEqual(
            mention['attempts'][0]['steps'][0]['detail']['sessionPhase'],
            'unknown')

    def test_phase_uses_first_entry_not_later_turns(self):
        records = pi_transcript([])
        records.append({
            "type": "message", "id": "u2", "parentId": "u1",
            "timestamp": iso(1090),
            "message": {"role": "user", "content": [
                {"type": "text", "text": "Run the worktree-delivery flow for "
                                         "this workspace. Treat this as the "
                                         "operator's delivery request."}]}})
        with tempfile.TemporaryDirectory() as directory:
            path = write_jsonl(Path(directory) / 'pi' / 'turns.jsonl', records)
            parsed = adapters.parse_pi(str(path))
        self.assertEqual(parsed['entry_text'], 'do the task')
        document = collect.collect_sessions([parsed], task_key='t' * 64)
        self.assertEqual(
            document['attempts'][0]['steps'][0]['detail']['sessionPhase'],
            'unknown')

    def test_phase_skips_markerless_dispatch_polls(self):
        development = collect.collect_sessions(
            [session(user_text='You are a newly launched Orca Worker.',
                     dispatch_text=[
                         {'line': 4, 'text': 'no messages'},
                         {'line': 8, 'text': '# Frozen issue brief: #509 test\ndo the task'},
                     ])],
            task_key='t' * 64)
        self.assertEqual(
            development['attempts'][0]['steps'][0]['detail']['sessionPhase'],
            'development')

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

    def test_provider_retry_wait_becomes_attributed_segment(self):
        document = collect.collect_sessions(
            [session(provider_retry_waits=[{
                'line': 9,
                'started_at': '2026-12-01T10:02:00Z',
                'ended_at': '2026-12-01T10:04:00Z',
                'reason': 'rate_limit',
                'status_code': 429,
            }])], task_key='t' * 64)
        retry = next(
            step for step in document['attempts'][0]['steps']
            if (step.get('detail') or {}).get('phase') == 'provider_retry_wait')
        self.assertEqual(retry['kind'], 'note')
        self.assertEqual(retry['detail']['evidence'], 'explicit_retry_event')
        self.assertEqual(retry['detail']['statusCode'], 429)
        self.assertEqual(retry['detail']['reason'], 'rate_limit')
        self.assertEqual(retry['detail']['durationMs'], 120_000)
        self.assertEqual(retry['detail']['exec']['end']
                         - retry['detail']['exec']['start'], 120_000)
        result = detect.detect('long_session_span', document)
        self.assertEqual(result['status'], 'observed')
        self.assertNotEqual(result['status'], 'hit')
        row = result['candidates'][0]
        wait = next(seg for seg in row['segments']
                    if seg['cause'] == 'provider_retry_wait')
        self.assertEqual(wait['durationMs'], 120_000)
        self.assertEqual(wait['statusCodes'], [429])
        self.assertEqual(wait['reasons'], ['rate_limit'])
        self.assertEqual(result['counts']['providerRetryWaitSegments'], 1)

    def test_provider_retry_event_without_deterministic_interval_is_skipped(self):
        events = [
            # Lone 429 timestamp: no end or delay recorded, not a wait interval.
            {'started_at': '2026-12-01T10:02:00Z', 'status_code': 429},
            # Interval but no retry/rate-limit/backoff signal.
            {'started_at': '2026-12-01T10:02:00Z',
             'ended_at': '2026-12-01T10:03:00Z'},
            # Unknown reason and non-429 status: nothing explicit to attribute.
            {'started_at': '2026-12-01T10:02:00Z',
             'ended_at': '2026-12-01T10:03:00Z',
             'status_code': 503, 'reason': 'mystery'},
        ]
        document = collect.collect_sessions(
            [session(provider_retry_waits=events)], task_key='t' * 64)
        phases = [(step.get('detail') or {}).get('phase')
                  for step in document['attempts'][0]['steps']]
        self.assertNotIn('provider_retry_wait', phases)
        result = detect.detect('long_session_span', document)
        self.assertEqual(result['counts']['providerRetryWaitSegments'], 0)
        self.assertTrue(all(seg['cause'] != 'provider_retry_wait'
                            for candidate in result['candidates']
                            for seg in candidate['segments']))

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


class RealShapeDuplicateReadTests(unittest.TestCase):
    """Session transcripts with real-shape metadata gaps/writes resolve to the
    three duplicate-read outcomes instead of staying permanently pending."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def collect_pi(self, records):
        path = write_jsonl(self.root / "pi" / "s.jsonl", records)
        session = adapters.parse_pi(str(path))
        return collect.collect_sessions([session], task_key='t' * 64)

    def test_identical_reads_hit_despite_benign_metadata_gap(self):
        args = {"file_path": "src/x.py", "offset": 1, "limit": 20}
        records = pi_transcript(
            [("Read", args, "same body", False),
             ("Read", args, "same body", False)],
            # Real transcripts carry records outside the adapter contract;
            # that gap names metadata, not an omitted tool call.
            extra_records=[{"type": "label", "label": "phase-2"}])
        document = self.collect_pi(records)
        self.assertIn("unknown_record_type",
                      document["attempts"][0]["steps"][0]["detail"]["gaps"])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'hit')

    def test_write_between_reads_is_miss(self):
        args = {"file_path": "src/x.py", "offset": 1, "limit": 20}
        records = pi_transcript([
            ("Read", args, "same body", False),
            ("Edit", {"file_path": "src/x.py", "old_string": "a",
                      "new_string": "b"}, "ok", False),
            ("Read", args, "same body", False),
        ])
        document = self.collect_pi(records)
        self.assertEqual(detect.detect('duplicate_read', document)['status'],
                         'miss')

    def test_unreadable_transcript_keeps_write_state_unknown(self):
        args = {"file_path": "src/x.py", "offset": 1, "limit": 20}
        records = pi_transcript([
            ("Read", args, "same body", False),
            ("Read", args, "same body", False),
        ])
        path = write_jsonl(self.root / "pi" / "broken.jsonl", records)
        with path.open("a", encoding="utf-8") as handle:
            handle.write("{not json\n")
        session = adapters.parse_pi(str(path))
        document = collect.collect_sessions([session], task_key='t' * 64)
        self.assertEqual(detect.detect('duplicate_read', document)['status'],
                         'pending_verification')

    def test_missing_content_digest_stays_pending(self):
        args = {"file_path": "src/x.py", "offset": 1, "limit": 20}
        document = self.collect_pi(pi_transcript([
            ("Read", args, "", False),
            ("Read", args, "", False),
        ]))
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'pending_verification')
        self.assertEqual(result['counts']['pendingGroups'], 1)


class RealShapePollTests(unittest.TestCase):
    """Polling extraction over native transcript shapes: write_stdin with
    empty running output, orchestration checks interleaved with other work,
    and fail-closed negatives."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def collect_codex(self, records):
        path = write_jsonl(self.root / "cx" / "rollout-1.jsonl",
                           codex_transcript(records))
        session = adapters.parse_codex_rollout(str(path), "codex")
        return collect.collect_sessions([session], task_key='t' * 64)

    def test_write_stdin_empty_running_outputs_form_series(self):
        records = []
        for index, wall in enumerate(("0.5", "0.9", "1.4")):
            records += codex_call(
                "w%d" % index, "write_stdin",
                {"session_id": 9, "chars": "", "yield_time_ms": 1000},
                running_stdin_output(wall), 1030 + index * 10)
        document = self.collect_codex(records)
        observed = detect.detect('no_progress_poll', document)
        self.assertEqual(observed['status'], 'observed')
        self.assertEqual(observed['counts']['series'], 1)
        self.assertEqual(observed['counts']['maxRun'], 3)
        pending = detect.detect('no_progress_poll', document,
                                policy={'k': 3})
        self.assertEqual(pending['status'], 'pending_verification')
        hit = detect.detect('no_progress_poll', document,
                            policy={'k': 3, 'proof': True})
        self.assertEqual(hit['status'], 'hit')
        self.assertEqual(hit['candidates'][0]['object'], '9')

    def test_write_stdin_changed_progress_breaks_series(self):
        records = codex_call(
            "w0", "write_stdin",
            {"session_id": 9, "chars": "", "yield_time_ms": 1000},
            running_stdin_output("0.5"), 1030)
        records += codex_call(
            "w1", "write_stdin",
            {"session_id": 9, "chars": "", "yield_time_ms": 1000},
            running_stdin_output("0.9"), 1040)
        records += codex_call(
            "w2", "write_stdin",
            {"session_id": 9, "chars": "", "yield_time_ms": 1000},
            "Script running with cell ID 9\nWall time 1.4 seconds\n"
            "Output:\npartial progress\n", 1050)
        document = self.collect_codex(records)
        result = detect.detect('no_progress_poll', document,
                               policy={'k': 3, 'proof': True})
        self.assertEqual(result['status'], 'miss')

    def test_orchestration_checks_form_series_across_interleaved_read(self):
        command = "orca orchestration check --wait --timeout-ms 1000 --json"
        records = codex_call("p0", "exec_command", {"cmd": command},
                             '{"messages": []}', 1020)
        records += codex_call("r0", "exec_command", {"cmd": "cat notes.txt"},
                              "notes body", 1030)
        records += codex_call("p1", "exec_command", {"cmd": command},
                              '{"messages": []}', 1040)
        records += codex_call("p2", "exec_command", {"cmd": command},
                              '{"messages": []}', 1050)
        document = self.collect_codex(records)
        result = detect.detect('no_progress_poll', document,
                               policy={'k': 3, 'proof': True})
        self.assertEqual(result['status'], 'hit')
        self.assertEqual(result['counts']['series'], 1)
        self.assertEqual(result['candidates'][0]['queries'], 3)

    def test_non_polling_and_unpaired_queries_report_no_series(self):
        repeated = []
        for index in range(3):
            repeated += codex_call("l%d" % index, "exec_command",
                                   {"cmd": "ls -la"}, "total 0",
                                   1030 + index * 10)
        document = self.collect_codex(repeated)
        result = detect.detect('no_progress_poll', document,
                               policy={'k': 3, 'proof': True})
        self.assertEqual(result['counts']['series'], 0)
        self.assertNotEqual(result['status'], 'hit')
        # A status query whose result was never recorded stays unknown.
        unpaired = [{"timestamp": iso(1030), "ordinal": 10,
                     "type": "response_item",
                     "payload": {"type": "function_call", "name": "wait",
                                 "call_id": "w0",
                                 "arguments": json.dumps({"cell_id": "cell-9"})}}]
        document = self.collect_codex(unpaired)
        result = detect.detect('no_progress_poll', document,
                               policy={'k': 3, 'proof': True})
        self.assertEqual(result['counts']['series'], 0)
        self.assertNotEqual(result['status'], 'hit')


class ProviderRetryTranscriptTests(unittest.TestCase):
    """Native transcript retry/429 events feed explicit provider_retry_wait
    intervals; absent evidence stays model_or_unattributed."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def test_codex_retry_event_transcript_attributes_provider_retry_wait(self):
        records = codex_transcript([
            {'timestamp': iso(1100), 'ordinal': 10, 'type': 'event_msg',
             'payload': {'type': 'provider_retry_wait', 'status_code': 429,
                         'reason': 'rate_limit', 'retry_after_ms': 60000}},
        ])
        path = write_jsonl(self.root / 'cx' / 'retry.jsonl', records)
        parsed = adapters.parse_codex_rollout(str(path), 'codex')
        self.assertEqual(len(parsed['provider_retry_waits']), 1)
        event = parsed['provider_retry_waits'][0]
        self.assertEqual(event['started_at'], iso(1100))
        self.assertEqual(event['ended_at'], iso(1160))
        self.assertEqual(event['status_code'], 429)
        self.assertEqual(event['retry_after_ms'], 60_000)
        document = collect.collect_sessions([parsed], task_key='t' * 64)
        steps = [step for step in document['attempts'][0]['steps']
                 if (step.get('detail') or {}).get('phase')
                 == 'provider_retry_wait']
        self.assertEqual(len(steps), 1)
        self.assertEqual(steps[0]['detail']['durationMs'], 60_000)
        result = detect.detect('long_session_span', document)
        self.assertEqual(result['status'], 'observed')
        causes = {seg['cause']
                  for seg in result['candidates'][0]['segments']}
        self.assertEqual(causes,
                         {'provider_retry_wait', 'model_or_unattributed'})
        wait = next(seg for seg in result['candidates'][0]['segments']
                    if seg['cause'] == 'provider_retry_wait')
        self.assertEqual(wait['durationMs'], 60_000)
        self.assertEqual(wait['statusCodes'], [429])

    def test_codex_transcript_without_retry_event_never_guesses(self):
        records = codex_transcript([])
        path = write_jsonl(self.root / 'cx' / 'plain.jsonl', records)
        parsed = adapters.parse_codex_rollout(str(path), 'codex')
        self.assertEqual(parsed['provider_retry_waits'], [])
        document = collect.collect_sessions([parsed], task_key='t' * 64)
        result = detect.detect('long_session_span', document)
        self.assertEqual(result['counts']['providerRetryWaitSegments'], 0)
        self.assertTrue(all(seg['cause'] == 'model_or_unattributed'
                            for candidate in result['candidates']
                            for seg in candidate['segments']))

    def test_retry_event_without_endpoint_is_not_a_wait_interval(self):
        records = codex_transcript([
            {'timestamp': iso(1100), 'ordinal': 10, 'type': 'event_msg',
             'payload': {'type': 'rate_limit', 'status_code': 429}},
        ])
        path = write_jsonl(self.root / 'cx' / 'lone.jsonl', records)
        parsed = adapters.parse_codex_rollout(str(path), 'codex')
        self.assertEqual(parsed['provider_retry_waits'], [])

    def test_retrospective_facts_passthrough_reaches_collect_facts(self):
        import session_retrospective as retrospective
        records = pi_session(session_id='pi-retry')
        records.insert(2, {
            'type': 'custom', 'customType': 'provider_retry_wait',
            'timestamp': iso(1020),
            'data': {'status_code': 429, 'started_at': iso(1020),
                     'ended_at': iso(1050)}})
        root = self.root / 'pi'
        write_jsonl(root / retrospective.pi_slug(WORKTREE) / 'retry.jsonl',
                    records)
        facts = retrospective.build_facts(
            WORKTREE, issue=None, roots={'pi': str(root)}, agents=('pi',))
        self.assertEqual(len(facts['sessions']), 1)
        self.assertEqual(
            len(facts['sessions'][0]['provider_retry_waits']), 1)
        document = collect.collect_facts(facts, task_key='t' * 64)
        retry_steps = [
            step for step in document['attempts'][0]['steps']
            if (step.get('detail') or {}).get('phase') == 'provider_retry_wait']
        self.assertEqual(len(retry_steps), 1)
        result = detect.detect('long_session_span', document)
        causes = {seg['cause'] for candidate in result['candidates']
                  for seg in candidate['segments']}
        self.assertIn('provider_retry_wait', causes)

    def test_pi_custom_retry_event_is_extracted(self):
        records = pi_transcript([], extra_records=[{
            'type': 'custom', 'customType': 'provider_retry_wait',
            'timestamp': iso(1100),
            'data': {'status_code': 429, 'retry_after_ms': 45000},
        }])
        path = write_jsonl(self.root / 'pi' / 'retry.jsonl', records)
        parsed = adapters.parse_pi(str(path))
        self.assertEqual(len(parsed['provider_retry_waits']), 1)
        event = parsed['provider_retry_waits'][0]
        self.assertEqual(event['started_at'], iso(1100))
        self.assertEqual(event['ended_at'], iso(1145))
        self.assertEqual(event['retry_after_ms'], 45000)


class FactsCollectionTests(unittest.TestCase):
    def facts(self):
        return {'schema_version': 1, 'issue': 42,
                'worktree': '/fake/wt',
                'completeness': {'verdict': 'complete', 'gaps': []},
                'summary_metrics': {}, 'token_usage_groups': [],
                'sessions': [{
                    'agent': 'pi', 'contract': 'pi/1', 'session_id': 's1',
                    'parent_thread_id': 'parent-1', 'thread_source': 'subagent',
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
        opened = attempt['steps'][0]['detail']
        self.assertEqual(opened['parentThreadId'], 'parent-1')
        self.assertEqual(opened['threadSource'], 'subagent')

    def test_facts_requires_sessions(self):
        facts = self.facts()
        facts['sessions'] = []
        with self.assertRaises(Exception):
            collect.collect_facts(facts)


if __name__ == '__main__':
    unittest.main()
