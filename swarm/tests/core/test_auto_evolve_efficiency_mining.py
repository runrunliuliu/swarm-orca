"""Deterministic stage-one pre-filter for task-efficiency mining (#638)."""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import auto_evolve_cluster as cluster
import auto_evolve_efficiency_collect as eff_collect
import auto_evolve_efficiency_mining as mining
import auto_evolve_efficiency_judge as judge_adapter
import auto_evolve_live as live
import auto_evolve_live_config as live_config
import session_adapters as adapters
from session_fixtures import iso

#: Fixed dry-run clock inside the mining window of the session_record
#: fixtures (last_at 2026-01-01T00:10:00Z).
FIXED_AT = 1767226200000


def step(seq, at, command, *, duration=None, scope='targeted', exit_code=0,
         kind='tool'):
    detail = {'command': command, 'testScope': scope, 'exitCode': exit_code,
              'durationMs': duration}
    return {'seq': seq, 'at': at, 'kind': kind, 'detail': detail}


def trace(task_key, trace_id, attempts):
    return {'traceId': trace_id,
            'task': {'taskKey': task_key, 'repo': 'example/project',
                     'baselineSha': 'a' * 40},
            'attempts': attempts}


def attempt(attempt_id, steps):
    return {'attemptId': attempt_id, 'steps': steps}


class MiningAggregationTests(unittest.TestCase):
    def test_measured_duplicates_become_a_lower_bound_across_attempts(self):
        doc = trace('issue-610', 't1', [
            attempt('a1', [
                step(1, 1_000, 'tests/run_offline.sh --modules b.a a.b',
                     duration=300_000),
                step(2, 400_000, 'tests/run_offline.sh --modules a.b b.a',
                     duration=310_000),
            ]),
            attempt('a2', [
                step(1, 900_000, 'tests/run_offline.sh --modules a.b b.a',
                     duration=290_000),
            ]),
        ])
        brief = mining.build_briefs([doc])[0]
        self.assertEqual((brief['taskKey'], brief['wasteMsLow']), ('issue-610', 310_000 + 290_000))
        group = brief['groups'][0]
        self.assertEqual((group['count'], group['duplicateEstimatedMs']), (3, 0))
        self.assertEqual(group['evidence'][0]['traceId'], 't1')

    def test_estimated_duration_never_enters_the_lower_bound(self):
        doc = trace('issue-1', 't2', [attempt('a1', [
            step(1, 1_000, 'tests/run_offline.sh --modules a.b'),
            step(2, 121_000, 'tests/run_offline.sh --modules a.b'),
            step(3, 241_000, 'git status'),
        ])])
        brief = mining.build_briefs([doc], threshold_ms=120_000)[0]
        self.assertEqual(brief['wasteMsLow'], 0)
        self.assertEqual(brief['wasteMsHigh'], 120_000)
        self.assertEqual(brief['coverage']['estimatedDuration'], 2)
        self.assertIn('duration', brief['coverage']['missing'])

    def test_sub_threshold_repetition_produces_no_brief(self):
        doc = trace('issue-2', 't3', [attempt('a1', [
            step(1, 1_000, 'tests/run_offline.sh --modules a.b', duration=10_000),
            step(2, 20_000, 'tests/run_offline.sh --modules a.b', duration=10_000),
        ])])
        self.assertEqual(mining.build_briefs([doc], threshold_ms=120_000), [])

    def test_phase_is_explicit_then_inherited_and_archive_repeat_is_flagged(self):
        doc = trace('issue-3', 't4', [attempt('a1', [
            step(1, 1_000, 'python3 checkpoint.py send --checkpoint milestone', scope=None),
            step(2, 2_000, 'tests/run_offline.sh --modules a.b', duration=100_000),
            step(3, 200_000, 'orca orchestration send --subject checkpoint:pre-delivery', scope=None),
            step(4, 300_000, 'tests/run_offline.sh --modules a.b', duration=90_000),
        ])])
        brief = mining.build_briefs([doc], threshold_ms=50_000)[0]
        group = brief['groups'][0]
        self.assertEqual(group['phases'], ['milestone', 'pre-delivery'])
        self.assertTrue(group['archiveRepeat'])
        self.assertEqual(group['evidence'][0]['phaseBasis'], 'inherited')

    def test_phase_stays_unknown_without_a_marker(self):
        doc = trace('issue-4', 't5', [attempt('a1', [
            step(1, 1_000, 'tests/run_offline.sh --modules a.b', duration=100_000),
            step(2, 200_000, 'tests/run_offline.sh --modules a.b', duration=100_000),
        ])])
        group = mining.build_briefs([doc], threshold_ms=50_000)[0]['groups'][0]
        self.assertEqual((group['phases'], group['evidence'][0]['phaseBasis']),
                         (['unknown'], 'unknown'))

    def test_blast_after_offline_selection_is_a_suspected_overlap(self):
        doc = trace('issue-5', 't6', [attempt('a1', [
            step(1, 1_000, 'tests/run_offline.sh --modules a.b c.d', duration=100_000),
            step(2, 200_000, 'tests/run_offline.sh --modules a.b c.d', duration=100_000),
            step(3, 300_000, 'tests/run_blast.sh --range deadbeef', duration=60_000),
        ])])
        group = mining.build_briefs([doc], threshold_ms=50_000)[0]['groups'][0]
        self.assertTrue(group['overlapSuspected'])
        self.assertEqual(group['overlapModules'], ['a.b', 'c.d'])


