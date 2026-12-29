"""Local subprocess contract for the M4 discovery CLI. No external services."""

import copy
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import auto_evolve_fixture as fixture
import session_fixtures as sessions
import session_retrospective as retrospective
import auto_evolve_efficiency_detect as detect
import auto_evolve_efficiency_replay as efficiency
import auto_evolve_live as live
import auto_evolve_replay as failures


REVIEWER = """
import json, sys
bundle = json.load(sys.stdin)
if 'draft' in bundle:
    assert bundle['baselineSha'] == sys.argv[1]
    assert bundle['draftDigest'] and bundle['evidenceVersion']
else:
    assert not {'draft', 'author', 'score', 'draftDigest'} & bundle.keys()
    assert bundle['evidence'][0]['snapshot']['cases']
print(json.dumps({'verdict': 'PASS', 'findings': []}))
"""

GH = """
import json, sys
from pathlib import Path
db = Path(sys.argv[1])
args = sys.argv[2:]
issues = json.loads(db.read_text()) if db.exists() else []
if args[:2] == ['issue', 'list']:
    assert args[args.index('--state') + 1] == 'all'
    print(json.dumps(issues))
elif args[:2] == ['issue', 'create']:
    issue = {'number': len(issues) + 1, 'url': 'https://github.com/example/project/issues/%d' % (len(issues) + 1),
             'body': Path(args[args.index('--body-file') + 1]).read_text(),
             'labels': [args[i+1] for i, a in enumerate(args) if a == '--label']}
    db.write_text(json.dumps(issues + [issue]))
    print(issue['url'])
elif args[:2] == ['issue', 'view']:
    assert not db.with_suffix('.lost').exists()
    print(json.dumps(issues[-1]))
else:
    sys.exit(2)
"""


class LiveRunnerCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / 'issues.json'
        self.state = self.root / 'state'
        self.rows = failures.fixture_dataset()
        repo = 'example/project'
        self.config = {
            'github': {'repo': repo, 'command': [sys.executable, '-c', GH, str(self.db)]},
            'sources': {'allowedRepos': [repo], 'baselines': {repo: {}}},
            'authorization': {'repo': repo, 'enabled': True, 'dailyCap': 1,
                              'expiresAt': 4102444800000},
            'efficiency': {
                'policy': {'version': 'v1', 'period': 'daily', 'primaryMetric': 'time',
                           'unit': 'seconds', 'floor': 0.001},
                'newCosts': {k: {'value': 0, 'unit': 'seconds'}
                             for k in live.eff_review.COST_KINDS},
                'qualityRisk': {'verificationPlan': ['rerun detector']}}}

    def run_batch(self, *flags, reviewer=REVIEWER):
        sha = self.rows[0]['trace']['task']['baselineSha']
        self.config['sources']['baselines']['example/project']['baselineSha'] = sha
        self.config['reviewer'] = {'command': [sys.executable, '-c', reviewer, sha]}
        cfg, traces = self.root / 'config', self.root / 'traces'
        cfg.write_text(json.dumps(self.config))
        traces.write_text(json.dumps(self.rows))
        args = live.build_parser().parse_args([
            'run', '--state-dir', str(self.state), '--config', str(cfg),
            '--trace', str(traces), *flags])
        return live.run_once(args)

    def test_host_separates_repository_observations_from_ledger_sessions(self):
        request = fixture.params(issue=89)
        task = live.lifecycle.task_record(request)
        ref = live.lifecycle.attempt_ref(request)
        live.lifecycle.reserve(self.state, ref, task, {})
        live.lifecycle.record_worktree(self.state, ref, {'result': {'worktree': {
            'id': 'repo-test::' + sessions.WORKTREE, 'path': sessions.WORKTREE}}})
        host = {'schemaVersion': 1, 'stateDir': str(self.state), 'repo': task['repo'],
                'projectId': 'github:example/project', 'providerIdentity': task['providerIdentity'],
                'authorizationFile': str(self.root / 'launch.json'),
                'live': {'sources': {'sessionRoots': {
                    'pi': [str(self.root), str(self.root)], 'devin': str(self.root)}}}}
        (self.root / 'auto-evolve-host.json').write_text(json.dumps(host))
        folder = self.root / retrospective.pi_slug(sessions.WORKTREE)
        sessions.write_jsonl(folder / 'one.jsonl', sessions.pi_session())
        sessions.write_jsonl(folder / 'other.jsonl', sessions.pi_session(user_text='issue #90'))
        archived = '/scratch/archived'
        db = sqlite3.connect(self.root / 'sessions.db')
        db.execute('CREATE TABLE sessions(id, working_directory)')
        db.executemany('INSERT INTO sessions VALUES (?, ?)', [('a', archived), ('b', '/other')])
        db.commit()
        db.close()
        (self.root / 'transcripts').mkdir()
        (self.root / 'transcripts/a.json').write_text(json.dumps({
            'session_id': 'a', 'schema_version': 'ATIF-v1.7',
            'steps': [{'timestamp': sessions.iso(1), 'tool_calls': [{'function_name': 'read'}]}]}))
        with patch.dict(os.environ, ORCA_USER_DATA_PATH=str(self.root), DEVIN_HOME=str(self.root / 'other')), \
                patch.object(retrospective, 'default_roots', return_value={'pi': str(self.root / 'other')}), \
                patch.object(live.live_sessions, '_worktrees', return_value=({archived}, False)):
            report = live.run_once(live.build_parser().parse_args(['run', '--execute']))
        self.assertEqual(report['summary']['agentSessions'], {'pi': 2, 'devin': 1})
        self.assertEqual(report['summary']['sessionsLedgerBound'], 1)
        self.assertEqual(report['summary']['sessionsObservedOnly'], 2)
        self.assertEqual(report['traces'], 4)
        self.assertFalse(report['inputErrors'])
        self.assertIn('authorization_missing', report['degradedReasons'])
        self.assertFalse((self.state / 'live').exists())

    def test_codebuddy_discovery_binds_ledger_session_and_hits_duplicate_read(self):
        request = fixture.params(issue=89)
        task = live.lifecycle.task_record(request)
        ref = live.lifecycle.attempt_ref(request)
        live.lifecycle.reserve(self.state, ref, task, {})
        live.lifecycle.record_worktree(self.state, ref, {'result': {'worktree': {
            'id': 'repo-test::' + sessions.WORKTREE, 'path': sessions.WORKTREE}}})
        cbroot = self.root / 'codebuddy'
        host = {'schemaVersion': 1, 'stateDir': str(self.state), 'repo': task['repo'],
                'projectId': 'github:example/project',
                'providerIdentity': task['providerIdentity'],
                'authorizationFile': str(self.root / 'launch.json'),
                'live': {'sources': {'sessionRoots': {'codebuddy': [str(cbroot)]}}}}
        (self.root / 'auto-evolve-host.json').write_text(json.dumps(host))
        reads = [
            {'call_id': 'r1', 'name': 'Read',
             'arguments': {'file_path': 'swarm/x.py', 'offset': 1, 'limit': 20},
             'output': 'same body', 'status': 'completed', 'duration_ms': 25},
            {'call_id': 'r2', 'name': 'Read',
             'arguments': {'file_path': 'swarm/x.py', 'offset': 1, 'limit': 20},
             'output': 'same body', 'status': 'completed', 'duration_ms': 30},
        ]
        sessions.write_jsonl(cbroot / 'encoded-bucket' / 'cb-bound.jsonl',
                             sessions.codebuddy_session(session_id='cb-bound',
                                                        user_text='fix issue #89',
                                                        tools=reads))
        sessions.write_jsonl(cbroot / 'encoded-bucket' / 'cb-mismatch.jsonl',
                             sessions.codebuddy_session(session_id='cb-mismatch',
                                                        user_text='fix issue #7'))
        unbound_path = '/scratch/unregistered-worktree'
        sessions.write_jsonl(cbroot / 'other-bucket' / 'cb-unbound.jsonl',
                             sessions.codebuddy_session(session_id='cb-unbound',
                                                        cwd=unbound_path,
                                                        user_text='fix issue #89'))
        with patch.dict(os.environ, ORCA_USER_DATA_PATH=str(self.root)), \
                patch.object(live.live_sessions, 'default_roots',
                             return_value={'codebuddy': str(cbroot),
                                           'devin': str(self.root / 'devin-empty')}), \
                patch.object(live.live_sessions, '_worktrees',
                             return_value=({sessions.WORKTREE, unbound_path}, False)):
            report = live.run_once(live.build_parser().parse_args(['run']))
        self.assertEqual(report['summary']['agentSessions'], {'codebuddy': 3})
        self.assertEqual(report['summary']['sessionsLedgerBound'], 1)
        self.assertEqual(report['summary']['sessionsObservedOnly'], 2)
        self.assertFalse(report['inputErrors'])
        read_status = report['detectionCounts']['statuses']['duplicate_read']
        self.assertEqual(read_status.get('hit'), 1)

    def test_session_file_removal_matches_pool_removed_refs(self):
        # A trajectory's poolRefs carry each member session-file key, so a
        # confirmed file removal surfaces in index.removed_sources() under
        # the same ref the pool stored — withdrawal as source_removed,
        # never a silent suspend.
        workspace = sessions.WORKTREE
        host = {'repo': 'example/project', 'selector': 'id:repo-test',
                'identity': {'provider': 'github', 'host': 'github.com',
                             'owner': 'example', 'repo': 'project'}}
        folder = self.root / retrospective.pi_slug(workspace)
        folder.mkdir(parents=True)
        session_file = folder / 'one.jsonl'
        sessions.write_jsonl(session_file, sessions.pi_session())
        member = ('session-file:' + live.live_sessions._session_source_key(
            'pi', os.path.realpath(str(session_file))))
        roots = {'pi': [str(self.root)], 'devin': []}
        with patch.object(live.live_sessions, '_worktrees',
                          return_value=({workspace}, False)):
            index = live.incremental.open_index(
                self.state, writable=True, scope='example/project')
            try:
                traces, _ = live.live_sessions.discover(
                    self.state, [], host, [], roots=roots, index=index)
                self.assertTrue(traces)
                self.assertIn(member, traces[0]['poolRefs'])
                index.commit()
            finally:
                index.close()
            session_file.unlink()
            index = live.incremental.open_index(
                self.state, writable=True, scope='example/project')
            try:
                live.live_sessions.discover(
                    self.state, [], host, [], roots=roots, index=index)
                removed = {'%s:%s' % pair
                           for pair in index.removed_sources()}
                self.assertIn(member, removed)
            finally:
                index.close()

    def test_devin_needs_a_unique_binding_and_matching_user_intent(self):
        request = fixture.params(issue=89)
        task = live.lifecycle.task_record(request)
        ref = live.lifecycle.attempt_ref(request)
        workspace = sessions.WORKTREE
        live.lifecycle.reserve(self.state, ref, task, {})
        live.lifecycle.record_worktree(self.state, ref, {'result': {'worktree': {
            'id': 'repo-test::' + workspace, 'path': workspace}}})
        host = {'repo': task['repo'], 'selector': 'id:repo-test',
                'identity': task['providerIdentity']}
        sources = [{'trace': {'task': task}, 'meta': {'repo': task['repo']}}]
        archived = '/scratch/archived'
        folder = self.root / 'transcripts'
        folder.mkdir()
        cases = [('bound', workspace, 89), ('wrong-intent', workspace, 90),
                 ('unbound', archived, 89)]
        with sqlite3.connect(self.root / 'sessions.db') as db:
            db.execute('CREATE TABLE sessions(id, working_directory)')
            db.executemany('INSERT INTO sessions VALUES (?, ?)',
                           [(sid, cwd) for sid, cwd, _ in cases])
        db.close()
        for sid, _, issue in cases:
            steps = [{'source': 'user', 'message': f'Fix issue #{issue}', 'timestamp': sessions.iso(0)}]
            for index in (1, 2):
                call_id = f'call-{index}'
                steps.append({'source': 'agent', 'timestamp': sessions.iso(index),
                              'tool_calls': [{'tool_call_id': call_id, 'function_name': 'shell',
                                              'arguments': {'command': 'cat lib.py'}}],
                              'observation': {'results': [{'source_call_id': call_id,
                                                           'content': 'same output'}]}})
            (folder / f'{sid}.json').write_text(json.dumps({
                'session_id': sid, 'schema_version': 'ATIF-v1.7', 'steps': steps}))

        errors = []
        roots = {'devin': [str(self.root)]}
        with patch.object(live.live_sessions, '_worktrees', return_value=({archived}, False)):
            traces, report = live.live_sessions.discover(self.state, sources, host, errors, roots=roots)
        self.assertEqual(errors, [])
        self.assertEqual(report['ledgerBound'], {'devin': 1})
        self.assertEqual(report['observationOnly'], {'devin': 2})
        bound = [row['trace'] for row in traces if not row['meta'].get('observationOnly')]
        self.assertEqual([row['task']['taskKey'] for row in bound], [task['taskKey']])
        self.assertEqual(detect.detect(detect.DUPLICATE_READ, bound[0])['status'], 'hit')
        observed_ids = {attempt['steps'][0]['detail']['sessionId']
                        for row in traces if row['meta'].get('observationOnly')
                        for attempt in row['trace']['attempts']}
        self.assertEqual(observed_ids, {'wrong-intent', 'unbound'})

    def _devin_host(self, task):
        return {'repo': task['repo'], 'selector': 'id:repo-test',
                'identity': task['providerIdentity']}

    def _devin_sources(self, task):
        return [{'trace': {'task': task}, 'meta': {'repo': task['repo']}}]

    def _devin_doc(self, sid, workspace, issue=89):
        steps = [{'source': 'user', 'message': f'Fix issue #{issue}',
                  'timestamp': sessions.iso(0)}]
        steps.append({'source': 'agent', 'timestamp': sessions.iso(1),
                      'tool_calls': [{'tool_call_id': 'call-1', 'function_name': 'shell',
                                      'arguments': {'command': 'cat lib.py'}}],
                      'observation': {'results': [{'source_call_id': 'call-1',
                                                   'content': 'same output'}]}})
        return {'session_id': sid, 'schema_version': 'ATIF-v1.7',
                'working_directory': workspace, 'steps': steps}

    def test_devin_matches_agent_logs_exports_by_session_id(self):
        request = fixture.params(issue=89)
        task = live.lifecycle.task_record(request)
        ref = live.lifecycle.attempt_ref(request)
        workspace = sessions.WORKTREE
        live.lifecycle.reserve(self.state, ref, task, {})
        live.lifecycle.record_worktree(self.state, ref, {'result': {'worktree': {
            'id': 'repo-test::' + workspace, 'path': workspace}}})
        with sqlite3.connect(self.root / 'sessions.db') as db:
            db.execute('CREATE TABLE sessions(id, working_directory)')
            db.executemany('INSERT INTO sessions VALUES (?, ?)',
                           [('exported', workspace), ('absent', workspace)])
        db.close()
        # Current CLI agent_logs exports are named by export, not by session id.
        logs = self.root / 'agent_logs'
        logs.mkdir()
        (logs / 'devin-exported-20261223.json').write_text(json.dumps(
            self._devin_doc('exported', workspace)))
        for roots in ({'devin': [str(self.root)]},
                      {'devin': [str(self.root / 'agent_logs')]}):
            with self.subTest(roots=roots), \
                    patch.object(live.live_sessions, '_worktrees',
                                 return_value=(set(), False)):
                errors = []
                traces, report = live.live_sessions.discover(
                    self.state, self._devin_sources(task), self._devin_host(task),
                    errors, roots=roots)
            self.assertEqual(errors, [])
            self.assertEqual(report['devinMissingTranscript'], 1)
            self.assertEqual(report['ledgerBound'], {'devin': 1})
            tools = [step for row in traces for attempt in row['trace']['attempts']
                     for step in attempt['steps'] if step['kind'] == 'tool']
            self.assertEqual(len(tools), 1)
            self.assertEqual(tools[0]['tool'], 'shell')

    def test_devin_falls_back_to_transcript_working_directory(self):
        request = fixture.params(issue=89)
        task = live.lifecycle.task_record(request)
        ref = live.lifecycle.attempt_ref(request)
        workspace = sessions.WORKTREE
        live.lifecycle.reserve(self.state, ref, task, {})
        live.lifecycle.record_worktree(self.state, ref, {'result': {'worktree': {
            'id': 'repo-test::' + workspace, 'path': workspace}}})
        # Some installs index sessions without a working_directory column.
        with sqlite3.connect(self.root / 'sessions.db') as db:
            db.execute('CREATE TABLE sessions(id)')
            db.executemany('INSERT INTO sessions VALUES (?)',
                           [('bound',), ('unattributed',)])
        db.close()
        transcripts = self.root / 'transcripts'
        transcripts.mkdir()
        (transcripts / 'bound.json').write_text(json.dumps(
            self._devin_doc('bound', workspace)))
        doc = self._devin_doc('unattributed', workspace)
        del doc['working_directory']
        (transcripts / 'unattributed.json').write_text(json.dumps(doc))
        errors = []
        with patch.object(live.live_sessions, '_worktrees',
                          return_value=(set(), False)):
            traces, report = live.live_sessions.discover(
                self.state, self._devin_sources(task), self._devin_host(task),
                errors, roots={'devin': [str(self.root)]})
        self.assertEqual(errors, [])
        # The unattributed session is skipped, not counted as a missing transcript.
        self.assertEqual(report['devinMissingTranscript'], 0)
        self.assertEqual(report['discovered'], {'devin': 1})
        self.assertEqual(report['ledgerBound'], {'devin': 1})
        self.assertEqual(len(traces), 1)

    def test_devin_recovers_pruned_transcripts_from_sessions_db(self):
        request = fixture.params(issue=89)
        task = live.lifecycle.task_record(request)
        ref = live.lifecycle.attempt_ref(request)
        workspace = sessions.WORKTREE
        live.lifecycle.reserve(self.state, ref, task, {})
        live.lifecycle.record_worktree(self.state, ref, {'result': {'worktree': {
            'id': 'repo-test::' + workspace, 'path': workspace}}})
        with sqlite3.connect(self.root / 'sessions.db') as db:
            db.execute('CREATE TABLE sessions(id, working_directory, main_chain_id)')
            db.execute('CREATE TABLE message_nodes('
                       'node_id, session_id, parent_node_id, created_at, chat_message)')
            db.execute('INSERT INTO sessions VALUES (?, ?, ?)',
                       ('pruned', workspace, 2))
            db.execute('INSERT INTO sessions VALUES (?, ?, ?)',
                       ('empty', workspace, None))
            nodes = [
                (0, 'pruned', None, 1700000000, json.dumps(
                    {'role': 'user', 'content': 'Fix issue #89'})),
                (1, 'pruned', 0, 1700000001, json.dumps(
                    {'role': 'assistant', 'content': '', 'tool_calls': repr([
                        {'id': 'call-1', 'name': 'exec',
                         'arguments': {'command': 'cat lib.py'}}])})),
                (2, 'pruned', 1, 1700000002, json.dumps(
                    {'role': 'tool', 'tool_call_id': 'call-1',
                     'content': 'same output\nExit code: 0'})),
            ]
            db.executemany('INSERT INTO message_nodes VALUES (?, ?, ?, ?, ?)', nodes)
        errors = []
        with patch.object(live.live_sessions, '_worktrees',
                          return_value=(set(), False)):
            traces, report = live.live_sessions.discover(
                self.state, self._devin_sources(task), self._devin_host(task),
                errors, roots={'devin': [str(self.root)]})
        self.assertEqual(errors, [])
        # 'pruned' has no transcript but message_nodes rows: recovered, not missing.
        # 'empty' has neither: still counted missing.
        self.assertEqual(report['devinRecoveredFromDb'], 1)
        self.assertEqual(report['devinMissingTranscript'], 1)
        self.assertEqual(report['ledgerBound'], {'devin': 1})
        tools = [step for row in traces for attempt in row['trace']['attempts']
                 for step in attempt['steps'] if step['kind'] == 'tool']
        self.assertEqual(len(tools), 1)
        self.assertEqual(tools[0]['tool'], 'exec')

    def test_report_carries_launch_mode_summary(self):
        report = self.run_batch()
        summary = report['summary']['launchModeSummary']
        self.assertIn('launchModeSummary', report)
        self.assertIsInstance(summary, dict)
        self.assertEqual(report['summary']['launchModeSummary'],
                         report['launchModeSummary'])
        unknown = summary.get('unknown')
        self.assertIsNotNone(unknown)
        self.assertIsNone(unknown['tokens']['worker']['total'])
        self.assertEqual(unknown['tokens']['worker']['status'], 'unknown')

    def test_default_and_missing_policy_are_read_only(self):
        self.assertEqual(self.run_batch()['draftWorthy'], 1)
        del self.config['efficiency']['policy']
        report = self.run_batch('--execute')
        self.assertIn('policy_missing', report['degradedReasons'])
        self.assertFalse(self.state.exists() or self.db.exists())

    def test_failure_and_efficiency_share_daily_cap(self):
        first = self.run_batch('--execute')
        self.assertEqual(first['summary']['published'], 1)
        self.assertEqual(set(json.loads(self.db.read_text())[0]['labels']),
                         {'auto-discovered', 'needs-triage'})
        self.rows = efficiency.fixture_dataset()
        self.config['efficiency']['policy'].update(unit='minutes', period='7d', floor=0.00001)
        for cost in self.config['efficiency']['newCosts'].values():
            cost['unit'] = 'minutes'
        now = live.lifecycle.now_ms()
        for row in self.rows:
            for attempt in row['trace']['attempts']:
                for step in attempt['steps']:
                    if step.get('at') is not None:
                        step['at'] += now - 86400000
        result = self.run_batch('--execute')['publish'][0]
        self.assertEqual(result['code'], 'daily_cap_reached')
        self.config['authorization']['dailyCap'] = 2
        result = self.run_batch('--execute')['publish'][0]
        self.assertEqual((result['kind'], result['action']), ('efficiency', 'published'))

    def test_lost_receipt_reconciles_without_resend(self):
        self.db.with_suffix('.lost').touch()
        self.assertEqual(self.run_batch('--execute')['summary']['receiptUnknown'], 1)
        again = self.run_batch('--execute')['summary']
        self.assertEqual((again['reconciled'], again['exists']), (1, 1))
        self.assertEqual(len(json.loads(self.db.read_text())), 1)

    def test_invalid_review_blocks_publication(self):
        report = self.run_batch('--execute', reviewer="print('invalid')")
        self.assertEqual(report['summary']['manualPending'], 1)
        self.assertFalse(self.db.exists())


