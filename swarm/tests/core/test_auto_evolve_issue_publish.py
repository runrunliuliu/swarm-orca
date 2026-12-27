"""AE-13 safe publish: shared registry lock/quota across analyzers, lost-
receipt reconcile, review/digest/authorization gates, and the scheduler
exclusion that survives a failed label write."""

import copy
import tempfile
import unittest
from pathlib import Path

import auto_evolve_issue_draft as draft
import auto_evolve_issue_publish as publish
import auto_evolve_issue_registry as registry
import auto_evolve_lifecycle as lifecycle

AUTH = {'repo': 'example/project', 'enabled': True, 'paused': False,
        'expiresAt': 2_000_000_000_000, 'dailyCap': 5}


class FakeAdapter:
    """Injected GitHub adapter; records payloads, can lose receipts."""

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
            # The create may have landed but the receipt never arrived.
            raise TimeoutError('receipt lost')
        receipt = {'number': 100 + self._n,
                   'url': 'https://example.invalid/issues/%d' % (100 + self._n),
                   'labels': list(payload.get('labels') or [])}
        self.by_marker[payload['fingerprint']] = receipt
        return receipt


def admitted_group(tasks=('a' * 64, 'b' * 64),
                   mechanism='launch_command_ineffective',
                   signature='agent-not-running'):
    import auto_evolve_cluster as cluster
    candidates = [{
        'kind': 'failure', 'outcome': 'confirmed_failure',
        'taskKey': task, 'attemptId': 'att-%s' % task[:8],
        'mechanism': mechanism,
        'location': 'auto-evolve.launch', 'signature': signature,
        'reproducibleOnBaseline': True,
        'evidenceRefs': ['fixture:%s' % task[:8]],
    } for task in tasks]
    return cluster.cluster_candidates(candidates)[0]


class PublishCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name).resolve() / 'state'
        self.group = admitted_group()
        self.draft_doc = draft.build_draft(self.group)
        self.pass_record = {'verdict': 'PASS',
                            'draftDigest': self.draft_doc['draftDigest'],
                            'evidenceVersion': 'ev1',
                            'baselineSha': 'b' * 40,
                            'reviewer': 'reviewer-1', 'revision': 0,
                            'at': 1}
        # kind='efficiency' publishes re-run the injected policy gate at the
        # entry; this suite exercises the shared pipeline, so the gate is a
        # stub that reports publishable. The real gate lives in
        # auto_evolve_efficiency_review and is covered by its own tests.
        self.publisher = publish.Publisher(
            self.state, clock=lambda: 1_700_000_000_000,
            efficiency_gate=lambda **kwargs: {'publishable': True,
                                              'reasons': []})
        self.adapter = FakeAdapter()

    def publish(self, **overrides):
        kwargs = {'candidate': self.group, 'draft_document': self.draft_doc,
                  'pass_record': self.pass_record, 'authorization': AUTH,
                  'adapter': self.adapter, 'evidence_version': 'ev1',
                  'baseline_sha': 'b' * 40}
        kwargs.update(overrides)
        return self.publisher.publish(**kwargs)

    def assert_refused(self, code, **overrides):
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish(**overrides)
        self.assertEqual(caught.exception.code, code)


