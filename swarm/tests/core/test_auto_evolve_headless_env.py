"""Contract tests for stripping ORCA_* env vars in headless agent subprocesses (#714)."""

import json
import os
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import auto_evolve_efficiency_judge as efficiency_judge
import auto_evolve_goal_judge as goal_judge
import auto_evolve_headless_env as headless_env
import auto_evolve_reviewer_adapter as reviewer_adapter
import auto_evolve_watchdog as watchdog

ORCA_POLLUTED_ENV = {
    'ORCA_PANE_KEY': 'tab-1:leaf-1',
    'ORCA_TAB_ID': 'tab-1',
    'ORCA_WORKTREE_ID': 'repo::/tmp/wt',
    'ORCA_TERMINAL_HANDLE': 'term-parent-1',
    'ORCA_AGENT_LAUNCH_TOKEN': 'launch-secret',
    'ORCA_AGENT_SESSION_ID': 'session-1',
    'ORCA_AGENT_HOOK_ENDPOINT': '/tmp/orca-hook/endpoint.env',
    'ORCA_AGENT_HOOK_PORT': '43210',
    'ORCA_AGENT_HOOK_TOKEN': 'hook-secret',
    'ORCA_AGENT_HOOK_ENV': 'prod',
    'ORCA_AGENT_HOOK_VERSION': '2',
    'ORCA_AGENT_HOOK_TRANSPORT': 'raw-json',
    'orca_pane_key': 'case-variant',
}


class ScrubOrcaHookEnvTests(unittest.TestCase):
    def test_strips_all_orca_vars_without_mutating_source(self):
        source = {
            **ORCA_POLLUTED_ENV,
            'PATH': '/usr/bin:/bin',
            'HOME': '/tmp/home',
            'CODEX_HOME': '/tmp/codex',
            'MY_ORCA_NOTE': 'keep-non-prefix',
        }
        snapshot = dict(source)

        cleaned = headless_env.scrub_orca_hook_env(source)

        self.assertEqual(source, snapshot)
        self.assertIsNot(cleaned, source)
        self.assertEqual(cleaned, {
            'PATH': '/usr/bin:/bin',
            'HOME': '/tmp/home',
            'CODEX_HOME': '/tmp/codex',
            'MY_ORCA_NOTE': 'keep-non-prefix',
        })

    def test_empty_base_does_not_fall_back_to_os_environ(self):
        with mock.patch.dict(os.environ, {'AE_SENTINEL': '1', **ORCA_POLLUTED_ENV}):
            self.assertEqual(headless_env.scrub_orca_hook_env({}), {})

    def test_default_reads_os_environ_without_mutating_it(self):
        with mock.patch.dict(os.environ, {'AE_KEEP_VAR': 'keep-me', **ORCA_POLLUTED_ENV}):
            cleaned = headless_env.scrub_orca_hook_env()
            for key, value in ORCA_POLLUTED_ENV.items():
                self.assertEqual(os.environ.get(key), value)
                self.assertNotIn(key, cleaned)
            self.assertEqual(cleaned.get('AE_KEEP_VAR'), 'keep-me')
            if 'PATH' in os.environ:
                self.assertEqual(cleaned.get('PATH'), os.environ['PATH'])