class MiningSanitizationTests(unittest.TestCase):
    def test_modules_stop_at_shell_boundaries(self):
        for tail in (' 2>&1 > "$ARCH/log.txt"; EC=$?', '>>log', '| tee log',
                     '; echo done', ' && next', ' || next', ' E=$(python3 x)'):
            with self.subTest(tail=tail):
                command = 'tests/run_offline.sh --modules b.a a.b' + tail
                self.assertEqual(mining.module_selection(command), ['a.b', 'b.a'])

    def test_absolute_paths_and_log_plumbing_never_reach_the_judge_input(self):
        command = ('/Users/private/repo/tests/run_offline.sh --modules b.a a.b '
                   '--log /tmp/private/log.txt > /tmp/private/out.txt')
        brief = mining.build_briefs([trace('issue-6', 't7', [attempt('a1', [
            step(1, 1_000, command, duration=100_000),
            step(2, 200_000, command, duration=100_000),
        ])])], threshold_ms=50_000)[0]
        self.assertNotIn('/Users/private', brief['groups'][0]['command'])
        payload = mining.judge_input([brief])
        self.assertFalse(mining.leaks_absolute_path(payload))
        self.assertEqual(payload['briefs'][0]['groups'][0]['family'],
                         '<path> --modules a.b b.a')

    def test_leak_detection_still_sees_a_bare_absolute_path(self):
        self.assertTrue(mining.leaks_absolute_path({'x': 'see /etc/passwd'}))
        self.assertFalse(mining.leaks_absolute_path({'x': 'see <path>/etc/passwd'}))


class FindingValidationTests(unittest.TestCase):
    def brief(self):
        doc = trace('issue-7', 't8', [attempt('a1', [
            step(1, 1_000, 'tests/run_offline.sh --modules a.b', duration=100_000),
            step(2, 200_000, 'tests/run_offline.sh --modules a.b', duration=100_000),
        ])])
        return mining.build_briefs([doc], threshold_ms=50_000)[0]

    def reply(self, family='tests/run_offline.sh --modules a.b'):
        return {'findings': [{'taskKey': 'issue-7', 'mechanism': mining.MECHANISM,
                              'site': {'commandFamily': family},
                              'confidence': 'high',
                              'rationale': 'same targeted run repeated'}]}

    def test_brief_values_and_resolvable_evidence_are_attached_by_the_caller(self):
        brief = self.brief()
        findings, rejected = mining.validate_findings(
            self.reply(), [brief], {'issue-7': {'t8'}})
        self.assertEqual(rejected, [])
        finding = findings[0]
        self.assertEqual((finding['wasteMsLow'], finding['evidenceRefs'],
                          finding['phaseSpan']), (100_000, ['trace:t8'], ['unknown']))

    def test_site_outside_the_brief_is_rejected(self):
        findings, rejected = mining.validate_findings(
            self.reply('tests/run_blast.sh --range other'), [self.brief()],
            {'issue-7': {'t8'}})
        self.assertEqual((findings, rejected[0]['reason']),
                         ([], 'site_not_in_brief'))

    def test_unresolvable_evidence_rejects_instead_of_downgrading(self):
        findings, rejected = mining.validate_findings(
            self.reply(), [self.brief()], {'issue-7': {'other-trace'}})
        self.assertEqual((findings, rejected[0]['reason']),
                         ([], 'evidence_unresolvable'))


def failure_step(seq, at, command, duration, *, exit_code=1):
    return {'seq': seq, 'at': at, 'kind': 'tool', 'tool': 'exec',
            'detail': {'command': command, 'exitCode': exit_code,
                       'durationMs': duration}}


