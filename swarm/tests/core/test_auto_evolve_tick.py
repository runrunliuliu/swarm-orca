"""One live round with native-shaped RPCs and real private stores."""
import hashlib
import io
import json
import stat
import subprocess
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import auto_evolve_center as center
import auto_evolve_cli as cli
import auto_evolve_tick as tick
from auto_evolve_fixture import LifecycleCase
from auto_evolve_plan_fixture import NOW, issue
from core.test_auto_evolve_plan import FakeTransport
from core.test_auto_evolve_scheduler import queue


class TickTests(LifecycleCase):
    def setUp(self):
        super().setUp()
        data = queue(1, 2)
        self.auth = data['authorization']
        self.fake = FakeTransport(quota_decision=data['quotaDecision'])
        self.fake.pr_states[1] = issue(1, type='issue')
        self.fake.issues.append(dict(issue(2, labels=['blocked']), type='issue'))
        self.at = NOW
        self.calls, self.creates = [], []
        self.lost = False
        self.status = 'working'
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        self.state = self.root.resolve() / 'state'
        self.state.mkdir(mode=0o700)
        self.config = {'startupAgent': 'pi', 'startupPrompt': 'Implement and test',
                       'projectId': 'project', 'baseBranch': 'a' * 40,
                       'workDir': str(self.root / 'work'), 'archiveDir': str(self.root / 'archive')}

    def authorize(self, starts=2):
        self.store = tick.scheduler.open_store(self.state, clock=lambda: self.at)
        self.store.authorize(repo=self.auth['repo'], runtime_id='rt', max_starts=starts,
                             deadline_at=NOW + 60000, provider_identity=self.auth['providerIdentity'])

    def transport(self, metadata, runtime, method, params, timeout):
        self.calls.append(method)
        terminal = {'worktreeId': 'repo-test::/test', 'handle': 'term'}
        if method == 'status.get':
            result = {'capabilities': list(tick.CAPABILITIES)}
        elif method == 'repo.show':
            result = {'repo': {'id': 'repo-test'}}
        elif method == 'worktree.create':
            self.creates.append((params, timeout))
            self.tree = dict(id=terminal['worktreeId'], repoId='repo-test',
                             createdWithAgent=params['startupAgent'],
                             path=str(self.wt_path) if getattr(self, 'wt_path', None) else None,
                             linkedWorkItem=params['linkedWorkItem'],
                             linkedTaskSourceContext=params['linkedTaskSourceContext'])
            self.fake.worktrees['worktrees'] = [self.tree]
            if self.lost:
                raise tick.RpcError('runtime_timeout: reconcile; do not resubmit')
            result = {'agentTerminalHandle': 'term', 'worktree': self.tree,
                      'launchReceipt': params.get('autoEvolveCandidate')}
        elif method == 'worktree.show':
            result = {'worktree': self.tree}
        elif method == 'terminal.list':
            result = {'terminals': [terminal], 'truncated': False,
                      'hostScope': self.fake.worktrees['hostScope']}
        elif method == 'terminal.show':
            result = {'terminal': terminal}
        elif method == 'terminal.agentStatus':
            result = {'agentStatus': {'handle': 'term', 'isRunningAgent': True, 'status': self.status}}
        elif method == 'terminal.read':
            result = {}
        elif method == 'agent.quota.launchOutcome':
            result = self.identity
        else:
            return self.fake(metadata, runtime, method, params, timeout)
        return {'ok': True, 'result': result}

    def run_tick(self, *flags):
        auth, config = self.root / 'auth', self.root / 'config'
        auth.write_text(json.dumps(self.auth))
        config.write_text(json.dumps(self.config))
        return tick.run(['--state-dir', str(self.state), '--metadata', 'fake', '--runtime-id', 'rt',
                         '--authorization-file', str(auth), '--launch-file', str(config), *flags],
                        transport=self.transport, clock=lambda: self.at,
                        monotonic=lambda: self.at / 1000, sleep=self.advance)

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

    def test_default_launch_and_readers(self):
        self.authorize(starts=1)
        result = self.run_tick('--execute')['result']
        entry = self.check_state('Running')
        (params, timeout), = self.creates
        self.assertEqual((params['clientMutationId'], timeout), (result['attemptId'], 600))
        self.assertNotIn('autoEvolveCandidate', params)
        self.assertEqual(params['launchSource'], 'auto_evolve')
        self.assertEqual(self.calls[-2:], ['terminal.agentStatus', 'agent.quota.launchOutcome'])
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'start_limit_reached')
        for command in ('status', 'report'):
            with redirect_stdout(io.StringIO()) as output:
                self.assertEqual(cli.main([command, '--state-dir', str(self.state)]), 0)
            self.assertIn('Running', output.getvalue())
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        self.assertEqual(view['items'][0]['occupancy'], entry['occupancy'])
        self.assertEqual(view['runs'][0]['startsUsed'], 1)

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
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'explicit_candidate_mismatch')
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
        self.assertEqual(self.calls[:6], ['worktree.list', 'worktree.show', 'terminal.list',
                                         'terminal.show', 'terminal.agentStatus',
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
                             'explicit_candidate_mismatch')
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
            if method == 'worktree.list' and not failed:
                failed.append(True)
                raise tick.RpcError('runtime_timeout: reconcile; do not resubmit')
            return original(metadata, runtime, method, params, timeout)

        with patch.object(self, 'transport', fail):
            report = self.run_tick('--execute')
        self.assertIn('error', report['reconciliation'][0])
        self.check_state('Running')
        self.assertEqual(len(self.creates), 1)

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

    def launched(self):
        self.authorize(starts=1)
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

    def settle_ready(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched()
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
        self.assertEqual(self.entry()['schedulerState'], 'Running')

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
