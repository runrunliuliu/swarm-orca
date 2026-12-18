"""AE-13 clustering, dedup admission and public draft construction."""

import copy
import tempfile
import unittest
from pathlib import Path

import auto_evolve_cluster as cluster
import auto_evolve_issue_draft as draft
import auto_evolve_lifecycle as lifecycle


def candidate(task, outcome='confirmed_failure', kind='failure',
              reproduced=True, mechanism='launch_command_ineffective',
              signature='agent-not-running', **overrides):
    value = {'kind': kind, 'outcome': outcome, 'taskKey': task,
             'attemptId': 'att-%s' % task[:8], 'mechanism': mechanism,
             'location': 'auto-evolve.launch', 'signature': signature,
             'reproducibleOnBaseline': reproduced,
             'evidenceRefs': ['fixture:%s' % task[:8]]}
    value.update(overrides)
    return value


class ClusterCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)

    def assert_code(self, code, call):
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            call()
        self.assertEqual(caught.exception.code, code)


class FingerprintTests(ClusterCase):
    def test_detector_name_does_not_change_fingerprint(self):
        a = candidate('a' * 64, detector='startup_delivery.v1')
        b = candidate('b' * 64, detector='future_detector.v9')
        self.assertEqual(cluster.fingerprint_for(a), cluster.fingerprint_for(b))
        c = candidate('c' * 64, signature='no-turn-observed')
        self.assertNotEqual(cluster.fingerprint_for(a),
                            cluster.fingerprint_for(c))

    def test_retries_and_duplicates_count_once(self):
        groups = cluster.cluster_candidates([
            candidate('a' * 64),
            candidate('a' * 64),  # same task reported twice
            candidate('b' * 64),
        ])
        self.assertEqual(len(groups), 1)
        admission = groups[0]['admission']
        self.assertTrue(admission['admitted'])
        self.assertEqual(admission['independentTasks'], 2)
        self.assertEqual(admission['reports'], 2)


class AdmissionTests(ClusterCase):
    def test_mixed_counterexample_cannot_fill_quota(self):
        # One confirmed failure + one recovered + one unknown + one
        # efficiency-kind report on the same fingerprint: only the single
        # confirmed failure counts, so admission must refuse.
        groups = cluster.cluster_candidates([
            candidate('a' * 64),
            candidate('b' * 64, outcome='recovered'),
            candidate('c' * 64, outcome='unknown'),
            candidate('d' * 64, kind='efficiency'),
            candidate('e' * 64, observationGap=True),
        ])
        admission = groups[0]['admission']
        self.assertFalse(admission['admitted'])
        self.assertEqual(admission['independentTasks'], 1)
        self.assertIn('independent_tasks_1<2', admission['reasons'])
        self.assertEqual(len(groups[0]['observationGaps']), 1)

    def test_unverified_reproduction_blocks(self):
        groups = cluster.cluster_candidates([
            candidate('a' * 64, reproduced=None),
            candidate('b' * 64, reproduced=True),
        ])
        self.assertFalse(groups[0]['admission']['admitted'])
        self.assertIn('baseline_reproduction_unverified',
                      groups[0]['admission']['reasons'])

    def test_two_confirmed_failures_admit(self):
        groups = cluster.cluster_candidates([
            candidate('a' * 64), candidate('b' * 64)])
        self.assertTrue(groups[0]['admission']['admitted'])


class DraftTests(ClusterCase):
    def admitted_group(self):
        groups = cluster.cluster_candidates([
            candidate('a' * 64), candidate('b' * 64)])
        return groups[0]

    def test_build_draft_and_public_payload(self):
        document = draft.build_draft(self.admitted_group())
        self.assertEqual(document['labels'], ['auto-discovered', 'needs-triage'])
        self.assertNotIn('privateEvidence', document['publicPayload'])
        payload = draft.public_issue_payload(
            document, repo='example/project', marker=document['fingerprint'])
        self.assertIn('<!-- ae-fp:%s -->' % document['fingerprint'],
                      payload['body'])
        self.assertEqual(payload['labels'],
                         ['auto-discovered', 'needs-triage'])
        self.assertTrue(draft.verify_draft(document))

    def test_body_swap_breaks_digest(self):
        document = draft.build_draft(self.admitted_group())
        tampered = copy.deepcopy(document)
        tampered['bodyMarkdown'] += '\nInjected line.'
        self.assert_code('draft_digest_mismatch',
                         lambda: draft.verify_draft(tampered))

    def test_sensitive_body_refused_even_with_fresh_digest(self):
        document = draft.build_draft(self.admitted_group())
        tampered = copy.deepcopy(document)
        tampered['bodyMarkdown'] += '\nleak token=sk-live-12345 here'
        # Recompute the digest so the tamper is "honest" — the content scan
        # must still fire on the outbound payload.
        tampered['draftDigest'] = draft.draft_digest_of(tampered)
        self.assertTrue(draft.verify_draft(tampered))
        self.assert_code('draft_sensitive_content',
                         lambda: draft.public_issue_payload(
                             tampered, repo='r',
                             marker=document['fingerprint']))

    def test_non_admitted_group_refused(self):
        groups = cluster.cluster_candidates([candidate('a' * 64)])
        self.assert_code('draft_not_admitted',
                         lambda: draft.build_draft(groups[0]))


if __name__ == '__main__':
    unittest.main()