class MultiSignalBriefTests(unittest.TestCase):
    """#682: one brief carries every whitelisted waste signal, sanitized."""

    def span_doc(self):
        return trace('issue-700', 'ts1', [attempt('a1', [
            step(1, 1_000, 'tests/run_offline.sh --modules a.b', duration=200_000),
            step(2, 300_000, 'tests/run_offline.sh --modules a.b', duration=200_000),
            failure_step(3, 400_000, 'make build', 50_000),
            failure_step(4, 460_000, 'make build', 60_000),
            failure_step(5, 520_000, 'make build', 70_000),
            {'seq': 6, 'at': 530_000, 'kind': 'tool', 'tool': 'check',
             'detail': {'query': True}},
        ])])

    def detections(self):
        return {'ts1': {'long_session_span': {
            'status': 'observed',
            'candidates': [{'attemptId': 'a1', 'segments': [
                {'cause': 'poll_series', 'durationMs': 900_000,
                 'firstSeq': 6, 'lastSeq': 6, 'polls': 12,
                 'object': 'dispatch:abc'},
                {'cause': 'explicit_sleep_wait', 'durationMs': 300_000,
                 'seq': 3, 'command': 'sleep 30', 'tool': 'exec'},
                # Same family as the repeated test calls: the low-output
                # signal must yield so one call feeds one lower bound.
                {'cause': 'long_low_output', 'durationMs': 400_000,
                 'seq': 1, 'command': 'tests/run_offline.sh --modules a.b',
                 'tool': 'exec'},
                # Unmapped causes stay report-only.
                {'cause': 'model_or_unattributed', 'durationMs': 999_000,
                 'firstSeq': 6, 'lastSeq': 6},
            ]}]}}}

    def brief(self):
        return mining.build_briefs(
            [self.span_doc()], threshold_ms=50_000,
            detections=self.detections())[0]

    def test_multi_signal_brief_orders_by_lower_bound_and_stays_sanitized(self):
        brief = self.brief()
        self.assertEqual(brief['wasteMsLow'], 1_530_000)
        self.assertEqual(len(brief['groups']), 1)
        signals = {s['mechanism']: s for s in brief['signals']}
        self.assertEqual(set(signals), {
            mining.EXCESSIVE_POLLING, mining.EXPLICIT_SLEEP_WAIT,
            mining.REPEATED_COMMAND_FAILURE})
        self.assertEqual(signals[mining.EXCESSIVE_POLLING]['wasteMsLow'], 900_000)
        self.assertEqual(signals[mining.EXPLICIT_SLEEP_WAIT]['family'], 'sleep 30')
        failure = signals[mining.REPEATED_COMMAND_FAILURE]
        self.assertEqual((failure['family'], failure['wasteMsLow'],
                          failure['detail']['exitCodes']),
                         ('make build', 130_000, [1]))
        self.assertEqual(brief['observedAt'], 530_000)
        self.assertGreaterEqual(brief['wasteMsHigh'], brief['wasteMsLow'])
        for signal in brief['signals']:
            self.assertGreater(signal['wasteMsLow'], 0)
            self.assertGreaterEqual(signal['wasteMsHigh'],
                                    signal['wasteMsLow'])
        payload = mining.judge_input([brief])
        self.assertEqual(payload['mechanisms'], sorted(mining.MECHANISMS))
        self.assertFalse(mining.leaks_absolute_path(payload))
        self.assertIsNone(judge_adapter.validate_payload(payload))

    def test_window_days_keeps_only_recently_observed_tasks(self):
        at = 1_700_000_000_000
        recent = trace('issue-new', 'tnew', [attempt('a1', [
            failure_step(1, at - 60_000, 'make build', 50_000),
            failure_step(2, at - 10_000, 'make build', 60_000),
        ])])
        old = trace('issue-old', 'told', [attempt('a1', [
            failure_step(1, at - 8 * mining.DAY_MS, 'make build', 50_000),
            failure_step(2, at - 8 * mining.DAY_MS + 10_000, 'make build',
                         60_000),
        ])])
        docs = [recent, old]
        unwindowed = mining.build_briefs(docs, threshold_ms=50_000)
        self.assertEqual([b['taskKey'] for b in unwindowed],
                         ['issue-new', 'issue-old'])
        windowed = mining.build_briefs(docs, threshold_ms=50_000,
                                       window_days=7, at=at)
        self.assertEqual([b['taskKey'] for b in windowed], ['issue-new'])

    def test_judge_findings_cover_whitelisted_mechanisms_and_cluster(self):
        doc700 = self.span_doc()
        brief = mining.build_briefs(
            [doc700], threshold_ms=50_000,
            detections=self.detections())[0]
        reply = {'findings': [
            {'taskKey': 'issue-700', 'mechanism': mining.EXCESSIVE_POLLING,
             'site': {'commandFamily': 'poll:dispatch:abc'},
             'confidence': 'high', 'rationale': 'poll loop'},
            {'taskKey': 'issue-700', 'mechanism': mining.EXPLICIT_SLEEP_WAIT,
             'site': {'commandFamily': 'sleep 30'},
             'confidence': 'medium', 'rationale': 'sleep wait'},
            {'taskKey': 'issue-700', 'mechanism': mining.REPEATED_COMMAND_FAILURE,
             'site': {'commandFamily': 'make build'},
             'confidence': 'medium', 'rationale': 'retry loop'},
            {'taskKey': 'issue-700', 'mechanism': 'bogus_mechanism',
             'site': {'commandFamily': 'make build'},
             'confidence': 'high', 'rationale': 'not whitelisted'},
            {'taskKey': 'issue-700', 'mechanism': mining.MECHANISM,
             'site': {'commandFamily': 'tests/run_offline.sh --modules a.b'},
             'confidence': 'high', 'rationale': 'same run repeated'},
        ]}
        findings, rejected = mining.validate_findings(
            reply, [brief], {'issue-700': {'ts1'}})
        self.assertEqual(len(findings), 4)
        self.assertEqual([r['reason'] for r in rejected],
                         ['mechanism_not_allowed'])
        by_mechanism = {f['mechanism']: f for f in findings}
        self.assertEqual(by_mechanism[mining.EXCESSIVE_POLLING]['wasteMsLow'],
                         900_000)
        self.assertEqual(by_mechanism[mining.REPEATED_COMMAND_FAILURE][
            'site']['toolFamily'], 'make build')

        # A second task with the same wait mechanism lands on the same
        # fingerprint, so both candidates share one cluster group.
        other_doc = trace('issue-701', 'ts2', [attempt('a1', [
            {'seq': 1, 'at': 2_000, 'kind': 'tool', 'tool': 'wait',
             'detail': {'command': 'sleep 90', 'durationMs': 90_000}},
        ])])
        other_detections = {'ts2': {'long_session_span': {
            'status': 'observed',
            'candidates': [{'attemptId': 'a1', 'segments': [
                {'cause': 'explicit_sleep_wait', 'durationMs': 90_000,
                 'seq': 1, 'command': 'sleep 90', 'tool': 'wait'},
            ]}]}}}
        other_brief = mining.build_briefs(
            [other_doc], threshold_ms=50_000, detections=other_detections)[0]
        other_reply = {'findings': [
            {'taskKey': 'issue-701', 'mechanism': mining.EXPLICIT_SLEEP_WAIT,
             'site': {'commandFamily': 'sleep 90'},
             'confidence': 'high', 'rationale': 'sleep wait'}]}
        other_findings, other_rejected = mining.validate_findings(
            other_reply, [other_brief], {'issue-701': {'ts2'}})
        self.assertEqual(other_rejected, [])
        sleep_700 = by_mechanism[mining.EXPLICIT_SLEEP_WAIT]

        def candidate_for(finding, doc, task_brief):
            return mining.candidate_from_finding(
                finding, task_brief,
                {'task': doc['task'], 'meta': {}, 'outcome': None}, {})

        candidates = [
            candidate_for(sleep_700, doc700, brief),
            candidate_for(other_findings[0], other_doc, other_brief)]
        self.assertEqual(cluster.fingerprint_for(candidates[0]),
                         cluster.fingerprint_for(candidates[1]))
        groups = cluster.cluster_candidates(candidates)
        self.assertEqual(len(groups), 1)
        self.assertIn('no_confirmed_tasks', groups[0]['admission']['reasons'])


