"""Trusted reviewer adapter protocol (stdin JSON -> validate_verdict JSON)."""

import json
import subprocess
import sys
import unittest
from pathlib import Path

import auto_evolve_issue_review as review

ADAPTER = Path(__file__).resolve().parents[2] / 'auto_evolve_reviewer_adapter.py'


def run(payload, args=()):
    completed = subprocess.run(
        [sys.executable, '-B', str(ADAPTER), *args],
        input=json.dumps(payload), text=True, capture_output=True, timeout=20)
    if completed.returncode != 0:
        raise AssertionError(completed.stderr)
    raw = json.loads(completed.stdout)
    return review.validate_verdict(raw)


class ReviewerAdapterTests(unittest.TestCase):
    def test_valid_round1_bundle_emits_a_validated_non_pass_verdict(self):
        verdict = run({
            'taskRequirement': 'verify the candidate',
            'evidence': [{'ref': 'fixture:1', 'digest': 'd' * 64}],
        }, ['--agent', 'codex', '--model', 'gpt-5', '--reasoning-effort', 'high'])
        self.assertEqual(verdict['verdict'], 'UNKNOWN')
        self.assertEqual(verdict['findings'][0]['status'], 'unknown')
        self.assertEqual(verdict['evidenceRefs'], ['fixture:1'])

    def test_round1_draft_leak_is_refused_as_violated_protocol(self):
        verdict = run({
            'taskRequirement': 'verify the candidate',
            'evidence': [{'ref': 'fixture:1', 'digest': 'd' * 64}],
            'draft': {'title': 'leaked'},
            'author': 'someone',
        })
        self.assertEqual(verdict['verdict'], 'UNKNOWN')
        self.assertEqual(verdict['findings'][0]['status'], 'violated')

    def test_round2_binding_fields_are_required(self):
        verdict = run({
            'phase': 'round2',
            'bundle': {
                'round1Verdict': {'verdict': 'PASS'},
                'draft': {'title': 'draft'},
                'draftDigest': 'd1',
                'evidenceVersion': 'ev1',
                'baselineSha': '',
            },
        })
        self.assertEqual(verdict['verdict'], 'UNKNOWN')
        self.assertEqual(verdict['findings'][0]['status'], 'violated')
        self.assertIn('baselineSha', verdict['findings'][0]['reason'])

    def test_valid_round2_bundle_is_bound_and_validated(self):
        verdict = run({
            'draft': {'title': 'draft'},
            'draftDigest': 'd1',
            'evidenceVersion': 'ev1',
            'baselineSha': 'b' * 40,
            'round1Verdict': {'verdict': 'PASS'},
            'candidate': {'evidenceRefs': ['fixture:1']},
        })
        self.assertEqual(verdict['verdict'], 'UNKNOWN')
        self.assertEqual(verdict['findings'][0]['status'], 'unknown')
        self.assertEqual(verdict['evidenceRefs'], ['fixture:1'])

    def test_malformed_stdin_returns_validated_unknown(self):
        completed = subprocess.run(
            [sys.executable, '-B', str(ADAPTER)],
            input='not-json', text=True, capture_output=True, timeout=20)
        self.assertEqual(completed.returncode, 0)
        verdict = review.validate_verdict(json.loads(completed.stdout))
        self.assertEqual(verdict['verdict'], 'UNKNOWN')


if __name__ == '__main__':
    unittest.main()
