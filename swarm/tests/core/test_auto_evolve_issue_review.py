"""AE-13 two-round independent review: isolation, verdicts, revision cap,
timeout/invalid output, evidence resolution and PASS version binding."""

import tempfile
import unittest
from pathlib import Path

import auto_evolve_issue_review as review
import auto_evolve_lifecycle as lifecycle


def verdict(kind, **overrides):
    value = {'verdict': kind,
             'findings': [{'item': 'failure mechanism', 'status': 'satisfied',
                           'reason': 'evidence supports attribution'}],
             'evidenceRefs': ['ev-1'], 'rationale': 'checked',
             'suggestions': []}
    value.update(overrides)
    return value


def bundle(**overrides):
    value = {'taskRequirement': 'launch must deliver the task to an agent',
             'evidence': [{'ref': 'ev-1', 'digest': 'd' * 64,
                           'summary': 'delivery receipt'}]}
    value.update(overrides)
    return value


class ReviewCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.evidence = {'ev-1': 'd' * 64}

    def session(self, reviewer_fn, drafter='drafter-1', reviewer='reviewer-1',
                store=None, fingerprint='f' * 64):
        return review.ReviewSession(
            store or self.dir, fingerprint, drafter=drafter, reviewer=reviewer,
            resolver=lambda ref: self.evidence.get(ref),
            clock=lambda: 1_700_000_000).bind_reviewer(reviewer_fn)

    def assert_code(self, code, call):
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            call()
        self.assertEqual(caught.exception.code, code)


class Round1Tests(ReviewCase):
    def test_draft_material_is_refused(self):
        session = self.session(lambda b: verdict('PASS'))
        leaked = bundle(draft={'publicPayload': {}}, author='drafter-1')
        self.assert_code('review_round1_leak',
                         lambda: session.round1(leaked))

    def test_nested_diagnosis_inside_evidence_is_refused(self):
        session = self.session(lambda b: verdict('PASS'))
        leaked = bundle(evidence=[{'ref': 'ev-1', 'digest': 'd' * 64,
                                   'snapshot': {'diagnosis': 'model conclusion'}}])
        self.assert_code('review_round1_leak',
                         lambda: session.round1(leaked))

    def test_reviewer_must_differ_from_drafter(self):
        self.assert_code('reviewer_not_independent',
                         lambda: review.ReviewSession(
                             self.dir, 'f' * 64, drafter='same', reviewer='same'))

    def test_unresolvable_evidence_blocks_pass(self):
        session = self.session(lambda b: verdict('PASS'))
        bad = bundle(evidence=[{'ref': 'missing', 'digest': 'd' * 64}])
        result = session.round1(bad)
        self.assertEqual(result['status'], 'manual_pending')
        self.assertEqual(result['reason'], 'evidence_unresolvable')

    def test_digest_mismatch_blocks(self):
        session = self.session(lambda b: verdict('PASS'))
        bad = bundle(evidence=[{'ref': 'ev-1', 'digest': 'x' * 64}])
        result = session.round1(bad)
        self.assertEqual(result['status'], 'manual_pending')
        self.assertEqual(result['reason'], 'evidence_unresolvable')

    def test_round1_verdicts_gate_round2(self):
        for kind, expected in (('REJECT', 'rejected'),
                               ('UNKNOWN', 'manual_pending')):
            with self.subTest(kind=kind):
                folder = tempfile.TemporaryDirectory()
                self.addCleanup(folder.cleanup)
                session = review.ReviewSession(
                    Path(folder.name), 'e' * 64, drafter='d', reviewer='r',
                    resolver=lambda ref: self.evidence.get(ref),
                    clock=lambda: 1).bind_reviewer(lambda b: verdict(kind))
                result = session.round1(bundle())
                self.assertEqual(result['status'], expected)

    def test_timeout_and_invalid_output(self):
        def timing_out(b):
            raise review.ReviewTimeout()

        session = self.session(timing_out)
        self.assertEqual(session.round1(bundle())['reason'], 'round1_timeout')

        session2 = self.session(lambda b: {'not': 'a verdict'},
                                fingerprint='f2' * 32)
        self.assertEqual(session2.round1(bundle())['reason'],
                         'round1_invalid_output')


class Round2Tests(ReviewCase):
    def drive_to_round2(self, fn, store=None):
        session = self.session(fn, store=store)
        first = session.round1(bundle())
        self.assertEqual(first['status'], 'round2')
        return session

    def draft_doc(self):
        return {'publicPayload': {'title': 't'}, 'draftDigest': 'dg' * 32,
                'fingerprint': 'f' * 64}

    def test_pass_binds_versions(self):
        session = self.drive_to_round2(lambda b: verdict('PASS'))
        result = session.round2(self.draft_doc(), {'mechanism': 'm'},
                                evidence_version='ev1', baseline_sha='b' * 40)
        self.assertEqual(result['status'], 'passed')
        record = result['passRecord']
        self.assertEqual(record['draftDigest'], 'dg' * 32)
        self.assertEqual(record['evidenceVersion'], 'ev1')
        self.assertEqual(record['baselineSha'], 'b' * 40)
        self.assertEqual(record['reviewer'], 'reviewer-1')

    def test_reject_and_unknown_terminal(self):
        session = self.drive_to_round2(
            lambda b: verdict('REJECT') if 'draftDigest' in b
            else verdict('PASS'))
        self.assertEqual(session.round2(self.draft_doc(), {})['status'],
                         'rejected')

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        session2 = self.drive_to_round2(
            lambda b: verdict('UNKNOWN') if 'draftDigest' in b
            else verdict('PASS'), store=Path(folder.name))
        self.assertEqual(session2.round2(self.draft_doc(), {})['status'],
                         'manual_pending')

    def test_revise_twice_then_manual(self):
        # Round 1 always PASSes; every round 2 asks for a revision until the
        # cap sends the session to manual verification.
        session = self.session(
            lambda b: verdict('REVISE') if 'draftDigest' in b
            else verdict('PASS'))
        session.round1(bundle())
        outcomes = []
        for _ in range(3):
            outcomes.append(session.round2(self.draft_doc(), {})['status'])
            if outcomes[-1] == 'revising':
                session.revise()
                session.round1(bundle())
        self.assertEqual(outcomes, ['revising', 'revising', 'manual_pending'])

    def test_round1_isolation_holds_across_revisions(self):
        calls = {'n': 0}

        def fn(b):
            if 'draftDigest' in b:
                calls['n'] += 1
                return verdict('REVISE' if calls['n'] == 1 else 'PASS')
            return verdict('PASS')

        session = self.session(fn)
        session.round1(bundle())
        self.assertEqual(session.round2(self.draft_doc(), {})['status'],
                         'revising')
        session.revise()
        # Round 1 of revision 1 still refuses draft material.
        self.assert_code('review_round1_leak',
                         lambda: session.round1(bundle(draft={})))
        session.round1(bundle())
        result = session.round2(self.draft_doc(), {}, evidence_version='e',
                                baseline_sha='b' * 40)
        self.assertEqual(result['status'], 'passed')
        self.assertEqual(result['passRecord']['revision'], 1)


if __name__ == '__main__':
    unittest.main()
