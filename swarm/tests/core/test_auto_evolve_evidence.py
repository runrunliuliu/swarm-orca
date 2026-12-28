"""AE-09 evidence protocol: verification gates, review head, and merge is separate."""

import json
import unittest

import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle
from auto_evolve_fixture import LifecycleCase, change, verification


class EvidenceCase(LifecycleCase):
    def validated(self):
        ref = self.running()
        evidence.record_change(self.root, ref, change())
        return ref

    def ready(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification())
        evidence.submit_for_review(self.root, ref)
        return ref

    def assert_refused(self, code, call):
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            call()
        self.assertEqual(caught.exception.code, code)

    def evidence_path(self, ref, kind, revision=1):
        return (self.root / 'ledger' / 'tasks' / ref['taskKey'] / 'evidence'
                / ref['attemptId'] / kind / ('%04d.json' % revision))


class VerificationGateTests(EvidenceCase):
    def test_missing_verification_cannot_enter_ready_for_review(self):
        ref = self.validated()
        self.assert_refused('verification_missing',
                            lambda: evidence.submit_for_review(self.root, ref))
        self.assertEqual(self.attempt(ref)['state'], 'Validating')
        self.assertEqual(self.attempt(ref)['completion']['verification'], 'missing')

    def test_failed_verification_cannot_enter_ready_for_review(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification(exit_code=1))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))
        self.assertEqual(self.attempt(ref)['state'], 'Validating')
        self.assertEqual(self.attempt(ref)['completion']['verification'], 'failed')
        lifecycle.transition(self.root, ref, 'Failed', reason='verification_failed')
        self.assertEqual(self.attempt(ref)['state'], 'Failed')

    def test_verification_for_another_head_is_stale(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification(head='d' * 40))
        self.assert_refused('verification_stale',
                            lambda: evidence.submit_for_review(self.root, ref))
        self.assertEqual(self.attempt(ref)['state'], 'Validating')

    def test_same_command_rerun_pass_supersedes_earlier_failure(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification(
            exit_code=1, startedAt=30, finishedAt=40))
        evidence.record_verification(self.root, ref, verification(
            startedAt=50, finishedAt=60))
        evidence.submit_for_review(self.root, ref)
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'ReadyForReview')
        self.assertEqual(attempt['completion']['verification'], 'passed')

    def test_same_command_later_failure_still_blocks(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification(
            startedAt=30, finishedAt=40))
        evidence.record_verification(self.root, ref, verification(
            exit_code=1, startedAt=50, finishedAt=60))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))
        self.assertEqual(self.attempt(ref)['state'], 'Validating')

    def test_different_command_failure_is_not_covered_by_a_pass(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification(
            command='tests/run_blast.sh', exit_code=1,
            startedAt=30, finishedAt=40))
        evidence.record_verification(self.root, ref, verification(
            startedAt=50, finishedAt=60))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))

    def test_different_cwd_failure_is_not_covered_by_a_pass(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification(
            cwd='/tmp/other-worktree', exit_code=1,
            startedAt=30, finishedAt=40))
        evidence.record_verification(self.root, ref, verification(
            startedAt=50, finishedAt=60))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))

    def test_pass_for_another_head_does_not_cover_current_failure(self):
        ref = self.running()
        evidence.record_change(self.root, ref, change(head='d' * 40))
        evidence.record_verification(self.root, ref, verification(
            head='d' * 40, exit_code=1, startedAt=30, finishedAt=40))
        evidence.record_verification(self.root, ref, verification(
            head='c' * 40, startedAt=50, finishedAt=60))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))

    def test_passed_verification_promotes_and_releases_the_slot(self):
        ref = self.ready()
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'ReadyForReview')
        self.assertEqual(attempt['completion']['verification'], 'passed')
        self.assertEqual(attempt['occupancy'], {
            'issueClaim': 'held', 'executionSlot': 'released',
            'reservation': 'settled', 'allowAutoRetry': None})
        self.assertEqual(attempt['completion']['review'], 'pending')

    def test_verification_contract_rejects_contradictions(self):
        ref = self.validated()
        cases = [
            ('verification_passed_contradicts_exit_code',
             verification(exit_code=0, passed=False)),
            ('verification_cwd_absolute_required', verification(cwd='relative/path')),
            ('verification_sha_required', verification(head='not-a-sha')),
            ('verification_times_out_of_order', verification(finishedAt=1)),
        ]
        for code, value in cases:
            with self.subTest(code=code):
                self.assert_refused(code,
                                    lambda: evidence.record_verification(self.root, ref, value))


DOCS_CHANGE = [{'path': 'swarm/docs/design/task-workbench/README.md'}]
EMPTY_SELECTION = 'tests/run_blast.sh --range bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb --dry-run'


