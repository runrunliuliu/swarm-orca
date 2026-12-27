"""Problem pool (issue #584, M3): revocable occurrences, read-only comparison.

Covers the daily-discovery §4/§5 contract at the pool's owning layer: content-
addressed occurrence ids across sources, withdrawable evidence (removed vs
not-reobserved vs unobserved), oscillation conflicts, per-kind admission with
first blockers, issue-link closure -> covered/recurrence states, and the
read-only group comparison (agree/delta/split/unmapped). One run_once test
exercises the live wiring end to end. No external services; gh is the same
fake as test_auto_evolve_live.
"""

import json
import sys
import tempfile
import unittest
from pathlib import Path

import auto_evolve_live as live
import auto_evolve_problem_pool as pool_mod
import auto_evolve_replay as failures

GH = """
import json, sys
from pathlib import Path
db = Path(sys.argv[1]); args = sys.argv[2:]
issues = json.loads(db.read_text()) if db.exists() else []
if args[:2] == ['issue', 'list']:
    print(json.dumps(issues))
elif args[:2] == ['issue', 'create']:
    issue = {'number': len(issues) + 1,
             'url': 'https://github.com/example/project/issues/%d' % (len(issues) + 1),
             'body': Path(args[args.index('--body-file') + 1]).read_text(),
             'labels': [], 'state': 'OPEN', 'closedAt': None}
    db.write_text(json.dumps(issues + [issue]))
    print(issue['url'])
elif args[:2] == ['issue', 'view']:
    print(json.dumps(issues[-1]))
else:
    sys.exit(2)
"""
REVIEWER = ('import json,sys\n'
            'print(json.dumps({"verdict":"PASS","findings":[]}))\n')

AT = 1_800_000_000_000
DAY = 24 * 60 * 60 * 1000


def occ(task='task-1', attempt='att-1', detector='startup_delivery',
        anchor='ev-1', ref='ref-a', reason='no-turn-observed',
        mechanism='task_delivery_unconfirmed', stage='delivery',
        kind='failure', event_at=AT - DAY, outcome='confirmed_failure',
        reproducible='true', task_key=None, location=None,
        avoidable_ms=None, observed_ms=None, **over):
    raw = {
        'kind': kind, 'detectorId': detector,
        'detectorVersion': 'v1', 'mechanism': mechanism, 'stage': stage,
        'reason': reason,
        'location': location or pool_mod.FAILURE_LOCATION_PREFIX + detector,
        'site': None, 'repo': 'example/project',
        'baselineSha': 'sha-base', 'observedBaselineSha': 'sha-base',
        'reproducibleOnBaseline': {'true': True, 'false': False,
                                   'none': None}[reproducible],
        'baselineCheck': {'result': 'reproduced', 'reason': None},
        'outcome': outcome, 'eventAt': event_at, 'anchor': anchor,
        'taskKey': task_key or task, 'attemptId': attempt,
        'sourceRef': ref, 'traceId': 'tr-' + task,
        'fingerprint': 'fp-' + task,
        'avoidableMs': avoidable_ms, 'observedAt': observed_ms,
        'observationGap': False, 'evidence': [{'k': 'v'}],
    }
    raw.update(over)
    return raw


def two_verified_plus_unverified():
    # Two independent tasks with attempt-level causal failure plus one
    # unverified (no reproducible baseline -> cannot verify).
    return [occ(task='t1', attempt='a1', anchor='e1', ref='ref-a'),
            occ(task='t2', attempt='a2', anchor='e2', ref='ref-b'),
            occ(task='t3', attempt=None, anchor='e3', ref='ref-c',
                outcome='confirmed_failure', reproducible='false')]


def pool(state_dir, writable=True):
    return pool_mod.open_pool(state_dir, scope='example/project',
                             writable=writable)


class OccurrenceStoreCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name)

    def test_insert_is_idempotent_and_dedups_across_sources(self):
        with pool(self.state) as p:
            inputs = [occ(task='t1', ref='ref-a'),
                      occ(task='t2', attempt='att-2', ref='ref-b')]
            stats = p.update(inputs, complete_refs={'ref-a', 'ref-b'},
                             removed_refs=set(), at=AT)
            self.assertEqual(stats['inserted'], 2)
            # Same (task, attempt, detector, anchor) from a second source is
            # the same occurrence: no duplicate row, refs merge.
            stats = p.update([occ(task='t1', ref='ref-c')],
                             complete_refs={'ref-a', 'ref-b', 'ref-c'},
                             removed_refs=set(), at=AT + 1)
            self.assertEqual(stats['inserted'], 0)
            self.assertEqual(stats['seen'], 1)
            self.assertEqual(stats['mergedRefs'], 1)
            self.assertEqual(len(p.occurrences()), 2)
            refs = {tuple(json.loads(r['source_refs']))
                    for r in p.occurrences()}
            self.assertIn(('ref-a', 'ref-c'), refs)

    def test_contradictory_conclusions_flag_conflict(self):
        with pool(self.state) as p:
            # Same occurrence id, two contradictory conclusions in one run
            # -> conflict flag and paused problem.
            p.update(two_verified_plus_unverified() + [
                occ(task='t1', attempt='a1', anchor='e1', ref='ref-a',
                    reason='contradictory-reason')],
                complete_refs={'ref-a', 'ref-b', 'ref-c'},
                removed_refs=set(), at=AT)
            rows = [r for r in p.occurrences() if r['task_key'] == 't1']
            self.assertEqual(len(rows), 1)
            self.assertTrue(rows[0]['conflict'])
            self.assertTrue(json.loads(rows[0]['conclusion_history'])
                            or rows[0]['conflict'])
            result = p.evaluate(groups=[], at=AT + DAY)
            self.assertEqual(result['problems'][0]['status'],
                             pool_mod.PROBLEM_PAUSED)

    def test_revocation_distinguishes_removed_complete_and_unobserved(self):
        with pool(self.state) as p:
            p.update([occ(task='t1', ref='ref-a'),
                      occ(task='t2', attempt='att-2', ref='ref-b'),
                      occ(task='t3', attempt='att-3', ref='ref-c')],
                     complete_refs={'ref-a', 'ref-b'}, removed_refs=set(),
                     at=AT)
            # ref-a drops out of a complete scan -> withdrawn (not observed).
            # ref-b disappears entirely (no complete coverage) -> suspended.
            # ref-c was removed from the index -> withdrawn (source removed).
            stats = p.update([occ(task='t2', attempt='att-2', ref='ref-b')],
                             complete_refs={'ref-a'},
                             removed_refs={'ref-c'}, at=AT + DAY)
            self.assertEqual(stats['withdrawn'], 2)
            self.assertEqual(stats['suspended'], 0)
            statuses = {r['task_key']: r['status'] for r in p.occurrences()}
            self.assertEqual(statuses['t1'], pool_mod.OCCURRENCE_WITHDRAWN)
            self.assertEqual(statuses['t3'], pool_mod.OCCURRENCE_WITHDRAWN)
            self.assertEqual(statuses['t2'], pool_mod.OCCURRENCE_VALID)
            reasons = {r['task_key']: r['status_reason']
                       for r in p.occurrences()}
            self.assertEqual(reasons['t1'], pool_mod.WITHDRAW_NOT_REOBSERVED)
            self.assertEqual(reasons['t3'], pool_mod.WITHDRAW_SOURCE_REMOVED)

    def test_unobserved_source_suspends_not_infers_deletion(self):
        with pool(self.state) as p:
            p.update([occ(task='t1', ref='ref-a')],
                     complete_refs={'ref-a'}, removed_refs=set(), at=AT)
            # A run that never scanned ref-a must suspend, not withdraw.
            p.update([], complete_refs=set(), removed_refs=set(),
                     at=AT + DAY)
            rows = p.occurrences()
            self.assertEqual(rows[0]['status'], pool_mod.OCCURRENCE_SUSPENDED)
            self.assertEqual(rows[0]['status_reason'],
                             pool_mod.SUSPEND_NOT_OBSERVED)

    def test_read_only_open_never_writes(self):
        path = pool_mod.pool_path(self.state)
        self.assertFalse(path.exists())
        with pool_mod.open_pool(self.state, scope='example/project',
                                writable=False) as p:
            self.assertFalse(p.writable)
            with self.assertRaises(pool_mod.PoolError):
                p.update([], complete_refs=set(), removed_refs=set(), at=AT)
        self.assertFalse(path.exists())


class EvaluateCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name)

    def test_failure_admission_needs_two_verified_tasks(self):
        with pool(self.state) as p:
            p.update(two_verified_plus_unverified(),
                     complete_refs={'ref-a', 'ref-b', 'ref-c'},
                     removed_refs=set(), at=AT)
            result = p.evaluate(groups=[], at=AT + DAY)
            self.assertEqual(result['funnel']['occurrences'], 3)
            self.assertEqual(result['funnel']['problems'], 1)
            self.assertEqual(result['funnel']['poolAdmitted'], 1)
            problem = result['problems'][0]
            self.assertEqual(problem['mechanism'],
                             'task_delivery_unconfirmed')
            verdict = problem['kinds']['failure@sha-base']
            self.assertTrue(verdict['admitted'])
            self.assertEqual(verdict['verifiedTasks'], 2)
            self.assertEqual(verdict['unverified'], 1)
            self.assertIsNone(verdict['firstBlocker'])

    def test_first_blocker_names_the_binding_constraint(self):
        with pool(self.state) as p:
            # Only one verified task -> independent_tasks blocker, and the
            # unverified row is still counted, never silently dropped.
            p.update([occ(task='t1', attempt='a1', anchor='e1', ref='ref-a'),
                      occ(task='t3', attempt=None, anchor='e3', ref='ref-c',
                          outcome='confirmed_failure',
                          reproducible='false')],
                     complete_refs={'ref-a', 'ref-c'}, removed_refs=set(),
                     at=AT)
            result = p.evaluate(groups=[], at=AT + DAY)
            verdict = result['problems'][0]['kinds']['failure@sha-base']
            self.assertFalse(verdict['admitted'])
            self.assertEqual(verdict['firstBlocker'],
                             'independent_tasks_1<2')
            self.assertEqual(verdict['verifiedTasks'], 1)
            self.assertEqual(verdict['unverified'], 1)
            self.assertIn('pool:independent_tasks_1<2',
                          result['zeroDraftReasons'])

    def test_observation_only_and_unknown_timing_do_not_verify(self):
        with pool(self.state) as p:
            # reason=None -> observation-only; eventAt=None -> timing unknown;
            # neither may join the verified set.
            p.update([occ(task='t1', attempt='a1', anchor='e1', ref='ref-a',
                          reason=None),
                      occ(task='t2', attempt='a2', anchor='e2', ref='ref-b',
                          event_at=None)],
                     complete_refs={'ref-a', 'ref-b'}, removed_refs=set(),
                     at=AT)
            result = p.evaluate(groups=[], at=AT + DAY)
            self.assertEqual(result['funnel']['observationOnly'], 1)
            self.assertEqual(result['funnel']['timingUnknown'], 1)
            verdict = result['problems'][0]['kinds']['failure@sha-base']
            self.assertFalse(verdict['admitted'])
            self.assertEqual(verdict['verifiedTasks'], 0)
            self.assertEqual(verdict['timingUnknown'], 1)

    def test_events_outside_window_are_out_of_window(self):
        with pool(self.state) as p:
            old = AT - 40 * DAY
            p.update([occ(task='t1', attempt='a1', anchor='e1', ref='ref-a',
                          event_at=old),
                      occ(task='t2', attempt='a2', anchor='e2', ref='ref-b',
                          event_at=old)],
                     complete_refs={'ref-a', 'ref-b'}, removed_refs=set(),
                     at=AT)
            result = p.evaluate(groups=[], at=AT,
                                )  # window 30d -> both out of window
            verdict = result['problems'][0]['kinds']['failure@sha-base']
            self.assertFalse(verdict['admitted'])
            self.assertEqual(verdict['verifiedTasks'], 0)
            self.assertEqual(verdict['outOfWindow'], 2)

    def test_comparison_reports_agree_delta_split_and_unmapped(self):
        with pool(self.state) as p:
            inputs = two_verified_plus_unverified()
            p.update(inputs, complete_refs={'ref-a', 'ref-b', 'ref-c'},
                     removed_refs=set(), at=AT)
            fp = inputs[0]['fingerprint']
            groups = [
                # Legacy admitted, pool admits -> agree.
                {'fingerprint': fp, 'publishKind': 'failure',
                 'mechanism': 'task_delivery_unconfirmed',
                 'repo': 'example/project', 'baselineSha': 'sha-base',
                 'admission': {'admitted': True}},
                # Unknown fingerprint -> unmapped.
                {'fingerprint': 'fp-unknown', 'publishKind': 'failure',
                 'mechanism': 'other', 'repo': 'example/project',
                 'baselineSha': 'sha-base',
                 'admission': {'admitted': True}},
            ]
            result = p.evaluate(groups=groups, at=AT + DAY)
            deltas = {c['fingerprint']: c['delta']
                      for c in result['comparison']}
            self.assertEqual(deltas[fp], 'agree')
            self.assertEqual(deltas['fp-unknown'], 'unmapped')
            self.assertEqual(result['funnel']['comparedGroups'], 2)
            self.assertEqual(result['funnel']['unmapped'], 1)

    def test_split_when_one_fingerprint_covers_two_problems(self):
        with pool(self.state) as p:
            shared = 'fp-shared'
            p.update([
                occ(task='t1', attempt='a1', anchor='e1', ref='ref-a',
                    mechanism='mech-one', fingerprint=shared),
                occ(task='t2', attempt='a2', anchor='e2', ref='ref-b',
                    mechanism='mech-one', fingerprint=shared),
                occ(task='t3', attempt='a3', anchor='e3', ref='ref-c',
                    detector='quota_admission', stage='admission',
                    reason='windows_below_reserve',
                    mechanism='quota_below_reserve', fingerprint=shared),
                occ(task='t4', attempt='a4', anchor='e4', ref='ref-d',
                    detector='quota_admission', stage='admission',
                    reason='windows_below_reserve',
                    mechanism='quota_below_reserve', fingerprint=shared),
            ], complete_refs={'ref-a', 'ref-b', 'ref-c', 'ref-d'},
                removed_refs=set(), at=AT)
            groups = [{'fingerprint': shared, 'publishKind': 'failure',
                       'mechanism': 'mech-one', 'repo': 'example/project',
                       'baselineSha': 'sha-base',
                       'admission': {'admitted': True}}]
            result = p.evaluate(groups=groups, at=AT + DAY)
            entry = result['comparison'][0]
            self.assertEqual(entry['delta'], 'split_manual_check')
            self.assertEqual(len(entry['pool']), 2)
            self.assertEqual(result['funnel']['splits'], 1)

    def test_issue_closure_covers_and_post_closure_event_is_recurrence(self):
        with pool(self.state) as p:
            p.update(two_verified_plus_unverified(),
                     complete_refs={'ref-a', 'ref-b', 'ref-c'},
                     removed_refs=set(), at=AT)
            fp = 'fp-t1'

            def cause_lookup(fingerprint):
                return {'issue_number': 42} if fingerprint == fp else None

            def issue_state(state_, closed_at):
                return lambda f: {'state': state_, 'closedAt': closed_at}

            # Issue linked but state unknown -> covered (never guessed).
            result = p.evaluate(
                groups=[], at=AT + DAY, cause_lookup=cause_lookup,
                issue_state_fn=issue_state('unknown', None))
            problem = result['problems'][0]
            self.assertEqual(problem['status'], pool_mod.PROBLEM_COVERED)
            self.assertEqual(problem['statusReason'], 'issue_state_unknown')
            self.assertEqual(problem['issue']['number'], 42)

            # Closed with no post-closure events -> covered.
            closed_at = AT + 2 * DAY
            result = p.evaluate(
                groups=[], at=AT + 3 * DAY, cause_lookup=cause_lookup,
                issue_state_fn=issue_state('closed', closed_at))
            problem = result['problems'][0]
            self.assertEqual(problem['status'], pool_mod.PROBLEM_COVERED)
            self.assertEqual(problem['statusReason'],
                             'issue_closed_no_new_events')

            # A new occurrence after closure -> recurrence candidate.
            p.update([occ(task='t9', attempt='a9', anchor='e9',
                          ref='ref-z', event_at=AT + 4 * DAY)],
                     complete_refs={'ref-a', 'ref-b', 'ref-c', 'ref-z'},
                     removed_refs=set(), at=AT + 4 * DAY)
            result = p.evaluate(
                groups=[], at=AT + 5 * DAY, cause_lookup=cause_lookup,
                issue_state_fn=issue_state('closed', closed_at))
            problem = result['problems'][0]
            self.assertEqual(problem['status'],
                             pool_mod.PROBLEM_RECURRENCE)
            self.assertEqual(problem['statusReason'], 'post_closure_events')
            self.assertEqual(result['funnel']['recurrenceCandidates'], 1)

    def test_closed_at_unknown_marks_recurrence_unverified(self):
        with pool(self.state) as p:
            p.update(two_verified_plus_unverified(),
                     complete_refs={'ref-a', 'ref-b', 'ref-c'},
                     removed_refs=set(), at=AT)
            # Force a persisted link with unknown closure time, then add a
            # post-link event: closure time unknown -> unverified.
            def cause_lookup(fingerprint):
                return {'issue_number': 7}

            p.evaluate(groups=[], at=AT + DAY, cause_lookup=cause_lookup,
                       issue_state_fn=lambda f: {'state': 'unknown',
                                                  'closedAt': None})
            p.update([occ(task='t9', attempt='a9', anchor='e9',
                          ref='ref-z', event_at=AT + 2 * DAY)],
                     complete_refs={'ref-z'}, removed_refs=set(),
                     at=AT + 2 * DAY)
            result = p.evaluate(
                groups=[], at=AT + 3 * DAY, cause_lookup=cause_lookup,
                issue_state_fn=lambda f: {'state': 'closed',
                                          'closedAt': None})
            problem = result['problems'][0]
            self.assertEqual(problem['status'],
                             pool_mod.PROBLEM_RECURRENCE_UNVERIFIED)
            self.assertEqual(problem['statusReason'], 'closure_time_unknown')

    def _eff_occ(self, task, attempt, anchor, ref, avoidable_ms,
                 observed_ms=AT - 1000):
        return occ(task=task, attempt=attempt, anchor=anchor, ref=ref,
                   detector='duplicate_read', mechanism='duplicate_read',
                   stage='execution', kind='efficiency',
                   reason='duplicate_read.v1',
                   location=pool_mod.EFFICIENCY_LOCATION_PREFIX
                   + 'duplicate_read#site',
                   site='site', outcome='success', event_at=observed_ms,
                   avoidable_ms=avoidable_ms, observed_ms=observed_ms)

    def _eff_config(self, floor=0.001):
        return {
            'efficiencyPolicy': {
                'version': 'v1', 'period': 'daily',
                'primaryMetric': 'time', 'unit': 'seconds',
                'floor': floor},
            'efficiencyNewCosts': {
                k: {'value': 0, 'unit': 'seconds'}
                for k in live.eff_review.COST_KINDS},
            'efficiencyQualityRisk': {'verificationPlan': ['rerun']}}

    def test_efficiency_admission_uses_live_economics(self):
        with pool(self.state) as p:
            # Two independent tasks, one retried (same taskKey twice) —
            # retries never inflate the occurrence count. 5s low estimate
            # per task -> net 10s >= floor.
            p.update([
                self._eff_occ('t1', 'a1', 'e1', 'ref-a', 5000),
                self._eff_occ('t1', 'a2', 'e2', 'ref-a', 5000),
                self._eff_occ('t2', 'a3', 'e3', 'ref-b', 5000),
            ], complete_refs={'ref-a', 'ref-b'}, removed_refs=set(),
                at=AT)
            result = p.evaluate(groups=[], config=self._eff_config(),
                                at=AT)
            problem = result['problems'][0]
            verdict = problem['kinds']['efficiency@sha-base']
            self.assertTrue(verdict['admitted'])
            self.assertEqual(verdict['verifiedTasks'], 2)
            self.assertFalse(any(k.startswith('failure@') for k in problem['kinds']))

    def test_efficiency_below_floor_names_net_blocker(self):
        with pool(self.state) as p:
            p.update([
                self._eff_occ('t1', 'a1', 'e1', 'ref-a', 100),
                self._eff_occ('t2', 'a2', 'e2', 'ref-b', 100),
            ], complete_refs={'ref-a', 'ref-b'}, removed_refs=set(),
                at=AT)
            result = p.evaluate(groups=[],
                                config=self._eff_config(floor=100.0),
                                at=AT)
            verdict = result['problems'][0]['kinds']['efficiency@sha-base']
            self.assertFalse(verdict['admitted'])
            self.assertEqual(verdict['firstBlocker'],
                             'net_benefit_below_floor')

    def test_efficiency_outside_period_is_benefit_unknown(self):
        with pool(self.state) as p:
            stale = AT - 3 * DAY
            p.update([
                self._eff_occ('t1', 'a1', 'e1', 'ref-a', 5000,
                              observed_ms=stale),
                self._eff_occ('t2', 'a2', 'e2', 'ref-b', 5000,
                              observed_ms=stale),
            ], complete_refs={'ref-a', 'ref-b'}, removed_refs=set(),
                at=AT)
            # event_at also stale -> out of the 30d pool window? No: 3d is
            # inside; but outside the daily policy period -> benefit unknown.
            result = p.evaluate(groups=[], config=self._eff_config(),
                                at=AT)
            verdict = result['problems'][0]['kinds']['efficiency@sha-base']
            self.assertFalse(verdict['admitted'])
            self.assertEqual(verdict['firstBlocker'], 'benefit_unknown')

    def test_delta_when_pool_admits_and_legacy_rejects(self):
        with pool(self.state) as p:
            p.update(two_verified_plus_unverified(),
                     complete_refs={'ref-a', 'ref-b', 'ref-c'},
                     removed_refs=set(), at=AT)
            fp = 'fp-t1'
            groups = [{'fingerprint': fp, 'publishKind': 'failure',
                       'mechanism': 'task_delivery_unconfirmed',
                       'repo': 'example/project', 'baselineSha': 'sha-base',
                       'admission': {'admitted': False,
                                     'reasons': ['independent_tasks_1<2']}}]
            result = p.evaluate(groups=groups, at=AT + DAY)
            entry = result['comparison'][0]
            self.assertEqual(entry['delta'], 'delta')
            self.assertEqual(entry['deltaReasons']['current'],
                             ['independent_tasks_1<2'])
            self.assertEqual(entry['pool'][0]['admitted'], True)

    def test_multi_baseline_verdicts_do_not_overwrite(self):
        with pool(self.state) as p:
            p.update(two_verified_plus_unverified() + [
                occ(task='t4', attempt='a4', anchor='e4', ref='ref-d',
                    baselineSha='sha-other'),
            ], complete_refs={'ref-a', 'ref-b', 'ref-c', 'ref-d'},
                removed_refs=set(), at=AT)
            result = p.evaluate(groups=[], at=AT + DAY)
            kinds = result['problems'][0]['kinds']
            self.assertIn('failure@sha-base', kinds)
            self.assertIn('failure@sha-other', kinds)
            self.assertTrue(kinds['failure@sha-base']['admitted'])
            self.assertFalse(kinds['failure@sha-other']['admitted'])

    def test_session_file_removal_withdraws_source_removed(self):
        with pool(self.state) as p:
            # A trajectory occurrence backed by a stable slot plus member
            # session-file keys: removing one member withdraws it.
            slot = 'sessions:slot-1'
            member = 'session-file:abc123'
            p.update([occ(task='t1', attempt='a1', anchor='e1',
                          ref=slot, sourceRefs=[slot, member]),
                      occ(task='t2', attempt='a2', anchor='e2',
                          ref=slot, sourceRefs=[slot, member])],
                     complete_refs={slot, member}, removed_refs=set(),
                     at=AT)
            stats = p.update([], complete_refs={slot},
                             removed_refs={'session-file:abc123'},
                             at=AT + DAY)
            self.assertEqual(stats['withdrawn'], 2)
            for row in p.occurrences():
                self.assertEqual(row['status'],
                                 pool_mod.OCCURRENCE_WITHDRAWN)
                self.assertEqual(row['status_reason'],
                                 pool_mod.WITHDRAW_SOURCE_REMOVED)
            # Terminal: the next run must not recount the withdrawal.
            stats = p.update([], complete_refs={slot},
                             removed_refs={'session-file:abc123'},
                             at=AT + 2 * DAY)
            self.assertEqual(stats['withdrawn'], 0)
            self.assertEqual(stats['suspended'], 0)

    def test_conflict_sticky_and_counted_once(self):
        with pool(self.state) as p:
            # Same-run contradictory conclusions on INSERT count once.
            stats = p.update(two_verified_plus_unverified() + [
                occ(task='t1', attempt='a1', anchor='e1', ref='ref-a',
                    reason='contradictory')],
                complete_refs={'ref-a', 'ref-b', 'ref-c'},
                removed_refs=set(), at=AT)
            self.assertEqual(stats['conflicts'], 1)
            # Next run with a single clean conclusion keeps the flag and
            # does not recount.
            stats = p.update(two_verified_plus_unverified(),
                             complete_refs={'ref-a', 'ref-b', 'ref-c'},
                             removed_refs=set(), at=AT + 1)
            self.assertEqual(stats['conflicts'], 0)
            row = [r for r in p.occurrences() if r['task_key'] == 't1'][0]
            self.assertTrue(row['conflict'])
            # A->B->A oscillation flags once, not every run.
            p2_inputs = [occ(task='t9', attempt='a9', anchor='e9',
                             ref='ref-z', reason='r1')]
            p.update(p2_inputs, complete_refs={'ref-z'}, removed_refs=set(),
                     at=AT + 2)
            p.update([occ(task='t9', attempt='a9', anchor='e9', ref='ref-z',
                          reason='r2')],
                     complete_refs={'ref-z'}, removed_refs=set(),
                     at=AT + 3)
            stats = p.update(p2_inputs,
                             complete_refs={'ref-z'}, removed_refs=set(),
                             at=AT + 4)
            self.assertEqual(stats['conflicts'], 1)
            stats = p.update(p2_inputs,
                             complete_refs={'ref-z'}, removed_refs=set(),
                             at=AT + 5)
            self.assertEqual(stats['conflicts'], 0)
            row = [r for r in p.occurrences() if r['task_key'] == 't9'][0]
            self.assertTrue(row['conflict'])

    def test_issue_state_lookup_normalizes_gh_case(self):
        class Adapter:
            def find_by_marker(self, marker):
                return {'number': 9, 'state': 'CLOSED',
                        'closedAt': '2027-01-01T00:00:00Z'}

        lookup = live._pool_issue_state_fn(Adapter())
        info = lookup('fp-x')
        self.assertEqual(info['state'], 'closed')
        self.assertIsInstance(info['closedAt'], int)

        class Missing:
            def find_by_marker(self, marker):
                return None

        self.assertEqual(live._pool_issue_state_fn(Missing())('fp-x'),
                         {'state': 'unknown', 'closedAt': None})

    def test_conflict_pauses_problem(self):
        with pool(self.state) as p:
            p.update(two_verified_plus_unverified(),
                     complete_refs={'ref-a', 'ref-b', 'ref-c'},
                     removed_refs=set(), at=AT)
            # A->B->A re-judgement of the same occurrence is contradictory
            # rule output -> conflict pauses the problem for review.
            base = [occ(task='t1', attempt='a1', anchor='e1', ref='ref-a')]
            p.update(base + two_verified_plus_unverified()[1:],
                     complete_refs={'ref-a', 'ref-b', 'ref-c'},
                     removed_refs=set(), at=AT)
            p.update([occ(task='t1', attempt='a1', anchor='e1', ref='ref-a',
                          reason='flipped-reason')],
                     complete_refs={'ref-a', 'ref-b', 'ref-c'},
                     removed_refs=set(), at=AT + 1)
            p.update(base,
                     complete_refs={'ref-a', 'ref-b', 'ref-c'},
                     removed_refs=set(), at=AT + 2)
            result = p.evaluate(groups=[], at=AT + DAY)
            self.assertEqual(result['problems'][0]['status'],
                             pool_mod.PROBLEM_PAUSED)
            self.assertEqual(result['problems'][0]['statusReason'],
                             'conflicting_evidence')
            self.assertGreaterEqual(result['funnel']['conflicts'], 1)


