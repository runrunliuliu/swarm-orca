"""Incremental discovery index (issue #583, M2): reuse, invalidation, backfill.

Covers the daily-discovery §3/§5 contract: trusted-revision reuse with zero
re-parse/re-detect, version-keyed invalidation at detector granularity,
append/rewrite/binding-change detection, budgeted backfill with pending
coverage, dry-run zero writes, --full-scan bypass and incremental-vs-full
parity. No external services; gh/reviewer are the same fakes as
test_auto_evolve_live.
"""

import hashlib
import json
import shutil
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import auto_evolve_fixture as fixture
import session_fixtures as sessions
import session_retrospective as retrospective
import auto_evolve_detector as failure_detector
import auto_evolve_efficiency_detect as eff_detect
import auto_evolve_incremental as incremental
import auto_evolve_live as live
import auto_evolve_lifecycle as lifecycle
import auto_evolve_replay as failures

GH = """
import json, sys
from pathlib import Path
db = Path(sys.argv[1])
args = sys.argv[2:]
issues = json.loads(db.read_text()) if db.exists() else []
if args[:2] == ['issue', 'list']:
    print(json.dumps(issues))
elif args[:2] == ['issue', 'create']:
    issue = {'number': len(issues) + 1, 'url': 'https://github.com/example/project/issues/%d' % (len(issues) + 1),
             'body': Path(args[args.index('--body-file') + 1]).read_text(),
             'labels': []}
    db.write_text(json.dumps(issues + [issue]))
    print(issue['url'])
elif args[:2] == ['issue', 'view']:
    print(json.dumps(issues[-1]))
else:
    sys.exit(2)
"""

REVIEWER = """
import json, sys
bundle = json.load(sys.stdin)
print(json.dumps({'verdict': 'PASS', 'findings': []}))
"""


class IncrementalCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / 'issues.json'
        self.state = self.root / 'state'
        self.rows = failures.fixture_dataset()
        repo = 'example/project'
        self.config = {
            'github': {'repo': repo,
                       'command': [sys.executable, '-c', GH, str(self.db)]},
            'sources': {'allowedRepos': [repo], 'baselines': {repo: {}}},
            'authorization': {'repo': repo, 'enabled': True, 'dailyCap': 5,
                              'expiresAt': 4102444800000},
            'reviewer': {'command': [sys.executable, '-c', REVIEWER]},
            'efficiency': {
                'policy': {'version': 'v1', 'period': 'daily',
                           'primaryMetric': 'time', 'unit': 'seconds',
                           'floor': 0.001},
                'newCosts': {k: {'value': 0, 'unit': 'seconds'}
                             for k in live.eff_review.COST_KINDS},
                'qualityRisk': {'verificationPlan': ['rerun detector']}}}
        sha = self.rows[0]['trace']['task']['baselineSha']
        self.config['sources']['baselines'][repo]['baselineSha'] = sha
        self.cfg = self.root / 'config.json'
        self.cfg.write_text(json.dumps(self.config))

    def run_once(self, *flags):
        args = live.build_parser().parse_args([
            'run', '--state-dir', str(self.state), '--config', str(self.cfg),
            *flags])
        return live.run_once(args)

    def write_traces(self, name, rows):
        path = self.root / name
        path.write_text(json.dumps(rows))
        return path

    def test_second_execute_run_reuses_everything(self):
        traces = self.write_traces('traces.json', self.rows)
        first = self.run_once('--execute', '--trace', str(traces))
        self.assertTrue(first['incremental'], first.get('mode'))
        self.assertGreater(first['incremental']['calls'].get('parse', 0), 0)
        second = self.run_once('--execute', '--trace', str(traces))
        inc = second['incremental']
        self.assertEqual(inc['calls'].get('parse', 0), 0)
        self.assertEqual(inc['calls'].get('collect', 0), 0)
        self.assertEqual(inc['calls'].get('trajectory', 0), 0)
        self.assertEqual(inc['calls'].get('detect', 0), 0)
        self.assertEqual(inc['calls'].get('analysis', 0), 0)
        self.assertEqual(inc['pending'], 0)
        self.assertGreaterEqual(inc['sources'].get('reused', 0), 1)
        self.assertEqual(second['traces'], first['traces'])
        self.assertEqual(second['groups'], first['groups'])
        self.assertEqual(second['candidates'], first['candidates'])

    def test_detector_version_bump_recomputes_only_that_detector(self):
        traces = self.write_traces('traces.json', self.rows)
        self.run_once('--execute', '--trace', str(traces))
        bumped = dict(failure_detector.detector_versions())
        bumped['quota_admission'] = bumped['quota_admission'] + '-bump'
        with patch.object(failure_detector, 'detector_versions',
                          return_value=bumped):
            report = self.run_once('--execute', '--trace', str(traces))
        # One detector id changed version: it recomputes once per trace;
        # every other failure/efficiency detector and the analysis hit cache.
        self.assertEqual(report['incremental']['calls'].get('detect', 0),
                         len(self.rows))
        self.assertEqual(report['incremental']['calls'].get('analysis', 0), 0)
        self.assertFalse(report['inputErrors'])

    def test_policy_change_recomputes_efficiency_detections_only(self):
        traces = self.write_traces('traces.json', self.rows)
        self.run_once('--execute', '--trace', str(traces))
        self.config['efficiency']['detectorPolicy'] = {'duplicate_read': {}}
        self.cfg.write_text(json.dumps(self.config))
        report = self.run_once('--execute', '--trace', str(traces))
        # detectorPolicy only feeds efficiency detectors: all five recompute
        # once per trace, failure detectors and analysis stay cached.
        self.assertEqual(
            report['incremental']['calls'].get('detect', 0),
            len(self.rows) * len(eff_detect.detector_versions()))
        self.assertEqual(report['incremental']['calls'].get('analysis', 0), 0)

    def test_backfill_budget_pends_then_completes(self):
        half = len(self.rows) // 2
        first_file = self.write_traces('a.json', self.rows[:half])
        second_file = self.write_traces('b.json', self.rows[half:])
        self.config['sources']['backfillBudget'] = 1
        self.cfg.write_text(json.dumps(self.config))
        first = self.run_once('--execute', '--trace', str(first_file),
                              '--trace', str(second_file))
        inc = first['incremental']
        self.assertEqual(inc['pending'], 1)
        self.assertIn('backfill_incomplete', first['degradedReasons'])
        second = self.run_once('--execute', '--trace', str(first_file),
                               '--trace', str(second_file))
        inc = second['incremental']
        self.assertEqual(inc['pending'], 0)
        # Only the previously pending file parsed this run.
        self.assertEqual(inc['calls'].get('parse', 0), 1)
        self.assertEqual(second['traces'], len(self.rows))

    def test_dry_run_never_writes_the_index(self):
        traces = self.write_traces('traces.json', self.rows)
        index_file = incremental.index_path(self.state)
        report = self.run_once('--trace', str(traces))
        self.assertEqual(report['mode'], 'dry-run')
        self.assertFalse(index_file.exists())
        self.run_once('--execute', '--trace', str(traces))
        self.assertTrue(index_file.is_file())
        before = hashlib.sha256(index_file.read_bytes()).hexdigest()
        self.run_once('--trace', str(traces))
        after = hashlib.sha256(index_file.read_bytes()).hexdigest()
        self.assertEqual(before, after)

    def test_full_scan_bypasses_index_and_row_cache(self):
        traces = self.write_traces('traces.json', self.rows)
        self.run_once('--execute', '--trace', str(traces))
        calls = {'failure': 0, 'efficiency': 0}
        real_failure = failure_detector.detect
        real_eff = eff_detect.detect

        def counting_failure(detector_id, doc, **kwargs):
            calls['failure'] += 1
            return real_failure(detector_id, doc, **kwargs)

        def counting_eff(detector_id, doc, **kwargs):
            calls['efficiency'] += 1
            return real_eff(detector_id, doc, **kwargs)

        rows = len(self.rows)
        expected = rows * (len(failure_detector.detector_versions())
                           + len(eff_detect.detector_versions()))
        with patch.object(failure_detector, 'detect', counting_failure), \
                patch.object(eff_detect, 'detect', counting_eff):
            full = self.run_once('--execute', '--full-scan',
                                 '--trace', str(traces))
        self.assertIsNone(full['incremental'])
        self.assertEqual(calls['failure'] + calls['efficiency'], expected)
        calls = {'failure': 0, 'efficiency': 0}
        with patch.object(failure_detector, 'detect', counting_failure), \
                patch.object(eff_detect, 'detect', counting_eff):
            normal = self.run_once('--execute', '--trace', str(traces))
        self.assertEqual(calls['failure'] + calls['efficiency'], 0)
        self.assertEqual(full['traces'], normal['traces'])
        self.assertEqual(full['groups'], normal['groups'])

    def test_same_size_marker_rewrite_is_detected(self):
        path = self.root / 'session.jsonl'
        path.write_text('{"a": 1}\n' * 4)
        marker = incremental.file_marker(path)
        self.assertIsNotNone(marker)
        path.write_text('{"b": 2}\n' * 4)  # identical byte length
        self.assertNotEqual(marker['revision'],
                            incremental.file_marker(path)['revision'])
        path.write_text('{"a": 1}\n' * 5)  # append
        self.assertNotEqual(marker['revision'],
                            incremental.file_marker(path)['revision'])
        directory = self.root / 'taskdir'
        (directory / 'events').mkdir(parents=True)
        (directory / 'task.json').write_text('{}')
        (directory / 'events' / '000001-x.json').write_text('{}')
        dir_marker = incremental.dir_marker(directory)
        (directory / 'events' / '000002-y.json').write_text('{}')
        self.assertNotEqual(dir_marker['revision'],
                            incremental.dir_marker(directory)['revision'])
        (directory / 'events' / '000002-y.json').write_text('{"z": 0}')
        self.assertNotEqual(dir_marker['revision'],
                            incremental.dir_marker(directory)['revision'])


