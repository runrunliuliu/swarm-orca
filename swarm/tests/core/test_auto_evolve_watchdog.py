"""Tests for auto_evolve_watchdog (#567, M1 shadow watchdog).

Two layers:

* ``replay``-driven synthetic event sets for the six signals, dedup,
  recurrence, recovery and the offline expected-vs-observed contract.
* A scheduler-shaped integration fixture that writes genuine #566 tick
  events through ``SchedulerStore.record_tick_event`` (the real producer)
  and ``record_writer_busy`` before the watchdog scans them read-only.

No test invokes a real model: the diagnosis adapter is exercised through an
injected fake runner, and every external-write path is asserted absent.
"""

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import auto_evolve_scheduler as scheduler
import auto_evolve_watchdog as watchdog

T0 = 1_800_000_000_000
PERIOD = 60_000


PROVEN_LAUNCH = {'status': 'started',
                 'worktree': {'id': 'repo-test::/w',
                              'agentTerminalHandle': 't-1'},
                 'identity': {'status': 'verified', 'poolId': 'pool'}}


def tick(seq, at, *, action='no_launch', reason='all_candidates_blocked',
         checks=None, launchable=1, available=1, period=PERIOD,
         stop=None, attempt_id=None, domain='dom', launch=None):
    detail = {
        'mode': 'execute', 'action': action, 'reason': reason,
        'repo': 'repo:test', 'domain': domain, 'launchable': launchable,
        'planStatus': 'ready' if launchable else 'empty',
        'slots': {'maxActive': 2, 'currentActive': 0, 'available': available},
        'expectedPeriodMs': period,
        'roundDurationMs': 1000,
        'candidateChecks': checks or [],
        'stop': stop,
        'settledCount': 0, 'reconciled': [],
    }
    if action == 'launched':
        detail['launch'] = PROVEN_LAUNCH if launch is None else launch
    return {'seq': seq, 'at': at, 'kind': 'tick', 'attemptId': attempt_id,
            'detail': detail}


def check(task_key, issue, category='local', reason='intent_exists'):
    return {'issue': issue, 'taskKey': task_key, 'category': category,
            'reason': reason, 'poolId': None}


def receipt(seq, at, attempt_id, status, domain='dom', task_key=None,
            issue=None):
    return {'seq': seq, 'at': at, 'kind': 'launch-receipt',
            'attemptId': attempt_id,
            'detail': {'outcome': {'status': status, 'reason': 'r'},
                       'domain': domain}}


def settled(seq, at, attempt_id, to_state, domain='dom'):
    return {'seq': seq, 'at': at, 'kind': 'settled', 'attemptId': attempt_id,
            'detail': {'fromState': 'Reconciling', 'toState': to_state,
                       'reason': 'r', 'domain': domain}}


def busy(seq_at, domain='dom'):
    return {'kind': 'writer_busy', 'at': seq_at}


def meta(**overrides):
    value = {'kind': 'meta', 'domain': 'dom', 'schemaVersion': 4,
             'attempts': [], 'stops': [], 'ledgerStates': {}}
    value.update(overrides)
    return value


def acceptance_windows():
    """Synthetic windows for #659. Labels never enter the event stream."""
    blocked = [tick(i, T0 + (i - 1) * PERIOD, checks=[check('tk-a', 556)])
               for i in range(1, 4)]
    yield '556-pattern', blocked, ['repeated_blocking']
    # Keep heartbeats fresh across the full queue stall threshold.
    for name, fields, expected in (
        ('eligible', {}, ['queue_no_progress']),
        ('idle', dict(launchable=0, reason='no_candidate'), []),
        ('paused', dict(action='paused', reason='user_pause',
                        stop={'scope': 'global', 'code': 'user_pause'}), []),
        ('waiting', dict(available=0, reason='concurrency_full'), []),
    ):
        yield name, [tick(i + 1, T0 + i * PERIOD, **fields)
                     for i in range(17)], expected
    yield 'cooldown', blocked[:2] + [
        tick(3, T0 + 2 * PERIOD, launchable=0, reason='cooldown')], []
    # Missing capacity makes the historical eligibility unknowable.
    partial = tick(2, T0 + 16 * PERIOD)
    del partial['detail']['slots']
    yield 'missing-slots', [tick(1, T0), partial], None


class ReplayCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.events = self.root / 'events.jsonl'
        self.state = self.root / 'state'
        self.state.mkdir()

    def write_events(self, items):
        self.events.write_text(
            ''.join(json.dumps(item) + '\n' for item in items))

    def replay(self, now, config=None):
        return watchdog.replay(str(self.events), str(self.state),
                               config=config, now=now)

    def events_of(self, report):
        return {row['signal']: row for row in report['faultEvents']}

    def test_acceptance_windows_and_rescan(self):
        for name, rows, expected in acceptance_windows():
            with self.subTest(window=name):
                self.state = self.root / name
                self.state.mkdir()
                self.write_events([meta(), *rows])
                source = self.events.read_bytes()
                now = rows[-1]['at'] + PERIOD
                events = self.replay(now)['faultEvents']
                # An unlabelled window must stay quiet but earns no true negative.
                self.assertEqual([e['signal'] for e in events], expected or [])
                again = self.replay(now + PERIOD)['faultEvents']
                # Alert identity and evidence must survive a scanner restart.
                # Queue hit_count drifts on rescan (#659), tracked separately.
                for key in ('event_key', 'episode', 'evidence_seqs', 'analysis_id'):
                    self.assertEqual([e[key] for e in again], [e[key] for e in events])
                for event in events + again:
                    self.assertEqual(event['state'], 'clues_only')
                    if event['signal'] == 'repeated_blocking':
                        self.assertEqual((event['object'], event['hit_count']), ('tk-a', 3))
                self.assertEqual(self.events.read_bytes(), source)

    def test_blocking_b_success_does_not_clear_a(self):
        rows = [meta(attempts=[{'attemptId': 'att-b', 'taskKey': 'tk-b',
                                'issue': 557, 'state': 'Running'}]),
                tick(1, T0, checks=[check('tk-a', 556), check('tk-b', 557)]),
                tick(2, T0 + PERIOD, action='launched', reason='Running',
                     attempt_id='att-b', checks=[check('tk-a', 556)]),
                tick(3, T0 + 2 * PERIOD, checks=[check('tk-a', 556)])]
        self.write_events(rows)
        report = self.replay(T0 + 3 * PERIOD)
        event = self.events_of(report)['repeated_blocking']
        self.assertEqual(event['object'], 'tk-a')
        self.assertEqual(event['hit_count'], 3)

    def test_blocking_cooldown_gap_neither_increments_nor_clears(self):
        rows = [meta(),
                tick(1, T0, checks=[check('tk-a', 556)]),
                tick(2, T0 + PERIOD, checks=[check('tk-a', 556)]),
                # tk-a is inside its cooldown: checked candidates are others.
                tick(3, T0 + 2 * PERIOD, checks=[check('tk-b', 557)]),
                tick(4, T0 + 3 * PERIOD, checks=[check('tk-a', 556)])]
        self.write_events(rows)
        report = self.replay(T0 + 4 * PERIOD)
        event = self.events_of(report)['repeated_blocking']
        self.assertEqual(event['object'], 'tk-a')
        self.assertEqual(event['hit_count'], 3)
        # tk-b only ever blocked once: no event for it.
        self.assertFalse(any(e['object'] == 'tk-b'
                             for e in report['faultEvents']))

    def test_blocking_reason_change_and_pause_reset(self):
        rows = [meta(),
                tick(1, T0, checks=[check('tk-a', 556, reason='r1')]),
                tick(2, T0 + PERIOD, checks=[check('tk-a', 556, reason='r1')]),
                tick(3, T0 + 2 * PERIOD, checks=[check('tk-a', 556, reason='r2')]),
                tick(4, T0 + 3 * PERIOD, checks=[check('tk-a', 556, reason='r2')]),
                tick(5, T0 + 4 * PERIOD, action='paused', reason='user_pause',
                     stop={'scope': 'global', 'code': 'user_pause',
                           'reason': 'user pause'}, checks=[]),
                tick(6, T0 + 5 * PERIOD, checks=[check('tk-a', 556, reason='r2')]),
                tick(7, T0 + 6 * PERIOD, checks=[check('tk-a', 556, reason='r2')]),
                tick(8, T0 + 7 * PERIOD, checks=[check('tk-a', 556, reason='r2')])]
        self.write_events(rows)
        report = self.replay(T0 + 8 * PERIOD)
        events = [e for e in report['faultEvents']
                  if e['signal'] == 'repeated_blocking']
        # r2 streak: ticks 3,4 then pause reset, then 6,7,8 -> exactly one
        # event at count 3, reason r2.
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]['reason'], 'r2')
        self.assertEqual(events[0]['hit_count'], 3)

    def test_blocking_transient_and_idle_no_false_positive(self):
        rows = [meta(),
                tick(1, T0, checks=[check('tk-a', 556, category='transient',
                                          reason='issue_changed')]),
                tick(2, T0 + PERIOD, checks=[check('tk-a', 556,
                                                   category='transient',
                                                   reason='issue_changed')]),
                tick(3, T0 + 2 * PERIOD, checks=[check('tk-a', 556,
                                                   category='transient',
                                                   reason='issue_changed')]),
                tick(4, T0 + 3 * PERIOD, action='paused', reason='user_pause',
                     stop={'scope': 'global', 'code': 'user_pause'},
                     checks=[])]
        self.write_events(rows)
        report = self.replay(T0 + 4 * PERIOD)
        self.assertEqual(report['faultEvents'], [])

    # ------------------------------------------------------ queue_no_progress

    def test_queue_no_progress_fires_after_window(self):
        # Eligible observations must span the whole stall window *and* be
        # fresh at scan time — one tick plus silence proves nothing.
        rows = [meta(),
                tick(1, T0, launchable=1, available=1,
                     reason='all_candidates_blocked'),
                tick(2, T0 + 8 * 60_000, launchable=1, available=1,
                     reason='all_candidates_blocked'),
                tick(3, T0 + 16 * 60_000, launchable=1, available=1,
                     reason='all_candidates_blocked')]
        self.write_events(rows)
        early = self.replay(T0 + 9 * 60_000)
        self.assertNotIn('queue_no_progress', self.events_of(early))
        late = self.replay(T0 + 17 * 60_000)
        event = self.events_of(late)['queue_no_progress']
        self.assertEqual(event['state'], 'clues_only')

    def test_queue_no_progress_eligible_gates(self):
        rows = [meta(),
                tick(1, T0, launchable=0, available=1, reason='no_candidate'),
                tick(2, T0 + PERIOD, launchable=1, available=0,
                     reason='concurrency_full')]
        self.write_events(rows)
        report = self.replay(T0 + 20 * 60_000)
        self.assertNotIn('queue_no_progress', self.events_of(report))

    def test_queue_recovers_on_launch(self):
        rows = [meta(attempts=[{'attemptId': 'att-1', 'taskKey': 'tk-a',
                                'issue': 556, 'state': 'Running'}]),
                tick(1, T0, launchable=1, available=1),
                tick(2, T0 + PERIOD, action='launched', reason='Running',
                     attempt_id='att-1', launchable=0, available=0)]
        self.write_events(rows)
        report = self.replay(T0 + 20 * 60_000)
        # The proven launch reset the queue clock, so no queue fault; the
        # last tick is still stale at scan time so heartbeat loss is real.
        self.assertNotIn('queue_no_progress', self.events_of(report))
        self.assertEqual(self.events_of(report)['heartbeat_loss']['state'],
                         'clues_only')

    def test_queue_stale_eligibility_stops_counting(self):
        # Eligible rounds, then rounds whose payloads lack
        # launchable/slots entirely (unknown, not eligible — the streak is
        # broken), then a resumed streak that spans the stall window but
        # goes silent afterwards. Observed eligible time is
        # updated_at - since_at: it cannot grow during silence, and the
        # last observation must stay inside the heartbeat horizon.
        bare = []
        for seq, offset in ((3, 2 * PERIOD), (4, 3 * PERIOD)):
            item = tick(seq, T0 + offset)
            del item['detail']['launchable']
            del item['detail']['slots']
            bare.append(item)
        rows = [meta(),
                tick(1, T0, launchable=1, available=1),
                tick(2, T0 + PERIOD, launchable=1, available=1),
                *bare,
                tick(5, T0 + 10 * 60_000, launchable=1, available=1),
                tick(6, T0 + 11 * 60_000, launchable=1, available=1),
                tick(7, T0 + 12 * 60_000, launchable=1, available=1),
                tick(8, T0 + 25 * 60_000, launchable=1, available=1)]
        self.write_events(rows)
        # T0+20min: the resumed streak's last observation is still in the
        # future relative to this scan — nothing fires early.
        early = self.replay(T0 + 20 * 60_000)
        self.assertNotIn('queue_no_progress', self.events_of(early))
        # T0+30min: observed span is 15min but the last eligible observation
        # is 5min old — past the 4min heartbeat horizon. Silence surfaces
        # as heartbeat_loss, never as a stale queue fault.
        stale = self.replay(T0 + 30 * 60_000)
        self.assertNotIn('queue_no_progress', self.events_of(stale))
        self.assertIn('heartbeat_loss', self.events_of(stale))
        # Scanning while the observation is fresh fires the real fault.
        fresh = self.replay(T0 + 25 * 60_000 + 30_000)
        self.assertIn('queue_no_progress', self.events_of(fresh))

    # ------------------------------------------------------- startup_anomaly

    def test_startup_anomaly_three_distinct_failures(self):
        rows = [meta(),
                receipt(1, T0, 'att-1', 'failed'),
                receipt(2, T0 + 1000, 'att-1', 'failed'),  # same attempt once
                receipt(3, T0 + 2000, 'att-2', 'failed'),
                receipt(4, T0 + 3000, 'att-3', 'unknown'),
                receipt(5, T0 + 4000, 'att-4', 'failed')]
        self.write_events(rows)
        report = self.replay(T0 + 60_000)
        event = self.events_of(report)['startup_anomaly']
        self.assertEqual(event['detail']['failedAttempts'],
                         ['att-1', 'att-2', 'att-4'])
        self.assertEqual(event['detail']['unknownDeliveries'], 1)

    def test_startup_anomaly_recovers_on_started(self):
        rows = [meta(),
                receipt(1, T0, 'att-1', 'failed'),
                receipt(2, T0 + 1000, 'att-2', 'failed'),
                receipt(3, T0 + 2000, 'att-3', 'failed'),
                receipt(4, T0 + 3000, 'att-4', 'started')]
        self.write_events(rows)
        report = self.replay(T0 + 60_000)
        # Fault observed and positively recovered inside one batch.
        self.assertEqual(self.events_of(report)['startup_anomaly']['state'],
                         'recovered')

    # -------------------------------------------------------- execution_stall

    def _stall_meta(self, sched='Reconciling', led='Cancelled',
                    updated=None):
        return meta(
            attempts=[{'attemptId': 'att-x', 'taskKey': 'tk-x', 'issue': 9,
                       'state': sched, 'updatedAt': updated if updated is not None
                       else T0 - 3600_000}],
            ledgerStates={'att-x': led})

    def test_execution_stall_requires_verified_contradiction(self):
        # One scan: streak 1 -> no hit even past deadline.
        rows = [self._stall_meta()]
        self.write_events(rows)
        report = self.replay(T0)
        self.assertNotIn('execution_stall', self.events_of(report))
        # Second scan (no new rows): streak 2 -> hit.
        report = self.replay(T0 + PERIOD)
        event = self.events_of(report)['execution_stall']
        self.assertEqual(event['object'], 'att-x')
        self.assertEqual(event['detail']['schedulerState'], 'Reconciling')
        self.assertEqual(event['detail']['ledgerState'], 'Cancelled')

    def test_execution_stall_generic_error_is_not_contradiction(self):
        rows = [meta(attempts=[{'attemptId': 'att-x', 'taskKey': 'tk-x',
                                'issue': 9, 'state': 'Reconciling',
                                'updatedAt': T0 - 7200_000}],
                     ledgerStates={'att-x': 'Reconciling'})]
        self.write_events(rows)
        report = self.replay(T0)
        report = self.replay(T0 + PERIOD)
        report = self.replay(T0 + 2 * PERIOD)
        self.assertNotIn('execution_stall', self.events_of(report))

    def test_execution_stall_recovers_on_consistency(self):
        self.write_events([self._stall_meta()])
        self.replay(T0)
        self.replay(T0 + PERIOD)
        events = self.events_of(self.replay(T0 + 2 * PERIOD))
        self.assertIn('execution_stall', events)
        # Ledger now agrees: verified consistent -> recovered.
        self.events.write_text(json.dumps(meta(
            attempts=[{'attemptId': 'att-x', 'taskKey': 'tk-x', 'issue': 9,
                       'state': 'Cancelled',
                       'updatedAt': T0 - 3600_000}],
            ledgerStates={'att-x': 'Cancelled'})) + '\n')
        report = self.replay(T0 + 3 * PERIOD)
        self.assertEqual(self.events_of(report)['execution_stall']['state'],
                         'recovered')

    # ---------------------------------------------------------- heartbeat

    def test_heartbeat_loss_after_three_periods(self):
        rows = [meta(), tick(1, T0, reason='no_candidate', launchable=0,
                             available=0)]
        self.write_events(rows)
        early = self.replay(T0 + 2 * PERIOD + 30_000)
        self.assertNotIn('heartbeat_loss', self.events_of(early))
        late = self.replay(T0 + 3 * PERIOD + PERIOD + 1)
        event = self.events_of(late)['heartbeat_loss']
        self.assertEqual(event['reason'], 'heartbeat_lost')
        # A fresh round is positive recovery evidence.
        self.events.write_text(
            self.events.read_text() + json.dumps(
                tick(2, T0 + 3 * PERIOD + PERIOD + 2)) + '\n')
        report = self.replay(T0 + 3 * PERIOD + PERIOD + 3)
        self.assertEqual(self.events_of(report)['heartbeat_loss']['state'],
                         'recovered')

    def test_heartbeat_missing_period_is_unknown_not_fault(self):
        rows = [meta(), tick(1, T0, reason='no_candidate', launchable=0,
                             available=0, period=None)]
        self.write_events(rows)
        report = self.replay(T0 + 60 * PERIOD)
        self.assertEqual(report['faultEvents'], [])

    def test_heartbeat_planned_downtime_suppresses(self):
        rows = [meta(stops=[{'stop_id': 1, 'scope': 'global', 'code': 'user_pause',
                            'active': 1}]),
                tick(1, T0, reason='no_candidate', launchable=0, available=0)]
        self.write_events(rows)
        report = self.replay(T0 + 60 * PERIOD)
        self.assertEqual(report['faultEvents'], [])

    def test_writer_busy_sustained_is_heartbeat_loss(self):
        rows = [meta(),
                busy(T0), busy(T0 + 60_000), busy(T0 + 120_000)]
        self.write_events(rows)
        report = self.replay(T0 + 16 * 60_000)
        event = self.events_of(report)['heartbeat_loss']
        self.assertEqual(event['reason'], 'writer_busy_sustained')

    def test_single_busy_line_is_not_sustained(self):
        rows = [meta(), busy(T0)]
        self.write_events(rows)
        report = self.replay(T0 + 60 * 60_000)
        self.assertEqual(report['faultEvents'], [])

    def test_busy_sustained_suppressed_by_planned_pause(self):
        rows = [meta(stops=[{'stop_id': 1, 'scope': 'global',
                            'code': 'user_pause', 'active': 1}]),
                busy(T0), busy(T0 + 60_000), busy(T0 + 120_000)]
        self.write_events(rows)
        report = self.replay(T0 + 60 * 60_000)
        self.assertEqual(report['faultEvents'], [])

    def test_replay_expected_vs_observed(self):
        rows = [meta(),
                tick(1, T0, checks=[check('tk-a', 556)]),
                tick(2, T0 + PERIOD, checks=[check('tk-a', 556)]),
                tick(3, T0 + 2 * PERIOD, checks=[check('tk-a', 556)]),
                tick(4, T0 + 3 * PERIOD, launchable=1, available=1,
                     reason='all_candidates_blocked'),
                # Eligible observations must span the 15min stall window;
                # the last one stays fresh for the first replay below.
                tick(5, T0 + 10 * 60_000, launchable=1, available=1,
                     reason='all_candidates_blocked'),
                tick(6, T0 + 16 * 60_000, launchable=1, available=1,
                     reason='all_candidates_blocked')]
        self.write_events(rows)
        report = self.replay(T0 + 17 * 60_000)
        observed = sorted(
            (e['signal'], e['object']) for e in report['faultEvents'])
        # Scheduler alive (fresh heartbeat) + 16min observed eligibility:
        # queue_no_progress and repeated_blocking, no heartbeat_loss.
        self.assertEqual(observed, [
            ('queue_no_progress', 'dom'),
            ('repeated_blocking', 'tk-a'),
        ])
        self.assertEqual(report['replay']['hitOutcomes'].get('created'), 2)
        # Once the scheduler goes silent past the heartbeat horizon the
        # same store reports heartbeat_loss; the queue event persists.
        report = self.replay(T0 + 21 * 60_000)
        observed = sorted(
            (e['signal'], e['object']) for e in report['faultEvents'])
        self.assertEqual(observed, [
            ('heartbeat_loss', 'dom'),
            ('queue_no_progress', 'dom'),
            ('repeated_blocking', 'tk-a'),
        ])
        # Every event degraded to clues_only with deterministic clues; no
        # analysis ran (ran=0) so there is no model cost to report.
        for analysis in report['analyses']:
            self.assertEqual(analysis['status'], 'clues_only')

    # ------------------------------------------------------- cross_task_repeat

    def test_cross_task_repeat_aggregates_two_tasks(self):
        rows = [meta(),
                tick(1, T0, checks=[check('tk-a', 556)]),
                tick(2, T0 + PERIOD, checks=[check('tk-b', 557)]),
                tick(3, T0 + 2 * PERIOD, checks=[check('tk-c', 558)])]
        self.write_events(rows)
        report = self.replay(T0 + 3 * PERIOD)
        event = self.events_of(report)['cross_task_repeat']
        self.assertEqual(event['stage'], 'local')
        self.assertEqual(event['detail']['taskCount'], 3)
        self.assertEqual(len([e for e in report['faultEvents']
                              if e['signal'] == 'cross_task_repeat']), 1)

    # ------------------------------------------------------- recurrence

    def test_recurrence_after_recovery_links_prior_episode(self):
        rows = [meta(),
                tick(1, T0, checks=[check('tk-a', 556)]),
                tick(2, T0 + PERIOD, checks=[check('tk-a', 556)]),
                tick(3, T0 + 2 * PERIOD, checks=[check('tk-a', 556)]),
                # Recovery: candidate launches.
                tick(4, T0 + 3 * PERIOD, action='launched', reason='Running',
                     attempt_id='att-a', launchable=0, available=0)]
        meta_attempts = meta(attempts=[{'attemptId': 'att-a', 'taskKey': 'tk-a',
                                        'issue': 556, 'state': 'Running'}])
        self.write_events([meta_attempts] + rows[1:])
        report = self.replay(T0 + 4 * PERIOD)
        event = self.events_of(report)['repeated_blocking']
        self.assertEqual(event['state'], 'recovered')
        # Same fault again after recovery -> recurrence, linked.
        self.events.write_text(self.events.read_text() + ''.join(
            json.dumps(tick(5 + i, T0 + (4 + i) * PERIOD,
                            checks=[check('tk-a', 556)])) + '\n'
            for i in range(3)))
        report = self.replay(T0 + 8 * PERIOD)
        event = self.events_of(report)['repeated_blocking']
        self.assertEqual(event['state'], 'clues_only')
        self.assertEqual(event['episode'], 2)
        self.assertTrue(event['recurrence_of'].endswith('#1'))

    # ------------------------------------------------------------ storage

    def test_missing_scheduler_store_is_manual_handoff(self):
        empty = self.root / 'empty'
        empty.mkdir()
        report = watchdog.scan(str(empty), now=T0)
        self.assertFalse(report['ok'])
        self.assertEqual(report['manual'][0]['reason'],
                         'scheduler_store_unavailable')
        stored = watchdog.WatchdogStore(empty).report(at=T0)
        self.assertEqual(stored['faultEvents'][0]['state'], 'manual')

    def test_unproven_launch_is_not_progress(self):
        rows = [meta(),
                tick(1, T0, checks=[check('tk-a', 556)]),
                tick(2, T0 + PERIOD, checks=[check('tk-a', 556)]),
                # 'launched' with an unknown outcome: no proven start.
                tick(3, T0 + 2 * PERIOD, action='launched',
                     reason='Unconfirmed', attempt_id='att-x',
                     launch={'status': 'unknown', 'reason': 'timeout'},
                     checks=[check('tk-a', 556)]),
                tick(4, T0 + 3 * PERIOD, checks=[check('tk-a', 556)])]
        self.write_events(rows)
        report = self.replay(T0 + 4 * PERIOD)
        event = self.events_of(report)['repeated_blocking']
        self.assertEqual(event['hit_count'], 4)

    def test_missing_stage_or_reason_never_counts(self):
        rows = [meta(),
                tick(1, T0, checks=[{'issue': 556, 'taskKey': 'tk-a',
                                     'category': None, 'reason': 'x'},
                                    {'issue': 556, 'taskKey': 'tk-a',
                                     'category': 'local', 'reason': None}]),
                tick(2, T0 + PERIOD, checks=[{'issue': 556, 'taskKey': 'tk-a',
                                              'category': 'local',
                                              'reason': None}]),
                tick(3, T0 + 2 * PERIOD, checks=[{'issue': 556,
                                                  'taskKey': 'tk-a'}])]
        self.write_events(rows)
        report = self.replay(T0 + 3 * PERIOD)
        self.assertFalse(any(e['signal'] == 'repeated_blocking'
                             for e in report['faultEvents']))

    def test_stale_tick_does_not_self_recover_heartbeat(self):
        rows = [meta(), tick(1, T0, reason='no_candidate', launchable=0,
                             available=0)]
        self.write_events(rows)
        report = self.replay(T0 + 20 * 60_000)
        self.assertEqual(self.events_of(report)['heartbeat_loss']['state'],
                         'clues_only')
        # A second stale tick ingested late must not cancel the fault it
        # is itself evidence for.
        self.events.write_text(self.events.read_text() + json.dumps(
            tick(2, T0 + 30_000, reason='no_candidate', launchable=0,
                 available=0)) + '\n')
        report = self.replay(T0 + 21 * 60_000)
        self.assertNotEqual(self.events_of(report)['heartbeat_loss']['state'],
                            'recovered')

    def test_earlier_launch_cannot_cancel_later_fault(self):
        rows = [meta(attempts=[{'attemptId': 'att-a', 'taskKey': 'tk-a',
                                'issue': 556, 'state': 'Running'}]),
                tick(1, T0, checks=[check('tk-a', 556)]),
                tick(2, T0 + PERIOD, checks=[check('tk-a', 556)]),
                tick(3, T0 + 2 * PERIOD, checks=[check('tk-a', 556)]),
                tick(4, T0 + 3 * PERIOD, action='launched', reason='Running',
                     attempt_id='att-a', launchable=0, available=0),
                tick(5, T0 + 4 * PERIOD, checks=[check('tk-a', 556)]),
                tick(6, T0 + 5 * PERIOD, checks=[check('tk-a', 556)]),
                tick(7, T0 + 6 * PERIOD, checks=[check('tk-a', 556)])]
        self.write_events(rows)
        report = self.replay(T0 + 7 * PERIOD)
        event = self.events_of(report)['repeated_blocking']
        # The seq-4 launch only recovers evidence older than itself; the
        # seq-5..7 streak is newer and must stay open.
        self.assertEqual(event['state'], 'clues_only')
        self.assertEqual(event['episode'], 1)

    def test_cursor_and_observations_commit_atomically(self):
        wd = watchdog.WatchdogStore(self.state, clock=lambda: T0)
        with self.assertRaises(RuntimeError):
            with wd._transaction(write=True) as connection:
                wd.set_cursor(connection, 'events:x', 41, T0)
                connection.execute(
                    'INSERT INTO observations(seq, domain, at, kind, payload,'
                    ' ingested_at) VALUES (41, ?, ?, ?, ?, ?)',
                    ('d', T0, 'tick', '{}', T0))
                raise RuntimeError('crash')
        self.assertIsNone(wd.cursor('events:x'))
        with wd._transaction() as connection:
            self.assertEqual(connection.execute(
                'SELECT COUNT(*) FROM observations').fetchone()[0], 0)