class BaselineReproductionCase(unittest.TestCase):
    """Ancestor-baseline reproduction verdicts against a real temp repo."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / 'repo'
        (self.repo / 'swarm/skills/auto-evolve/scripts').mkdir(parents=True)
        self._git('init', '-q')
        self._git('config', 'user.email', 'test@example.com')
        self._git('config', 'user.name', 'test')
        launch = self.repo / 'swarm/skills/auto-evolve/scripts/launch_delivery.py'
        launch.write_text('v1\n')
        (self.repo / 'other.txt').write_text('a\n')
        self._commit('base')
        self.sha1 = self._git('rev-parse', 'HEAD')
        (self.repo / 'other.txt').write_text('b\n')
        self._commit('second')
        self.sha2 = self._git('rev-parse', 'HEAD')
        (self.repo / 'other.txt').write_text('c\n')
        self._commit('head')
        self.head = self._git('rev-parse', 'HEAD')
        launch.write_text('v2\n')
        self._commit('fix')
        self.fix = self._git('rev-parse', 'HEAD')

    def _git(self, *args):
        completed = subprocess.run(
            ['git', '-C', str(self.repo)] + list(args),
            capture_output=True, text=True, check=True)
        return completed.stdout.strip()

    def _commit(self, message):
        self._git('add', '-A')
        self._git('commit', '-qm', message)

    def _candidate(self, observed, current,
                   mechanism='launch_command_ineffective',
                   repo_path=None, include_repo_path=True,
                   extra_config=None):
        config = {'baselines': {'example/project': {'baselineSha': current}},
                  'host': None, **(extra_config or {})}
        meta = {'repo': 'example/project'}
        if include_repo_path:
            meta['repoPath'] = str(repo_path or self.repo)
        candidate = {'repo': 'example/project', 'mechanism': mechanism,
                     'observedBaselineSha': observed}
        return live._with_reproduction(
            candidate, {'meta': meta}, config)

    def _verdict(self, observed, current, mechanism='launch_command_ineffective',
                 repo_path=None, include_repo_path=True, extra_config=None):
        return self._candidate(
            observed, current, mechanism=mechanism, repo_path=repo_path,
            include_repo_path=include_repo_path,
            extra_config=extra_config)['reproducibleOnBaseline']

    def test_equal_sha_still_true(self):
        self.assertIs(self._verdict(self.head, self.head), True)

    def test_ancestor_without_relevant_change_is_true(self):
        self.assertIs(self._verdict(self.sha1, self.head), True)
        self.assertIs(self._verdict(self.sha2, self.head), True)

    def test_ancestor_with_relevant_change_is_false(self):
        self.assertIs(self._verdict(self.sha1, self.fix), False)
        self.assertIs(self._verdict(self.sha2, self.fix), False)
        self.assertIs(self._verdict(self.head, self.fix), False)

    def test_mining_detector_self_changes_do_not_invalidate_baseline(self):
        # #682: the detector's own sources and the session taxonomy are not
        # reproduction targets; business paths mapped to each mechanism still
        # flip the verdict.
        mining = self.repo / 'swarm/auto_evolve_efficiency_mining.py'
        taxonomy = self.repo / 'swarm/session_taxonomy.py'
        tests_dir = self.repo / 'swarm/tests'
        tests_dir.mkdir()
        mining.write_text('v1\n')
        taxonomy.write_text('v1\n')
        (tests_dir / 'run_offline.sh').write_text('v1\n')
        self._commit('mining baseline')
        observed = self._git('rev-parse', 'HEAD')
        mining.write_text('v2 detector upgrade\n')
        taxonomy.write_text('v2 taxonomy\n')
        self._commit('detector upgrade')
        current = self._git('rev-parse', 'HEAD')
        for mechanism in (
                'redundant_test_execution', 'excessive_polling',
                'explicit_sleep_wait', 'blocking_low_output_command',
                'repeated_command_failure'):
            self.assertIs(
                self._verdict(observed, current, mechanism=mechanism),
                True, mechanism)
        (tests_dir / 'run_offline.sh').write_text('v2\n')
        self._commit('runner change')
        changed = self._git('rev-parse', 'HEAD')
        for mechanism in ('redundant_test_execution',
                          'blocking_low_output_command',
                          'repeated_command_failure'):
            self.assertIs(
                self._verdict(observed, changed, mechanism=mechanism),
                False, mechanism)
        self.assertIs(
            self._verdict(observed, changed,
                          mechanism='excessive_polling'), True)

    def test_fail_closed_cases(self):
        self.assertIsNone(self._verdict(None, self.head))
        self.assertIsNone(self._verdict(self.sha1, None))
        self.assertIsNone(self._verdict('f' * 40, self.head))
        self.assertIsNone(self._verdict(self.fix, self.head))
        self.assertIsNone(self._verdict(self.sha1, self.head,
                                        mechanism='unmapped_mechanism'))
        self.assertIsNone(self._verdict(self.sha1, self.head,
                                        include_repo_path=False))
        self.assertIsNone(self._verdict(self.sha1, self.head,
                                        repo_path=self.root / 'missing'))

    def test_baseline_check_reports_reason_codes(self):
        # Every unverified/reproduced outcome carries a named reason so
        # analysis rows can be counted by cause instead of merged silently.
        cases = [
            (self._candidate(self.sha1, self.head)['baselineCheck'],
             ('reproduced', 'static_equivalent')),
            (self._candidate(self.sha1, self.fix)['baselineCheck'],
             ('changed', 'paths_changed')),
            (self._candidate(None, self.head)['baselineCheck'],
             ('unverified', 'baseline_sha_missing')),
            (self._candidate(self.sha1, self.head,
                             mechanism='unmapped_mechanism')['baselineCheck'],
             ('unverified', 'mechanism_mapping_missing')),
            (self._candidate(self.fix, self.head)['baselineCheck'],
             ('unverified', 'not_ancestor')),
            (self._candidate(self.sha1, self.head,
                             repo_path=self.root / 'missing')['baselineCheck'],
             ('unverified', 'no_checkout')),
        ]
        for check, expected in cases:
            self.assertEqual((check['result'], check['reason']), expected,
                             check)

    def test_subdirectory_checkout_agrees_with_repo_root(self):
        # A meta repoPath pointing into a subdirectory must resolve the same
        # toplevel and produce the same verdict as the root checkout.
        subdir = self.repo / 'swarm' / 'skills'
        subdir.mkdir(parents=True, exist_ok=True)
        for observed, current, expected in (
                (self.sha1, self.head, True),
                (self.sha1, self.fix, False)):
            root = self._candidate(observed, current,
                                   repo_path=self.repo)
            nested = self._candidate(observed, current,
                                     repo_path=subdir)
            self.assertEqual(root['reproducibleOnBaseline'], expected)
            self.assertEqual(nested['reproducibleOnBaseline'], expected)
            self.assertEqual(nested['baselineCheck']['reason'],
                             root['baselineCheck']['reason'])

    def test_project_injected_mechanism_paths_override_defaults(self):
        injected = {'mechanismPaths': {'launch_command_ineffective': ['other.txt'],
                                       'custom_mechanism': ['other.txt']}}
        # Default swarm-orca mapping watches the launch script, so head..fix
        # (which only changed launch_delivery.py) is not reproducible; a
        # project mapping that watches other.txt ignores that change.
        self.assertIs(self._verdict(self.head, self.fix), False)
        self.assertIs(self._verdict(self.head, self.fix, extra_config=injected), True)
        # A mechanism absent from swarm-orca's defaults becomes usable when
        # the project injects paths for it.
        self.assertIsNone(self._verdict(self.head, self.fix,
                                        mechanism='custom_mechanism'))
        self.assertIs(self._verdict(self.head, self.fix,
                                    mechanism='custom_mechanism',
                                    extra_config=injected), True)

    def test_two_historical_baselines_admit_draft_worthy(self):
        rows = [row for row in failures.fixture_dataset()
                if row['case'] in ('startup-lost-task', 'startup-lost-task-2')]
        docs = []
        for row, sha in zip(rows, (self.sha1, self.sha2)):
            doc = copy.deepcopy(row['trace'])
            doc['task']['baselineSha'] = sha
            docs.append({'trace': doc, 'meta': {'repoPath': str(self.repo)}})
        traces = self.root / 'traces.json'
        traces.write_text(json.dumps(docs))
        cfg = self.root / 'config.json'
        cfg.write_text(json.dumps({
            'github': {'repo': 'example/project'},
            'sources': {'allowedRepos': ['example/project'],
                        'baselines': {'example/project':
                                      {'baselineSha': self.head}}}}))
        args = live.build_parser().parse_args([
            'run', '--state-dir', str(self.root / 'state'),
            '--config', str(cfg), '--trace', str(traces)])
        report = live.run_once(args)
        self.assertEqual(report['draftWorthy'], 1)
        group = report['groupsDetail'][0]
        self.assertTrue(group['admission']['admitted'])
        self.assertEqual(group['admission']['independentTasks'], 2)


class PerAttemptBaselineTests(unittest.TestCase):
    """#582: observed baselines stay per-attempt; quota hits split per
    (attempt, mechanism) so placeholder and dev attempts never merge."""

    def _doc(self, attempts, task_extra=None):
        task = {'taskKey': 'k' * 8, 'repo': 'example/project', 'issue': 1}
        task.update(task_extra or {})
        return {'task': task,
                'attempts': [{'attemptId': aid, 'baselineSha': sha}
                             for aid, sha in attempts]}

    def test_observed_baseline_never_borrows_across_attempts(self):
        doc = self._doc([('quota-blocked:a:pool', None),
                         ('att-dev', 'b' * 40)])
        both = [{'attemptId': 'quota-blocked:a:pool'},
                {'attemptId': 'att-dev'}]
        self.assertIsNone(live._observed_baseline(doc, both))
        self.assertEqual(live._observed_baseline(
            doc, [{'attemptId': 'att-dev'}]), 'b' * 40)
        self.assertIsNone(live._observed_baseline(
            doc, [{'attemptId': 'quota-blocked:a:pool'}]))

    def test_observed_baseline_task_fallback_only_for_lone_attempt(self):
        doc = self._doc([('att-x', None)],
                        {'baselineSha': 'c' * 40})
        self.assertEqual(live._observed_baseline(
            doc, [{'attemptId': 'att-x'}]), 'c' * 40)
        blocked = self._doc([('quota-blocked:a:pool', None)],
                            {'baselineSha': 'c' * 40})
        self.assertIsNone(live._observed_baseline(
            blocked, [{'attemptId': 'quota-blocked:a:pool'}]))
        multi = self._doc([('att-x', None), ('att-y', 'd' * 40)],
                          {'baselineSha': 'c' * 40})
        self.assertIsNone(live._observed_baseline(
            multi, [{'attemptId': 'att-x'}, {'attemptId': 'att-y'}]))

    def _quota_hit_doc(self):
        import auto_evolve_detector as failure_detector
        import auto_evolve_trace as trace
        import auto_evolve_replay as replay
        doc = trace.normalize_trace({
            'schemaVersion': trace.TRACE_SCHEMA_VERSION,
            'task': {'taskKey': 'k', 'repo': 'example/project', 'issue': 1,
                     'baselineSha': 'e' * 40},
            'evidenceSource': {'kind': 'fixture', 'ref': 'x'},
            'clock': {'source': 'epoch_ms'},
            'coverage': {'eventCount': 0, 'attemptCount': 2, 'taskCount': 1,
                         'sources': [], 'truncated': False},
            'attempts': [
                {'attemptId': 'quota-blocked:a:pool', 'origin': 'auto_refill',
                 'baselineSha': 'f' * 40, 'finalState': None,
                 'steps': [
                     {'seq': 1, 'at': replay._EPOCH_MS, 'kind': 'snapshot',
                      'clockSource': 'epoch_ms', 'missing': [],
                      'detail': {'phase': 'closing', 'snapshot': {
                          'poolId': 'pool', 'observedAt': replay._EPOCH_MS,
                          'source': 'live_quota', 'isStale': True,
                          'observationIsAttributed': True,
                          'activeInFlight': 0}}}],
                 'humanInterventions': {'count': 0, 'source': 'recorded'},
                 'evidenceRefs': []},
                {'attemptId': 'att-dev', 'origin': 'auto_refill',
                 'baselineSha': 'b' * 40, 'finalState': 'Blocked',
                 'steps': [
                     {'seq': 1, 'at': replay._EPOCH_MS + 1000,
                      'kind': 'snapshot', 'clockSource': 'epoch_ms',
                      'missing': [],
                      'detail': {'phase': 'closing', 'snapshot': {
                          'poolId': 'pool',
                          'observedAt': replay._EPOCH_MS + 1000,
                          'source': 'live_quota', 'isStale': False,
                          'observationIsAttributed': True,
                          'activeInFlight': 0,
                          'primaryWindow': {'usedPercent': 92,
                                            'windowMinutes': 300}}}},
                     {'seq': 2, 'at': replay._EPOCH_MS + 2000,
                      'kind': 'transition', 'to': 'Blocked',
                      'clockSource': 'epoch_ms', 'missing': [],
                      'detail': {'reason': 'window_below_reserve'}}],
                 'humanInterventions': {'count': 0, 'source': 'recorded'},
                 'evidenceRefs': []},
            ]})
        doc['outcome'] = trace.classify_trace(doc)
        return doc, failure_detector.detect_all(doc)

    def test_quota_hit_splits_into_per_attempt_candidates(self):
        doc, detections = self._quota_hit_doc()
        candidates = live._failure_candidates(doc, detections, {})
        quota = [c for c in candidates
                 if c['detector'] == 'quota_admission']
        self.assertEqual(len(quota), 2)
        by_attempt = {c['attemptId']: c for c in quota}
        self.assertEqual(set(by_attempt),
                         {'quota-blocked:a:pool', 'att-dev'})
        self.assertEqual(by_attempt['quota-blocked:a:pool']['mechanism'],
                         'stale_activity_evidence')
        self.assertEqual(by_attempt['quota-blocked:a:pool']
                         ['observedBaselineSha'], 'f' * 40)
        self.assertEqual(by_attempt['att-dev']['mechanism'],
                         'quota_below_reserve')
        self.assertEqual(by_attempt['att-dev']['observedBaselineSha'],
                         'b' * 40)
        # Per-attempt outcomes: the placeholder is 'unknown', the dev
        # attempt 'blocked' — neither inherits the rolled-up task label.
        self.assertEqual(by_attempt['quota-blocked:a:pool']['outcome'],
                         'unknown')
        self.assertEqual(by_attempt['att-dev']['outcome'], 'blocked')

    def test_trace_row_cache_key_tracks_detector_versions(self):
        import auto_evolve_detector as failure_detector
        doc, _ = self._quota_hit_doc()
        doc['traceId'] = 'trace-versions'
        source = {'trace': doc, 'kind': 'fixture', 'ref': 'x',
                  'inputDigest': 'd' * 64, 'persist': True,
                  'meta': {'repo': 'example/project'}}
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            live._trace_row(state, source)
            cached = list((state / live.LIVE_DIR / 'traces').glob('*.json'))
            self.assertEqual(len(cached), 1)
            # Same inputs, detector version bump -> a fresh analysis row is
            # computed instead of serving the stale cached one.
            bumped = dict(failure_detector.detector_versions())
            bumped['quota_admission'] = 'quota_admission.v2-test'
            with patch.object(failure_detector, 'detector_versions',
                              return_value=bumped):
                live._trace_row(state, source)
            cached = list((state / live.LIVE_DIR / 'traces').glob('*.json'))
            self.assertEqual(len(cached), 2)


class LongSessionsReportTests(unittest.TestCase):
    """The timed report lists long sessions and their attributed causes;
    the observer itself never produces candidates."""

    def _row(self, task_key, span, causes, status='observed'):
        segments = [{'cause': cause, 'durationMs': ms}
                    for cause, ms in causes]
        return {'task': {'taskKey': task_key},
                'efficiencyDetections': {'long_session_span': {
                    'status': status,
                    'candidates': [{
                        'attemptId': 'att-%s' % task_key[:4],
                        'agent': 'agent-x', 'sessionSpanMs': span,
                        'segments': segments}]}}}

    def test_long_sessions_sorted_with_aggregated_causes(self):
        rows = [
            self._row('a' * 8, 100_000,
                      [('poll_series', 60_000), ('model_or_unattributed', 40_000)]),
            self._row('b' * 8, 50_000, [('delegated_agent_wait', 50_000)]),
            self._row('c' * 8, None, [], status='insufficient_evidence'),
        ]
        sessions = live._long_sessions(rows)
        self.assertEqual([s['taskKey'] for s in sessions], ['a' * 8, 'b' * 8])
        first = sessions[0]
        self.assertEqual(first['spanMs'], 100_000)
        self.assertEqual(first['agent'], 'agent-x')
        self.assertEqual(first['topCauses'],
                         [{'cause': 'poll_series', 'durationMs': 60_000},
                          {'cause': 'model_or_unattributed',
                           'durationMs': 40_000}])

    def test_long_sessions_empty_without_observer_output(self):
        self.assertEqual(live._long_sessions([{'task': {},
                                               'efficiencyDetections': {}}]),
                         [])

    def test_long_sessions_carry_phase_and_tokens(self):
        rows = [{
            'task': {'taskKey': 'a' * 8},
            'efficiencyDetections': {'long_session_span': {
                'status': 'observed',
                'candidates': [{
                    'attemptId': 'att-a', 'agent': 'agent-x',
                    'phase': 'delivery',
                    'tokens': {'inputTokens': 10, 'outputTokens': 5,
                               'totalTokens': 15},
                    'sessionSpanMs': 100_000,
                    'segments': [{'cause': 'poll_series',
                                  'durationMs': 100_000}]},
                    {'attemptId': 'att-b', 'agent': 'agent-y',
                     'sessionSpanMs': 50_000, 'segments': []},
                ]}}}]
        sessions = live._long_sessions(rows)
        self.assertEqual(sessions[0]['phase'], 'delivery')
        self.assertEqual(sessions[0]['tokens'],
                         {'inputTokens': 10, 'outputTokens': 5,
                          'totalTokens': 15})
        # Missing phase/tokens from a legacy observer row fail closed.
        self.assertEqual(sessions[1]['phase'], 'unknown')
        self.assertEqual(sessions[1]['tokens'],
                         {'inputTokens': None, 'outputTokens': None,
                          'totalTokens': None})


class LongSessionPhaseSummaryTests(unittest.TestCase):
    """#509: per-phase duration and token coverage summary."""

    def _session(self, task_key, phase, span, tokens=None):
        return {'taskKey': task_key, 'attemptId': task_key + '-a',
                'phase': phase, 'spanMs': span, 'tokens': tokens}

    def test_groups_by_phase_sorts_and_keeps_unknown_tokens_null(self):
        sessions = [
            self._session('t1', 'delivery', 100_000,
                          {'inputTokens': 100, 'outputTokens': 20,
                           'totalTokens': 120}),
            self._session('t2', 'delivery', 50_000,
                          {'inputTokens': 200, 'outputTokens': 30,
                           'totalTokens': 230}),
            self._session('t3', 'development', 30_000,
                          {'inputTokens': None, 'outputTokens': None,
                           'totalTokens': None}),
            self._session('t4', 'unknown', 200_000),
        ]
        summary = live._long_session_phase_summary(sessions)
        # 200k unknown, 150k delivery, 30k development: totalMs descending.
        self.assertEqual([b['phase'] for b in summary],
                         ['unknown', 'delivery', 'development'])
        delivery = summary[1]
        self.assertEqual(delivery['totalMs'], 150_000)
        self.assertEqual(delivery['sessionCount'], 2)
        self.assertEqual(delivery['taskCount'], 2)
        self.assertEqual(delivery['tokens'],
                         {'inputTokens': 300, 'outputTokens': 50,
                          'totalTokens': 350})
        self.assertEqual(delivery['tokenCoverage'],
                         {'knownSessions': 2, 'eligibleSessions': 2})
        # Unknown token counts stay null, never zero; coverage records it.
        development = summary[2]
        self.assertEqual(development['tokens'],
                         {'inputTokens': None, 'outputTokens': None,
                          'totalTokens': None})
        self.assertEqual(development['tokenCoverage'],
                         {'knownSessions': 0, 'eligibleSessions': 1})
        self.assertEqual(summary[0]['tokens'],
                         {'inputTokens': None, 'outputTokens': None,
                          'totalTokens': None})


