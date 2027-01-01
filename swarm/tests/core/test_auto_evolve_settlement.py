"""Completion, turn-evidence, runtime-rebind and cross-restart settlement."""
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


class SettlementTests(TickCase):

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

    def test_cross_restart_proven_dead_extra_terminal_settles_ready_for_review(self):
        # Issue #823: after a runtime restart the new runtime can list
        # terminals that run no agent (shell panes, dead leftovers). A
        # survivor proven agent-free must not hold the gone-terminal
        # settlement; only a live or unproven one keeps the slot.
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.unblock_issue2()
        params = self.launched(starts=2)
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.terminal_missing = True
        self.extra_terminals = [{'worktreeId': 'repo-test::/test',
                                 'handle': 'term-shell'}]
        self.agent_status_overrides['term-shell'] = {
            'isRunningAgent': False, 'status': 'idle'}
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
        self.assertEqual(len(self.creates), 1)

    def test_cross_restart_dead_extra_terminal_without_evidence_fails_no_retry(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.assertNotEqual(head, None)
        self.unblock_issue2()
        self.terminal_missing = True
        self.extra_terminals = [{'worktreeId': 'repo-test::/test',
                                 'handle': 'term-shell'}]
        self.agent_status_overrides['term-shell'] = {'isRunningAgent': False}
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('Failed', 'Failed'))
        self.assertEqual(entry['occupancy'], {'issueClaim': 'released',
                                              'executionSlot': 'released',
                                              'reservation': 'released'})
        self.assertIs(entry['scheduler']['allowAutoRetry'], False)
        self.assertEqual(entry['scheduler']['lastReason'], 'archive_missing')
        self.assertEqual(report['reconciliation'][0]['completion']['settled'],
                         'Failed')
        again = self.run_tick('--execute', runtime='rt2')
        self.assertEqual(again['result']['action'], 'launched')
        self.assertEqual(self.creates[1][0]['linkedIssue'], 2)

    def test_cross_restart_live_extra_terminal_stays_running(self):
        # A surviving terminal with a live agent process is never settled:
        # the Running attempt keeps its slot (issue #823 AC).
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        params = self.launched(starts=2)
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head)
        self.terminal_missing = True
        self.extra_terminals = [{'worktreeId': 'repo-test::/test',
                                 'handle': 'term-agent2'}]
        self.agent_status_overrides['term-agent2'] = {
            'isRunningAgent': True, 'status': 'working'}
        self.rebind()
        report = self.run_tick('--execute', runtime='rt2')
        entry = self.check_state('Running')
        self.assertEqual(entry['occupancy']['executionSlot'], 'held')
        facts = report['reconciliation'][0]
        self.assertEqual(facts['error'], 'terminal_not_unique')
        self.assertNotIn('completion', facts)
        self.assertEqual(len(self.creates), 1)

    def test_cross_restart_unreadable_extra_terminal_stays_blocked(self):
        wt, head, params = self.drive_repo_to_blocked()
        self.write_verification(self.archive_dir(params), wt, head)
        self.terminal_missing = True
        self.extra_terminals = [{'worktreeId': 'repo-test::/test',
                                 'handle': 'term-shell'}]
        self.agent_status_refusals.add('term-shell')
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
