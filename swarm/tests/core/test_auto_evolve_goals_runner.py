"""Unit tests for the Phase 3 Goals runner (issue #784)."""

import json
import unittest
from pathlib import Path
from unittest import mock

import auto_evolve_goals as goals_module
import auto_evolve_goals_planner as goals_planner
import auto_evolve_goals_runner as goals_runner
from auto_evolve_fixture import LifecycleCase
from auto_evolve_plan_fixture import NOW, issue, snapshot

REPO = 'id:repo-test'


def _goal(goal_id='g-core', *, priority='P0', labels=('core',)):
    return {'id': goal_id, 'title': goal_id, 'priority': priority,
            'match': {'labels': list(labels), 'keywords': []}}


def _write_snapshot(root, snap_doc, name='snapshot-001.json'):
    (Path(root) / name).write_text(json.dumps(snap_doc), encoding='utf-8')


def _second_root(case):
    import tempfile
    folder = tempfile.TemporaryDirectory()
    case.addCleanup(folder.cleanup)
    root = Path(folder.name)
    goals_module.save(root, [_goal()], at=NOW, repo=REPO)
    return root


class EvaluateProjectTests(LifecycleCase):
    def setUp(self):
        super().setUp()
        goals_module.save(self.root, [_goal()], at=NOW, repo=REPO)

    def test_no_trigger_never_invokes_agent_and_records_skipped(self):
        _write_snapshot(self.root, snapshot(issues=[
            issue(10, labels=['agent-ready', 'other'],
                  goalJudgement={'goalId': None, 'reason': 'unrelated',
                                 'goalsVersion': 1}),
        ]))
        with mock.patch.object(goals_planner, '_invoke_planner_agent') as agent:
            result = goals_runner.evaluate_project(
                self.root, repo=REPO, manual=False, live=True, at=NOW + 1)
        self.assertEqual(result['status'], 'skipped')
        agent.assert_not_called()
        state = goals_runner.load_run_state(self.root)
        self.assertFalse(state['running'])
        self.assertEqual(state['lastResult'], 'skipped')
        self.assertEqual(state['lastTrigger'], 'scheduled')
        self.assertIsNotNone(state['lastRunAt'])
        logs = list((self.root / 'goals-planner-logs').glob('*.log'))
        self.assertEqual(len(logs), 1)

    def test_manual_trigger_dry_run_and_projection_has_no_paths(self):
        _write_snapshot(self.root, snapshot(issues=[
            issue(10, labels=['agent-ready', 'other']),
        ]))
        result = goals_runner.evaluate_project(
            self.root, repo=REPO, manual=True, live=False, at=NOW + 1)
        self.assertEqual(result['status'], 'dry_run')
        projected = goals_runner.project_run_state(self.root)
        self.assertFalse(projected['running'])
        self.assertEqual(projected['lastResult'], 'dry_run')
        self.assertEqual(projected['lastTrigger'], 'manual')
        self.assertNotIn(str(self.root), json.dumps(projected))
        self.assertNotIn('pid', projected)

    def test_lock_contention_returns_busy_and_preserves_run_state(self):
        _write_snapshot(self.root, snapshot(issues=[issue(10)]))
        fd = goals_runner._open_lock(self.root)
        self.assertIsNotNone(fd)
        try:
            result = goals_runner.evaluate_project(
                self.root, repo=REPO, manual=True, live=False, at=NOW + 1)
            self.assertEqual(result['status'], 'busy')
            # A busy pass must not touch the run-state file at all.
            self.assertFalse(goals_runner.run_state_path(self.root).exists())
            outcome = goals_runner.request_evaluate(self.root, repo=REPO)
            self.assertFalse(outcome['started'])
            self.assertEqual(outcome['status'], 'running')
        finally:
            import os
            os.close(fd)

    def test_stale_running_state_reconciles_via_lock_probe(self):
        goals_runner._write_json_atomic(
            self.root, goals_runner.run_state_path(self.root),
            {**goals_runner._empty_state(REPO), 'running': True,
             'pid': 999999, 'startedAt': NOW, 'lastRunAt': NOW})
        # No lock holder -> the next read marks the run interrupted.
        projected = goals_runner.project_run_state(self.root)
        self.assertFalse(projected['running'])
        self.assertEqual(projected['lastResult'], 'interrupted')
        self.assertEqual(projected['lastError'], 'evaluate_interrupted')

    def test_running_claim_inside_spawn_grace_is_not_reconciled(self):
        # request_evaluate claims running=True before the child can take the
        # lock; inside the grace window the projection must keep reporting it.
        record = {**goals_runner._empty_state(REPO), 'running': True,
                  'pid': None, 'startedAt': 10_000, 'lastRunAt': 10_000,
                  'lastTrigger': 'manual'}
        goals_runner._write_json_atomic(
            self.root, goals_runner.run_state_path(self.root), record)
        fresh = goals_runner.load_run_state(
            self.root, now=10_000 + goals_runner.SPAWN_GRACE_MS - 1)
        self.assertTrue(fresh['running'])
        stale = goals_runner.load_run_state(
            self.root, now=10_000 + goals_runner.SPAWN_GRACE_MS + 1)
        self.assertFalse(stale['running'])
        self.assertEqual(stale['lastResult'], 'interrupted')

    def test_planner_error_is_isolated_and_recorded(self):
        other = _second_root(self)
        # Corrupt the proposals store so the planner raises inside the pass.
        (self.root / 'goals-proposals.json').write_text('{corrupt',
                                                      encoding='utf-8')
        outcomes = goals_runner.watch_once(
            [{'stateDir': str(self.root), 'repo': REPO, 'repoRoot': None},
             {'stateDir': str(other), 'repo': REPO, 'repoRoot': None}],
            live=False, at=NOW + 1)
        self.assertEqual([row['status'] for row in outcomes],
                         ['error', 'skipped'])
        state = goals_runner.load_run_state(self.root)
        self.assertEqual(state['lastResult'], 'error')
        self.assertTrue(state['lastError'])
        self.assertNotIn(str(self.root), state['lastError'])
        # The healthy project still completed its own pass.
        self.assertEqual(goals_runner.load_run_state(other)['lastResult'],
                         'skipped')

    def test_watch_once_isolates_missing_state_dir(self):
        good = _second_root(self)
        outcomes = goals_runner.watch_once(
            [{'stateDir': '/nonexistent/ae-runner-test', 'repo': REPO,
              'repoRoot': None},
             {'stateDir': str(good), 'repo': REPO, 'repoRoot': None}],
            live=False, at=NOW + 1)
        self.assertEqual(outcomes[0]['status'], 'error')
        self.assertEqual(outcomes[1]['status'], 'skipped')

    def test_runner_surfaces_distinct_planner_error_codes_without_leaks(self):
        _write_snapshot(self.root, snapshot(issues=[
            issue(10, labels=['agent-ready', 'core']),
        ]))
        cases = [
            ('   \n', 'planner_empty_output'),
            ('{not-valid-json', 'planner_output_invalid'),
            (json.dumps({'summary': 'secret untrusted /Users/leak/path',
                         'goals': []}),
             'proposal_draft_goals_invalid'),
        ]
        for idx, (raw_output, expected_code) in enumerate(cases, start=1):
            with mock.patch.object(goals_planner, '_invoke_planner_agent',
                                   return_value=raw_output):
                result = goals_runner.evaluate_project(
                    self.root, repo=REPO, repo_root='/Users/secret/repo',
                    manual=True, live=True, agent='agy', at=NOW + idx * 1000)
            self.assertEqual(result['status'], 'error')
            self.assertEqual(result['error'], expected_code)
            state = goals_runner.project_run_state(self.root)
            self.assertEqual(state['lastResult'], 'error')
            self.assertEqual(state['lastError'], expected_code)
            self.assertNotIn('/Users/secret/repo', state['lastError'])
            self.assertNotIn('/Users/leak/path', state['lastError'])
        logs = sorted((self.root / 'goals-planner-logs').glob('*.log'))
        self.assertEqual(len(logs), len(cases))
        logged_errors = [
            json.loads(p.read_text(encoding='utf-8'))['payload']['error']
            for p in logs
        ]
        self.assertEqual(logged_errors, [code for _, code in cases])