class LaunchModeSummaryTests(unittest.TestCase):
    """#527: live report groups duration, first acceptance and tokens by launchMode."""

    def _row(self, task_key, attempts):
        return {'task': {'taskKey': task_key},
                'analysis': {'attempts': attempts}}

    def _attempt(self, aid, mode, final_state, *, duration=None, tokens=None,
                 origin='pi', role=None, worker=None, mentor=None):
        dimensions = {}
        if tokens is not None:
            dimensions['tokens_cost'] = tokens
        return {
            'attemptId': aid, 'launchMode': mode, 'finalState': final_state,
            'origin': origin, 'role': role, 'workerAgent': worker,
            'mentorAgent': mentor, 'developmentDurationMs': duration,
            'dimensions': dimensions,
        }

    def test_grouped_duration_acceptance_and_role_tokens(self):
        rows = [
            self._row('task-a', [
                self._attempt('a1', 'single', 'Accepted', duration=1000,
                              tokens={'status': 'observed',
                                      'totals': {'recorded': 100, 'estimated': 0,
                                                 'unattributed': 0, 'unrecorded': 0}}),
                self._attempt('a2', 'single', 'Rejected', duration=3000,
                              tokens={'status': 'unknown', 'totals': {}}),
            ]),
            self._row('task-b', [
                self._attempt('b1', 'mentored', 'Accepted', duration=2000,
                              tokens={'status': 'observed',
                                      'totals': {'recorded': 50, 'estimated': 0,
                                                 'unattributed': 0, 'unrecorded': 0}},
                              origin='pi', role='worker', worker='pi', mentor='codex'),
                self._attempt('b2', 'mentored', None, origin='codex', role='mentor',
                              tokens={'status': 'observed',
                                      'totals': {'recorded': 70, 'estimated': 0,
                                                 'unattributed': 0, 'unrecorded': 0}},
                              worker='pi', mentor='codex'),
            ]),
            self._row('task-c', [
                self._attempt('c1', 'unknown', 'Failed',
                              tokens={'status': 'unknown', 'totals': {}}),
            ]),
        ]
        summary = live._launch_mode_summary(rows)
        single = summary['single']
        self.assertEqual(single['attemptCount'], 2)
        self.assertEqual(single['taskCount'], 1)
        self.assertEqual(single['pureDevelopment']['totalMs'], 4000)
        self.assertEqual(single['pureDevelopment']['averageMs'], 2000.0)
        # Per-task first acceptance: task-a's first attempt was Accepted.
        self.assertEqual(single['firstAcceptanceRate'], 1.0)
        self.assertEqual(single['firstAcceptance']['accepted'], 1)
        self.assertEqual(single['firstAcceptance']['rejected'], 0)
        self.assertEqual(single['degradedCount'], 0)
        self.assertEqual(single['tokens']['worker']['recorded'], 100)
        self.assertEqual(single['tokens']['worker']['total'], 100)
        self.assertEqual(single['tokens']['status'], 'partial')
        self.assertEqual(single['tokens']['mentor']['status'], 'unknown')
        self.assertIsNone(single['tokens']['mentor']['total'])
        self.assertIsNone(single['tokens']['mentor']['recorded'])

        mentored = summary['mentored']
        self.assertEqual(mentored['firstAcceptanceRate'], 1.0)
        self.assertEqual(mentored['pureDevelopmentMs'], 2000)
        self.assertEqual(mentored['degradedCount'], 0)
        self.assertEqual(mentored['tokens']['worker']['recorded'], 50)
        self.assertEqual(mentored['tokens']['mentor']['recorded'], 70)

        unknown = summary['unknown']
        self.assertEqual(unknown['firstAcceptance']['failed'], 1)
        self.assertIsNone(unknown['firstAcceptanceRate'])
        self.assertIsNone(unknown['pureDevelopmentMs'])
        self.assertEqual(unknown['pureDevelopment']['status'], 'unknown')
        self.assertIsNone(unknown['tokens']['worker']['recorded'])
        self.assertIsNone(unknown['tokens']['worker']['total'])
        self.assertEqual(unknown['tokens']['status'], 'unknown')

    def test_first_acceptance_is_per_task_and_degraded_count_is_explicit(self):
        rows = [
            self._row('task-a', [
                self._attempt('a1', 'single', 'Rejected', duration=1000),
                self._attempt('a2', 'single', 'Accepted', duration=2000),
            ]),
            self._row('task-b', [
                {'attemptId': 'b1', 'launchMode': 'single',
                 'finalState': 'Accepted', 'degradedToSingle': True,
                 'origin': 'pi', 'developmentDurationMs': 3000,
                 'dimensions': {}},
            ]),
            self._row('task-c', [
                {'attemptId': 'c1', 'launchMode': 'mentored',
                 'finalState': 'Accepted', 'degradedToSingle': True,
                 'origin': 'pi', 'dimensions': {}},
            ]),
        ]
        summary = live._launch_mode_summary(rows)
        single = summary['single']
        # task-a's first attempt was Rejected (retry Accepted must not count);
        # task-b's first attempt was Accepted, so 1 accepted / 2 reviewed.
        self.assertEqual(single['firstAcceptance']['reviewed'], 2)
        self.assertEqual(single['firstAcceptance']['accepted'], 1)
        self.assertEqual(single['firstAcceptance']['rejected'], 1)
        self.assertEqual(single['firstAcceptanceRate'], 0.5)
        self.assertEqual(single['degradedCount'], 1)
        self.assertEqual(single['attemptCount'], 3)
        mentored = summary['mentored']
        self.assertEqual(mentored['firstAcceptanceRate'], 1.0)
        self.assertEqual(mentored['degradedCount'], 1)

    def test_single_token_status_observed_only_when_all_attempts_observed(self):
        observed_tokens = {'status': 'observed', 'totals': {
            'recorded': 40, 'estimated': 0, 'unattributed': 0, 'unrecorded': 0}}
        rows = [self._row('task-s', [
            self._attempt('s1', 'single', 'Accepted', duration=1000,
                          tokens=observed_tokens),
            self._attempt('s2', 'single', 'Accepted', duration=2000,
                          tokens=observed_tokens),
        ])]
        summary = live._launch_mode_summary(rows)
        single = summary['single']
        self.assertEqual(single['tokens']['status'], 'observed')
        self.assertEqual(single['tokens']['worker']['status'], 'observed')
        self.assertEqual(single['tokens']['worker']['total'], 80)
        # One missing usage attempt makes the single-mode status partial.
        rows[0]['analysis']['attempts'].append(
            self._attempt('s3', 'single', 'Accepted', duration=3000,
                          tokens={'status': 'unknown', 'totals': {}}))
        partial = live._launch_mode_summary(rows)['single']
        self.assertEqual(partial['tokens']['status'], 'partial')
        self.assertEqual(partial['tokens']['worker']['status'], 'partial')

    def test_unrecorded_tokens_never_become_zero(self):
        rows = [self._row('task-d', [
            self._attempt('d1', 'mentored', 'ReadyForReview', duration=500,
                          tokens={'status': 'unknown', 'totals': {
                              'recorded': 0, 'estimated': 0,
                              'unattributed': 0, 'unrecorded': 0}}),
        ])]
        summary = live._launch_mode_summary(rows)
        mentored = summary['mentored']
        self.assertEqual(mentored['firstAcceptance']['pending'], 1)
        self.assertEqual(mentored['tokens']['status'], 'unknown')
        self.assertIsNone(mentored['tokens']['worker']['total'])
        self.assertIsNone(mentored['tokens']['mentor']['total'])


