"""Trusted efficiency-mining judge adapter contract (#638)."""

import argparse
import json
import unittest

import auto_evolve_efficiency_judge as judge
import auto_evolve_efficiency_mining as mining


def brief():
    return {'taskKey': 'issue-610', 'issue': 610, 'wasteMsLow': 240_000,
            'wasteMsHigh': 240_000,
            'coverage': {'testCalls': 2, 'measuredDuration': 2,
                         'estimatedDuration': 0, 'withoutDuration': 0,
                         'withExitVerdict': 2, 'missing': []},
            'groups': [{'family': 'tests/run_offline.sh --modules a.b',
                        'scope': 'targeted', 'count': 2, 'phases': ['milestone'],
                        'duplicateMeasuredMs': 240_000,
                        'duplicateEstimatedMs': 0, 'overlapSuspected': False,
                        'overlapModules': [], 'archiveRepeat': False}]}


def payload():
    return mining.judge_input([brief()])


def args(**overrides):
    base = {'live': False, 'agent': 'codex', 'model': None,
            'reasoning_effort': 'low', 'timeout_seconds': 60}
    base.update(overrides)
    return argparse.Namespace(**base)


class JudgePayloadTests(unittest.TestCase):
    def test_shaped_briefs_are_accepted(self):
        self.assertIsNone(judge.validate_payload(payload()))

    def test_absolute_path_in_a_command_is_refused_not_trimmed(self):
        bad = payload()
        bad['briefs'][0]['groups'][0]['family'] = '/Users/private/run.sh --modules a.b'
        self.assertEqual(judge.validate_payload(bad), 'payload_leak')

    def test_mechanism_whitelist_and_empty_briefs_are_refused(self):
        self.assertEqual(judge.validate_payload({'briefs': []}),
                         'mechanism_invalid')
        self.assertEqual(judge.validate_payload({'mechanisms': [],
                                                 'briefs': []}),
                         'mechanism_invalid')
        self.assertEqual(judge.validate_payload(
            {'mechanisms': ['bogus'], 'briefs': [brief()]}),
            'mechanism_invalid')
        bad = payload()
        bad['briefs'][0]['groups'] = []
        bad['briefs'][0]['signals'] = [{
            'mechanism': 'not_in_whitelist', 'family': 'sleep 30',
            'count': 1, 'wasteMsLow': 1, 'wasteMsHigh': 1, 'detail': {}}]
        self.assertEqual(judge.validate_payload(bad), 'input_invalid')
        bad['briefs'][0]['signals'][0]['mechanism'] = mining.EXPLICIT_SLEEP_WAIT
        self.assertIsNone(judge.validate_payload(bad))
        empty = payload()
        empty['briefs'][0]['groups'] = []
        self.assertEqual(judge.validate_payload(empty), 'input_invalid')
        mistyped = payload()
        mistyped['briefs'][0]['signals'] = {'mechanism': 'x'}
        self.assertEqual(judge.validate_payload(mistyped), 'input_invalid')

    def test_prompt_carries_no_absolute_path(self):
        text = judge.prompt_for(payload())
        self.assertFalse(mining.leaks_absolute_path(text))
        self.assertIn('redundant_test_execution', text)


class JudgeProtocolTests(unittest.TestCase):
    def test_offline_invocation_never_calls_a_model(self):
        reply = judge.mine_payload(payload(), args())
        self.assertEqual(reply, {'reason': 'UNKNOWN: offline_protocol_check'})

    def test_fenced_model_answer_is_parsed(self):
        answer = '```json\n{"findings": [{"taskKey": "issue-610", ' \
                 '"mechanism": "redundant_test_execution", ' \
                 '"site": {"commandFamily": "tests/run_offline.sh --modules a.b"}, ' \
                 '"confidence": "high", "rationale": "repeat"}]}\n```'
        reply = judge.parse_model_text(answer)
        self.assertEqual(reply['findings'][0]['site']['commandFamily'],
                         'tests/run_offline.sh --modules a.b')

    def test_malformed_answer_degrades_to_unknown(self):
        for text in ('not json', '{"findings": {}}', '{"findings": [1]}',
                     '{"findings": [{"taskKey": "x"}]}'):
            with self.subTest(text=text):
                reply = judge.parse_model_text(text)
                self.assertTrue(reply['reason'].startswith('UNKNOWN:'))

    def test_unknown_answer_is_never_a_finding(self):
        self.assertTrue(judge.parse_model_text(None)['reason'].startswith('UNKNOWN:'))


if __name__ == '__main__':
    unittest.main()
