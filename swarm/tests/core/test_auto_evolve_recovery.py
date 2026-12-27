"""Tests for M3 recovery verification, live artifact identity, layered stops,
rollback protection and operational metrics (issue #570).
"""

import hashlib
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path

import auto_evolve_issue_publish as publish
import auto_evolve_recovery as recovery
import auto_evolve_scheduler as scheduler
import auto_evolve_scheduler_fault as scheduler_fault
import auto_evolve_watchdog as watchdog
from deploy import publish_control_plane


def _sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _make_artifact(parent_dir, *, content, commit_sha):
    """Build a real control-plane artifact directory passing inspect_artifact."""
    staging = Path(parent_dir) / ('staging-' + hashlib.sha256(
        (content + commit_sha).encode('utf-8')).hexdigest()[:8])
    staging.mkdir(parents=True, exist_ok=True)
    code_dir = staging / 'code'
    code_dir.mkdir(exist_ok=True)
    target_file = code_dir / 'auto_evolve_scheduler.py'
    target_file.write_text(content, encoding='utf-8')
    entries = [('code/auto_evolve_scheduler.py', _sha256(target_file))]
    source = {
        'layout': 'standalone',
        'repos': {
            'swarm-orca': {'commit': commit_sha, 'dirty': False},
        },
    }
    prov = publish_control_plane.provenance(source)
    build_id = publish_control_plane.build_id(entries, prov)
    final = Path(parent_dir) / ('%s-%s' % (publish_control_plane.ARTIFACT, build_id))
    if final.exists():
        return final, build_id
    staging.rename(final)
    publish_control_plane.write_manifest(final, entries)
    identity = {
        'schemaVersion': publish_control_plane.SCHEMA_VERSION,
        'artifact': publish_control_plane.ARTIFACT,
        'buildId': build_id,
        'copyRuleVersion': publish_control_plane.COPY_RULE_VERSION,
        'installDir': str(final.resolve()),
        'included': [name for name, _ in entries],
        'source': source,
    }
    (final / publish_control_plane.IDENTITY).write_text(
        json.dumps(identity, sort_keys=True, indent=2), encoding='utf-8')
    return final, build_id


class ThreeStateRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name) / 'state'
        self.state_dir.mkdir()
        self.artifacts_dir = Path(self.tmp.name) / 'artifacts'
        self.artifacts_dir.mkdir()
        self.now = 1_700_000_000_000
        self.store = recovery.RecoveryStore(self.state_dir, clock=lambda: self.now)

    def tearDown(self):
        self.tmp.cleanup()

    def test_merged_commit_with_unswitched_control_plane_stays_pending_delivery(self):
        old_art, old_bid = _make_artifact(
            self.artifacts_dir, content='# old scheduler\n', commit_sha='aaaa111')
        new_art, new_bid = _make_artifact(
            self.artifacts_dir, content='# fixed scheduler\n', commit_sha='bbbb222')
        self.assertNotEqual(old_bid, new_bid)
        pointer = self.artifacts_dir / 'current'
        os.symlink(old_art, pointer)

        self.store.open_recovery(
            'ev-1', fault_fingerprint='fp-1', repo='runrunliuliu/swarm-orca',
            fix_commit_sha='bbbb222', expected_build_id=new_bid,
            original_task_key='task-556', at=self.now)
        # Defect verified on fixed commit, but live control plane is still old_art.
        rep = self.store.record_defect_verification(
            'ev-1',
            original_failure_passed=True,
            control_passed=True,
            unknown_side_effects_rejected=True,
            at=self.now + 1000)
        self.assertEqual(rep['verdicts']['defectFixed']['status'], 'verified')
        self.assertEqual(rep['verdicts']['schedulingRecovered']['status'], 'pending_delivery')
        self.assertFalse(rep['fullyResolved'])

        # Even if source commit were identical, buildId mismatch must stay pending_delivery.
        same_commit_art, same_commit_bid = _make_artifact(
            self.artifacts_dir, content='# old bytes same commit\n', commit_sha='bbbb222')
        pointer.unlink()
        os.symlink(same_commit_art, pointer)
        rep = self.store.record_scheduling_round(
            'ev-1', live_artifact_path=pointer,
            has_eligible_candidates=True, has_available_capacity=True,
            launch_proven=True, launch_proof={'attemptId': 'a-1'},
            at=self.now + 2000)
        sched = rep['verdicts']['schedulingRecovered']
        self.assertEqual(sched['status'], 'pending_delivery')
        self.assertEqual(sched['validRounds'], 0)
        self.assertFalse(sched['launchProven'])
        self.assertEqual(sched['liveArtifact']['actualBuildId'], same_commit_bid)
        self.assertEqual(sched['liveArtifact']['reason'], 'artifact_build_id_mismatch')
        self.assertFalse(rep['fullyResolved'])

        # Tampered live artifact also fails closed to pending_delivery.
        (new_art / 'code' / 'auto_evolve_scheduler.py').write_text('# tampered\n')
        pointer.unlink()
        os.symlink(new_art, pointer)
        rep = self.store.record_scheduling_round(
            'ev-1', live_artifact_path=pointer,
            has_eligible_candidates=True, has_available_capacity=True,
            launch_proven=True, at=self.now + 3000)
        self.assertEqual(rep['verdicts']['schedulingRecovered']['status'], 'pending_delivery')
        self.assertEqual(
            rep['verdicts']['schedulingRecovered']['liveArtifact']['reason'],
            'artifact_integrity_failed')

    def test_no_eligible_candidates_marks_pending_observation_not_recovered(self):
        new_art, new_bid = _make_artifact(
            self.artifacts_dir, content='# fixed v2\n', commit_sha='cccc333')
        pointer = self.artifacts_dir / 'current'
        os.symlink(new_art, pointer)

        self.store.open_recovery(
            'ev-obs', fix_commit_sha='cccc333', expected_build_id=new_bid,
            at=self.now)
        for i in range(1, 4):
            rep = self.store.record_scheduling_round(
                'ev-obs', live_artifact_path=pointer,
                has_eligible_candidates=False, has_available_capacity=True,
                launch_proven=False, round_seq=i, at=self.now + i * 1000)
        sched = rep['verdicts']['schedulingRecovered']
        self.assertEqual(sched['validRounds'], 3)
        self.assertFalse(sched['launchProven'])
        self.assertEqual(sched['status'], 'pending_observation')
        self.assertFalse(rep['fullyResolved'])

    def test_recurrence_on_round_3_resets_escalates_manual_without_recursive_rescue(self):
        new_art, new_bid = _make_artifact(
            self.artifacts_dir, content='# fixed v3\n', commit_sha='dddd444')
        pointer = self.artifacts_dir / 'current'
        os.symlink(new_art, pointer)

        self.store.open_recovery(
            'ev-rec', fix_commit_sha='dddd444', expected_build_id=new_bid,
            at=self.now)
        for i in (1, 2):
            rep = self.store.record_scheduling_round(
                'ev-rec', live_artifact_path=pointer,
                has_eligible_candidates=True, has_available_capacity=True,
                launch_proven=(i == 1), launch_proof={'attemptId': 'att-1'},
                round_seq=i, at=self.now + i * 1000)
            self.assertEqual(rep['verdicts']['schedulingRecovered']['status'], 'verifying')

        # Round 3 recurs!
        rep = self.store.record_scheduling_round(
            'ev-rec', live_artifact_path=pointer, recurred=True,
            has_eligible_candidates=True, has_available_capacity=True,
            round_seq=3, at=self.now + 3000)
        sched = rep['verdicts']['schedulingRecovered']
        self.assertEqual(sched['status'], 'manual')
        self.assertEqual(sched['validRounds'], 0)
        self.assertFalse(sched['launchProven'])
        self.assertEqual(sched['recurrenceCount'], 1)
        self.assertEqual(sched['recurrenceOf'], 'ev-rec')
        self.assertFalse(sched['spawnNextRescue'])

        # Subsequent non-recurring rounds do not auto-clear manual escalation.
        rep2 = self.store.record_scheduling_round(
            'ev-rec', live_artifact_path=pointer, recurred=False,
            has_eligible_candidates=True, has_available_capacity=True,
            launch_proven=True, round_seq=4, at=self.now + 4000)
        self.assertEqual(rep2['verdicts']['schedulingRecovered']['status'], 'manual')
        self.assertFalse(rep2['verdicts']['schedulingRecovered']['spawnNextRescue'])

    def test_three_verdicts_are_independent_and_require_real_launch_proof(self):
        new_art, new_bid = _make_artifact(
            self.artifacts_dir, content='# fixed v4\n', commit_sha='eeee555')
        pointer = self.artifacts_dir / 'current'
        os.symlink(new_art, pointer)

        self.store.open_recovery(
            'ev-ind', fix_commit_sha='eeee555', expected_build_id=new_bid,
            original_task_key='task-556', at=self.now)

        # Unknown side effects NOT rejected -> defectFixed is failed.
        rep = self.store.record_defect_verification(
            'ev-ind',
            original_failure_passed=True,
            control_passed=True,
            unknown_side_effects_rejected=False,
            at=self.now + 100)
        self.assertEqual(rep['verdicts']['defectFixed']['status'], 'failed')

        # Fix defect verification.
        rep = self.store.record_defect_verification(
            'ev-ind',
            original_failure_passed=True,
            control_passed=True,
            unknown_side_effects_rejected=True,
            at=self.now + 200)
        self.assertEqual(rep['verdicts']['defectFixed']['status'], 'verified')

        # 3 rounds with candidates & capacity but NO real launch proof -> stays verifying.
        for i in (1, 2, 3):
            rep = self.store.record_scheduling_round(
                'ev-ind', live_artifact_path=pointer,
                has_eligible_candidates=True, has_available_capacity=True,
                launch_proven=False, round_seq=i, at=self.now + i * 1000)
        self.assertEqual(rep['verdicts']['schedulingRecovered']['status'], 'verifying')

        # Round 4 provides real launch proof -> recovered, yet originalTaskHandled stays pending!
        rep = self.store.record_scheduling_round(
            'ev-ind', live_artifact_path=pointer,
            has_eligible_candidates=True, has_available_capacity=True,
            launch_proven=True, launch_proof={'attemptId': 'att-live-1'},
            round_seq=4, at=self.now + 4000)
        self.assertEqual(rep['verdicts']['schedulingRecovered']['status'], 'recovered')
        self.assertEqual(rep['verdicts']['originalTaskHandled']['status'], 'pending')
        self.assertFalse(rep['fullyResolved'])

        # Independently record original task disposition -> now fullyResolved.
        rep = self.store.record_original_task_disposition(
            'ev-ind', disposition='safe_retry',
            evidence={'newAttemptId': 'att-556-r2'}, at=self.now + 5000)
        self.assertEqual(rep['verdicts']['originalTaskHandled']['status'], 'safe_retry')
        self.assertTrue(rep['fullyResolved'])


class LayeredStopSwitchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name) / 'state'
        self.state_dir.mkdir()
        self.now = 1_700_100_000_000
        self.recovery = recovery.RecoveryStore(self.state_dir, clock=lambda: self.now)
        self.sched = scheduler.SchedulerStore(self.state_dir, clock=lambda: self.now)
        self.repo = 'id:repo-swarm-orca'
        self.provider = {
            'provider': 'github', 'host': 'github.com',
            'owner': 'runrunliuliu', 'repo': 'swarm-orca',
        }

    def tearDown(self):
        self.tmp.cleanup()

    def test_zero_tolerance_violation_shuts_down_in_priority_order_and_preserves_evidence(self):
        status = self.recovery.trigger_violation(
            'duplicate_start',
            reason='two active starts detected for same issue',
            evidence={'issue': 556, 'attempts': ['att-1', 'att-2']},
            actor='watchdog',
            at=self.now)
        self.assertEqual(
            status['shutdownOrder'],
            ['emergency_dispatch', 'auto_publish', 'diagnosis'])
        self.assertTrue(status['evidencePreserved'])
        for layer in ('emergency_dispatch', 'auto_publish', 'diagnosis'):
            self.assertTrue(status['layers'][layer]['stopped'])
            self.assertEqual(status['layers'][layer]['violationType'], 'duplicate_start')
            self.assertEqual(
                status['layers'][layer]['evidence'],
                {'issue': 556, 'attempts': ['att-1', 'att-2']})
        # Verify strict timestamp ordering: emergency_dispatch <= auto_publish <= diagnosis.
        t_em = status['layers']['emergency_dispatch']['stoppedAt']
        t_pub = status['layers']['auto_publish']['stoppedAt']
        t_diag = status['layers']['diagnosis']['stoppedAt']
        self.assertLessEqual(t_em, t_pub)
        self.assertLessEqual(t_pub, t_diag)

    def test_stopping_external_writes_blocks_emergency_and_publish_but_allows_readonly_and_reconcile(self):
        # Set up an authorized attempt in scheduler to verify reconcile still works.
        auth = self.sched.authorize(
            repo=self.repo, provider_identity=self.provider,
            runtime_id='rt-1', deadline_at=self.now + 3_600_000,
            max_starts=3, scope={'maxActive': 2}, source='operator',
            at=self.now)
        task_key = scheduler.task_key_for(self.repo, self.provider, 556)
        req = {
            'attemptId': 'att-1', 'issue': 556, 'repo': self.repo,
            'taskKey': task_key, 'poolId': 'pool-a', 'runtimeId': 'rt-1',
            'authId': auth['authId'],
            'providerIdentity': self.provider,
        }
        self.sched.reserve(
            attempt_id='att-1', request=req, issue=556, task_key=task_key,
            pool_id='pool-a', at=self.now + 10)
        self.sched.start('att-1', at=self.now + 20)
        self.sched.record_launch(
            'att-1', {'status': 'unconfirmed', 'reason': 'timeout'},
            at=self.now + 30)

        # Stop external write layers (emergency_dispatch + auto_publish).
        self.recovery.stop_external_writes(
            reason='operator_pause_writes', actor='op', at=self.now + 40)

        # 1. emergency_tick refuses with layer_stopped and NEVER invokes launch.
        launched = []
        tick_res = self.sched.emergency_tick(
            launch=lambda r: launched.append(r) or {'status': 'started'},
            runtime_id='rt-1', at=self.now + 50)
        self.assertEqual(tick_res['action'], 'no_launch')
        self.assertEqual(tick_res['reason'], 'layer_stopped')
        self.assertEqual(launched, [])

        # 2. Publisher.publish AND SchedulerFaultPublisher.publish refuse with zero adapter calls.
        adapter_calls = []

        class FakeAdapter:
            def find_by_marker(self, marker):
                adapter_calls.append(('find', marker))
                return None

            def create_issue(self, payload):
                adapter_calls.append(('create', payload))
                return {'number': 999, 'url': 'https://example.invalid/999'}

        pub = publish.Publisher(self.state_dir, clock=lambda: self.now)
        with self.assertRaises(publish.PublishRefused) as ctx:
            pub.publish(
                candidate={'admission': {'admitted': True}, 'fingerprint': 'fp-x',
                           'mechanism': 'retry_bug'},
                draft_document={}, pass_record={}, authorization={},
                adapter=FakeAdapter(), evidence_version='v1',
                baseline_sha='abc123')
        self.assertEqual(ctx.exception.code, 'layer_stopped')
        self.assertEqual(adapter_calls, [])

        sf_pub = scheduler_fault.SchedulerFaultPublisher(
            self.state_dir, clock=lambda: self.now)
        with self.assertRaises(publish.PublishRefused) as ctx2:
            sf_pub.publish(
                candidate={'admission': {'admitted': True}, 'fingerprint': 'fp-x',
                           'mechanism': 'retry_bug'},
                draft_document={}, pass_record={}, authorization={},
                adapter=FakeAdapter(), evidence_version='v1',
                baseline_sha='abc123')
        self.assertEqual(ctx2.exception.code, 'layer_stopped')
        self.assertEqual(adapter_calls, [])

        # 3. Read-only observation (watchdog.scan & read-only status) STILL SUCCEEDS.
        ro_status = scheduler.SchedulerStore(self.state_dir, read_only=True).status()
        self.assertEqual(ro_status['schemaVersion'], scheduler.SCHEMA_VERSION)
        scan_report = watchdog.scan(self.state_dir, diagnose=False, now=self.now + 60)
        self.assertTrue(scan_report['ok'])

        # 4. Necessary reconciliation STILL SUCCEEDS.
        rec = self.sched.reconcile(
            'att-1', {
                'runtimeId': 'rt-1',
                'attemptId': 'att-1',
                'workspace': {'exists': False},
                'terminal': {'exists': False},
                'delivery': {'status': 'not_sent'},
                'process': {'alive': False},
            },
            at=self.now + 70)
        self.assertIn('state', rec)

    def test_stopping_diagnosis_layer_degrades_watchdog_to_clues_only(self):
        # Seed a pending fault event in watchdog store via synthetic replay/scan.
        wd = watchdog.WatchdogStore(self.state_dir, clock=lambda: self.now)
        with wd._transaction(write=True) as conn:
            conn.execute(
                '''INSERT INTO fault_events(
                       event_key, signal, repo, domain, stage, reason, object,
                       state, episode, first_seen_at, last_seen_at, hit_count,
                       evidence_seqs, detail, updated_at)
                   VALUES ('ek-1', 'repeated_block', 'swarm-orca', 'dom',
                           'prepare', 'intent_exists', 'issue:556',
                           'pending_analysis', 1, ?, ?, 3, '[1,2,3]', '{}', ?)''',
                (self.now, self.now, self.now))

        self.recovery.stop_layer(
            'diagnosis', reason='halt_diagnosis', actor='op', at=self.now + 10)
        runner_calls = []
        cfg = {
            'diagnosis': {'enabled': True, 'model': 'gpt-test', 'agent': 'codex'},
            'dailyAnalysisCap': 4,
        }
        report = watchdog.scan(
            self.state_dir, config=cfg, diagnose=True, now=self.now + 20,
            runner=lambda *a, **k: runner_calls.append((a, k)))
        self.assertTrue(report['ok'])
        self.assertEqual(runner_calls, [])
        self.assertTrue(any(
            item.get('reason') == 'layer_stopped:diagnosis'
            for item in report['analyses']))

    def test_unreadable_recovery_store_fails_closed(self):
        # Corrupt the recovery sqlite file -> layer_stop_state must fail closed.
        self.recovery.path.write_bytes(b'not-a-valid-sqlite-database')
        state = recovery.layer_stop_state(self.state_dir, 'emergency_dispatch')
        self.assertTrue(state['stopped'])
        self.assertTrue(state['failClosed'])
        self.assertEqual(state['reason'], 'recovery_store_unreadable')

        res = self.sched.emergency_tick(
            launch=lambda r: {'status': 'started'},
            runtime_id='rt-1', at=self.now + 100)
        self.assertEqual(res['action'], 'no_launch')
        self.assertEqual(res['reason'], 'layer_stopped')

    def test_resume_layer_requires_positive_recheck(self):
        self.recovery.stop_layer('auto_publish', reason='drill', actor='op', at=self.now)
        self.assertTrue(recovery.is_layer_stopped(self.state_dir, 'auto_publish'))
        with self.assertRaises(recovery.RecoveryError) as ctx:
            self.recovery.resume_layer(
                'auto_publish', actor='op', reason='try',
                recheck=lambda: {'ok': False}, at=self.now + 10)
        self.assertEqual(ctx.exception.code, 'resume_recheck_failed')
        self.assertTrue(recovery.is_layer_stopped(self.state_dir, 'auto_publish'))

        self.recovery.resume_layer(
            'auto_publish', actor='op', reason='verified',
            recheck=lambda: {'ok': True, 'checked': 'clean'}, at=self.now + 20)
        self.assertFalse(recovery.is_layer_stopped(self.state_dir, 'auto_publish'))


class RollbackProtectionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name) / 'state'
        self.state_dir.mkdir()
        self.now = 1_700_200_000_000
        self.recovery = recovery.RecoveryStore(self.state_dir, clock=lambda: self.now)
        self.sched = scheduler.SchedulerStore(self.state_dir, clock=lambda: self.now)
        self.repo = 'id:repo-swarm-orca'
        self.provider = {
            'provider': 'github', 'host': 'github.com',
            'owner': 'runrunliuliu', 'repo': 'swarm-orca',
        }

    def tearDown(self):
        self.tmp.cleanup()

    def test_rollback_drill_stays_readonly_and_manual_when_old_version_cannot_read_new_generations(self):
        auth = self.sched.authorize(
            repo=self.repo, provider_identity=self.provider,
            runtime_id='rt-1', deadline_at=self.now + 3_600_000,
            max_starts=3, scope={'maxActive': 2}, source='operator',
            at=self.now)
        task_key = scheduler.task_key_for(self.repo, self.provider, 570)
        req = {
            'attemptId': 'att-gen-1', 'issue': 570, 'repo': self.repo,
            'taskKey': task_key, 'poolId': 'pool-a', 'runtimeId': 'rt-1',
            'authId': auth['authId'],
            'providerIdentity': self.provider,
        }
        self.sched.reserve(
            attempt_id='att-gen-1', request=req, issue=570, task_key=task_key,
            pool_id='pool-a', at=self.now + 10)
        self.sched.start('att-gen-1', at=self.now + 20)
        self.sched.settle('att-gen-1', 'Running', reason='started',
                          evidence={'delivery': 'development_started',
                                    'identity': {'status': 'verified'}},
                          at=self.now + 25)
        self.sched.settle('att-gen-1', 'Failed', reason='done', at=self.now + 30)

        before_sha = _sha256(self.sched.path)
        drill = self.recovery.rollback_preflight(
            target_schema_version=2,
            target_supports_generations=False,
            actor='op',
            reason='rollback_drill_v4_to_v2',
            at=self.now + 40)

        self.assertFalse(drill['allowRollback'])
        self.assertEqual(drill['mode'], 'read_only')
        self.assertEqual(drill['decision'], 'manual')
        self.assertEqual(drill['reason'], 'old_version_cannot_read_new_generation')
        self.assertTrue(drill['forbidOldWriter'])
        self.assertTrue(drill['forbidDeleteNewRecords'])
        self.assertTrue(drill['recordsPreserved'])
        self.assertEqual(drill['dbSha256Before'], before_sha)
        self.assertEqual(drill['dbSha256After'], before_sha)
        self.assertGreater(drill['newGenerationCount'], 0)
        # External writes were stopped first.
        self.assertTrue(recovery.is_layer_stopped(self.state_dir, 'emergency_dispatch'))
        self.assertTrue(recovery.is_layer_stopped(self.state_dir, 'auto_publish'))
        # Generation record is still intact.
        gen = self.sched.issue_generation(task_key)
        self.assertIsNotNone(gen)
        self.assertEqual(gen['generation'], 1)

    def test_rollback_blocks_when_in_flight_requests_exist_and_allows_when_compatible_drained(self):
        auth = self.sched.authorize(
            repo=self.repo, provider_identity=self.provider,
            runtime_id='rt-1', deadline_at=self.now + 3_600_000,
            max_starts=3, scope={'maxActive': 2}, source='operator',
            at=self.now)
        task_key = scheduler.task_key_for(self.repo, self.provider, 571)
        req = {
            'attemptId': 'att-if-1', 'issue': 571, 'repo': self.repo,
            'taskKey': task_key, 'poolId': 'pool-a', 'runtimeId': 'rt-1',
            'authId': auth['authId'],
            'providerIdentity': self.provider,
        }
        self.sched.reserve(
            attempt_id='att-if-1', request=req, issue=571, task_key=task_key,
            pool_id='pool-a', at=self.now + 10)
        drill_busy = self.recovery.rollback_preflight(
            target_schema_version=scheduler.SCHEMA_VERSION,
            target_supports_generations=True,
            actor='op', reason='check_in_flight', at=self.now + 20)
        self.assertFalse(drill_busy['allowRollback'])
        self.assertEqual(drill_busy['reason'], 'in_flight_requests_present')
        self.assertGreater(drill_busy['inFlightCount'], 0)

        # Drain attempt -> compatible same-schema rollback is allowed.
        self.sched.abort_reservation(
            'att-if-1', reason='cancelled', proof='not_sent', at=self.now + 30)
        drill_ready = self.recovery.rollback_preflight(
            target_schema_version=scheduler.SCHEMA_VERSION,
            target_supports_generations=True,
            actor='op', reason='check_drained', at=self.now + 40)
        self.assertTrue(drill_ready['allowRollback'])
        self.assertEqual(drill_ready['mode'], 'ready')
        self.assertEqual(drill_ready['decision'], 'allow')
        self.assertTrue(drill_ready['recordsPreserved'])

    def test_older_scheduler_writer_fails_closed_before_ddl_on_newer_schema(self):
        # Simulate a newer schemaVersion in scheduler/state.sqlite3.
        conn = sqlite3.connect(str(self.sched.path))
        conn.execute("UPDATE meta SET value = '99' WHERE key = 'schemaVersion'")
        conn.commit()
        conn.close()
        before_sha = _sha256(self.sched.path)

        with self.assertRaises(scheduler.SchedulerError) as ctx:
            scheduler.SchedulerStore(self.state_dir)
        self.assertEqual(ctx.exception.code, 'scheduler_schema_unsupported')
        self.assertEqual(_sha256(self.sched.path), before_sha)


