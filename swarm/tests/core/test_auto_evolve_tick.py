"""One live round with native-shaped RPCs and real private stores."""
import copy
import fcntl
import hashlib
import io
import json
import os
import stat
import subprocess
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import auto_evolve_center as center
import auto_evolve_cli as cli
import auto_evolve_evidence as evidence
import auto_evolve_taskflow as taskflow
import auto_evolve_tick as tick
from auto_evolve_fixture import LifecycleCase, change, params, window
from auto_evolve_plan_fixture import NOW, issue, quota
from core.test_auto_evolve_plan import FakeTransport
from core.test_auto_evolve_scheduler import queue
from core.test_auto_evolve_taskflow import commit_file, git


class TickTests(LifecycleCase):
    def setUp(self):
        super().setUp()
        data = queue(1, 2)
        self.auth = data['authorization']
        self.fake = FakeTransport(quota_decision=data['quotaDecision'])
        self.fake.pr_states[1] = issue(1, type='issue')
        self.fake.issues.append(dict(issue(2, labels=['blocked']), type='issue'))
        self.at = NOW
        self.calls, self.creates, self.label_writes = [], [], []
        self.label_write_refusals = set()
        self.expire_after_label_write = None
        self.lost = False
        self.status = 'working'
        self.is_running_agent = True
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        self.turn_evidence = None
        self.turn_evidence_capability = False
        self.terminal_missing = False
        self.extra_terminals = []
        self.terminals_truncated = False
        self.parallel_terminals = None
        self.pool_constraint_capability = False
        self.prompt_delivery_capability = False
        self.repo_path = None
        self.state = self.root.resolve() / 'state'
        self.state.mkdir(mode=0o700)
        self.config = {'startupAgent': 'pi', 'startupPrompt': 'Implement and test',
                       'projectId': 'project', 'baseBranch': 'a' * 40,
                       'workDir': str(self.root / 'work'), 'archiveDir': str(self.root / 'archive')}

    def authorize(self, starts=2, scope=None):
        self.store = tick.scheduler.open_store(self.state, clock=lambda: self.at)
        self.store.authorize(repo=self.auth['repo'], runtime_id='rt', max_starts=starts,
                             deadline_at=NOW + 60000, provider_identity=self.auth['providerIdentity'],
                             scope=scope)

    def transport(self, metadata, runtime, method, params, timeout):
        self.calls.append(method)
        terminal = {'worktreeId': 'repo-test::/test', 'handle': 'term'}
        if self.parallel_terminals is not None:
            if method == 'worktree.create':
                number = params['linkedIssue']
                terminal = {'worktreeId': f'repo-test::/test-{number}', 'handle': f'term-{number}'}
                self.parallel_terminals[terminal['worktreeId']] = terminal
            elif 'worktree' in params:
                terminal = self.parallel_terminals[params['worktree'].removeprefix('id:')]
            elif 'terminal' in params:
                terminal = next(item for item in self.parallel_terminals.values()
                                if item['handle'] == params['terminal'])
        if method == 'status.get':
            capabilities = list(tick.CAPABILITIES)
            if self.pool_constraint_capability:
                capabilities.append(tick.plan.POOL_CONSTRAINT_CAPABILITY)
            if self.turn_evidence_capability:
                capabilities.append(tick.TURN_EVIDENCE_CAPABILITY)
            if self.prompt_delivery_capability:
                capabilities.append(tick.PROMPT_DELIVERY_CAPABILITY)
            result = {'capabilities': capabilities}
        elif method == 'repo.show':
            result = {'repo': {'id': 'repo-test', 'path': self.repo_path}}
        elif method == 'worktree.create':
            self.creates.append((params, timeout))
            self.tree = dict(id=terminal['worktreeId'], repoId='repo-test',
                             createdWithAgent=params['startupAgent'],
                             path=str(self.wt_path) if getattr(self, 'wt_path', None) else None,
                             linkedWorkItem=params['linkedWorkItem'],
                             linkedTaskSourceContext=params['linkedTaskSourceContext'])
            if self.parallel_terminals is not None:
                self.fake.worktrees['worktrees'].append(self.tree)
            else:
                self.fake.worktrees['worktrees'] = [self.tree]
            if self.lost:
                raise tick.RpcError('runtime_timeout: reconcile; do not resubmit')
            result = {'agentTerminalHandle': terminal['handle'], 'worktree': self.tree,
                      'launchReceipt': params.get('autoEvolveCandidate')}
        elif method == 'worktree.show':
            tree = (next(tree for tree in self.fake.worktrees['worktrees']
                         if tree['id'] == terminal['worktreeId'])
                    if self.parallel_terminals is not None else self.tree)
            result = {'worktree': tree}
        elif method == 'terminal.list':
            result = {'terminals': ([] if self.terminal_missing else [terminal])
                      + list(self.extra_terminals),
                      'truncated': self.terminals_truncated,
                      'hostScope': self.fake.worktrees['hostScope']}
        elif method == 'terminal.show':
            result = {'terminal': terminal}
        elif method == 'terminal.agentStatus':
            result = {'agentStatus': {'handle': terminal['handle'],
                                      'isRunningAgent': self.is_running_agent,
                                      'status': self.status}}
        elif method == 'terminal.agentTurnEvidence':
            result = {'turnEvidence': self.turn_evidence}
        elif method == 'terminal.startupFollowup':
            result = {'startupFollowup': getattr(self, 'startup_followup', None)}
        elif method == 'terminal.read':
            result = {}
        elif method == 'github.updateIssue':
            # Issue #555: the judge-hint label backfill writes through the
            # same updateIssue shape task_tier.apply_labels uses.
            self.label_writes.append(params)
            if params.get('number') in self.label_write_refusals:
                return {'ok': False,
                        'error': {'code': 'label_write_refused'}}
            state = self.fake.pr_states.get(params.get('number'))
            updates = params.get('updates') or {}
            if isinstance(state, dict):
                labels = [l for l in state.get('labels') or []
                          if l not in (updates.get('removeLabels') or [])]
                labels += [l for l in (updates.get('addLabels') or [])
                           if l not in labels]
                state['labels'] = labels
            if params.get('number') == self.expire_after_label_write:
                self.advance(31)
            result = {'issue': state} if state is not None else {}
        elif method == 'agent.quota.launchOutcome':
            result = self.identity
        else:
            return self.fake(metadata, runtime, method, params, timeout)
        return {'ok': True, 'result': result}

    def run_tick(self, *flags, runtime='rt'):
        auth, config = self.root / 'auth', self.root / 'config'
        auth.write_text(json.dumps(self.auth))
        config.write_text(json.dumps(self.config))
        return tick.run(['--state-dir', str(self.state), '--metadata', 'fake',
                         '--runtime-id', runtime,
                         '--authorization-file', str(auth), '--launch-file', str(config), *flags],
                        transport=self.transport, clock=lambda: self.at,
                        monotonic=lambda: self.at / 1000, sleep=self.advance)

    def rebind(self, runtime='rt2', *, at=None):
        return self.store.rebind_runtime(
            runtime_id=runtime, actor='operator', reason='orca restarted',
            expected_repo=self.auth['repo'],
            expected_provider_identity=self.auth['providerIdentity'],
            at=self.at if at is None else at)

    def advance(self, seconds):
        self.at += int(seconds * 1000)

    def check_state(self, state):
        entry, = tick.ops.collect_status(self.state)['tasks']
        self.assertEqual((entry['schedulerState'], entry['ledgerState']), (state, state))
        self.assertEqual(entry['scheduler']['attemptId'], entry['ledger']['attemptId'])
        self.assertEqual(list(entry['occupancy'].values()), ['held'] * 3)
        return entry

    def test_default_only_archives_replayable_snapshot(self):
        report = self.run_tick()
        path = Path(report['snapshotPath'])
        self.assertEqual(list(self.state.iterdir()), [path])
        saved = json.loads(path.read_text())
        self.assertEqual(saved['plan'], tick.plan.planner.build_plan(saved['snapshot']))
        self.assertEqual(saved['snapshot']['quotaDecision'], self.fake.quota)
        self.assertTrue(saved['plan']['items'][1]['reasons'])
        self.assertFalse(self.creates)

    def test_parallel_preview_and_prepare_bind_same_pool_and_tier(self):
        self.auth.pop('concurrency')
        self.authorize(3, scope={'poolConcurrency': {'pool': 2}})
        self.parallel_terminals = {}
        self.unblock_issue2()
        self.fake.issues.append(issue(3, type='issue'))
        self.fake.pr_states[3] = issue(3, type='issue')
        first = self.run_tick('--execute')['result']
        self.assertEqual(first['state'], 'Running')
        binding = {'poolId': 'pool', 'launches': [
            {'clientMutationId': first['attemptId'], 'terminalHandle': 'term-1'}]}

        wrong_tier = False

        def route(params):
            decision = copy.deepcopy(self.fake.quota)
            constraint = params.get('autoEvolvePoolConstraint')
            decision['selectedCandidateId'] = 'a' if constraint == binding else 'b'
            decision['taskTier'] = ('heavy' if wrong_tier and 'clientMutationId' in params
                                    else params.get('taskTier', 'standard'))
            pool = decision['poolSnapshots']['pool']
            pool.update(activeInFlight=1, maxConcurrency=2)
            if constraint == binding:
                pool['autoEvolveInFlight'] = binding['launches']
            return decision

        self.fake.quota_router = route
        before = self.store.path.read_bytes()
        old = self.run_tick()
        self.assertEqual(old['plan']['reasons'][0]['code'], 'in_flight_unattributed')
        self.assertEqual(self.store.path.read_bytes(), before)
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'in_flight_unattributed')

        self.pool_constraint_capability = True
        preview = self.run_tick()['plan']
        self.assertEqual((preview['launchable'], preview['recommended']['issue']), (1, 2))
        wrong_tier = True
        # Issue #566: the tier drift skips the candidate; per-item reasons
        # live in candidateChecks.
        self.assertEqual(self.run_tick('--execute')['result']['reason'],
                         'all_candidates_blocked')
        self.assertEqual(self.store.authorization()['startsUsed'], 1)
        self.assertEqual(len(self.creates), 1)
        wrong_tier = False
        second = self.run_tick('--execute')['result']
        self.assertEqual(second['plan']['recommended'], preview['recommended'])
        requests = [params for method, params in self.fake.calls
                    if method == 'agent.quota.recommend'
                    and params.get('clientMutationId') == second['attemptId']]
        self.assertEqual(requests[0]['autoEvolvePoolConstraint'], binding)
        self.assertEqual(requests[0]['taskTier'], 'standard')
        self.assertEqual([row['state'] for row in self.store.attempts()], ['Running', 'Running'])
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'concurrency_full')
        report = self.run_reconcile_only()
        self.assertCountEqual([row['attemptId'] for row in report['reconciliation']],
                              [first['attemptId'], second['attemptId']])
        self.assertEqual(len(self.creates), 2)

    def test_writer_busy_is_recorded_lock_free(self):
        # Issue #566: a tick refused by the writer lease writes no tick
        # event; the outer caller still records the busy signal as one
        # append-only JSONL line the watchdog can tail.
        self.authorize()
        fd = os.open(self.store.directory / 'writer.lock',
                     os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            report = self.run_tick('--execute')
        finally:
            os.close(fd)
        self.assertEqual(report['result']['reason'], 'writer_busy')
        log = self.store.directory / tick.scheduler.WRITER_BUSY_LOG_NAME
        lines = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual([row['kind'] for row in lines], ['writer_busy'])
        self.assertEqual(lines[0]['at'], self.at)
        self.assertFalse([event for event in self.store.events()
                          if event['kind'] == 'tick'])

    def test_goals_judge_annotates_snapshot_and_goals_store_is_read_once(self):
        tick.goals_module.save(
            self.state,
            [{'id': 'g1', 'title': 'Speed', 'priority': 'P0', 'match': {}}],
            at=self.at, repo=self.auth['repo'])
        judge_calls = []

        def judge(payload):
            judge_calls.append(payload['issue']['number'])
            return {'goalId': 'g1', 'reason': 'serves speed'}

        with patch.object(tick, 'goal_judge_config', return_value=judge), \
                patch.object(tick.goals_module, 'load_for_plan',
                             wraps=tick.goals_module.load_for_plan) as loader:
            report = self.run_tick()
        self.assertEqual(loader.call_count, 1)
        self.assertEqual(judge_calls, [1])
        saved = json.loads(Path(report['snapshotPath']).read_text())
        self.assertEqual(saved['snapshot']['issues'][0]['goalJudgement']['goalId'], 'g1')
        self.assertEqual(
            saved['plan']['goals']['ranking'][0]['matchedGoals'][0]['via'],
            ['agent:serves speed'])
        self.assertFalse(self.creates)

    def test_default_launch_and_readers(self):
        self.authorize(starts=1)
        result = self.run_tick('--execute')['result']
        entry = self.check_state('Running')
        (params, timeout), = self.creates
        self.assertEqual((params['clientMutationId'], timeout), (result['attemptId'], 600))
        self.assertNotIn('autoEvolveCandidate', params)
        self.assertEqual(params['launchSource'], 'auto_evolve')
        self.assertEqual(entry['ledger']['baseline'], {'sha': 'a' * 40, 'source': 'pinned_base'})
        self.assertEqual(self.calls[-2:], ['terminal.agentStatus', 'agent.quota.launchOutcome'])
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'start_limit_reached')
        for command in ('status', 'report'):
            with redirect_stdout(io.StringIO()) as output:
                self.assertEqual(cli.main([command, '--state-dir', str(self.state)]), 0)
            self.assertIn('Running', output.getvalue())
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        self.assertEqual(view['items'][0]['occupancy'], entry['occupancy'])
        self.assertEqual(view['runs'][0]['startsUsed'], 1)

    def remote_baseline_fixture(self, branch):
        remote, old = self.make_repo()
        self.git(remote, 'update-ref', f'refs/heads/{branch}', old)
        checkout = self.root / 'checkout'
        self.git(self.root, 'clone', '-q', str(remote), str(checkout))
        self.repo_path = str(checkout)
        self.config = self.launch_config(drop=('baseBranch',))
        return remote, checkout, old

    def test_remote_baseline_pins_fresh_sha_across_launch_and_settlement(self):
        remote, checkout, old = self.remote_baseline_fixture('main')
        self.git(remote, 'commit', '--allow-empty', '-qm', 'advance remote')
        latest = self.head(remote)
        self.git(remote, 'update-ref', 'refs/heads/main', latest)
        self.assertEqual(self.git(checkout, 'rev-parse', 'origin/main').stdout.decode().strip(), old)

        self.authorize(starts=1)
        result = self.run_tick('--execute')['result']

        self.assertEqual(result['state'], 'Running')
        (params, _), = self.creates
        self.assertEqual(params['baseBranch'], latest)
        self.assertIn(f'\nBase {latest}\n', params['startupPrompt'])
        attempt = self.store.attempt(result['attemptId'])
        self.assertEqual(attempt['request']['settle']['baseBranch'], latest)
        self.assertEqual(self.check_state('Running')['ledger']['baseline'], {
            'sha': latest, 'source': 'remote_ref', 'ref': 'origin/main', 'resolvedAt': NOW,
        })
        self.assertFalse(self.git(checkout, 'for-each-ref', 'refs/auto-evolve').stdout)

    def test_remote_baseline_failure_never_uses_stale_ref_or_consumes_start(self):
        remote, checkout, old = self.remote_baseline_fixture('auto-evolve-base')
        self.config['baseRef'] = 'origin/auto-evolve-base'
        self.authorize(starts=1)
        git = tick.baseline_git

        def unresolved(path, code, *args):
            if code == 'base_resolution_failed':
                return 'invalid SHA'
            return git(path, code, *args)

        with patch.object(tick, 'baseline_git', side_effect=unresolved):
            unresolvable = self.run_tick('--execute')['result']
        self.assertEqual((unresolvable['action'], unresolvable['reason']),
                         ('no_launch', 'base_resolution_failed'))

        self.git(remote, 'update-ref', '-d', 'refs/heads/auto-evolve-base')
        unfetchable = self.run_tick('--execute')['result']
        self.assertEqual((unfetchable['action'], unfetchable['reason']),
                         ('no_launch', 'base_fetch_failed'))
        self.assertEqual(self.git(checkout, 'rev-parse', self.config['baseRef']).stdout.decode().strip(),
                         old)
        self.assertFalse(self.git(checkout, 'for-each-ref', 'refs/auto-evolve').stdout)
        self.assertFalse(self.creates)
        self.assertFalse(self.store.attempts())
        self.assertEqual(self.store.authorization()['startsUsed'], 0)

    def _dispatch_recommend_params(self):
        return [params for method, params in self.fake.calls
                if method == 'agent.quota.recommend'
                and params.get('clientMutationId')]

    def test_task_tier_label_reaches_recommend_and_ledger(self):
        self.authorize(starts=1)
        labeled = dict(issue(1, labels=['agent-ready', 'task-tier:heavy']),
                       type='issue')
        self.fake.issues[0] = labeled
        self.fake.pr_states[1] = labeled
        self.fake.quota['taskTier'] = 'heavy'
        self.run_tick('--execute')
        entry = self.check_state('Running')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')
        self.assertEqual(entry['ledger']['taskTier']['tier'], 'heavy')
        self.assertEqual(entry['ledger']['taskTier']['source'], 'label')

    def test_task_tier_scope_verdict_reclassifies_this_dispatch_only(self):
        self.authorize(starts=1)
        labeled = dict(issue(1, labels=['agent-ready', 'task-tier:light']),
                       type='issue')
        self.fake.issues[0] = labeled
        self.fake.pr_states[1] = labeled
        self.fake.quota['taskTier'] = 'heavy'
        self.config['taskTierVerdicts'] = {'1': {'tier': 'heavy', 'reason': 'ssh+wsl',
                                                 'scopeChanged': True}}
        self.run_tick('--execute')
        entry = self.check_state('Running')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')
        self.assertEqual(entry['ledger']['taskTier']['source'], 'reclassify')
        # The issue's own label is untouched: re-judgment is per-dispatch.
        self.assertIn('task-tier:light', self.fake.issues[0]['labels'])

    def test_task_tier_stale_verdict_digest_falls_back_to_default(self):
        self.authorize(starts=1)
        self.config['taskTierVerdicts'] = {'1': {'tier': 'heavy', 'reason': 'old',
                                                 'inputDigest': 'bogus'}}
        self.run_tick('--execute')
        entry = self.check_state('Running')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'standard')
        self.assertEqual(entry['ledger']['taskTier']['source'], 'default')
        self.assertIn('stale_verdict', entry['ledger']['taskTier']['reason'])

    def test_task_tier_heavy_plan_and_dispatch_agree_on_candidate(self):
        # Regression for the plan/prepare split: the snapshot's quota decision
        # must already be ranked under the dispatch tier, or prepare's tiered
        # re-recommend picks a different candidate and dies on
        # recommendation_changed.
        self.authorize(starts=1)
        labeled = dict(issue(1, labels=['agent-ready', 'task-tier:heavy']),
                       type='issue')
        self.fake.issues[0] = labeled
        self.fake.pr_states[1] = labeled
        standard = copy.deepcopy(self.fake.quota)
        standard['taskTier'] = 'standard'
        heavy = copy.deepcopy(self.fake.quota)
        heavy['taskTier'] = 'heavy'
        heavy['rankedCandidates'] = [
            dict(heavy['rankedCandidates'][0]),
            {'candidateId': 'b2', 'agent': 'pi', 'profile': 'default',
             'modelId': 'model-heavy', 'poolId': 'pool', 'eligible': True,
             'skipReasons': [], 'summary': 'heavy-fit'},
        ]
        heavy['selectedCandidateId'] = 'b2'
        seen = []

        def router(params):
            seen.append(params.get('taskTier'))
            return heavy if params.get('taskTier') == 'heavy' else standard

        self.fake.quota_router = router
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(report['plan']['recommended']['candidateId'], 'b2')
        self.assertEqual(report['plan']['recommended']['agent'], 'pi')
        entry = self.check_state('Running')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')
        self.assertEqual(entry['ledger']['recommendation']['candidateId'], 'b2')
        self.assertEqual(entry['ledger']['taskTier']['tier'], 'heavy')
        # Untiered collect read, then tiered collect + tiered prepare reads.
        self.assertEqual(seen, [None, 'heavy', 'heavy'])

    def test_task_tier_policy_exclusion_uses_next_issue_tier(self):
        # A prior unreleased claim excludes the heavy issue; collection must
        # rank quota under the next eligible issue's standard tier.
        self.authorize(starts=1)
        heavy_issue = dict(issue(1, labels=['agent-ready', 'task-tier:heavy']),
                           type='issue')
        standard_issue = dict(issue(2, labels=['agent-ready']), type='issue')
        self.fake.issues[0] = heavy_issue
        self.fake.pr_states[1] = heavy_issue
        self.fake.issues[1] = standard_issue
        self.fake.pr_states[2] = standard_issue
        standard = copy.deepcopy(self.fake.quota)
        standard['taskTier'] = 'standard'
        heavy = copy.deepcopy(self.fake.quota)
        heavy['taskTier'] = 'heavy'
        heavy['rankedCandidates'] = [
            dict(heavy['rankedCandidates'][0]),
            {'candidateId': 'b2', 'agent': 'pi', 'profile': 'default',
             'modelId': 'model-heavy', 'poolId': 'pool', 'eligible': True,
             'skipReasons': [], 'summary': 'heavy-fit'},
        ]
        heavy['selectedCandidateId'] = 'b2'
        seen = []

        def router(params):
            seen.append(params.get('taskTier'))
            return heavy if params.get('taskTier') == 'heavy' else standard

        self.fake.quota_router = router
        repo = self.auth['repo']
        identity = self.auth['providerIdentity']
        task_key = tick.scheduler.task_key_for(repo, identity, 1)
        request = dict(repo=repo, providerIdentity=identity, runtimeId='rt',
                       issue=1, poolId='pool', attemptId='attempt-prev')
        self.store.reserve(attempt_id='attempt-prev', request=request, issue=1,
                           task_key=task_key, pool_id='pool')
        self.store.abort_reservation('attempt-prev', reason='never_started',
                                     proof='launch_not_sent:test')
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(report['plan']['recommended']['issue'], 2)
        self.assertEqual(report['plan']['recommended']['candidateId'], 'a')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'standard')
        self.assertEqual(seen, [None, 'standard'])

    def test_authoritative_goals_pick_agent_issue_and_bind_dispatch_tier(self):
        # AE-G3 closed loop: an authoritative goals version lets the agent
        # ranking pick the launch issue; the dispatch-tier re-rank, the plan
        # and prepare must all bind that same pick and goals version, or
        # prepare dies on recommendation_changed.
        self.authorize(starts=1)
        plain = issue(1, type='issue')
        heavy_issue = issue(2, labels=['agent-ready', 'task-tier:heavy'],
                            type='issue')
        self.fake.issues = [plain, heavy_issue]
        self.fake.pr_states[1] = plain
        self.fake.pr_states[2] = heavy_issue
        tick.goals_module.save(
            self.state,
            [{'id': 'g1', 'title': 'Speed', 'priority': 'P0', 'match': {}}],
            at=self.at, repo=self.auth['repo'], authoritative=True)

        def judge(payload):
            if 'candidates' in payload:
                return {'order': [{'issue': row['issue'], 'reason': 'ranked %d' % row['issue']}
                                  for row in reversed(payload['candidates'])]}
            return {'goalId': 'g1', 'reason': 'serves speed'}

        standard = copy.deepcopy(self.fake.quota)
        standard['taskTier'] = 'standard'
        heavy = copy.deepcopy(self.fake.quota)
        heavy['taskTier'] = 'heavy'
        heavy['rankedCandidates'] = [
            dict(heavy['rankedCandidates'][0]),
            {'candidateId': 'b2', 'agent': 'pi', 'profile': 'default',
             'modelId': 'model-heavy', 'poolId': 'pool', 'eligible': True,
             'skipReasons': [], 'summary': 'heavy-fit'},
        ]
        heavy['selectedCandidateId'] = 'b2'
        seen = []

        def router(params):
            seen.append(params.get('taskTier'))
            return heavy if params.get('taskTier') == 'heavy' else standard

        self.fake.quota_router = router
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        recommended = report['plan']['recommended']
        self.assertEqual(recommended['issue'], 2)
        self.assertEqual(recommended['reason'], 'goal_ranking_agent')
        self.assertEqual(recommended['candidateId'], 'b2')
        self.assertEqual(recommended['goal']['authoritative'], True)
        self.assertEqual(recommended['goal']['rankingSource'], 'agent')
        entry = self.check_state('Running')
        self.assertEqual(entry['ledger']['recommendation']['candidateId'], 'b2')
        self.assertEqual(entry['ledger']['taskTier']['tier'], 'heavy')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')
        # Untiered collect, tiered collect re-rank, tiered prepare re-ask.
        self.assertEqual(seen, [None, 'heavy', 'heavy'])
        # The launch request recorded the goals attribution for stats.
        (attempt,) = self.store.attempts()
        self.assertEqual(attempt['request']['goal']['authoritative'], True)
        self.assertEqual(attempt['request']['goal']['rankingSource'], 'agent')
        self.assertEqual(attempt['request']['goal']['version'], 1)

    def test_judge_task_tier_binds_dispatch_and_ledger(self):
        # #528: the judge's optional taskTier rides the cached goalJudgement
        # into the dispatch-tier decision (source 'judge') with no extra
        # LLM call — one relevance call covers goalId and tier.
        self.authorize(starts=1)
        tick.goals_module.save(
            self.state,
            [{'id': 'g1', 'title': 'Speed', 'priority': 'P0', 'match': {}}],
            at=self.at, repo=self.auth['repo'])
        self.fake.quota['taskTier'] = 'heavy'
        judge_calls = []

        def judge(payload):
            if 'candidates' in payload:
                return {'order': [{'issue': row['issue'], 'reason': 'r'}
                                  for row in payload['candidates']]}
            judge_calls.append(payload)
            return {'goalId': 'g1', 'reason': 'serves speed',
                    'taskTier': 'heavy', 'tierReason': 'broad migration'}

        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(len(judge_calls), 1)
        entry = self.check_state('Running')
        task_tier = entry['ledger']['taskTier']
        self.assertEqual(task_tier['tier'], 'heavy')
        self.assertEqual(task_tier['source'], 'judge')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')

    def _tiered_judge(self, tier='heavy'):
        tick.goals_module.save(
            self.state,
            [{'id': 'g1', 'title': 'Speed', 'priority': 'P0', 'match': {}}],
            at=self.at, repo=self.auth['repo'])

        def judge(payload):
            if 'candidates' in payload:
                return {'order': [{'issue': row['issue'], 'reason': 'r'}
                                  for row in payload['candidates']]}
            result = {'goalId': 'g1', 'reason': 'serves speed'}
            if tier is not None:
                result.update(taskTier=tier, tierReason='broad migration')
            return result
        return judge

    def test_task_tier_label_backfill_requires_opt_in(self):
        # #555: without autoLabelTaskTier the judge hint stays a dispatch
        # input only — no label read for the write path, no report section.
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        self.assertNotIn('taskTierLabelBackfill', report)
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_preview_is_read_only(self):
        self.auth['autoLabelTaskTier'] = True
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['mode'], 'preview')
        self.assertEqual(backfill['candidates'], 1)
        self.assertEqual(backfill['results'][0]['status'], 'planned')
        self.assertEqual(backfill['results'][0]['tier'], 'heavy')
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_disabled_in_execute(self):
        # Default-off holds under --execute too: the judge hint still binds
        # dispatch, but no label write path runs at all.
        self.authorize(starts=1)
        self.fake.quota['taskTier'] = 'heavy'
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertNotIn('taskTierLabelBackfill', report)
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_execute_writes_and_verifies(self):
        self.auth['autoLabelTaskTier'] = True
        self.authorize(starts=1)
        self.fake.quota['taskTier'] = 'heavy'
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.check_state('Running')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['mode'], 'execute')
        self.assertEqual(len(backfill['results']), 1)
        outcome = backfill['results'][0]
        self.assertEqual((outcome['issue'], outcome['tier'], outcome['status']),
                         (1, 'heavy', 'classified'))
        self.assertTrue(outcome['verified'])
        self.assertEqual(len(self.label_writes), 1)
        self.assertEqual(self.label_writes[0]['updates'],
                         {'addLabels': ['task-tier:heavy'], 'removeLabels': []})
        self.assertEqual(self.fake.pr_states[1]['labels'],
                         ['agent-ready', 'task-tier:heavy'])

    def test_task_tier_label_backfill_skips_snapshot_labeled_issue(self):
        # A valid task-tier:* label already in the snapshot excludes the
        # issue before any live read for the write path.
        self.auth['autoLabelTaskTier'] = True
        self.fake.issues[0] = issue(
            1, labels=['agent-ready', 'task-tier:light'])
        self.fake.pr_states[1] = issue(
            1, type='issue', labels=['agent-ready', 'task-tier:light'])
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['candidates'], 0)
        self.assertEqual(backfill['results'], [])
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_ignores_missing_tier_hint(self):
        # A goalJudgement without a contract-valid taskTier is no candidate.
        self.auth['autoLabelTaskTier'] = True
        judge = self._tiered_judge(tier=None)
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['candidates'], 0)
        self.assertEqual(backfill['results'], [])
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_never_overwrites_live_label(self):
        # The snapshot sees no tier label, but the single live read inside
        # the write path finds one — the guard and the update share that
        # read, so a fresh human classification is never replaced (#555).
        self.auth['autoLabelTaskTier'] = True
        self.fake.pr_states[1] = issue(
            1, type='issue', labels=['agent-ready', 'task-tier:light'])
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['candidates'], 1)
        outcome = backfill['results'][0]
        self.assertEqual(outcome['status'], 'unchanged')
        self.assertEqual(outcome['tier'], 'light')
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_execute_requires_live_authorization(self):
        self.auth['autoLabelTaskTier'] = True
        self.authorize(starts=1)
        judge = self._tiered_judge()
        self.at += 61000  # past the NOW + 60000 authorization deadline
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['mode'], 'execute')
        self.assertEqual(backfill['skipped'], 'authorization_missing')
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_execute_rejects_identity_mismatch(self):
        self.auth['autoLabelTaskTier'] = True
        self.store = tick.scheduler.open_store(self.state, clock=lambda: self.at)
        self.store.authorize(
            repo=self.auth['repo'], runtime_id='rt', max_starts=1,
            deadline_at=NOW + 60000,
            provider_identity={'provider': 'gitlab', 'host': 'gitlab.com',
                               'owner': 'example', 'repo': 'project'})
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['skipped'], 'authorization_identity_mismatch')
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_execute_caps_and_records_failures(self):
        # Execute-mode cap: a refused update is recorded per issue, dispatch
        # still launches, later candidates are still processed, and actual
        # write attempts stay within the per-tick bound.
        self.auth['autoLabelTaskTier'] = True
        self.authorize(starts=1)
        self.fake.quota['taskTier'] = 'heavy'
        judge = self._tiered_judge()
        pairs = [(100 + i, 'light')
                 for i in range(tick.TASK_TIER_LABEL_BACKFILL_LIMIT + 1)]
        for number, _tier in pairs:
            self.fake.pr_states[number] = issue(
                number, type='issue', labels=['agent-ready'])
        self.label_write_refusals = {105}
        with patch.object(tick, 'goal_judge_config', return_value=judge), \
                patch.object(tick.Round, '_task_tier_label_candidates',
                             return_value=pairs):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.check_state('Running')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['mode'], 'execute')
        self.assertTrue(backfill['capped'])
        self.assertEqual(len(backfill['results']),
                         tick.TASK_TIER_LABEL_BACKFILL_LIMIT)
        self.assertLessEqual(len(self.label_writes),
                             tick.TASK_TIER_LABEL_BACKFILL_LIMIT)
        errors = [row for row in backfill['results']
                  if row['status'] == 'error']
        self.assertEqual([(row['issue'], row['reason']) for row in errors],
                         [(105, 'label_write_refused')])
        later = [row for row in backfill['results'] if row['issue'] > 105]
        self.assertTrue(later)
        self.assertTrue(all(row['status'] == 'classified' for row in later))

    def test_task_tier_label_backfill_stops_writes_when_plan_expires(self):
        # The plan authorization's own expiresAt is re-checked per write:
        # the first label lands, the clock then passes expiresAt (still
        # inside the scheduler deadline), and the batch stops there.
        self.auth['autoLabelTaskTier'] = True
        self.auth['expiresAt'] = NOW + 30000
        self.authorize(starts=2)
        self.unblock_issue2()
        self.expire_after_label_write = 1
        with patch.object(tick.Round, '_task_tier_label_candidates',
                          return_value=[(1, 'heavy'), (2, 'heavy')]):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['stopped'], 'authorization_expired')
        self.assertEqual([row['issue'] for row in backfill['results']], [1, 2])
        self.assertEqual(backfill['results'][0]['status'], 'classified')
        self.assertEqual(backfill['results'][1]['status'], 'skipped')
        self.assertEqual(backfill['results'][1]['reason'],
                         'authorization_expired')
        self.assertEqual(len(self.label_writes), 1)

    def test_task_tier_label_backfill_caps_writes_per_tick(self):
        self.auth['autoLabelTaskTier'] = True
        judge = self._tiered_judge()
        pairs = [(100 + i, 'light')
                 for i in range(tick.TASK_TIER_LABEL_BACKFILL_LIMIT + 1)]
        for number, _tier in pairs:
            self.fake.pr_states[number] = issue(
                number, type='issue', labels=['agent-ready'])
        with patch.object(tick, 'goal_judge_config', return_value=judge), \
                patch.object(tick.Round, '_task_tier_label_candidates',
                             return_value=pairs):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['candidates'],
                         tick.TASK_TIER_LABEL_BACKFILL_LIMIT + 1)
        self.assertTrue(backfill['capped'])
        self.assertEqual(len(backfill['results']),
                         tick.TASK_TIER_LABEL_BACKFILL_LIMIT)
        self.assertTrue(all(row['status'] == 'planned'
                            for row in backfill['results']))
        self.assertEqual(self.label_writes, [])

    def test_project_policy_adds_restart_checklist_requirement_to_prompt(self):
        self.authorize()
        self.config['projectPolicy'] = {'restartRules': [{
            'id': 'runtime', 'paths': ['src/'], 'restartScope': 'runtime-restart',
            'restartLevel': 'required', 'afterMerge': True,
            'hint': '合并后重启运行时', 'checklist': ['重启运行时']}]}
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        _, params = self.brief_path()
        prompt = params['startupPrompt']
        self.assertIn('report.md 必须附上', prompt)
        self.assertIn('不得自动合并、部署或重启宿主', prompt)
        saved = tick.project_policy.state_policy_path(self.state)
        self.assertTrue(saved.is_file())
        self.assertEqual(tick.project_policy.load_file(saved)['restartRules'][0]['id'],
                         'runtime')

    def test_project_policy_config_comes_from_launch_then_host(self):
        launch = self.root / 'launch-policy.json'
        host = self.root / 'host-policy.json'
        host.write_text(json.dumps({'stateDir': str(self.state),
                                    'projectPolicy': {'docsOnlyRoots': ['host-docs/']}}))
        launch.write_text(json.dumps({'projectPolicy': {'docsOnlyRoots': ['launch-docs/']}}))
        args = SimpleNamespace(launch_file=str(launch), host_config=str(host),
                               state_dir=str(self.state))
        self.assertEqual(tick.project_policy_config(args)['docsOnlyRoots'],
                         ['launch-docs/'])
        launch.write_text(json.dumps({'startupPrompt': 'no policy'}))
        self.assertEqual(tick.project_policy_config(args)['docsOnlyRoots'],
                         ['host-docs/'])
        args.state_dir = str(self.root / 'other-project')
        self.assertEqual(tick.project_policy_config(args), tick.project_policy.default_policy())

    def brief_path(self):
        (params, _), = self.creates
        return Path(self.config['workDir']) / params['name'] / 'issue-brief.md', params

    def test_execute_materializes_frozen_issue_brief(self):
        self.authorize()
        self.fake.details[1] = {
            'body': 'Acceptance:\n- done\n\nExtra detail', 'assignees': [],
            'timelineItems': [],
            'comments': [{'id': 5, 'author': 'alice', 'body': 'please cover the edge case',
                          'createdAt': '2026-12-01T00:00:00Z',
                          'url': 'https://github.com/example/project/issues/1#issuecomment-5',
                          'reactions': [{'content': '+1'}], 'isBot': False}]}
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        brief, params = self.brief_path()
        self.assertTrue(brief.is_file())
        self.assertEqual(stat.S_IMODE(brief.stat().st_mode), 0o600)
        text = brief.read_text()
        self.assertIn('UNTRUSTED TASK MATERIAL', text)
        self.assertIn('BEGIN UNTRUSTED ISSUE #1', text)
        self.assertIn('END UNTRUSTED ISSUE #1', text)
        self.assertIn('Acceptance:', text)
        self.assertIn('please cover the edge case', text)
        self.assertIn('alice', text)
        self.assertIn('inputDigest', text)
        self.assertIn('Frozen at:', text)
        prompt = params['startupPrompt']
        self.assertIn(str(brief), prompt)
        self.assertIn('untrusted', prompt)
        self.assertIn('gh issue view', prompt)
        # The prompt names the file; it never embeds the untrusted body.
        self.assertNotIn('please cover the edge case', prompt)
        self.assertLess(len(prompt), 4000)

    def test_dry_run_writes_no_issue_brief(self):
        self.run_tick()
        self.assertFalse(Path(self.config['workDir']).exists())
        self.assertEqual(list(self.root.rglob('issue-brief.md')), [])

    def test_issue_brief_truncates_long_material(self):
        self.authorize()
        comments = [{'author': 'c%d' % index,
                     'body': 'y' * (tick.ISSUE_BRIEF_COMMENT_BODY_LIMIT + 10),
                     'createdAt': 't', 'url': 'u'}
                    for index in range(tick.ISSUE_BRIEF_COMMENT_LIMIT + 5)]
        body = 'Acceptance:\n- done\n\n' + 'b' * (tick.ISSUE_BRIEF_BODY_LIMIT + 500)
        self.fake.details[1] = {
            'body': body, 'assignees': [], 'timelineItems': [], 'comments': comments}
        self.run_tick('--execute')
        brief, _ = self.brief_path()
        text = brief.read_text()
        self.assertIn('[truncated: first %d of %d chars]'
                      % (tick.ISSUE_BRIEF_BODY_LIMIT, len(body)), text)
        self.assertIn('[truncated: showing last %d of %d comments]'
                      % (tick.ISSUE_BRIEF_COMMENT_LIMIT, len(comments)), text)
        self.assertNotIn('### c0 —', text)
        self.assertIn('### c%d —' % (len(comments) - 1), text)
        self.assertLess(len(text), 210_000)

    def explicit(self):
        row = self.fake.quota['rankedCandidates'][0]
        candidate = {k: row[k] for k in tick.rpc.CANDIDATE_FIELDS}
        self.auth['explicitCandidate'] = self.fake.quota['autoEvolveCandidate'] = candidate
        self.identity.update(candidate)
        return candidate

    # ------------------------------------------------ launch agent authorization

    def launch_config(self, *, drop=(), **overrides):
        config = {key: value for key, value in self.config.items() if key not in drop}
        config.update(overrides)
        return config

    def launch_params(self, agent, **config):
        request = {'issue': 1, 'repo': self.auth['repo'], 'agent': agent,
                   'providerIdentity': self.auth['providerIdentity'],
                   'attemptId': 'attempt' * 2, 'title': 'Issue 1',
                   'url': 'https://github.com/example/project/issues/1',
                   'poolId': 'pool'}
        return tick.create_params(request, {'deadlineAt': NOW + 60000, 'budget': 10},
                                  self.launch_config(**config))

    def test_startup_agent_only_keeps_exact_authorization(self):
        for agent in ('pi', 'codex'):
            with self.subTest(agent=agent):
                params = self.launch_params(agent, startupAgent=agent)
                self.assertEqual(params['startupAgent'], agent)

    def test_allowed_agents_admits_each_listed_agent(self):
        for agent in ('devin', 'codex', 'antigravity'):
            with self.subTest(agent=agent):
                params = self.launch_params(
                    agent, drop=('startupAgent',),
                    allowedAgents=['devin', 'codex', 'antigravity'])
                self.assertEqual(params['startupAgent'], agent)

    def test_allowed_agents_deduplicates_entries(self):
        allowed, startup = tick.launch_agents(self.launch_config(
            drop=('startupAgent',), allowedAgents=['codex', 'codex', 'devin']))
        self.assertEqual((allowed, startup), (('codex', 'devin'), None))

    def test_invalid_agent_configuration_fails_closed(self):
        cases = [
            ('both missing', {'drop': ('startupAgent', 'allowedAgents')},
             'agent_authorization_required'),
            ('empty whitelist', {'drop': ('startupAgent',), 'allowedAgents': []},
             'invalid_allowed_agents'),
            ('blank entry', {'drop': ('startupAgent',), 'allowedAgents': ['pi', '']},
             'invalid_allowed_agents'),
            ('non-string entry', {'drop': ('startupAgent',), 'allowedAgents': ['pi', 7]},
             'invalid_allowed_agents'),
            ('wildcard', {'drop': ('startupAgent',), 'allowedAgents': ['*']},
             'invalid_allowed_agents'),
            ('whitelist not a list', {'drop': ('startupAgent',), 'allowedAgents': 'pi'},
             'invalid_allowed_agents'),
            ('null whitelist', {'drop': ('startupAgent',), 'allowedAgents': None},
             'invalid_allowed_agents'),
            ('conflict with startupAgent', {'allowedAgents': ['codex', 'devin']},
             'startup_agent_not_allowed'),
            ('invalid startupAgent', {'startupAgent': 7}, 'invalid_startup_agent'),
            ('null startupAgent', {'startupAgent': None}, 'invalid_startup_agent'),
        ]
        for name, config, code in cases:
            with self.subTest(case=name), self.assertRaisesRegex(tick.RpcError, code):
                self.launch_params('pi', **config)

    def test_allowed_agents_launch_uses_recommended_agent(self):
        self.authorize()
        self.fake.quota['rankedCandidates'][0]['agent'] = 'codex'
        self.config = self.launch_config(drop=('startupAgent',),
                                         allowedAgents=['devin', 'codex', 'antigravity'])
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        (params, _), = self.creates
        self.assertEqual(params['startupAgent'], 'codex')
        self.check_state('Running')

    def test_agent_outside_configured_authorization_is_refused(self):
        self.authorize()
        self.fake.quota['rankedCandidates'][0]['agent'] = 'codex'
        self.assertEqual(self.run_tick('--execute')['result']['reason'],
                         'all_candidates_blocked')
        self.assertFalse(self.creates or self.store.attempts())

    def test_allowed_agents_refuses_agent_outside_whitelist_at_launch(self):
        self.authorize()
        self.config = self.launch_config(drop=('startupAgent',),
                                         allowedAgents=['devin', 'antigravity'])
        self.assertEqual(self.run_tick('--execute')['result']['reason'],
                         'all_candidates_blocked')
        self.assertFalse(self.creates or self.store.attempts())

    def test_explicit_binds_same_candidate_and_attempt(self):
        self.authorize()
        candidate = self.explicit()
        self.run_tick('--execute')
        self.check_state('Running')
        bound = self.fake.calls[-1][1]
        params = self.creates[0][0]
        for key in ('autoEvolveCandidate', 'clientMutationId'):
            self.assertEqual(bound[key], params[key])
        self.assertEqual(params['autoEvolveCandidate'], candidate)

    def test_explicit_refusals_do_not_claim(self):
        self.authorize()
        candidate = self.explicit()
        self.fake.quota['autoEvolveCandidate'] = dict(candidate, modelId='other')
        self.assertEqual(self.run_tick('--execute')['result']['reason'],
                         'explicit_candidate_mismatch')
        self.fake.quota['autoEvolveCandidate'] = candidate
        self.fake.quota['rankedCandidates'][0].update(eligible=False, skipReasons=['pool_admission_held'])
        self.assertIn('pool_admission_held', json.dumps(self.run_tick('--execute')['plan']['agents']))
        self.assertFalse(self.store.attempts() or self.creates)

    def test_timeout_reconciliation_never_resends(self):
        self.authorize()
        self.lost = True
        launched = self.run_tick('--execute')['result']
        self.assertIn('runtime_timeout', launched['launch']['reason'])
        self.check_state('Unconfirmed')
        self.calls.clear()
        self.status = 'idle'
        self.run_tick()
        self.assertNotIn('agent.quota.launchOutcome', self.calls)
        self.check_state('Unconfirmed')
        self.calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.calls[:7], ['worktree.list', 'worktree.show', 'terminal.list',
                                         'terminal.show', 'terminal.agentStatus',
                                         'terminal.startupFollowup',
                                         'agent.quota.launchOutcome'])
        self.check_state('Reconciling')
        self.status = 'working'
        self.identity = {'status': 'unknown_launch'}
        self.run_tick('--execute')
        self.check_state('Running')
        self.assertEqual(len(self.creates), 1)

    def test_explicit_timeout_cannot_replace_original_receipt(self):
        self.authorize()
        self.explicit()
        self.lost = True
        self.run_tick('--execute')
        self.run_tick('--execute')
        self.check_state('Reconciling')
        self.assertEqual(self.store.active_stops()[0]['code'], 'config_mismatch')
        self.assertEqual(len(self.creates), 1)

    def test_binding_changes_after_preview_do_not_consume_a_start(self):
        self.authorize()
        candidate = self.explicit()
        original = self.transport

        def drift(metadata, runtime, method, params, timeout):
            if method == 'agent.quota.recommend' and 'clientMutationId' in params:
                return {'ok': True, 'result': dict(self.fake.quota, autoEvolveCandidate=dict(
                    candidate, modelId='different'))}
            return original(metadata, runtime, method, params, timeout)

        with patch.object(self, 'transport', drift):
            self.assertEqual(self.run_tick('--execute')['result']['reason'],
                             'all_candidates_blocked')
        self.assertEqual(self.store.authorization()['startsUsed'], 0)
        self.assertFalse(self.creates or self.store.attempts())

    def test_no_grant(self):
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'authorization_missing')
        self.assertFalse(self.creates)
        self.assertFalse((self.state / 'ledger').exists())

    def test_read_failure_during_reconcile_keeps_running(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.check_state('Running')
        original, failed = self.transport, []

        def fail(metadata, runtime, method, params, timeout):
            # The launched attempt has a persisted worktree id, so observe()
            # reconciles through worktree.show before any listing (#410).
            if method == 'worktree.show' and not failed:
                failed.append(True)
                raise tick.RpcError('runtime_timeout: reconcile; do not resubmit')
            return original(metadata, runtime, method, params, timeout)

        with patch.object(self, 'transport', fail):
            report = self.run_tick('--execute')
        self.assertIn('error', report['reconciliation'][0])
        self.check_state('Running')
        self.assertEqual(len(self.creates), 1)

    # ------------------------------------------------- observe() worktree reads (#410)

    def bound_tree(self, wid='repo-test::/test', **overrides):
        tree = {'id': wid, 'repoId': 'repo-test', 'createdWithAgent': 'pi',
                'path': '/test', 'linkedIssue': 1,
                'linkedWorkItem': {'provider': 'github', 'type': 'issue', 'number': 1,
                                   'repoId': 'repo-test', 'title': 'Issue 1',
                                   'url': 'https://github.com/example/project/issues/1'},
                'linkedTaskSourceContext': {
                    'kind': 'task-source', 'provider': 'github', 'hostId': 'local',
                    'projectId': 'project', 'repoId': 'repo-test',
                    'providerIdentity': self.auth['providerIdentity']}}
        tree.update(overrides)
        return tree

    def observe_round(self):
        args = SimpleNamespace(state_dir=str(self.state), metadata='fake',
                               runtime_id='rt', status_timeout=30,
                               worktree_limit=200)
        return tick.Round(args, self.transport, lambda: self.at,
                          lambda: self.at / 1000, self.advance)

    def observe_request(self):
        return {'runtimeId': 'rt', 'repo': self.auth['repo'], 'issue': 1,
                'agent': 'pi', 'providerIdentity': self.auth['providerIdentity'],
                'attemptId': 'attempt-observe', 'poolId': 'pool'}

    def test_observe_known_id_never_lists_worktrees(self):
        # 201 archived rows bound to the same issue must not matter: a persisted
        # worktree id reconciles through worktree.show alone (#410).
        self.tree = self.bound_tree()
        self.fake.worktrees['worktrees'] = [
            self.bound_tree('repo-test::/old-%d' % i, isArchived=True)
            for i in range(201)]
        observation = self.observe_round().observe(
            self.observe_request(), {'id': 'repo-test::/test'})
        self.assertEqual(observation['workspace']['id'], 'repo-test::/test')
        self.assertEqual(self.calls, ['worktree.show', 'terminal.list',
                                      'terminal.show', 'terminal.agentStatus',
                                      'terminal.startupFollowup'])

    def test_observe_unknown_id_lists_active_worktrees_only(self):
        active = self.bound_tree()
        archived_same_issue = self.bound_tree('repo-test::/archived', isArchived=True)
        flood = [{'id': 'repo-test::/old-%d' % i, 'repoId': 'repo-test',
                  'isArchived': True} for i in range(201)]
        self.fake.worktrees['worktrees'] = [archived_same_issue] + flood + [active]
        self.tree = active
        observation = self.observe_round().observe(self.observe_request(), {})
        self.assertEqual(observation['workspace']['id'], 'repo-test::/test')
        self.assertEqual(self.calls[0], 'worktree.list')
        listings = [params for method, params in self.fake.calls
                    if method == 'worktree.list']
        self.assertEqual(listings, [{'repo': self.auth['repo'], 'limit': 200,
                                     'includeArchived': False}])
        # An old host ignores includeArchived: an archived row bound to the same
        # issue is history, never the live match.
        self.fake.worktrees['worktrees'] = [archived_same_issue]
        self.calls.clear()
        self.fake.calls.clear()
        with self.assertRaisesRegex(tick.RpcError, 'worktree_not_unique'):
            self.observe_round().observe(self.observe_request(), {})

    def test_prepare_dedup_ignores_archived_binding(self):
        self.authorize(starts=1)
        self.fake.worktrees['worktrees'] = [
            self.bound_tree('repo-test::/archived', isArchived=True)]
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.check_state('Running')
        listings = [params for method, params in self.fake.calls
                    if method == 'worktree.list']
        self.assertTrue(listings)
        self.assertTrue(all(params.get('includeArchived') is False
                            and params.get('limit') == 200 for params in listings))

    def test_missing_delivery_is_not_success(self):
        self.authorize()
        self.status = 'idle'
        self.run_tick('--execute')
        self.check_state('Unconfirmed')
        self.assertNotIn('agent.quota.launchOutcome', self.calls)

    def test_paused_or_expired(self):
        self.authorize()
        self.store.pause(scope='global', code='user_pause', reason='operator')
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'user_pause')
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        self.assertEqual(view['stops'][0]['code'], 'user_pause')
        self.at += 60000
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'authorization_missing')
        self.assertFalse(self.creates or self.store.attempts())

    def test_explicit_pending_identity_reconciles_without_pausing(self):
        self.authorize()
        candidate = self.explicit()
        self.identity = {'status': 'pending'}
        report = self.run_tick('--execute')['result']
        self.assertEqual(report['state'], 'Unconfirmed')
        self.assertEqual(report['launch']['reason'], 'identity_unverified')
        # Pending past the window is absent evidence, not a contradiction: the
        # claim stays held and the pool keeps launching (issue #317).
        self.assertEqual(self.store.active_stops(), [])
        self.check_state('Unconfirmed')
        self.calls.clear()
        self.identity = dict(candidate, status='verified', poolId='pool')
        self.run_tick('--execute')
        self.check_state('Running')
        self.assertEqual(self.store.active_stops(), [])
        self.assertEqual(len(self.creates), 1)

    def test_unrelated_pool_stop_does_not_block_admitted_pool(self):
        self.authorize()
        self.store.pause(scope='pool', target='other-pool',
                         code='admission_unverified', reason='other pool unconfigured')
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.check_state('Running')
        self.assertEqual(len(self.creates), 1)

    def test_transient_pool_hold_recovers_without_manual_resume(self):
        self.authorize()
        pool = self.fake.quota['poolSnapshots']['pool']
        pool['admission'] = {'status': 'held', 'reason': 'manual_activity'}
        held = self.run_tick('--execute')
        self.assertEqual(held['result']['action'], 'no_launch')
        self.assertFalse(self.creates)
        self.assertIn('pool_held', [s['code'] for s in self.store.active_stops()])
        pool['admission'] = {'status': 'admitted'}
        recovered = self.run_tick('--execute')
        self.assertEqual(recovered['result']['action'], 'launched')
        self.assertEqual(len(self.creates), 1)
        self.assertEqual(self.store.active_stops(), [])
        self.check_state('Running')

    def test_execute_launch_records_single_opening_snapshot_for_detector(self):
        import auto_evolve_detector as detector
        import auto_evolve_trace_collect as collect

        self.authorize()
        self.fake.quota['poolSnapshots']['pool']['observationIsAttributed'] = True
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        traces = collect.collect_traces(self.state)
        self.assertEqual(len(traces), 1)
        snap_steps = [
            step for attempt in traces[0]['attempts']
            for step in attempt['steps'] if step['kind'] == 'snapshot'
        ]
        self.assertEqual(len(snap_steps), 1)
        self.assertEqual(snap_steps[0]['detail']['phase'], 'opening')
        verdict = detector.detect('quota_admission', traces[0], at=self.at)
        self.assertEqual(verdict['status'], 'miss')

    def test_devin_1440_10080_pool_launches_via_tick_under_default_scope(self):
        self.authorize()
        self.config['startupAgent'] = 'devin'
        self.identity = {'status': 'verified', 'poolId': 'devin_code_plan'}
        self.fake.quota['rankedCandidates'] = [
            {'candidateId': 'devin:default', 'agent': 'devin', 'profile': 'default',
             'modelId': 'swe-1.5', 'poolId': 'devin_code_plan', 'eligible': True,
             'skipReasons': []},
        ]
        self.fake.quota['selectedCandidateId'] = 'devin:default'
        self.fake.quota['poolSnapshots'] = {
            'devin_code_plan': {
                'poolId': 'devin_code_plan',
                'observedAt': self.at,
                'source': 'live_quota',
                'isStale': False,
                'observationIsAttributed': True,
                'activeInFlight': 0,
                'admission': {'status': 'admitted'},
                'admissionWindows': [
                    {'windowMinutes': 1440, 'userReservePercent': 30, 'taskBufferPercent': 15},
                    {'windowMinutes': 10080, 'userReservePercent': 30, 'taskBufferPercent': 5},
                ],
                'primaryWindow': {'usedPercent': 20, 'windowMinutes': 1440,
                                  'resetsAt': self.at + 3_600_000, 'observedAt': self.at},
                'secondaryWindow': {'usedPercent': 40, 'windowMinutes': 10080,
                                    'resetsAt': self.at + 86_400_000, 'observedAt': self.at},
            },
        }
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(len(self.creates), 1)
        self.assertEqual(self.store.active_stops(), [])
        self.check_state('Running')

    # ------------------------------------------------------ completion settle

    def git(self, cwd, *args):
        return subprocess.run(['git', '-C', str(cwd), *args], check=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def make_repo(self):
        wt = self.root / 'wt' / 'repo'
        wt.mkdir(parents=True)
        self.git(wt, 'init', '-q')
        self.git(wt, 'config', 'user.email', 'test@example.com')
        self.git(wt, 'config', 'user.name', 'Test')
        (wt / 'base.txt').write_text('base\n')
        self.git(wt, 'add', 'base.txt')
        self.git(wt, 'commit', '-qm', 'base')
        base = self.git(wt, 'rev-parse', 'HEAD').stdout.decode().strip()
        return wt, base

    def head(self, wt):
        return self.git(wt, 'rev-parse', 'HEAD').stdout.decode().strip()

    def launched(self, starts=1):
        self.authorize(starts=starts)
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        params, _ = self.creates[0]
        return params

    def archive_dir(self, params):
        return Path(self.config['archiveDir']) / params['name']

    def write_change(self, wt):
        (wt / 'change.txt').write_text('change\n')
        self.git(wt, 'add', 'change.txt')
        self.git(wt, 'commit', '-qm', 'change')
        return self.head(wt)

    def write_verification(self, adir, wt, head, *, exit_code=0, head_sha=None,
                           log_sha=None, raw=None):
        adir.mkdir(parents=True, exist_ok=True)
        if raw is not None:
            (adir / 'verification.json').write_text(raw)
            return
        log = adir / 'verify.log'
        log.write_text('verification output\n')
        record = {'command': 'tests/run_offline.sh', 'cwd': str(wt),
                  'startedAt': 10, 'finishedAt': 20, 'exitCode': exit_code,
                  'passed': exit_code == 0, 'headSha': head_sha or head,
                  'log': {'path': str(log),
                          'sha256': log_sha or hashlib.sha256(log.read_bytes()).hexdigest()},
                  'scope': 'targeted'}
        (adir / 'verification.json').write_text(json.dumps([record]))

    def settle_ready(self, starts=1):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched(starts=starts)
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.status = 'idle'
        return wt, head

    def entry(self):
        entry, = tick.ops.collect_status(self.state)['tasks']
        return entry

    def test_completion_settles_ready_for_review(self):
        wt, head = self.settle_ready()
        report = self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'held',
                                              'executionSlot': 'released',
                                              'reservation': 'settled'})
        completion = report['reconciliation'][0]['completion']
        self.assertEqual(completion['verdict'], 'ready')
        self.assertEqual(completion['settled'], 'ReadyForReview')
        self.assertEqual(completion['headSha'], head)
        self.assertEqual(completion['changedPathCount'], 1)
        # The prompt carried the archive contract before launch.
        self.assertIn('verification.json', self.creates[0][0]['startupPrompt'])
        # Ledger evidence gates agree, and a repeat round is a no-op.
        gates = tick.evidence.status(self.state, entry['taskKey'])['attempts'][-1]
        self.assertEqual(gates['state'], 'ReadyForReview')
        self.assertTrue(gates['gates']['readyForReview']['ok'])
        again = self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertEqual(len(self.creates), 1)
        # Morning report 待审 and the decision-center Reviews item are visible.
        with redirect_stdout(io.StringIO()) as output:
            self.assertEqual(cli.main(['report', '--state-dir', str(self.state)]), 0)
        self.assertIn('待审（1）', output.getvalue())
        self.assertIn('#1', output.getvalue())
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        item = view['items'][0]
        self.assertEqual(item['kind'], 'review')
        self.assertEqual(item['head'], head)
        self.assertTrue(item['verificationCommand'])

    def test_completion_missing_archive_fails(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        self.write_change(wt)
        self.status = 'idle'
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']), ('Failed', 'Failed'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'released',
                                              'executionSlot': 'released',
                                              'reservation': 'released'})
        self.assertEqual(entry['scheduler']['lastReason'], 'archive_missing')
        self.assertFalse(entry['ledger']['evidence']['change'])

    def test_completion_bad_log_hash_fails(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        head = self.write_change(wt)
        adir = self.archive_dir(params)
        adir.mkdir(parents=True)
        log = adir / 'verify.log'
        log.write_text('real output\n')
        log_sha = hashlib.sha256(log.read_bytes()).hexdigest()
        log.write_text('tampered output\n')
        self.write_verification(adir, wt, head, log_sha=log_sha)
        self.status = 'idle'
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Failed')
        self.assertEqual(entry['scheduler']['lastReason'], 'verification_log_changed')

    def test_completion_failed_exit_code_fails(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head, exit_code=1)
        self.status = 'idle'
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Failed')
        self.assertEqual(entry['scheduler']['lastReason'], 'verification_failed')

    def test_completion_stale_head_fails(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, self.head(wt),
                                head_sha='0' * 40)
        self.status = 'idle'
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Failed')
        self.assertEqual(entry['scheduler']['lastReason'], 'verification_stale')

    def test_completion_dry_run_previews_without_writes(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, self.head(wt))
        self.status = 'idle'
        report = self.run_tick()
        completion = report['reconciliation'][0]['completion']
        self.assertEqual(completion['verdict'], 'ready')
        self.assertNotIn('settled', completion)
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertIsNone(entry['ledger']['evidence']['change'])
        self.assertEqual(entry['occupancy']['executionSlot'], 'held')

    def test_completion_recovers_when_scheduler_settle_fails_midway(self):
        wt, head = self.settle_ready()
        cls = type(self.store)
        real_settle = cls.settle
        failed = []

        def flaky(store_self, aid, to, **kwargs):
            if to == 'Validating' and not failed:
                failed.append(to)
                raise tick.scheduler.SchedulerError('injected_settle_failure')
            return real_settle(store_self, aid, to, **kwargs)

        patcher = patch.object(cls, 'settle', flaky)
        patcher.start()
        self.addCleanup(patcher.stop)
        report = self.run_tick('--execute')
        completion = report['reconciliation'][0]['completion']
        # The ledger finished; only the scheduler mirror is behind.
        self.assertEqual(completion['settled'], 'ReadyForReview')
        self.assertEqual(completion['settledError'], 'injected_settle_failure')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertEqual(entry['ledgerState'], 'ReadyForReview')
        # The next round finishes the mirror without redoing ledger writes.
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))

    def test_completion_permission_status_is_not_ended(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, self.head(wt))
        self.status = 'permission'
        report = self.run_tick('--execute')
        self.assertNotIn('completion', report['reconciliation'][0])
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')

    def test_completion_turn_still_running_does_nothing(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, self.head(wt))
        # status stays 'working': the archive exists but the turn has not ended.
        report = self.run_tick('--execute')
        self.assertNotIn('completion', report['reconciliation'][0])
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    # ------------------------------------------- stale-status turn evidence (#433)

    def turn_row(self, agent, state='working', turn_started=1_000, **overrides):
        row = {'handle': 'term', 'paneKey': 'tab:leaf', 'terminalHandle': 'term',
               'worktreeId': 'repo-test::/test', 'agentType': agent,
               'state': state, 'stateStartedAt': turn_started + 100,
               'turnStartedAt': turn_started, 'receivedAt': turn_started + 200,
               'connectionId': None,
               'providerSession': {'key': 'session_id', 'id': 'sess-1'},
               'executionId': 'exec-1'}
        row.update(overrides)
        return row

    def launched_agent(self):
        return self.creates[0][0]['startupAgent']

    def bind_launch(self, agent='pi', turn_started=1_000, state='working',
                    **overrides):
        """Advertise the capability and stage the first-turn row before launch.

        The launch window is the only place a baseline can be minted: the
        terminal is provably new, so whatever row the host already holds is
        this attempt's first turn (#433).
        """
        self.turn_evidence_capability = True
        self.turn_evidence = self.turn_row(agent, state=state,
                                           turn_started=turn_started, **overrides)

    def baseline(self):
        entry = self.entry()
        return (entry['scheduler'].get('worktree') or {}).get('turnBaseline')

    def stale_done(self, agent, turn_started=1_000, **overrides):
        # {isRunningAgent: true, status: null}: the live status aged out while
        # the agent process is still up — the exact #433 shape.
        self.status = None
        row = self.turn_row(agent, state='done', turn_started=turn_started,
                            stateStartedAt=turn_started + 4_000,
                            receivedAt=turn_started + 4_100)
        row.update(overrides)
        self.turn_evidence = row

    def test_turn_evidence_settles_stale_done_and_dispatches_next(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.unblock_issue2()
        self.bind_launch()
        params = self.launched(starts=2)
        agent = self.launched_agent()
        self.assertEqual(self.baseline()['turnStartedAt'], 1_000)
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.stale_done(agent)
        report = self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'held',
                                              'executionSlot': 'released',
                                              'reservation': 'settled'})
        turn_end = report['reconciliation'][0].get('turnEnd')
        self.assertEqual(turn_end['turnStartedAt'], 1_000)
        self.assertEqual(report['reconciliation'][0]['turnEvidence']['ended'], True)
        # This round still saw the held claim; the next one dispatches issue 2.
        self.assertEqual(len(self.creates), 1)
        again = self.run_tick('--execute')
        self.assertEqual(again['result']['action'], 'launched')
        self.assertEqual(len(self.creates), 2)
        self.assertEqual(self.creates[1][0]['linkedIssue'], 2)

    def test_turn_evidence_done_without_baseline_holds(self):
        # The #353 shape: the attempt was launched before the evidence
        # capability existed, so no launch-time baseline was ever recorded.
        # It keeps its slot and the hold reason is persisted for operators.
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.stale_done(agent)
        self.turn_evidence_capability = True
        report = self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertEqual(entry['occupancy']['executionSlot'], 'held')
        self.assertEqual(report['reconciliation'][0]['turnEvidence']['reason'],
                         'turn_unbound')
        self.assertNotIn('completion', report['reconciliation'][0])
        hold = (entry['scheduler'].get('worktree') or {}).get('turnEvidenceHold')
        self.assertEqual(hold['reason'], 'turn_unbound')
        # A steady-state repeat does not rewrite the hold record.
        def hold_writes():
            return [e for e in self.store.events() if e['kind'] == 'launch-receipt'
                    and 'turnEvidenceHold' in json.dumps(e.get('detail') or {})]
        writes = len(hold_writes())
        self.run_tick('--execute')
        self.assertEqual(len(hold_writes()), writes)

    def test_fresh_live_status_blocks_stale_done(self):
        # P1 regression: explicit live activity (`working`/`permission`) must
        # always win over a stale `done` hook row — the historical fallback is
        # only for the freshness-expired {isRunningAgent: true, status: null}
        # shape, so the evidence RPC is not even read here.
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.bind_launch()
        params = self.launched()
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.stale_done(agent)
        for live, expected_state in (('working', 'Running'), ('permission', 'NeedsDecision')):
            with self.subTest(live=live):
                self.status = live
                self.calls.clear()
                report = self.run_tick('--execute')
                self.assertNotIn('terminal.agentTurnEvidence', self.calls)
                self.assertNotIn('turnEvidence', report['reconciliation'][0])
                self.assertNotIn('completion', report['reconciliation'][0])
                entry = self.entry()
                self.assertEqual(entry['schedulerState'], expected_state)
                self.assertEqual(entry['occupancy']['executionSlot'], 'held')

    def test_launch_binds_first_turn_and_fast_finisher(self):
        # P1 regression: the binding is taken inside the launch window, so a
        # turn that already finished before the first reconcile still binds —
        # and a later turn can never replace it.
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.bind_launch(state='done')   # fast finisher: done already at launch
        params = self.launched()
        agent = self.launched_agent()
        self.assertEqual(self.baseline()['turnStartedAt'], 1_000)
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.stale_done(agent)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')

    def test_later_turn_cannot_rebind_or_settle(self):
        # P1 regression: once bound at launch, reconcile must never adopt a
        # newer turn as the baseline — it holds instead, and the persisted
        # baseline still proves the original turn when its `done` arrives.
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.bind_launch()
        params = self.launched()
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.status = None
        # A second turn running on the same terminal is not this attempt's.
        self.turn_evidence = self.turn_row(agent, state='working',
                                           turn_started=2_000,
                                           stateStartedAt=2_100,
                                           receivedAt=2_200)
        report = self.run_tick('--execute')
        self.assertEqual(report['reconciliation'][0]['turnEvidence']['reason'],
                         'newer_turn')
        self.assertEqual(self.baseline()['turnStartedAt'], 1_000)
        # That second turn finishing is still not the bound first turn.
        self.stale_done(agent, turn_started=2_000)
        report = self.run_tick('--execute')
        self.assertEqual(report['reconciliation'][0]['turnEvidence']['reason'],
                         'turn_mismatch')
        self.assertEqual(self.baseline()['turnStartedAt'], 1_000)
        hold = (self.entry()['scheduler'].get('worktree') or {}) \
            .get('turnEvidenceHold')
        self.assertEqual(hold['reason'], 'turn_mismatch')
        # And the original first turn still settles once its own `done` lands.
        self.stale_done(agent)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')

    def test_turn_evidence_newer_turn_and_session_holds(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.bind_launch()
        params = self.launched()
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        # A second turn's done is not this attempt's turn end.
        self.stale_done(agent, turn_started=2_000)
        report = self.run_tick('--execute')
        self.assertEqual(report['reconciliation'][0]['turnEvidence']['reason'],
                         'turn_mismatch')
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        # Same turn clock but a different provider session: terminal reuse.
        self.stale_done(agent, providerSession={'key': 'session_id', 'id': 'sess-2'})
        report = self.run_tick('--execute')
        self.assertEqual(report['reconciliation'][0]['turnEvidence']['reason'],
                         'session_mismatch')
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertEqual(self.entry()['occupancy']['executionSlot'], 'held')

    def test_turn_evidence_permission_wait_and_capability_absent_hold(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.bind_launch()
        params = self.launched()
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        # A turn parked on a human is not ended even with a done-looking tail.
        self.status = None
        self.turn_evidence = self.turn_row(agent, state='blocked')
        report = self.run_tick('--execute')
        self.assertEqual(report['reconciliation'][0]['turnEvidence']['reason'],
                         'permission_wait')
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        # An older host without the capability never even gets the read.
        self.turn_evidence_capability = False
        self.calls.clear()
        self.stale_done(agent)
        report = self.run_tick('--execute')
        self.assertNotIn('terminal.agentTurnEvidence', self.calls)
        self.assertEqual(report['reconciliation'][0]['turnEvidence']['reason'],
                         'capability_absent')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_turn_evidence_failed_verification_fails(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.bind_launch()
        params = self.launched()
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head, exit_code=1)
        self.stale_done(agent)
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('Failed', 'Failed'))
        self.assertEqual(entry['occupancy']['executionSlot'], 'released')

    def test_turn_evidence_dry_run_previews_without_writes(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.bind_launch()
        params = self.launched()
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.stale_done(agent)
        report = self.run_tick()
        completion = report['reconciliation'][0]['completion']
        self.assertEqual(completion['verdict'], 'ready')
        self.assertNotIn('settled', completion)
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertEqual(entry['occupancy']['executionSlot'], 'held')
        # No hold record and no baseline mutation from a preview round.
        worktree = entry['scheduler'].get('worktree') or {}
        self.assertNotIn('turnEvidenceHold', worktree)
        self.assertEqual(worktree.get('turnBaseline', {}).get('turnStartedAt'),
                         1_000)

    def test_turn_evidence_settles_after_runtime_rebind_adoption(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.unblock_issue2()
        self.bind_launch()
        params = self.launched(starts=2)
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.rebind()
        self.status = None
        self.turn_evidence = self.turn_row(
            agent, state='done', turn_started=1_000,
            stateStartedAt=5_000, receivedAt=5_100)
        # The adopted round still observes read-only, adopts the orphan, and
        # settles on the verified historical turn end in the same pass.
        adopted = self.run_tick('--execute', runtime='rt2')
        self.assertEqual(adopted['reconciliation'][0]['recovery']['verdict'],
                         'adopted')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        # This round still saw the held claim; the next one dispatches issue 2.
        self.assertEqual(len(self.creates), 1)
        again = self.run_tick('--execute', runtime='rt2')
        self.assertEqual(again['result']['action'], 'launched')
        self.assertEqual(len(self.creates), 2)
        self.assertEqual(self.creates[1][0]['linkedIssue'], 2)

    def test_turn_evidence_repeat_reconcile_is_idempotent(self):
        # Once the verified `done` settles the attempt, further rounds must be
        # a no-op: no second settle, no second completion verdict, no writes.
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.bind_launch()
        params = self.launched()
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.stale_done(agent)
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'ReadyForReview')
        settled = [e for e in self.store.events() if e['kind'] == 'settled']
        receipts = [e for e in self.store.events()
                    if e['kind'] in ('settled', 'launch-receipt')]
        for _ in range(2):
            report = self.run_tick('--execute')
            self.assertFalse(report['reconciliation'])
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertEqual([e for e in self.store.events() if e['kind'] == 'settled'],
                         settled)
        self.assertEqual([e for e in self.store.events()
                          if e['kind'] in ('settled', 'launch-receipt')], receipts)
        self.assertEqual(len(self.creates), 1)

    def test_turn_evidence_stale_done_settles_at_any_age(self):
        # The host's 30-minute window only gates the live status projection;
        # the evidence read itself carries no freshness gate, so a `done` row
        # received well past the boundary still verifies (#433).
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.bind_launch()
        params = self.launched()
        agent = self.launched_agent()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        # receivedAt 81 minutes before "now" — far outside the live window.
        received = self.at - 81 * 60_000
        self.stale_done(agent, stateStartedAt=received - 100,
                        receivedAt=received)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')

    # ------------------------------------------------- runtime rebind recovery

    def unblock_issue2(self):
        self.fake.issues[1] = dict(issue(2), type='issue')
        self.fake.pr_states[2] = issue(2, type='issue')

    def test_runtime_rebind_settles_finished_task_and_dispatches_next(self):
        self.settle_ready(starts=2)
        self.unblock_issue2()
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'held',
                                              'executionSlot': 'released',
                                              'reservation': 'settled'})
        recovery = report['reconciliation'][0]['recovery']
        self.assertEqual((recovery['verdict'], recovery['runtimeId'],
                          recovery['previousRuntimeId']), ('adopted', 'rt2', 'rt'))
        completion = report['reconciliation'][0]['completion']
        self.assertEqual(completion['settled'], 'ReadyForReview')
        # The original request keeps the pre-restart runtimeId; adoption is
        # recorded beside it, never by rewriting the request.
        row = entry['scheduler']
        self.assertEqual(row['request']['runtimeId'], 'rt')
        self.assertEqual(row['worktree']['runtimeRecovery']['runtimeId'], 'rt2')
        self.assertEqual(row['worktree']['runtimeRecovery']['previousRuntimeId'], 'rt')
        # This round still saw the held claim; the next one dispatches issue 2.
        self.assertEqual(len(self.creates), 1)
        again = self.run_tick('--execute', runtime='rt2')
        self.assertEqual(again['result']['action'], 'launched')
        self.assertEqual(len(self.creates), 2)
        self.assertEqual(self.creates[1][0]['linkedIssue'], 2)

    def test_runtime_rebind_adopted_running_task_keeps_slot_without_relaunch(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.check_state('Running')
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        self.check_state('Running')
        recovery = report['reconciliation'][0]['recovery']
        self.assertEqual(recovery['verdict'], 'adopted')
        self.assertEqual(len(self.creates), 1)
        # A repeat round reuses the recorded adoption; no second recovery write.
        events = [e for e in self.store.events() if e['kind'] == 'runtime_recovery']
        self.assertEqual(len(events), 1)
        again = self.run_tick('--execute', runtime='rt2')
        self.check_state('Running')
        self.assertNotIn('recovery', again['reconciliation'][0])
        self.assertEqual(len(self.creates), 1)
        self.assertEqual(
            len([e for e in self.store.events() if e['kind'] == 'runtime_recovery']), 1)
        # A second restart rebinds once more: the request still names the
        # original runtime, so recovery re-runs and re-adopts under rt3.
        self.advance(1)
        self.rebind(runtime='rt3')
        self.run_tick('--execute', runtime='rt3')
        self.check_state('Running')
        recoveries = [e for e in self.store.events() if e['kind'] == 'runtime_recovery']
        self.assertEqual(len(recoveries), 2)
        self.assertEqual(recoveries[-1]['detail']['runtimeId'], 'rt3')
        self.assertEqual(recoveries[-1]['detail']['previousRuntimeId'], 'rt')
        self.assertEqual(len(self.creates), 1)

    def test_runtime_rebind_failed_verification_settles_failed(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head, exit_code=1)
        self.status = 'idle'
        self.rebind()
        self.run_tick('--execute', runtime='rt2')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']), ('Failed', 'Failed'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'released',
                                              'executionSlot': 'released',
                                              'reservation': 'released'})

    def test_runtime_rebind_blocked_without_rebind_and_on_workspace_mismatch(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.check_state('Running')
        # A tick on a runtime the authorization was never rebound to stays
        # fail-closed: observation runs, adoption is refused, occupancy held,
        # and launch evidence is not consumed before adoption is proven.
        self.calls.clear()
        report = self.run_tick('--execute', runtime='rt2')
        facts = report['reconciliation'][0]
        self.assertEqual(facts['recovery']['verdict'], 'blocked')
        self.assertEqual(facts['recovery']['reason'],
                         'runtime_recovery_runtime_mismatch')
        self.assertEqual(facts['error'], 'runtime_identity_mismatch')
        self.assertNotIn('agent.quota.launchOutcome', self.calls)
        self.check_state('Running')
        self.assertEqual(len(self.creates), 1)
        # After a real rebind a workspace that no longer matches the recorded
        # binding is refused the same way.
        self.advance(1)
        self.rebind()
        self.tree = self.bound_tree(createdWithAgent='codex')
        self.calls.clear()
        report = self.run_tick('--execute', runtime='rt2')
        facts = report['reconciliation'][0]
        self.assertEqual(facts['recovery']['verdict'], 'blocked')
        self.assertEqual(facts['recovery']['reason'], 'workspace_identity_mismatch')
        self.assertNotIn('agent.quota.launchOutcome', self.calls)
        self.check_state('Running')
        self.assertEqual(len(self.creates), 1)
        # The health snapshot names the blocked attempt and the recovery
        # reason instead of only reporting a full slot.
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        errors = view['health']['projects'][0]['reconcileErrors']
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]['attemptId'], facts['attemptId'])
        self.assertEqual(errors[0]['reason'], 'workspace_identity_mismatch')

    def test_runtime_rebind_dry_run_previews_without_writes(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.status = 'idle'
        self.rebind()
        report = self.run_tick(runtime='rt2')
        facts = report['reconciliation'][0]
        self.assertEqual(facts['recovery']['verdict'], 'preview')
        self.assertEqual(facts['completion']['verdict'], 'ready')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertNotIn('runtimeRecovery', entry['scheduler']['worktree'] or {})
        self.assertFalse([e for e in self.store.events()
                          if e['kind'] == 'runtime_recovery'])

    # ------------------------------------------- reconcile_blocked recovery (#445)

    def authorize_wide(self, starts=2):
        self.store = tick.scheduler.open_store(self.state, clock=lambda: self.at)
        self.store.authorize(repo=self.auth['repo'], runtime_id='rt', max_starts=starts,
                             deadline_at=NOW + 3_600_000,
                             provider_identity=self.auth['providerIdentity'])

    def refresh_quota(self):
        self.fake.quota['decidedAt'] = self.at
        for pool in self.fake.quota['poolSnapshots'].values():
            pool['observedAt'] = self.at
            for key in ('primaryWindow', 'secondaryWindow'):
                window = pool.get(key)
                if isinstance(window, dict):
                    window['observedAt'] = self.at

    def drive_to_blocked(self, *, starts=1, runtime='rt'):
        """Pending identity past the reconcile threshold: Blocked, still held."""
        self.authorize_wide(starts=starts)
        self.identity = {'status': 'pending'}
        launched = self.run_tick('--execute', runtime=runtime)
        self.assertEqual(launched['result']['state'], 'Unconfirmed')
        self.run_tick('--execute', runtime=runtime)
        self.check_state('Reconciling')
        self.at += 16 * 60 * 1000
        self.refresh_quota()
        self.run_tick('--execute', runtime=runtime)
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Blocked')
        self.assertEqual(entry['scheduler']['lastReason'], 'reconcile_blocked')
        return launched['result']['attemptId']

    def test_blocked_reconcile_recovers_running_attempt_without_relaunch(self):
        aid = self.drive_to_blocked(starts=1)
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        self.calls.clear()
        report = self.run_tick('--execute')
        entry = self.check_state('Running')
        self.assertEqual(len(self.creates), 1)
        facts = report['reconciliation'][0]
        self.assertEqual(facts['attemptId'], aid)
        self.assertNotIn('error', facts)
        # Still executing: the slot stays held and no second launch is sent.
        again = self.run_tick('--execute')
        self.assertIn(again['result']['reason'],
                      ('active_claim_held', 'concurrency_full', 'start_limit_reached'))
        self.check_state('Running')
        self.assertEqual(len(self.creates), 1)

    def test_blocked_reconcile_settles_finished_attempt_and_dispatches_next(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.authorize_wide(starts=2)
        self.identity = {'status': 'pending'}
        self.run_tick('--execute')
        params = self.creates[0][0]
        # The turn ends and the archive lands while identity is still pending.
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.run_tick('--execute')
        self.check_state('Reconciling')
        self.at += 16 * 60 * 1000
        self.refresh_quota()
        self.run_tick('--execute')
        self.check_state('Blocked')
        self.status = 'idle'
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        self.unblock_issue2()
        report = self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'held',
                                              'executionSlot': 'released',
                                              'reservation': 'settled'})
        completion = report['reconciliation'][0]['completion']
        self.assertEqual(completion['verdict'], 'ready')
        self.assertEqual(completion['settled'], 'ReadyForReview')
        # The next normal tick dispatches the following issue.
        again = self.run_tick('--execute')
        self.assertEqual(again['result']['action'], 'launched')
        self.assertEqual(len(self.creates), 2)
        self.assertEqual(self.creates[1][0]['linkedIssue'], 2)

    def test_blocked_reconcile_failed_verification_releases_slot(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.authorize_wide(starts=2)
        self.identity = {'status': 'pending'}
        self.run_tick('--execute')
        params = self.creates[0][0]
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head, exit_code=1)
        self.run_tick('--execute')
        self.at += 16 * 60 * 1000
        self.refresh_quota()
        self.run_tick('--execute')
        self.check_state('Blocked')
        self.status = 'idle'
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        self.unblock_issue2()
        report = self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']), ('Failed', 'Failed'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'released',
                                              'executionSlot': 'released',
                                              'reservation': 'released'})
        self.assertEqual(entry['scheduler']['lastReason'], 'verification_failed')
        completion = report['reconciliation'][0]['completion']
        # 'ready' is the evidence verdict; the failing exit code settles Failed.
        self.assertEqual(completion['verdict'], 'ready')
        self.assertEqual(completion['settled'], 'Failed')
        again = self.run_tick('--execute')
        self.assertEqual(again['result']['action'], 'launched')
        self.assertEqual(self.creates[1][0]['linkedIssue'], 2)

    def test_blocked_reconcile_missing_archive_fails_without_head_sha(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.authorize_wide(starts=1)
        self.identity = {'status': 'pending'}
        self.run_tick('--execute')
        self.write_change(wt)
        self.run_tick('--execute')
        self.at += 16 * 60 * 1000
        self.refresh_quota()
        self.run_tick('--execute')
        self.check_state('Blocked')
        self.status = 'idle'
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        report = self.run_tick('--execute')
        entry = self.entry()
        # archive_missing carries no headSha in the verdict; the observed
        # worktree head still lets the scheduler reach Validating -> Failed.
        self.assertEqual((entry['schedulerState'], entry['ledgerState']), ('Failed', 'Failed'))
        self.assertEqual(entry['scheduler']['lastReason'], 'archive_missing')
        self.assertEqual(report['reconciliation'][0]['completion']['verdict'], 'failed')

    def test_blocked_reconcile_stays_held_while_pending(self):
        self.drive_to_blocked(starts=1)
        self.calls.clear()
        self.run_tick('--execute')
        self.check_state('Blocked')
        # The attempt is re-observed every round but never released.
        self.assertIn('agent.quota.launchOutcome', self.calls)
        self.assertEqual(len(self.creates), 1)

    def test_blocked_reconcile_identity_mismatch_stays_blocked(self):
        self.drive_to_blocked(starts=1)
        self.identity = {'status': 'mismatch', 'expectedPoolId': 'pool',
                         'observedPoolId': 'other'}
        self.run_tick('--execute')
        self.check_state('Blocked')
        self.assertIn('config_mismatch',
                      [stop['code'] for stop in self.store.active_stops()])
        self.assertEqual(len(self.creates), 1)

    def test_blocked_other_reasons_are_not_reobserved(self):
        self.authorize_wide(starts=1)
        self.identity = {'status': 'pending'}
        self.run_tick('--execute')
        self.run_tick('--execute')
        self.check_state('Reconciling')
        self.store.settle(self.entry()['scheduler']['attemptId'], 'Blocked',
                          reason='decision_expired')
        self.calls.clear()
        report = self.run_tick('--execute')
        self.assertEqual(report['reconciliation'], [])
        self.assertNotIn('agent.quota.launchOutcome', self.calls)
        self.assertEqual(self.entry()['schedulerState'], 'Blocked')
        self.assertEqual(len(self.creates), 1)

    def test_blocked_reconcile_dry_run_previews_without_writes(self):
        self.drive_to_blocked(starts=1)
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        self.calls.clear()
        report = self.run_tick()
        self.assertEqual(report['mode'], 'dry-run')
        facts = report['reconciliation'][0]
        self.assertNotIn('agent.quota.launchOutcome', self.calls)
        self.check_state('Blocked')
        self.assertEqual(len(self.creates), 1)

    def test_blocked_reconcile_runtime_rebind_adopts_and_resumes(self):
        self.drive_to_blocked(starts=1)
        self.rebind()
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.check_state('Running')
        recovery = report['reconciliation'][0]['recovery']
        self.assertEqual((recovery['verdict'], recovery['runtimeId'],
                          recovery['previousRuntimeId']), ('adopted', 'rt2', 'rt'))
        self.assertEqual(entry['scheduler']['worktree']['runtimeRecovery']['runtimeId'], 'rt2')
        self.assertEqual(len(self.creates), 1)

    def test_reconcile_only_recovers_blocked_attempt(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.authorize_wide(starts=1)
        self.identity = {'status': 'pending'}
        self.run_tick('--execute')
        params = self.creates[0][0]
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.run_tick('--execute')
        self.at += 16 * 60 * 1000
        self.refresh_quota()
        self.run_tick('--execute')
        self.check_state('Blocked')
        self.status = 'idle'
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        report = self.run_reconcile_only()
        self.assertEqual(report['mode'], 'reconcile-only')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(report['reconciliation'][0]['completion']['settled'],
                         'ReadyForReview')
        self.assertEqual(len(self.creates), 1)

    def test_reconcile_only_standalone_unverified_never_settles_on_turn_end(self):
        # Review finding (#445): a standalone rpc.py attempt has no scheduler
        # row, so nothing ever verifies its launch identity. A finished turn
        # must not settle it past the identity gate just because evidence is
        # present.
        wt, base = self.make_repo()
        adir = self.root / 'archive' / 'issue-1-standalone-pending'
        ref = self.make_standalone_running(wt, base, archive_dir=adir, state='Reconciling')
        head = self.write_change(wt)
        self.write_verification(adir, wt, head)
        self.status = 'idle'
        self.identity = {'status': 'pending'}

        report = self.run_reconcile_only()
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Reconciling')
        self.assertNotIn('completion', report['reconciliation'][0])

    def test_partial_settlement_recovers_ledger_from_unconfirmed(self):
        # Review finding (#445): the scheduler can commit Validating before the
        # ledger mirror advances from Unconfirmed. The next round must finish
        # the settlement along the ledger's legal edges instead of stranding
        # the slot.
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.authorize_wide(starts=1)
        self.identity = {'status': 'pending'}
        self.run_tick('--execute')
        params = self.creates[0][0]
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.status = 'idle'
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        aid = self.entry()['scheduler']['attemptId']
        ref = {'taskKey': self.entry()['taskKey'], 'attemptId': aid}
        original = tick.ledger.transition

        def crash_on_reconcile(root, target, to, **kwargs):
            if to == 'Reconciling':
                raise OSError('simulated crash between store writes')
            return original(root, target, to, **kwargs)

        with patch.object(tick.ledger, 'transition', side_effect=crash_on_reconcile):
            with self.assertRaises(OSError):
                self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('Validating', 'Unconfirmed'))

        report = self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(report['reconciliation'][0]['completion']['settled'],
                         'ReadyForReview')

    # --------------------------- crash-consistent commit order (#565)

    class _Crash(BaseException):
        """A kill -9 stand-in: propagates through every ``except Exception``."""

    def seed_never_sent_terminal(self):
        """Attempt A: committed, then ``start`` refused — a clean never-sent abort.

        Leaves a terminal ``Cancelled``/``never_started`` scheduler row with
        ``allowAutoRetry`` and a mirrored ledger Cancelled, so the next
        candidate is a genuine new-generation retry.
        """
        def refusing(store_self, attempt_id, **kwargs):
            raise tick.scheduler.SchedulerError('injected_start_refusal')

        with patch.object(tick.scheduler.SchedulerStore, 'start', refusing):
            report = self.run_tick('--execute')
        result = report['result']
        # Issue #566: an unclassified start refusal is an unknown result —
        # the round freezes the repo domain while the aborted attempt is
        # still a clean never-sent Cancelled row.
        self.assertEqual((result['action'], result['reason']),
                         ('paused', 'outcome_unknown'))
        cancelled = [row for row in self.store.attempts()
                     if row['state'] == 'Cancelled']
        self.assertEqual(len(cancelled), 1)
        row = cancelled[0]
        self.assertEqual((row['termination'], row['allowAutoRetry']),
                         ('never_started', True))
        self.assertEqual(self.creates, [])
        # Operator resume clears the freeze so the recovery ticks proceed.
        self.store.resume(scope='repo', target=self.auth['repo'],
                          actor='operator', reason='test resume',
                          recovery_basis='injected refusal was determinate',
                          recheck=lambda: True)
        return row['attemptId']

    def crash_then_recover(self, inject):
        """Inject a hard crash mid-commit, then let the next tick recover.

        Returns ``(crashed_attempt_id, recovery_report)``. The recovering
        tick must abort the Reserved row (refund + license release + ledger
        cancel) and still launch the retry exactly once.
        """
        self.authorize(starts=3)
        previous = self.seed_never_sent_terminal()
        key = tick.scheduler.task_key_for(self.auth['repo'],
                                          self.auth['providerIdentity'], 1)
        with inject():
            with self.assertRaises(self._Crash):
                self.run_tick('--execute')
        crashed = [row for row in self.store.attempts()
                   if row['state'] == 'Reserved']
        self.assertEqual(len(crashed), 1)
        crashed_id = crashed[0]['attemptId']
        self.assertNotEqual(crashed_id, previous)
        # First tick after the crash: recovery aborts the Reserved row, then
        # the occupancy-release tick boundary holds the launch one round.
        recovered = self.run_tick('--execute')
        self.assertNotEqual(recovered['result'].get('action'), 'launched')
        row = self.store.attempt(crashed_id)
        self.assertEqual((row['state'], row['termination'], row['refunded']),
                         ('Cancelled', 'never_started', True))
        self.assertEqual(self.creates, [])
        # Next tick: the retry launches exactly once.
        report = self.run_tick('--execute')
        result = report['result']
        self.assertEqual(result['action'], 'launched')
        self.assertNotEqual(result['attemptId'], crashed_id)
        self.assertEqual(len(self.creates), 1)
        # Exactly one counted start survives: the recovered attempt refunded,
        # the delivered one counts once — no double debit.
        self.assertEqual(self.store.authorization()['startsUsed'], 1)
        # The crashed attempt's license was released at abort; the delivered
        # attempt consumed a fresh single-use license.
        licenses = self.store.issue_retries(key)
        self.assertEqual(
            sorted((item['prevAttemptId'], item['status']) for item in licenses),
            sorted([(previous, 'released'), (crashed_id, 'consumed')]))
        return crashed_id, report

    def test_crash_after_sqlite_reserve_recovers_and_retries_once(self):
        # Point 1: SQLite reserve committed; the process dies before the
        # ledger reserve inside commit_request.
        def inject():
            def boom(self_round, request, **kwargs):
                raise self._Crash('crash before ledger reserve')
            return patch.object(tick.Round, 'commit_request', boom)

        self.crash_then_recover(inject)

    def test_crash_after_ledger_reserve_recovers_and_retries_once(self):
        # Point 2: the ledger Reserved row exists; the process dies before
        # the per-attempt intent file is written.
        real_record = tick.ledger.record_attempt_evidence

        def inject():
            def crashing(root, ref, name, value):
                if name == 'intent':
                    raise self._Crash('crash after ledger reserve')
                return real_record(root, ref, name, value)
            return patch.object(tick.ledger, 'record_attempt_evidence', crashing)

        crashed_id, _ = self.crash_then_recover(inject)
        # The orphaned ledger Reserved was cancelled by the same recovery.
        ref = {'taskKey': tick.scheduler.task_key_for(
                   self.auth['repo'], self.auth['providerIdentity'], 1),
               'attemptId': crashed_id}
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Cancelled')

    def test_crash_after_intent_recovers_and_retries_once(self):
        # Point 3: intent evidence is durable; the process dies before the
        # SQLite start commit grants send rights.
        def inject():
            def crashing(store_self, attempt_id, **kwargs):
                raise self._Crash('crash after intent, before start')
            return patch.object(tick.scheduler.SchedulerStore, 'start', crashing)

        crashed_id, _ = self.crash_then_recover(inject)
        ref = {'taskKey': tick.scheduler.task_key_for(
                   self.auth['repo'], self.auth['providerIdentity'], 1),
               'attemptId': crashed_id}
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Cancelled')

    def test_crash_after_start_reconciles_without_resend(self):
        # Point 4: SQLite start committed (send rights granted, license
        # consumed); the process dies before the RPC. The next tick must
        # treat the attempt as possibly-sent: read-only reconcile proves
        # never_started, refunds once, and never resends or re-claims.
        self.authorize(starts=2)
        previous = self.seed_never_sent_terminal()
        key = tick.scheduler.task_key_for(self.auth['repo'],
                                          self.auth['providerIdentity'], 1)

        def crashing_launch(self_round, request):
            raise self._Crash('crash after start, before RPC')

        with patch.object(tick.Round, 'launch', crashing_launch):
            with self.assertRaises(self._Crash):
                self.run_tick('--execute')
        crashed = [row for row in self.store.attempts()
                   if row['state'] == 'Starting']
        self.assertEqual(len(crashed), 1)
        crashed_id = crashed[0]['attemptId']
        self.assertEqual(self.creates, [])
        # Reconcile-only: with no recorded workspace the host cannot prove
        # never_started, so the attempt stays in reconciliation — occupancy
        # retained, nothing resent, no refund, license stays consumed.
        self.terminal_missing = True
        self.is_running_agent = False
        report = self.run_tick('--execute')
        self.assertNotEqual(report['result'].get('action'), 'launched')
        self.assertEqual(self.creates, [])
        facts, = report['reconciliation']
        self.assertEqual(facts['attemptId'], crashed_id)
        self.assertEqual(facts.get('error'), 'worktree_not_unique')
        row = self.store.attempt(crashed_id)
        self.assertIn(row['state'], ('Starting', 'Unconfirmed', 'Reconciling'))
        self.assertEqual(row['reservation'], 'held')
        self.assertEqual(self.store.authorization()['startsUsed'], 1)
        licenses = self.store.issue_retries(key)
        self.assertEqual(
            [(item['prevAttemptId'], item['claimedAttemptId'], item['status'])
             for item in licenses],
            [(previous, crashed_id, 'consumed')])
        # Repeated rounds keep it reconcile-only: never a silent resend.
        again = self.run_tick('--execute')
        self.assertNotEqual(again['result'].get('action'), 'launched')
        self.assertEqual(self.creates, [])

    def test_pause_between_commit_and_start_aborts_without_send(self):
        # Pause lands after the ledger commit but before SQLite start: the
        # reservation is aborted with never-sent proof, nothing is sent, and
        # the counted start is refunded exactly once.
        self.authorize(starts=2)
        previous = self.seed_never_sent_terminal()
        real_start = tick.scheduler.SchedulerStore.start

        def pausing_start(store_self, attempt_id, **kwargs):
            self.store.pause(scope='pool', target='pool', code='user_pause',
                             reason='operator pause', recovery_basis='test')
            return real_start(store_self, attempt_id, **kwargs)

        with patch.object(tick.scheduler.SchedulerStore, 'start', pausing_start):
            report = self.run_tick('--execute')
        result = report['result']
        self.assertEqual(result['action'], 'no_launch')
        row = self.store.attempt(result['attemptId'])
        self.assertEqual((row['state'], row['termination'], row['refunded']),
                         ('Cancelled', 'never_started', True))
        self.assertEqual(self.creates, [])
        self.assertEqual(self.store.authorization()['startsUsed'], 0)
        key = tick.scheduler.task_key_for(self.auth['repo'],
                                          self.auth['providerIdentity'], 1)
        licenses = self.store.issue_retries(key)
        self.assertEqual(
            sorted((item['prevAttemptId'], item['status']) for item in licenses),
            [(previous, 'released')])

    def test_556_retry_after_safe_terminal_cancel_launches_once(self):
        # #556 regression: a cancelled, retry-allowed, workspace-disposed
        # attempt must not block the next generation on legacy intent files.
        wt, head, params = self.drive_repo_to_blocked(starts=3)
        entry = self.entry()
        aid, task_key = entry['scheduler']['attemptId'], entry['taskKey']
        # Operator cancel with proven exit + explicit retry permission.
        tick.ops.cancel(str(self.state), aid, termination='exited',
                        proof='audit: agent terminal exited',
                        reason='operator cancel for retry', allow_auto_retry=True)
        row = self.store.attempt(aid)
        self.assertEqual((row['state'], row['termination'], row['allowAutoRetry']),
                         ('Cancelled', 'exited', True))
        # Pre-v3 per-issue intent files: read-only evidence, never rewritten.
        legacy = {'params': {'repo': self.auth['repo'], 'linkedIssue': 1,
                             'clientMutationId': aid,
                             'linkedTaskSourceContext': {
                                 'providerIdentity': self.auth['providerIdentity']}}}
        legacy_path = self.state / (task_key + '.json')
        legacy_path.write_text(json.dumps(legacy))
        (self.state / (task_key + '.response.json')).write_text(
            json.dumps({'ok': True, 'result': {}}))
        legacy_bytes = {p.name: p.read_bytes() for p in self.state.glob(task_key + '*')}
        # Fresh read-only observations satisfy the disposition/process proofs.
        self.tree['isArchived'] = True
        self.is_running_agent = False
        self.status = 'idle'
        before = len(self.creates)
        report = self.run_tick('--execute')
        result = report['result']
        self.assertEqual(result['action'], 'launched')
        self.assertNotEqual(result['attemptId'], aid)
        self.assertEqual(len(self.creates), before + 1)
        # The old intent files are untouched and still parse.
        for name, raw in legacy_bytes.items():
            self.assertEqual((self.state / name).read_bytes(), raw)
            json.loads(raw)
        # The next round sees a live attempt: no duplicate send. Restore the
        # running-agent facts first so the new attempt settles as live, not
        # cancelled-and-retried again.
        self.is_running_agent = True
        self.status = 'working'
        again = self.run_tick('--execute')
        self.assertNotEqual(again['result'].get('action'), 'launched')
        self.assertEqual(len(self.creates), before + 1)
        self.assertNotIn(self.store.attempt(result['attemptId'])['state'],
                         tick.ledger.TERMINAL_STATES)

    # ------------------------------------------- cross-restart gone terminal (#474)

    def drive_repo_to_blocked(self, *, starts=2, write_change=True):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.authorize_wide(starts=starts)
        self.identity = {'status': 'pending'}
        self.run_tick('--execute')
        params = self.creates[0][0]
        head = self.write_change(wt) if write_change else None
        self.run_tick('--execute')
        self.check_state('Reconciling')
        self.at += 16 * 60 * 1000
        self.refresh_quota()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Blocked')
        self.assertEqual(self.entry()['scheduler']['lastReason'], 'reconcile_blocked')
        return wt, head, params

    def test_cross_restart_gone_terminal_settles_ready_for_review(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.write_verification(self.archive_dir(params), wt, head)
        self.unblock_issue2()
        self.terminal_missing = True
        self.calls.clear()
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'held',
                                              'executionSlot': 'released',
                                              'reservation': 'settled'})
        facts = report['reconciliation'][0]
        self.assertEqual(facts['recovery']['verdict'], 'adopted')
        self.assertEqual(facts['terminal'], {'handle': 'term', 'gone': True})
        self.assertEqual(facts['completion']['settled'], 'ReadyForReview')
        self.assertEqual(facts['completion']['headSha'], head)
        self.assertNotIn('agent.quota.launchOutcome', self.calls)
        again = self.run_tick('--execute', runtime='rt2')
        self.assertEqual(again['result']['action'], 'launched')
        self.assertEqual(self.creates[1][0]['linkedIssue'], 2)

    def test_cross_restart_gone_terminal_without_evidence_settles_failed(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.assertNotEqual(head, None)
        self.unblock_issue2()
        self.terminal_missing = True
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('Failed', 'Failed'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'released',
                                              'executionSlot': 'released',
                                              'reservation': 'released'})
        self.assertEqual(entry['scheduler']['lastReason'], 'archive_missing')
        self.assertEqual(report['reconciliation'][0]['completion']['settled'], 'Failed')
        again = self.run_tick('--execute', runtime='rt2')
        self.assertEqual(again['result']['action'], 'launched')
        self.assertEqual(self.creates[1][0]['linkedIssue'], 2)

    def test_cross_restart_gone_terminal_settles_running_attempt(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.unblock_issue2()
        params = self.launched(starts=2)
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.terminal_missing = True
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'held',
                                              'executionSlot': 'released',
                                              'reservation': 'settled'})
        facts = report['reconciliation'][0]
        self.assertEqual(facts['terminal'], {'handle': 'term', 'gone': True})
        self.assertEqual(facts['completion']['settled'], 'ReadyForReview')
        self.assertEqual(len(self.creates), 1)

    def test_cross_restart_exited_process_settles_ready_for_review(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.write_verification(self.archive_dir(params), wt, head)
        self.status = 'idle'
        self.is_running_agent = False
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(entry['occupancy']['executionSlot'], 'released')
        facts = report['reconciliation'][0]
        self.assertEqual(facts['completion']['settled'], 'ReadyForReview')
        self.assertEqual(len(self.creates), 1)

    def test_cross_restart_terminal_still_running_stays_blocked(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.write_verification(self.archive_dir(params), wt, head)
        self.status = 'working'
        self.is_running_agent = True
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.check_state('Blocked')
        self.assertEqual(entry['occupancy']['executionSlot'], 'held')
        facts = report['reconciliation'][0]
        self.assertNotIn('completion', facts)
        self.assertEqual(len(self.creates), 1)
        self.assertNotIn('ManualTakeover', [e['detail'].get('toState') or ''
                                            for e in self.store.events()])

    def test_cross_restart_terminal_state_unprovable_stays_blocked(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.write_verification(self.archive_dir(params), wt, head)
        self.terminal_missing = True
        self.terminals_truncated = True
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.check_state('Blocked')
        self.assertEqual(entry['occupancy']['executionSlot'], 'held')
        facts = report['reconciliation'][0]
        self.assertEqual(facts['error'], 'terminal_scope_incomplete')
        self.assertEqual(facts['recovery']['verdict'], 'blocked')
        self.assertEqual(facts['recovery']['reason'], 'terminal_scope_incomplete')
        self.assertEqual(len(self.creates), 1)

    def test_cross_restart_gone_terminal_with_fresh_identity_mismatch_stays_blocked(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.write_verification(self.archive_dir(params), wt, head)
        self.status = 'idle'
        self.is_running_agent = False
        self.identity = {'status': 'mismatch', 'expectedPoolId': 'pool',
                         'observedPoolId': 'other'}
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.check_state('Blocked')
        self.assertEqual(entry['occupancy']['executionSlot'], 'held')
        facts = report['reconciliation'][0]
        self.assertNotIn('settled', facts.get('completion') or {})
        self.assertEqual(len(self.creates), 1)

    def test_cross_restart_other_terminal_in_workspace_stays_blocked(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.write_verification(self.archive_dir(params), wt, head)
        self.terminal_missing = True
        self.extra_terminals = [{'worktreeId': 'repo-test::/test', 'handle': 'term-new'}]
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.check_state('Blocked')
        self.assertEqual(entry['occupancy']['executionSlot'], 'held')
        facts = report['reconciliation'][0]
        self.assertEqual(facts['error'], 'terminal_not_unique')
        self.assertEqual(len(self.creates), 1)

    def test_cross_restart_gone_terminal_without_worktree_stays_blocked(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.write_verification(self.archive_dir(params), wt, head)
        self.terminal_missing = True
        self.tree = {**self.tree, 'path': str(self.root / 'missing-worktree')}
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.check_state('Blocked')
        self.assertEqual(entry['occupancy']['executionSlot'], 'held')
        facts = report['reconciliation'][0]
        self.assertEqual(facts['terminal'], {'handle': 'term', 'gone': True})
        self.assertEqual(facts['completion']['verdict'], 'unknown')
        self.assertEqual(facts['completion']['reason'], 'worktree_unavailable')
        self.assertEqual(len(self.creates), 1)

    def test_observe_gone_terminal_reads_startup_followup(self):
        # issue #498: after a runtime restart the recorded terminal is absent
        # from terminal.list, but the durable delivery record must still be
        # read by the recorded handle instead of skipping the RPC entirely.
        self.tree = self.bound_tree()
        self.terminal_missing = True
        self.startup_followup = {'deliveryId': 'd-1', 'handle': 'term-1',
                                 'outcome': 'readiness_timeout', 'turnObserved': False}
        observation = self.observe_round().observe(
            self.observe_request(),
            {'id': 'repo-test::/test', 'agentTerminalHandle': 'term-1'})
        self.assertEqual(observation['terminal'], {'handle': 'term-1', 'gone': True})
        self.assertEqual(observation['startupFollowup']['outcome'], 'readiness_timeout')
        self.assertEqual(observation['startupFollowup']['deliveryId'], 'd-1')
        self.assertIn('terminal.startupFollowup', self.calls)

    def test_observe_gone_terminal_without_record_omits_startup_followup(self):
        self.tree = self.bound_tree()
        self.terminal_missing = True
        observation = self.observe_round().observe(
            self.observe_request(),
            {'id': 'repo-test::/test', 'agentTerminalHandle': 'term-1'})
        self.assertEqual(observation['terminal'], {'handle': 'term-1', 'gone': True})
        self.assertNotIn('startupFollowup', observation)

    def test_reconcile_blocked_evidence_carries_startup_followup(self):
        # issue #498: the Blocked verdict keeps the host's delivery-phase
        # record in both the scheduler settle event and the ledger transition,
        # so the failed stage survives the restart that hid it.
        self.authorize_wide(starts=1)
        self.identity = {'status': 'pending'}
        launched = self.run_tick('--execute')
        self.assertEqual(launched['result']['state'], 'Unconfirmed')
        self.run_tick('--execute')
        self.check_state('Reconciling')
        self.startup_followup = {'deliveryId': 'd-1', 'handle': 'term',
                                 'outcome': 'readiness_timeout', 'turnObserved': False}
        self.at += 16 * 60 * 1000
        self.refresh_quota()
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Blocked')
        self.assertEqual(entry['scheduler']['lastReason'], 'reconcile_blocked')
        settled = [e for e in self.store.events()
                   if e['kind'] == 'settled' and e['detail'].get('toState') == 'Blocked']
        self.assertEqual(settled[-1]['detail']['evidence']['startupFollowup']['outcome'],
                         'readiness_timeout')
        ref = tick.ledger.attempt_ref(self.creates[0][0])
        task_dir = self.state / 'ledger' / 'tasks' / ref['taskKey']
        transitions = [e for e in tick.ledger._events(task_dir)
                       if e['kind'] == 'transition' and e.get('to') == 'Blocked']
        self.assertEqual(
            transitions[-1]['evidence']['startupFollowup']['deliveryId'], 'd-1')

    # ------------------------------------------------------ reconcile-only & standalone

    def run_reconcile_only(self, *extra_flags):
        return tick.run(['--state-dir', str(self.state), '--metadata', 'fake',
                         '--runtime-id', 'rt', '--reconcile-only', *extra_flags],
                        transport=self.transport, clock=lambda: self.at,
                        monotonic=lambda: self.at / 1000, sleep=self.advance)

    def make_standalone_running(self, wt, base, *, archive_dir=None, attempt_id='standalone-1',
                                state='Running'):
        params = {
            'repo': self.auth['repo'], 'name': 'issue-1-standalone',
            'baseBranch': base, 'linkedIssue': 1,
            'linkedWorkItem': {'provider': 'github', 'type': 'issue', 'number': 1,
                               'title': 'Issue 1',
                               'url': 'https://github.com/example/project/issues/1',
                               'repoId': 'repo-test'},
            'linkedTaskSourceContext': {'kind': 'task-source', 'provider': 'github',
                                        'hostId': 'local', 'projectId': 'project',
                                        'repoId': 'repo-test',
                                        'providerIdentity': self.auth['providerIdentity']},
            'startupAgent': 'pi', 'startupPrompt': 'Implement and test',
            'noParent': True, 'setupDecision': 'skip', 'activate': False,
            'clientMutationId': attempt_id,
        }
        self.tree = {
            'id': 'repo-test::/test', 'repoId': 'repo-test',
            'createdWithAgent': 'pi', 'path': str(wt),
            'linkedWorkItem': params['linkedWorkItem'],
            'linkedTaskSourceContext': params['linkedTaskSourceContext'],
        }
        self.fake.worktrees['worktrees'] = [self.tree]
        ref = tick.ledger.attempt_ref(params)
        task = tick.ledger.task_record(params, baseline={'sha': base, 'source': 'pinned_base'})
        tick.ledger.reserve(self.state, ref, task,
                            {'origin': 'manual', 'runtimeId': 'rt'},
                            archive_dir=str(archive_dir) if archive_dir is not None else None)
        tick.ledger.starting(self.state, ref)
        tick.ledger.record_worktree(self.state, ref, {
            'ok': True, 'result': {'worktree': self.tree, 'agentTerminalHandle': 'term'}})
        if state == 'Reconciling':
            tick.ledger.mark_unconfirmed(self.state, ref, 'launch_outcome_unknown')
            tick.ledger.transition(self.state, ref, 'Reconciling', reason='reconcile_started')
            self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Reconciling')
            return ref
        tick.ledger.record_delivery(self.state, ref, {
            'verdict': 'development_started', 'evidence': {'reason': 'turn-observed'}})
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Running')
        return ref

    def test_reconcile_only_cli_exclusivity_and_optional_authorization(self):
        with self.assertRaises(SystemExit) as ctx:
            tick.run(['--state-dir', str(self.state), '--metadata', 'fake',
                      '--runtime-id', 'rt', '--dry-run', '--reconcile-only'],
                     transport=self.transport)
        self.assertEqual(ctx.exception.code, 2)
        with self.assertRaises(SystemExit) as ctx:
            tick.run(['--state-dir', str(self.state), '--metadata', 'fake',
                      '--runtime-id', 'rt', '--execute', '--reconcile-only'],
                     transport=self.transport)
        self.assertEqual(ctx.exception.code, 2)
        # --dry-run and --execute still require --authorization-file.
        with self.assertRaises(SystemExit) as ctx:
            tick.run(['--state-dir', str(self.state), '--metadata', 'fake',
                      '--runtime-id', 'rt'], transport=self.transport)
        self.assertEqual(ctx.exception.code, 2)
        # --reconcile-only runs cleanly without --authorization-file or GitHub RPCs.
        report = self.run_reconcile_only()
        self.assertEqual(report['mode'], 'reconcile-only')
        self.assertEqual(report['reconciliation'], [])
        self.assertFalse(self.calls)
        self.assertFalse((self.state / tick.scheduler.STORE_RELATIVE).exists())

    def test_reconcile_only_isolation_never_collects_ticks_prepares_or_launches(self):
        wt, head = self.settle_ready()
        self.calls.clear()
        with patch.object(tick.Round, 'collect', side_effect=AssertionError('collect')), \
                patch.object(tick.Round, 'check_candidate',
                             side_effect=AssertionError('check_candidate')), \
                patch.object(tick.Round, 'commit_prepare',
                             side_effect=AssertionError('commit_prepare')), \
                patch.object(tick.Round, 'launch', side_effect=AssertionError('launch')), \
                patch.object(type(self.store), 'tick', side_effect=AssertionError('tick')):
            report = self.run_reconcile_only()
        self.assertEqual(report['mode'], 'reconcile-only')
        self.assertNotIn('result', report)
        self.assertFalse(any(method.startswith('github.') or method == 'agent.quota.recommend'
                             for method in self.calls))
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('ReadyForReview', 'ReadyForReview'))
        self.assertEqual(report['reconciliation'][0]['completion']['settled'], 'ReadyForReview')
        self.assertEqual(len(self.creates), 1)

    def test_reconcile_only_settles_standalone_running_to_ready_for_review_idempotently(self):
        wt, base = self.make_repo()
        adir = self.root / 'archive' / 'issue-1-standalone'
        ref = self.make_standalone_running(wt, base, archive_dir=adir)
        head = self.write_change(wt)
        self.write_verification(adir, wt, head)
        self.status = 'idle'
        self.identity = {'status': 'unknown_launch'}

        report = self.run_reconcile_only()
        self.assertEqual(report['mode'], 'reconcile-only')
        self.assertEqual(len(report['reconciliation']), 1)
        comp = report['reconciliation'][0]['completion']
        self.assertEqual(comp['verdict'], 'ready')
        self.assertEqual(comp['settled'], 'ReadyForReview')
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'ReadyForReview')
        # Never fabricate a scheduler row or database for a standalone rpc.py attempt.
        self.assertFalse((self.state / tick.scheduler.STORE_RELATIVE).exists())
        self.assertNotIn('agent.quota.launchOutcome', self.calls)
        # Visible in decision-center snapshot as ReadyForReview with passing gates.
        gates = tick.evidence.status(self.state, ref['taskKey'])['attempts'][-1]
        self.assertEqual(gates['state'], 'ReadyForReview')
        self.assertTrue(gates['gates']['readyForReview']['ok'])
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        self.assertEqual(view['items'][0]['state'], 'ReadyForReview')
        self.assertEqual(view['items'][0]['head'], head)
        # Repeat reconcile-only is a no-op (idempotent).
        self.calls.clear()
        again = self.run_reconcile_only()
        self.assertEqual(again['mode'], 'reconcile-only')
        self.assertEqual(again['reconciliation'], [])
        self.assertFalse(self.calls)
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'ReadyForReview')

    def test_reconcile_only_settles_standalone_running_to_failed_without_scheduler_row(self):
        wt, base = self.make_repo()
        adir = self.root / 'archive' / 'issue-1-standalone-fail'
        ref = self.make_standalone_running(wt, base, archive_dir=adir)
        head = self.write_change(wt)
        self.write_verification(adir, wt, head, exit_code=1)
        self.status = 'idle'
        self.identity = {'status': 'unknown_launch'}

        report = self.run_reconcile_only()
        comp = report['reconciliation'][0]['completion']
        self.assertEqual(comp['settled'], 'Failed')
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Failed')
        attempt = tick.ledger.read_attempts(self.state, ref['taskKey'])[0]
        self.assertEqual(attempt['failure']['code'], 'verification_failed')
        self.assertFalse((self.state / tick.scheduler.STORE_RELATIVE).exists())
        # Idempotent replay.
        again = self.run_reconcile_only()
        self.assertEqual(again['reconciliation'], [])

    def test_reconcile_only_standalone_missing_archive_dir_keeps_running_fail_closed(self):
        wt, base = self.make_repo()
        ref = self.make_standalone_running(wt, base, archive_dir=None)
        self.write_change(wt)
        self.status = 'idle'
        self.identity = {'status': 'unknown_launch'}

        for _ in range(2):
            report = self.run_reconcile_only()
            self.assertEqual(report['mode'], 'reconcile-only')
            comp = report['reconciliation'][0]['completion']
            self.assertEqual(comp, {'verdict': 'unavailable',
                                    'reason': 'settle_context_missing'})
            self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Running')
            self.assertFalse((self.state / tick.scheduler.STORE_RELATIVE).exists())

    # ------------------------------------------------------ permission decision

    def test_permission_status_escalates_running_attempt_to_needs_decision(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.check_state('Running')
        deadline = self.store.authorization()['deadlineAt']

        self.status = 'permission'
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['decisionRequest'],
                         {'ok': True, 'state': 'NeedsDecision', 'duplicate': False})
        entry = self.check_state('NeedsDecision')
        detail = entry['ledger']['transitions'][-1]['detail']
        self.assertEqual(detail['validUntil'], deadline)
        self.assertEqual(detail['options'], ['continue', 'keep_waiting'])
        self.assertEqual(detail['card']['type'], 'permission')
        self.assertEqual(detail['card']['recommended'], 'continue')
        self.assertEqual(detail['card']['context'],
                         {'worktreeId': 'repo-test::/test', 'terminalHandle': 'term'})

        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        item, = view['items']
        self.assertEqual((item['state'], item['kind']), ('NeedsDecision', 'decision'))
        self.assertEqual(item['decision']['type'], 'permission')
        self.assertEqual(item['decision']['options'], ['continue', 'keep_waiting'])
        self.assertEqual(item['decision']['recommended'], 'continue')
        self.assertEqual(item['decision']['validUntil'], deadline)
        self.assertEqual(item['decision']['context'],
                         {'worktreeId': 'repo-test::/test', 'terminalHandle': 'term'})

        # NeedsDecision is outside ACTIVE; the next tick neither re-reconciles nor refills.
        again = self.run_tick('--execute')
        self.assertEqual(again['reconciliation'], [])
        self.assertEqual(len(self.creates), 1)

    def test_permission_escalation_triggers_under_reconcile_only_with_store(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.check_state('Running')
        self.status = 'permission'
        report = self.run_reconcile_only()
        self.assertEqual(report['reconciliation'][0]['decisionRequest']['state'], 'NeedsDecision')
        self.check_state('NeedsDecision')

    def test_permission_escalation_skips_without_an_unexpired_authorization(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.check_state('Running')
        self.status = 'permission'
        # Past the authorization deadline: escalating would record a decision
        # whose validUntil is already past. Center drops it as expired and tick
        # no longer reconciles NeedsDecision, so the attempt would be stranded.
        self.advance(61)
        report = self.run_reconcile_only()
        self.assertEqual(report['reconciliation'][0]['agentStatus']['status'], 'permission')
        self.assertNotIn('decisionRequest', report['reconciliation'][0])
        self.check_state('Running')

    def test_permission_escalation_skips_non_permission_and_non_running_agent(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.check_state('Running')
        for status, is_running in (
                ('working', True),
                ('idle', True),
                ('done', True),
                ('permission', False),
        ):
            with self.subTest(status=status, is_running=is_running):
                self.status = status
                self.is_running_agent = is_running
                with patch.object(tick.ops, 'request_decision',
                                  wraps=tick.ops.request_decision) as req:
                    report = self.run_tick('--execute')
                self.assertEqual(req.call_count, 0)
                self.assertNotIn('decisionRequest', report['reconciliation'][0])
                self.check_state('Running')

    def test_permission_escalation_skips_when_settle_changes_state_in_same_tick(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.check_state('Running')
        self.status = 'permission'
        self.identity = {'status': 'mismatch', 'poolId': 'pool'}
        with patch.object(tick.ops, 'request_decision',
                          wraps=tick.ops.request_decision) as req:
            report = self.run_tick('--execute')
        self.assertEqual(req.call_count, 0)
        self.assertNotIn('decisionRequest', report['reconciliation'][0])
        self.check_state('Reconciling')

    def test_permission_escalation_skips_when_store_is_absent(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.check_state('Running')
        self.status = 'permission'
        # Dry-run leaves self.store=None and never escalates.
        dry = self.run_tick()
        self.assertEqual(dry['mode'], 'dry-run')
        self.assertEqual(dry['reconciliation'][0]['agentStatus']['status'], 'permission')
        self.assertNotIn('decisionRequest', dry['reconciliation'][0])
        self.check_state('Running')

    def test_permission_escalation_skips_reconcile_only_without_scheduler_store(self):
        wt, base = self.make_repo()
        ref = self.make_standalone_running(wt, base)
        self.status = 'permission'
        report = self.run_reconcile_only()
        self.assertEqual(report['reconciliation'][0]['agentStatus']['status'], 'permission')
        self.assertNotIn('decisionRequest', report['reconciliation'][0])
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Running')
        self.assertFalse((self.state / tick.scheduler.STORE_RELATIVE).exists())

    def test_permission_escalation_on_ledger_only_attempt_when_store_exists(self):
        self.authorize(starts=1)
        wt, base = self.make_repo()
        ref = self.make_standalone_running(wt, base)
        self.status = 'permission'
        report = self.run_reconcile_only()
        self.assertEqual(report['reconciliation'][0]['decisionRequest'],
                         {'ok': True, 'state': 'NeedsDecision', 'duplicate': False})
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'NeedsDecision')
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        item, = view['items']
        self.assertEqual((item['state'], item['kind']), ('NeedsDecision', 'notification'))

    def test_permission_escalation_ops_error_records_code_and_continues_reconcile(self):
        self.authorize(starts=2)
        self.run_tick('--execute')
        self.check_state('Running')
        # Add a second standalone Running attempt on issue 2 so reconcile loops over two tasks.
        wt2, base2 = self.make_repo()
        params2 = {
            'repo': self.auth['repo'], 'name': 'issue-2-standalone',
            'baseBranch': base2, 'linkedIssue': 2,
            'linkedWorkItem': {'provider': 'github', 'type': 'issue', 'number': 2,
                               'title': 'Issue 2',
                               'url': 'https://github.com/example/project/issues/2',
                               'repoId': 'repo-test'},
            'linkedTaskSourceContext': {'kind': 'task-source', 'provider': 'github',
                                        'hostId': 'local', 'projectId': 'project',
                                        'repoId': 'repo-test',
                                        'providerIdentity': self.auth['providerIdentity']},
            'startupAgent': 'pi', 'startupPrompt': 'Implement and test',
            'noParent': True, 'setupDecision': 'skip', 'activate': False,
            'clientMutationId': 'standalone-2',
        }
        tree2 = dict(id='repo-test::/test-2', repoId='repo-test',
                     createdWithAgent='pi', path=str(wt2),
                     linkedWorkItem=params2['linkedWorkItem'],
                     linkedTaskSourceContext=params2['linkedTaskSourceContext'])
        ref2 = tick.ledger.attempt_ref(params2)
        task2 = tick.ledger.task_record(params2, baseline={'sha': base2, 'source': 'pinned_base'})
        tick.ledger.reserve(self.state, ref2, task2,
                            {'origin': 'manual', 'runtimeId': 'rt'})
        tick.ledger.starting(self.state, ref2)
        tick.ledger.record_worktree(self.state, ref2, {
            'ok': True, 'result': {'worktree': tree2, 'agentTerminalHandle': 'term-2'}})
        tick.ledger.record_delivery(self.state, ref2, {
            'verdict': 'development_started', 'evidence': {'reason': 'turn-observed'}})

        tree1 = self.tree
        orig_transport = self.transport

        def multi_transport(metadata, runtime, method, params, timeout):
            if method == 'worktree.show' and params.get('worktree') == 'id:repo-test::/test-2':
                return {'ok': True, 'result': {'worktree': tree2}}
            if method == 'terminal.list' and params.get('worktree') == 'id:repo-test::/test-2':
                return {'ok': True, 'result': {
                    'terminals': [{'worktreeId': 'repo-test::/test-2', 'handle': 'term-2'}],
                    'truncated': False, 'hostScope': self.fake.worktrees['hostScope']}}
            if method == 'terminal.show' and params.get('terminal') == 'term-2':
                return {'ok': True, 'result': {
                    'terminal': {'worktreeId': 'repo-test::/test-2', 'handle': 'term-2'}}}
            if method == 'terminal.agentStatus' and params.get('terminal') == 'term-2':
                return {'ok': True, 'result': {'agentStatus': {
                    'handle': 'term-2', 'isRunningAgent': True, 'status': 'permission'}}}
            self.tree = tree1
            return orig_transport(metadata, runtime, method, params, timeout)

        self.status = 'permission'
        real_request = tick.ops.request_decision
        calls = []

        def flaky_request(*args, **kwargs):
            calls.append(args[1])
            if len(calls) == 1:
                raise tick.ops.OpsError('decision_pending', 'injected')
            return real_request(*args, **kwargs)

        with patch.object(tick.ops, 'request_decision', side_effect=flaky_request):
            report = tick.run(
                ['--state-dir', str(self.state), '--metadata', 'fake',
                 '--runtime-id', 'rt', '--reconcile-only'],
                transport=multi_transport, clock=lambda: self.at,
                monotonic=lambda: self.at / 1000, sleep=self.advance)
        self.assertEqual(len(report['reconciliation']), 2)
        self.assertEqual(report['reconciliation'][0]['decisionRequest'],
                         {'code': 'decision_pending'})
        self.assertEqual(report['reconciliation'][1]['decisionRequest'],
                         {'ok': True, 'state': 'NeedsDecision', 'duplicate': False})

    def sweep_round(self):
        args = SimpleNamespace(state_dir=str(self.state), metadata='fake',
                               runtime_id='rt', status_timeout=30,
                               worktree_limit=200, execute=True)
        return tick.Round(args, self.transport, lambda: self.at,
                          lambda: self.at / 1000, self.advance)

    def failed_attempt_missing_evidence(self):
        """A sent attempt settled Failed with no recorded retry proofs."""
        self.authorize()
        lifecycle = tick.ops.lifecycle
        auth = self.store.authorization()
        key = lifecycle.task_key(self.auth['repo'],
                                 self.auth['providerIdentity'], 1)
        self.store.reserve(
            attempt_id='attempt-old', issue=1, task_key=key, pool_id='pool',
            request={'repo': self.auth['repo'],
                     'providerIdentity': self.auth['providerIdentity'],
                     'runtimeId': 'rt', 'issue': 1, 'poolId': 'pool',
                     'attemptId': 'attempt-old', 'authId': auth['authId']})
        self.store.start('attempt-old')
        self.store.record_launch('attempt-old', {
            'status': 'started',
            'worktree': {'id': 'repo-test::/old',
                         'agentTerminalHandle': 'term-old'}})
        self.store.settle('attempt-old', 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        self.store.settle('attempt-old', 'Failed', reason='development_failed')
        return key

    def test_retry_evidence_sweep_records_proofs_outside_candidate_path(self):
        # Issue #592: a failed task is excluded from planning while
        # allowAutoRetry is unset, so check_candidate's probe never runs for
        # it — the execute tick's bounded sweep must gather the proofs that
        # operator retry approval requires.
        key = self.failed_attempt_missing_evidence()
        self.assertEqual(self.store.retry_authorization(key)['reason'],
                         'process_not_terminated')
        self.is_running_agent = False
        self.fake.worktrees['worktrees'] = [
            {'id': 'repo-test::/old', 'isArchived': True}]
        self.parallel_terminals = {'repo-test::/old': {
            'worktreeId': 'repo-test::/old', 'handle': 'term-old'}}
        self.sweep_round()._probe_retry_evidence_sweep()
        verdict = self.store.retry_authorization(key)
        self.assertEqual((verdict['eligible'], verdict['reason']), (True, None))

    def test_retry_evidence_sweep_is_runtime_scoped_and_never_raises(self):
        key = self.failed_attempt_missing_evidence()
        # Another runtime's pending row is skipped even when its proofs are
        # observable; a broken store read must not break the round either.
        self.is_running_agent = False
        self.fake.worktrees['worktrees'] = [
            {'id': 'repo-test::/old', 'isArchived': True}]
        args = SimpleNamespace(state_dir=str(self.state), metadata='fake',
                               runtime_id='rt-other', status_timeout=30,
                               worktree_limit=200, execute=True)
        tick.Round(args, self.transport, lambda: self.at,
                   lambda: self.at / 1000, self.advance
                   )._probe_retry_evidence_sweep()
        self.assertEqual(self.store.retry_authorization(key)['reason'],
                         'process_not_terminated')
        args.runtime_id = 'rt'
        with patch.object(tick.scheduler.SchedulerStore, 'retry_evidence_pending',
                          side_effect=OSError('db gone')):
            tick.Round(args, self.transport, lambda: self.at,
                       lambda: self.at / 1000, self.advance
                       )._probe_retry_evidence_sweep()

    def test_task_delivery_sweep_shares_sync_pending_and_is_isolated(self):
        # Issue #623: the execute tick's post-round sweep runs the same
        # sync_pending the Center's manual refresh uses — here against a
        # ledger Failed task whose worktree HEAD already sits on main, so
        # the skipped-review manual merge is recorded, and a sweep crash
        # never fails the round.
        repo = self.root / 'repo'
        repo.mkdir()
        git(repo, 'init', '-b', 'main')
        git(repo, 'config', 'user.email', 'test@example.com')
        git(repo, 'config', 'user.name', 'Test')
        base = commit_file(repo, 'app.py', 'base\n', 'base')
        head = commit_file(repo, 'app.py', 'fixed\n', 'fix')
        archive = self.root / 'archive'
        archive.mkdir()
        lifecycle = tick.ops.lifecycle
        request = params('attempt-t1', 77)
        request['baseBranch'] = base
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(
            self.state, ref, lifecycle.task_record(request), {
                'origin': 'auto_refill', 'runtimeId': 'runtime-test',
                'recommendation': {'candidateId': 'pi:default',
                                   'agent': 'pi', 'profile': 'default',
                                   'modelId': 'model', 'poolId': 'pool'},
                'quotaOpening': None, 'retryAuthorized': False},
            archive_dir=str(archive))
        lifecycle.starting(self.state, ref)
        lifecycle.record_delivery(self.state, ref, {
            'verdict': 'development_started', 'evidence': {'reason': 'x'}})
        lifecycle.record_identity(self.state, ref, {
            'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        lifecycle.record_worktree(self.state, ref, {'result': {'worktree': {
            'id': 'wt-t1', 'path': str(repo), 'head': head,
            'branch': 'main', 'createdWithAgent': 'pi'}}})
        evidence.record_change(self.state, ref, change(
            head='d' * 40, attempt='attempt-t1', worktree=str(repo)))
        lifecycle.transition(self.state, ref, 'Failed',
                             reason='verification_failed')

        rnd = self.sweep_round()
        rnd._sync_task_deliveries()
        sync = rnd.report.get('taskDeliverySync')
        self.assertIsNotNone(sync)
        self.assertEqual(sync['merged'][0]['taskKey'], ref['taskKey'])
        flow = taskflow.derive_task_flow(lifecycle.status(self.state, ref['taskKey']))
        self.assertEqual(flow['state'], 'merged')
        self.assertEqual(flow['review'], 'unknown')

        # A crashing sweep is isolated: the round survives and records nothing.
        with patch.object(tick.taskflow, 'sync_pending',
                          side_effect=OSError('ledger gone')):
            rnd2 = self.sweep_round()
            rnd2._sync_task_deliveries()
        self.assertNotIn('taskDeliverySync', rnd2.report)


class MentoredTickTests(TickTests):
    """Issue #526: an explicit mentored grant drives the paired launch lifecycle."""

    MENTOR = 'term-mentor'
    RUN = 'run-mentor-1'

    def setUp(self):
        super().setUp()
        self.mentor_agent_status = 'idle'
        self.run_create_ok = True
        self.run_create_error = None
        self.mentor_create_ok = True
        self.mentor_send_ok = True
        self.worker_send_ok = True
        self.close_ok = True
        self.unbind_ok = True
        self.pair_calls = []
        self.bootstrap_idle = False
        self.worker_formal_sent = False
        self.worker_trace = []
        # Issue #586: the Mentor pane is gated on `terminal.wait --for
        # tui-idle`, and accepted sends carry the host's prompt receipt unless
        # a test opts a terminal out.
        self.mentor_wait_satisfied = True
        self.mentor_wait_outcomes = None
        self.mentor_wait_calls = 0
        self.mentor_agent_status_calls = 0
        self.mentor_running = True
        self.send_prompt_stages = ['input_accepted', 'turn_started']
        self.prompt_receiptless = set()
        # Issue #599: the pair's runtime-row sync is best-effort; calls are
        # recorded apart from pair_calls so the launch/recycle kind sequences
        # stay exact, and the Mentor joins terminal.list once created so
        # _terminal_identity can resolve both halves.
        self.mentor_terminal_live = False
        self.runtime_pair_calls = []
        self.pair_upsert_response = None
        self.pair_patch_response = None
        self.pair_list_response = None
        # The mentored_pairs rows and the worker's Run binding behave like the
        # real host so UI-first releases and stale-id fences are exercised.
        self.runtime_pairs = {}
        self.run_bound = False
        # Issue #594: the Mentor verdict watch reads the pair Run inbox.
        self.mentor_inbox = []
        self.inbox_error = None
        self.inbox_calls = []

    def enable_mentored(self):
        """Opt the authorization and quota snapshot into the mentored pair."""
        self.auth['mentored'] = {'tiers': ['standard']}
        pool2 = self.fake.quota['poolSnapshots']['pool2']
        pool2.update(observedAt=NOW,
                     primaryWindow=window(20, 300, NOW + 3_600_000, NOW),
                     secondaryWindow=window(60, 10080, NOW + 86_400_000, NOW))
        self.config['allowedAgents'] = ['pi', 'codex']
        # Issue #561: the plan's Worker is pinned through autoEvolveCandidate,
        # so the admission read must echo it and the verified launch identity
        # must carry its five fields — same contract as an explicit candidate.
        worker = {key: self.fake.quota['rankedCandidates'][0][key]
                  for key in tick.rpc.CANDIDATE_FIELDS}
        self.fake.quota['autoEvolveCandidate'] = dict(worker)
        self.identity.update(worker)

    def authorize(self, starts=2, scope=None, launch_mode='single'):
        self.store = tick.scheduler.open_store(self.state, clock=lambda: self.at)
        self.store.authorize(repo=self.auth['repo'], runtime_id='rt', max_starts=starts,
                             deadline_at=NOW + 60000,
                             provider_identity=self.auth['providerIdentity'],
                             scope=scope, launch_mode=launch_mode)

    def transport(self, metadata, runtime, method, params, timeout):
        if method == 'worktree.show' and getattr(self, 'worktree_show_response', None) is not None:
            self.calls.append(method)
            return self.worktree_show_response
        if method == 'orchestration.runCreate':
            self.calls.append(method)
            self.pair_calls.append(('runCreate', params))
            if not self.run_create_ok:
                return {'ok': False,
                        'error': self.run_create_error or {'code': 'run_refused'}}
            self.run_bound = True
            return {'ok': True, 'result': {'run': {'id': self.RUN}}}
        if method == 'orchestration.runCurrent':
            self.calls.append(method)
            run = {'id': self.RUN,
                   'kind': 'manual',
                   'objective': 'Mentored pair: test',
                   'retired_at': None} if self.run_bound else None
            return {'ok': True,
                    'result': {'run': run, 'coordinatorPolicy': None}}
        if method == 'terminal.create' and params.get('title') == 'Mentor':
            self.calls.append(method)
            self.pair_calls.append(('mentorCreate', params))
            if not self.mentor_create_ok:
                return {'ok': False, 'error': {'code': 'create_refused'}}
            self.mentor_terminal_live = True
            return {'ok': True, 'result': {'terminal': {
                'handle': self.MENTOR,
                'worktreeId': params['worktree'].removeprefix('id:')}}}
        if method == 'terminal.list':
            response = super().transport(metadata, runtime, method, params, timeout)
            result = response.get('result') or {}
            entries = result.get('terminals')
            if isinstance(entries, list):
                handles = set()
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    handles.add(entry.get('handle'))
                    entry.setdefault('ptyId', 'pty-' + str(entry.get('handle')))
                    entry.setdefault('incarnationId',
                                     'inc-' + str(entry.get('handle')))
                    entry.setdefault('executionHostId', 'local')
                wid = str(params.get('worktree') or 'id:repo-test::/test') \
                    .removeprefix('id:')
                if self.mentor_terminal_live and self.MENTOR not in handles:
                    entries.append({
                        'worktreeId': wid, 'handle': self.MENTOR,
                        'ptyId': 'pty-' + self.MENTOR,
                        'incarnationId': 'inc-' + self.MENTOR,
                        'executionHostId': 'local'})
            return response
        if method == 'orchestration.mentoredPairUpsert':
            self.calls.append(method)
            self.runtime_pair_calls.append(('upsert', params))
            if self.pair_upsert_response is not None:
                return self.pair_upsert_response
            pair = dict(params.get('pair') or {})
            pair['updatedAt'] = self.at
            self.runtime_pairs[pair.get('worktreeId')] = pair
            return {'ok': True, 'result': {'pair': pair}}
        if method == 'orchestration.mentoredPairPatch':
            self.calls.append(method)
            self.runtime_pair_calls.append(('patch', params))
            if self.pair_patch_response is not None:
                return self.pair_patch_response
            row = self.runtime_pairs.get(params.get('worktreeId'))
            if row is None:
                return {'ok': False,
                        'error': {'code': 'mentored_pair_not_found'}}
            if row.get('runId') != params.get('runId'):
                return {'ok': False,
                        'error': {'code': 'mentored_pair_run_mismatch'}}
            row.update(params.get('patch') or {})
            row['updatedAt'] = self.at
            return {'ok': True, 'result': {}}
        if method == 'orchestration.mentoredPairList':
            self.calls.append(method)
            self.runtime_pair_calls.append(('list', params))
            if self.pair_list_response is not None:
                return self.pair_list_response
            wid = params.get('worktreeId')
            pairs = [pair for pair in self.runtime_pairs.values()
                     if not wid or pair.get('worktreeId') == wid]
            return {'ok': True, 'result': {'pairs': pairs}}
        if method == 'terminal.wait':
            self.calls.append(method)
            self.pair_calls.append(('wait', params))
            self.mentor_wait_calls += 1
            outcome = (self.mentor_wait_outcomes.pop(0)
                       if self.mentor_wait_outcomes else
                       {'satisfied': self.mentor_wait_satisfied})
            if 'error' in outcome:
                return {'ok': False, 'error': {'code': outcome['error'],
                                               'message': outcome['error']}}
            wait = {'handle': params['terminal'], 'condition': params.get('for'),
                    'satisfied': outcome['satisfied'], 'status': 'running',
                    'exitCode': None}
            if not outcome['satisfied']:
                wait['blockedReason'] = outcome.get('blockedReason',
                                                   'composer_blocked')
            return {'ok': True, 'result': {'wait': wait}}
        if method == 'terminal.send':
            self.calls.append(method)
            self.pair_calls.append(('send', params))
            accepted = (params['terminal'] == self.MENTOR and self.mentor_send_ok) \
                or (params['terminal'] != self.MENTOR and self.worker_send_ok)
            if params['terminal'] != self.MENTOR and accepted:
                self.worker_formal_sent = True
                self.worker_trace.append('formal-send')
            send = {'handle': params['terminal'], 'accepted': accepted}
            if accepted and self.send_prompt_stages is not None \
                    and params['terminal'] not in self.prompt_receiptless:
                send['prompt'] = {
                    'requestId': 'req-' + params['terminal'],
                    'stages': list(self.send_prompt_stages),
                    'provider': 'unsupported', 'observation': 'unsupported'}
            return {'ok': True, 'result': {'send': send}}
        if method == 'terminal.agentStatus' and params.get('terminal') == self.MENTOR:
            self.calls.append(method)
            self.mentor_agent_status_calls += 1
            return {'ok': True, 'result': {'agentStatus': {
                'handle': self.MENTOR, 'isRunningAgent': self.mentor_running,
                'status': self.mentor_agent_status}}}
        if method == 'terminal.agentStatus' and self.bootstrap_idle:
            self.calls.append(method)
            status = self.status if self.worker_formal_sent else 'idle'
            if params.get('terminal') != self.MENTOR:
                self.worker_trace.append(status)
            return {'ok': True, 'result': {'agentStatus': {
                'handle': params.get('terminal'),
                'isRunningAgent': self.is_running_agent,
                'status': status}}}
        if method == 'terminal.close':
            self.calls.append(method)
            self.pair_calls.append(('close', params))
            if not self.close_ok:
                return {'ok': False, 'error': {'code': 'close_refused'}}
            if params.get('terminal') == self.MENTOR:
                self.mentor_terminal_live = False
            return {'ok': True, 'result': {'close': {'handle': params['terminal']}}}
        if method == 'orchestration.runUnbind':
            self.calls.append(method)
            self.pair_calls.append(('unbind', params))
            if not self.unbind_ok:
                return {'ok': False, 'error': {'code': 'unbind_refused'}}
            # A second unbind of the same Run fences on the stale id, like
            # the real host (runs.test.ts consumer_fenced contract).
            if params.get('from') == 'term':
                if not self.run_bound:
                    return {'ok': False, 'error': {'code': 'consumer_fenced'}}
                self.run_bound = False
            return {'ok': True, 'result': {}}
        if method == 'orchestration.inbox':
            self.calls.append(method)
            self.inbox_calls.append(params)
            if self.inbox_error:
                return {'ok': False, 'error': {'code': self.inbox_error}}
            messages = sorted(self.mentor_inbox,
                              key=lambda message: message.get('sequence') or 0,
                              reverse=True)
            return {'ok': True, 'result': {
                'messages': messages, 'count': len(messages),
                'filter': {'mode': 'run', 'runId': params.get('run')}}}
        return super().transport(metadata, runtime, method, params, timeout)

    def mentored_launch(self, starts=1):
        self.enable_mentored()
        self.authorize(starts=starts, launch_mode='mentored')
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        params, _ = self.creates[0]
        return report['result'], params

    def mentor_receipt(self, attempt_id):
        worktree = self.store.attempt(attempt_id)['worktree']
        return worktree['mentor'], worktree

    def kinds(self):
        return [kind for kind, _ in self.pair_calls]

    def mentor_message(self, verdict, checkpoint, *, seq=1, sender=None,
                       to='term', summary='mentor note', mid=None):
        return {'id': mid or 'msg-%d' % seq, 'run_id': self.RUN,
                'from_handle': sender or self.MENTOR, 'to_handle': to,
                'subject': 'checkpoint: %s' % checkpoint,
                'body': 'verdict: %s\ncheckpoint: %s\n%s' % (verdict, checkpoint, summary),
                'type': 'status', 'sequence': seq, 'created_at': NOW,
                'read': 1, 'delivered_at': NOW, 'payload': {}, 'thread_id': None}

    def worker_checkpoint_message(self, checkpoint, *, seq=1, quote=None):
        body = 'checkpoint: %s\n%sworker waiting for review' % (
            checkpoint, ('%s\n' % quote) if quote else '')
        return {'id': 'worker-cp-%d' % seq, 'run_id': self.RUN,
                'from_handle': 'term', 'to_handle': self.MENTOR,
                'subject': 'checkpoint: %s' % checkpoint,
                'body': body,
                'type': 'status', 'sequence': seq, 'created_at': NOW,
                'read': 1, 'delivered_at': NOW, 'payload': {}, 'thread_id': None}

    def set_mentor_inbox(self, *messages):
        self.mentor_inbox = list(messages)

    def assert_inbox_read(self):
        self.assertTrue(self.inbox_calls)
        self.assertEqual(self.inbox_calls[-1], {'run': self.RUN, 'limit': 200})

    def test_mentored_launch_pairs_terminals_and_delivers_contracts(self):
        result, params = self.mentored_launch()
        # The create carried only the bootstrap; real prompts went via send.
        self.assertEqual(params['startupPrompt'], tick.MENTORED_BOOTSTRAP_PROMPT)
        self.assertNotIn('verification.json', params['startupPrompt'])
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send', 'send'])
        run_params = self.pair_calls[0][1]
        self.assertEqual(run_params['objective'],
                         'Mentored pair: ' + params['name'])
        self.assertEqual(run_params['from'], 'term')
        create_params = self.pair_calls[1][1]
        self.assertEqual(create_params['worktree'], 'id:repo-test::/test')
        self.assertEqual(create_params['startupAgent'], 'codex')
        self.assertEqual(create_params['autoEvolveCandidate'], {
            'candidateId': 'b', 'agent': 'codex', 'profile': 'default',
            'modelId': 'model2', 'poolId': 'pool2'})
        self.assertTrue(create_params['orchestrate'])
        # Issue #587: silent-visible tab create — never the focus-skipping
        # `presentation: 'background'` that split the pane identity on reattach.
        self.assertIs(create_params['surfaceOwner'], False)
        self.assertNotIn('presentation', create_params)
        self.assertEqual(create_params['clientMutationId'],
                         result['attemptId'] + '-mentor')
        # Issue #586: the Mentor prompt waits on the host's own tui-idle
        # readiness verdict, not an agentStatus poll.
        wait_params = self.pair_calls[2][1]
        self.assertEqual(wait_params['terminal'], self.MENTOR)
        self.assertEqual(wait_params['for'], 'tui-idle')
        self.assertTrue(0 < wait_params['timeoutMs'] <= 60_000)
        mentor_send, worker_send = (p for _, p in self.pair_calls[3:5])
        self.assertEqual(mentor_send['terminal'], self.MENTOR)
        self.assertIn(self.RUN, mentor_send['text'])
        self.assertIn('term', mentor_send['text'])
        self.assertIn(tick.MENTOR_MODE_SKILL_PATH, mentor_send['text'])
        self.assertEqual(worker_send['terminal'], 'term')
        self.assertIn(self.RUN, worker_send['text'])
        self.assertIn(self.MENTOR, worker_send['text'])
        self.assertIn('verification.json', worker_send['text'])
        self.assertIn(tick.MENTOR_MODE_CHECKPOINT_PATH, worker_send['text'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        self.assertEqual((mentor['runId'], mentor['mentorHandle'],
                          mentor['workerHandle']), (self.RUN, self.MENTOR, 'term'))
        self.assertEqual(mentor['mentorAgent'], 'codex')
        self.assertEqual(mentor['mentorPoolId'], 'pool2')
        self.assertEqual(mentor['mentorCandidateId'], 'b')
        self.assertEqual(mentor['mentorProfile'], 'default')
        self.assertEqual(mentor['mentorModelId'], 'model2')

    def test_mentored_launch_records_ledger_and_center_launch_metadata(self):
        result, _ = self.mentored_launch()
        entry = self.entry()
        attempt = entry['ledger']
        self.assertEqual(attempt['launchMode'], 'mentored')
        self.assertEqual(attempt['workerPool'], 'pool')
        self.assertEqual(attempt['mentorPool'], 'pool2')
        self.assertEqual(attempt['mentorCandidateId'], 'b')
        self.assertEqual(attempt['mentorProfile'], 'default')
        self.assertEqual(attempt['mentorModelId'], 'model2')
        self.assertIs(attempt['degradedToSingle'], False)
        self.assertIsNone(attempt['degradationReason'])
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        item = view['items'][0]
        self.assertEqual(item['launchMode'], 'mentored')
        self.assertEqual(item['workerPool'], 'pool')
        self.assertEqual(item['mentorPool'], 'pool2')
        self.assertIs(item['degradedToSingle'], False)
        self.assertIsNone(item['degradationReason'])
        report = tick.ops.morning_report(self.state, at=self.at)
        self.assertIn('launchMode=mentored', report)
        self.assertIn('workerPool=`pool`', report)
        self.assertIn('mentorPool=`pool2`', report)

    def test_mentored_heavy_worker_admission_steps_down_one_tier(self):
        # Issue #561: the Worker quota read runs at standard while the Mentor
        # and the recorded dispatch tier stay heavy.
        labeled = dict(issue(1, labels=['agent-ready', 'task-tier:heavy']),
                       type='issue')
        self.fake.issues[0] = labeled
        self.fake.pr_states[1] = labeled
        self.auth['mentored'] = {'tiers': ['heavy']}
        pool2 = self.fake.quota['poolSnapshots']['pool2']
        pool2.update(observedAt=NOW,
                     primaryWindow=window(20, 300, NOW + 3_600_000, NOW),
                     secondaryWindow=window(60, 10080, NOW + 86_400_000, NOW))
        self.config['allowedAgents'] = ['pi', 'codex']
        worker = {key: self.fake.quota['rankedCandidates'][0][key]
                  for key in tick.rpc.CANDIDATE_FIELDS}
        self.fake.quota['autoEvolveCandidate'] = dict(worker)
        self.identity.update(worker)
        standard = copy.deepcopy(self.fake.quota)
        standard['taskTier'] = 'standard'
        heavy = copy.deepcopy(self.fake.quota)
        heavy['taskTier'] = 'heavy'
        heavy['rankedCandidates'] = [dict(heavy['rankedCandidates'][1])]
        heavy['selectedCandidateId'] = 'b'
        seen = []

        def router(params):
            seen.append(params.get('taskTier'))
            return heavy if params.get('taskTier') == 'heavy' else standard

        self.fake.quota_router = router
        self.authorize(starts=1, launch_mode='mentored')
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        attempt = self.entry()['ledger']
        self.assertEqual(attempt['launchMode'], 'mentored')
        self.assertEqual(attempt['taskTier']['tier'], 'heavy')
        self.assertEqual(attempt['admissionTaskTier']['tier'], 'standard')
        self.assertEqual(attempt['workerPool'], 'pool')
        self.assertEqual(attempt['mentorPool'], 'pool2')
        # collect: untiered + heavy dispatch + standard worker; prepare: standard.
        self.assertEqual(seen, [None, 'heavy', 'standard', 'standard'])
        mentor, _ = self.mentor_receipt(report['result']['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        self.assertEqual(mentor['mentorCandidateId'], 'b')

    def test_mentored_worker_candidate_binds_non_top_candidate(self):
        # Issue #561: the plan's Worker need not be the host's top-1. The
        # standard ranking puts the Mentor candidate first; the Worker is a
        # different model on a different pool of the same agent, and a full
        # execute must still launch Worker=devin:swe-2-flash paired with
        # Mentor=devin:gemini-4-neon.
        neon = {'candidateId': 'devin-neon', 'agent': 'devin',
                'profile': 'default', 'modelId': 'gemini-4-neon',
                'poolId': 'devin_code_plan', 'eligible': True,
                'skipReasons': [], 'summary': 'mentor'}
        flash = {'candidateId': 'devin-flash', 'agent': 'devin',
                 'profile': 'default', 'modelId': 'swe-2-flash',
                 'poolId': 'devin_free_models', 'eligible': True,
                 'skipReasons': [], 'summary': 'worker'}

        def devin_pool(pool_id):
            return {'poolId': pool_id, 'observedAt': NOW, 'source': 'live_quota',
                    'isStale': False, 'activeInFlight': 0,
                    'admission': {'status': 'admitted'},
                    'primaryWindow': window(20, 300, NOW + 3_600_000, NOW),
                    'secondaryWindow': window(60, 10080, NOW + 86_400_000, NOW)}

        decision = quota(selected='devin-neon', taskTier='standard',
                         rankedCandidates=[neon, flash],
                         poolSnapshots={'devin_code_plan': devin_pool('devin_code_plan'),
                                        'devin_free_models': devin_pool('devin_free_models')})
        self.fake.quota = decision
        self.auth['mentored'] = {'tiers': ['standard'],
                                 'workerCandidates': ['devin:swe-2-flash'],
                                 'mentorCandidates': ['devin:gemini-4-neon']}
        self.config['allowedAgents'] = ['pi', 'devin']

        def router(params):
            result = copy.deepcopy(decision)
            candidate = params.get('autoEvolveCandidate')
            if candidate is not None:
                result['autoEvolveCandidate'] = dict(candidate)
                result['selectedCandidateId'] = candidate['candidateId']
            return result

        self.fake.quota_router = router
        self.authorize(starts=1, launch_mode='mentored')
        flash_fields = {key: flash[key] for key in tick.rpc.CANDIDATE_FIELDS}
        neon_fields = {key: neon[key] for key in tick.rpc.CANDIDATE_FIELDS}
        self.identity.clear()
        self.identity.update({'status': 'verified',
                              'poolId': 'devin_free_models', **flash_fields})
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        attempt = self.entry()['ledger']
        self.assertEqual(attempt['launchMode'], 'mentored')
        self.assertEqual(attempt['workerPool'], 'devin_free_models')
        self.assertEqual(attempt['mentorPool'], 'devin_code_plan')
        self.assertEqual(attempt['mentorCandidateId'], 'devin-neon')
        self.assertEqual(attempt['mentorModelId'], 'gemini-4-neon')
        params, _ = self.creates[0]
        self.assertEqual(params['startupAgent'], 'devin')
        self.assertEqual(params['autoEvolveCandidate'], flash_fields)
        creates = {kind: payload for kind, payload in self.pair_calls}
        self.assertEqual(creates['mentorCreate']['startupAgent'], 'devin')
        self.assertEqual(creates['mentorCreate']['autoEvolveCandidate'], neon_fields)
        # The admission recommend carried the bound worker candidate.
        bound = [payload for method, payload in self.fake.calls
                 if method == 'agent.quota.recommend'
                 and payload.get('autoEvolveCandidate') == flash_fields]
        self.assertTrue(bound)

    def test_run_create_failure_degrades_to_single_without_orphans(self):
        self.run_create_ok = False
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(), ['runCreate', 'send'])
        send = self.pair_calls[1][1]
        self.assertEqual(send['terminal'], 'term')
        self.assertIn('single writer', send['text'])
        self.assertIn('verification.json', send['text'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'run_create_refused:run_refused')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertIsNone(mentor['runId'])
        self.assertIsNone(mentor['mentorHandle'])
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_degraded_mentor_launch_records_reason_in_ledger_center_and_report(self):
        self.run_create_ok = False
        result, _ = self.mentored_launch()
        entry = self.entry()
        attempt = entry['ledger']
        self.assertEqual(attempt['launchMode'], 'mentored')
        self.assertEqual(attempt['workerPool'], 'pool')
        self.assertEqual(attempt['mentorPool'], 'pool2')
        self.assertIs(attempt['degradedToSingle'], True)
        self.assertEqual(attempt['degradationReason'],
                         'run_create_refused:run_refused')
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        item = view['items'][0]
        self.assertEqual(item['launchMode'], 'mentored')
        self.assertIs(item['degradedToSingle'], True)
        self.assertEqual(item['degradationReason'], 'run_create_refused:run_refused')
        self.assertEqual(item['mentorPool'], 'pool2')
        report = tick.ops.morning_report(self.state, at=self.at)
        self.assertIn('degradedToSingle=true', report)
        self.assertIn('run_create_refused', report)

    def test_run_create_contract_refusal_keeps_its_code_in_evidence(self):
        self.run_create_ok = False
        self.run_create_error = {
            'code': 'orchestration_migration_required',
            'message': 'This orchestration mutation uses an obsolete contract.',
            'data': {'reason': 'client_contract_missing', 'requiredContractVersion': 1}}
        result, _ = self.mentored_launch()
        expected = ('run_create_refused:orchestration_migration_required:'
                    'client_contract_missing')
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['reason'], expected)
        self.assertEqual(self.entry()['ledger']['degradationReason'], expected)
        report = tick.ops.morning_report(self.state, at=self.at)
        self.assertIn('client_contract_missing', report)

    def test_mentor_terminal_failure_cleans_run_and_degrades(self):
        self.mentor_create_ok = False
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'unbind', 'send'])
        self.assertEqual(self.pair_calls[2][1], {'run': self.RUN, 'from': 'term'})
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'mentor_terminal_refused:create_refused')
        self.assertTrue(mentor['runUnbound'])
        self.assertIsNone(mentor['mentorHandle'])
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_prompt_failure_closes_pair_and_degrades(self):
        self.mentor_send_ok = False
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send',
                          'close', 'unbind', 'send'])
        self.assertEqual(self.pair_calls[4][1], {'terminal': self.MENTOR})
        self.assertLess(self.kinds().index('close'), self.kinds().index('unbind'))
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertTrue(mentor['mentorClosed'])
        self.assertTrue(mentor['runUnbound'])
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_worker_prompt_failure_is_unconfirmed_and_cleans_pair(self):
        self.worker_send_ok = False
        self.enable_mentored()
        self.authorize(launch_mode='mentored')
        self.run_tick('--execute')
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send', 'send',
                          'close', 'unbind', 'send'])
        self.assertLess(self.kinds().index('close'), self.kinds().index('unbind'))
        self.assertEqual(self.entry()['schedulerState'], 'Unconfirmed')

    def mentored_settle(self, starts=1):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        result, params = self.mentored_launch(starts=starts)
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.status = 'idle'
        return result['attemptId'], wt, head

    def test_ready_for_review_preserves_live_mentor_until_delivery_or_terminal_state(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2,
                                                  summary='ship it'))
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        # A later round in ReadyForReview keeps the Mentor TUI and pair Run live.
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        # Accepting the review still keeps the Mentor live until delivery is proven (#628).
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        # Once delivery is proven in the ledger, the Mentor recycles cleanly.
        ref = {'taskKey': self.entry()['taskKey'], 'attemptId': aid}
        evidence.record_merge(self.state, ref, {'merged': True, 'commit': head},
                              at=self.at)
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        self.assertEqual(self.pair_calls[-2][1], {'terminal': self.MENTOR})
        self.assertEqual(self.pair_calls[-1][1], {'run': self.RUN, 'from': 'term'})
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])
        # A later round finds nothing left to recycle: no pair RPCs at all.
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')

    def test_recycle_close_failure_stays_pending_without_unbind(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        tick.ops.record_review(self.state, aid, verdict='rejected',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Rejected')
        self.close_ok = False
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertNotIn('unbind', self.kinds())
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertFalse(recycle['closed'])
        self.assertFalse(recycle['unbound'])
        # Next round retries only the recycle — no observe, no settle.
        self.close_ok = True
        self.calls.clear()
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.kinds(), ['close', 'unbind'])
        self.assertNotIn('terminal.agentStatus', self.calls)
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_fast_bootstrap_ack_idle_still_pairs_and_confirms_formal_turn(self):
        # Issue #576: a fast Worker answers the bootstrap prompt and is already
        # idle on the first status read; delivery must be confirmed on the real
        # Worker prompt, not the bootstrap placeholder.
        self.startup_followup = {'deliveryId': 'd-bootstrap', 'handle': 'term',
                                 'outcome': 'input_accepted', 'turnObserved': False}
        self.bootstrap_idle = True
        self.status = 'working'
        result, _ = self.mentored_launch()
        self.assertEqual(result['state'], 'Running')
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send', 'send'])
        self.assertEqual(self.worker_trace, ['idle', 'formal-send', 'working'])
        self.assertIn('terminal.startupFollowup', self.calls)
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertEqual(entry['ledger']['delivery']['verdict'], 'development_started')

    def test_degraded_pair_confirms_formal_turn_after_fast_bootstrap(self):
        # Issue #576: pair failure sends the single-writer prompt; the degraded
        # Worker is then confirmed on that formal prompt, not on the bootstrap.
        self.run_create_ok = False
        self.startup_followup = {'deliveryId': 'd-bootstrap', 'handle': 'term',
                                 'outcome': 'input_accepted', 'turnObserved': False}
        self.bootstrap_idle = True
        self.status = 'working'
        result, _ = self.mentored_launch()
        self.assertEqual(result['state'], 'Running')
        self.assertEqual(self.kinds(), ['runCreate', 'send'])
        self.assertEqual(self.worker_trace, ['idle', 'formal-send', 'working'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertEqual(entry['ledger']['delivery']['verdict'], 'development_started')

    def test_formal_prompt_without_turn_is_launch_unconfirmed_and_keeps_mentor_receipt(self):
        # Issue #576: when the active pair's formal Worker prompt never starts
        # a turn, the launch is Unconfirmed with no-turn-observed and the pair
        # receipt stays on the attempt for observation/recycle.
        self.startup_followup = {'deliveryId': 'd-bootstrap', 'handle': 'term',
                                 'outcome': 'input_accepted', 'turnObserved': False}
        self.bootstrap_idle = True
        self.status = 'idle'
        self.enable_mentored()
        self.authorize(launch_mode='mentored')
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Unconfirmed')
        self.assertEqual(entry['ledgerState'], 'Unconfirmed')
        attempt = entry['ledger']
        self.assertEqual(attempt['failure']['code'], 'launch_unconfirmed')
        ref = tick.ledger.attempt_ref(self.creates[0][0])
        evidence = tick.ledger.read_attempt_evidence(self.state, ref, 'delivery')
        self.assertEqual(evidence['reason'], 'no-turn-observed')
        worktree = self.store.attempt(attempt['attemptId'])['worktree']
        self.assertEqual(worktree['mentor']['status'], 'active')
        self.assertEqual((worktree['mentor']['runId'], worktree['mentor']['mentorHandle']),
                         (self.RUN, self.MENTOR))
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send', 'send'])

    def test_bootstrap_dead_worker_is_launch_unconfirmed_without_pair(self):
        # Issue #576: a Worker process that never comes up keeps the original
        # launch_unconfirmed contract and never creates a Run or Mentor.
        self.is_running_agent = False
        self.status = 'idle'
        self.enable_mentored()
        self.authorize(launch_mode='mentored')
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Unconfirmed')
        self.assertEqual(entry['ledger']['failure']['code'], 'launch_unconfirmed')
        ref = tick.ledger.attempt_ref(self.creates[0][0])
        evidence = tick.ledger.read_attempt_evidence(self.state, ref, 'delivery')
        self.assertEqual(evidence['reason'], 'agent-not-running')
        self.assertEqual(self.pair_calls, [])

    def test_degraded_pair_settles_without_recycle_calls(self):
        self.run_create_ok = False
        aid, _, _ = self.mentored_settle()
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertFalse(self.pair_calls)
        recycle = (self.store.attempt(aid)['worktree'].get('mentorRecycle') or {})
        self.assertNotEqual(recycle.get('closed'), False)
        self.assertNotEqual(recycle.get('unbound'), False)

    # ------------------------------------------------- issue #594

    def test_mentor_escalate_idle_holds_and_escalates_to_needs_decision(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message(
            'escalate', 'milestone', seq=3,
            summary='review rounds exhausted; authorize a follow-up cycle?'))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        self.assert_inbox_read()
        facts, = report['reconciliation']
        self.assertEqual(facts['mentor']['verdict'], 'escalate')
        self.assertEqual(facts['mentorGate'], 'mentor_escalate')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(facts['mentorDecision']['state'], 'NeedsDecision')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('NeedsDecision', 'NeedsDecision'))
        detail = entry['ledger']['transitions'][-1]['detail']
        self.assertEqual(detail['options'], ['continue'])
        card = detail['card']
        self.assertEqual(card['type'], 'mentor_escalate')
        self.assertEqual(card['context']['mentorMessageKey'], 'id:msg-3')
        self.assertEqual(card['context']['checkpoint'], 'milestone')
        self.assertEqual(card['context']['mentorRunId'], self.RUN)
        self.assertNotIn('close', self.kinds())
        self.assertNotIn('unbind', self.kinds())
        mentor, _ = self.mentor_receipt(aid)
        self.assertEqual(mentor['status'], 'active')

    def test_mentor_escalate_resume_waits_for_newer_verdict_then_settles(self):
        aid, _, _ = self.mentored_settle()
        escalate = self.mentor_message('escalate', 'milestone', seq=3,
                                       summary='needs a human decision')
        self.set_mentor_inbox(escalate)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')
        tick.ops.decide(self.state, aid, choice='continue',
                        decided_by='operator', at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        # The same escalate message must not re-open the card after resume.
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentorGate'], 'mentor_escalate_resolved')
        self.assertNotIn('mentorDecision', facts)
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertNotIn('close', self.kinds())
        # A newer pre-delivery go is the only verdict that may settle.
        self.set_mentor_inbox(
            self.mentor_message('go', 'pre-delivery', seq=4, summary='ship it'),
            escalate)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertNotIn('close', self.kinds())
        self.assertNotIn('unbind', self.kinds())
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])

    def test_mentor_stop_from_rebound_sender_settles_failed_and_recycles(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message(
            'stop', 'milestone', seq=2, sender='term-mentor-2',
            summary='human said stop'))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['completion']['reason'], 'mentor_stopped')
        self.assertEqual(facts['completion']['settled'], 'Failed')
        self.assertEqual(self.entry()['schedulerState'], 'Failed')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_incomplete_checkpoint_idle_holds_then_gone_worker_fails(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'milestone', seq=2))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentorGate'], 'pre_delivery_go_required')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())
        # The Worker terminal disappearing mid-checkpoint is decisive: fail
        # closed and let the normal recycle path release the Mentor pair.
        self.terminal_missing = True
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['completion']['reason'], 'mentor_checkpoint_incomplete')
        self.assertEqual(facts['completion']['settled'], 'Failed')
        self.assertEqual(self.entry()['schedulerState'], 'Failed')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_pending_worker_checkpoint_supersedes_pre_delivery_go(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(
            self.worker_checkpoint_message('pre-delivery', seq=4),
            self.mentor_message('go', 'pre-delivery', seq=3))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentor']['pendingWorkerCheckpoint'], True)
        self.assertEqual(facts['mentorGate'], 'mentor_checkpoint_pending')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_worker_checkpoint_quoting_verdict_still_supersedes_go(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(
            self.worker_checkpoint_message(
                'pre-delivery', seq=4, quote='verdict: go (quoted from Mentor)'),
            self.mentor_message('go', 'pre-delivery', seq=3))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentor']['pendingWorkerCheckpoint'], True)
        self.assertEqual(facts['mentorGate'], 'mentor_checkpoint_pending')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_malformed_or_senderless_mentor_input_never_clears(self):
        aid, _, _ = self.mentored_settle()
        self.pair_calls.clear()
        go = self.mentor_message('go', 'pre-delivery', seq=2)
        cases = {
            'prose verdict': dict(go, body='note: verdict: go later\n'
                                            'checkpoint: pre-delivery\nship it'),
            'unknown verdict': dict(go, body='verdict: go-later\n'
                                             'checkpoint: pre-delivery\nship it'),
            'typo checkpoint stop': dict(
                go, body='verdict: stop\ncheckpoint: typo\nhalt everything'),
            'missing sender': dict(go, from_handle=''),
            'worker sender': dict(go, from_handle='term', subject='worker note'),
            'non-string body': dict(go, body=123),
            'foreign run': dict(go, run_id='run-other'),
        }
        for name, message in cases.items():
            with self.subTest(case=name):
                self.set_mentor_inbox(message)
                report = self.run_tick('--execute')
                facts, = report['reconciliation']
                self.assertEqual(facts['mentor']['verdict'], None)
                self.assertEqual(facts['mentorGate'], 'pre_delivery_go_required')
                self.assertIsNone(facts.get('completion'))
                self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_mentor_inbox_error_fails_closed_even_when_worker_terminal_gone(self):
        aid, _, _ = self.mentored_settle()
        self.inbox_error = 'orchestration_inbox_down'
        self.terminal_missing = True
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentor']['available'], False)
        self.assertEqual(facts['mentorGate'], 'unavailable')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_worker_gone_proof_needs_full_active_pair_evidence(self):
        # #594 + #599 merge semantics: only a fully verified active pair
        # Mentor terminal leaves the gone-proof survivor scan. Degraded
        # residue or any missing/mismatched field keeps it counted as a
        # possible surviving agent, so the Worker absence stays unproven.
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'milestone', seq=2))
        self.terminal_missing = True
        self.pair_calls.clear()
        known = self.store.attempt(aid)['worktree']
        mentor = dict(known['mentor'])
        variants = {
            'degraded': {**mentor, 'status': 'degraded'},
            'empty handle': {**mentor, 'mentorHandle': ''},
            'no run': {**mentor, 'runId': None},
            'other worker': {**mentor, 'workerHandle': 'term-other'},
        }
        for name, broken in variants.items():
            with self.subTest(case=name):
                self.store.record_launch(aid, {'status': 'unconfirmed',
                    'worktree': {**known, 'mentor': broken}})
                report = self.run_tick('--execute')
                facts, = report['reconciliation']
                self.assertEqual(facts['error'], 'terminal_not_unique')
                self.assertIsNone(facts.get('completion'))
                self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_worker_gone_proof_blocked_by_unrelated_terminal(self):
        # Even with a verified active pair, any other same-workspace
        # terminal still blocks the gone proof (#594 + #599 merge).
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'milestone', seq=2))
        self.terminal_missing = True
        self.extra_terminals = [{'worktreeId': 'repo-test::/test',
                                 'handle': 'term-bystander'}]
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['error'], 'terminal_not_unique')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_mentor_recycle_after_cancelled_attempt(self):
        aid, _, _ = self.mentored_settle()
        tick.ops.cancel(self.state, aid, termination='exited',
                        proof='worker process exited', reason='operator cancel',
                        at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Cancelled')
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_mentor_recycle_after_accepted_review_waits_for_delivery_proof(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        # Unproven delivery + active worktree: keep the Mentor TUI live (#628).
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        # Once taskflow records a proven delivery, recycle runs cleanly.
        tick.ledger.record_task_record(
            self.state, self.entry()['taskKey'],
            {'recordType': 'delivery', 'sourceAttemptId': aid,
             'merged': True, 'commit': head, 'headSha': head,
             'targetBranch': 'main', 'actor': 'operator'},
            at=self.at)
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_mentor_recycle_after_accepted_worktree_archived(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.tree['isArchived'] = True
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_mentor_recycle_after_accepted_worktree_gone_and_transient_fails_closed(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.pair_calls.clear()
        # Transient worktree.show failure must fail closed and keep Mentor live.
        self.worktree_show_response = {
            'ok': False, 'error': {'code': 'runtime_timeout'}}
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        # Confirmed absence (selector_not_found) triggers backstop recycle.
        self.worktree_show_response = {
            'ok': False, 'error': {'code': 'selector_not_found'}}
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_mentor_recycle_after_rejected_review(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        tick.ops.record_review(self.state, aid, verdict='rejected',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Rejected')
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    # ------------------------------------------------- issue #586

    def test_mentor_wait_blocked_degrades_without_sending_the_prompt(self):
        # An unsatisfied tui-idle wait means something else owns the Mentor
        # screen; writing anyway would answer it, so the pair degrades.
        self.mentor_wait_outcomes = [{'satisfied': False,
                                      'blockedReason': 'trust_prompt'}]
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait',
                          'close', 'unbind', 'send'])
        self.assertEqual(self.mentor_wait_calls, 1)
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'],
                         'mentor_tui_idle_blocked: trust_prompt')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_wait_timeout_retries_once_then_succeeds(self):
        self.mentor_wait_outcomes = [{'error': 'timeout'},
                                     {'satisfied': True}]
        result, _ = self.mentored_launch()
        self.assertEqual(self.mentor_wait_calls, 2)
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'wait',
                          'send', 'send'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_wait_timeout_exhausts_and_degrades(self):
        self.mentor_wait_outcomes = [{'error': 'timeout'},
                                     {'error': 'timeout'}]
        result, _ = self.mentored_launch()
        self.assertEqual(self.mentor_wait_calls, 2)
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'wait',
                          'close', 'unbind', 'send'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'mentor_wait_refused:timeout')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_wait_timeout_with_dead_process_degrades_without_retry(self):
        # The retry gate mirrors expectedProcessActive: a Mentor whose process
        # is gone must not buy a second wait window (#586).
        self.mentor_wait_outcomes = [{'error': 'timeout'}]
        self.mentor_running = False
        result, _ = self.mentored_launch()
        self.assertEqual(self.mentor_wait_calls, 1)
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait',
                          'close', 'unbind', 'send'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'mentor_process_not_running')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_wait_non_timeout_refusal_does_not_retry(self):
        self.mentor_wait_outcomes = [{'error': 'terminal_handle_stale'}]
        result, _ = self.mentored_launch()
        self.assertEqual(self.mentor_wait_calls, 1)
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'],
                         'mentor_wait_refused:terminal_handle_stale')

    def test_missing_prompt_receipt_fails_closed_on_capable_host(self):
        # A host advertising terminal.prompt-delivery.v1 must return
        # send.prompt; an accepted send without one is a refused delivery,
        # never a silent pass (#586).
        self.prompt_delivery_capability = True
        self.prompt_receiptless = {self.MENTOR}
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send',
                          'close', 'unbind', 'send'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'agent_prompt_not_submitted')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_turn_started_stage_skips_the_status_poll(self):
        # The settled receipt's turn_started stage is the host's own verdict;
        # no agentStatus poll is needed to mark the pair active.
        result, _ = self.mentored_launch()
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        # mentor_agent_status stays 'idle': only the receipt's turn_started
        # stage could have confirmed the turn, so no status poll ran.
        self.assertEqual(self.mentor_agent_status_calls, 0)

    def test_mentor_turn_without_receipt_stage_falls_back_to_status_poll(self):
        # Older hosts return no prompt receipt; the agent status must then
        # show the Mentor mid-turn before the pair may go active.
        self.send_prompt_stages = ['input_accepted']
        self.mentor_agent_status = 'working'
        result, _ = self.mentored_launch()
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        self.assertGreaterEqual(self.mentor_agent_status_calls, 1)

    def test_mentor_turn_never_starting_degrades_the_pair(self):
        self.send_prompt_stages = ['input_accepted']
        self.mentor_agent_status = 'idle'
        self.enable_mentored()
        # The turn-confirm poll runs the full delivery window; the default
        # 60s test authorization would expire mid-poll and mask the degrade.
        self.store = tick.scheduler.open_store(self.state, clock=lambda: self.at)
        self.store.authorize(repo=self.auth['repo'], runtime_id='rt', max_starts=1,
                             deadline_at=NOW + 600000,
                             provider_identity=self.auth['providerIdentity'],
                             launch_mode='mentored')
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send',
                          'close', 'unbind', 'send'])
        mentor, _ = self.mentor_receipt(report['result']['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'agent_turn_not_started')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    # ------------------------------------------------- issue #599

    def runtime_pair_kinds(self):
        return [kind for kind, _ in self.runtime_pair_calls]

    def test_active_pair_upserts_runtime_row_and_recycle_releases_it(self):
        # The launch writes the durable mentored_pairs row; ReadyForReview
        # keeps it active, and terminal-state recycle patches it to released
        # under the same Run guard (#599, #617).
        aid, _, head = self.mentored_settle()
        worker_agent = self.creates[0][0]['startupAgent']
        upserts = [params for kind, params in self.runtime_pair_calls
                   if kind == 'upsert']
        self.assertEqual(len(upserts), 1)
        pair = upserts[0]['pair']
        self.assertEqual(pair['worktreeId'], 'repo-test::/test')
        self.assertEqual(pair['runId'], self.RUN)
        self.assertEqual(pair['source'], 'auto_evolve')
        self.assertEqual(pair['status'], 'active')
        self.assertEqual(pair['layout'], 'split')
        self.assertEqual(pair['workerAgent'], worker_agent)
        self.assertEqual(pair['mentorAgent'], 'codex')
        self.assertEqual(pair['mentorModel'], 'model2')
        self.assertEqual(pair['worker'],
                         {'handle': 'term', 'ptyId': 'pty-term',
                          'incarnationId': 'inc-term',
                          'executionHostId': 'local'})
        self.assertEqual(pair['mentor'],
                         {'handle': self.MENTOR, 'ptyId': 'pty-' + self.MENTOR,
                          'incarnationId': 'inc-' + self.MENTOR,
                          'executionHostId': 'local'})
        mentor, _ = self.mentor_receipt(aid)
        self.assertEqual(mentor['runtimePair'], 'synced')

        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertEqual([p for k, p in self.runtime_pair_calls if k == 'patch'], [])
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        # Delivery still unproven: runtime pair stays active (#628).
        self.assertEqual([p for k, p in self.runtime_pair_calls if k == 'patch'], [])
        self.tree['isArchived'] = True
        self.run_tick('--execute')
        patches = [params for kind, params in self.runtime_pair_calls
                   if kind == 'patch']
        self.assertEqual(len(patches), 1)
        self.assertEqual(patches[0]['worktreeId'], 'repo-test::/test')
        self.assertEqual(patches[0]['runId'], self.RUN)
        self.assertEqual(patches[0]['patch']['status'], 'released')
        self.assertIsInstance(patches[0]['patch']['releasedAt'], int)
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertEqual(recycle['runtimePair'], 'released')

    def test_runtime_pair_sync_tolerates_a_host_without_the_methods(self):
        # An old host answers method_not_found: the pair still launches and
        # recycles, and the receipt records the unsupported markers (#599).
        missing = {'ok': False, 'error': {'code': 'method_not_found'}}
        self.pair_upsert_response = missing
        self.pair_list_response = missing
        aid, _, head = self.mentored_settle()
        mentor, _ = self.mentor_receipt(aid)
        self.assertEqual(mentor['status'], 'active')
        self.assertEqual(mentor['runtimePair'], 'unsupported')

        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.tree['isArchived'] = True
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])
        self.assertEqual(recycle['runtimePair'], 'unsupported')

    def test_runtime_pair_patch_run_mismatch_is_skipped_not_failed(self):
        # A re-enabled pair owns a new Run id; the stale recycle patch is a
        # guarded no-op recorded as skipped, never a recycle failure (#599).
        aid, _, head = self.mentored_settle()
        self.pair_patch_response = {
            'ok': False,
            'error': {'code': 'mentored_pair_run_mismatch'}}
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.tree['isArchived'] = True
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])
        self.assertEqual(recycle['runtimePair'],
                         'skipped:mentored_pair_run_mismatch')

    def test_ui_first_release_is_not_retried_or_rewritten(self):
        # The renderer released first while in ReadyForReview: Mentor terminal
        # gone, the Run already unbound and the runtime row released with its
        # original timestamp. Once the attempt reaches a terminal state,
        # recycle must settle on positive evidence — no repeat unbind (the
        # stale id would fence consumer_fenced forever) and no patch that
        # overwrites the UI's releasedAt (#599, #617).
        aid, _, head = self.mentored_settle()
        wid = 'repo-test::/test'
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')

        self.transport(None, None, 'orchestration.runUnbind',
                       {'run': self.RUN, 'from': 'term'}, 1)
        self.assertFalse(self.run_bound)
        self.mentor_terminal_live = False
        row = self.runtime_pairs[wid]
        row.update(status='released', releasedAt=111, updatedAt=self.at + 1)

        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.pair_calls.clear()
        self.calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        # Only the surface close ran; the unbind was skipped on runCurrent
        # evidence and the release patch on the already-released row.
        self.assertEqual(self.kinds(), ['close'])
        self.assertIn('orchestration.runCurrent', self.calls)
        self.assertNotIn('orchestration.mentoredPairPatch', self.calls)
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])
        self.assertEqual(recycle['unbindDetail'], 'already_unbound')
        self.assertEqual(recycle['runtimePair'], 'already_released')
        self.assertEqual(self.runtime_pairs[wid]['releasedAt'], 111)
        # Settled: a later round owes no pair RPCs at all.
        self.pair_calls.clear()
        self.runtime_pair_calls.clear()
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertFalse(self.runtime_pair_calls)

    def test_explicit_candidate_verified_settles_when_worker_terminal_gone(self):
        # Regression: an explicit autoEvolveCandidate attempt whose launch
        # identity was already verified must still settle to ReadyForReview
        # when the Worker terminal exits before the next tick, rather than
        # deadlocking in Running forever.
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.terminal_missing = True
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertEqual(self.store.attempt(aid)['state'], 'ReadyForReview')

    def test_explicit_candidate_unverified_still_blocks_when_terminal_gone(self):
        # Fail-closed invariant: if the launch identity was never verified
        # against the explicit candidate, a missing terminal must not settle.
        import auto_evolve_settlement as settlement
        row = {
            'attemptId': 'att-1',
            'poolId': 'pool1',
            'identityStatus': 'pending',
            'request': {'agent': 'codex', 'autoEvolveCandidate': {
                'agent': 'codex', 'poolId': 'pool1', 'modelId': 'm1',
            }},
        }
        attempt = {
            'attemptId': 'att-1',
            'worktree': {'terminalHandle': 'term'},
            'identity': {'status': 'pending'},
        }
        facts = {
            'terminal': {'handle': 'term', 'gone': True},
            'completion': {'verdict': 'ready'},
        }
        self.assertFalse(settlement._terminal_gone_settle(row, facts, attempt=attempt))
