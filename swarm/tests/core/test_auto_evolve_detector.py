"""AE-13 detectors: hit/miss/insufficient, mechanism distinction, hidden labels,
plus unknown-pattern discovery budget and gating."""

import tempfile
import unittest
from pathlib import Path

import auto_evolve_detector as detector
import auto_evolve_hypothesis as hypothesis
import auto_evolve_lifecycle as lifecycle
import auto_evolve_replay as replay
import auto_evolve_trace as trace


def doc(name):
    document = trace.normalize_trace(replay.FIXTURE_BUILDERS[name]())
    document['outcome'] = trace.classify_trace(document)
    return document


class DetectorCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)


class StartupDeliveryTests(DetectorCase):
    def test_three_mechanisms_are_distinguished(self):
        expected = {
            'startup-lost-task': 'launch_command_ineffective',
            'startup-no-turn': 'task_delivery_unconfirmed',
            'startup-status-gap': 'status_reporting_gap',
        }
        for case, mechanism in expected.items():
            with self.subTest(case=case):
                result = detector.detect('startup_delivery', doc(case))
                self.assertEqual(result['status'], 'hit')
                self.assertEqual(result['mechanism'], mechanism)
                self.assertEqual(result['detectorVersion'], 'v1')
                self.assertTrue(result['evidence'])
                self.assertTrue(result['signature'])

    def test_miss_and_insufficient(self):
        self.assertEqual(detector.detect(
            'startup_delivery', doc('startup-success'))['status'], 'miss')
        result = detector.detect('startup_delivery', doc('startup-no-delivery'))
        self.assertEqual(result['status'], 'insufficient_evidence')
        self.assertEqual(result['mechanism'], 'delivery_evidence_missing')

    def test_labels_cannot_leak_into_detection(self):
        # Same trace, opposite stored outcome label: detection must not move.
        base = doc('startup-lost-task')
        flipped = trace.normalize_trace(replay.FIXTURE_BUILDERS['startup-lost-task']())
        flipped['outcome'] = {'label': 'success'}
        self.assertEqual(detector.detect('startup_delivery', base),
                         detector.detect('startup_delivery', flipped))


class QuotaAdmissionTests(DetectorCase):
    def test_genuine_shortage_vs_stale_evidence(self):
        short = detector.detect('quota_admission', doc('quota-insufficient'))
        self.assertEqual((short['status'], short['mechanism']),
                         ('hit', 'quota_below_reserve'))
        stale = detector.detect('quota_admission', doc('quota-stale-evidence'))
        self.assertEqual((stale['status'], stale['mechanism']),
                         ('hit', 'stale_activity_evidence'))

    def test_miss_and_insufficient(self):
        self.assertEqual(detector.detect(
            'quota_admission', doc('quota-healthy'))['status'], 'miss')
        self.assertEqual(detector.detect(
            'quota_admission', doc('quota-no-snapshot'))['status'],
            'insufficient_evidence')
        # A denied-admission snapshot with no usable window rows is an
        # evidence gap, never a headroom "miss".
        bare = trace.normalize_trace(replay.FIXTURE_BUILDERS['quota-insufficient']())
        for step in bare['attempts'][0]['steps']:
            if step['kind'] == 'snapshot':
                snapshot = step['detail']['snapshot']
                snapshot.pop('primaryWindow', None)
                snapshot.pop('secondaryWindow', None)
        self.assertEqual(detector.detect(
            'quota_admission', bare)['status'], 'insufficient_evidence')