class HostSessionCase(unittest.TestCase):
    """Ledger + bound pi session through the real discover path."""

    WORKTREE = sessions.WORKTREE
    WORKTREE2 = '/scratch/workspaces/swarm-orca/issue-90-extra'
    budget = None
    extra_worktrees = ()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = self.root / 'state'
        self.db = self.root / 'issues.json'
        repo = 'example/project'
        self.config = {
            'github': {'repo': repo,
                       'command': [sys.executable, '-c', GH, str(self.db)]},
            'sources': {'allowedRepos': [repo],
                        'baselines': {repo: {'baselineSha': 'b' * 40}},
                        'sessionRoots': {'pi': [str(self.root)]}},
            'authorization': {'repo': repo, 'enabled': True, 'dailyCap': 5,
                              'expiresAt': 4102444800000},
            'reviewer': {'command': [sys.executable, '-c', REVIEWER]},
            'efficiency': {
                'policy': {'version': 'v1', 'period': 'daily',
                           'primaryMetric': 'time', 'unit': 'seconds',
                           'floor': 0.001},
                'newCosts': {k: {'value': 0, 'unit': 'seconds'}
                             for k in live.eff_review.COST_KINDS},
                'qualityRisk': {'verificationPlan': ['rerun detector']}}}
        if self.budget is not None:
            self.config['sources']['backfillBudget'] = self.budget
        request = fixture.params(issue=89)
        self.task = lifecycle.task_record(request)
        self.ref = self._reserve(request)
        self._write_host()
        folder = self.root / retrospective.pi_slug(self.WORKTREE)
        sessions.write_jsonl(folder / 'one.jsonl', sessions.pi_session())
        empty = self.root / 'devin-empty'
        empty.mkdir(exist_ok=True)
        # The agy adapter treats a missing brain/ dir as an unreadable store;
        # give every fake root the layout its agent expects.
        (empty / 'brain').mkdir(exist_ok=True)
        self.empty_roots = {agent: str(empty) for agent in
                            ('trae', 'codex', 'codex-ark', 'agy',
                             'codebuddy')}
        self.empty_roots['pi'] = str(self.root)
        self.empty_roots['devin'] = str(empty)

    def _reserve(self, request, worktree=None):
        task = lifecycle.task_record(request)
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.state, ref, task, {
            'origin': 'auto_refill', 'runtimeId': 'runtime-test',
            'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                               'profile': 'default', 'modelId': 'model',
                               'poolId': 'pool'},
            'quotaOpening': fixture.snapshot(fixture.window()),
            'retryAuthorized': False})
        path = worktree or self.WORKTREE
        lifecycle.record_worktree(self.state, ref, {'result': {
            'worktree': {'id': 'repo-test::' + path, 'path': path}}})
        return ref

    def _write_host(self):
        repo = 'example/project'
        host = {'schemaVersion': 1, 'stateDir': str(self.state),
                'repo': 'id:repo-test', 'projectId': 'github:' + repo,
                'providerIdentity': self.task['providerIdentity'],
                'live': {}}
        # host['live'] must carry the whole live config, not just sources.
        host['live'] = dict(self.config,
                            sources=dict(self.config['sources'],
                                         sessionRoots={
                                             'pi': [str(self.root)],
                                             'devin': str(
                                                 self.root
                                                 / 'devin-empty')}))
        self.host_path = self.root / 'auto-evolve-host.json'
        self.host_path.write_text(json.dumps(host))

    def _session_file(self):
        return (self.root / retrospective.pi_slug(self.WORKTREE)
                / 'one.jsonl')

    def _task_dirs(self):
        tasks = self.state / 'ledger' / 'tasks'
        return sorted(p for p in tasks.iterdir() if p.is_dir()) \
            if tasks.is_dir() else []

    def run_host(self, *flags):
        args = live.build_parser().parse_args([
            'run', '--execute', '--host-config', str(self.host_path),
            '--state-dir', str(self.state), *flags])
        roots = dict(self.empty_roots)
        worktrees = {self.WORKTREE, *self.extra_worktrees}
        with patch.object(live.live_sessions, '_worktrees',
                          return_value=(worktrees, False)), \
                patch.object(live.live_sessions, 'default_roots',
                             return_value=roots):
            return live.run_once(args)

    def test_ledger_and_session_reuse_then_recompute_on_append(self):
        reports = [self.run_host()]
        # A tight backfillBudget warms the index over several generations;
        # an unlimited budget is warm after the first run.
        while reports[-1]['incremental']['pending'] and len(reports) < 15:
            reports.append(self.run_host())
        if self.budget is None:
            inc = reports[0]['incremental']
            self.assertEqual(inc['pending'], 0)
            self.assertGreaterEqual(inc['sources'].get('added', 0), 2)
        first = reports[-1]
        self.assertEqual(first['incremental']['pending'], 0)
        second = self.run_host()
        inc = second['incremental']
        # Ledger collect, session parse and trajectory all hit cache.
        self.assertEqual(inc['calls'].get('collect', 0), 0)
        self.assertEqual(inc['calls'].get('parse', 0), 0)
        self.assertEqual(inc['calls'].get('trajectory', 0), 0)
        self.assertGreaterEqual(inc['sources'].get('reused', 0), 3)
        self.assertEqual(second['traces'], first['traces'])
        # Appending one ledger event must not reparse sessions: the same
        # worktree binding is recorded again, changing only the marker.
        lifecycle.record_worktree(self.state, self.ref, {'result': {
            'worktree': {'id': 'repo-test::' + self.WORKTREE,
                         'path': self.WORKTREE}}})
        third = self.run_host()
        inc = third['incremental']
        self.assertGreaterEqual(inc['calls'].get('collect', 0), 1)
        self.assertEqual(inc['sources'].get('recomputed', 0), 1)
        self.assertEqual(inc['calls'].get('parse', 0), 0)
        self.assertEqual(inc['calls'].get('trajectory', 0), 0)
        # A second task binding the same worktree makes the binding
        # non-unique: the session reparses once as an observation.
        other = fixture.params(attempt='attempt-2', issue=90)
        other_task = lifecycle.task_record(other)
        other_ref = lifecycle.attempt_ref(other)
        lifecycle.reserve(self.state, other_ref, other_task, {
            'origin': 'auto_refill', 'runtimeId': 'runtime-test',
            'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                               'profile': 'default', 'modelId': 'model',
                               'poolId': 'pool'},
            'quotaOpening': fixture.snapshot(fixture.window()),
            'retryAuthorized': False})
        lifecycle.record_worktree(self.state, other_ref, {'result': {
            'worktree': {'id': 'repo-test::' + self.WORKTREE,
                         'path': self.WORKTREE}}})
        fourth = self.run_host()
        inc = fourth['incremental']
        self.assertGreaterEqual(inc['calls'].get('parse', 0), 1)
        self.assertGreater(fourth['summary']['sessionsObservedOnly'],
                           third['summary']['sessionsObservedOnly'])


