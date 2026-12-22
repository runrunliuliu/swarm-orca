"""Trusted relevance judge adapter protocol and cache (AE-G1 / #438).

Every case is offline: the model subprocess is replaced with an injected fake
runner (or a patched ``subprocess.run``) so no CLI, credential or real model is
required.
"""

import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import auto_evolve_goal_judge as goal_judge

ADAPTER = Path(__file__).resolve().parents[2] / 'auto_evolve_goal_judge.py'

PAYLOAD = {
    'issue': {'number': 7, 'title': 'Refactor scheduler cache',
              'labels': ['agent-ready'], 'body': 'Acceptance:\n- done'},
    'goals': [
        {'id': 'g-speed', 'title': 'Make ticks faster', 'priority': 'P0',
         'deferred': False},
        {'id': 'g-docs', 'title': 'Improve docs', 'priority': 'P2',
         'deferred': True, 'reason': 'later'},
    ],
    'goalsVersion': 3,
}


def args(live=True, agent='codex'):
    return SimpleNamespace(live=live, agent=agent, model=None,
                           reasoning_effort='low', timeout_seconds=5)


class RelevanceAdapterProtocolTests(unittest.TestCase):
    def run_cli(self, payload, argv=()):
        completed = subprocess.run(
            [sys.executable, '-B', str(ADAPTER), 'relevance', *argv],
            input=payload if isinstance(payload, str) else json.dumps(payload),
            text=True, capture_output=True, timeout=20)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return json.loads(completed.stdout)

    def test_offline_cli_stdin_stdout_contract_returns_unknown_without_model(self):
        result = self.run_cli(PAYLOAD)
        self.assertEqual(set(result), {'goalId', 'reason'})
        self.assertIsNone(result['goalId'])
        self.assertTrue(result['reason'].startswith(goal_judge.UNKNOWN_PREFIX))
        self.assertIn('offline', result['reason'])

    def test_malformed_or_incomplete_stdin_degrades_to_unknown(self):
        for payload in ('not-json', '{}', json.dumps({
                'issue': {'number': 1}, 'goals': [], 'goalsVersion': '3'})):
            with self.subTest(payload=payload):
                result = self.run_cli(payload)
                self.assertEqual(set(result), {'goalId', 'reason'})
                self.assertIsNone(result['goalId'])
                self.assertIn('input_invalid', result['reason'])

    def test_valid_model_answer_in_whitelist_is_returned(self):
        def fake_run(argv, **kwargs):
            self.assertIn('--sandbox', argv)
            self.assertIn('read-only', argv)
            self.assertIn('model_reasoning_effort="low"', argv)
            Path(kwargs['cwd'], 'judgement.json').write_text(json.dumps(
                {'goalId': 'g-speed', 'reason': 'Speeds up the scheduler'}))
            return subprocess.CompletedProcess(argv, 0, stdout='', stderr='')

        with mock.patch.object(goal_judge.subprocess, 'run', side_effect=fake_run):
            result = goal_judge.judge_payload(PAYLOAD, args())
        self.assertEqual(result, {'goalId': 'g-speed',
                                  'reason': 'Speeds up the scheduler'})

    def test_agy_uses_read_only_print_error_before_model_call(self):
        captured = {}

        def fake_run(argv, **kwargs):
            captured['argv'] = argv
            self.assertIsNone(kwargs['input'])
            return subprocess.CompletedProcess(
                argv, 0, stdout='{"goalId": null, "reason": "no material goal"}',
                stderr='')

        with mock.patch.object(goal_judge.subprocess, 'run', side_effect=fake_run):
            result = goal_judge.judge_payload(PAYLOAD, args(agent='agy'))
        self.assertEqual(result, {'goalId': None, 'reason': 'no material goal'})
        self.assertIn('--sandbox', captured['argv'])
        self.assertIn('--print', captured['argv'])

    def test_goal_id_outside_whitelist_and_bad_shapes_are_unknown(self):
        bad_outputs = (
            {'goalId': 'g-invented', 'reason': 'not supplied'},
            {'goalId': 'g-speed'},
            {'goalId': 'g-speed', 'reason': ''},
            {'goalId': 'g-speed', 'reason': 'x', 'extra': True},
            {'goalId': 3, 'reason': 'wrong type'},
            'not a json object',
        )
        for answer in bad_outputs:
            with self.subTest(answer=answer):
                text = answer if isinstance(answer, str) else json.dumps(answer)

                def fake_run(argv, **kwargs):
                    Path(kwargs['cwd'], 'judgement.json').write_text(text)
                    return subprocess.CompletedProcess(argv, 0, stdout='', stderr='')

                with mock.patch.object(goal_judge.subprocess, 'run', side_effect=fake_run):
                    result = goal_judge.judge_payload(PAYLOAD, args())
                self.assertIsNone(result['goalId'])
                self.assertTrue(result['reason'].startswith(goal_judge.UNKNOWN_PREFIX))

    def test_timeout_exit_and_unavailable_cli_degrade_to_unknown(self):
        cases = (
            subprocess.TimeoutExpired('codex', 5),
            subprocess.CalledProcessError(2, 'codex'),
            FileNotFoundError('codex'),
        )
        for error in cases:
            with self.subTest(error=type(error).__name__):
                with mock.patch.object(goal_judge.subprocess, 'run', side_effect=error):
                    result = goal_judge.judge_payload(PAYLOAD, args())
                self.assertIsNone(result['goalId'])
                self.assertTrue(result['reason'].startswith(goal_judge.UNKNOWN_PREFIX))

    def test_supported_unknown_and_unsupported_agents_degrade(self):
        result = goal_judge.judge_payload(PAYLOAD, args(agent='other'))
        self.assertIsNone(result['goalId'])
        self.assertIn('agent_unsupported', result['reason'])

    def test_main_cli_prints_protocol_json_under_mock_model(self):
        def fake_run(argv, **kwargs):
            Path(kwargs['cwd'], 'judgement.json').write_text(json.dumps(
                {'goalId': 'g-docs', 'reason': 'Advances docs goal'}))
            return subprocess.CompletedProcess(argv, 0, stdout='', stderr='')

        # In-process main keeps stdin/stdout assertion deterministic while the
        # model call remains a patched fake.
        import io
        stdin = io.StringIO(json.dumps(PAYLOAD))
        out = io.StringIO()
        with mock.patch.object(goal_judge.subprocess, 'run', side_effect=fake_run), \
                mock.patch.object(sys, 'stdin', stdin), redirect_stdout(out):
            self.assertEqual(goal_judge.main(['relevance', '--live']), 0)
        result = json.loads(out.getvalue())
        self.assertEqual(result, {'goalId': 'g-docs',
                                  'reason': 'Advances docs goal'})
        self.assertFalse(goal_judge.is_unknown(result))


class JudgementCacheTests(unittest.TestCase):
    def test_key_changes_with_title_body_or_labels(self):
        base = {'title': 'A', 'body': 'B', 'labels': ['x']}
        first = goal_judge.content_key(base)
        self.assertEqual(len(first), 64)
        for change in ({'title': 'A2'}, {'body': 'C'}, {'labels': ['y']}):
            self.assertNotEqual(goal_judge.content_key({**base, **change}), first)

    def test_cache_round_trip_and_corrupt_file_degrade(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            key = goal_judge.content_key(PAYLOAD['issue'])
            entries = {key: {'goalId': None, 'reason': 'no goal', 'goalsVersion': 3,
                             'repo': 'id:repo-test', 'judgedAt': 1000}}
            goal_judge.save_cache(root, entries)
            self.assertEqual(goal_judge.load_cache(root), entries)
            # The file is a plain key->value map keyed by the content digest.
            raw = json.loads((root / goal_judge.CACHE_NAME).read_text())
            self.assertEqual(raw, entries)
            self.assertEqual(list(raw), [key])
            (root / goal_judge.CACHE_NAME).write_text('{broken')
            self.assertEqual(goal_judge.load_cache(root), {})


if __name__ == '__main__':
    unittest.main()