def session_record():
    return {
        'agent': 'devin', 'session_id': 's1', 'contract': 'ATIF-v1.7',
        'path': '/private/transcript.json', 'sha256': 'f' * 64,
        'first_at': '2026-01-01T00:01:00Z', 'last_at': '2026-01-01T00:10:00Z',
        'gaps': [], 'usage': {'known': False},
        'tool_calls': [
            {'line': 1, 'index': 1, 'timestamp': '2026-01-01T00:01:00Z',
             'name': 'exec', 'kind': 'test',
             'command': 'tests/run_offline.sh --modules a.b',
             'test_scope': 'targeted', 'exit_code': 0, 'ok': True,
             'result_at': '2026-01-01T00:05:00Z'},
            {'line': 2, 'index': 2, 'timestamp': '2026-01-01T00:06:00Z',
             'name': 'exec', 'kind': 'test',
             'command': 'tests/run_offline.sh --modules a.b',
             'test_scope': 'targeted', 'exit_code': 0, 'ok': True,
             'result_at': '2026-01-01T00:10:00Z'},
        ],
    }


class LiveIntegrationTests(unittest.TestCase):
    def run_once(self, mining_section, manifests=None, at=FIXED_AT):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        state = root / 'state'
        state.mkdir()
        config = {
            'sources': {'allowedRepos': ['example/project'], 'discoverSessions': False},
            'reviewer': {'agent': 'codex', 'reasoningEffort': 'high'},
        }
        if mining_section is not None:
            config['efficiencyMining'] = mining_section
        manifest = root / 'manifest.json'
        manifest.write_text(json.dumps(manifests or {
            'task': {'taskKey': 'issue-610', 'repo': 'example/project',
                     'baselineSha': 'a' * 40},
            'sessions': [session_record()],
        }))
        config_path = root / 'config.json'
        config_path.write_text(json.dumps(config))
        return live.run_once(live.build_parser().parse_args([
            'run', '--state-dir', str(state), '--config', str(config_path),
            '--session', str(manifest), '--at', str(at)]))

    def test_mining_gate_tracks_each_trace_even_with_a_shared_fingerprint(self):
        original = live._mining_pass

        def mine(config, sources, rows, execute, **kwargs):
            config['baselines'] = {'example/project': {'baselineSha': 'a' * 40}}
            config['efficiencyMining']['judge'] = {}
            for row in rows.values():
                row['meta']['observedBaselineSha'] = 'a' * 40
            return original(config, sources, rows, True, **kwargs)

        manifests = []
        commands = ['tests/run_offline.sh --modules a.b',
                    '/tmp/tests/run_offline.sh --modules c.d',
                    'tests/run_blast.sh --range ' + 'b' * 40,
                    'tests/run_blast.sh --range HEAD~2', 'python3 -m unittest a.b']
        for i, command in enumerate(commands):
            session = session_record()
            for call in session['tool_calls']:
                call['command'] = command
            identity = {'provider': 'github', 'host': 'github.com',
                        'owner': 'other' if i == 3 else 'example', 'repo': 'project'}
            task = {'taskKey': 't%d' % i, 'repo': None if i in (0, 4) else 'id:local',
                    'providerIdentity': identity}
            manifests.append({'task': task, 'sessions': [session]})

        def judge(_, payload):
            return {'findings': [
                {'taskKey': b['taskKey'], 'mechanism': mining.MECHANISM,
                 'site': {'commandFamily': b['groups'][0]['family']},
                 'confidence': 'high', 'rationale': 'repeated'}
                for b in payload['briefs']]}, None, None

        with patch.object(live, '_mining_pass', mine), patch.object(
                live, '_mining_judge_reply', judge):
            report = self.run_once({'thresholdMs': 60_000, 'topN': 5}, manifests)
        items = {i['taskKey']: i for i in report['efficiencyMining']['items']}
        self.assertEqual((report['skippedRepos'], report['groups']), (1, 2))
        self.assertEqual(len({items['t%d' % i]['fingerprint'] for i in range(4)}), 1)
        self.assertEqual(items['t2']['site']['commandFamily'], 'tests/run_blast.sh --range <ref>')
        admissions = {g['fingerprint']: g['efficiencyAdmission'] for g in report['groupsDetail']}
        self.assertEqual(admissions[items['t0']['fingerprint']]['independentTasks'], 3)
        self.assertEqual(items['t4']['gate']['firstBlocker'], 'independent_tasks_1<2')
        self.assertTrue(items['t0']['gate']['admitted'])
        self.assertEqual(items['t3']['gate']['firstBlocker'], 'repo_not_allowed')

    def test_absent_section_keeps_the_run_inert(self):
        report = self.run_once(None)
        self.assertEqual(report['efficiencyMining'],
                         {'enabled': False, 'scannedTasks': 0, 'briefs': 0,
                          'findings': 0})
        self.assertEqual(report['candidates'], 0)

    def test_enabled_section_produces_briefs_without_a_judge(self):
        report = self.run_once({'thresholdMs': 60_000, 'topN': 5})
        section = report['efficiencyMining']
        self.assertEqual((section['enabled'], section['scannedTasks'],
                          section['briefs'], section['findings']), (True, 1, 1, 0))
        self.assertEqual(section['judge'], {'configured': False,
                                            'state': 'briefs_only', 'reason': None})
        self.assertEqual(report['candidates'], 0)