class DocsOnlyGateTests(EvidenceCase):
    def docs_validated(self, paths=None):
        ref = self.running()
        evidence.record_change(self.root, ref, change(changedPaths=paths or DOCS_CHANGE))
        return ref

    def test_docs_only_change_accepts_empty_selection_probe(self):
        ref = self.docs_validated()
        evidence.record_verification(
            self.root, ref, verification(command=EMPTY_SELECTION, exit_code=2))
        evidence.submit_for_review(self.root, ref)
        self.assertEqual(self.attempt(ref)['state'], 'ReadyForReview')
        self.assertEqual(self.attempt(ref)['completion']['verification'], 'passed')

    def test_docs_only_change_accepts_explicit_not_applicable(self):
        ref = self.docs_validated()
        evidence.record_verification(self.root, ref, verification(
            command='docs-only change, no runnable tests', exit_code=0,
            scope='not-applicable'))
        evidence.submit_for_review(self.root, ref)
        self.assertEqual(self.attempt(ref)['state'], 'ReadyForReview')

    def test_docs_only_change_still_refuses_a_real_failure(self):
        ref = self.docs_validated()
        evidence.record_verification(self.root, ref, verification(exit_code=1))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))
        self.assertEqual(self.attempt(ref)['state'], 'Validating')

    def test_code_change_with_empty_selection_probe_stays_failed(self):
        ref = self.validated()
        evidence.record_verification(
            self.root, ref, verification(command=EMPTY_SELECTION, exit_code=2))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))
        self.assertEqual(self.attempt(ref)['state'], 'Validating')

    def test_code_change_cannot_claim_not_applicable(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification(
            command='no applicable tests', exit_code=0, scope='not-applicable'))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))

    def test_only_allowlisted_paths_count_as_docs_only(self):
        ref = self.docs_validated([
            {'path': 'swarm/docs/a.md'}, {'path': 'swarm/skills/auto-evolve/SKILL.md'}])
        evidence.record_verification(
            self.root, ref, verification(command=EMPTY_SELECTION, exit_code=2))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))


class ReviewGateTests(EvidenceCase):
    def test_accepted_review_is_not_a_merge(self):
        ref = self.ready()
        evidence.record_review(self.root, ref, {
            'verdict': 'accepted', 'reviewer': 'reviewer', 'reviewedHeadSha': 'c' * 40,
            'at': 30})
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'Accepted')
        self.assertEqual(attempt['completion']['review'], 'accepted')
        self.assertIsNone(attempt['completion']['merged'])
        report = evidence.status(self.root, ref['taskKey'])
        self.assertTrue(report['attempts'][0]['gates']['accepted']['ok'])

    def test_merge_state_is_recorded_only_after_review(self):
        ref = self.ready()
        evidence.record_review(self.root, ref, {
            'verdict': 'accepted', 'reviewer': 'reviewer', 'reviewedHeadSha': 'c' * 40,
            'at': 30})
        evidence.record_merge(self.root, ref, {'merged': False, 'at': 40})
        self.assertIs(self.attempt(ref)['completion']['merged'], False)
        evidence.record_merge(self.root, ref, {'merged': True, 'commit': 'd' * 40, 'at': 50})
        self.assertIs(self.attempt(ref)['completion']['merged'], True)

    def test_review_head_must_match_the_current_change(self):
        ref = self.ready()
        self.assert_refused('review_stale', lambda: evidence.record_review(self.root, ref, {
            'verdict': 'accepted', 'reviewer': 'reviewer', 'reviewedHeadSha': 'e' * 40,
            'at': 30}))
        self.assertEqual(self.attempt(ref)['state'], 'ReadyForReview')

    def test_rejected_review_ends_the_attempt_and_does_not_merge(self):
        ref = self.ready()
        evidence.record_review(self.root, ref, {
            'verdict': 'rejected', 'reviewer': 'reviewer', 'reviewedHeadSha': 'c' * 40,
            'at': 30, 'notes': 'needs rework'})
        attempt = self.attempt(ref)
        self.assertEqual(attempt['state'], 'Rejected')
        self.assertEqual(attempt['failure']['code'], 'review_rejected')
        self.assertIsNone(attempt['completion']['merged'])
        self.assertEqual(attempt['occupancy']['issueClaim'], 'released')

    def test_merge_cannot_be_recorded_for_a_rejected_attempt(self):
        ref = self.ready()
        evidence.record_review(self.root, ref, {
            'verdict': 'rejected', 'reviewer': 'reviewer', 'reviewedHeadSha': 'c' * 40,
            'at': 30})
        self.assert_refused('merge_state_not_allowed',
                            lambda: evidence.record_merge(self.root, ref,
                                                          {'merged': False, 'at': 40}))


