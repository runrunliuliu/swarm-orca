"""Issue #623: task-level recovery, re-verification, review and delivery sync."""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import auto_evolve_center as center
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle
import auto_evolve_ops as ops
import auto_evolve_scheduler as scheduler
import auto_evolve_taskflow as taskflow
from auto_evolve_fixture import LifecycleCase, change, params
from auto_evolve_plan_fixture import issue, snapshot as plan_snapshot


def git(repo, *args, check=True):
    proc = subprocess.run(['git', '-C', str(repo), *args],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if check and proc.returncode != 0:
        raise AssertionError('git %s failed: %s' % (args, proc.stderr))
    return proc.stdout.decode().strip()


def commit_file(repo, name, content, message):
    path = Path(repo) / name
    path.write_text(content)
    git(repo, 'add', name)
    git(repo, 'commit', '-m', message)
    return git(repo, 'rev-parse', 'HEAD')


RECOMMENDATION = {'candidateId': 'pi:default', 'agent': 'pi',
                  'profile': 'default', 'modelId': 'model', 'poolId': 'pool'}


class TaskflowCase(LifecycleCase):
    def setUp(self):
        super().setUp()
        folders = tempfile.TemporaryDirectory()
        self.addCleanup(folders.cleanup)
        self.scratch = Path(folders.name)
        self.repo = self.scratch / 'repo'
        self.repo.mkdir()
        git(self.repo, 'init', '-b', 'main')
        git(self.repo, 'config', 'user.email', 'test@example.com')
        git(self.repo, 'config', 'user.name', 'Test')
        git(self.repo, 'remote', 'add', 'origin',
            'https://github.com/example/project.git')
        self.base_sha = commit_file(self.repo, 'app.py', 'base\n', 'base')
        self.archive = self.scratch / 'archive'
        self.archive.mkdir()
        self._issue = 600

    def _open(self, attempt, issue, *, worktree=None, change_head='c' * 40,
              archive=None):
        """Reserve + start + bind worktree + record change; returns the ref."""
        self._issue += 1
        request = params(attempt, issue if issue is not None else self._issue)
        request['baseBranch'] = self.base_sha
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(
            self.root, ref, lifecycle.task_record(request), {
                'origin': 'auto_refill', 'runtimeId': 'runtime-test',
                'recommendation': RECOMMENDATION,
                'quotaOpening': None, 'retryAuthorized': False},
            archive_dir=str(archive if archive is not None else self.archive))
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref, {
            'verdict': 'development_started', 'evidence': {'reason': 'x'}})
        lifecycle.record_identity(self.root, ref, {
            'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        wt = worktree if worktree is not None else str(self.repo)
        lifecycle.record_worktree(self.root, ref, {'result': {'worktree': {
            'id': 'wt-%s' % attempt, 'path': wt,
            'head': taskflow.worktree_head(wt) or 'a' * 40,
            'branch': 'main', 'createdWithAgent': 'pi'}}})
        evidence.record_change(self.root, ref, change(
            head=change_head, attempt=attempt, worktree=wt))
        return ref

    def failed_attempt(self, *, head='c' * 40, attempt='attempt-1',
                       worktree=None, write_verification=True,
                       verification_head=None, issue=None,
                       archive=None):
        """One attempt driven to Failed after recording change evidence."""
        ref = self._open(attempt, issue, worktree=worktree,
                         change_head=head, archive=archive)
        lifecycle.transition(self.root, ref, 'Failed',
                             reason='verification_failed')
        if write_verification:
            wt = worktree if worktree is not None else str(self.repo)
            self.write_verification(
                verification_head or taskflow.worktree_head(wt))
        return ref

    def live_attempt(self, *, attempt='attempt-1', issue=None):
        """A still-Running attempt on its own task."""
        return self._open(attempt, issue)

    def write_verification(self, head_sha, *, command='tests/run_offline.sh',
                           log=None):
        record = {'command': command, 'cwd': str(self.repo),
                  'startedAt': 10, 'finishedAt': 20, 'exitCode': 0,
                  'passed': True, 'headSha': head_sha, 'scope': 'targeted'}
        if log is not None:
            record['log'] = log
        (self.archive / 'verification.json').write_text(json.dumps([record]))

    def status(self, ref):
        return lifecycle.status(self.root, ref['taskKey'])

    def flow(self, ref, live=None):
        return taskflow.derive_task_flow(self.status(ref), live_head=live)


class ReverifyTests(TaskflowCase):
    def test_reverify_ready_then_review_then_merge_ancestor(self):
        # Human fix lands on main: the worktree HEAD is the delivered commit.
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.failed_attempt(head='d' * 40, verification_head=head)
        self.assertEqual(self.attempt(ref)['state'], 'Failed')

        # Recorded head differs from live HEAD -> pending re-acceptance.
        flow = self.flow(ref, live=taskflow.worktree_head(str(self.repo)))
        self.assertEqual(flow['state'], 'pending_reverify')
        self.assertEqual(flow['reason'], 'head_changed')

        result = taskflow.reverify_task(self.root, ref['taskKey'], at=1000)
        self.assertEqual(result['assessment']['verdict'], 'ready')
        self.assertEqual(result['record']['headSha'], head)
        self.assertEqual(self.attempt(ref)['state'], 'Failed')

        flow = self.flow(ref, live=head)
        self.assertEqual(flow['state'], 'pending_review')
        self.assertEqual(flow['verification'], 'passed')
        self.assertEqual(flow['review'], 'unknown')

        taskflow.record_task_review(self.root, ref['taskKey'], {
            'verdict': 'accepted', 'reviewer': 'operator',
            'reviewedHeadSha': head, 'targetBranch': 'main'}, at=1001)
        flow = self.flow(ref, live=head)
        self.assertEqual(flow['state'], 'pending_merge')
        self.assertEqual(flow['review'], 'accepted')

        synced = taskflow.sync_task_delivery(
            self.root, ref['taskKey'], at=1002, target_branch='main')
        self.assertTrue(synced['merged'])
        self.assertEqual(synced['record']['commit'], head)
        self.assertEqual(synced['basis']['kind'], 'ancestor')

        flow = self.flow(ref, live=head)
        self.assertEqual(flow['state'], 'merged')
        self.assertEqual(flow['review'], 'accepted')
        self.assertEqual(flow['verification'], 'passed')
        self.assertEqual(flow['commit'], head)
        # The attempt stays Failed forever; recovery is task-level only.
        self.assertEqual(self.attempt(ref)['state'], 'Failed')

        again = taskflow.sync_task_delivery(
            self.root, ref['taskKey'], at=1003, target_branch='main')
        self.assertTrue(again['merged'])
        self.assertTrue(again['duplicate'])

    def test_accepted_task_review_enqueues_delivery_request(self):
        # Issue #698 AD3: an accepted task-review is an acceptance fact; the
        # record_task_review listener materializes the queue request once.
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.failed_attempt(head='d' * 40, verification_head=head)
        policy = {'schemaVersion': 1, 'revision': 1, 'enabled': True,
                  'agent': 'pi', 'model': 'model',
                  'target': {'repo': 'repo-test', 'remote': 'origin',
                             'branch': 'main'},
                  'integration': 'pr',
                  'allow': {'commit': True, 'pushSource': True,
                            'createPr': True},
                  'maxConcurrent': 1, 'maxRetries': 2}
        (self.root / 'delivery-policy.json').write_text(
            json.dumps({'deliveryPolicy': policy}))
        # Watermark observed before the review: the acceptance is live, not backlog.
        delivery_queue.sync_pending(self.root, at=500)
        taskflow.reverify_task(self.root, ref['taskKey'], at=1000)
        taskflow.record_task_review(self.root, ref['taskKey'], {
            'verdict': 'accepted', 'reviewer': 'operator',
            'reviewedHeadSha': head, 'targetBranch': 'main'}, at=1001)
        state = delivery_queue.delivery_state(self.root, ref['taskKey'])
        self.assertEqual((state['stage'], state['origin']), ('pending', 'accepted'))
        self.assertEqual(state['request']['attemptId'], 'attempt-1')
        self.assertEqual(state['request']['reviewedHead'], head)
        # The sweep sees the same request and appends nothing new.
        delivery_queue.sync_task(self.root, ref['taskKey'], at=1002)
        events = lifecycle._events(
            self.root / 'ledger' / 'tasks' / ref['taskKey'])
        self.assertEqual(
            [e.get('op') for e in events if e.get('kind') == 'delivery-queue'],
            ['request'])

    def test_reverify_never_executes_archived_commands(self):
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        marker = self.scratch / 'pwned'
        ref = self.failed_attempt(head='d' * 40, verification_head=head)
        self.write_verification(head, command='touch %s' % marker)
        taskflow.reverify_task(self.root, ref['taskKey'], at=1000)
        self.assertFalse(marker.exists())

    def test_reverify_refuses_non_failed_and_missing_context(self):
        live_ref = self.live_attempt(attempt='attempt-live')
        self.assertEqual(self.attempt(live_ref)['state'], 'Validating')
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.reverify_task(self.root, live_ref['taskKey'], at=1)
        self.assertEqual(caught.exception.code, 'source_state_not_allowed')

        # A Failed attempt whose archive directory does not exist refuses
        # before any assessment runs.
        missing = self.scratch / 'no-such-archive'
        ref = self.failed_attempt(attempt='attempt-bare',
                                  archive=missing, write_verification=False)
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.reverify_task(self.root, ref['taskKey'], at=1)
        self.assertEqual(caught.exception.code, 'archive_unavailable')

    def test_review_requires_ready_reverify_and_rejects_drift(self):
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.failed_attempt(head='d' * 40, verification_head=head)
        # No reverify yet.
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.record_task_review(self.root, ref['taskKey'], {
                'verdict': 'accepted', 'reviewer': 'op',
                'reviewedHeadSha': head, 'targetBranch': 'main'})
        self.assertEqual(caught.exception.code, 'reverify_required')

        taskflow.reverify_task(self.root, ref['taskKey'], at=1000)
        # Tamper with the archived verification: the review re-assessment
        # refuses instead of trusting the earlier ready record.
        (self.archive / 'verification.json').write_text('[]')
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.record_task_review(self.root, ref['taskKey'], {
                'verdict': 'accepted', 'reviewer': 'op',
                'reviewedHeadSha': head, 'targetBranch': 'main'})
        self.assertEqual(caught.exception.code, 'reverify_stale')

        # Restore and reverify again, then drift the HEAD.
        self.write_verification(head)
        taskflow.reverify_task(self.root, ref['taskKey'], at=1001)
        commit_file(self.repo, 'app.py', 'drift\n', 'drift')
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.record_task_review(self.root, ref['taskKey'], {
                'verdict': 'accepted', 'reviewer': 'op',
                'reviewedHeadSha': head, 'targetBranch': 'main'})
        self.assertEqual(caught.exception.code, 'head_drift')

    def test_review_conflict_and_duplicate(self):
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.failed_attempt(head='d' * 40, verification_head=head)
        taskflow.reverify_task(self.root, ref['taskKey'], at=1000)
        taskflow.record_task_review(self.root, ref['taskKey'], {
            'verdict': 'accepted', 'reviewer': 'op',
            'reviewedHeadSha': head, 'targetBranch': 'main'}, at=1001)
        # Identical repeat is a duplicate, not a second fact.
        again = taskflow.record_task_review(self.root, ref['taskKey'], {
            'verdict': 'accepted', 'reviewer': 'op',
            'reviewedHeadSha': head, 'targetBranch': 'main'}, at=1002)
        self.assertTrue(again['duplicate'])
        # A contradictory verdict for the same head is refused.
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.record_task_review(self.root, ref['taskKey'], {
                'verdict': 'rejected', 'reviewer': 'op',
                'reviewedHeadSha': head, 'targetBranch': 'main'})
        self.assertEqual(caught.exception.code, 'review_conflict')

    def test_claim_held_by_other_attempt_refuses(self):
        ref = self.failed_attempt()
        (self.root / 'ledger' / 'tasks' / ref['taskKey']
         / 'claim.json').write_text(json.dumps(
             {'attemptId': 'attempt-other'}))
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.reverify_task(self.root, ref['taskKey'], at=1)
        self.assertEqual(caught.exception.code, 'claim_held')

    def test_reverify_gate_rejects_unproven_verification(self):
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        # Verification covers a different head -> stale, never ready.
        ref = self.failed_attempt(head='d' * 40, verification_head='f' * 40)
        result = taskflow.reverify_task(self.root, ref['taskKey'], at=1000)
        self.assertEqual(result['assessment']['verdict'], 'failed')
        self.assertEqual(result['assessment']['reason'], 'verification_stale')
        self.assertEqual(self.flow(ref, live=head)['state'], 'failed')
        self.assertEqual(self.flow(ref, live=head)['reason'],
                         'verification_stale')

        # A failed run (exitCode=1) is evidence, but not a pass.
        self.write_verification(head)
        record = json.loads(
            (self.archive / 'verification.json').read_text())[0]
        record['exitCode'] = 1
        record['passed'] = False
        (self.archive / 'verification.json').write_text(json.dumps([record]))
        result = taskflow.reverify_task(self.root, ref['taskKey'], at=1001)
        self.assertEqual(result['assessment']['verdict'], 'failed')
        self.assertEqual(result['assessment']['reason'], 'verification_failed')

        # A tampered log hash fails validation inside assess itself.
        log_path = self.scratch / 'run.log'
        log_path.write_text('real bytes\n')
        record['exitCode'] = 0
        record['passed'] = True
        record['log'] = {'path': str(log_path), 'sha256': '0' * 64}
        (self.archive / 'verification.json').write_text(json.dumps([record]))
        result = taskflow.reverify_task(self.root, ref['taskKey'], at=1002)
        self.assertEqual(result['assessment']['verdict'], 'failed')
        self.assertNotEqual(result['assessment']['verdict'], 'ready')
        self.assertEqual(self.flow(ref, live=head)['state'], 'failed')


class BlockedReverifyTests(TaskflowCase):
    """Issue #857: the controlled exit for a reconcile-blocked attempt."""

    def blocked_attempt(self, *, attempt='attempt-1'):
        """One attempt driven Running -> Unconfirmed -> Reconciling -> Blocked.

        No change evidence is recorded: the reconcile timeout is exactly the
        case where the turn was never observed, so the worktree comparison is
        what re-verify has to read.
        """
        self._issue += 1
        self._attempt_issue = self._issue
        request = params(attempt, self._issue)
        request['baseBranch'] = self.base_sha
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(
            self.root, ref, lifecycle.task_record(request), {
                'origin': 'auto_refill', 'runtimeId': 'runtime-test',
                'recommendation': RECOMMENDATION, 'quotaOpening': None,
                'retryAuthorized': False},
            archive_dir=str(self.archive))
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref, {
            'verdict': 'development_started', 'evidence': {'reason': 'x'}})
        lifecycle.record_identity(self.root, ref, {
            'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        wt = str(self.repo)
        lifecycle.record_worktree(self.root, ref, {'result': {'worktree': {
            'id': 'wt-%s' % attempt, 'path': wt,
            'head': taskflow.worktree_head(wt),
            'branch': 'main', 'createdWithAgent': 'pi'}}})
        lifecycle.transition(self.root, ref, 'Unconfirmed',
                             reason='formal_turn_unconfirmed')
        lifecycle.transition(self.root, ref, 'Reconciling',
                             reason='reconcile_started')
        lifecycle.transition(self.root, ref, 'Blocked',
                             reason='reconcile_blocked')
        return ref

    def row(self, ref, **overrides):
        row = {'attemptId': ref['attemptId'], 'state': 'Blocked',
               'lastReason': 'reconcile_blocked', 'slot': 'held'}
        row.update(overrides)
        return row

    def blockers(self, ref, terminal, **row_overrides):
        return taskflow.blocked_reverify_blockers(
            self.attempt(ref), self.row(ref, **row_overrides), terminal=terminal)

    def test_gate_clears_only_for_reconcile_blocked_with_an_inactive_terminal(self):
        ref = self.blocked_attempt()
        commit_file(self.repo, 'app.py', 'later\n', 'later')
        self.assertEqual(self.blockers(ref, {'isRunningAgent': False}), [])
        # Every inactive shape the host can attest is accepted.
        for terminal in ({'gone': True},
                         {'isRunningAgent': True, 'status': 'idle'},
                         {'isRunningAgent': True, 'status': 'done'}):
            self.assertEqual(self.blockers(ref, terminal), [])

    def test_gate_names_each_uncertain_condition(self):
        ref = self.blocked_attempt()
        commit_file(self.repo, 'app.py', 'later\n', 'later')
        cases = [
            ('terminal_active', {'isRunningAgent': True, 'status': 'working'}, {}),
            ('terminal_status_unknown', None, {}),
            ('terminal_status_unknown', {'isRunningAgent': None}, {}),
            ('not_reconcile_blocked', {'gone': True},
             {'lastReason': 'decision_expired'}),
            ('slot_not_held', {'gone': True}, {'slot': 'released'}),
        ]
        for expected, terminal, overrides in cases:
            with self.subTest(expected=expected, terminal=terminal):
                self.assertIn(expected,
                              self.blockers(ref, terminal, **overrides))

    def test_gate_requires_commits_the_baseline_does_not_have(self):
        ref = self.blocked_attempt()
        # The worktree is still exactly the pinned baseline.
        self.assertIn('no_new_commits', self.blockers(ref, {'gone': True}))

    def test_gate_requires_the_archive_directory(self):
        self.archive = self.scratch / 'no-such-archive'
        ref = self.blocked_attempt()
        commit_file(self.repo, 'app.py', 'later\n', 'later')
        self.assertIn('archive_unavailable', self.blockers(ref, {'gone': True}))

    def test_blocked_source_still_requires_the_operator_flag(self):
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.blocked_attempt()
        self.write_verification(head)
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.reverify_task(self.root, ref['taskKey'], at=1000)
        self.assertEqual(caught.exception.code, 'source_state_not_allowed')

    def test_ready_reverify_converges_to_pending_review_without_leaving_blocked(self):
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.blocked_attempt()
        self.write_verification(head)
        result = taskflow.reverify_task(
            self.root, ref['taskKey'], at=1000, allow_blocked_source=True,
            terminal={'isRunningAgent': False}, scheduler_row=self.row(ref))
        self.assertEqual(result['assessment']['verdict'], 'ready')
        self.assertEqual(self.attempt(ref)['state'], 'Blocked')
        flow = self.flow(ref, live=head)
        self.assertEqual((flow['state'], flow['verification']),
                         ('pending_review', 'passed'))
        # The pending-review flow is reachable: the ready record is what admits
        # the review, and the attempt still never left Blocked.
        taskflow.record_task_review(self.root, ref['taskKey'], {
            'verdict': 'accepted', 'reviewer': 'operator',
            'reviewedHeadSha': head, 'targetBranch': 'main'}, at=1001)
        self.assertEqual(self.flow(ref, live=head)['state'], 'pending_merge')
        self.assertEqual(self.attempt(ref)['state'], 'Blocked')

    def test_failed_assessment_is_refused_instead_of_recorded(self):
        commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.blocked_attempt()
        self.write_verification('e' * 40)
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.reverify_task(
                self.root, ref['taskKey'], at=1000, allow_blocked_source=True,
                terminal={'gone': True}, scheduler_row=self.row(ref))
        self.assertEqual(caught.exception.code, 'blocked_reverify_not_ready')
        # Nothing was appended, so the block keeps its own (empty) flow.
        self.assertIsNone(self.flow(ref, live=taskflow.worktree_head(str(self.repo))))

    def blocked_store(self, ref):
        """A scheduler row at Blocked that mirrors the ledger attempt."""
        number = self._attempt_issue
        identity = plan_snapshot(at=1000, issues=[issue(number)])[
            'authorization']['providerIdentity']
        store = scheduler.open_store(self.root, clock=lambda: 1000)
        store.authorize(repo='id:repo-test', runtime_id='runtime-test',
                        deadline_at=1000 + 12 * 3600 * 1000,
                        provider_identity=identity)
        store.reserve(
            attempt_id=ref['attemptId'],
            request={'repo': 'id:repo-test', 'providerIdentity': identity,
                     'runtimeId': 'runtime-test', 'issue': number,
                     'poolId': 'pool', 'attemptId': ref['attemptId'],
                     'authId': store.authorization()['authId']},
            issue=number, task_key=ref['taskKey'], pool_id='pool')
        store.start(ref['attemptId'])
        store.settle(ref['attemptId'], 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        store.settle(ref['attemptId'], 'Unconfirmed',
                     reason='formal_turn_unconfirmed')
        store.settle(ref['attemptId'], 'Reconciling', reason='reconcile_started')
        store.settle(ref['attemptId'], 'Blocked', reason='reconcile_blocked')
        return store

    def test_reverify_releases_the_blocked_slot_and_reservation(self):
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.blocked_attempt()
        self.write_verification(head)
        store = self.blocked_store(ref)
        before = store.attempt(ref['attemptId'])
        self.assertEqual((before['claim'], before['slot'], before['reservation']),
                         ('held', 'held', 'held'))

        result = ops.task_reverify(self.root, ref['taskKey'], at=1000,
                                   terminal={'isRunningAgent': False})
        self.assertEqual(result['assessment']['verdict'], 'ready')
        self.assertEqual(result['release']['occupancy'],
                         {'issueClaim': 'held', 'executionSlot': 'released',
                          'reservation': 'settled'})
        after = store.attempt(ref['attemptId'])
        self.assertEqual(after['state'], 'Blocked')
        self.assertEqual((after['claim'], after['slot'], after['reservation']),
                         ('held', 'released', 'settled'))
        again = store.release_blocked_slot(ref['attemptId'],
                                           reason='reverify_ready', at=1001)
        self.assertTrue(again['duplicate'])

    def test_active_terminal_keeps_the_block_and_its_occupancy(self):
        commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.blocked_attempt()
        self.write_verification(taskflow.worktree_head(str(self.repo)))
        store = self.blocked_store(ref)
        with self.assertRaises(ops.OpsError) as caught:
            ops.task_reverify(self.root, ref['taskKey'], at=1000,
                              terminal={'isRunningAgent': True,
                                        'status': 'working'})
        self.assertEqual(caught.exception.code, 'blocked_reverify_not_allowed')
        after = store.attempt(ref['attemptId'])
        self.assertEqual((after['slot'], after['reservation']), ('held', 'held'))


class GenerationScopeTests(TaskflowCase):
    def test_records_from_older_attempts_are_invisible(self):
        ref = self.failed_attempt(head='d' * 40, write_verification=False)
        key = ref['taskKey']
        # A merged delivery and an accepted review bound to a previous
        # generation must not leak into the latest attempt's flow.
        lifecycle.record_task_record(self.root, key, {
            'recordType': 'delivery', 'sourceAttemptId': 'attempt-0',
            'merged': True, 'headSha': 'a' * 40, 'commit': 'a' * 40,
            'targetBranch': 'main', 'review': 'accepted', 'actor': 't'},
            at=1)
        lifecycle.record_task_record(self.root, key, {
            'recordType': 'task-review', 'sourceAttemptId': 'attempt-0',
            'headSha': 'a' * 40, 'verdict': 'accepted', 'reviewer': 'op',
            'targetBranch': 'main', 'actor': 't'}, at=2)
        flow = self.flow(ref, live='d' * 40)
        self.assertEqual(flow['state'], 'failed')
        self.assertEqual(flow['recordCount'], 0)

    def test_newer_reverify_head_is_not_shadowed_by_older_review(self):
        ref = self.failed_attempt(head='d' * 40, write_verification=False)
        key = ref['taskKey']
        head1, head2 = 'b' * 40, 'c' * 40
        for record in (
                {'recordType': 'reverify', 'headSha': head1,
                 'verdict': 'ready', 'targetBranch': 'main'},
                {'recordType': 'task-review', 'headSha': head1,
                 'verdict': 'accepted', 'reviewer': 'op',
                 'targetBranch': 'main'},
                {'recordType': 'reverify', 'headSha': head2,
                 'verdict': 'ready', 'targetBranch': 'main'}):
            lifecycle.record_task_record(self.root, key, {
                'sourceAttemptId': 'attempt-1', 'actor': 't', **record},
                at=10)
        flow = self.flow(ref)
        self.assertEqual(flow['state'], 'pending_review')
        self.assertEqual(flow['headSha'], head2)


class DeliverySyncTests(TaskflowCase):
    def squash_setup(self):
        """Candidate head on a linked worktree; main holds a different commit."""
        wt = self.scratch / 'wt'
        git(self.repo, 'worktree', 'add', str(wt), '-b', 'feature')
        head = commit_file(wt, 'app.py', 'squashed-content\n', 'candidate')
        main_commit = commit_file(self.repo, 'other.py', 'main\n', 'main work')
        return wt, head, main_commit

    def test_pending_merge_uses_only_matching_origin_tracking_ref(self):
        wt, head, main = self.squash_setup()
        ref = self.failed_attempt(worktree=str(wt), verification_head=head)
        key = ref['taskKey']
        taskflow.reverify_task(self.root, key, at=1000)
        taskflow.record_task_review(self.root, key, {
            'verdict': 'accepted', 'reviewer': 'op',
            'reviewedHeadSha': head, 'targetBranch': 'main'}, at=1001)
        for host, tip in [('github.com', main), ('other.example', head)]:
            git(self.repo, 'remote', 'set-url', 'origin',
                'https://%s/example/project.git' % host)
            git(self.repo, 'update-ref', 'refs/remotes/origin/main', tip)
            self.assertEqual(taskflow.sync_pending(self.root, at=1002)['pending'],
                             {key: 'delivery_not_proven'})

        git(self.repo, 'remote', 'set-url', 'origin', 'git@github.com:example/project.git')
        self.assertEqual(taskflow.sync_pending(self.root, at=1003)['merged'][0]['commit'], head)
        self.assertEqual(self.flow(ref, live=head)['state'], 'merged')
        record = taskflow.sync_task_delivery(self.root, key, at=1004)['record']
        self.assertEqual(record['targetBranch'], 'main')
        self.assertEqual(record['basis']['targetBranch'], 'origin/main')
        self.assertEqual(record['basis']['freshness'], 'local-ref')

    def test_squash_merge_via_pr_evidence(self):
        wt, head, main_commit = self.squash_setup()
        ref = self.failed_attempt(head='d' * 40, worktree=str(wt),
                                  verification_head=head)
        # Head is not an ancestor of main -> only PR evidence can prove it.
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.sync_task_delivery(
                self.root, ref['taskKey'], at=1, target_branch='main',
                head_sha=head)
        self.assertEqual(caught.exception.code, 'delivery_not_proven')

        pr = {'url': 'https://github.com/example/project/pull/5',
              'state': 'merged', 'baseBranch': 'main', 'headSha': head,
              'mergeCommitSha': main_commit}
        synced = taskflow.sync_task_delivery(
            self.root, ref['taskKey'], at=2, target_branch='main',
            head_sha=head, pr=pr)
        self.assertTrue(synced['merged'])
        self.assertEqual(synced['record']['commit'], main_commit)
        self.assertEqual(synced['record']['prUrl'], pr['url'])
        self.assertEqual(synced['basis']['kind'], 'merged_pr')

        flow = self.flow(ref, live=head)
        self.assertEqual(flow['state'], 'merged')
        # The manual merge skipped the whole recovery chain: review and
        # verification stay honestly unknown, never back-filled.
        self.assertEqual(flow['review'], 'unknown')
        self.assertEqual(flow['verification'], 'unknown')

    def test_pr_evidence_negative_cases(self):
        wt, head, main_commit = self.squash_setup()
        ref = self.failed_attempt(head='d' * 40, worktree=str(wt),
                                  verification_head=head)
        base_pr = {'url': 'https://github.com/example/project/pull/5',
                   'state': 'merged', 'baseBranch': 'main', 'headSha': head,
                   'mergeCommitSha': main_commit}
        for mutate, reason in (
                ({'state': 'open'}, 'pr_not_merged'),
                ({'headSha': 'e' * 40}, 'pr_head_mismatch'),
                ({'baseBranch': 'dev'}, 'pr_branch_mismatch'),
                ({'url': 'https://github.com/other/project/pull/5'},
                 'pr_repo_mismatch'),
                ({'url': 'https://github.com/example/project/issues/5'},
                 'pr_url_invalid')):
            pr = {**base_pr, **mutate}
            with self.assertRaises(taskflow.TaskflowError) as caught:
                taskflow.sync_task_delivery(
                    self.root, ref['taskKey'], at=1, target_branch='main',
                    head_sha=head, pr=pr)
            self.assertEqual(caught.exception.code, 'delivery_not_proven')
            self.assertEqual(caught.exception.detail, reason)
        # Issue-close-only is not evidence: no PR, no ancestor, no probe.
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.sync_task_delivery(
                self.root, ref['taskKey'], at=1, target_branch='main',
                head_sha=head)
        self.assertEqual(caught.exception.code, 'delivery_not_proven')
        self.assertEqual(caught.exception.detail, 'head_not_ancestor')

    def test_bare_merge_commit_is_not_proof(self):
        wt, head, main_commit = self.squash_setup()
        ref = self.failed_attempt(head='d' * 40, worktree=str(wt),
                                  verification_head=head)
        # main_commit is an ancestor of main but is not bound to the
        # candidate head: a bare merge_commit must not prove delivery.
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.sync_task_delivery(
                self.root, ref['taskKey'], at=1, target_branch='main',
                head_sha=head, merge_commit=main_commit)
        self.assertEqual(caught.exception.code, 'delivery_not_proven')
        # A merge_commit contradicting the PR's own mergeCommitSha conflicts.
        pr = {'url': 'https://github.com/example/project/pull/5',
              'state': 'merged', 'baseBranch': 'main', 'headSha': head,
              'mergeCommitSha': 'f' * 40}
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.sync_task_delivery(
                self.root, ref['taskKey'], at=2, target_branch='main',
                head_sha=head, merge_commit=main_commit, pr=pr)
        self.assertEqual(caught.exception.code, 'delivery_not_proven')
        self.assertEqual(caught.exception.detail, 'merge_commit_conflict')

    def test_remote_probe_and_repo_mismatch(self):
        wt, head, main_commit = self.squash_setup()
        ref = self.failed_attempt(head='d' * 40, worktree=str(wt),
                                  verification_head=head)
        # Remote probe supplies fresh remote evidence when local refs cannot.
        def probe(repo_dir, branch, candidate):
            return {'merged': True, 'commit': main_commit,
                    'prUrl': 'https://github.com/example/project/pull/9'}
        synced = taskflow.sync_task_delivery(
            self.root, ref['taskKey'], at=1, target_branch='main',
            head_sha=head, remote_probe=probe)
        self.assertTrue(synced['merged'])
        self.assertEqual(synced['basis']['kind'], 'remote_probe')

        # A bound repo whose origin is a different repository refuses.
        git(self.repo, 'remote', 'set-url', 'origin',
            'https://github.com/evil/other.git')
        ref9 = self.failed_attempt(attempt='attempt-9', worktree=str(wt),
                                   verification_head=head)
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.sync_task_delivery(
                self.root, ref9['taskKey'], at=1, target_branch='main',
                head_sha=head)
        self.assertEqual(caught.exception.code, 'delivery_not_proven')
        self.assertEqual(caught.exception.detail, 'repo_mismatch')


class DeriveAndRecordTests(TaskflowCase):
    def test_old_tasks_without_records_keep_display(self):
        # An Accepted attempt with no task records derives nothing.
        ref = self._open('attempt-1', None)
        evidence.record_verification(self.root, ref, {
            'command': 'x', 'cwd': '/tmp', 'startedAt': 1, 'finishedAt': 2,
            'exitCode': 0, 'passed': True, 'headSha': 'c' * 40})
        evidence.submit_for_review(self.root, ref)
        evidence.record_review(self.root, ref, {
            'verdict': 'accepted', 'reviewer': 'op',
            'reviewedHeadSha': 'c' * 40, 'at': 5})
        self.assertIsNone(self.flow(ref))
        # A Failed task with matching HEAD and no records is plain failed.
        ref2 = self.failed_attempt(head='d' * 40, write_verification=False)
        flow = self.flow(ref2, live='d' * 40)
        self.assertEqual(flow['state'], 'failed')
        self.assertEqual(flow['reason'], 'verification_failed')
        self.assertTrue(flow['reverifyEligible'])

    def test_task_records_dedupe_and_status_exposure(self):
        ref = self.failed_attempt(write_verification=False)
        record = {'recordType': 'reverify', 'sourceAttemptId': 'attempt-1',
                  'headSha': 'a' * 40, 'verdict': 'failed',
                  'reason': 'verification_missing', 'actor': 'test'}
        first = lifecycle.record_task_record(self.root, ref['taskKey'],
                                             record, at=10)
        second = lifecycle.record_task_record(self.root, ref['taskKey'],
                                              record, at=11)
        self.assertFalse(first.get('duplicate'))
        self.assertTrue(second.get('duplicate'))
        records = self.status(ref)['records']
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]['recordType'], 'reverify')
        self.assertEqual(records[0]['headSha'], 'a' * 40)

    def test_sync_pending_merges_pending_merge(self):
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.failed_attempt(head='d' * 40, verification_head=head)
        taskflow.reverify_task(self.root, ref['taskKey'], at=1000)
        taskflow.record_task_review(self.root, ref['taskKey'], {
            'verdict': 'accepted', 'reviewer': 'op',
            'reviewedHeadSha': head, 'targetBranch': 'main'}, at=1001)
        # pending_merge with local ancestor proof -> background sweep merges.
        result = taskflow.sync_pending(self.root, at=1002)
        self.assertEqual(result['checked'], 1)
        self.assertEqual(len(result['merged']), 1)
        self.assertEqual(result['merged'][0]['taskKey'], ref['taskKey'])
        flow = self.flow(ref, live=head)
        self.assertEqual(flow['state'], 'merged')
        # Second sweep is a no-op.
        again = taskflow.sync_pending(self.root, at=1003)
        self.assertEqual(again['checked'], 0)

    def test_sync_pending_recovers_skipped_review_manual_merge(self):
        # AC#2: a human merges the worktree HEAD straight into main with no
        # in-system review at all; the background sweep must still prove it.
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.failed_attempt(head='d' * 40, write_verification=False)
        result = taskflow.sync_pending(self.root, at=1000)
        self.assertEqual(len(result['merged']), 1)
        self.assertEqual(result['merged'][0]['taskKey'], ref['taskKey'])
        flow = self.flow(ref, live=head)
        self.assertEqual(flow['state'], 'merged')
        self.assertEqual(flow['review'], 'unknown')
        self.assertEqual(flow['verification'], 'unknown')
        self.assertEqual(flow['commit'], head)

    def test_sync_pending_leaves_unmerged_failed_pending(self):
        # A Failed task whose head never reached main stays pending: the
        # candidate lives on a side branch, not on the target branch.
        wt = self.scratch / 'wt-side'
        git(self.repo, 'worktree', 'add', str(wt), '-b', 'side')
        commit_file(wt, 'app.py', 'side work\n', 'side')
        commit_file(self.repo, 'other.py', 'main\n', 'main work')
        ref = self.failed_attempt(head='d' * 40, write_verification=False,
                                  worktree=str(wt))
        result = taskflow.sync_pending(self.root, at=1000)
        self.assertEqual(result['merged'], [])
        self.assertIn(ref['taskKey'], result['pending'])

    def test_delivery_record_feeds_dependency_observations(self):
        # A merged task-level delivery must reach the scheduler's dependency
        # scan so a manually merged issue is not re-dispatched; an older
        # generation's record must not.
        commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.failed_attempt(head='d' * 40, write_verification=False)
        key = ref['taskKey']
        lifecycle.record_task_record(self.root, key, {
            'recordType': 'delivery', 'sourceAttemptId': 'attempt-0',
            'merged': True, 'headSha': 'a' * 40, 'commit': 'a' * 40,
            'targetBranch': 'main', 'review': 'unknown', 'actor': 't'},
            at=5)
        self.assertEqual(
            scheduler.dependency_terminal_observations(self.root, 'id:repo-test'),
            [])
        head = taskflow.worktree_head(str(self.repo))
        taskflow.sync_task_delivery(self.root, key, at=10,
                                    target_branch='main', head_sha=head)
        observations = scheduler.dependency_terminal_observations(
            self.root, 'id:repo-test')
        self.assertEqual(len(observations), 1)
        self.assertEqual(observations[0]['state'], 'merged')
        self.assertEqual(observations[0]['source'], 'ledger_task_delivery')


class CenterFlowTests(TaskflowCase):
    """Center snapshot exposure and the three task-flow actions (#623)."""

    def snapshot(self):
        return center.execute([self.root], {'action': 'snapshot'},
                              now=lambda: 2000)

    def item_for(self, ref):
        return next(item for item in self.snapshot()['items']
                    if item.get('taskKey') == ref['taskKey'])

    def act(self, action, item, **extra):
        return center.execute(
            [self.root], {'action': action, 'id': item['id'], **extra},
            now=lambda: 2000)

    def test_center_taskflow_chain_reverify_review_sync(self):
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        ref = self.failed_attempt(head='d' * 40, verification_head=head)

        item = self.item_for(ref)
        # The recorded change head drifted from the live worktree HEAD, so
        # the Center already shows the task as awaiting re-acceptance.
        self.assertEqual(item['taskFlow']['state'], 'pending_reverify')
        self.assertEqual(item['taskFlow']['reason'], 'head_changed')
        self.assertTrue(item['taskFlow']['reverifyEligible'])

        self.act('task-reverify', item)
        item = self.item_for(ref)
        self.assertEqual(item['taskFlow']['state'], 'pending_review')
        self.assertEqual(item['taskFlow']['headSha'], head)
        self.assertEqual(item['taskFlow']['targetBranch'], 'main')
        # #643: the recovered task now routes to Reviews with the flow head,
        # while the source attempt stays Failed.
        self.assertEqual(item['kind'], 'review')
        self.assertEqual(item['head'], head)
        self.assertNotIn('delivery', item)
        with self.assertRaises(ops.OpsError) as caught:
            self.act('review', item, verdict='accepted')
        self.assertEqual(caught.exception.code, 'stale_review')

        self.act('task-review', item, verdict='accepted')
        item = self.item_for(ref)
        self.assertEqual(item['taskFlow']['state'], 'pending_merge')
        # #643: accepted task review routes to Delivery with the flow's
        # reviewed head, not the stale Failed attempt's change head.
        self.assertEqual(item['kind'], 'delivery')
        self.assertEqual(item['head'], head)
        self.assertEqual(item['delivery']['reviewedHead'], head)
        self.assertEqual(item['delivery']['attemptId'], 'attempt-1')

        self.act('task-sync-delivery', item)
        item = self.item_for(ref)
        self.assertEqual(item['taskFlow']['state'], 'merged')
        self.assertEqual(item['taskFlow']['commit'], head)
        self.assertEqual(item['kind'], 'notification')
        # The attempt itself stays Failed; recovery never rewrites it.
        self.assertEqual(self.attempt(ref)['state'], 'Failed')

    def test_center_actions_refuse_wrong_states(self):
        live_ref = self.live_attempt(attempt='attempt-live')
        with self.assertRaises(ops.OpsError) as caught:
            self.act('task-reverify', {'id': 'x', 'taskKey': live_ref['taskKey']})
        self.assertEqual(caught.exception.code, 'stale_item')

        ref = self.failed_attempt(head='d' * 40, write_verification=False)
        item = self.item_for(ref)
        # Review requires a ready reverify first.
        with self.assertRaises(ops.OpsError) as caught:
            self.act('task-review', item, verdict='accepted')
        self.assertEqual(caught.exception.code, 'task_review_not_allowed')
        # Reverify on a task whose flow cannot act is refused by taskflow.
        live_item = next(i for i in self.snapshot()['items']
                         if i.get('taskKey') == live_ref['taskKey'])
        self.assertNotIn('taskFlow', live_item)
        with self.assertRaises(ops.OpsError) as caught:
            self.act('task-reverify', live_item)
        self.assertEqual(caught.exception.code, 'task_flow_unavailable')

        # After merge, syncing again is refused rather than duplicated. The
        # candidate must be real work — the baseline itself is refused.
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.sync_task_delivery(
                self.root, ref['taskKey'], at=10, target_branch='main',
                head_sha=self.base_sha)
        self.assertEqual(caught.exception.code, 'candidate_is_baseline')
        commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        head = taskflow.worktree_head(str(self.repo))
        taskflow.sync_task_delivery(self.root, ref['taskKey'], at=10,
                                    target_branch='main', head_sha=head)
        item = self.item_for(ref)
        with self.assertRaises(ops.OpsError) as caught:
            self.act('task-sync-delivery', item)
        self.assertEqual(caught.exception.code, 'task_sync_not_allowed')

    def test_center_mentor_fix_action(self):
        # Issue #830: 「让 Mentor 继续修复」needs confirmation, an eligible
        # failed flow, and refuses a second campaign while one is active.
        head = taskflow.worktree_head(str(self.repo))
        ref = self.failed_attempt(head=head, verification_head=head)
        item = self.item_for(ref)
        self.assertEqual(item['taskFlow']['state'], 'failed')
        self.assertTrue(item['taskFlow']['mentorFixEligible'])

        with self.assertRaises(ops.OpsError) as caught:
            self.act('task-mentor-fix', item)
        self.assertEqual(caught.exception.code, 'confirmation_required')

        self.act('task-mentor-fix', item, confirmed=True)
        item = self.item_for(ref)
        self.assertEqual(item['taskFlow']['fix']['status'], 'requested')
        self.assertFalse(item['taskFlow']['mentorFixEligible'])

        with self.assertRaises(ops.OpsError) as caught:
            self.act('task-mentor-fix', item, confirmed=True)
        self.assertEqual(caught.exception.code, 'task_mentor_fix_not_allowed')


class MentorFixTests(TaskflowCase):
    """Issue #830: bounded mentor-fix campaigns on a Failed task."""

    def failed_ref(self, **kwargs):
        """A Failed attempt whose recorded change head equals the live
        worktree HEAD, so the derived flow is ``failed`` (not drifted)."""
        head = taskflow.worktree_head(str(self.repo))
        return self.failed_attempt(head=head,
                                   verification_head=kwargs.pop(
                                       'verification_head', head), **kwargs)

    def live(self, ref):
        return taskflow.worktree_head(str(self.repo))

    def records(self, ref):
        return [record for record in self.status(ref)['records']
                if record.get('recordType') == 'mentor-fix']

    def test_request_records_campaign_and_blocks_second(self):
        ref = self.failed_ref()
        flow = self.flow(ref, live=self.live(ref))
        self.assertEqual(flow['state'], 'failed')
        self.assertTrue(flow['mentorFixEligible'])
        self.assertNotIn('fix', flow)

        result = taskflow.request_mentor_fix(
            self.root, ref['taskKey'], at=1000, reason='operator note')
        self.assertEqual(result['requestId'], 'mf-attempt-1-1')
        self.assertEqual(result['record']['status'], 'requested')
        self.assertEqual(result['record']['round'], 1)
        self.assertEqual(result['record']['maxRounds'], 3)
        request = result['record']['request']
        self.assertEqual(request['issue'], self._issue)
        self.assertEqual(request['baseSha'], self.base_sha)
        self.assertEqual(request['worktree'], str(self.repo))
        self.assertEqual(request['operatorReason'], 'operator note')
        self.assertEqual(request['acceptance']['gate'],
                         'reverify bound to the current worktree HEAD')

        flow = self.flow(ref, live=self.live(ref))
        self.assertFalse(flow['mentorFixEligible'])
        self.assertEqual(flow['fix']['status'], 'requested')
        self.assertEqual(flow['fix']['round'], 1)

        # An active campaign refuses a second authorization.
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.request_mentor_fix(self.root, ref['taskKey'], at=1001)
        self.assertEqual(caught.exception.code, 'mentor_fix_in_progress')

        # A non-Failed latest attempt refuses at the same source-state gate
        # reverify uses, before any campaign state is consulted.
        live_ref = self.live_attempt(attempt='attempt-live')
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.request_mentor_fix(self.root, live_ref['taskKey'], at=1)
        self.assertEqual(caught.exception.code, 'source_state_not_allowed')

    def test_campaign_dispatches_probes_and_passes_gate(self):
        ref = self.failed_ref()
        sent = []

        def dispatch(request):
            sent.append(request)
            return {'status': 'dispatched', 'mentorHandle': 'mh-1',
                    'runId': 'run-1'}

        result = taskflow.request_mentor_fix(
            self.root, ref['taskKey'], at=1000, dispatch=dispatch)
        self.assertEqual(result['record']['status'], 'dispatched')
        self.assertEqual(result['record']['mentorHandle'], 'mh-1')
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]['requestId'], 'mf-attempt-1-1')

        # A completion claim on unchanged evidence is not a fix: the gate
        # never runs and the campaign stays put without new records.
        before = len(self.records(ref))
        out = taskflow.sync_mentor_fix(
            self.root, ref['taskKey'], at=1001,
            probe=lambda view: {'status': 'done'})
        self.assertEqual(out['status'], 'dispatched')
        self.assertTrue(out['duplicate'])
        self.assertEqual(len(self.records(ref)), before)

        # New head + fresh passing verification -> the auto reverify gate
        # passes and the campaign closes; the task lands pending_review.
        head = commit_file(self.repo, 'app.py', 'fixed\n', 'fix')
        self.write_verification(head)
        out = taskflow.sync_mentor_fix(
            self.root, ref['taskKey'], at=1002,
            probe=lambda view: {'status': 'done'})
        self.assertEqual(out['status'], 'passed')
        flow = self.flow(ref, live=head)
        self.assertEqual(flow['state'], 'pending_review')
        # Terminal campaign: the flow is eligible again only after the task
        # leaves `failed`; while pending_review it is not.
        self.assertFalse(flow['mentorFixEligible'])
        self.assertEqual(flow['fix']['status'], 'passed')

    def test_probe_blocked_is_manual_and_terminal(self):
        ref = self.failed_ref()
        taskflow.request_mentor_fix(
            self.root, ref['taskKey'], at=1000,
            dispatch=lambda request: {'status': 'dispatched'})
        out = taskflow.sync_mentor_fix(
            self.root, ref['taskKey'], at=1001,
            probe=lambda view: {'status': 'blocked',
                                'reason': 'cannot_reproduce'})
        self.assertEqual(out['status'], 'manual')
        self.assertEqual(self.records(ref)[-1]['reason'], 'cannot_reproduce')
        # Terminal: further sweeps refuse instead of reviving the campaign.
        with self.assertRaises(taskflow.TaskflowError) as caught:
            taskflow.sync_mentor_fix(self.root, ref['taskKey'], at=1002,
                                     probe=lambda view: {'status': 'fixing'})
        self.assertEqual(caught.exception.code, 'mentor_fix_not_active')
        # A finished campaign frees the task for a fresh authorization.
        again = taskflow.request_mentor_fix(self.root, ref['taskKey'], at=1003)
        self.assertEqual(again['requestId'], 'mf-attempt-1-2')

    def test_failed_gate_consumes_rounds_with_feedback(self):
        ref = self.failed_ref()
        redispatched = []

        def dispatch(request):
            redispatched.append(request)
            return {'status': 'dispatched', 'mentorHandle': 'mh-1',
                    'runId': 'run-1'}

        taskflow.request_mentor_fix(
            self.root, ref['taskKey'], at=1000, dispatch=dispatch,
            max_rounds=2)
        # Round 1: new evidence but the gate still fails -> feedback round.
        head1 = commit_file(self.repo, 'app.py', 'try1\n', 'try1')
        self.write_verification(head1)
        record = json.loads(
            (self.archive / 'verification.json').read_text())[0]
        record['exitCode'] = 1
        record['passed'] = False
        (self.archive / 'verification.json').write_text(json.dumps([record]))
        out = taskflow.sync_mentor_fix(
            self.root, ref['taskKey'], at=1001,
            probe=lambda view: {'status': 'done'}, dispatch=dispatch)
        self.assertEqual(out['status'], 'dispatched')
        latest = self.records(ref)[-1]
        self.assertEqual(latest['round'], 2)
        self.assertEqual(latest['request']['feedback']['round'], 1)
        self.assertEqual(len(redispatched), 2)
        # Round 2: still failing at the bound -> honest manual handoff.
        head2 = commit_file(self.repo, 'app.py', 'try2\n', 'try2')
        self.write_verification(head2)
        record = json.loads(
            (self.archive / 'verification.json').read_text())[0]
        record['exitCode'] = 1
        record['passed'] = False
        (self.archive / 'verification.json').write_text(json.dumps([record]))
        out = taskflow.sync_mentor_fix(
            self.root, ref['taskKey'], at=1002,
            probe=lambda view: {'status': 'done'}, dispatch=dispatch)
        self.assertEqual(out['status'], 'manual')
        self.assertEqual(self.records(ref)[-1]['reason'],
                         'mentor_fix_rounds_exhausted')

    def test_requested_without_channel_waits_quietly(self):
        ref = self.failed_ref()
        result = taskflow.request_mentor_fix(self.root, ref['taskKey'], at=1000)
        self.assertEqual(result['record']['status'], 'requested')
        before = len(self.records(ref))
        out = taskflow.sync_mentor_fix(self.root, ref['taskKey'], at=1001)
        self.assertEqual(out['status'], 'requested')
        self.assertTrue(out['duplicate'])
        # No channel, no record growth: the sweep stays a no-op.
        self.assertEqual(len(self.records(ref)), before)

    def test_lost_probe_redispatches_or_goes_manual(self):
        ref = self.failed_ref()
        taskflow.request_mentor_fix(
            self.root, ref['taskKey'], at=1000,
            dispatch=lambda request: {'status': 'dispatched',
                                      'mentorHandle': 'mh-1', 'runId': 'r1'})
        out = taskflow.sync_mentor_fix(
            self.root, ref['taskKey'], at=1001,
            probe=lambda view: {'status': 'lost',
                                'reason': 'mentor_terminal_gone'},
            dispatch=lambda request: {'status': 'dispatched',
                                      'mentorHandle': 'mh-2', 'runId': 'r2'})
        self.assertEqual(out['status'], 'dispatched')
        latest = self.records(ref)[-1]
        self.assertEqual(latest['mentorHandle'], 'mh-2')
        self.assertEqual(latest['reason'], 'mentor_terminal_gone')

        # A second task whose channel cannot recover goes manual.
        ref2 = self.failed_ref(attempt='attempt-2')
        taskflow.request_mentor_fix(
            self.root, ref2['taskKey'], at=1002,
            dispatch=lambda request: {'status': 'dispatched'})
        out = taskflow.sync_mentor_fix(
            self.root, ref2['taskKey'], at=1003,
            probe=lambda view: {'status': 'lost'}, dispatch=None)
        # No dispatch channel at all: the lost probe cannot recover, so the
        # campaign stays live-but-pending rather than guessing a substitute.
        self.assertEqual(out['status'], 'requested')

    def test_dispatch_channel_cannot_declare_passed(self):
        ref = self.failed_ref()
        result = taskflow.request_mentor_fix(
            self.root, ref['taskKey'], at=1000,
            dispatch=lambda request: {'status': 'passed'})
        # Only the reverify gate may close a campaign as passed.
        self.assertEqual(result['record']['status'], 'manual')
        self.assertEqual(result['record']['reason'], 'dispatch_invalid')

    def test_sync_mentor_fixes_sweep_advances_campaigns(self):
        ref = self.failed_ref()
        taskflow.request_mentor_fix(self.root, ref['taskKey'], at=1000)
        result = taskflow.sync_mentor_fixes(
            self.root, at=1001,
            dispatch=lambda request: {'status': 'dispatched',
                                      'mentorHandle': 'mh', 'runId': 'r'})
        self.assertEqual(result['pending'], {})
        self.assertEqual(len(result['advanced']), 1)
        self.assertEqual(result['advanced'][0]['taskKey'], ref['taskKey'])
        self.assertEqual(result['advanced'][0]['status'], 'dispatched')
        # A terminal campaign is not swept again.
        taskflow.sync_mentor_fix(
            self.root, ref['taskKey'], at=1002,
            probe=lambda view: {'status': 'blocked', 'reason': 'stop'})
        result = taskflow.sync_mentor_fixes(self.root, at=1003)
        self.assertEqual(result['checked'], 0)


