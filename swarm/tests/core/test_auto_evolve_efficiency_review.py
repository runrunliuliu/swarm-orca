"""AE-16 §3: efficiency admission, net-benefit floor, review isolation, the
publish gate that a reviewer PASS cannot bypass, and shared-registry dedup
across failure/efficiency kinds."""

import tempfile
import unittest
from pathlib import Path

import auto_evolve_efficiency_review as eff_review
import auto_evolve_issue_draft as draft
import auto_evolve_issue_publish as publish
import auto_evolve_issue_registry as registry
import auto_evolve_lifecycle as lifecycle

AUTH = {'repo': 'example/project', 'enabled': True, 'paused': False,
        'expiresAt': 2_000_000_000_000, 'dailyCap': 5}
BASELINE = 'b' * 40
EVIDENCE_VERSION = 'ev-eff-1'

POLICY = {'version': 'eff-policy/1', 'period': '2026-W50',
          'primaryMetric': 'time', 'unit': 'seconds', 'floor': 100}

NEW_COSTS = {'development': {'value': 600, 'unit': 'seconds',
                             'basis': 'estimated'},
             'analysis': {'value': 300, 'unit': 'seconds',
                          'basis': 'estimated'},
             'review': {'value': 60, 'unit': 'seconds',
                        'basis': 'estimated'},
             'maintenance': {'value': 40, 'unit': 'seconds',
                             'basis': 'estimated'}}


def eff_candidate(task, attempt='att-1', reproduced=True, **overrides):
    value = {'kind': 'efficiency', 'outcome': 'success', 'taskKey': task,
             'attemptId': attempt, 'case': 'case-%s' % task[:4],
             'mechanism': 'repeated_identical_read',
             'location': 'auto-evolve.duplicate_read',
             'signature': 'same-scope-same-digest-no-write',
             'baselineSha': BASELINE,
             'reproducibleOnBaseline': reproduced,
             'evidenceRefs': ['fixture:%s' % task[:8]]}
    value.update(overrides)
    return value


def admitted_group(tasks=('a' * 64, 'b' * 64), **candidate_overrides):
    import auto_evolve_cluster as cluster
    candidates = [eff_candidate(task, **candidate_overrides)
                  for task in tasks]
    group = cluster.cluster_candidates(candidates)[0]
    group['admission'] = eff_review.efficiency_admission(group['candidates'])
    # Mechanism-level cost estimate the net-benefit computation consumes.
    group['avoidableCost'] = {'value': 30, 'unit': 'seconds',
                              'basis': 'measured_low'}
    group['expectedOccurrences'] = {'value': 40, 'unit': 'count',
                                    'basis': 'observed_frequency'}
    return group


class FakeAdapter:
    def __init__(self):
        self.created = []
        self.by_marker = {}
        self._n = 0

    def find_by_marker(self, marker):
        return self.by_marker.get(marker)

    def create_issue(self, payload):
        self._n += 1
        self.created.append(payload)
        receipt = {'number': 200 + self._n,
                   'url': 'https://example.invalid/issues/%d' % (200 + self._n),
                   'labels': list(payload.get('labels') or [])}
        self.by_marker[payload['fingerprint']] = receipt
        return receipt


class PublishCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name).resolve() / 'state'
        self.group = admitted_group()
        self.draft_doc = draft.build_draft(self.group, kind='efficiency')
        self.pass_record = {'verdict': 'PASS',
                            'draftDigest': self.draft_doc['draftDigest'],
                            'evidenceVersion': EVIDENCE_VERSION,
                            'baselineSha': BASELINE,
                            'reviewer': 'reviewer-1', 'revision': 0,
                            'at': 1}
        self.quality_risk = {'verificationPlan': [
            'replay fixture set must not regress',
            'before/after quality gate must pass']}
        self.publisher = eff_review.EfficiencyPublisher(
            self.state, policy=POLICY, new_costs=NEW_COSTS,
            quality_risk=self.quality_risk,
            clock=lambda: 1_700_000_000_000)
        self.adapter = FakeAdapter()

    def publish(self, **overrides):
        kwargs = {'candidate': self.group,
                  'draft_document': self.draft_doc,
                  'pass_record': self.pass_record,
                  'authorization': AUTH, 'adapter': self.adapter,
                  'evidence_version': EVIDENCE_VERSION,
                  'baseline_sha': BASELINE}
        kwargs.update(overrides)
        return self.publisher.publish(**kwargs)


