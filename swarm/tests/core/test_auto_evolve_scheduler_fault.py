"""#568 scheduler_fault: stable fingerprint, trusted-replay admission, persisted
two-round review binding, canonical safe outbound text and the shared
registry/dedup/reconcile contract."""

import copy
import tempfile
import unittest
from pathlib import Path

import auto_evolve_issue_draft as draft
import auto_evolve_issue_publish as publish
import auto_evolve_issue_registry as registry
import auto_evolve_issue_review as review
import auto_evolve_lifecycle as lifecycle
import auto_evolve_scheduler_fault as scheduler_fault

BASELINE = 'b' * 40
EVIDENCE_VERSION = 'ev-sched-1'
TRUSTED_REPO = 'runrunliuliu/swarm-orca'
REVIEW_KEY = 'r' * 64
AUTH = {'repo': TRUSTED_REPO, 'enabled': True, 'paused': False,
        'expiresAt': 2_000_000_000_000, 'dailyCap': 5,
        'kinds': {'scheduler_fault': True}}

VERIFIER_RESULT = {
    'verifier': 'trusted_replay',
    'detector': 'auto_evolve_watchdog',
    'detectorVersion': 'watchdog/1',
    'baselineSha': BASELINE,
    'repo': TRUSTED_REPO,
    'identity': 'evt-1',
    'evidenceVersion': EVIDENCE_VERSION,
    'reproduced': True,
    'isolated': True,
    'sameBranch': True,
    'control': {'passed': True, 'baselineSha': BASELINE,
                'case': 'normal_dispatch'},
    'rounds': 2,
    'attribution': {'normalPause': False, 'permission': False,
                    'quota': False},
}


def verifier_result(**overrides):
    result = copy.deepcopy(VERIFIER_RESULT)
    result.update(overrides)
    return result


def verifier(ref):
    return copy.deepcopy(VERIFIER_RESULT) if ref == 'replay-1' else None


class FakeAdapter:
    def __init__(self, lose_receipt=False):
        self.created = []
        self.by_marker = {}
        self.lose_receipt = lose_receipt
        self._n = 0

    def find_by_marker(self, marker):
        return self.by_marker.get(marker)

    def create_issue(self, payload):
        self._n += 1
        self.created.append(payload)
        if self.lose_receipt:
            raise TimeoutError('receipt lost')
        receipt = {'number': 300 + self._n,
                   'url': 'https://example.invalid/issues/%d' % (300 + self._n),
                   'labels': list(payload.get('labels') or [])}
        self.by_marker[payload['fingerprint']] = receipt
        return receipt


def valid_candidate(repo=TRUSTED_REPO, **overrides):
    event = {'event_key': 'evt-1', 'signal': 'candidate_blocked',
             'repo': repo, 'domain': 'dispatch',
             'stage': 'claim', 'reason': 'repeated_block',
             'object': 'issue:1', 'state': 'reported', 'episode': 2,
             'hit_count': 5, 'first_seen_at': 1, 'last_seen_at': 2,
             'evidence_seqs': [1, 2], 'detail': {}}
    kwargs = {'repo': repo, 'detector_version': 'watchdog/1',
              'persistent_impact': {'crossRounds': True, 'rounds': 3,
                                    'firstSeenAt': 1, 'lastSeenAt': 2},
              'exclusions': {'normalPause': False, 'permission': False,
                             'quota': False},
              'baseline_reproduction': {'baselineSha': BASELINE,
                                        'evidenceRef': 'replay-1'},
              'verification': {'ref': 'replay-1'},
              'evidence_refs': ['ev-1'],
              'public': {'reproSteps': ['Replay watchdog pack ev-1 on the '
                                        'frozen baseline.']}}
    kwargs.update(overrides)
    candidate = scheduler_fault.candidate_from_fault_event(event, **kwargs)
    candidate['admission'] = scheduler_fault.scheduler_fault_admission(
        candidate, verifier=verifier)
    return candidate


def pass_verdict():
    return {'verdict': 'PASS',
            'findings': [{'item': 'persistent scheduler fault',
                          'status': 'satisfied',
                          'reason': 'evidence supports it'}],
            'evidenceRefs': ['ev-1'], 'rationale': 'ok', 'suggestions': []}