class LongSessionAggregationTests(unittest.TestCase):
    """#484: cross-task longSessions aggregation and read-only swmProposals."""

    def _session(self, task_key, attempt, causes):
        return {'taskKey': task_key, 'attemptId': attempt,
                'agent': 'agent-x', 'spanMs': 1000,
                'topCauses': [{'cause': cause, 'durationMs': ms}
                              for cause, ms in causes]}

    def test_summary_orders_by_total_ms_and_separates_tasks(self):
        sessions = [
            self._session('task-a', 'a1', [('poll_series', 60_000),
                                          ('model_or_unattributed', 30_000)]),
            self._session('task-b', 'b1', [('poll_series', 50_000),
                                          ('delegated_agent_wait', 30_000)]),
            self._session('task-c', 'c1', [('poll_series', 40_000)]),
        ]
        summary = live._long_session_summary(sessions)
        # 30k ties break on category name ascending.
        self.assertEqual([b['category'] for b in summary],
                         ['poll_series', 'delegated_agent_wait',
                          'model_or_unattributed'])
        poll = summary[0]
        self.assertEqual(poll['totalMs'], 150_000)
        self.assertEqual(poll['taskCount'], 3)
        self.assertEqual(poll['sessionCount'], 3)
        self.assertEqual([s['attemptId'] for s in poll['topSessions']],
                         ['a1', 'b1', 'c1'])
        self.assertEqual(summary[1]['taskCount'], 1)
        self.assertEqual(summary[1]['sessionCount'], 1)

    def test_summary_counts_repeated_sessions_in_one_task_once(self):
        sessions = [
            self._session('task-a', 'a1', [('poll_series', 50_000)]),
            self._session('task-a', 'a2', [('poll_series', 40_000)]),
            self._session('task-b', 'b1', [('poll_series', 30_000)]),
        ]
        (bucket,) = live._long_session_summary(sessions)
        self.assertEqual(bucket['totalMs'], 120_000)
        self.assertEqual(bucket['taskCount'], 2)
        self.assertEqual(bucket['sessionCount'], 3)

    def test_proposals_fail_closed_below_threshold(self):
        # One task repeating a bucket is not a cross-task pattern.
        sessions = [self._session('task-a', 'a1',
                                  [('poll_series', 90_000)]),
                    self._session('task-a', 'a2',
                                  [('poll_series', 80_000)])]
        summary = live._long_session_summary(sessions)
        self.assertEqual(summary[0]['sessionCount'], 2)
        self.assertEqual(summary[0]['taskCount'], 1)
        self.assertEqual(live._swm_proposals(summary, None), [])
        # All-insufficient input yields no sessions, summary or proposals.
        self.assertEqual(live._long_session_summary([]), [])
        self.assertEqual(live._swm_proposals([], None), [])

    def test_proposals_emit_read_only_contract_over_threshold(self):
        sessions = [self._session('task-a', 'a1',
                                  [('poll_series', 60_000),
                                   ('unmapped_cause', 10_000)]),
                    self._session('task-b', 'b1',
                                  [('poll_series', 50_000)]),
                    self._session('task-c', 'c1',
                                  [('unmapped_cause', 70_000)])]
        summary = live._long_session_summary(sessions)
        proposals = live._swm_proposals(summary, None)
        self.assertEqual(len(proposals), 1)
        proposal = proposals[0]
        self.assertIs(proposal['not_applied'], True)
        self.assertEqual(proposal['category'], 'poll_series')
        self.assertEqual(proposal['swm_action'], 'extract_script')
        self.assertTrue(proposal['compression_check']['why_compression'])
        self.assertTrue(proposal['compression_check']['replaces'])
        self.assertEqual(proposal['evidence'],
                         {'totalMs': 110_000, 'taskCount': 2,
                          'sessionCount': 2})
        # An unmapped category never produces a proposal even over threshold.
        self.assertNotIn('unmapped_cause',
                         [p['category'] for p in proposals])

    def test_proposals_respect_policy_thresholds(self):
        sessions = [self._session('task-a', 'a1',
                                  [('poll_series', 60_000)]),
                    self._session('task-b', 'b1',
                                  [('poll_series', 50_000)])]
        summary = live._long_session_summary(sessions)
        self.assertEqual(
            live._swm_proposals(summary, {'minTotalMs': 200_000}), [])
        self.assertEqual(
            len(live._swm_proposals(summary, {'minTotalMs': 110_000})), 1)
        self.assertEqual(
            len(live._swm_proposals(summary, {'minTasks': 1,
                                              'minSessions': 3})), 0)
        self.assertEqual(
            len(live._swm_proposals(summary, {'minSessions': 2,
                                              'minTasks': 2})), 1)

    def test_long_session_policy_rejects_bad_config(self):
        with self.assertRaises(live.LiveError) as ctx:
            live._long_session_policy({'minSessions': 0})
        self.assertEqual(ctx.exception.code,
                         'config_long_session_minSessions')
        with self.assertRaises(live.LiveError):
            live._long_session_policy({'bogus': 1})

    def test_report_carries_proposals_without_touching_publish(self):
        # The fixture dataset has no observed long sessions: both new report
        # fields are present and empty, and nothing proposal-shaped leaks
        # into the publish path.
        case = LiveRunnerCase('test_default_and_missing_policy_are_read_only')
        case.setUp()
        self.addCleanup(case.doCleanups)
        report = case.run_batch()
        self.assertEqual(report['longSessionSummary'], [])
        self.assertEqual(report['longSessionPhaseSummary'], [])
        self.assertEqual(report['summary']['longSessionPhaseSummary'], [])
        self.assertEqual(report['swmProposals'], [])
        self.assertEqual(report['summary']['swmProposals'], [])
        self.assertFalse(any('swm' in json.dumps(detail).lower()
                             for detail in report['groupsDetail']))