class AdmissionTests(unittest.TestCase):
    def test_two_independent_reproduced_tasks_admit(self):
        admission = eff_review.efficiency_admission(
            admitted_group()['candidates'])
        self.assertTrue(admission['admitted'])
        self.assertEqual(admission['independentTasks'], 2)

    def test_single_task_or_retry_never_admits(self):
        group = admitted_group(tasks=('a' * 64,))
        group['candidates'].append(eff_candidate('a' * 64, attempt='att-2'))
        admission = eff_review.efficiency_admission(group['candidates'])
        self.assertFalse(admission['admitted'])
        self.assertEqual(admission['independentTasks'], 1)

    def test_unverified_reproduction_blocks(self):
        admission = eff_review.efficiency_admission(
            admitted_group(reproduced=None)['candidates'])
        self.assertFalse(admission['admitted'])
        self.assertIn('baseline_reproduction_unverified',
                      admission['reasons'])

    def test_failure_kind_never_counts_for_efficiency(self):
        import auto_evolve_cluster as cluster
        mixed = [eff_candidate('a' * 64),
                 eff_candidate('b' * 64, kind='failure',
                               outcome='confirmed_failure')]
        group = cluster.cluster_candidates(mixed)[0]
        admission = eff_review.efficiency_admission(group['candidates'])
        self.assertFalse(admission['admitted'])
        self.assertEqual(admission['independentTasks'], 1)


class NetBenefitTests(unittest.TestCase):
    def candidate(self, avoidable=30, occurrences=40):
        return {'avoidableCost': {'value': avoidable, 'unit': 'seconds'},
                'expectedOccurrences': {'value': occurrences, 'unit': 'count'}}

    def test_above_floor_computes(self):
        # 30s × 40 − (600+300+60+40) = 1200 − 1000 = 200 ≥ 100.
        net = eff_review.estimate_net_benefit(self.candidate(), POLICY,
                                              new_costs=NEW_COSTS)
        self.assertEqual(net['status'], 'computed')
        self.assertEqual(net['net'], 200)
        self.assertTrue(net['meetsFloor'])

    def test_below_and_at_floor(self):
        below = eff_review.estimate_net_benefit(
            self.candidate(avoidable=20), POLICY, new_costs=NEW_COSTS)
        self.assertEqual(below['net'], 20 * 40 - 1000)
        self.assertFalse(below['meetsFloor'])
        at = eff_review.estimate_net_benefit(
            self.candidate(avoidable=25), POLICY, new_costs=NEW_COSTS)
        self.assertEqual(at['net'], 0)
        self.assertFalse(at['meetsFloor'])  # floor is strictly positive
        exact = eff_review.estimate_net_benefit(
            self.candidate(avoidable=25, occurrences=44), POLICY,
            new_costs=NEW_COSTS)
        # 25*44 - 1000 = 100 == floor → meets (>=).
        self.assertEqual(exact['net'], 100)
        self.assertTrue(exact['meetsFloor'])

    def test_unknown_maintenance_cost_blocks_total(self):
        costs = dict(NEW_COSTS, maintenance='unknown')
        net = eff_review.estimate_net_benefit(self.candidate(), POLICY,
                                              new_costs=costs)
        self.assertEqual(net['status'], 'unknown')
        self.assertIsNone(net['net'])
        self.assertIn('maintenance', net['unknownCosts'])

    def test_unit_mismatch_refuses(self):
        costs = dict(NEW_COSTS, analysis={'value': 5, 'unit': 'tokens'})
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            eff_review.estimate_net_benefit(self.candidate(), POLICY,
                                            new_costs=costs)
        self.assertEqual(caught.exception.code, 'cost_analysis_unit_mismatch')

    def test_missing_policy_is_not_configured(self):
        policy = eff_review.normalize_policy(None)
        self.assertFalse(policy['configured'])
        with self.assertRaises(lifecycle.LifecycleError):
            eff_review.estimate_net_benefit(self.candidate(), None,
                                            new_costs=NEW_COSTS)