class RequestEvaluateTests(LifecycleCase):
    def setUp(self):
        super().setUp()
        goals_module.save(self.root, [_goal()], at=NOW, repo=REPO)

    def test_spawn_argv_and_duplicate_refusal(self):
        spawned = []

        class FakeProc:
            pid = 43210

        def fake_popen(argv, **kwargs):
            spawned.append((argv, kwargs))
            return FakeProc()

        with mock.patch.object(goals_runner.subprocess, 'Popen',
                               side_effect=fake_popen):
            outcome = goals_runner.request_evaluate(
                self.root, repo=REPO, live=True, timeout_seconds=45)
        self.assertTrue(outcome['started'])
        argv = spawned[0][0]
        self.assertIn('evaluate', argv)
        self.assertIn('--manual', argv)
        self.assertIn('--live', argv)
        self.assertIn(str(self.root), argv)
        self.assertIn('45', argv)
        # Simulate the child mid-run: run-state running + lock held.
        goals_runner._write_json_atomic(
            self.root, goals_runner.run_state_path(self.root),
            {**goals_runner._empty_state(REPO), 'running': True,
             'pid': 43210, 'startedAt': NOW, 'lastRunAt': NOW})
        fd = goals_runner._open_lock(self.root)
        try:
            again = goals_runner.request_evaluate(self.root, repo=REPO)
            self.assertFalse(again['started'])
            self.assertEqual(again['status'], 'running')
        finally:
            import os
            os.close(fd)

    def test_request_evaluate_claims_running_before_spawn_returns(self):
        class FakeProc:
            pid = 555

        with mock.patch.object(goals_runner.subprocess, 'Popen',
                               return_value=FakeProc()):
            outcome = goals_runner.request_evaluate(self.root, repo=REPO)
        self.assertTrue(outcome['started'])
        # The immediate projection already reports the run in flight even
        # though the (fake) child never took the lock.
        projected = goals_runner.project_run_state(self.root)
        self.assertTrue(projected['running'])
        self.assertEqual(projected['lastTrigger'], 'manual')
        # A duplicate trigger is refused while the claim is fresh.
        with mock.patch.object(goals_runner.subprocess, 'Popen') as popen:
            again = goals_runner.request_evaluate(self.root, repo=REPO)
        self.assertFalse(again['started'])
        self.assertEqual(again['status'], 'running')
        popen.assert_not_called()

    def test_spawn_failure_rolls_back_the_running_claim(self):
        with mock.patch.object(goals_runner.subprocess, 'Popen',
                               side_effect=OSError('boom')):
            with self.assertRaises(goals_runner.GoalsRunnerError) as ctx:
                goals_runner.request_evaluate(self.root, repo=REPO)
        self.assertEqual(ctx.exception.code, 'runner_spawn_failed')
        state = goals_runner.load_run_state(self.root, reconcile=False)
        self.assertFalse(state['running'])