class OperationalMetricsTests(unittest.TestCase):
    def test_metrics_distinguish_unknown_from_real_zero(self):
        # Missing observations and missing/zero denominator -> strictly 'unknown'.
        missing = recovery.compute_metrics(
            timestamps={'firstAnomalyAt': 1000},
            false_positives=0,
            total_alerts=0,
            duplicate_issues=None,
            duplicate_starts=None,
            manual_interventions=None,
            rescue_cost_ms=None)
        for key, value in missing['latenciesMs'].items():
            self.assertEqual(value, 'unknown', msg=key)
        self.assertEqual(missing['falsePositiveRate'], 'unknown')
        self.assertEqual(missing['duplicateIssues'], 'unknown')
        self.assertEqual(missing['duplicateStarts'], 'unknown')
        self.assertEqual(missing['manualInterventions'], 'unknown')
        self.assertEqual(missing['rescueCostMs'], 'unknown')
        self.assertEqual(missing['zeroToleranceBreached'], 'unknown')
        self.assertEqual(
            recovery.compute_metrics(rescue_cost_ms=float('inf'))['rescueCostMs'],
            'unknown')
        self.assertEqual(
            recovery.compute_metrics(rescue_cost_ms=float('nan'))['rescueCostMs'],
            'unknown')

        # Real observed zeros -> 0 / 0.0 / False (never 'unknown').
        real_zero = recovery.compute_metrics(
            timestamps={
                'firstAnomalyAt': 1000,
                'detectedAt': 1000,
                'diagnosedAt': 1000,
                'confirmedAt': 1000,
                'launchedAt': 1000,
                'recoveredAt': 1000,
            },
            false_positives=0,
            total_alerts=10,
            duplicate_issues=0,
            duplicate_starts=0,
            manual_interventions=0,
            rescue_cost_ms=0)
        for key, value in real_zero['latenciesMs'].items():
            self.assertEqual(value, 0, msg=key)
            self.assertIs(type(value), int)
        self.assertEqual(real_zero['falsePositiveRate'], 0.0)
        self.assertEqual(real_zero['duplicateIssues'], 0)
        self.assertEqual(real_zero['duplicateStarts'], 0)
        self.assertEqual(real_zero['manualInterventions'], 0)
        self.assertEqual(real_zero['rescueCostMs'], 0)
        self.assertIs(real_zero['zeroToleranceBreached'], False)

        # Positive values & zero-tolerance breach detection.
        observed = recovery.compute_metrics(
            timestamps={
                'firstAnomalyAt': 1000,
                'detectedAt': 2500,
                'diagnosedAt': 5500,
                'confirmedAt': 6000,
                'launchedAt': 8000,
                'recoveredAt': 20000,
            },
            false_positives=2,
            total_alerts=8,
            duplicate_issues=1,
            duplicate_starts=1,
            manual_interventions=2,
            rescue_cost_ms=12345)
        self.assertEqual(observed['latenciesMs'], {
            'firstAnomalyToDetect': 1500,
            'detectToDiagnose': 3000,
            'diagnoseToLaunch': 2500,
            'confirmToLaunch': 2000,
            'launchToRecover': 12000,
            'firstAnomalyToRecover': 19000,
        })
        self.assertAlmostEqual(observed['falsePositiveRate'], 0.25)
        self.assertEqual(observed['duplicateIssues'], 1)
        self.assertEqual(observed['duplicateStarts'], 1)
        self.assertEqual(observed['manualInterventions'], 2)
        self.assertEqual(observed['rescueCostMs'], 12345)
        self.assertIs(observed['zeroToleranceBreached'], True)


if __name__ == '__main__':
    unittest.main()
