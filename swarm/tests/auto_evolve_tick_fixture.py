"""Shared fixtures for the split auto-evolve lifecycle suites.

``TickCase`` is the single-mode transport/store/repo fixture; ``MentoredTickCase``
adds the orchestration.* and mentor-pair transport plus the mentored helpers.
Neither defines ``test_*`` methods.
"""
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
from auto_evolve_scheduler_fixture import queue
from core.test_auto_evolve_taskflow import commit_file, git


class TickCase(LifecycleCase):

    class _Crash(BaseException):
        """A kill -9 stand-in: propagates through every ``except Exception``."""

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
        self.agent_status_overrides = {}
        self.agent_status_refusals = set()
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        self.turn_evidence = None
        self.turn_evidence_capability = False
        self.terminal_missing = False
        self.extra_terminals = []
        self.terminals_truncated = False
        self.terminal_close_ok = True
        self.terminal_closes = []
        self.terminal_show_response = None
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

    def transport(self, metadata, runtime, method, params, timeout,
                  orchestration_request_id=None):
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
            if self.terminal_show_response is not None:
                return self.terminal_show_response
            result = {'terminal': terminal}
        elif method == 'terminal.close':
            self.terminal_closes.append(params)
            if not self.terminal_close_ok:
                return {'ok': False, 'error': {'code': 'close_refused'}}
            result = {'close': {'handle': params['terminal']}}
        elif method == 'terminal.agentStatus':
            handle = params.get('terminal')
            if handle in self.agent_status_refusals:
                return {'ok': False, 'error': {'code': 'agent_status_refused'}}
            override = self.agent_status_overrides.get(handle) or {}
            result = {'agentStatus': {'handle': handle,
                                      'isRunningAgent': override.get(
                                          'isRunningAgent', self.is_running_agent),
                                      'status': override.get('status', self.status)}}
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
        entry, = tick.ops.collect_status(self.state, at=self.at)['tasks']
        self.assertEqual((entry['schedulerState'], entry['ledgerState']), (state, state))
        self.assertEqual(entry['scheduler']['attemptId'], entry['ledger']['attemptId'])
        self.assertEqual(list(entry['occupancy'].values()), ['held'] * 3)
        return entry

    def remote_baseline_fixture(self, branch):
        remote, old = self.make_repo()
        self.git(remote, 'update-ref', f'refs/heads/{branch}', old)
        checkout = self.root / 'checkout'
        self.git(self.root, 'clone', '-q', str(remote), str(checkout))
        self.repo_path = str(checkout)
        self.config = self.launch_config(drop=('baseBranch',))
        return remote, checkout, old

    def _dispatch_recommend_params(self):
        return [params for method, params in self.fake.calls
                if method == 'agent.quota.recommend'
                and params.get('clientMutationId')]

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

    def brief_path(self):
        (params, _), = self.creates
        return Path(self.config['workDir']) / params['name'] / 'issue-brief.md', params

    def explicit(self):
        row = self.fake.quota['rankedCandidates'][0]
        candidate = {k: row[k] for k in tick.rpc.CANDIDATE_FIELDS}
        self.auth['explicitCandidate'] = self.fake.quota['autoEvolveCandidate'] = candidate
        self.identity.update(candidate)
        return candidate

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
        entry, = tick.ops.collect_status(self.state, at=self.at)['tasks']
        return entry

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

    def unblock_issue2(self):
        self.fake.issues[1] = dict(issue(2), type='issue')
        self.fake.pr_states[2] = issue(2, type='issue')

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


class MentoredTickCase(TickCase):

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
        # Issue #706: durable prompt mutations and the Mentor nudge. A send
        # carrying orchestration_request_id records its receipt once; a
        # replay with the same id+params returns the recorded receipt with
        # `mutation.replayed` and never counts as a second prompt write.
        self.prompt_requests = {}
        self.prompt_replay_stages = {}
        self.prompt_replay_hook = None
        self.orchestration_sends = []
        self.mentor_nudge_error = None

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

    def authorize(self, starts=2, scope=None, launch_mode='single',
                  deadline_ms=60000):
        self.store = tick.scheduler.open_store(self.state, clock=lambda: self.at)
        self.store.authorize(repo=self.auth['repo'], runtime_id='rt', max_starts=starts,
                             deadline_at=NOW + deadline_ms,
                             provider_identity=self.auth['providerIdentity'],
                             scope=scope, launch_mode=launch_mode)

    def transport(self, metadata, runtime, method, params, timeout,
                  orchestration_request_id=None):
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
            prior = (self.prompt_requests.get(orchestration_request_id)
                     if orchestration_request_id is not None else None)
            if prior is not None and prior['params'] == params:
                # Durable replay: observation only, never a resend — the
                # receipt is re-observed and `mutation.replayed` is set.
                stages = self.prompt_replay_stages.get(
                    orchestration_request_id,
                    prior['prompt'].get('stages') if prior['prompt'] else None)
                replay_prompt = None
                if self.prompt_replay_hook is not None:
                    hooked = self.prompt_replay_hook(orchestration_request_id)
                    if isinstance(hooked, dict):
                        replay_prompt = hooked
                    elif hooked is not None:
                        stages = hooked
                replayed_send = dict(prior['send'])
                if replay_prompt is None and isinstance(stages, list):
                    replay_prompt = {**(prior['prompt'] or {}),
                                     'stages': list(stages)}
                if replay_prompt is not None:
                    replayed_send['prompt'] = replay_prompt
                return {'ok': True, 'result': {
                    'send': replayed_send,
                    'mutation': {'requestId': orchestration_request_id,
                                 'replayed': True}}}
            accepted = (params['terminal'] == self.MENTOR and self.mentor_send_ok) \
                or (params['terminal'] != self.MENTOR and self.worker_send_ok)
            if params['terminal'] != self.MENTOR and accepted:
                self.worker_formal_sent = True
                self.worker_trace.append('formal-send')
            send = {'handle': params['terminal'], 'accepted': accepted}
            prompt = None
            stages = self.send_prompt_stages
            if isinstance(stages, dict):
                stages = stages.get(params['terminal'], stages.get('*'))
            if accepted and stages is not None \
                    and params['terminal'] not in self.prompt_receiptless:
                prompt = {
                    'requestId': 'req-' + params['terminal'],
                    'stages': list(stages),
                    'provider': 'unsupported', 'observation': 'unsupported'}
                send['prompt'] = prompt
            result = {'send': send}
            if orchestration_request_id is not None:
                self.prompt_requests[orchestration_request_id] = {
                    'params': dict(params), 'send': dict(send),
                    'prompt': dict(prompt) if prompt else None}
                result['mutation'] = {'requestId': orchestration_request_id,
                                      'replayed': False}
            return {'ok': True, 'result': result}
        if method == 'orchestration.send':
            self.calls.append(method)
            self.orchestration_sends.append(
                {'params': params, 'requestId': orchestration_request_id})
            if self.mentor_nudge_error:
                return {'ok': False, 'error': {'code': self.mentor_nudge_error}}
            return {'ok': True, 'result': {
                'message': {'id': 'nudge-%d' % len(self.orchestration_sends)}}}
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

    def mentored_launch(self, starts=1, deadline_ms=60000):
        self.enable_mentored()
        self.authorize(starts=starts, launch_mode='mentored',
                       deadline_ms=deadline_ms)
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

    def mentored_settle(self, starts=1):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        result, params = self.mentored_launch(starts=starts)
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.status = 'idle'
        return result['attemptId'], wt, head

    def runtime_pair_kinds(self):
        return [kind for kind, _ in self.runtime_pair_calls]
