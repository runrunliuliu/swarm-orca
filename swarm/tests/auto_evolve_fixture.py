"""Shared auto-evolve ledger fixtures: one task, one attempt, no Orca process."""

import tempfile
import unittest
from pathlib import Path

import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle


def params(attempt='attempt-1', issue=123):
    return {
        'repo': 'id:repo-test', 'name': 'issue-%d-example' % issue, 'baseBranch': 'a' * 40,
        'linkedIssue': issue,
        'linkedWorkItem': {'provider': 'github', 'type': 'issue', 'number': issue,
                           'title': 'Example',
                           'url': 'https://github.com/example/project/issues/%d' % issue,
                           'repoId': 'repo-test'},
        'linkedTaskSourceContext': {
            'kind': 'task-source', 'provider': 'github', 'hostId': 'local',
            'projectId': 'project-test', 'repoId': 'repo-test',
            'providerIdentity': {'provider': 'github', 'host': 'github.com',
                                 'owner': 'example', 'repo': 'project'}},
        'startupAgent': 'pi', 'startupPrompt': 'fixture', 'noParent': True,
        'setupDecision': 'skip', 'activate': False, 'clientMutationId': attempt,
    }


def window(used=50, minutes=300, resets=1_000_000, observed=1000):
    return {'usedPercent': used, 'windowMinutes': minutes, 'resetsAt': resets,
            'observedAt': observed}


def snapshot(primary=None, secondary=None, **overrides):
    value = {'poolId': 'pool', 'observedAt': 1000, 'source': 'live_quota', 'isStale': False,
             'activeInFlight': 0, 'primaryWindow': primary, 'secondaryWindow': secondary,
             'localBudgetUsedPercent': None, 'cooldownUntil': None, 'cooldownReason': None,
             'recentErrorCount': 0}
    value.update(overrides)
    return value


def change(head='c' * 40, attempt='attempt-1', **overrides):
    value = {'worktree': '/tmp/worktree', 'baseSha': 'b' * 40, 'headSha': head,
             'changedPaths': [{'path': 'swarm/x.py'}], 'producedAt': 10,
             'producer': {'attemptId': attempt, 'agent': 'pi'}}
    value.update(overrides)
    return value


def verification(head='c' * 40, exit_code=0, **overrides):
    value = {'command': 'tests/run_offline.sh', 'cwd': '/tmp/worktree',
             'startedAt': 10, 'finishedAt': 20, 'exitCode': exit_code,
             'passed': exit_code == 0, 'headSha': head}
    value.update(overrides)
    return value


class LifecycleCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def reserve(self, attempt='attempt-1', origin='auto_refill', quota=None,
                retry_authorized=False, explicit=False, recommendation=None):
        request = params(attempt)
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.root, ref, lifecycle.task_record(request), {
            'origin': origin, 'runtimeId': 'runtime-test',
            'recommendation': recommendation if recommendation is not None else {
                'candidateId': 'pi:default', 'agent': 'pi',
                'profile': 'default', 'modelId': 'model', 'poolId': 'pool'},
            'explicitCandidate': explicit,
            'quotaOpening': quota if quota is not None else snapshot(window()),
            'retryAuthorized': retry_authorized})
        return ref

    def running(self, attempt='attempt-1', origin='auto_refill'):
        ref = self.reserve(attempt, origin)
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref, {'verdict': 'development_started',
                                                   'evidence': {'reason': 'turn-observed'}})
        if origin == 'auto_refill':
            lifecycle.record_identity(self.root, ref, {
                'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        return ref

    def attempt(self, ref):
        return next(row for row in lifecycle.read_attempts(self.root, ref['taskKey'])
                    if row['attemptId'] == ref['attemptId'])

    def unconfirmed(self, ref):
        state = lifecycle.attempt_state(self.root, ref)
        if state == 'Running':
            lifecycle.transition(self.root, ref, 'Unconfirmed', reason='identity_mismatch',
                                 detail='mismatch')
            return
        self.assertEqual(state, 'Starting')
        if self.attempt(ref)['delivery'] is None:
            lifecycle.record_delivery(self.root, ref, {'verdict': 'development_started'})
        lifecycle.record_identity(self.root, ref, {
            'ok': True, 'result': {'status': 'mismatch', 'expectedPoolId': 'pool',
                                   'observedPoolId': 'other'}})

    def cancelled(self, ref, allow_auto_retry=False):
        if lifecycle.attempt_state(self.root, ref) != 'Unconfirmed':
            self.unconfirmed(ref)
        lifecycle.transition(self.root, ref, 'Reconciling', reason='reconcile_started')
        lifecycle.transition(self.root, ref, 'Cancelled', reason='exited',
                             termination='exited', evidence={'proof': 'exit receipt'},
                             allow_auto_retry=allow_auto_retry)


def delivered_attempt(root, issue=123, attempt='attempt-1', *, repo=None,
                      merged=True, at=None):
    """One ledger task driven to ``Accepted`` with merge evidence recorded.

    ``merged`` is the recorded merge verdict; ``None`` leaves the attempt
    ``Accepted`` with no merge record at all. Neither an unmerged nor a
    missing record proves the issue closed.
    """
    request = params(attempt, issue)
    if repo is not None:
        request = {**request, 'repo': repo}
    ref = lifecycle.attempt_ref(request)
    lifecycle.reserve(root, ref, lifecycle.task_record(request), {
        'origin': 'auto_refill', 'runtimeId': 'runtime-test',
        'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                           'profile': 'default', 'modelId': 'model', 'poolId': 'pool'},
        'quotaOpening': snapshot(window()), 'retryAuthorized': False})
    lifecycle.starting(root, ref)
    lifecycle.record_delivery(root, ref, {'verdict': 'development_started',
                                          'evidence': {'reason': 'turn-observed'}})
    lifecycle.record_identity(root, ref, {'ok': True, 'result': {
        'status': 'verified', 'poolId': 'pool'}})
    evidence.record_change(root, ref, change(attempt=attempt), at=at)
    evidence.record_verification(root, ref, verification(), at=at)
    evidence.submit_for_review(root, ref, at=at)
    evidence.record_review(root, ref, {
        'verdict': 'accepted', 'reviewer': 'reviewer',
        'reviewedHeadSha': 'c' * 40, 'at': at or 0}, at=at)
    if merged is not None:
        evidence.record_merge(root, ref, {
            'merged': merged, **({'commit': 'd' * 40} if merged else {})}, at=at)
    return ref
