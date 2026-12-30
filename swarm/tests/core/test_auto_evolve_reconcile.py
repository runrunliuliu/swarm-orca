"""Reconcile-only and blocked-attempt recovery paths."""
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
from auto_evolve_tick_fixture import TickCase


class ReconcileTests(TickCase):

    def test_trae_requires_worker_event_before_assessment(self):
        self.authorize(starts=1)
        self.config['startupAgent'] = 'trae'
        self.fake.quota['rankedCandidates'][0]['agent'] = 'trae'
        self.fake.quota['traeHookReady'] = True
        self.bind_launch('trae')
        self.run_tick('--execute')
        self.assertEqual(self.launched_agent(), 'trae')
        self.turn_evidence = None
        for self.status in (None, 'idle'):
            facts = self.run_tick('--execute')['reconciliation'][0]
            self.assertEqual(facts['traeHook']['reason'], 'no_hook_record')
            self.assertTrue(facts['traeHook']['nextAction'])
            self.assertNotIn('completion', facts)
            self.check_state('Running')
        self.stale_done('trae')
        facts = self.run_tick('--execute')['reconciliation'][0]
        self.assertTrue(facts['turnEvidence']['ended'])
        self.assertIn('completion', facts)
        self.assertEqual(len(self.creates), 1)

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