class SchedulerLedgerQuotaAdmissionTests(DetectorCase):
    """End-to-end: scheduler -> ledger -> trace_collect -> quota_admission.v2."""

    def _run_scheduler_and_detect(self, name, mutate=None):
        import auto_evolve_scheduler as scheduler
        import auto_evolve_trace_collect as collect
        from auto_evolve_fixture import window
        from auto_evolve_plan_fixture import NOW, issue, snapshot

        state_dir = self.dir / name
        data = snapshot(at=NOW, issues=[issue(1)])
        data['quotaDecision']['decidedAt'] = NOW
        pool = data['quotaDecision']['poolSnapshots']['pool']
        pool.update(
            observedAt=NOW,
            observationIsAttributed=True,
            primaryWindow=window(20, 300, NOW + 3_600_000, NOW),
            secondaryWindow=window(40, 10080, NOW + 86_400_000, NOW),
        )
        if mutate is not None:
            mutate(pool, NOW, window)
        store = scheduler.open_store(state_dir, clock=lambda: NOW)
        store.authorize(
            repo='id:repo-test',
            runtime_id='runtime-test',
            deadline_at=NOW + 12 * 3_600_000,
            provider_identity=data['authorization']['providerIdentity'],
        )
        tick_result = store.tick(
            lambda: data,
            runtime_id='runtime-test',
            launch=lambda req: {
                'status': 'started',
                'identity': {'status': 'verified', 'poolId': 'pool'},
                'delivery': {'verdict': 'development_started'},
            },
        )
        traces = collect.collect_traces(state_dir)
        self.assertEqual(len(traces), 1)
        result = detector.detect('quota_admission', traces[0], at=NOW)
        return tick_result, result

    def test_healthy_snapshot_classified_as_miss(self):
        tick_result, detection = self._run_scheduler_and_detect('healthy')
        self.assertEqual(tick_result['action'], 'launched')
        self.assertEqual(detection['status'], 'miss')

    def test_stale_unattributed_or_in_flight_triggers_stale_activity_evidence(self):
        cases = (
            ('stale', lambda pool, now, w: pool.update(isStale=True)),
            ('unattributed', lambda pool, now, w: pool.update(observationIsAttributed=False)),
            ('in-flight', lambda pool, now, w: pool.update(activeInFlight=1)),
        )
        for name, mutate in cases:
            with self.subTest(case=name):
                _, detection = self._run_scheduler_and_detect(name, mutate)
                self.assertEqual((detection['status'], detection['mechanism']),
                                 ('hit', 'stale_activity_evidence'))

    def test_real_shortage_below_reserve_plus_buffer_classified_as_quota_below_reserve(self):
        def mutate(pool, now, w):
            # 5h window: remaining 25% < 30% reserve + 15% buffer
            pool['primaryWindow'] = w(75, 300, now + 3_600_000, now)

        tick_result, detection = self._run_scheduler_and_detect('shortage', mutate)
        # Issue #566: the pool window shortage skips the only candidate and
        # reports all_candidates_blocked; the persisted pool stop still
        # drives the quota_below_reserve detection.
        self.assertEqual((tick_result['action'], tick_result['reason']),
                         ('no_launch', 'all_candidates_blocked'))
        self.assertEqual((detection['status'], detection['mechanism']),
                         ('hit', 'quota_below_reserve'))

    def test_long_task_archive_failure_has_no_quota_false_positive(self):
        # Fresh opening snapshot at launch; the task runs ~30 min and fails
        # at archive. Judged at each snapshot's own decision clock the
        # opening snapshot stays fresh and the closing snapshot cannot
        # retro-judge admission: quota_admission must miss (issue #582).
        document = trace.normalize_trace(replay._long_task_archive_failure())
        document['outcome'] = trace.classify_trace(document)
        result = detector.detect('quota_admission', document)
        self.assertEqual(result['status'], 'miss')
        self.assertNotEqual(result.get('mechanism'), 'quota_below_reserve')
        self.assertNotEqual(result.get('mechanism'), 'stale_activity_evidence')

    def test_launched_attempt_snapshots_are_not_denial_evidence(self):
        # Same fresh-but-below-reserve snapshot on a *launched* attempt:
        # admission succeeded, so no quota mechanism may be claimed even
        # though the windows look short (causality stays with the attempt's
        # own decision/termination chain).
        document = trace.normalize_trace(replay.FIXTURE_BUILDERS['quota-insufficient']())
        for attempt in document['attempts']:
            attempt['finalState'] = 'Failed'
            for step in attempt['steps']:
                if step['kind'] == 'transition' and step.get('to') == 'Blocked':
                    step['to'] = 'Failed'
                    (step.get('detail') or {}).pop('reason', None)
        document = trace.normalize_trace(document)
        document['outcome'] = trace.classify_trace(document)
        result = detector.detect('quota_admission', document)
        self.assertEqual(result['status'], 'miss')

    def test_closing_snapshot_on_launched_denied_attempt_cannot_retro_judge(self):
        # Launched attempt, healthy opening snapshot at admission, later
        # Blocked on a quota reason, and a stale closing snapshot at settle:
        # the closing snapshot is settle-time evidence and must not produce
        # stale_activity_evidence against the opening admission.
        doc = trace.normalize_trace({
            'schemaVersion': trace.TRACE_SCHEMA_VERSION,
            'task': {'taskKey': 'k', 'repo': 'r', 'issue': 1},
            'evidenceSource': {'kind': 'fixture', 'ref': 'x'},
            'clock': {'source': 'epoch_ms'},
            'coverage': {'eventCount': 0, 'attemptCount': 1, 'taskCount': 1,
                         'sources': [], 'truncated': False},
            'attempts': [
                {'attemptId': 'att-launched', 'origin': 'auto_refill',
                 'finalState': 'Blocked',
                 'steps': [
                     {'seq': 1, 'at': replay._EPOCH_MS, 'kind': 'snapshot',
                      'clockSource': 'epoch_ms', 'missing': [],
                      'detail': {'phase': 'opening', 'snapshot': {
                          'poolId': 'pool', 'observedAt': replay._EPOCH_MS,
                          'source': 'live_quota', 'isStale': False,
                          'observationIsAttributed': True,
                          'activeInFlight': 0,
                          'primaryWindow': {'usedPercent': 40,
                                            'windowMinutes': 300}}}},
                     {'seq': 2, 'at': replay._EPOCH_MS + 1000,
                      'kind': 'delivery', 'clockSource': 'epoch_ms',
                      'missing': [],
                      'detail': {'verdict': 'development_started'}},
                     {'seq': 3, 'at': replay._EPOCH_MS + 2000,
                      'kind': 'transition', 'to': 'Running',
                      'clockSource': 'epoch_ms', 'missing': [], 'detail': {}},
                     {'seq': 4, 'at': replay._EPOCH_MS + 300000,
                      'kind': 'transition', 'to': 'Blocked',
                      'clockSource': 'epoch_ms', 'missing': [],
                      'detail': {'reason': 'window_below_reserve'}},
                     {'seq': 5, 'at': replay._EPOCH_MS + 300000,
                      'kind': 'snapshot', 'clockSource': 'epoch_ms',
                      'missing': [],
                      'detail': {'phase': 'closing', 'snapshot': {
                          'poolId': 'pool',
                          'observedAt': replay._EPOCH_MS + 300000,
                          'source': 'live_quota', 'isStale': True,
                          'observationIsAttributed': True,
                          'activeInFlight': 0}}}],
                 'humanInterventions': {'count': 0, 'source': 'recorded'},
                 'evidenceRefs': []},
            ]})
        result = detector.detect('quota_admission', doc)
        self.assertEqual(result['status'], 'miss')
        for item in result.get('evidence') or []:
            self.assertNotEqual(
                (item.get('note') or ''), 'phase=closing')

    def test_per_snapshot_reasons_and_mechanisms_stay_separate(self):
        # A placeholder attempt (quota-blocked:) with a stale snapshot and a
        # dev attempt blocked on real scarcity: each evidence row keeps its
        # own mechanism and reasons instead of merging onto the first hit.
        doc = trace.normalize_trace({
            'schemaVersion': trace.TRACE_SCHEMA_VERSION,
            'task': {'taskKey': 'k', 'repo': 'r', 'issue': 1},
            'evidenceSource': {'kind': 'fixture', 'ref': 'x'},
            'clock': {'source': 'epoch_ms'},
            'coverage': {'eventCount': 0, 'attemptCount': 2, 'taskCount': 1,
                         'sources': [], 'truncated': False},
            'attempts': [
                {'attemptId': 'quota-blocked:a:pool', 'origin': 'auto_refill',
                 'finalState': None,
                 'steps': [
                     {'seq': 1, 'at': replay._EPOCH_MS, 'kind': 'snapshot',
                      'clockSource': 'epoch_ms', 'missing': [],
                      'detail': {'phase': 'closing', 'snapshot': {
                          'poolId': 'pool', 'observedAt': replay._EPOCH_MS,
                          'source': 'live_quota', 'isStale': True,
                          'observationIsAttributed': True,
                          'activeInFlight': 0}}}],
                 'humanInterventions': {'count': 0, 'source': 'recorded'},
                 'evidenceRefs': []},
                {'attemptId': 'att-dev', 'origin': 'auto_refill',
                 'finalState': 'Blocked',
                 'steps': [
                     {'seq': 1, 'at': replay._EPOCH_MS + 1000,
                      'kind': 'snapshot', 'clockSource': 'epoch_ms',
                      'missing': [],
                      'detail': {'phase': 'closing', 'snapshot': {
                          'poolId': 'pool',
                          'observedAt': replay._EPOCH_MS + 1000,
                          'source': 'live_quota', 'isStale': False,
                          'observationIsAttributed': True,
                          'activeInFlight': 0,
                          'primaryWindow': {'usedPercent': 92,
                                            'windowMinutes': 300}}}},
                     {'seq': 2, 'at': replay._EPOCH_MS + 2000,
                      'kind': 'transition', 'to': 'Blocked',
                      'clockSource': 'epoch_ms', 'missing': [],
                      'detail': {'reason': 'window_below_reserve'}}],
                 'humanInterventions': {'count': 0, 'source': 'recorded'},
                 'evidenceRefs': []},
            ]})
        result = detector.detect('quota_admission', doc)
        self.assertEqual(result['status'], 'hit')
        rows = {(item.get('attemptId'), item.get('mechanism'))
                for item in result['evidence']}
        self.assertEqual(rows, {
            ('quota-blocked:a:pool', 'stale_activity_evidence'),
            ('att-dev', 'quota_below_reserve')})
        stale_row = next(item for item in result['evidence']
                         if item.get('mechanism') == 'stale_activity_evidence')
        self.assertIn('isStale=True', stale_row.get('reasons') or [])


