"""Issue #700 (AD5): resumable delivery closeout, archive/session write-back.

The five acceptance scenarios: crash right after merge (resume fills only the
missing steps and never reverts the merge fact), an archive read-back mismatch
is not success, an archive failure after the report keeps the proven merge and
records a separate failure, no merge proof keeps ``pending_merge``, and a
missing archive root neither fabricates success nor drops the session.
"""

import hashlib
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import auto_evolve_delivery_closeout as closeout
import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_lifecycle as lifecycle
import auto_evolve_mentor as mentor
import delivery_archive
from auto_evolve_fixture import LifecycleCase, delivered_attempt

HEAD = 'c' * 40
COMMIT = 'd' * 40


def policy_doc(**overrides):
    doc = {
        'schemaVersion': 1, 'revision': 1, 'enabled': True,
        'agent': 'pi', 'model': 'model',
        'target': {'repo': 'repo-test', 'remote': 'origin', 'branch': 'main'},
        'integration': 'pr',
        'allow': {key: False for key in delivery_policy.ALLOW_KEYS},
        'maxConcurrent': 1, 'maxRetries': 2,
    }
    doc['allow'].update({'commit': True, 'pushSource': True, 'createPr': True,
                         'merge': True})
    doc.update(overrides)
    return doc


POLICY = policy_doc()
ARCHIVE_POLICY = policy_doc()
ARCHIVE_POLICY['allow']['archiveAfter'] = True
NO_MERGE_POLICY = policy_doc()
NO_MERGE_POLICY['allow']['merge'] = False


class FakeArchive:
    def __init__(self, result=None, error=None):
        self.result = result or {
            'state': 'archived', 'name': 'issue-123-example',
            'path': '/archive/issue-123-example', 'manifest_sha256': 'e' * 64,
            'comment': 'archived: /archive/issue-123-example at 2026-12-30T00:00:00Z'}
        self.error = error
        self.calls = []

    def __call__(self, request, record, report):
        self.calls.append({'request': request, 'record': record,
                           'report': report})
        if self.error is not None:
            raise self.error
        return self.result


class CloseoutCase(LifecycleCase):
    def setUp(self):
        super().setUp()
        self.wall_now = 3000
        patcher = mock.patch.object(lifecycle, 'now_ms',
                                    side_effect=lambda: self.wall_now)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.enable()
        # Stamp the watermark before the acceptance so it is a live request,
        # not pre-enable backlog.
        delivery_queue.sync_pending(self.root, policy=POLICY, at=1000,
                                    claim=False)

    def enable(self, doc=None):
        (self.root / 'delivery-policy.json').write_text(
            json.dumps({'deliveryPolicy': doc or POLICY}))

    def merged_ref(self, at=2000, policy=POLICY):
        ref = delivered_attempt(self.root, issue=123, attempt='attempt-1',
                                merged=True, at=at)
        lifecycle.record_task_record(self.root, ref['taskKey'], {
            'recordType': 'delivery', 'merged': True, 'headSha': HEAD,
            'commit': COMMIT, 'sourceAttemptId': 'attempt-1',
            'prUrl': 'https://example/pr/1', 'targetBranch': 'main'}, at=at)
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=policy,
                                 at=2500)
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=policy,
                                 at=2600)
        return ref

    def state(self, ref):
        return delivery_queue.delivery_state(self.root, ref['taskKey'])

    def marks(self, ref, section=None):
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        return [event for event in lifecycle._events(task_dir)
                if event.get('kind') == 'delivery-closeout'
                and event.get('op') == 'mark'
                and (section is None or event.get('section') == section)]

    def claim(self, ref, holder='tick:rt', at=4000):
        return delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder=holder, at=at)

    def settle(self, ref, claim, *, archive=None, at=4000, policy=POLICY,
               workspace_archive=None):
        return closeout.settle_claimed(
            self.root, ref['taskKey'], claim, policy=policy, at=at,
            archive=archive, workspace_archive=workspace_archive,
            report='/work/report.md')