class DevinDbFallbackTests(unittest.TestCase):
    """devin-db sources always re-read one consistent snapshot (fallback)."""

    def test_db_source_never_reuses_and_sees_late_updates(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        db_path = root / 'sessions.db'
        with sqlite3.connect(db_path) as db:
            db.execute('CREATE TABLE sessions(id, working_directory,'
                       ' main_chain_id)')
            db.execute('CREATE TABLE message_nodes('
                       'node_id, session_id, parent_node_id, created_at,'
                       ' chat_message)')
            db.execute('INSERT INTO sessions VALUES (?, ?, ?)',
                       ('s1', '/scratch/work', 2))
            db.executemany(
                'INSERT INTO message_nodes VALUES (?, ?, ?, ?, ?)', [
                    (0, 's1', None, 1700000000, json.dumps(
                        {'role': 'user', 'content': 'Fix issue #89'})),
                    (1, 's1', 0, 1700000001, json.dumps(
                        {'role': 'assistant', 'content': '', 'tool_calls': repr(
                            [{'id': 'c1', 'name': 'exec',
                              'arguments': {'command': 'cat x'}}])})),
                    (2, 's1', 1, 1700000002, json.dumps(
                        {'role': 'tool', 'tool_call_id': 'c1',
                         'content': 'same output'})),
                ])
        index = incremental.open_index(root / 'state', writable=True,
                                       scope='test')
        self.addCleanup(index.close)
        meta = {'session_id': 's1'}
        errors = []
        stats = index.stats
        row1, bound1, _ = live.live_sessions._session_row(
            index, 'devin-db', '%s#s1' % db_path, meta, None, None, errors)
        row2, bound2, _ = live.live_sessions._session_row(
            index, 'devin-db', '%s#s1' % db_path, meta, None, None, errors)
        self.assertEqual(stats.calls.get('parse'), 2)
        self.assertEqual(stats.reasons.get('db_consistent_snapshot'), 2)
        self.assertEqual(stats.status.get('fallback'), 2)
        # A same-length late UPDATE is picked up on the very next parse.
        with sqlite3.connect(db_path) as db:
            db.execute("UPDATE message_nodes SET chat_message = "
                       "replace(chat_message, 'same output', 'same OutPut')"
                       " WHERE session_id = 's1'")
        row3, _, _ = live.live_sessions._session_row(
            index, 'devin-db', '%s#s1' % db_path, meta, None, None, errors)
        self.assertNotEqual(row1['sha256'], row3['sha256'])


class HostBudgetCase(HostSessionCase):
    """backfillBudget=1: pending work must still make progress every run."""

    budget = 1

    def test_two_ledger_tasks_and_session_complete_over_generations(self):
        self._reserve(fixture.params(attempt='attempt-2', issue=90),
                      worktree=self.WORKTREE2)
        reports = [self.run_host() for _ in range(6)]
        pendings = [r['incremental']['pending'] for r in reports]
        self.assertEqual(pendings[-1], 0)
        self.assertTrue(any(p < pendings[0] for p in pendings[1:]))
        # Once warm, every layer reuses: no collect, parse or trajectory work.
        last = reports[-1]['incremental']
        self.assertEqual(last['calls'].get('collect', 0), 0)
        self.assertEqual(last['calls'].get('parse', 0), 0)
        self.assertEqual(last['calls'].get('trajectory', 0), 0)
        self.assertGreaterEqual(last['sources'].get('reused', 0), 4)
        # Two ledger traces plus the bound session trajectory.
        self.assertEqual(reports[-1]['traces'], 3)

    def test_observation_sessions_never_starve_backfill(self):
        obs = '/scratch/workspaces/swarm-orca/issue-777-observe'
        self.extra_worktrees = (obs,)
        folder = self.root / retrospective.pi_slug(obs)
        sessions.write_jsonl(folder / 'obs.jsonl', sessions.pi_session())
        reports = []
        for _ in range(6):
            reports.append(self.run_host())
            if reports[-1]['incremental']['pending'] == 0:
                break
        self.assertEqual(reports[-1]['incremental']['pending'], 0)
        last = reports[-1]
        # The unbound observation reparses and re-collects every run by
        # design, yet never consumed the budget that the ledger and the
        # bound session needed.
        self.assertGreaterEqual(last['incremental']['calls'].get('parse', 0),
                                1)
        self.assertGreaterEqual(
            last['incremental']['calls'].get('trajectory', 0), 1)
        self.assertEqual(last['incremental']['calls'].get('collect', 0), 0)
        self.assertGreaterEqual(last['summary']['sessionsObservedOnly'], 1)
        self.assertGreaterEqual(last['summary']['sessionsLedgerBound'], 1)


class HostInvalidationCase(HostSessionCase):
    """Fingerprint bumps, unreadable members and binding-inventory failure."""

    def test_parser_pipeline_and_collector_bumps_hit_only_their_layer(self):
        self.run_host()
        with patch.object(incremental, 'parser_fingerprint',
                          return_value='parser-bump'):
            bumped = self.run_host()
        inc = bumped['incremental']
        # Session row + trajectory both key on the parser fingerprint.
        self.assertGreaterEqual(inc['calls'].get('parse', 0), 1)
        self.assertGreaterEqual(inc['calls'].get('trajectory', 0), 1)
        # The ledger record keys on the pipeline fingerprint: untouched.
        self.assertEqual(inc['calls'].get('collect', 0), 0)
        # A patched fingerprint is persisted with the artifacts it produced,
        # so the run after the patch heals that one layer back — absorb it
        # before asserting the next layer in isolation.
        self.run_host()
        with patch.object(incremental, 'live_pipeline_fingerprint',
                          return_value='pipeline-bump'):
            pipelined = self.run_host()
        inc = pipelined['incremental']
        self.assertGreaterEqual(inc['calls'].get('collect', 0), 1)
        self.assertEqual(inc['calls'].get('parse', 0), 0)
        self.assertEqual(inc['calls'].get('trajectory', 0), 0)
        self.run_host()
        with patch.object(incremental, 'collector_fingerprint',
                          return_value='collector-bump'):
            collected = self.run_host()
        inc = collected['incremental']
        self.assertGreaterEqual(inc['calls'].get('trajectory', 0), 1)
        self.assertEqual(inc['calls'].get('collect', 0), 0)
        self.assertEqual(inc['calls'].get('parse', 0), 0)

    def test_efficiency_detect_bump_reruns_only_that_detector(self):
        """A detect-module source edit plus one detector_versions() bump must
        recompute exactly that detector per trace — every code fingerprint,
        every upstream layer and the analysis cache stay untouched."""
        self.run_host()
        warm = self.run_host()
        self.assertEqual(warm['incremental']['calls'], {})
        fingerprints = (incremental.parser_fingerprint,
                        incremental.collector_fingerprint,
                        incremental.live_pipeline_fingerprint,
                        incremental.efficiency_fingerprint)
        before = {fn.__name__: fn() for fn in fingerprints}
        real_digest = incremental._module_source_digest
        real_versions = eff_detect.detector_versions()
        bumped_versions = dict(real_versions)
        bumped_versions['duplicate_read'] = 'duplicate_read.v9-bump'

        def bumped_source(name):
            digest = real_digest(name)
            if name == 'auto_evolve_efficiency_detect':
                return incremental._digest([digest, 'source-edit'])
            return digest

        # lru_caches make an in-process patch invisible; clearing them after
        # swapping the source digest reproduces exactly what a fresh process
        # computes after the file really changed.
        def clear_caches():
            incremental.code_fingerprint.cache_clear()
            for fn in fingerprints:
                fn.cache_clear()

        source_patcher = patch.object(incremental, '_module_source_digest',
                                      side_effect=bumped_source)
        version_patcher = patch.object(eff_detect, 'detector_versions',
                                       return_value=bumped_versions)
        source_patcher.start()
        version_patcher.start()
        try:
            clear_caches()
            during = {fn.__name__: fn() for fn in fingerprints}
            bumped = self.run_host()
        finally:
            version_patcher.stop()
            source_patcher.stop()
            clear_caches()
        # Detection is versioned through detector_versions(), never through
        # code fingerprints — even the analysis fingerprint must not move.
        for name, value in during.items():
            self.assertEqual(value, before[name], name)
        inc = bumped['incremental']
        calls = inc['calls']
        for layer in ('collect', 'enumerate', 'parse', 'trajectory',
                      'analysis'):
            self.assertEqual(calls.get(layer, 0), 0, layer)
        # Only the bumped detector's artifact misses: one detect call per
        # trace row, nothing else.
        self.assertEqual(calls.get('detect', 0), bumped['traces'])
        self.assertGreaterEqual(inc['sources'].get('reused', 0), 2)

    def test_unreadable_session_suspends_worktree_and_recovers(self):
        first = self.run_host()
        self.assertEqual(first['traces'], 2)
        target = self._session_file()
        target.chmod(0)
        try:
            denied = self.run_host()
        finally:
            target.chmod(0o644)
        inc = denied['incremental']
        self.assertGreaterEqual(inc['sources'].get('unreadable', 0), 1)
        self.assertGreaterEqual(inc['reasons'].get('transcript_permission',
                                                 0), 1)
        self.assertGreaterEqual(inc['pending'], 1)
        self.assertEqual(denied['traces'], 1)
        recovered = self.run_host()
        self.assertEqual(recovered['incremental']['pending'], 0)
        self.assertEqual(recovered['traces'], 2)
        # Deletion is a different reason and also suspends, never "ends":
        # a file the store scan still lists but that is gone before the
        # read must not be mistaken for a completed session set.
        ghost = str(self.root / 'vanished.jsonl')
        target.unlink()
        real_discover = retrospective.discover

        def ghosted(roots, path, agents=None):
            found, stores = real_discover(roots, path, agents=agents)
            if agents == ['pi']:
                found.append(('pi', ghost, {}))
            return found, stores

        with patch.object(retrospective, 'discover', ghosted):
            vanished = self.run_host()
        inc = vanished['incremental']
        self.assertGreaterEqual(
            inc['reasons'].get('transcript_vanished', 0), 1)
        self.assertGreaterEqual(inc['pending'], 1)
        self.assertEqual(vanished['traces'], 1)
        sessions.write_jsonl(target, sessions.pi_session())
        restored = self.run_host()
        self.assertEqual(restored['traces'], 2)

    def test_corrupt_task_fails_binding_inventory_closed(self):
        first = self.run_host()
        self.assertGreaterEqual(first['summary']['sessionsLedgerBound'], 1)
        other = fixture.params(attempt='attempt-2', issue=90)
        other_ref = self._reserve(other, worktree=self.WORKTREE)
        # Same worktree as the first task, but its task.json is corrupt:
        # the binding scan cannot complete, so NO binding may look unique.
        other_dir = self.state / 'ledger' / 'tasks' / other_ref['taskKey']
        (other_dir / 'task.json').write_text('{corrupt')
        second = self.run_host()
        self.assertEqual(second['summary']['sessionsLedgerBound'], 0)
        self.assertGreaterEqual(second['summary']['sessionsObservedOnly'],
                                1)
        self.assertTrue(any('bindings_incomplete' in str(err)
                            for err in second['inputErrors']))
        # Repair the file: the next run re-binds the session.
        (other_dir / 'task.json').write_text(
            json.dumps(lifecycle.task_record(other)))
        third = self.run_host()
        # Two tasks now share the worktree: the binding is genuinely
        # non-unique, so the session stays an observation — correctly.
        self.assertEqual(third['summary']['sessionsLedgerBound'], 0)
        self.assertGreaterEqual(third['summary']['sessionsObservedOnly'],
                                1)
        self.assertFalse(any('bindings_incomplete' in str(err)
                             for err in third['inputErrors']))


class HostGenerationsCase(HostSessionCase):
    """Registry lifecycle: warm generations, deletion, empty-scan clear."""

    def test_warm_generations_then_source_removal(self):
        first = self.run_host()
        second = self.run_host()
        self.assertEqual(second['incremental']['calls'], {})
        third = self.run_host()
        self.assertEqual(third['incremental']['calls'], {})
        self.assertEqual(third['traces'], first['traces'])
        # Removing the ledger task must surface as a removed source and drop
        # its contribution; the session degrades to observation-only.
        for task_dir in self._task_dirs():
            shutil.rmtree(task_dir)
        fourth = self.run_host()
        inc = fourth['incremental']
        self.assertGreaterEqual(inc['removedTotal'], 1)
        self.assertEqual(fourth['summary']['sessionsLedgerBound'], 0)
        self.assertGreaterEqual(fourth['summary']['sessionsObservedOnly'],
                                1)
        # A fully empty scan still clears the previous registry generation.
        fifth = self.run_host()
        self.assertEqual(fifth['incremental']['removedTotal'], 0)


class IndexRegistryTests(unittest.TestCase):
    """Source registry staging: atomic swap, rollback, empty-scan clear."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name) / 'state'

    def test_uncommitted_generation_rolls_back(self):
        index = incremental.open_index(self.state, writable=True,
                                       scope='s', budget=10)
        index.artifact_put('k', 'a', {'x': 1})
        index.source_put('ledger', 't', {'v': 1})
        index.close()  # crash before commit: nothing may persist
        index = incremental.open_index(self.state, writable=True,
                                       scope='s', budget=10)
        self.assertIsNone(index.artifact_get('k', 'a'))
        self.assertIsNone(index.source_get('ledger', 't'))
        index.artifact_put('k', 'a', {'x': 1})
        index.source_put('ledger', 't', {'v': 1})
        index.commit()
        index.close()
        index = incremental.open_index(self.state, writable=False,
                                       scope='s')
        self.assertEqual(index.artifact_get('k', 'a'), {'x': 1})
        self.assertEqual(index.source_get('ledger', 't'), {'v': 1})
        index.close()

    def test_source_get_sees_committed_rows_until_flush(self):
        index = incremental.open_index(self.state, writable=True,
                                       scope='s', budget=10)
        index.source_put('ledger', 'old', {'v': 0})
        index.commit()
        index.close()
        index = incremental.open_index(self.state, writable=True,
                                       scope='s', budget=10)
        index.source_put('ledger', 'new', {'v': 1})
        # The first staged put must not blind reads of the committed
        # generation — the budget-starvation bug this staging prevents.
        self.assertEqual(index.source_get('ledger', 'old'), {'v': 0})
        index.commit()
        index.close()
        index = incremental.open_index(self.state, writable=False,
                                       scope='s')
        self.assertIsNone(index.source_get('ledger', 'old'))
        self.assertEqual(index.source_get('ledger', 'new'), {'v': 1})
        index.close()

    def test_empty_scan_clears_previous_generation(self):
        index = incremental.open_index(self.state, writable=True,
                                       scope='s', budget=10)
        index.source_put('ledger', 't', {'v': 1})
        index.commit()
        index.close()
        index = incremental.open_index(self.state, writable=True,
                                       scope='s', budget=10)
        index.commit()  # zero sources staged: registry must still clear
        index.close()
        index = incremental.open_index(self.state, writable=False,
                                       scope='s')
        self.assertIsNone(index.source_get('ledger', 't'))
        self.assertEqual(index.prior_sources(), set())
        index.close()


class ReproductionCacheTests(unittest.TestCase):
    """Baseline reproduction verdicts: artifact reuse + branch advance."""

    def test_verdict_cached_per_baseline_pair_and_advances(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        state = Path(tmp.name) / 'state'
        index = incremental.open_index(state, writable=True, scope='s',
                                       budget=10)
        self.addCleanup(index.close)
        stats = incremental.Stats()
        candidate = {'mechanism': 'quota_below_reserve',
                     'repo': 'example/project'}
        meta = {'repo': 'example/project'}
        config = {'baselines': {'example/project': {
            'repoPath': str(tmp.name)}}}
        calls = []

        def fake(repo_path, observed, current, paths):
            calls.append((repo_path, observed, current))
            return False, 'not_ancestor'

        with patch.object(live, '_ancestor_reproduction', fake):
            first = live._reproduction_verdict(
                candidate, 'a' * 40, 'b' * 40, meta, config, None,
                index=index, stats=stats)
            again = live._reproduction_verdict(
                candidate, 'a' * 40, 'b' * 40, meta, config, None,
                index=index, stats=stats)
            advanced = live._reproduction_verdict(
                candidate, 'a' * 40, 'c' * 40, meta, config, None,
                index=index, stats=stats)
        self.assertEqual(first[0], False)
        self.assertEqual(again[0], False)
        self.assertEqual(advanced[0], False)
        # Same pair hits the artifact; a moved baseline is a new pair.
        self.assertEqual(len(calls), 2)
        self.assertEqual(stats.calls.get('reproduction'), 2)


if __name__ == '__main__':
    unittest.main()