class MiningJudgeRoundTests(unittest.TestCase):
    STUB = """
import json, sys
payload = json.load(sys.stdin)
brief = payload['briefs'][0]
print(json.dumps({'findings': [{
    'taskKey': brief['taskKey'],
    'mechanism': 'redundant_test_execution',
    'site': {'commandFamily': brief['groups'][0]['family']},
    'confidence': 'high', 'rationale': 'same targeted run repeated'}]}))
"""

    def run_pass(self, execute, rows=None):
        doc = trace('issue-8', 't9', [attempt('a1', [
            step(1, 1_000, 'tests/run_offline.sh --modules a.b', duration=100_000),
            step(2, 200_000, 'tests/run_offline.sh --modules a.b', duration=100_000),
        ])])
        if rows is None:
            rows = {'t9': {'task': doc['task'], 'meta': {}, 'outcome': None}}
        config = {'efficiencyMining': {
            'thresholdMs': 50_000, 'topN': 5,
            'judge': {'command': [sys.executable, '-c', self.STUB],
                      'timeoutSeconds': 10, 'totalBudgetSeconds': 20}}}
        return live._mining_pass(config, [{'trace': doc, 'meta': {}}], rows, execute)

    def test_execute_run_turns_a_judge_answer_into_a_gated_candidate(self):
        section, candidates = self.run_pass(True)
        self.assertEqual((section['findings'], section['judge']['state']), (1, 'ok'))
        item = section['items'][0]
        self.assertEqual((item['wasteMsLow'], item['evidenceRefs']),
                         (100_000, ['trace:t9']))
        self.assertEqual(candidates['t9'][0]['avoidableMs'], 100_000)
        self.assertEqual(candidates['t9'][0]['evidenceRefs'], ['trace:t9'])

    def test_dry_run_never_starts_the_judge(self):
        section, candidates = self.run_pass(False)
        self.assertEqual((section['judge']['state'], section['findings']),
                         ('dry_run', 0))
        self.assertEqual(candidates, {})

    def test_finding_for_a_trace_this_run_did_not_load_is_rejected(self):
        section, candidates = self.run_pass(True, rows={})
        self.assertEqual((section['findings'], candidates), (0, {}))
        self.assertEqual(section['rejected'][0]['reason'], 'evidence_unresolvable')

    def three_brief_inputs(self):
        specs = [('issue-a', 'ta', 300_000),
                 ('issue-b', 'tb', 200_000),
                 ('issue-c', 'tc', 100_000)]
        sources, rows = [], {}
        for task_key, trace_id, duration in specs:
            doc = trace(task_key, trace_id, [attempt('a1', [
                step(1, 1_000, 'tests/run_offline.sh --modules a.b', duration=duration),
                step(2, 400_000, 'tests/run_offline.sh --modules a.b', duration=duration),
            ])])
            sources.append({'trace': doc, 'meta': {}})
            rows[trace_id] = {'task': doc['task'], 'meta': {}, 'outcome': None}
        return sources, rows

    def test_per_brief_all_ok_invokes_one_brief_per_call_in_waste_order(self):
        sources, rows = self.three_brief_inputs()
        seen = []

        def fake_reply(judge, payload):
            self.assertEqual(len(payload['briefs']), 1)
            brief = payload['briefs'][0]
            seen.append((brief['taskKey'], judge['callTimeoutSeconds']))
            return {'findings': [{
                'taskKey': brief['taskKey'],
                'mechanism': mining.MECHANISM,
                'site': {'commandFamily': brief['groups'][0]['family']},
                'confidence': 'high', 'rationale': 'repeated'}]}, None, None

        config = {'efficiencyMining': {
            'thresholdMs': 50_000, 'topN': 5,
            'judge': {'command': [sys.executable, '-c', self.STUB],
                      'timeoutSeconds': 30, 'totalBudgetSeconds': 100}}}
        with patch.object(live, '_mining_judge_reply', fake_reply):
            section, candidates = live._mining_pass(
                config, sources, rows, True, clock=lambda: 0.0)
        self.assertEqual([t for t, _ in seen], ['issue-a', 'issue-b', 'issue-c'])
        self.assertEqual(section['findings'], 3)
        self.assertEqual(set(candidates.keys()), {'ta', 'tb', 'tc'})
        judge = section['judge']
        self.assertEqual(judge['state'], 'ok')
        self.assertIsNone(judge['reason'])
        self.assertEqual((judge['calls'], judge['succeeded'], judge['failed'],
                          judge['skipped'], judge['budgetExhausted']),
                         (3, 3, 0, 0, False))
        self.assertEqual((judge['failures'], judge['skippedTasks']), ([], []))

    def test_single_brief_failure_preserves_other_findings_and_marks_partial(self):
        sources, rows = self.three_brief_inputs()
        modes = [
            ('timeout',
             "import json, sys, time\n"
             "p = json.load(sys.stdin); b = p['briefs'][0]\n"
             "if b['taskKey'] == 'issue-b': time.sleep(2.0)\n"
             "print(json.dumps({'findings': [{'taskKey': b['taskKey'], "
             "'mechanism': 'redundant_test_execution', "
             "'site': {'commandFamily': b['groups'][0]['family']}, "
             "'confidence': 'high', 'rationale': 'repeated'}]}))\n",
             'timeout', 0.3),
            ('invalid_output',
             "import json, sys\n"
             "p = json.load(sys.stdin); b = p['briefs'][0]\n"
             "if b['taskKey'] == 'issue-b': print('not-json'); sys.exit(0)\n"
             "print(json.dumps({'findings': [{'taskKey': b['taskKey'], "
             "'mechanism': 'redundant_test_execution', "
             "'site': {'commandFamily': b['groups'][0]['family']}, "
             "'confidence': 'high', 'rationale': 'repeated'}]}))\n",
             'judge_invalid_output', 10),
            ('judge_degraded',
             "import json, sys\n"
             "p = json.load(sys.stdin); b = p['briefs'][0]\n"
             "if b['taskKey'] == 'issue-b': "
             "print(json.dumps({'reason': 'UNKNOWN: timeout'})); sys.exit(0)\n"
             "print(json.dumps({'findings': [{'taskKey': b['taskKey'], "
             "'mechanism': 'redundant_test_execution', "
             "'site': {'commandFamily': b['groups'][0]['family']}, "
             "'confidence': 'high', 'rationale': 'repeated'}]}))\n",
             'judge_degraded', 10),
        ]
        for label, script, expected_error, timeout_s in modes:
            with self.subTest(mode=label):
                config = {'efficiencyMining': {
                    'thresholdMs': 50_000, 'topN': 5,
                    'judge': {'command': [sys.executable, '-c', script],
                              'timeoutSeconds': timeout_s,
                              'totalBudgetSeconds': 20}}}
                section, candidates = live._mining_pass(config, sources, rows, True)
                self.assertEqual([item['taskKey'] for item in section['items']],
                                 ['issue-a', 'issue-c'])
                self.assertEqual(set(candidates.keys()), {'ta', 'tc'})
                judge = section['judge']
                self.assertEqual(judge['state'], 'partial')
                self.assertEqual((judge['calls'], judge['succeeded'],
                                  judge['failed'], judge['skipped'],
                                  judge['budgetExhausted']),
                                 (3, 2, 1, 0, False))
                self.assertEqual(len(judge['failures']), 1)
                self.assertEqual(judge['failures'][0]['taskKey'], 'issue-b')
                self.assertEqual(judge['failures'][0]['error'], expected_error)

    def test_total_budget_exhaustion_stops_further_calls_and_clamps_timeout(self):
        sources, rows = self.three_brief_inputs()
        now = [0.0]
        invocations = []

        def fake_reply(judge, payload):
            brief = payload['briefs'][0]
            invocations.append((brief['taskKey'], judge['callTimeoutSeconds']))
            # Brief 1 consumes 12s (8s left of 20s); Brief 2 consumes 10s (total 22s).
            now[0] += 12.0 if brief['taskKey'] == 'issue-a' else 10.0
            return {'findings': [{
                'taskKey': brief['taskKey'],
                'mechanism': mining.MECHANISM,
                'site': {'commandFamily': brief['groups'][0]['family']},
                'confidence': 'high', 'rationale': 'repeated'}]}, None, None

        config = {'efficiencyMining': {
            'thresholdMs': 50_000, 'topN': 5,
            'judge': {'command': [sys.executable, '-c', self.STUB],
                      'timeoutSeconds': 15, 'totalBudgetSeconds': 20}}}
        with patch.object(live, '_mining_judge_reply', fake_reply):
            section, candidates = live._mining_pass(
                config, sources, rows, True, clock=lambda: now[0])
        self.assertEqual(invocations, [('issue-a', 15.0), ('issue-b', 8.0)])
        self.assertEqual([item['taskKey'] for item in section['items']],
                         ['issue-a', 'issue-b'])
        self.assertEqual(set(candidates.keys()), {'ta', 'tb'})
        judge = section['judge']
        self.assertEqual(judge['state'], 'partial')
        self.assertEqual(judge['reason'], 'budget_exhausted')
        self.assertEqual((judge['calls'], judge['succeeded'], judge['failed'],
                          judge['skipped'], judge['budgetExhausted']),
                         (2, 2, 0, 1, True))
        self.assertEqual(judge['skippedTasks'], ['issue-c'])

        # Verify _mining_judge_reply narrows both --timeout-seconds and subprocess timeout.
        captured = {}

        def fake_run(command, **kwargs):
            captured['command'] = command
            captured['timeout'] = kwargs['timeout']
            return type('Completed', (), {'returncode': 0, 'stdout': '{"findings": []}'})()

        adapter_judge = {
            'command': live_config.efficiency_judge_command({
                'agent': 'codex', 'model': None, 'reasoningEffort': 'low',
                'timeoutSeconds': 120, 'totalBudgetSeconds': 180}),
            'timeoutSeconds': 120, 'totalBudgetSeconds': 180,
            'callTimeoutSeconds': 8.5,
        }
        with patch.object(live.subprocess, 'run', fake_run):
            reply, err, _ = live._mining_judge_reply(adapter_judge, {'findings': []})
        self.assertEqual((reply, err, captured['timeout']), ({'findings': []}, None, 8.5))
        idx = captured['command'].index('--timeout-seconds')
        self.assertEqual(captured['command'][idx + 1], '8')

    def test_unchanged_brief_is_served_from_the_judge_cache(self):
        doc = trace('issue-8', 't9', [attempt('a1', [
            step(1, 1_000, 'tests/run_offline.sh --modules a.b', duration=100_000),
            step(2, 200_000, 'tests/run_offline.sh --modules a.b', duration=100_000),
        ])])
        sources = [{'trace': doc, 'meta': {}}]
        rows = {'t9': {'task': doc['task'], 'meta': {}, 'outcome': None,
                       'traceId': 't9'}}
        config = {'efficiencyMining': {
            'thresholdMs': 50_000, 'topN': 5, 'windowDays': None,
            'judge': {'command': [sys.executable, '-c', self.STUB],
                      'timeoutSeconds': 10, 'totalBudgetSeconds': 20}}}
        calls = []

        def fake(judge, payload):
            calls.append(payload['briefs'][0]['taskKey'])
            return {'findings': [{
                'taskKey': 'issue-8', 'mechanism': mining.MECHANISM,
                'site': {'commandFamily':
                         payload['briefs'][0]['groups'][0]['family']},
                'confidence': 'high', 'rationale': 'repeated'}]}, None, None

        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(live, '_mining_judge_reply', fake):
                first, _ = live._mining_pass(config, sources, rows, True,
                                             state_dir=tmp)
                second, candidates = live._mining_pass(
                    config, sources, rows, True, state_dir=tmp)
        self.assertEqual(calls, ['issue-8'])
        self.assertEqual((first['cacheHits'], first['cacheMisses'],
                          first['judge']['calls']), (0, 1, 1))
        self.assertEqual((second['cacheHits'], second['cacheMisses'],
                          second['judge']['calls'], second['judge']['state'],
                          second['findings']), (1, 0, 0, 'ok', 1))
        self.assertEqual(candidates['t9'][0]['avoidableMs'], 100_000)

    def test_all_briefs_failing_marks_judge_degraded(self):
        sources, rows = self.three_brief_inputs()
        script = "import json; print(json.dumps({'reason': 'UNKNOWN: timeout'}))"
        config = {'efficiencyMining': {
            'thresholdMs': 50_000, 'topN': 5,
            'judge': {'command': [sys.executable, '-c', script],
                      'timeoutSeconds': 10, 'totalBudgetSeconds': 30}}}
        section, candidates = live._mining_pass(config, sources, rows, True)
        self.assertEqual((section['findings'], candidates), (0, {}))
        judge = section['judge']
        self.assertEqual(judge['state'], 'degraded')
        self.assertEqual(judge['reason'], 'UNKNOWN: timeout')
        self.assertEqual((judge['calls'], judge['succeeded'], judge['failed'],
                          judge['skipped'], judge['budgetExhausted']),
                         (3, 0, 3, 0, False))
        self.assertEqual([f['taskKey'] for f in judge['failures']],
                         ['issue-a', 'issue-b', 'issue-c'])