class HappyPathTests(CloseoutCase):
    def test_merged_claim_closes_out_and_delivers(self):
        ref = self.merged_ref()
        self.assertEqual(self.state(ref)['stage'], 'merged')
        claim = self.claim(ref)
        self.assertTrue(claim['claimed'])
        self.assertTrue(claim['postMerge'])
        archive = FakeArchive()
        result = self.settle(ref, claim, archive=archive)
        self.assertEqual(result['state'], 'delivered')
        state = self.state(ref)
        self.assertEqual(state['stage'], 'delivered')
        sections = closeout.closeout_state(self.root, ref['taskKey'])['sections']
        for name in ('pr', 'merge', 'verification', 'report', 'session',
                     'evidence', 'workspace'):
            self.assertIn(name, sections)
        self.assertEqual(sections['merge']['commit'], COMMIT)
        self.assertEqual(sections['merge']['headSha'], HEAD)
        self.assertEqual(sections['session']['state'], 'retained')
        self.assertEqual(sections['workspace']['state'], 'retained')
        self.assertEqual(len(archive.calls), 1)

    def test_post_merge_claim_is_not_launchable(self):
        ref = self.merged_ref()
        self.assertTrue(closeout.is_post_merge(self.state(ref)))
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_for_launch(
                self.root, ref['taskKey'], holder='manual:op', at=4000,
                policy=POLICY)
        self.assertEqual(ctx.exception.code, 'delivery_already_merged')


class CrashAfterMergeTests(CloseoutCase):
    def test_resume_fills_only_missing_steps_and_keeps_merge(self):
        ref = self.merged_ref()
        first = self.claim(ref, at=4000)
        blocked = self.settle(
            ref, first, at=4000,
            archive=FakeArchive(error=closeout.CloseoutError(
                'archive_readback_changed')))
        self.assertEqual(blocked['state'], 'blocked')
        self.assertEqual(blocked['reason'], 'archive_readback_changed')
        state = self.state(ref)
        self.assertEqual(state['stage'], 'blocked')
        self.assertTrue(closeout.is_post_merge(state))  # recoverable
        first_sections = closeout.closeout_state(
            self.root, ref['taskKey'])['sections']
        self.assertIn('merge', first_sections)
        self.assertIn('session', first_sections)
        self.assertNotIn('evidence', first_sections)

        resume_at = 4000 + closeout.BACKOFF_MS
        second = self.claim(ref, holder='tick:rt2', at=resume_at)
        self.assertTrue(second['claimed'])
        self.assertTrue(second['postMerge'])
        result = self.settle(ref, second, at=resume_at, archive=FakeArchive())
        self.assertEqual(result['state'], 'delivered')
        # The merge fact was recorded once and is unchanged by the resume.
        self.assertEqual(len(self.marks(ref, 'merge')), 1)
        self.assertEqual(len(self.marks(ref, 'report')), 1)
        self.assertEqual(len(self.marks(ref, 'evidence')), 1)
        sections = closeout.closeout_state(self.root, ref['taskKey'])['sections']
        self.assertEqual(sections['merge']['commit'], COMMIT)
        self.assertNotIn('merge', result['appended'])
        self.assertIn('evidence', result['appended'])


class ArchiveFailureTests(CloseoutCase):
    def test_readback_mismatch_is_not_success(self):
        ref = self.merged_ref()
        claim = self.claim(ref)
        result = self.settle(
            ref, claim,
            archive=FakeArchive(result={'state': 'unverified', 'reason': 'x'}))
        self.assertEqual(result['state'], 'blocked')
        self.assertEqual(result['reason'], 'archive_unverified')
        self.assertNotEqual(self.state(ref)['stage'], 'delivered')
        self.assertEqual(closeout.closeout_state(
            self.root, ref['taskKey'])['sections']['session']['state'],
            'retained')

    def test_archive_failure_after_report_keeps_merge(self):
        ref = self.merged_ref()
        claim = self.claim(ref)
        result = self.settle(
            ref, claim,
            archive=FakeArchive(error=closeout.CloseoutError('archive_failed')))
        self.assertEqual(result['state'], 'blocked')
        sections = closeout.closeout_state(self.root, ref['taskKey'])['sections']
        self.assertIn('report', sections)
        self.assertIn('merge', sections)
        self.assertNotIn('evidence', sections)
        self.assertEqual(sections['merge']['merged'], True)

    def test_missing_archive_root_cannot_fabricate_success(self):
        ref = self.merged_ref()
        claim = self.claim(ref)
        result = self.settle(ref, claim, archive=None)
        self.assertEqual(result['state'], 'blocked')
        self.assertEqual(result['reason'], 'archive_root_missing')
        state = self.state(ref)
        self.assertNotEqual(state['stage'], 'delivered')
        self.assertTrue(closeout.is_post_merge(state))
        sections = closeout.closeout_state(self.root, ref['taskKey'])['sections']
        self.assertEqual(sections['session']['state'], 'retained')