class WorktreeHeadTests(TaskflowCase):
    """worktree_head resolves HEAD without spawning git (#690)."""

    def test_main_checkout_and_linked_worktree(self):
        head = git(self.repo, 'rev-parse', 'HEAD')
        self.assertEqual(taskflow.worktree_head(str(self.repo)), head)
        linked = self.scratch / 'linked'
        git(self.repo, 'worktree', 'add', str(linked), '-b', 'linked-head')
        # A linked worktree's .git is a `gitdir:` pointer file; HEAD must be
        # resolved through the commondir without a git subprocess.
        self.assertTrue((linked / '.git').is_file())
        with mock.patch.object(taskflow, '_git',
                               side_effect=AssertionError('git spawned')):
            self.assertEqual(taskflow.worktree_head(str(linked)), head)
            self.assertEqual(taskflow.worktree_head(str(self.repo)), head)

    def test_detached_head_and_packed_refs(self):
        head = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'checkout', '--detach', head)
        self.assertEqual(taskflow.worktree_head(str(self.repo)), head)
        git(self.repo, 'pack-refs', '--all')
        git(self.repo, 'checkout', 'main')
        self.assertEqual(taskflow.worktree_head(str(self.repo)), head)

    def test_subdirectory_and_missing_paths(self):
        head = git(self.repo, 'rev-parse', 'HEAD')
        # No .git at a subdirectory: the git fallback still answers.
        sub = self.repo / 'sub'
        sub.mkdir()
        (sub / 'file.txt').write_text('x')
        self.assertEqual(taskflow.worktree_head(str(sub)), head)
        # A deleted worktree must not fall through to the git fallback: that
        # would re-introduce one fork per cleaned-up historical path.
        with mock.patch.object(taskflow, '_git',
                               side_effect=AssertionError('git spawned')):
            self.assertIsNone(taskflow.worktree_head(str(self.scratch / 'absent')))
        self.assertIsNone(taskflow.worktree_head(None))
        self.assertIsNone(taskflow.worktree_head(''))


if __name__ == '__main__':
    unittest.main()