class GateTests(PublishCase):
    def test_end_to_end_publishes_with_marker_and_labels(self):
        result = self.publish()
        self.assertEqual(result['action'], 'published')
        self.assertEqual(result['labelsMissing'], [])
        payload = self.adapter.created[0]
        self.assertEqual(payload['labels'],
                         ['auto-discovered', 'needs-triage'])
        self.assertIn('<!-- ae-fp:%s -->' % self.group['fingerprint'],
                      payload['body'])
        self.assertNotIn('privateEvidence', payload)

    def test_duplicate_fingerprint_never_republishes(self):
        self.publish()
        result = self.publish()
        self.assertEqual(result['action'], 'exists')
        self.assertEqual(len(self.adapter.created), 1)

    def test_body_swap_after_pass_refused(self):
        tampered = copy.deepcopy(self.draft_doc)
        tampered['bodyMarkdown'] += '\nInjected claim.'
        self.assert_refused('draft_digest_mismatch',
                            draft_document=tampered)
        self.assertEqual(len(self.adapter.created), 0)

    def test_label_swap_after_pass_refused(self):
        tampered = copy.deepcopy(self.draft_doc)
        tampered['labels'] = ['agent-ready']
        self.assert_refused('draft_digest_mismatch',
                            draft_document=tampered)
        self.assertEqual(len(self.adapter.created), 0)

    def test_pass_record_binding_enforced(self):
        record = dict(self.pass_record, draftDigest='0' * 64)
        self.assert_refused('pass_draft_mismatch', pass_record=record)
        record = dict(self.pass_record, evidenceVersion='ev2')
        self.assert_refused('pass_evidence_mismatch', pass_record=record)
        record = dict(self.pass_record, baselineSha='c' * 40)
        self.assert_refused('pass_baseline_mismatch', pass_record=record)
        self.assert_refused('review_pass_required',
                            pass_record={'verdict': 'REVISE'})

    def test_existing_remote_issue_without_local_cause_links_instead_of_crashing(self):
        # Marker-bearing issue from another host (or before a local reset):
        # remote coverage wins, evidence is linked, and no create is attempted.
        self.adapter.by_marker[self.group['fingerprint']] = {
            'number': 77, 'url': 'https://example.invalid/issues/77',
            'labels': ['auto-discovered', 'needs-triage']}
        result = self.publish()
        self.assertEqual(result['action'], 'exists')
        self.assertEqual(result['issueNumber'], 77)
        self.assertEqual(len(self.adapter.created), 0)
        cause = self.publisher.registry.root_cause(self.group['fingerprint'])
        self.assertEqual(cause['issueNumber'], 77)
        self.assertEqual(cause['kinds'], ['failure'])
        self.assertEqual(self.publisher.registry.daily_count(), 0)

    def test_candidate_and_authorization_gates(self):
        bad = dict(self.group, admission={'admitted': False})
        self.assert_refused('candidate_not_admitted', candidate=bad)
        self.assert_refused('authorization_disabled',
                            authorization={'repo': 'example/project',
                                           'enabled': False,
                                           'expiresAt': 2_000_000_000_000,
                                           'dailyCap': 5})
        recursive = dict(self.group, origin='auto_discovered_issue')
        self.assert_refused('recursive_candidate', candidate=recursive)

    def test_malformed_candidate_repo_is_never_undeclared(self):
        # A present repo that cannot resolve to an identity is a refusal,
        # not an inheritance of the authorized repo.
        for bad_repo in ('', '   ', 123, {'repo': 'x'}):
            with self.subTest(repo=bad_repo):
                self.assert_refused('authorization_repo_mismatch',
                                    candidate=dict(self.group,
                                                   repo=bad_repo))
        # An absent authorization refuses as disabled, not as a repo
        # mismatch (normalize_authorization carries no repo then).
        self.assert_refused('authorization_disabled',
                            authorization=None)
        # An authorization repo that cannot resolve to an identity refuses
        # even when the candidate declares nothing.
        self.assert_refused(
            'authorization_repo_mismatch',
            authorization=dict(AUTH, repo='/'))
        # A well-formed matching repo still publishes.
        result = self.publish(candidate=dict(self.group,
                                             repo='https://github.com/'
                                                 'Example/Project.git'))
        self.assertEqual(result['action'], 'published')