class PendingMergeTests(CloseoutCase):
    def test_no_merge_proof_keeps_pending_merge(self):
        ref = delivered_attempt(self.root, issue=123, attempt='attempt-1',
                                merged=None, at=2000)
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY,
                                 at=2600)
        claim = self.claim(ref, at=3000)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='running', at=3001)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='verifying', at=3002)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='pending_merge', at=3003)
        archive = FakeArchive()
        result = closeout.settle_claimed(
            self.root, ref['taskKey'], claim, policy=POLICY, at=3004,
            archive=archive, report='/work/report.md')
        self.assertEqual(result['state'], 'pending_merge')
        self.assertEqual(self.state(ref)['stage'], 'pending_merge')
        self.assertEqual(archive.calls, [])
        self.assertEqual(self.marks(ref, 'merge'), [])


    def test_pr_only_policy_keeps_pending_merge(self):
        ref = delivered_attempt(self.root, issue=123, attempt='attempt-1',
                                merged=None, at=2000)
        delivery_queue.sync_task(self.root, ref['taskKey'],
                                 policy=NO_MERGE_POLICY, at=2600)
        claim = self.claim(ref, at=3000)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='running', at=3001)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='verifying', at=3002)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='pending_merge', at=3003)
        archive = FakeArchive()
        result = closeout.settle_claimed(
            self.root, ref['taskKey'], claim, policy=NO_MERGE_POLICY, at=3004,
            archive=archive, report='/work/report.md')
        self.assertEqual(result['state'], 'pending_merge')
        self.assertEqual(self.state(ref)['stage'], 'pending_merge')
        self.assertEqual(archive.calls, [])


class StaleClaimTests(CloseoutCase):
    def test_taken_over_claim_cannot_append_sections(self):
        ref = self.merged_ref()
        first = self.claim(ref, holder='tick:rt', at=4000)
        later = 4000 + delivery_queue.DEFAULT_LEASE_MS + 1
        second = self.claim(ref, holder='tick:rt2', at=later)
        self.assertTrue(second['takeover'])
        result = self.settle(ref, first, at=later + 1, archive=FakeArchive())
        self.assertEqual(result['state'], 'stale')
        self.assertEqual(self.marks(ref, 'merge'), [])


class ArchiveAfterTests(CloseoutCase):
    def test_workspace_archive_runs_after_report(self):
        self.enable(ARCHIVE_POLICY)
        ref = self.merged_ref(policy=ARCHIVE_POLICY)
        claim = self.claim(ref)
        seen = {}

        def workspace(request, record):
            state = closeout.closeout_state(self.root, ref['taskKey'])
            seen['report'] = 'report' in (state or {}).get('sections', {})
            return {'state': 'archived', 'isArchived': True}

        result = self.settle(ref, claim, policy=ARCHIVE_POLICY,
                             archive=FakeArchive(), workspace_archive=workspace)
        self.assertEqual(result['state'], 'delivered')
        self.assertTrue(seen['report'])
        sections = closeout.closeout_state(self.root, ref['taskKey'])['sections']
        self.assertEqual(sections['workspace']['state'], 'archived')

    def test_workspace_archive_failure_is_a_separate_warning(self):
        self.enable(ARCHIVE_POLICY)
        ref = self.merged_ref(policy=ARCHIVE_POLICY)
        claim = self.claim(ref)

        def workspace(request, record):
            raise closeout.CloseoutError('workspace_archive_failed')

        result = self.settle(ref, claim, policy=ARCHIVE_POLICY,
                             archive=FakeArchive(), workspace_archive=workspace)
        self.assertEqual(result['state'], 'delivered')
        sections = closeout.closeout_state(self.root, ref['taskKey'])['sections']
        self.assertEqual(sections['workspace']['state'], 'failed')
        self.assertEqual(sections['workspace']['warning'],
                         'workspace_archive_failed')
        self.assertEqual(sections['merge']['commit'], COMMIT)

    def test_archive_after_not_in_request_actions_keeps_workspace(self):
        ref = self.merged_ref(policy=POLICY)  # enqueued without archiveAfter
        claim = self.claim(ref)

        def workspace(request, record):
            raise AssertionError('workspace archive must not run')

        result = self.settle(ref, claim, policy=ARCHIVE_POLICY,
                             archive=FakeArchive(), workspace_archive=workspace)
        self.assertEqual(result['state'], 'delivered')
        sections = closeout.closeout_state(self.root, ref['taskKey'])['sections']
        self.assertEqual(sections['workspace']['state'], 'retained')