class LiveWiringCase(unittest.TestCase):
    """run_once end to end: pool written on execute, report section present."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / 'issues.json'
        self.state = self.root / 'state'
        self.rows = failures.fixture_dataset()
        repo = 'example/project'
        self.config = {
            'github': {'repo': repo,
                       'command': [sys.executable, '-c', GH, str(self.db)]},
            'sources': {'allowedRepos': [repo], 'baselines': {repo: {}}},
            'authorization': {'repo': repo, 'enabled': True,
                              'dailyCap': 5, 'expiresAt': 4102444800000},
            'reviewer': {'command': [sys.executable, '-c', REVIEWER]},
            'efficiency': {
                'policy': {'version': 'v1', 'period': 'daily',
                           'primaryMetric': 'time', 'unit': 'seconds',
                           'floor': 0.001},
                'newCosts': {k: {'value': 0, 'unit': 'seconds'}
                             for k in live.eff_review.COST_KINDS},
                'qualityRisk': {'verificationPlan': ['rerun']}}}

    def run_batch(self, *flags, rows=None):
        sha = self.rows[0]['trace']['task']['baselineSha']
        self.config['sources']['baselines']['example/project'][
            'baselineSha'] = sha
        cfg = self.root / 'config.json'
        cfg.write_text(json.dumps(self.config))
        traces = self.root / 'traces.json'
        traces.write_text(json.dumps(self.rows if rows is None else rows))
        args = live.build_parser().parse_args([
            'run', '--state-dir', str(self.state), '--config', str(cfg),
            '--trace', str(traces), *flags])
        return live.run_once(args)

    def test_execute_writes_pool_and_report_compares_without_publishing(self):
        report = self.run_batch('--execute')
        pool_report = report['problemPool']
        self.assertTrue(pool_report.get('enabled', True))
        self.assertIsNone(pool_report.get('error'))
        update = pool_report.get('update')
        self.assertIsNotNone(update)
        self.assertGreater(update['seen'], 0)
        self.assertEqual(update['seen'], update['inserted'])
        funnel = pool_report['funnel']
        self.assertGreater(funnel['occurrences'], 0)
        self.assertEqual(funnel['comparedGroups'], report['groups'])
        # The pool is read-only w.r.t. publish: groups/publish unchanged by it.
        self.assertIn('problemPool', report['summary'])

        # Second execute run is idempotent: occurrences re-judged, not duped.
        report2 = self.run_batch('--execute')
        update2 = report2['problemPool']['update']
        self.assertEqual(update2['inserted'], 0)
        self.assertEqual(report2['problemPool']['funnel']['occurrences'],
                         funnel['occurrences'])
        self.assertEqual(report2['problemPool']['snapshot'], 'current')

    def test_issue_link_uses_registry_and_gh_state_without_duplicate(self):
        first = self.run_batch('--execute')
        self.assertEqual(len(json.loads(self.db.read_text())), 1)
        second = self.run_batch('--execute')
        # Existing issue is linked through the real registry + fake gh
        # adapter (state OPEN -> covered), never re-created.
        self.assertEqual(len(json.loads(self.db.read_text())), 1)
        problems = second['problemPool'].get('problems') or []
        linked = [p for p in problems if p.get('issue')]
        self.assertTrue(linked, 'expected at least one linked problem')
        self.assertTrue(all(p['issue']['number'] == 1 for p in linked))
        self.assertTrue(all(p['issue']['state'] == 'open'
                            for p in linked))
        self.assertTrue(all(p['status'] == pool_mod.PROBLEM_COVERED
                            for p in linked))
        # Comparison ran against this run's real groups, all mapped.
        self.assertEqual(second['problemPool']['funnel']['unmapped'], 0)

    def test_disabled_pool_preserves_publish_registry_and_receipts(self):
        first = self.run_batch('--execute')
        self.assertEqual(len(json.loads(self.db.read_text())), 1)
        pool_file = pool_mod.pool_path(self.state)
        self.assertTrue(pool_file.is_file())
        before = pool_file.read_bytes()
        # Rollback: disable the pool — publish path, registry and the
        # pending receipt must be untouched.
        self.config['problemPool'] = {'enabled': False, 'windowDays': 7}
        second = self.run_batch('--execute')
        self.assertFalse(second['problemPool'].get('enabled'))
        self.assertNotIn('funnel', second['problemPool'])
        self.assertEqual(second['problemPool']['windowDays'], 7)
        self.assertEqual(pool_file.read_bytes(), before)
        self.assertEqual(len(json.loads(self.db.read_text())), 1)
        self.assertFalse(second['publish']
                         and any(p.get('action') == 'published'
                                 for p in second['publish']))

    def test_changed_explicit_input_withdraws_stale_anchors(self):
        first = self.run_batch('--execute')
        self.assertGreater(
            first['problemPool']['update']['inserted'], 0)
        # Same file slot, different content: surviving anchors stay valid,
        # vanished ones withdraw as not-reobserved — never suspended.
        second = self.run_batch('--execute', rows=self.rows[:1])
        update = second['problemPool']['update']
        self.assertGreater(update['withdrawn'], 0)
        self.assertEqual(update['suspended'], 0)

    def test_dry_run_never_creates_pool_file(self):
        report = self.run_batch()
        self.assertFalse(report['problemPool'].get('enabled', True)
                         and (self.state / 'live' / 'problem-pool'
                              / 'pool.sqlite').exists())
        pool_path = pool_mod.pool_path(self.state)
        self.assertFalse(pool_path.exists())


if __name__ == '__main__':
    unittest.main()