class RegistryTests(PublishCase):
    def claim_args(self, fingerprint, **overrides):
        args = {'fingerprint': fingerprint, 'kind': 'failure',
                'mechanism': 'launch_command_ineffective',
                'location': 'auto-evolve.launch',
                'signature': 'agent-not-running',
                'draft_digest': 'd' * 64, 'payload_digest': 'p' * 64,
                'marker': fingerprint, 'daily_cap': 2,
                'at': 1_700_000_000_000}
        args.update(overrides)
        return args

    def test_shared_lock_single_intent_across_analyzers(self):
        # Two registry handles on the same store = two analyzers.
        other = registry.IssueRegistry(self.state,
                                       clock=lambda: 1_700_000_000_000)
        first = self.publisher.registry.claim(**self.claim_args('fp-shared'))
        self.assertEqual(first['action'], 'reserved')
        second = other.claim(**self.claim_args('fp-shared', kind='efficiency'))
        self.assertEqual(second['action'], 'in_flight')
        # A different fingerprint is not blocked by the first's lock.
        third = other.claim(**self.claim_args('fp-other'))
        self.assertEqual(third['action'], 'reserved')

    def test_daily_cap_is_shared_across_analyzers(self):
        other = registry.IssueRegistry(self.state,
                                       clock=lambda: 1_700_000_000_000)
        self.assertEqual(self.publisher.registry.claim(
            **self.claim_args('fp-a'))['action'], 'reserved')
        self.assertEqual(other.claim(
            **self.claim_args('fp-b', kind='efficiency'))['action'],
            'reserved')
        self.assertEqual(other.claim(
            **self.claim_args('fp-c'))['action'], 'cap_reached')

    def test_failure_takeover_rewrites_pending_efficiency_reservation(self):
        other = registry.IssueRegistry(self.state,
                                       clock=lambda: 1_700_000_000_000)
        pending = other.claim(**self.claim_args('fp-s', kind='efficiency'))
        self.assertEqual(pending['action'], 'reserved')
        old_intent_id = pending['intentId']
        result = self.publisher.registry.claim(
            **self.claim_args('fp-s', kind='failure'))
        self.assertEqual(result['action'], 'reserved')
        self.assertTrue(result['takeover'])
        # One row, rewritten in place: new intent_id, kind failure, still a
        # single open intent and a single daily slot.
        intents = self.publisher.registry.intents_for('fp-s')
        self.assertEqual(len(intents), 1)
        self.assertEqual(intents[0]['kind'], 'failure')
        self.assertEqual(intents[0]['status'], 'intent')
        self.assertNotEqual(intents[0]['intentId'], old_intent_id)
        self.assertEqual(self.publisher.registry.daily_count(), 1)
        # The old owner's submit is invalidated by the rewritten intent_id.
        self.assertFalse(
            self.publisher.registry.mark_submitted(old_intent_id))
        self.assertTrue(
            self.publisher.registry.mark_submitted(intents[0]['intentId']))

    def test_takeover_from_previous_day_respects_todays_cap(self):
        at_day2 = 1_700_000_000_000 + 86_400_000
        other = registry.IssueRegistry(self.state,
                                       clock=lambda: 1_700_000_000_000)
        pending = other.claim(**self.claim_args('fp-s', kind='efficiency'))
        self.assertEqual(pending['action'], 'reserved')
        result = self.publisher.registry.claim(
            **self.claim_args('fp-s', kind='failure', at=at_day2))
        self.assertEqual(result['action'], 'reserved')
        self.assertFalse(result['takeover'])
        self.assertEqual(result['day'], registry._day(at_day2))
        self.assertEqual(
            self.publisher.registry.daily_count(registry._day(at_day2)), 1)
        statuses = {row['status']: row['kind'] for row in
                    self.publisher.registry.intents_for('fp-s')}
        self.assertEqual(statuses, {'superseded': 'efficiency',
                                    'intent': 'failure'})

    def test_failure_cannot_supersede_a_submitted_efficiency_intent(self):
        """The reported race: efficiency claim reserved and its create_issue
        blocked in-flight; a same-fingerprint failure claim must join the
        in-flight intent — never supersede, never spend a second slot, never
        issue a second create."""
        import threading
        entered = threading.Event()
        release = threading.Event()

        class BlockingAdapter(FakeAdapter):
            def create_issue(self, payload):
                entered.set()
                self.created.append(payload)
                release.wait(timeout=10)
                receipt = {'number': 900, 'url': 'https://x/900',
                           'labels': list(payload.get('labels') or [])}
                self.by_marker[payload['fingerprint']] = receipt
                return receipt

        adapter = BlockingAdapter()
        outcomes = {}

        efficiency_group = dict(
            self.group,
            candidates=[dict(c, kind='efficiency')
                        for c in self.group['candidates']])
        efficiency_draft = draft.build_draft(efficiency_group,
                                             kind='efficiency')
        efficiency_pass = dict(self.pass_record,
                               draftDigest=efficiency_draft['draftDigest'])

        def efficiency_publish():
            # Same root cause (same fingerprint), reported by the efficiency
            # analyzer: identical candidates plus kind='efficiency'.
            outcomes['efficiency'] = self.publisher.publish(
                candidate=efficiency_group, draft_document=efficiency_draft,
                pass_record=efficiency_pass, authorization=AUTH,
                adapter=adapter, evidence_version='ev1',
                baseline_sha='b' * 40, kind='efficiency')

        worker = threading.Thread(target=efficiency_publish)
        worker.start()
        self.assertTrue(entered.wait(timeout=10))
        # create_issue is executing; the intent is 'submitted', not 'intent'.
        failure = self.publish(adapter=adapter)
        self.assertEqual(failure['action'], 'in_flight')
        release.set()
        worker.join(timeout=10)
        self.assertEqual(outcomes['efficiency']['action'], 'published')
        self.assertEqual(len(adapter.created), 1)
        open_intents = self.publisher.registry.open_intents()
        self.assertEqual(len(open_intents), 0)  # resolved to published
        self.assertEqual(self.publisher.registry.daily_count(), 1)

    def test_different_fingerprints_race_for_last_daily_slot(self):
        import threading
        group2 = admitted_group(
            tasks=('c' * 64, 'd' * 64),
            mechanism='task_delivery_unconfirmed',
            signature='no-turn-observed')
        doc2 = draft.build_draft(group2)
        record2 = dict(self.pass_record, draftDigest=doc2['draftDigest'])
        auth = dict(AUTH, dailyCap=1)
        barrier = threading.Barrier(3)
        results = {}

        def run(slot, **kwargs):
            barrier.wait(timeout=10)
            try:
                results[slot] = self.publisher.publish(**kwargs)
            except publish.PublishRefused as error:
                results[slot] = {'refused': error.code}

        adapter = FakeAdapter()
        threads = [
            threading.Thread(target=run, args=('first',), kwargs={
                'candidate': self.group, 'draft_document': self.draft_doc,
                'pass_record': self.pass_record, 'authorization': auth,
                'adapter': adapter, 'evidence_version': 'ev1',
                'baseline_sha': 'b' * 40}),
            threading.Thread(target=run, args=('second',), kwargs={
                'candidate': group2, 'draft_document': doc2,
                'pass_record': record2, 'authorization': auth,
                'adapter': adapter, 'evidence_version': 'ev1',
                'baseline_sha': 'b' * 40}),
        ]
        for thread in threads:
            thread.start()
        barrier.wait(timeout=10)
        for thread in threads:
            thread.join(timeout=10)
        actions = sorted(
            (row.get('action') or row.get('refused'))
            for row in results.values())
        self.assertEqual(actions, ['daily_cap_reached', 'published'])
        self.assertEqual(len(adapter.created), 1)
        self.assertEqual(self.publisher.registry.daily_count(), 1)

    def test_retry_after_failed_intent_gets_fresh_intent_id(self):
        first = self.publisher.registry.claim(**self.claim_args('fp-retry'))
        self.assertEqual(first['action'], 'reserved')
        self.publisher.registry.fail_intent(first['intentId'], 'refused')
        second = self.publisher.registry.claim(**self.claim_args('fp-retry'))
        self.assertEqual(second['action'], 'reserved')
        self.assertNotEqual(second['intentId'], first['intentId'])

    def test_malformed_receipt_number_stays_receipt_unknown(self):
        class BadAdapter(FakeAdapter):
            def create_issue(self, payload):
                self.created.append(payload)
                return {'number': 0, 'labels': list(payload.get('labels') or [])}

        adapter = BadAdapter()
        result = self.publish(adapter=adapter)
        self.assertEqual(result['action'], 'receipt_unknown')
        intents = self.publisher.registry.intents_for(
            self.group['fingerprint'])
        self.assertEqual(intents[0]['status'], 'receipt_unknown')

    def test_lost_receipt_reconciles_by_marker_never_resends(self):
        adapter = FakeAdapter(lose_receipt=True)
        result = self.publish(adapter=adapter)
        self.assertEqual(result['action'], 'receipt_unknown')
        intent_id = result['intentId']
        # The intent stays open; a second publish of the same fingerprint
        # joins the in-flight intent instead of creating another issue.
        again = self.publish(adapter=adapter)
        self.assertEqual(again['action'], 'in_flight')
        self.assertEqual(len(adapter.created), 1)
        # Reconcile with the marker lookup finding nothing: still unknown.
        self.assertEqual(self.publisher.reconcile(
            lambda marker: adapter.by_marker.get(marker)), [])
        intents = self.publisher.registry.intents_for(self.group['fingerprint'])
        self.assertEqual(intents[0]['status'], 'receipt_unknown')
        # When the receipt is found, the intent resolves to published.
        adapter.by_marker[self.group['fingerprint']] = {
            'number': 555, 'url': 'https://example.invalid/issues/555',
            'labels': ['auto-discovered', 'needs-triage']}
        resolved = self.publisher.reconcile(
            lambda marker: adapter.by_marker.get(marker))
        self.assertEqual(len(resolved), 1)
        # Now the fingerprint is covered: republish dedups to 'exists'.
        third = self.publish(adapter=adapter)
        self.assertEqual(third['action'], 'exists')
        self.assertEqual(len(adapter.created), 1)