class PublishGateTests(PublishCase):
    def test_full_path_publishes_via_shared_registry(self):
        result = self.publish()
        self.assertEqual(result['action'], 'published')
        self.assertEqual(result['issueNumber'], 201)
        self.assertEqual(len(self.adapter.created), 1)
        payload = self.adapter.created[0]
        self.assertIn('needs-triage', payload['labels'])
        self.assertIn('auto-discovered', payload['labels'])
        self.assertIn('<!-- ae-fp:%s -->' % self.group['fingerprint'],
                      payload['body'])
        # The registry recorded kind=efficiency for this fingerprint.
        intents = registry.IssueRegistry(self.state).intents_for(
            self.group['fingerprint'])
        self.assertEqual(intents[0]['kind'], 'efficiency')

    def test_reviewer_pass_cannot_bypass_programmatic_gate(self):
        # PASS bound correctly, but maintenance cost unknown → refused.
        publisher = eff_review.EfficiencyPublisher(
            self.state, policy=POLICY,
            new_costs=dict(NEW_COSTS, maintenance='unknown'),
            quality_risk=self.quality_risk,
            clock=lambda: 1_700_000_000_000)
        with self.assertRaises(publish.PublishRefused) as caught:
            publisher.publish(candidate=self.group,
                              draft_document=self.draft_doc,
                              pass_record=self.pass_record,
                              authorization=AUTH, adapter=self.adapter,
                              evidence_version=EVIDENCE_VERSION,
                              baseline_sha=BASELINE)
        self.assertEqual(caught.exception.code,
                         'efficiency_gate_refused')
        self.assertIn('net_benefit_unknown', caught.exception.detail)
        self.assertEqual(self.adapter.created, [])

    def test_below_floor_refuses_despite_pass(self):
        publisher = eff_review.EfficiencyPublisher(
            self.state, policy=dict(POLICY, floor=100_000),
            new_costs=NEW_COSTS, quality_risk=self.quality_risk,
            clock=lambda: 1_700_000_000_000)
        with self.assertRaises(publish.PublishRefused) as caught:
            publisher.publish(candidate=self.group,
                              draft_document=self.draft_doc,
                              pass_record=self.pass_record,
                              authorization=AUTH, adapter=self.adapter,
                              evidence_version=EVIDENCE_VERSION,
                              baseline_sha=BASELINE)
        self.assertIn('net_benefit_below_floor', caught.exception.detail)
        self.assertEqual(self.adapter.created, [])

    def test_missing_quality_plan_refuses(self):
        publisher = eff_review.EfficiencyPublisher(
            self.state, policy=POLICY, new_costs=NEW_COSTS,
            quality_risk={}, clock=lambda: 1_700_000_000_000)
        with self.assertRaises(publish.PublishRefused) as caught:
            publisher.publish(candidate=self.group,
                              draft_document=self.draft_doc,
                              pass_record=self.pass_record,
                              authorization=AUTH, adapter=self.adapter,
                              evidence_version=EVIDENCE_VERSION,
                              baseline_sha=BASELINE)
        self.assertIn('quality_verification_plan_missing',
                      caught.exception.detail)

    def test_direct_publisher_without_gate_refuses_efficiency(self):
        # The bypass attempt: plain Publisher.publish(kind='efficiency') with
        # a hand-built admitted=True candidate must not reach the adapter.
        plain = publish.Publisher(self.state,
                                  clock=lambda: 1_700_000_000_000)
        spoofed = dict(self.group)
        spoofed['admission'] = {'admitted': True, 'reasons': []}
        with self.assertRaises(publish.PublishRefused) as caught:
            plain.publish(candidate=spoofed, draft_document=self.draft_doc,
                          pass_record=self.pass_record, authorization=AUTH,
                          adapter=self.adapter, evidence_version=EVIDENCE_VERSION,
                          baseline_sha=BASELINE, kind='efficiency')
        self.assertEqual(caught.exception.code,
                         'efficiency_gate_unavailable')
        self.assertEqual(self.adapter.created, [])

    def test_direct_publisher_default_kind_cannot_skip_efficiency_gate(self):
        # Omitting kind on an efficiency candidate must not fall through as
        # 'failure' and bypass the efficiency gate.
        plain = publish.Publisher(self.state,
                                  clock=lambda: 1_700_000_000_000)
        spoofed = dict(self.group)
        spoofed['admission'] = {'admitted': True, 'reasons': []}
        with self.assertRaises(publish.PublishRefused) as caught:
            plain.publish(candidate=spoofed, draft_document=self.draft_doc,
                          pass_record=self.pass_record, authorization=AUTH,
                          adapter=self.adapter, evidence_version=EVIDENCE_VERSION,
                          baseline_sha=BASELINE)
        self.assertEqual(caught.exception.code, 'intent_kind_mismatch')
        self.assertEqual(self.adapter.created, [])

    def test_spoofed_admission_recomputed_at_entry(self):
        # Even through EfficiencyPublisher, admission is recomputed: a single
        # reproduced task cannot publish no matter what the caller claims.
        weak = admitted_group(tasks=('a' * 64,))
        weak['admission'] = {'admitted': True, 'reasons': []}
        # build_draft requires admitted=True on the group object; give it the
        # spoofed group for draft construction only — publish recomputes.
        spoofed_group = dict(weak)
        spoofed_group['admission'] = {'admitted': True, 'independentTasks': 2,
                                      'reasons': []}
        doc = draft.build_draft(spoofed_group, kind='efficiency')
        record = {'verdict': 'PASS', 'draftDigest': doc['draftDigest'],
                  'evidenceVersion': EVIDENCE_VERSION,
                  'baselineSha': BASELINE, 'reviewer': 'r', 'revision': 0,
                  'at': 1}
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish(candidate=weak, draft_document=doc,
                         pass_record=record)
        self.assertEqual(caught.exception.code, 'candidate_not_admitted')
        self.assertEqual(self.adapter.created, [])

    def test_missing_pass_record_refuses(self):
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish(pass_record=None)
        self.assertEqual(caught.exception.code,
                         'efficiency_gate_refused')
        self.assertIn('review_pass_missing', caught.exception.detail)

    def test_gate_and_publish_helper(self):
        result = eff_review.gate_and_publish(
            candidate=self.group, draft_document=self.draft_doc,
            pass_record=self.pass_record, authorization=AUTH,
            adapter=self.adapter, policy=POLICY, new_costs=NEW_COSTS,
            quality_risk=self.quality_risk,
            evidence_version=EVIDENCE_VERSION, baseline_sha=BASELINE,
            state_dir=self.state)
        self.assertEqual(result['action'], 'published')

    def test_gate_and_publish_raises_with_reasons(self):
        with self.assertRaises(eff_review.EfficiencyRefused) as caught:
            eff_review.gate_and_publish(
                candidate=self.group, draft_document=self.draft_doc,
                pass_record=self.pass_record, authorization=AUTH,
                adapter=self.adapter, policy=None, new_costs=NEW_COSTS,
                quality_risk=self.quality_risk,
                evidence_version=EVIDENCE_VERSION, baseline_sha=BASELINE,
                state_dir=self.state)
        self.assertIn('policy_policy_missing', caught.exception.reasons)


class SharedRegistryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name).resolve() / 'state'
        self.store = registry.IssueRegistry(self.state,
                                            clock=lambda: 1_700_000_000_000)

    def claim(self, fingerprint, kind, draft='d', marker='m', cap=5):
        return self.store.claim(
            fingerprint, kind=kind, mechanism='mech', location='loc',
            signature='sig', draft_digest=draft, payload_digest='p',
            marker=marker, daily_cap=cap, at=1_700_000_000_000)

    def test_failure_supersedes_pending_efficiency_intent(self):
        fp = 'f' * 64
        first = self.claim(fp, 'efficiency', draft='e1', marker='m1')
        self.assertEqual(first['action'], 'reserved')
        second = self.claim(fp, 'failure', draft='f1', marker='m2')
        self.assertEqual(second['action'], 'reserved')
        self.assertTrue(second['takeover'])
        intents = self.store.intents_for(fp)
        self.assertEqual([i['kind'] for i in intents], ['failure'])
        # The daily slot was reused, not charged twice.
        self.assertEqual(self.store.daily_count(), 1)

    def test_efficiency_cannot_supersede_failure_or_duplicate(self):
        fp = 'e' * 64
        self.claim(fp, 'failure', draft='f1', marker='m1')
        again = self.claim(fp, 'efficiency', draft='e1', marker='m2')
        self.assertEqual(again['action'], 'in_flight')
        # A second efficiency claim on the same fingerprint also waits.
        third = self.claim(fp, 'efficiency', draft='e2', marker='m3')
        self.assertEqual(third['action'], 'in_flight')

    def test_daily_cap_is_shared_across_kinds(self):
        self.claim('a' * 64, 'failure', draft='d1', marker='m1', cap=1)
        result = self.claim('b' * 64, 'efficiency', draft='d2', marker='m2',
                            cap=1)
        self.assertEqual(result['action'], 'cap_reached')

    def test_published_issue_merges_evidence_no_second_issue(self):
        fp = 'c' * 64
        self.claim(fp, 'efficiency', draft='e1', marker='m1')
        intent = self.store.open_intents()[0]
        self.store.mark_submitted(intent['intentId'])
        self.store.record_receipt(intent['intentId'],
                                  {'number': 55, 'url': 'u', 'labels': []})
        self.store.attach_evidence(fp, 'failure', ['extra-ref'],
                                   mechanism='mech', at=1_700_000_000_000)
        cause = self.store.root_cause(fp)
        self.assertEqual(cause['issueNumber'], 55)
        self.assertEqual(sorted(cause['kinds']), ['efficiency', 'failure'])


class ReviewIsolationTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)

    def test_round1_bundle_carries_no_draft_material(self):
        bundle = eff_review.round1_bundle(
            task_requirement='reduce repeated identical reads',
            evidence=[{'ref': 'ev-1', 'digest': 'd' * 64}])
        for forbidden in review_forbidden():
            self.assertNotIn(forbidden, bundle)

    def test_round2_bundle_binds_versions(self):
        bundle = eff_review.round2_bundle(
            round1_verdict={'verdict': 'PASS', 'findings': []},
            draft_document={'publicPayload': {'title': 't'},
                            'draftDigest': 'x'},
            candidate={'mechanism': 'm'}, baseline={'n': 2},
            net_benefit={'net': 200}, evidence_version=EVIDENCE_VERSION,
            baseline_sha=BASELINE)
        self.assertEqual(bundle['evidenceVersion'], EVIDENCE_VERSION)
        self.assertEqual(bundle['baselineSha'], BASELINE)
        self.assertIn('netBenefit', bundle)

    def test_two_round_session_end_to_end(self):
        import auto_evolve_issue_review as review
        evidence = {'ev-1': 'd' * 64}
        calls = []

        def reviewer_fn(bundle):
            calls.append(sorted(bundle))
            return {'verdict': 'PASS',
                    'findings': [{'item': 'avoidable work',
                                  'status': 'satisfied',
                                  'reason': 'evidence supports it'}],
                    'evidenceRefs': ['ev-1'], 'rationale': 'ok',
                    'suggestions': []}

        session, outcome = eff_review.run_two_round_review(
            self.dir, fingerprint='a' * 64, drafter='analyst-1',
            reviewer='reviewer-9',
            task_requirement='reduce repeated identical reads',
            evidence=[{'ref': 'ev-1', 'digest': 'd' * 64}],
            resolver=lambda ref: evidence.get(ref),
            clock=lambda: 1_700_000_000, reviewer_fn=reviewer_fn)
        self.assertEqual(outcome['status'], 'round2')
        # Round 1 saw no draft keys.
        self.assertNotIn('draftDigest', calls[0])
        result = session.round2(
            {'publicPayload': {}, 'draftDigest': 'dg'},
            {'mechanism': 'm'},
            evidence_version='ev', baseline_sha='b' * 40)
        self.assertEqual(result['status'], 'passed')


def review_forbidden():
    import auto_evolve_issue_review as review
    return review.ROUND1_FORBIDDEN


if __name__ == '__main__':
    unittest.main()