def reviewed_pass(state_dir, draft_doc, *, reviewer_fn=None,
                  fingerprint=REVIEW_KEY, evidence_version=EVIDENCE_VERSION,
                  baseline_sha=BASELINE):
    """A real persisted two-round ReviewSession PASS for ``draft_doc``."""
    session = review.ReviewSession(
        state_dir, fingerprint, drafter='analyst-1', reviewer='reviewer-9',
        resolver=lambda ref: 'd' * 64, clock=lambda: 1_700_000_000)
    session.bind_reviewer(reviewer_fn or (lambda bundle: pass_verdict()))
    outcome = session.round1(scheduler_fault.round1_bundle(
        task_requirement='verify scheduler fault evidence',
        evidence=[{'ref': 'ev-1', 'digest': 'd' * 64}]))
    if outcome.get('status') != 'round2':
        raise AssertionError('round1 did not reach round2: %s' % outcome)
    result = session.round2(draft_doc, {'mechanism': 'm'},
                            evidence_version=evidence_version,
                            baseline_sha=baseline_sha)
    if result.get('status') != 'passed':
        raise AssertionError('round2 did not pass: %s' % result)
    record = dict(result['passRecord'])
    record['reviewFingerprint'] = session.fingerprint
    return record


class PublishCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name).resolve() / 'state'
        self.candidate = valid_candidate()
        self.draft_doc = draft.build_draft(self.candidate,
                                           kind='scheduler_fault')
        self.pass_record = reviewed_pass(self.state, self.draft_doc)
        self.publisher = scheduler_fault.SchedulerFaultPublisher(
            self.state, verifier=verifier, clock=lambda: 1_700_000_000_000)
        self.adapter = FakeAdapter()

    def publish(self, **overrides):
        kwargs = {'candidate': self.candidate,
                  'draft_document': self.draft_doc,
                  'pass_record': self.pass_record,
                  'authorization': AUTH, 'adapter': self.adapter,
                  'evidence_version': EVIDENCE_VERSION,
                  'baseline_sha': BASELINE}
        kwargs.update(overrides)
        return self.publisher.publish(**kwargs)

    def assert_refused(self, code, detail=None, **overrides):
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish(**overrides)
        self.assertEqual(caught.exception.code, code)
        if detail is not None:
            self.assertIn(detail, str(caught.exception.detail))
        self.assertEqual(self.adapter.created, [])


class FingerprintTests(unittest.TestCase):
    def test_stable_across_volatile_ids(self):
        base = valid_candidate()
        variant = valid_candidate()
        variant.update({'observedAt': 123, 'terminalId': 'term-abc',
                        'issueNumber': 556, 'businessIssue': 556,
                        'eventKey': 'evt-2', 'hitCount': 99})
        variant['candidates'][0].update({'eventKey': 'evt-2', 'issue': 556,
                                         'attemptId': 'att-9'})
        self.assertEqual(base['fingerprint'], variant['fingerprint'])
        self.assertEqual(scheduler_fault.scheduler_fault_fingerprint(base),
                         base['fingerprint'])

    def test_volatile_ids_inside_root_cause_are_normalized(self):
        first = valid_candidate()
        second = valid_candidate()
        second['rootCause'] = (
            'scheduler candidate_blocked term_01234567-89ab-cdef-0123-456789abcdef '
            'at 2026-12-27T04:13:52Z issue #568 msg_0123456789ab')
        first['rootCause'] = (
            'scheduler candidate_blocked term_11111111-2222-3333-4444-555555555555 '
            'at 2025-01-01T00:00:00Z issue #1 msg_000000000000')
        self.assertEqual(
            scheduler_fault.scheduler_fault_fingerprint(first),
            scheduler_fault.scheduler_fault_fingerprint(second))

    def test_each_identity_field_changes_fingerprint(self):
        base = valid_candidate()
        for key, value in (('repo', 'runrunliuliu/other'),
                           ('component', 'scheduler/other'),
                           ('stage', 'other_stage'),
                           ('constraint', 'other_constraint'),
                           ('rootCause', 'scheduler_other_root')):
            with self.subTest(key=key):
                changed = valid_candidate()
                changed[key] = value
                self.assertNotEqual(base['fingerprint'],
                                    scheduler_fault.scheduler_fault_fingerprint(
                                        changed))

    def test_root_cause_of_only_volatile_ids_is_incomplete(self):
        candidate = valid_candidate()
        candidate['rootCause'] = 'term_01234567-89ab-cdef-0123-456789abcdef 2026-12-27T04:13:52Z'
        self.assertIsNone(scheduler_fault.scheduler_fault_fingerprint(candidate))