class FileEvidenceArchiveTests(unittest.TestCase):
    """Exercise the real ``delivery_closeout``/``delivery_archive`` adapter."""

    def setUp(self):
        # Resolve away macOS /var -> /private/var so delivery_archive's
        # canonical-nonsymlink-path check accepts the fixture root.
        self.tmp = str(Path(tempfile.mkdtemp()).resolve())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.repo = Path(self.tmp) / 'repo'
        self.repo.mkdir()
        subprocess.run(['git', 'init', '-q', str(self.repo)], check=True)
        subprocess.run(
            ['git', '-C', str(self.repo), '-c', 'user.email=t@e',
             '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'x', '-q'],
            check=True)
        self.head = subprocess.run(
            ['git', '-C', str(self.repo), 'rev-parse', 'HEAD'],
            capture_output=True, text=True, check=True).stdout.strip()
        self.root = Path(self.tmp) / 'archive'
        self.root.mkdir(mode=0o700)
        self.log = Path(self.tmp) / 'run.log'
        self.log.write_bytes(b'ok\n')
        self.report = Path(self.tmp) / 'report.md'
        self.report.write_text('# report\n')
        self.verification = Path(self.tmp) / 'verification.json'
        self.verification.write_text(json.dumps([{
            'command': 'tests/x', 'cwd': str(self.repo),
            'startedAt': 1, 'finishedAt': 2, 'exitCode': 0, 'passed': True,
            'headSha': self.head,
            'log': {'path': str(self.log),
                    'sha256': hashlib.sha256(self.log.read_bytes()).hexdigest()},
            'scope': 'targeted'}]))

    def test_archives_evidence_and_reads_back(self):
        archive = closeout.FileEvidenceArchive(
            self.root, 123, 'Example', 'id:repo-test::%s' % self.repo,
            self.repo, self.report, [self.verification])
        result = archive({'attemptId': 'attempt-1'}, {'commit': COMMIT},
                         str(self.report))
        self.assertEqual(result['state'], 'archived')
        found = delivery_archive.lookup(str(self.root), issue=123)
        self.assertEqual(found['state'], delivery_archive.ARCHIVED)

    def test_blocks_instead_of_raising_out(self):
        not_repo = Path(self.tmp) / 'not-a-repo'
        not_repo.mkdir()
        archive = closeout.FileEvidenceArchive(
            self.root, 124, 'Example', 'id:repo-test::%s' % not_repo,
            not_repo, self.report, [self.verification])
        with self.assertRaises(closeout.CloseoutError):
            archive({}, {}, str(self.report))


class MentorRecycleTests(CloseoutCase):
    def _reason(self, ref):
        attempt = {'evidence': {'merge': {'summary': {'merged': True}}}}
        return mentor._accepted_recycle_reason(
            {'state': 'Accepted'}, attempt=attempt, ctx=SimpleNamespace(root=self.root),
            task_key=ref['taskKey'])

    def test_recycle_held_until_closeout_delivered(self):
        ref = self.merged_ref()
        self.assertIsNone(self._reason(ref))  # post-merge, closeout pending
        claim = self.claim(ref)
        self.settle(ref, claim, archive=FakeArchive())
        self.assertEqual(self._reason(ref), 'ledger_merged')


if __name__ == '__main__':
    unittest.main()