class HeadlessAdapterEnvContractTests(unittest.TestCase):
    def _assert_env_scrubbed(self, captured_env):
        self.assertIsInstance(captured_env, dict)
        leaked = [k for k in captured_env if k.upper().startswith('ORCA_')]
        self.assertEqual(leaked, [], f'leaked ORCA_* env keys: {leaked}')
        self.assertEqual(captured_env.get('AE_KEEP_VAR'), 'keep-me')
        if 'PATH' in os.environ:
            self.assertEqual(captured_env.get('PATH'), os.environ['PATH'])
        for key, value in ORCA_POLLUTED_ENV.items():
            self.assertEqual(os.environ.get(key), value)

    def test_all_headless_adapters_pass_scrubbed_env_without_mutating_parent(self):
        reviewer_reply = json.dumps({
            'verdict': 'PASS',
            'findings': [{'item': 'evidence', 'status': 'satisfied', 'reason': 'ok'}],
            'evidenceRefs': ['fixture:1'],
            'rationale': 'verified',
            'suggestions': [],
        })

        cases = (
            ('efficiency_judge:agy', efficiency_judge, 'agy',
             lambda: efficiency_judge._agent_text(
                 SimpleNamespace(agent='agy', model=None, reasoning_effort='low',
                                 timeout_seconds=10), 'prompt'),
             '{"findings": []}', None),
            ('efficiency_judge:codex', efficiency_judge, 'codex',
             lambda: efficiency_judge._agent_text(
                 SimpleNamespace(agent='codex', model=None, reasoning_effort='low',
                                 timeout_seconds=10), 'prompt'),
             '{"findings": []}', 'finding.json'),
            ('goal_judge:agy', goal_judge, 'agy',
             lambda: goal_judge._agent_text(
                 SimpleNamespace(agent='agy', model=None, reasoning_effort='low',
                                 timeout_seconds=10), 'prompt'),
             '{"goalId": null, "reason": "none"}', None),
            ('goal_judge:codex', goal_judge, 'codex',
             lambda: goal_judge._agent_text(
                 SimpleNamespace(agent='codex', model=None, reasoning_effort='low',
                                 timeout_seconds=10), 'prompt'),
             '{"goalId": null, "reason": "none"}', 'judgement.json'),
            ('reviewer_adapter:agy', reviewer_adapter, 'agy',
             lambda: reviewer_adapter._model_response(
                 SimpleNamespace(agent='agy', model=None, reasoning_effort='high',
                                 timeout_seconds=10),
                 {'taskRequirement': 'check', 'evidence': [{'ref': 'fixture:1'}]},
                 'round1', ['fixture:1']),
             reviewer_reply, None),
            ('reviewer_adapter:codex', reviewer_adapter, 'codex',
             lambda: reviewer_adapter._model_response(
                 SimpleNamespace(agent='codex', model=None, reasoning_effort='high',
                                 timeout_seconds=10),
                 {'taskRequirement': 'check', 'evidence': [{'ref': 'fixture:1'}]},
                 'round1', ['fixture:1']),
             reviewer_reply, 'verdict.json'),
            ('watchdog:codex', watchdog, 'codex',
             lambda: watchdog._agent_text(
                 {'agent': 'codex', 'model': None, 'reasoningEffort': 'low',
                  'timeoutSeconds': 10}, 'prompt', None),
             '{"classification": "unknown"}', '-o'),
        )

        with mock.patch.dict(os.environ, {'AE_KEEP_VAR': 'keep-me', **ORCA_POLLUTED_ENV}):
            for name, module, agent, invoke, output_text, out_target in cases:
                with self.subTest(adapter=name):
                    captured = {}

                    def fake_run(argv, **kwargs):
                        captured['env'] = kwargs.get('env')
                        if out_target == '-o':
                            Path(argv[argv.index('-o') + 1]).write_text(output_text)
                        elif out_target is not None:
                            Path(kwargs['cwd'], out_target).write_text(output_text)
                        return subprocess.CompletedProcess(
                            argv, 0,
                            stdout='' if agent == 'codex' else output_text,
                            stderr='')

                    with mock.patch.object(module.subprocess, 'run', side_effect=fake_run):
                        result = invoke()

                    self.assertIn('env', captured)
                    self._assert_env_scrubbed(captured['env'])
                    if name.startswith('reviewer_adapter:'):
                        self.assertEqual(result['verdict'], 'PASS')
                    else:
                        text, error = result
                        self.assertIsNone(error)
                        self.assertEqual(text, output_text)


if __name__ == '__main__':
    unittest.main()