class AdmissionTests(unittest.TestCase):
    def assert_not_admitted(self, candidate, reason, **kwargs):
        admission = scheduler_fault.scheduler_fault_admission(
            candidate, verifier=kwargs.pop('verifier', verifier), **kwargs)
        self.assertFalse(admission['admitted'])
        self.assertIn(reason, admission['reasons'])

    def test_full_chain_admits(self):
        candidate = valid_candidate()
        admission = scheduler_fault.scheduler_fault_admission(
            candidate, verifier=verifier)
        self.assertTrue(admission['admitted'], admission['reasons'])
        self.assertEqual(admission['repo'], TRUSTED_REPO)

    def test_missing_verifier_fails_closed(self):
        admission = scheduler_fault.scheduler_fault_admission(valid_candidate())
        self.assertFalse(admission['admitted'])
        self.assertIn('trusted_verifier_missing', admission['reasons'])

    def test_missing_or_excluded_causes_fail_closed(self):
        missing = valid_candidate()
        del missing['exclusions']
        self.assert_not_admitted(missing, 'exclusions_missing')
        for key, reason in (('normalPause', 'excluded_normal_pause'),
                            ('permission', 'excluded_permission'),
                            ('quota', 'excluded_quota')):
            with self.subTest(key=key):
                candidate = valid_candidate()
                candidate['exclusions'][key] = True
                self.assert_not_admitted(candidate, reason)
        null = valid_candidate()
        null['exclusions']['quota'] = None
        self.assert_not_admitted(null, 'exclusions_invalid')

    def test_impact_must_be_cross_round(self):
        candidate = valid_candidate()
        candidate['persistentImpact'] = {'crossRounds': False, 'rounds': 1}
        self.assert_not_admitted(candidate, 'persistent_impact_unproven')

    def test_detector_must_be_trusted_and_versioned(self):
        candidate = valid_candidate()
        candidate['detector'] = {'name': 'model_guess', 'version': '1',
                                 'status': 'hit'}
        self.assert_not_admitted(candidate, 'detector_untrusted')
        candidate = valid_candidate()
        candidate['detector'] = {'name': 'auto_evolve_watchdog'}
        self.assert_not_admitted(candidate, 'detector_version_missing')
        candidate = valid_candidate()
        candidate['detector']['status'] = 'clues_only'
        self.assert_not_admitted(candidate, 'detector_status')

    def test_trusted_replay_requires_verifier_binding(self):
        candidate = valid_candidate()
        del candidate['baselineReproduction']['evidenceRef']
        candidate['verification'] = {}
        self.assert_not_admitted(candidate, 'verification_ref_missing')

        def wrong_detector(ref):
            return verifier_result(detectorVersion='other/9')
        self.assert_not_admitted(valid_candidate(), 'detector_binding_mismatch',
                                 verifier=wrong_detector)

        def one_round(ref):
            return verifier_result(rounds=1, crossRounds=True)
        self.assert_not_admitted(valid_candidate(), 'cross_round_unverified',
                                 verifier=one_round)

        def no_control(ref):
            result = verifier_result()
            del result['control']
            return result
        self.assert_not_admitted(valid_candidate(), 'control_missing',
                                 verifier=no_control)

        def bad_attribution(ref):
            return verifier_result(attribution={'normalPause': None,
                                                'permission': False,
                                                'quota': False})
        self.assert_not_admitted(valid_candidate(), 'attribution_unverified',
                                 verifier=bad_attribution)

        def wrong_baseline(ref):
            return verifier_result(baselineSha='c' * 40,
                                   control={'passed': True,
                                           'baselineSha': 'c' * 40})
        self.assert_not_admitted(valid_candidate(), 'verifier_baseline_mismatch',
                                 verifier=wrong_baseline)

    def test_replay_binds_fault_identity_and_evidence_version(self):
        candidate = valid_candidate()
        foreign = valid_candidate()
        foreign['rootCause'] = 'scheduler_other_root'
        foreign_fp = scheduler_fault.scheduler_fault_fingerprint(foreign)

        def other_fault(ref):
            return verifier_result(fingerprint=foreign_fp,
                                   repo=TRUSTED_REPO,
                                   evidenceVersion=EVIDENCE_VERSION)
        self.assert_not_admitted(candidate, 'replay_fault_mismatch',
                                 verifier=other_fault)

        def bound(ref):
            return verifier_result(fingerprint=candidate['fingerprint'],
                                   repo=TRUSTED_REPO,
                                   evidenceVersion=EVIDENCE_VERSION)
        admission = scheduler_fault.scheduler_fault_admission(
            candidate, verifier=bound, evidence_version=EVIDENCE_VERSION)
        self.assertTrue(admission['admitted'], admission['reasons'])

        def stale(ref):
            return verifier_result(evidenceVersion='ev-old')
        self.assert_not_admitted(candidate, 'replay_evidence_mismatch',
                                 verifier=stale,
                                 evidence_version=EVIDENCE_VERSION)

        def unbound(ref):
            result = verifier_result()
            del result['repo']
            del result['identity']
            return result
        self.assert_not_admitted(candidate, 'replay_fault_mismatch',
                                 verifier=unbound)

        def no_version(ref):
            result = verifier_result()
            del result['evidenceVersion']
            return result
        self.assert_not_admitted(candidate, 'replay_evidence_unbound',
                                 verifier=no_version)

    def test_model_generated_test_needs_verified_inclusion(self):
        candidate = valid_candidate()
        candidate['baselineReproduction']['generatedBy'] = 'model'
        self.assert_not_admitted(candidate, 'model_test_unapproved')
        candidate['independentApproval'] = {
            'approved': True, 'approvedBy': 'reviewer-9',
            'trustedVerifier': True, 'includedInTrustedVerifier': True}
        self.assert_not_admitted(candidate, 'model_test_unverified')

        def included(ref):
            return verifier_result(modelTestIncluded=True)
        admission = scheduler_fault.scheduler_fault_admission(
            candidate, verifier=included)
        self.assertTrue(admission['admitted'], admission['reasons'])

    def test_repo_scope_is_trusted_swarm_orca_only(self):
        candidate = valid_candidate(repo='example/swarm-orca')
        self.assert_not_admitted(candidate, 'repo_not_allowed')
        candidate = valid_candidate(repo='example/business')
        self.assert_not_admitted(candidate, 'repo_not_allowed')
        alias = valid_candidate()
        alias['targetRepo'] = 'example/other'
        self.assert_not_admitted(alias, 'repo_alias_mismatch')

    def test_allowed_repos_cannot_widen_trusted_set(self):
        candidate = valid_candidate(repo='example/business')
        admission = scheduler_fault.scheduler_fault_admission(
            candidate, verifier=verifier, allowed_repos={'example/business'})
        self.assertFalse(admission['admitted'])
        self.assertIn('repo_not_allowed', admission['reasons'])

    def test_event_repo_mismatch_is_rejected(self):
        event = {'event_key': 'evt-9', 'signal': 'candidate_blocked',
                 'repo': 'example/other', 'domain': 'dispatch',
                 'stage': 'claim', 'reason': 'repeated_block'}
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            scheduler_fault.candidate_from_fault_event(
                event, repo=TRUSTED_REPO,
                baseline_reproduction={'baselineSha': BASELINE,
                                       'evidenceRef': 'replay-1'},
                exclusions={'normalPause': False, 'permission': False,
                            'quota': False},
                persistent_impact={'crossRounds': True, 'rounds': 2})
        self.assertEqual(caught.exception.code, 'fault_event_repo_mismatch')

    def test_spoofed_admission_field_is_ignored(self):
        candidate = valid_candidate()
        del candidate['exclusions']
        candidate['admission'] = {'admitted': True, 'reasons': [],
                                  'independentTasks': 99}
        self.assert_not_admitted(candidate, 'exclusions_missing')