class EvidenceIntegrityTests(EvidenceCase):
    def test_change_producer_must_match_the_attempt(self):
        ref = self.running()
        self.assert_refused('change_producer_mismatch',
                            lambda: evidence.record_change(self.root, ref,
                                                           change(attempt='other')))

    def test_corrupt_evidence_is_refused_before_gating(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification())
        self.evidence_path(ref, 'change').write_bytes(b'not-json\n')
        self.assert_refused('evidence_corrupt',
                            lambda: evidence.submit_for_review(self.root, ref))

    def test_duplicate_change_is_not_a_second_revision(self):
        ref = self.running()
        first = evidence.record_change(self.root, ref, change())
        second = evidence.record_change(self.root, ref, change())
        self.assertEqual(first['attempts'][0]['evidence']['change']['revision'], 1)
        self.assertEqual(second['attempts'][0]['evidence']['change']['revision'], 1)
        events = sorted((self.root / 'ledger' / 'tasks' / ref['taskKey'] / 'events')
                        .glob('*.json'))
        change_events = [json.loads(path.read_text()) for path in events]
        self.assertEqual(len([event for event in change_events
                              if event.get('evidenceKind') == 'change']), 1)

    def test_unknown_verification_fields_stay_unknown(self):
        ref = self.validated()
        evidence.record_verification(self.root, ref, verification(scope='unknown'))
        attempt = self.attempt(ref)
        self.assertEqual(attempt['completion']['verification'], 'passed')
        self.assertIsNone(attempt['humanInterventions']['count'])


CUSTOM_POLICY = {
    'docsOnlyRoots': ['design/'],
    'emptySelection': {'exitCode': 5, 'commandContains': ['collect-check']},
    'restartRules': [{
        'id': 'ui-runtime',
        'paths': ['ui/'],
        'restartScope': 'ui-restart',
        'restartLevel': 'required',
        'e2eLevel': 'required',
        'afterMerge': True,
        'targets': ['ui'],
        'hint': '重启 UI 并实机复核',
        'checklist': ['重启 UI', '实机复核'],
    }],
}


class PolicyAwareGateTests(EvidenceCase):
    def test_custom_docs_root_accepts_configured_empty_selection_probe(self):
        ref = self.running()
        evidence.record_change(
            self.root, ref, change(changedPaths=[{'path': 'design/note.md'}]),
            policy=CUSTOM_POLICY)
        evidence.record_verification(
            self.root, ref, verification(command='custom collect-check --all', exit_code=5),
            at=11)
        evidence.submit_for_review(self.root, ref, policy=CUSTOM_POLICY)
        self.assertEqual(self.attempt(ref)['state'], 'ReadyForReview')

    def test_default_policy_still_rejects_a_foreign_empty_selection_probe(self):
        ref = self.running()
        evidence.record_change(
            self.root, ref, change(changedPaths=[{'path': 'design/note.md'}]))
        evidence.record_verification(
            self.root, ref, verification(command='custom collect-check --all', exit_code=5))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref))

    def test_disabled_empty_selection_rejects_exit_two_docs_probe(self):
        ref = self.running()
        policy = {**CUSTOM_POLICY, 'emptySelection': None}
        evidence.record_change(
            self.root, ref, change(changedPaths=[{'path': 'design/note.md'}]), policy=policy)
        evidence.record_verification(
            self.root, ref, verification(command=EMPTY_SELECTION, exit_code=2))
        self.assert_refused('verification_failed',
                            lambda: evidence.submit_for_review(self.root, ref, policy=policy))

    def test_change_summary_and_status_carry_project_delivery_hint(self):
        ref = self.running()
        evidence.record_change(
            self.root, ref, change(changedPaths=[{'path': 'ui/app.tsx'}]),
            policy=CUSTOM_POLICY)
        attempt = self.attempt(ref)
        summary = attempt['evidence']['change']['summary']
        self.assertEqual(summary['restartScope'], 'ui-restart')
        self.assertEqual(summary['deliveryHint']['ruleIds'], ['ui-runtime'])
        self.assertEqual(summary['deliveryHint']['checklist'], ['重启 UI', '实机复核'])
        report = evidence.status(self.root, ref['taskKey'], policy=CUSTOM_POLICY)
        ready_attempt = report['attempts'][0]
        self.assertEqual(ready_attempt['restartScope'], 'ui-restart')
        self.assertEqual(ready_attempt['deliveryHint']['e2eLevel'], 'required')
        self.assertEqual(ready_attempt['completion']['restartScope'], 'ui-restart')

    def test_pure_docs_change_reports_no_restart_even_with_runtime_rules(self):
        ref = self.running()
        evidence.record_change(
            self.root, ref, change(changedPaths=[{'path': 'design/note.md'}]),
            policy=CUSTOM_POLICY)
        summary = self.attempt(ref)['evidence']['change']['summary']
        self.assertEqual(summary['restartScope'], 'none')
        self.assertTrue(summary['deliveryHint']['offlineOnly'])


if __name__ == '__main__':
    unittest.main()