class HypothesisTests(DetectorCase):
    def sample(self, **overrides):
        row = {'traceId': 't1', 'taskKey': 'k1', 'outcome': 'confirmed_failure',
               'detections': {'startup_delivery': {'status': 'miss'}},
               'reason': 'unexplained_failure'}
        row.update(overrides)
        return row

    def valid_hypothesis(self, **overrides):
        value = {'claim': 'wrapper drops the prompt on zsh',
                 'supportEvidence': ['trace:t1 step 4'],
                 'counterEvidence': [],
                 'validationMethod': 'replay fixture with sh vs zsh',
                 'falsifiable': True}
        value.update(overrides)
        return value

    def test_selection_bounds_and_reasons(self):
        rows = [self.sample(traceId='t%d' % i, taskKey='k%d' % i)
                for i in range(30)]
        rows.append(self.sample(traceId='ok', outcome='success'))
        selected = hypothesis.select_unexplained(rows, max_samples=5)
        self.assertEqual(len(selected), 5)
        self.assertTrue(all(row['reason'] == 'unexplained_failure'
                            for row in selected))

    def test_contradictory_detections_selected(self):
        row = self.sample(detections={
            'a': {'status': 'hit'}, 'b': {'status': 'miss'}})
        selected = hypothesis.select_unexplained([row])
        self.assertEqual(selected[0]['reason'], 'contradictory_detections')

    def test_discover_proposed_and_store(self):
        result = hypothesis.discover([self.sample()],
                                     lambda s: self.valid_hypothesis(),
                                     store_dir=self.dir)
        self.assertEqual(result['proposed'], 1)
        stored = hypothesis.list_hypotheses(self.dir)
        self.assertEqual(len(stored), 1)
        self.assertEqual(stored[0]['claim'],
                         'wrapper drops the prompt on zsh')

    def test_timeout_and_invalid_stay_pending(self):
        def analyzer(sample):
            if sample['traceId'] == 'a':
                raise hypothesis.AnalysisTimeout()
            return {'claim': 'vague'}

        result = hypothesis.discover(
            [self.sample(traceId='a'), self.sample(traceId='b')],
            analyzer, store_dir=self.dir)
        self.assertEqual(result['pending'], 2)
        self.assertEqual(result['proposed'], 0)

    def test_budget_caps_analyses(self):
        seen = []
        result = hypothesis.discover(
            [self.sample(traceId='t%d' % i, taskKey='k%d' % i)
             for i in range(10)],
            lambda s: seen.append(s) or self.valid_hypothesis(),
            budget=3)
        self.assertEqual(result['analyzed'], 3)
        self.assertEqual(len(seen), 3)

    def test_activation_requires_both_gates(self):
        hyp = hypothesis.normalize_hypothesis(
            self.valid_hypothesis(), sample_refs=['t1'])
        candidate = hypothesis.register_detector_candidate(hyp)
        self.assertFalse(candidate['activated'])
        with self.assertRaises(lifecycle.LifecycleError) as caught:
            hypothesis.activate_candidate(candidate, security_review=None,
                                          isolated_validation='passed')
        self.assertEqual(caught.exception.code, 'security_review_required')
        promoted = hypothesis.activate_candidate(
            candidate, security_review='passed', isolated_validation='passed')
        self.assertTrue(promoted['activated'])


class ReplayReportTests(DetectorCase):
    def test_offline_report_shape(self):
        report = replay.offline_report()
        self.assertEqual(report['cases'], len(replay.FIXTURE_BUILDERS))
        self.assertTrue(report['draftWorthy'])
        group = report['draftWorthy'][0]
        self.assertEqual(group['independentTasks'], 2)
        self.assertEqual(group['mechanism'], 'launch_command_ineffective')
        self.assertFalse(report['counterexamples'])


if __name__ == '__main__':
    unittest.main()