class PublishGateTests(PublishCase):
    def test_full_path_publishes_with_labels_marker_and_kind(self):
        result = self.publish()
        self.assertEqual(result['action'], 'published')
        self.assertEqual(result['labelsMissing'], [])
        payload = self.adapter.created[0]
        self.assertEqual(payload['labels'], ['auto-discovered', 'needs-triage'])
        self.assertIn('<!-- ae-fp:%s -->' % self.candidate['fingerprint'],
                      payload['body'])
        self.assertNotIn('privateEvidence', payload)
        intents = registry.IssueRegistry(self.state).intents_for(
            self.candidate['fingerprint'])
        self.assertEqual(intents[0]['kind'], 'scheduler_fault')
        self.assertFalse(result['autoStartAllowed'])
        self.assertTrue(result['triageRequired'])
        issue = {'number': result['issueNumber'], 'labels': payload['labels'],
                 'body': payload['body']}
        state = publish.triage_state_for_issue(issue)
        self.assertTrue(publish.issue_is_auto_discovered(issue))
        self.assertTrue(publish.scheduler_exclusion(issue, state))
        self.assertFalse(publish.auto_start_allowed(issue, state))

    def test_gate_and_publish_helper(self):
        result = scheduler_fault.gate_and_publish(
            candidate=self.candidate, draft_document=self.draft_doc,
            pass_record=self.pass_record, authorization=AUTH,
            adapter=self.adapter, evidence_version=EVIDENCE_VERSION,
            baseline_sha=BASELINE, state_dir=self.state, verifier=verifier)
        self.assertEqual(result['action'], 'published')

    def test_gate_and_publish_raises_with_reasons(self):
        with self.assertRaises(scheduler_fault.SchedulerFaultRefused) as caught:
            scheduler_fault.gate_and_publish(
                candidate=self.candidate, draft_document=self.draft_doc,
                pass_record=None, authorization=AUTH, adapter=self.adapter,
                evidence_version=EVIDENCE_VERSION, baseline_sha=BASELINE,
                state_dir=self.state, verifier=verifier)
        self.assertIn('review_pass_missing', caught.exception.reasons)

    def test_plain_publisher_requires_scheduler_fault_gate(self):
        plain = publish.Publisher(self.state,
                                  clock=lambda: 1_700_000_000_000)
        with self.assertRaises(publish.PublishRefused) as caught:
            plain.publish(candidate=self.candidate,
                          draft_document=self.draft_doc,
                          pass_record=self.pass_record, authorization=AUTH,
                          adapter=self.adapter, evidence_version=EVIDENCE_VERSION,
                          baseline_sha=BASELINE, kind='scheduler_fault')
        self.assertEqual(caught.exception.code,
                         'scheduler_fault_gate_unavailable')
        self.assertEqual(self.adapter.created, [])

    def test_plain_publisher_refuses_when_gate_refuses(self):
        plain = publish.Publisher(
            self.state, clock=lambda: 1_700_000_000_000,
            scheduler_fault_gate=lambda **kwargs: {
                'publishable': False, 'reasons': ['forced_refusal']})
        with self.assertRaises(publish.PublishRefused) as caught:
            plain.publish(candidate=self.candidate,
                          draft_document=self.draft_doc,
                          pass_record=self.pass_record, authorization=AUTH,
                          adapter=self.adapter, evidence_version=EVIDENCE_VERSION,
                          baseline_sha=BASELINE, kind='scheduler_fault')
        self.assertEqual(caught.exception.code, 'scheduler_fault_gate_refused')
        self.assertIn('forced_refusal', caught.exception.detail)

    def test_spoofed_admission_cannot_publish(self):
        weak = valid_candidate()
        del weak['exclusions']
        weak['admission'] = {'admitted': True, 'reasons': []}
        doc = draft.build_draft(weak, kind='scheduler_fault')
        record = reviewed_pass(self.state, doc, fingerprint='s' * 64)
        self.assert_refused('candidate_not_admitted', candidate=weak,
                            draft_document=doc, pass_record=record)

    def test_kind_switch_is_explicitly_opt_in(self):
        missing_kinds = {k: v for k, v in AUTH.items() if k != 'kinds'}
        self.assert_refused('kind_disabled', authorization=missing_kinds)
        auth = dict(AUTH, kinds={'scheduler_fault': False})
        self.assert_refused('kind_disabled', authorization=auth)
        auth['kinds']['scheduler_fault'] = True
        result = self.publish(authorization=auth)
        self.assertEqual(result['action'], 'published')

    def test_repo_mismatch_and_cross_repo_candidate_refused(self):
        wrong_auth = dict(AUTH, repo='example/other')
        self.assert_refused('scheduler_fault_gate_refused',
                            detail='authorization_repo_mismatch',
                            authorization=wrong_auth)
        foreign = valid_candidate(repo='example/business')
        foreign['admission'] = {'admitted': True, 'reasons': []}
        foreign_doc = draft.build_draft(foreign, kind='scheduler_fault')
        record = reviewed_pass(self.state, foreign_doc, fingerprint='t' * 64)
        self.assert_refused('candidate_not_admitted', candidate=foreign,
                            draft_document=foreign_doc, pass_record=record)

    def test_canonical_body_and_sensitive_text_are_bound(self):
        tampered = copy.deepcopy(self.draft_doc)
        tampered['bodyMarkdown'] += '\nUnrelated injected paragraph.\n'
        tampered['draftDigest'] = draft.draft_digest_of(tampered)
        record = reviewed_pass(self.state, tampered, fingerprint='u' * 64)
        self.assert_refused('scheduler_fault_gate_refused',
                            detail='draft_body_not_canonical',
                            draft_document=tampered, pass_record=record)

        unsafe = copy.deepcopy(self.draft_doc)
        unsafe['publicPayload']['impact'] += (
            ' See term_01234567-89ab-cdef-0123-456789abcdef for details.')
        unsafe['bodyMarkdown'] = draft.body_markdown(unsafe['publicPayload'])
        unsafe['draftDigest'] = draft.draft_digest_of(unsafe)
        record = reviewed_pass(self.state, unsafe, fingerprint='v' * 64)
        self.assert_refused('scheduler_fault_gate_refused',
                            detail='draft_sensitive_content',
                            draft_document=unsafe, pass_record=record)

    def test_persisted_review_is_required(self):
        fabricated = dict(self.pass_record)
        del fabricated['reviewFingerprint']
        self.assert_refused('scheduler_fault_gate_refused',
                            detail='review_session_missing',
                            pass_record=fabricated)

        forged = dict(self.pass_record, draftDigest='x' * 64)
        self.assert_refused('scheduler_fault_gate_refused',
                            detail='review_pass_draft_digest_mismatch',
                            pass_record=forged)

        stale = dict(self.pass_record)
        stale['evidenceVersion'] = 'ev-old'
        # A copied PASS with a changed evidence version must not match the
        # persisted binding even though the fields look self-consistent.
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish(pass_record=stale)
        self.assertEqual(caught.exception.code, 'scheduler_fault_gate_refused')
        self.assertIn('review_pass_evidence_version_mismatch',
                      str(caught.exception.detail))
        self.assertEqual(self.adapter.created, [])

    def test_review_fingerprint_cannot_escape_reviews_dir(self):
        for bad in ('../escape', 'a/b', '..', 'a\\b', '.hidden/x',
                    'bad id', 'x' * 200):
            with self.subTest(bad=bad):
                record = dict(self.pass_record, reviewFingerprint=bad)
                self.assert_refused('scheduler_fault_gate_refused',
                                    detail='review_fingerprint_invalid',
                                    pass_record=record)

    def test_review_fingerprint_symlink_escape_refused(self):
        reviews = self.state / 'reviews'
        reviews.mkdir(parents=True, exist_ok=True)
        outside = Path(tempfile.mkdtemp()).resolve() / 'evil'
        outside.mkdir()
        (reviews / 'evil').symlink_to(outside)
        record = dict(self.pass_record, reviewFingerprint='evil')
        self.assert_refused('scheduler_fault_gate_refused',
                            detail='review_fingerprint_invalid',
                            pass_record=record)
        self.assertEqual(self.adapter.created, [])

    def test_rejected_or_changed_review_cannot_publish(self):
        def reject_fn(bundle):
            return {'verdict': 'REJECT',
                    'findings': [{'item': 'fault claim', 'status': 'violated',
                                  'reason': 'evidence contradicts'}],
                    'evidenceRefs': ['ev-1'], 'rationale': 'no',
                    'suggestions': []}
        other_dir = Path(tempfile.mkdtemp()).resolve() / 'state'
        session = review.ReviewSession(
            other_dir, 'w' * 64, drafter='analyst-1', reviewer='reviewer-9',
            resolver=lambda ref: 'd' * 64, clock=lambda: 1_700_000_000)
        session.bind_reviewer(reject_fn)
        session.round1(scheduler_fault.round1_bundle(
            task_requirement='verify scheduler fault evidence',
            evidence=[{'ref': 'ev-1', 'digest': 'd' * 64}]))
        forged = {'verdict': 'PASS', 'draftDigest': self.draft_doc['draftDigest'],
                  'evidenceVersion': EVIDENCE_VERSION, 'baselineSha': BASELINE,
                  'reviewer': 'reviewer-9', 'revision': 0, 'at': 1,
                  'reviewFingerprint': session.fingerprint}
        publisher = scheduler_fault.SchedulerFaultPublisher(
            other_dir, verifier=verifier, clock=lambda: 1_700_000_000_000)
        with self.assertRaises(publish.PublishRefused) as caught:
            publisher.publish(candidate=self.candidate,
                              draft_document=self.draft_doc,
                              pass_record=forged, authorization=AUTH,
                              adapter=self.adapter,
                              evidence_version=EVIDENCE_VERSION,
                              baseline_sha=BASELINE, kind='scheduler_fault')
        self.assertEqual(caught.exception.code, 'scheduler_fault_gate_refused')
        self.assertIn('review_session_not_passed', str(caught.exception.detail))
        self.assertEqual(self.adapter.created, [])

    def test_duplicate_fingerprint_never_republishes(self):
        self.publish()
        result = self.publish()
        self.assertEqual(result['action'], 'exists')
        self.assertEqual(len(self.adapter.created), 1)

    def test_lost_receipt_reconciles_by_marker_never_resends(self):
        adapter = FakeAdapter(lose_receipt=True)
        result = self.publish(adapter=adapter)
        self.assertEqual(result['action'], 'receipt_unknown')
        again = self.publish(adapter=adapter)
        self.assertEqual(again['action'], 'in_flight')
        self.assertEqual(len(adapter.created), 1)
        adapter.by_marker[self.candidate['fingerprint']] = {
            'number': 555, 'url': 'https://example.invalid/issues/555',
            'labels': ['auto-discovered', 'needs-triage']}
        resolved = self.publisher.reconcile(
            lambda marker: adapter.by_marker.get(marker))
        self.assertEqual(len(resolved), 1)
        third = self.publish(adapter=adapter)
        self.assertEqual(third['action'], 'exists')
        self.assertEqual(len(adapter.created), 1)

    def test_shared_daily_cap_includes_scheduler_fault(self):
        store = registry.IssueRegistry(self.state,
                                       clock=lambda: 1_700_000_000_000)
        at = 1_700_000_000_000
        first = store.claim('a' * 64, kind='failure', mechanism='m',
                            location='l', signature='s', draft_digest='d',
                            payload_digest='p', marker='m1', daily_cap=1,
                            at=at)
        self.assertEqual(first['action'], 'reserved')
        second = store.claim('b' * 64, kind='scheduler_fault', mechanism='m',
                             location='l', signature='s', draft_digest='d',
                             payload_digest='p', marker='m2', daily_cap=1,
                             at=at)
        self.assertEqual(second['action'], 'cap_reached')


class ReviewIsolationTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)

    def test_round1_bundle_carries_no_draft_or_diagnosis_material(self):
        bundle = scheduler_fault.round1_bundle(
            task_requirement='verify scheduler fault evidence',
            evidence=[{'ref': 'ev-1', 'digest': 'd' * 64}])
        for forbidden in review.ROUND1_FORBIDDEN:
            self.assertNotIn(forbidden, bundle)

    def test_round1_rejects_top_level_and_nested_leakage(self):
        base = {'taskRequirement': 'verify scheduler fault evidence',
                'evidence': [{'ref': 'ev-1', 'digest': 'd' * 64}]}
        for key in ('suggestedFix', 'diagnosis', 'score', 'draftDigest',
                    'classification', 'passRecord'):
            with self.subTest(key=key):
                leaked = dict(base, **{key: 'x'})
                with self.assertRaises(lifecycle.LifecycleError) as caught:
                    review.assert_round1_isolated(leaked)
                self.assertEqual(caught.exception.code, 'review_round1_leak')
        nested = {'taskRequirement': 'verify scheduler fault evidence',
                  'evidence': [{'ref': 'ev-1', 'digest': 'd' * 64,
                                'snapshot': {'diagnosis': 'model said fix'}}]}
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            review.assert_round1_isolated(nested)
        self.assertEqual(caught.exception.code, 'review_round1_leak')

    def test_scheduler_round1_is_allowlisted(self):
        bundle = scheduler_fault.round1_bundle(
            task_requirement='verify scheduler fault evidence',
            evidence=[{'ref': 'ev-1', 'digest': 'd' * 64}])
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            scheduler_fault._assert_scheduler_round1(
                dict(bundle, deepAgentConclusion='model said fix'))
        self.assertEqual(caught.exception.code, 'review_round1_leak')
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            scheduler_fault.round1_bundle(
                task_requirement='verify scheduler fault evidence',
                evidence=[{'ref': 'ev-1', 'digest': 'd' * 64,
                           'metadata': {'draft': 'x'}}])
        self.assertEqual(caught.exception.code, 'review_round1_leak')
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            scheduler_fault.round1_bundle(
                task_requirement='verify scheduler fault evidence',
                evidence=[{'ref': 'ev-1', 'digest': 'd' * 64,
                           'snapshot': {'diagnosis': 'model said fix'}}])
        self.assertEqual(caught.exception.code, 'review_round1_leak')

    def test_scheduler_round1_snapshot_has_no_nested_draft_keys(self):
        for snapshot in (
                {'deepAgentConclusion': 'model said fix'},
                {'outer': {'inner': {'draft': 'x'}}},
                {'metadata': {'deepAgentDiagnosis': 'model said fix'}},
                {'cases': [{'detector': 'd', 'passRecord': {}}]}):
            with self.subTest(snapshot=snapshot):
                with self.assertRaises(lifecycle.LifecycleError) as caught:
                    scheduler_fault.round1_bundle(
                        task_requirement='verify scheduler fault evidence',
                        evidence=[{'ref': 'ev-1', 'digest': 'd' * 64,
                                   'snapshot': snapshot}])
                self.assertEqual(caught.exception.code,
                                 'review_round1_leak')
        ok = scheduler_fault.round1_bundle(
            task_requirement='verify scheduler fault evidence',
            evidence=[{'ref': 'ev-1', 'digest': 'd' * 64,
                       'snapshot': {'mechanism': 'm', 'baselineSha': 'b',
                                    'detector': 'auto_evolve_watchdog',
                                    'cases': [{'detector': 'd',
                                               'taskDigest': 't',
                                               'failureDetections': {}}]}}])
        self.assertIn('evidence', ok)

    def test_round2_bundle_binds_versions(self):
        bundle = scheduler_fault.round2_bundle(
            round1_verdict={'verdict': 'PASS', 'findings': []},
            draft_document={'publicPayload': {'title': 't'},
                            'draftDigest': 'x'},
            candidate={'mechanism': 'm'},
            verification={'baselineReproduction': {'reproduced': True}},
            evidence_version=EVIDENCE_VERSION, baseline_sha=BASELINE)
        self.assertEqual(bundle['evidenceVersion'], EVIDENCE_VERSION)
        self.assertEqual(bundle['baselineSha'], BASELINE)
        self.assertIn('verification', bundle)

    def test_two_round_session_end_to_end(self):
        evidence = {'ev-1': 'd' * 64}
        calls = []

        def reviewer_fn(bundle):
            calls.append(sorted(bundle))
            return pass_verdict()

        session, outcome = scheduler_fault.run_two_round_review(
            self.dir, fingerprint='a' * 64, drafter='analyst-1',
            reviewer='reviewer-9',
            task_requirement='verify scheduler fault evidence',
            evidence=[{'ref': 'ev-1', 'digest': 'd' * 64}],
            resolver=lambda ref: evidence.get(ref),
            clock=lambda: 1_700_000_000, reviewer_fn=reviewer_fn)
        self.assertEqual(outcome['status'], 'round2')
        self.assertNotIn('draftDigest', calls[0])
        self.assertNotIn('candidate', calls[0])
        result = session.round2(
            {'publicPayload': {}, 'draftDigest': 'dg'},
            {'mechanism': 'm'},
            evidence_version='ev', baseline_sha='b' * 40)
        self.assertEqual(result['status'], 'passed')
        record = result['passRecord']
        self.assertEqual(record['draftDigest'], 'dg')
        self.assertEqual(record['evidenceVersion'], 'ev')
        self.assertEqual(record['baselineSha'], 'b' * 40)


if __name__ == '__main__':
    unittest.main()