# ------------------------------------------------------- integration

class SchedulerShapedCase(unittest.TestCase):
    """Real producer path: SchedulerStore.record_tick_event + writer-busy."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.store = scheduler.open_store(self.root, clock=lambda: T0)

    def tick_event(self, at, checks, **overrides):
        result = {'at': at, 'action': 'no_launch',
                  'reason': 'all_candidates_blocked',
                  'candidateChecks': checks,
                  'expectedPeriodMs': PERIOD,
                  'plan': {'status': 'ready', 'launchable': 1,
                           'concurrency': {'maxActive': 2, 'currentActive': 0,
                                           'available': 1}},
                  'settled': []}
        result.update(overrides)
        self.store.record_tick_event(result, mode='execute')

    def test_recorded_ticks_feed_watchdog(self):
        for i in range(3):
            self.tick_event(T0 + i * PERIOD,
                            [{'issue': 556, 'taskKey': 'tk-a',
                              'category': 'local', 'reason': 'intent_exists',
                              'poolId': None}])
        report = watchdog.scan(str(self.root), now=T0 + 3 * PERIOD)
        events = {row['signal']: row for row in report['faultEvents']}
        self.assertIn('repeated_blocking', events)
        self.assertEqual(events['repeated_blocking']['object'], 'tk-a')
        # The scheduler database itself was never written by the watchdog:
        # its events table still holds exactly the three ticks.
        with watchdog._connect_scheduler_ro(self.root) as connection:
            count = connection.execute(
                'SELECT COUNT(*) FROM events').fetchone()[0]
        self.assertEqual(count, 3)

    def test_record_writer_busy_feeds_heartbeat(self):
        scheduler.record_writer_busy(self.root / 'scheduler', at=T0)
        scheduler.record_writer_busy(self.root / 'scheduler',
                                     at=T0 + 60_000)
        scheduler.record_writer_busy(self.root / 'scheduler',
                                     at=T0 + 120_000)
        report = watchdog.scan(str(self.root), now=T0 + 16 * 60_000)
        events = {row['signal']: row for row in report['faultEvents']}
        self.assertEqual(events['heartbeat_loss']['reason'],
                         'writer_busy_sustained')

    def _authorize(self):
        provider = {'provider': 'github', 'host': 'github.com',
                    'owner': 'example', 'repo': 'project'}
        self.store.authorize(
            repo='id:repo-test', provider_identity=provider,
            runtime_id='runtime-test',
            deadline_at=T0 + 12 * 3_600_000)
        return provider

    def _reserve(self, provider, issue, attempt_id):
        request = {'repo': 'id:repo-test', 'providerIdentity': provider,
                   'runtimeId': 'runtime-test', 'issue': issue,
                   'poolId': 'pool', 'attemptId': attempt_id}
        task_key = scheduler.task_key_for('id:repo-test', provider, issue)
        self.store.reserve(attempt_id=attempt_id, request=request,
                           issue=issue, task_key=task_key, pool_id='pool')

    def test_real_launch_receipts_feed_startup_anomaly(self):
        # Three distinct attempts with real 'failed' launch receipts, each
        # driven through the real terminal path (start -> Unconfirmed ->
        # Reconciling -> reconcile never_started -> Cancelled) so the next
        # reserve sees a released slot.
        provider = self._authorize()
        for index, issue in enumerate((1, 2, 3)):
            attempt = 'att-%d' % index
            self._reserve(provider, issue, attempt)
            self.store.start(attempt)
            self.store.settle(attempt, 'Unconfirmed', reason='lost_receipt')
            self.store.settle(attempt, 'Reconciling')
            self.store.record_launch(attempt, {
                'status': 'failed', 'reason': 'workspace_create_failed'})
            self.store.reconcile(attempt, {
                'runtimeId': 'runtime-test', 'attemptId': attempt,
                'process': {'state': 'never_started', 'proof': 'audit'}})
        report = watchdog.scan(str(self.root), now=T0 + 60_000)
        events = {row['signal']: row for row in report['faultEvents']}
        self.assertIn('startup_anomaly', events)
        self.assertEqual(
            sorted(events['startup_anomaly']['detail']['failedAttempts']),
            ['att-0', 'att-1', 'att-2'])

    def test_scan_reclaims_interrupted_analysis_with_empty_pending(self):
        # A real scan produces a fault event; then a crashed analysis parks
        # it in 'analyzing' under a stale claim. With zero pending events a
        # later scan must still reclaim the interrupted analysis — the old
        # empty-pending early return left it stuck forever.
        for i in range(3):
            self.tick_event(T0 + i * PERIOD,
                            [{'issue': 556, 'taskKey': 'tk-a',
                              'category': 'local',
                              'reason': 'intent_exists', 'poolId': None}])
        first = watchdog.scan(str(self.root), now=T0 + 3 * PERIOD)
        key = next(e['event_key'] for e in first['faultEvents']
                   if e['signal'] == 'repeated_blocking')
        wd = watchdog.WatchdogStore(self.root)
        started = T0  # far older than two analysis timeouts at scan time
        with wd._transaction(write=True) as connection:
            connection.execute(
                "UPDATE fault_events SET state = 'analyzing', "
                "analysis_id = 'ana-stale' WHERE event_key = ?", (key,))
            connection.execute(
                '''INSERT INTO analyses(
                       analysis_id, event_keys, status, agent, model,
                       started_at, ran, created_at)
                   VALUES ('ana-stale', ?, 'analyzing', 'codex', 'm', ?, 1, ?)''',
                (watchdog._json([key]), started, started))
        # The pending set is genuinely empty: the only event is 'analyzing'.
        with wd._transaction() as connection:
            self.assertEqual(connection.execute(
                "SELECT COUNT(*) FROM fault_events "
                "WHERE state = 'pending_analysis'").fetchone()[0], 0)
        second = watchdog.scan(str(self.root), now=T0 + 30 * 60_000)
        self.assertTrue(second['ok'])
        stored = wd.report(at=T0 + 30 * 60_000)
        stale = next(a for a in stored['analyses']
                     if a['analysis_id'] == 'ana-stale')
        self.assertEqual(stale['status'], 'failed')
        self.assertEqual(stale['reason'], 'interrupted')
        event = next(e for e in stored['faultEvents']
                     if e['event_key'] == key)
        # Reclaimed then degraded to clues_only — never stuck 'analyzing'.
        self.assertEqual(event['state'], 'clues_only')

    def test_invalid_writer_lock_is_manual_handoff(self):
        # scheduler.tick opens writer.lock O_RDWR|O_NOFOLLOW: a symlink makes
        # every tick fail before it can record anything. The watchdog must
        # surface that as an explicit manual fault, not stay silent.
        lock = self.root / 'scheduler' / 'writer.lock'
        if lock.is_symlink() or lock.exists():
            lock.unlink()
        lock.symlink_to(self.root / 'missing-target')
        report = watchdog.scan(str(self.root), now=T0)
        self.assertFalse(report['ok'])
        self.assertTrue(any(str(m['reason']).startswith('writer_lock')
                            for m in report['manual']))
        stored = watchdog.WatchdogStore(self.root).report(at=T0)
        event = next(e for e in stored['faultEvents']
                     if e['signal'] == 'watchdog')
        self.assertEqual(event['state'], 'manual')
        self.assertEqual(event['reason'], 'writer_lock_symlink')


# -------------------------------------------------------- diagnosis

def _valid_report(pack):
    core = pack['coreEvidenceIds'][0] if pack['coreEvidenceIds'] else None
    return {
        # Classification must stay inside the detector-observed facts:
        # a covered event's signal, stage or normalized reason.
        'classification': pack['events'][0]['signal'],
        'impact': 'scheduler domain dom cannot launch issue 556',
        'evidenceRefs': [{'id': core, 'note': 'blocked check observation'}],
        'counterEvidence': [],
        'missingFacts': ['current intent file state'],
        'reproSteps': ['replay three blocked ticks'],
        'suggestedFix': 'reconcile the orphaned intent for issue 556',
        'acceptanceCriteria': ['a fresh tick launches or skips cleanly'],
        'objects': [pack['events'][0]['object']],
        'baseline': pack['baseline']['digest'],
    }


class DiagnosisCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.state = self.root / 'state'
        self.state.mkdir()
        self.events = self.root / 'events.jsonl'
        self.events.write_text(''.join(json.dumps(item) + '\n' for item in [
            meta(),
            tick(1, T0, checks=[check('tk-a', 556)]),
            tick(2, T0 + PERIOD, checks=[check('tk-a', 556)]),
            tick(3, T0 + 2 * PERIOD, checks=[check('tk-a', 556)]),
            # A real observation outside the fault's core evidence set.
            tick(9, T0 + 3 * PERIOD,
                 checks=[check('tk-z', 559, reason='unrelated_reason')])]))
        self.wd = watchdog.WatchdogStore(self.state, clock=lambda: T0)
        self.wd.config = watchdog.normalize_config(None)
        watchdog.replay(str(self.events), str(self.state), now=T0)

    def _pending_and_pack(self):
        # The setUp replay already consumed the events and degraded them to
        # clues_only; reset to pending so the analysis path is exercised.
        with self.wd._transaction(write=True) as connection:
            connection.execute(
                "UPDATE fault_events SET state = 'pending_analysis', "
                "analysis_id = NULL, cooldown_until = NULL")
        with self.wd._transaction() as connection:
            pending = [dict(r) for r in connection.execute(
                "SELECT * FROM fault_events WHERE state = 'pending_analysis'")]
            pack = watchdog.freeze_pack(self.wd, connection, pending,
                                        {'attempts': {}, 'stops': [],
                                         'authorization': None,
                                         'schemaVersion': 4}, T0)
        return pending, pack

    def test_validate_diagnosis_rejects_missing_and_unbound_refs(self):
        pending, pack = self._pending_and_pack()
        self.assertTrue(pending)
        good = _valid_report(pack)
        ok, reason = watchdog.validate_diagnosis(good, pack)
        self.assertTrue(ok, reason)
        bad = dict(good, evidenceRefs=[{'id': 'obs-999999'}])
        ok, reason = watchdog.validate_diagnosis(bad, pack)
        self.assertFalse(ok)
        self.assertTrue(reason.startswith('evidence_ref_missing'))
        # A real pack id outside this event's core set is also rejected.
        outsider = next(i for i in pack['evidenceIds']
                        if i not in set(pack['coreEvidenceIds']))
        self.assertTrue(outsider.startswith('obs-'))
        bad = dict(good, evidenceRefs=[{'id': outsider}])
        ok, reason = watchdog.validate_diagnosis(bad, pack)
        self.assertFalse(ok)
        self.assertTrue(reason.startswith('evidence_ref_unbound'))
        bad = dict(good, baseline='0' * 64)
        ok, reason = watchdog.validate_diagnosis(bad, pack)
        self.assertFalse(ok)
        self.assertEqual(reason, 'baseline_mismatch')
        bad = dict(good, objects=['issue:999'])
        ok, reason = watchdog.validate_diagnosis(bad, pack)
        self.assertFalse(ok)
        self.assertTrue('object' in reason)

    def test_validate_diagnosis_rejects_contrary_classification(self):
        pending, pack = self._pending_and_pack()
        good = _valid_report(pack)
        # A label the detector never observed asserts a contrary fault class.
        bad = dict(good, classification='scheduler_defect')
        ok, reason = watchdog.validate_diagnosis(bad, pack)
        self.assertFalse(ok)
        self.assertTrue(reason.startswith('classification_unbound'))
        # Explicit honesty labels remain valid.
        for label in ('mixed', 'unknown', 'insufficient_evidence'):
            ok, reason = watchdog.validate_diagnosis(
                dict(good, classification=label), pack)
            self.assertTrue(ok, (label, reason))

    def _runner(self, report):
        def run(argv, input=None, text=None, cwd=None, capture_output=None,
                timeout=None, **kwargs):
            out = Path(argv[argv.index('-o') + 1])
            out.write_text(json.dumps(report))
            return type('P', (), {'returncode': 0, 'stdout': '',
                                  'stderr': ''})()
        return run

    def test_analysis_reported_with_fake_runner(self):
        config = {'diagnosis': {'enabled': True, 'agent': 'codex',
                                'model': 'test-model',
                                'timeoutSeconds': 60},
                  'thresholds': {'dailyAnalysisCap': 4}}
        pending, pack = self._pending_and_pack()
        report = _valid_report(pack)
        outcome = watchdog._run_analysis(
            self.wd, pending, {'attempts': {}, 'stops': [],
                               'authorization': None, 'schemaVersion': 4,
                               'schedulerDir': 'dom'},
            watchdog.normalize_config(config), T0,
            runner=self._runner(report))
        self.assertEqual(outcome['status'], 'reported')
        stored = self.wd.report(at=T0)
        event = stored['faultEvents'][0]
        self.assertEqual(event['state'], 'reported')
        analysis = stored['analyses'][0]
        self.assertEqual(analysis['status'], 'reported')
        self.assertEqual(analysis['verdict'], 'structural_pass')
        self.assertIsNotNone(analysis['cost_ms'])
        # Pack and report files exist inside the watchdog dir only.
        self.assertTrue(Path(analysis['pack_path']).is_file())
        self.assertTrue(Path(analysis['report_path']).is_file())

    def test_analysis_invalid_report_degrades_to_manual(self):
        config = {'diagnosis': {'enabled': True, 'agent': 'codex',
                                'model': 'test-model'},
                  'thresholds': {'dailyAnalysisCap': 4}}
        pending, pack = self._pending_and_pack()
        bad = _valid_report(pack)
        bad['evidenceRefs'] = [{'id': 'obs-999999'}]  # absent from the pack
        outcome = watchdog._run_analysis(
            self.wd, pending, {'attempts': {}, 'stops': [],
                               'authorization': None, 'schemaVersion': 4,
                               'schedulerDir': 'dom'},
            watchdog.normalize_config(config), T0,
            runner=self._runner(bad))
        self.assertEqual(outcome['status'], 'manual')
        event = self.wd.report(at=T0)['faultEvents'][0]
        self.assertEqual(event['state'], 'manual')

    def test_clues_only_without_diagnosis(self):
        watchdog.replay(str(self.events), str(self.state), now=T0 + 3 * PERIOD)
        stored = self.wd.report(at=T0 + 3 * PERIOD)
        event = stored['faultEvents'][0]
        self.assertEqual(event['state'], 'clues_only')
        self.assertEqual(stored['analyses'][0]['ran'], 0)
        self.assertTrue(stored['analyses'][0]['clues'])

    def test_budget_cap_degrades_to_clues_only(self):
        config = {'diagnosis': {'enabled': True, 'agent': 'codex',
                                'model': 'test-model'},
                  'thresholds': {'dailyAnalysisCap': 1}}
        cfg = watchdog.normalize_config(config)
        # First pending batch consumes the single daily slot (agent fails ->
        # failed run still counts as spent budget).
        pending, pack = self._pending_and_pack()
        failing = lambda *a, **k: (_ for _ in ()).throw(OSError('no agent'))
        outcome = watchdog._run_analysis(
            self.wd, pending, {'attempts': {}, 'stops': [],
                               'authorization': None, 'schemaVersion': 4,
                               'schedulerDir': 'dom'}, cfg, T0, runner=failing)
        self.assertEqual(outcome['status'], 'failed')
        # Events return to pending; a second reserve hits the cap.
        with self.wd._transaction() as connection:
            pending2 = [dict(r) for r in connection.execute(
                "SELECT * FROM fault_events WHERE state = 'pending_analysis'")]
            analysis_id, refusal = watchdog._reserve_analysis(
                connection, pending2, cfg, T0 + 1000)
        self.assertIsNone(analysis_id)
        self.assertEqual(refusal, 'budget_exhausted')

    def _diag_config(self, **thresholds):
        config = {'diagnosis': {'enabled': True, 'agent': 'codex',
                                'model': 'test-model'},
                  'thresholds': {'dailyAnalysisCap': 4}}
        config['thresholds'].update(thresholds)
        return watchdog.normalize_config(config)

    def test_reserve_refuses_stale_pending_set(self):
        cfg = self._diag_config()
        pending, _ = self._pending_and_pack()
        # Another scanner finished one event between our pending fetch and
        # the claim: the reserve must refuse rather than analyze a stale set.
        with self.wd._transaction(write=True) as connection:
            connection.execute(
                "UPDATE fault_events SET state = 'reported' "
                "WHERE event_key = ?", (pending[0]['event_key'],))
            analysis_id, refusal = watchdog._reserve_analysis(
                connection, pending, cfg, T0 + 1000)
        self.assertIsNone(analysis_id)
        self.assertEqual(refusal, 'pending_changed')

    def test_reserve_reclaims_interrupted_analysis(self):
        cfg = self._diag_config()
        pending, _ = self._pending_and_pack()
        key = pending[0]['event_key']
        with self.wd._transaction(write=True) as connection:
            connection.execute(
                '''INSERT INTO analyses(
                       analysis_id, event_keys, status, agent, model,
                       started_at, ran, created_at)
                   VALUES ('ana-stale', ?, 'analyzing', 'codex', 'm', ?, 1, ?)''',
                (watchdog._json([key]), T0, T0))
            connection.execute(
                "UPDATE fault_events SET state = 'analyzing', "
                "analysis_id = 'ana-stale' WHERE event_key = ?", (key,))
        # Past two timeouts the interrupted claim is reclaimed.
        with self.wd._transaction(write=True) as connection:
            analysis_id, refusal = watchdog._reserve_analysis(
                connection, pending, cfg, T0 + 3_600_000)
        self.assertIsNotNone(analysis_id)
        self.assertIsNone(refusal)
        stored = self.wd.report(at=T0 + 3_600_000)
        stale = next(a for a in stored['analyses']
                     if a['analysis_id'] == 'ana-stale')
        self.assertEqual(stale['status'], 'failed')
        self.assertEqual(stale['reason'], 'interrupted')
        event = next(e for e in stored['faultEvents']
                     if e['event_key'] == key)
        self.assertEqual(event['analysis_id'], analysis_id)
        self.assertEqual(event['state'], 'analyzing')

    def test_second_scanner_gets_in_flight_not_duplicate(self):
        cfg = self._diag_config()
        pending, _ = self._pending_and_pack()
        with self.wd._transaction(write=True) as connection:
            first, refusal = watchdog._reserve_analysis(
                connection, pending, cfg, T0 + 1000)
        self.assertIsNotNone(first)
        self.assertIsNone(refusal)
        with self.wd._transaction(write=True) as connection:
            second, refusal = watchdog._reserve_analysis(
                connection, pending, cfg, T0 + 2000)
        self.assertIsNone(second)
        self.assertEqual(refusal, 'analysis_in_flight')
        # Exactly one in-flight analysis exists for the covered events.
        stored = self.wd.report(at=T0 + 2000)
        self.assertEqual(sum(1 for a in stored['analyses']
                             if a['status'] == 'analyzing'), 1)

    def test_diagnosis_requires_explicit_model_and_budget(self):
        # enabled + agent but no model -> not ready.
        cfg = watchdog.normalize_config({'diagnosis': {'enabled': True,
                                                       'agent': 'codex'}})
        self.assertFalse(watchdog._diagnosis_ready(cfg, True))
        # model but implicit cap -> not ready.
        cfg = watchdog.normalize_config({'diagnosis': {'enabled': True,
                                                       'agent': 'codex',
                                                       'model': 'm'}})
        self.assertFalse(watchdog._diagnosis_ready(cfg, True))
        cfg = self._diag_config()
        self.assertTrue(watchdog._diagnosis_ready(cfg, True))
        self.assertFalse(watchdog._diagnosis_ready(cfg, False))


if __name__ == '__main__':
    unittest.main()