class TriageExclusionTests(PublishCase):
    def test_untriaged_blocked_even_without_labels(self):
        issue = {'number': 7, 'labels': [],
                 'body': 'note <!-- ae-fp:%s --> marker' % ('a' * 64)}
        self.assertTrue(publish.issue_is_auto_discovered(issue))
        self.assertEqual(publish.triage_state_for_issue(issue), 'untriaged')
        self.assertTrue(publish.scheduler_exclusion(
            issue, publish.triage_state_for_issue(issue)))
        self.assertFalse(publish.auto_start_allowed(
            issue, publish.triage_state_for_issue(issue)))

    def test_triaged_label_allows(self):
        issue = {'number': 7, 'labels': ['triaged'], 'body': 'no marker'}
        state = publish.triage_state_for_issue(issue)
        self.assertFalse(publish.scheduler_exclusion(issue, state))
        self.assertTrue(publish.auto_start_allowed(issue, state))

    def test_label_only_detection_also_blocked(self):
        issue = {'number': 8, 'labels': ['auto-discovered'], 'body': ''}
        self.assertTrue(publish.issue_is_auto_discovered(issue))
        self.assertTrue(publish.scheduler_exclusion(
            issue, publish.triage_state_for_issue(issue)))

    def test_plan_excludes_untriaged_discovered(self):
        import auto_evolve_plan as plan
        import auto_evolve_plan_fixture as fixture
        snap = fixture.snapshot()
        snap['issues'] = [
            fixture.issue(1, labels=['agent-ready'],
                          body='b <!-- ae-fp:%s -->' % ('a' * 64)),
            fixture.issue(2),
        ]
        result = plan.build_plan(snap)
        by_number = {item['issue']: item for item in result['items']}
        self.assertEqual(by_number[1]['state'], 'excluded')
        self.assertIn('auto_discovered_untriaged',
                      [r['code'] for r in by_number[1]['reasons']])
        self.assertEqual(by_number[2]['state'], 'eligible')

    def test_is_recursive_candidate(self):
        self.assertTrue(publish.is_recursive_candidate(
            {'origin': 'auto_discovered_issue'}))
        self.assertTrue(publish.is_recursive_candidate(
            {'sourceIssueAutoDiscovered': True}))
        self.assertFalse(publish.is_recursive_candidate(
            {'number': 2, 'labels': [], 'body': 'plain'}))


if __name__ == '__main__':
    unittest.main()