class DevinAtifEndToEndTests(unittest.TestCase):
    """#610-isomorphic ATIF export: 3 overlapping exec test runs + checkpoint markers."""

    def atif(self):
        def call(call_id, command):
            return {'tool_call_id': call_id, 'function_name': 'exec',
                    'arguments': {'command': command}}

        def result(call_id):
            return {'source_call_id': call_id, 'content': 'OK\nExit code: 0'}

        return {
            'session_id': 'issue-610-mentored', 'schema_version': 'ATIF-v1.7',
            'steps': [
                {'source': 'user', 'message': 'issue #610'},
                {'source': 'agent', 'timestamp': iso(0), 'tool_calls': [
                    call('c1', 'tests/run_offline.sh --modules a.b c.d')]},
                {'timestamp': iso(240), 'observation': {'results': [result('c1')]}},
                {'source': 'agent', 'timestamp': iso(300), 'tool_calls': [
                    call('m1', 'python3 checkpoint.py send --checkpoint milestone'),
                    call('c2', 'tests/run_offline.sh --modules c.d a.b')]},
                {'timestamp': iso(540), 'observation': {'results': [
                    result('c2'), result('m1')]}},
                {'source': 'agent', 'timestamp': iso(600), 'tool_calls': [
                    call('m2', 'orca orchestration send --subject checkpoint:pre-delivery')]},
                {'timestamp': iso(660), 'tool_calls': [
                    call('c3', 'tests/run_offline.sh --modules a.b c.d')],
                 'observation': {'results': [result('m2')]}},
                {'timestamp': iso(840), 'observation': {'results': [result('c3')]}},
            ],
        }

    def test_three_overlapping_exec_runs_produce_the_exact_lower_bound(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'devin-export.json'
            path.write_text(json.dumps(self.atif()))
            session = adapters.parse_devin(path)
        self.assertEqual(session['exit_code_coverage'],
                         {'results': 5, 'with_verdict': 5})
        doc = eff_collect.collect_sessions(
            [session], task_key='issue-610', repo='example/project')
        briefs = mining.build_briefs([doc], threshold_ms=120_000)
        self.assertEqual(len(briefs), 1)
        brief = briefs[0]
        self.assertEqual((brief['taskKey'], brief['wasteMsLow']), ('issue-610', 420_000))
        group = brief['groups'][0]
        self.assertEqual((group['count'], group['scope']), (3, 'targeted'))
        self.assertTrue(group['archiveRepeat'])
        self.assertEqual(group['phases'], ['milestone', 'pre-delivery', 'unknown'])
        self.assertEqual(brief['coverage']['measuredDuration'], 3)


class MiningConfigTests(unittest.TestCase):
    def test_absent_or_disabled_section_is_none(self):
        self.assertIsNone(live_config.normalize_live({})['efficiencyMining'])
        self.assertIsNone(live_config.normalize_live(
            {'efficiencyMining': {'enabled': False}})['efficiencyMining'])

    def test_judge_command_is_regenerated_from_metadata(self):
        section = live_config.normalize_live({'efficiencyMining': {
            'thresholdMs': 60_000, 'topN': 3,
            'judge': {'agent': 'codex', 'model': 'gpt-5',
                      'timeoutSeconds': 60, 'totalBudgetSeconds': 120}}},
            strict=True)['efficiencyMining']
        judge = section['judge']
        self.assertEqual((section['thresholdMs'], section['topN']), (60_000, 3))
        self.assertEqual(judge['command'],
                         live_config.efficiency_judge_command(judge))
        self.assertNotIn('--live', judge['command'])

    def test_invalid_threshold_is_refused_in_strict_mode(self):
        with self.assertRaises(live_config.LiveConfigError):
            live_config.normalize_live(
                {'efficiencyMining': {'thresholdMs': 0}}, strict=True)

    def test_window_days_defaults_to_the_efficiency_policy_period(self):
        section = live_config.normalize_live({
            'efficiencyMining': {'thresholdMs': 60_000},
            'efficiency': {'policy': {'period': '14d'}}},
            strict=True)['efficiencyMining']
        self.assertEqual(section['windowDays'], 14)
        explicit = live_config.normalize_live(
            {'efficiencyMining': {'windowDays': 3}},
            strict=True)['efficiencyMining']
        self.assertEqual(explicit['windowDays'], 3)
        default = live_config.normalize_live(
            {'efficiencyMining': {}}, strict=True)['efficiencyMining']
        self.assertEqual(default['windowDays'], 7)
        with self.assertRaises(live_config.LiveConfigError):
            live_config.normalize_live(
                {'efficiencyMining': {'windowDays': 0}}, strict=True)


if __name__ == '__main__':
    unittest.main()
