"""Shared fixtures for the auto_evolve_scheduler store tests."""
import auto_evolve_lifecycle as lifecycle
import auto_evolve_scheduler as scheduler
from auto_evolve_fixture import LifecycleCase, window
from auto_evolve_plan_fixture import NOW, issue, snapshot


def queue(*numbers, at=NOW):
    data = snapshot(at=at, issues=[issue(n) for n in numbers])
    routing = data['quotaDecision']
    routing['decidedAt'] = at
    pool = routing['poolSnapshots']['pool']
    pool.update(observedAt=at,
                primaryWindow=window(20, 300, at + 3_600_000, at),
                secondaryWindow=window(60, 10080, at + 86_400_000, at))
    return data


class SchedulerCase(LifecycleCase):
    """Shared scaffolding for the scheduler store test modules."""

    FULL_EVIDENCE = {'process': {'state': 'exited', 'proof': 'handle closed'},
                     'workspace': {'disposition': 'archived',
                                   'proof': 'worktree.list isArchived'}}

    FULL_RETRY_EVIDENCE = {
        'workspace': {'disposition': 'archived', 'proof': 'wt archived'},
        'process': {'state': 'exited', 'proof': 'handle closed'}}

    def setUp(self):
        super().setUp()
        self.calls = []
        self.at = NOW
        self.data = queue(1, 2)
        self.grant = dict(repo='id:repo-test', runtime_id='runtime-test',
                          deadline_at=NOW + 12 * 3_600_000,
                          provider_identity=self.data['authorization']['providerIdentity'])
        self.store().authorize(**self.grant)

    def store(self):
        return scheduler.open_store(self.root, clock=lambda: self.at)

    def launch(self, request):
        self.calls.append(request)
        candidate = request.get('autoEvolveCandidate')
        identity = ({**candidate, 'status': 'verified'} if candidate
                    else {'status': 'verified', 'poolId': 'pool'})
        return {'status': 'started',
                **({'launchReceipt': candidate} if candidate else {}),
                'identity': identity,
                'delivery': {'verdict': 'development_started'}}

    def tick(self, **kwargs):
        return self.store().tick(lambda: self.data, runtime_id='runtime-test',
                                 launch=kwargs.pop('launch', self.launch), **kwargs)

    def _tick_fresh_case(self, name, mutate=None):
        root = self.root / name
        data = queue(1, 2)
        pool = data['quotaDecision']['poolSnapshots']['pool']
        if mutate is not None:
            mutate(pool)
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': 'pool'},
                    'delivery': {'verdict': 'development_started'}}

        result = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        return result, calls, store

    def _active_stop_keys(self, store):
        return {(stop['scope'], stop['target'], stop['code']) for stop in store.active_stops()}

    @staticmethod
    def _local_budget_pool(pool, **overrides):
        pool.update({'source': 'local_budget', 'primaryWindow': None,
                     'secondaryWindow': None, 'localBudgetUsedPercent': 24.72,
                     'localBudgetFreshness': 'fresh', **overrides})

    def pending(self, number):
        store = self.store()
        repo = self.grant['repo']
        identity = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, identity, number)
        attempt = 'attempt-%d' % (len(store.attempts()) + 1)
        request = dict(repo=repo, providerIdentity=identity, runtimeId='runtime-test',
                       issue=number, poolId='pool', attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=number, task_key=key,
                      pool_id='pool')
        store.start(attempt)
        store.settle(attempt, 'Unconfirmed', reason='lost_receipt')
        store.settle(attempt, 'Reconciling')
        return attempt

    def terminal_gone_blocked_attempt(self, root=None, identity=None):
        if root is None:
            store = self.store()
        else:
            store = scheduler.open_store(root, clock=lambda: self.at)
            store.authorize(**self.grant)
        repo = self.grant['repo']
        provider = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, provider, 1)
        attempt = 'attempt-1'
        request = dict(repo=repo, providerIdentity=provider, runtimeId='runtime-test',
                       issue=1, poolId='pool', attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=1,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        store.settle(attempt, 'Unconfirmed', reason='lost_receipt')
        store.settle(attempt, 'Reconciling')
        outcome = {'status': 'unconfirmed',
                   'worktree': {'id': 'repo-test::/fixture',
                                'agentTerminalHandle': 'fixture'}}
        if identity is not None:
            outcome['identity'] = identity
        store.record_launch(attempt, outcome)
        store.settle(attempt, 'Blocked', reason='reconcile_blocked')
        return store, attempt

    def _ledger_snapshots(self, root, issue_number):
        import auto_evolve_lifecycle as lifecycle
        key = lifecycle.task_key(self.grant['repo'], self.grant['provider_identity'], issue_number)
        task_dir = root / 'ledger' / 'tasks' / key
        if not task_dir.is_dir():
            return []
        return [e for e in lifecycle._events(task_dir) if e['kind'] == 'snapshot']

    @staticmethod
    def _devin_pool(at=NOW, *, primary_used=20, secondary_used=40,
                    admission_windows=True, **overrides):
        pool = {
            'poolId': 'devin_code_plan',
            'observedAt': at,
            'source': 'live_quota',
            'isStale': False,
            'observationIsAttributed': True,
            'activeInFlight': 0,
            'admission': {'status': 'admitted'},
            'primaryWindow': window(primary_used, 1440, at + 3_600_000, at),
            'secondaryWindow': window(secondary_used, 10080, at + 86_400_000, at),
        }
        if admission_windows is True:
            pool['admissionWindows'] = [
                {'windowMinutes': 1440, 'userReservePercent': 30, 'taskBufferPercent': 15},
                {'windowMinutes': 10080, 'userReservePercent': 30, 'taskBufferPercent': 5},
            ]
        elif admission_windows is not None:
            pool['admissionWindows'] = admission_windows
        pool.update(overrides)
        return pool

    def _multi_pool_snapshot(self, *numbers, selected='devin', at=NOW,
                             devin_pool=None, codex_pool=None):
        data = queue(*numbers, at=at)
        routing = data['quotaDecision']
        codex_snapshot = codex_pool if codex_pool is not None else {
            **routing['poolSnapshots']['pool'],
            'poolId': 'codex_primary',
            'admissionWindows': [
                {'windowMinutes': 300, 'userReservePercent': 30, 'taskBufferPercent': 15},
                {'windowMinutes': 10080, 'userReservePercent': 30, 'taskBufferPercent': 5},
            ],
        }
        devin_snapshot = devin_pool if devin_pool is not None else self._devin_pool(at=at)
        routing['poolSnapshots'] = {
            'codex_primary': codex_snapshot,
            'devin_code_plan': devin_snapshot,
        }
        routing['rankedCandidates'] = [
            {'candidateId': 'devin:default', 'agent': 'devin', 'profile': 'default',
             'modelId': 'swe-1.5', 'poolId': 'devin_code_plan', 'eligible': True,
             'skipReasons': []},
            {'candidateId': 'codex:default', 'agent': 'codex', 'profile': 'default',
             'modelId': 'gpt-5.4', 'poolId': 'codex_primary', 'eligible': True,
             'skipReasons': []},
        ]
        routing['selectedCandidateId'] = ('devin:default' if selected == 'devin'
                                          else 'codex:default')
        return data

    def terminal_attempt(self, number, *, allow_auto_retry=True, launched=True,
                         retry_evidence=None):
        """A Cancelled(exited) attempt on its own task key, fully settled."""
        store = self.store()
        repo = self.grant['repo']
        identity = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, identity, number)
        attempt = 'attempt-%d' % (len(store.attempts()) + 1)
        request = dict(repo=repo, providerIdentity=identity,
                       runtimeId='runtime-test', issue=number, poolId='pool',
                       attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=number,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        if launched:
            store.record_launch(attempt, {
                'status': 'started',
                'worktree': {'id': 'wt-%s' % attempt,
                             'agentTerminalHandle': 'term-%s' % attempt}})
        store.settle(attempt, 'Unconfirmed', reason='lost_receipt')
        store.settle(attempt, 'Reconciling')
        evidence = {'proof': 'audit'}
        if retry_evidence:
            evidence.update(retry_evidence)
        store.settle(attempt, 'Cancelled', reason='operator_cancel',
                     evidence=evidence, termination='exited',
                     allow_auto_retry=allow_auto_retry)
        return attempt

    def gate_key(self, number):
        return scheduler.task_key_for(self.grant['repo'],
                                      self.grant['provider_identity'], number)

    def failed_attempt(self, number, *, retry_evidence=None, launched=True,
                       runtime_id='runtime-test'):
        """A Failed attempt on its own task key, settled without retry rights."""
        store = self.store()
        repo = self.grant['repo']
        identity = self.grant['provider_identity']
        key = scheduler.task_key_for(repo, identity, number)
        attempt = 'attempt-%d' % (len(store.attempts()) + 1)
        request = dict(repo=repo, providerIdentity=identity,
                       runtimeId=runtime_id, issue=number, poolId='pool',
                       attemptId=attempt)
        store.reserve(attempt_id=attempt, request=request, issue=number,
                      task_key=key, pool_id='pool')
        store.start(attempt)
        if launched:
            store.record_launch(attempt, {
                'status': 'started',
                'worktree': {'id': 'wt-%s' % attempt,
                             'agentTerminalHandle': 'term-%s' % attempt}})
        store.settle(attempt, 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        store.settle(attempt, 'Failed', reason='development_failed')
        if retry_evidence:
            store.record_retry_evidence(attempt, **retry_evidence)
        return attempt, key

    def renew_authorization(self, store):
        auth = store.authorization()
        return store.renew_authorization(
            previous_auth_id=auth['authId'], repo=auth['repo'],
            provider_identity=auth['providerIdentity'],
            runtime_id=auth['runtimeId'], deadline_at=auth['deadlineAt'],
            max_starts=auth['maxStarts'], launch_mode=auth['launchMode'],
            write_scope=auth['writeScope'], budget=auth['budget'],
            scope=auth['scope'], at=self.at)

    def retry_request(self, number, attempt_id):
        return dict(repo=self.grant['repo'],
                    providerIdentity=self.grant['provider_identity'],
                    runtimeId='runtime-test', issue=number, poolId='pool',
                    attemptId=attempt_id)

    @staticmethod
    def _issue_refusing_prepare(allowed):
        """A prepare-stage refusal for every issue outside ``allowed``."""
        def prepare(request, _authorization, _recommended):
            if request.get('issue') not in allowed:
                raise scheduler.SchedulerError('already_bound')
            return None
        return prepare

    def _fresh_store(self, name, data):
        store = scheduler.open_store(self.root / name, clock=lambda: self.at)
        store.authorize(**self.grant)
        return store