class WatchConfigTests(LifecycleCase):
    def test_iter_projects_merges_config_and_flags_without_duplicates(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / 'watch.json'
            cfg_path.write_text(json.dumps({
                'intervalSeconds': 600,
                'projects': [
                    {'stateDir': '/cfg/a', 'repo': 'id:a', 'repoRoot': '/repo/a'},
                    {'stateDir': '/cfg/b'},
                ],
            }), encoding='utf-8')
            config = goals_runner.load_watch_config(str(cfg_path))
        projects = goals_runner.iter_projects(config, {
            'state_dirs': ['/cli/c', '/cfg/a'],
            'repo_roots': ['/repo/c'],
        })
        dirs = [p['stateDir'] for p in projects]
        self.assertEqual(dirs, ['/cfg/a', '/cfg/b', '/cli/c'])
        self.assertEqual(projects[0]['repoRoot'], '/repo/a')
        self.assertEqual(projects[2]['repoRoot'], '/repo/c')

    def test_watch_once_empty_projects_is_refused_by_cli_contract(self):
        # iter_projects with no inputs yields nothing; main() refuses it.
        self.assertEqual(goals_runner.iter_projects({}, {
            'state_dirs': [], 'repo_roots': []}), [])

    def test_watch_options_let_config_agent_win_over_flag_default(self):
        # --agent defaults to None so a config 'agent' is not shadowed; an
        # explicit flag still wins, and 'codex' is only the last resort.
        args = goals_runner.build_parser().parse_args(
            ['watch', '--once', '--state-dir', '/x'])
        self.assertIsNone(args.agent)
        options = goals_runner._watch_options(args, {'agent': 'agy'})
        self.assertEqual(options['agent'], 'agy')
        explicit = goals_runner.build_parser().parse_args(
            ['watch', '--once', '--state-dir', '/x', '--agent', 'codex'])
        self.assertEqual(
            goals_runner._watch_options(explicit, {'agent': 'agy'})['agent'],
            'codex')
        self.assertEqual(goals_runner._watch_options(args, {})['agent'],
                         'codex')
        self.assertTrue(goals_runner._watch_options(
            args, {'live': True})['live'])


if __name__ == '__main__':
    unittest.main()
