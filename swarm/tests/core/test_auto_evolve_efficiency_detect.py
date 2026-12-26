"""AE-16 §2 detectors and baselines: duplicate-read boundaries, polling K
edges, clock incomparability, offline report and admission."""

import copy
import unittest

import auto_evolve_efficiency_detect as detect
import auto_evolve_efficiency_replay as replay
import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace


def dataset():
    return {row['case']: row['trace'] for row in replay.fixture_dataset()}


def renormalize(document):
    """Mutated fixture traces lose the classified outcome before re-entry."""
    document = copy.deepcopy(document)
    document.pop('outcome', None)
    document.pop('traceId', None)
    return trace.normalize_trace(document)


def detect_one(case, detector_id, policy=None):
    return detect.detect(detector_id, dataset()[case], policy=policy)


class DetectorVersionTests(unittest.TestCase):
    def test_duplicate_read_reports_v2(self):
        # The write-segmented algorithm is v2: the registry entry feeds
        # detector_versions() (live cache keys) and results stamp 'v2',
        # matching the quota_admission.v2 convention.
        self.assertEqual(detect.detector_versions()['duplicate_read'],
                         'duplicate_read.v2')
        result = detect.detect('duplicate_read', dataset()['eff-dup-read-a'])
        self.assertEqual(result['detectorVersion'], 'v2')


class DuplicateReadTests(unittest.TestCase):
    def test_verified_duplicate_on_success_task(self):
        # Waste exists in successful work; the outcome label is not the gate.
        result = detect_one('eff-dup-read-a', 'duplicate_read')
        self.assertEqual(result['status'], 'hit')
        self.assertEqual(result['mechanism'], 'repeated_identical_read')
        group = result['candidates'][0]
        self.assertEqual(group['reads'], 3)
        self.assertEqual(group['path'], 'src/a.py')
        self.assertEqual(group['range'], '10-40')

    def test_same_file_different_ranges_miss(self):
        result = detect_one('eff-segmented', 'duplicate_read')
        self.assertEqual(result['status'], 'miss')

    def test_post_change_reread_excluded(self):
        # Read → edit → read: the second read is legitimate re-verification.
        result = detect_one('eff-post-edit', 'duplicate_read')
        self.assertEqual(result['status'], 'miss')

    def test_forced_recheck_excluded(self):
        # Rebuild one case with a forced-recheck flag on the repeats.
        doc = renormalize(dataset()['eff-dup-read-a'])
        for attempt in doc['attempts']:
            for step in attempt['steps']:
                if step.get('kind') == 'tool' and step.get('seq', 0) > 2:
                    step['detail']['forcedRecheck'] = True
        doc = renormalize(doc)
        result = detect.detect('duplicate_read', doc)
        self.assertNotEqual(result['status'], 'hit')

    def test_missing_digest_or_write_coverage_is_pending(self):
        doc = renormalize(dataset()['eff-dup-read-a'])
        for attempt in doc['attempts']:
            for step in attempt['steps']:
                if step.get('kind') == 'tool':
                    step['contentDigest'] = None
                    step['writes'] = {'covered': False, 'records': None}
        doc = renormalize(doc)
        result = detect.detect('duplicate_read', doc)
        self.assertEqual(result['status'], 'pending_verification')
        self.assertEqual(result['counts']['verifiedGroups'], 0)
        self.assertEqual(result['counts']['pendingGroups'], 1)


class PollBoundaryTests(unittest.TestCase):
    def test_k_minus_one_is_miss(self):
        # eff-poll-k1 has exactly two unchanged polls; K=3 must not fire.
        result = detect_one('eff-poll-k1', 'no_progress_poll',
                            policy={'k': 3})
        self.assertEqual(result['status'], 'miss')
        self.assertEqual(result['counts']['maxRun'], 2)

    def test_k_boundary_hits(self):
        result = detect_one('eff-poll-k3', 'no_progress_poll',
                            policy={'k': 3})
        self.assertEqual(result['status'], 'hit')
        self.assertEqual(result['candidates'][0]['queries'], 3)

    def test_aaa_b_first_run_still_counts(self):
        # Regression guard: A,A,A,B at K=3 must not swallow the first run.
        result = detect_one('eff-poll-change', 'no_progress_poll',
                            policy={'k': 3})
        self.assertEqual(result['status'], 'hit')
        run = result['candidates'][0]
        self.assertEqual(run['queries'], 3)
        self.assertEqual(run['firstSeq'], 2)
        self.assertEqual(run['lastSeq'], 4)

    def test_unset_k_reports_counts_only(self):
        result = detect_one('eff-poll-k3', 'no_progress_poll', policy={})
        self.assertEqual(result['status'], 'observed')
        self.assertEqual(result['counts']['maxRun'], 3)

    def test_no_deadline_proof_is_pending_not_hit(self):
        doc = renormalize(dataset()['eff-poll-k3'])
        for attempt in doc['attempts']:
            for step in attempt['steps']:
                (step.get('detail') or {}).pop('deadlineProof', None)
        doc = renormalize(doc)
        result = detect.detect('no_progress_poll', doc, policy={'k': 3})
        self.assertEqual(result['status'], 'pending_verification')

    def test_required_cadence_excluded(self):
        doc = renormalize(dataset()['eff-poll-k3'])
        for attempt in doc['attempts']:
            for step in attempt['steps']:
                if step.get('kind') == 'tool':
                    step['detail']['polling'] = {'required': True}
        doc = renormalize(doc)
        result = detect.detect('no_progress_poll', doc, policy={'k': 3})
        self.assertEqual(result['status'], 'miss')


class BaselineTests(unittest.TestCase):
    def _analysis(self, task_key, tools, **comparability):
        task = {'taskKey': task_key}
        task.update({'taskType': 't', 'scale': 's', 'model': 'm',
                     'environment': 'e', 'acceptanceScope': 'a'})
        task.update(comparability)
        return {'traceId': 'x', 'task': task,
                'dimensions': {'tools': {'total': tools, 'byTool': {},
                                         'byKind': {}, 'reads': 0,
                                         'writes': 0, 'queryLike': 0},
                               'time': {'executionCumulativeMs': None},
                               'tokens_cost': {'totals': {}}}}

    def test_comparable_group_and_incomparable_listed(self):
        rows = [self._analysis('a' * 8, 10), self._analysis('b' * 8, 20),
                self._analysis('c' * 8, 30, model='other')]
        baseline = detect.build_baseline(rows, metric='toolCalls')
        self.assertEqual(len(baseline['baselines']), 2)
        sizes = sorted(b['sampleSize'] for b in baseline['baselines'])
        self.assertEqual(sizes, [1, 2])
        small = [b for b in baseline['baselines'] if b['sampleSize'] == 1][0]
        self.assertEqual(small['inference'], 'observation_only')
        large = [b for b in baseline['baselines'] if b['sampleSize'] == 2][0]
        self.assertEqual(large['inference'], 'baseline')
        self.assertEqual(large['distribution']['min'], 10)
        self.assertEqual(large['distribution']['max'], 20)

    def test_missing_comparability_key_is_incomparable(self):
        row = self._analysis('d' * 8, 5)
        del row['task']['model']
        baseline = detect.build_baseline([row], metric='toolCalls')
        self.assertEqual(baseline['baselines'], [])
        self.assertEqual(baseline['incomparable'][0]['missing'], ['model'])


class OfflineReportTests(unittest.TestCase):
    def test_report_is_deterministic(self):
        first = replay.offline_report()
        second = replay.offline_report()
        self.assertEqual(lifecycle.canonical(first),
                         lifecycle.canonical(second))

    def test_documented_waste_detected_exclusions_hold(self):
        report = replay.offline_report()
        self.assertEqual(report['counterexamples'], [])
        hits = {(row['case'], det) for row in report['detail']
                for det, value in row['detections'].items()
                if value['status'] == 'hit'}
        self.assertIn(('eff-dup-read-a', 'duplicate_read'), hits)
        self.assertIn(('eff-dup-read-b', 'duplicate_read'), hits)
        self.assertIn(('eff-poll-k3', 'no_progress_poll'), hits)
        self.assertIn(('eff-poll-change', 'no_progress_poll'), hits)
        for case in ('eff-segmented', 'eff-post-edit', 'eff-poll-k1',
                     'eff-missing-usage'):
            for value in next(r for r in report['detail']
                              if r['case'] == case)['detections'].values():
                self.assertNotEqual(value['status'], 'hit', case)

    def test_admission_needs_two_independent_reproduced_tasks(self):
        report = replay.offline_report()
        self.assertEqual(len(report['draftWorthy']), 1)
        group = report['draftWorthy'][0]
        self.assertEqual(group['mechanism'], 'repeated_identical_read')
        self.assertEqual(group['independentTasks'], 2)
        # Polling hits exist but each comes from a single task → no draft.
        mechanisms = {g['mechanism'] for g in report['draftWorthy']}
        self.assertNotIn('no_progress_polling', mechanisms)

    def test_failure_and_efficiency_share_fingerprint_namespace(self):
        # The same verified mechanism reported by both analyzers lands on one
        # fingerprint; kinds stay separate for admission accounting.
        import auto_evolve_cluster as cluster
        import auto_evolve_efficiency_review as eff_review
        failure = {'kind': 'failure', 'taskKey': 'a' * 64,
                   'mechanism': 'repeated_identical_read',
                   'location': 'auto-evolve.duplicate_read',
                   'signature': 'same-scope-same-digest-no-write',
                   'outcome': 'confirmed_failure',
                   'reproducibleOnBaseline': True}
        efficiency = dict(failure, kind='efficiency',
                          taskKey='b' * 64, outcome='success')
        groups = cluster.cluster_candidates([failure, efficiency])
        self.assertEqual(len(groups), 1)
        self.assertEqual(sorted(groups[0]['kinds']), ['efficiency', 'failure'])
        admission = eff_review.efficiency_admission(groups[0]['candidates'])
        self.assertFalse(admission['admitted'])
        self.assertEqual(admission['independentTasks'], 1)


def observer_doc(tool_steps):
    """Minimal normalized trace carrying tool steps with detail facts."""
    steps = [{'seq': 1, 'at': 0, 'kind': 'attempt-opened',
              'clockSource': 'epoch_ms', 'missing': [], 'detail': {}}]
    for index, fields in enumerate(tool_steps, start=2):
        detail = {'canonicalKind': 'exec_other'}
        detail.update(fields.pop('detail', {}))
        steps.append({'seq': index, 'at': fields.pop('at', index * 1000),
                      'kind': 'tool', 'tool': fields.pop('tool', 'exec'),
                      'clockSource': 'epoch_ms', 'missing': [],
                      'detail': detail, **fields})
    steps.append({'seq': len(steps) + 1, 'at': 999_999, 'kind': 'transition',
                  'to': 'Accepted', 'clockSource': 'epoch_ms',
                  'missing': [], 'detail': {}})
    document = {
        'schemaVersion': trace.TRACE_SCHEMA_VERSION,
        'task': {'taskKey': 'e' * 64, 'repo': 'id:repo', 'issue': 9,
                 'baselineSha': 'b' * 40, 'authorizationVersion': 'a1'},
        'evidenceSource': {'kind': 'fixture', 'ref': 'observer-test',
                           'snapshotDigest': 'd' * 64},
        'clock': {'source': 'epoch_ms'},
        'coverage': {'eventCount': len(steps), 'attemptCount': 1,
                     'taskCount': 1,
                     'sources': [{'kind': 'fixture', 'ref': 'observer-test',
                                  'records': 1, 'truncated': 0,
                                  'missing': []}],
                     'truncated': False},
        'attempts': [{'attemptId': 'att-obs', 'origin': 'agent',
                      'finalState': 'Accepted', 'steps': steps,
                      'humanInterventions': {'count': 0,
                                             'durationSeconds': 0.0,
                                             'source': 'recorded'},
                      'evidenceRefs': []}],
    }
    normalized = trace.normalize_trace(document)
    normalized['outcome'] = trace.classify_trace(normalized)
    return normalized


def _read_step(digest='a' * 64, *, covered=True, path='src/x.py'):
    return {
        'tool': 'Read', 'object': path,
        'readScope': {'kind': 'file', 'path': path, 'selector': '10-40'},
        'contentDigest': digest,
        'writes': {'covered': covered, 'records': None},
        'detail': {'canonicalKind': 'read'},
    }


def _edit_step(path='src/x.py'):
    return {'tool': 'Edit', 'object': path,
            'detail': {'canonicalKind': 'edit'}}


def _poll_step(progress='a' * 64, *, obj='cell-9', proof=True):
    detail = {'canonicalKind': 'exec_other', 'query': True}
    if proof:
        detail['deadlineProof'] = True
    fields = {'tool': 'wait', 'progressDigest': progress, 'detail': detail}
    if obj is not None:
        fields['object'] = obj
    return fields


class RealShapeBoundaryTests(unittest.TestCase):
    """Return shapes collected from native traces: the three duplicate-read
    outcomes and no-progress polling over interleaved steps."""

    def test_duplicate_read_without_write_hits(self):
        document = observer_doc([_read_step(), _read_step()])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'hit')

    def test_write_ends_segment_and_post_edit_pair_hits(self):
        # R, write, R, R: the edit ends the old segment; the two post-edit
        # reads form one duplicate group (issue #582 — the first post-edit
        # read heads the new segment instead of being dropped).
        document = observer_doc(
            [_read_step(), _edit_step(), _read_step(), _read_step()])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'hit')
        group = result['candidates'][0]
        self.assertEqual(group['reads'], 2)
        self.assertEqual(result['counts']['verifiedGroups'], 1)

    def test_single_post_edit_read_stays_miss(self):
        # R, write, R: one re-read after the edit is legitimate verification.
        document = observer_doc([_read_step(), _edit_step(), _read_step()])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'miss')

    def test_write_to_other_path_does_not_break_segment(self):
        # A write proven to target a different file is irrelevant to this
        # read key: R(x), edit(y), R(x), R(x) still groups the x reads.
        def other_edit():
            step = _edit_step(path='src/other.py')
            step['readScope'] = {'kind': 'file', 'path': 'src/other.py',
                                 'selector': 'all'}
            return step
        document = observer_doc(
            [_read_step(), other_edit(), _read_step(), _read_step()])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'hit')
        self.assertEqual(result['candidates'][0]['reads'], 3)

    def test_unknown_write_scope_breaks_every_segment(self):
        # An edit with no structured path is conservatively an episode
        # boundary for every read key.
        def blind_edit():
            return {'tool': 'Edit', 'object': 'src/x.py',
                    'detail': {'canonicalKind': 'edit'}}
        document = observer_doc(
            [_read_step(), blind_edit(), _read_step(), _read_step()])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'hit')
        self.assertEqual(result['candidates'][0]['reads'], 2)

    def test_segments_on_both_sides_of_write_each_count(self):
        # R,R,edit,R,R: both unchanged runs are duplicate groups.
        document = observer_doc(
            [_read_step(), _read_step(), _edit_step(),
             _read_step(), _read_step()])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'hit')
        self.assertEqual(result['counts']['verifiedGroups'], 2)
        self.assertEqual(sorted(c['reads'] for c in result['candidates']),
                         [2, 2])

    def test_unknown_write_state_stays_pending(self):
        document = observer_doc([
            _read_step(covered=False), _read_step(covered=False)])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'pending_verification')

    def test_divergent_content_is_not_a_duplicate_group(self):
        document = observer_doc([_read_step('a' * 64), _read_step('b' * 64)])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'miss')

    def test_recurring_digest_across_intervening_read_is_not_a_pair(self):
        # d1, d2, d1: the middle read proves the content changed; the first
        # and last reads are separate episodes, not one unchanged duplicate.
        document = observer_doc([
            _read_step('a' * 64), _read_step('b' * 64), _read_step('a' * 64)])
        result = detect.detect('duplicate_read', document)
        self.assertEqual(result['status'], 'miss')
        self.assertEqual(result['counts']['verifiedGroups'], 0)

    def test_interleaved_non_query_steps_do_not_break_poll_series(self):
        document = observer_doc([
            _poll_step(), _read_step(), _poll_step(), _poll_step()])
        result = detect.detect('no_progress_poll', document, policy={'k': 3})
        self.assertEqual(result['status'], 'hit')
        self.assertEqual(result['counts']['series'], 1)
        self.assertEqual(result['candidates'][0]['queries'], 3)

    def test_poll_changed_progress_still_flushes(self):
        document = observer_doc([
            _poll_step('a' * 64), _poll_step('a' * 64),
            _poll_step('b' * 64), _poll_step('b' * 64)])
        result = detect.detect('no_progress_poll', document, policy={'k': 3})
        self.assertEqual(result['status'], 'miss')
        self.assertEqual(result['counts']['maxRun'], 2)

    def test_query_without_object_still_groups_by_tool_and_progress(self):
        document = observer_doc([
            _poll_step(obj=None), _poll_step(obj=None), _poll_step(obj=None)])
        result = detect.detect('no_progress_poll', document, policy={'k': 3})
        self.assertEqual(result['status'], 'hit')
        self.assertEqual(result['counts']['series'], 1)

    def test_write_between_polls_flushes_the_series(self):
        # Non-query reads/turns may interleave, but a state-changing write is
        # an episode boundary: poll, poll, edit, poll must not form one run.
        document = observer_doc([
            _poll_step(), _poll_step(), _edit_step(), _poll_step()])
        result = detect.detect('no_progress_poll', document,
                               policy={'k': 3, 'proof': True})
        self.assertNotEqual(result['status'], 'hit')
        self.assertEqual(result['counts']['maxRun'], 2)


class ObserverDetectorTests(unittest.TestCase):
    """P1-1/P1-2/P1-3: pure observers report facts, never candidates."""

    def test_large_output_reports_concentration(self):
        doc = observer_doc([
            {'detail': {'recordedOutputBytes': 40_000, 'outcome': 'ok',
                        'outputTruncated': True}},
            {'detail': {'recordedOutputBytes': 2_000, 'outcome': 'ok'}},
            {'detail': {'recordedOutputBytes': 500, 'outcome': 'ok'}},
            {'detail': {}},
        ])
        result = detect.detect('large_output', doc)
        self.assertEqual(result['status'], 'observed')
        self.assertEqual(result['detectorVersion'], 'v1')
        counts = result['counts']
        self.assertEqual(counts['toolSteps'], 4)
        self.assertEqual(counts['withOutputBytes'], 3)
        self.assertEqual(counts['totalOutputBytes'], 42_500)
        self.assertEqual(counts['maxSingleBytes'], 40_000)
        self.assertEqual(counts['overThreshold'], 1)
        self.assertEqual(counts['truncatedCalls'], 1)
        top = result['candidates'][0]['topOutputs']
        self.assertEqual(top[0]['bytes'], 40_000)
        self.assertAlmostEqual(top[0]['share'], 40_000 / 42_500)

    def test_large_output_without_bytes_is_insufficient(self):
        doc = observer_doc([{'detail': {'outcome': 'ok'}}])
        result = detect.detect('large_output', doc)
        self.assertEqual(result['status'], 'insufficient_evidence')

    def test_long_wait_grades_evidence_without_adjacency(self):
        doc = observer_doc([
            {'tool': 'exec', 'detail': {'durationMs': 90_000,
                                       'recordedOutputBytes': 100}},
            {'tool': 'read', 'detail': {'durationMs': 10,
                                        'recordedOutputBytes': 800}},
            {'tool': 'wait', 'detail': {'durationMs': 5_000,
                                        'poll_object': 'cell-1'}},
            {'tool': 'exec', 'detail': {'durationMs': 45_000,
                                        'requiresEscalation': True,
                                        'recordedOutputBytes': 9_000}},
            {'tool': 'build', 'detail': {'durationMs': 120_000,
                                         'recordedOutputBytes': 300}},
        ])
        result = detect.detect('long_wait_or_sleep', doc)
        self.assertEqual(result['status'], 'observed')
        self.assertEqual(result['detectorVersion'], 'v1')
        by_tier = result['counts']['byTier']
        # wait name → explicit; escalation → permission_request;
        # 90s+100B and 120s+300B → long_low_output (builds labelled, not
        # condemned); steps below minWaitMs are ignored.
        self.assertEqual(by_tier['explicit_sleep_wait'], 1)
        self.assertEqual(by_tier['permission_request'], 1)
        self.assertEqual(by_tier['long_low_output'], 2)
        self.assertEqual(by_tier['unexplained_duration'], 0)
        self.assertEqual(result['counts']['events'], 4)

    def test_long_wait_unknown_bytes_is_unexplained_not_low_output(self):
        doc = observer_doc([
            # Long call, output size never recorded → unexplained, not "quiet".
            {'tool': 'exec', 'detail': {'durationMs': 90_000}},
            # Long call, recorded zero bytes → genuinely low output.
            {'tool': 'exec', 'detail': {'durationMs': 90_000,
                                        'recordedOutputBytes': 0}},
        ])
        result = detect.detect('long_wait_or_sleep', doc)
        by_tier = result['counts']['byTier']
        self.assertEqual(by_tier['unexplained_duration'], 1)
        self.assertEqual(by_tier['long_low_output'], 1)

    def test_observers_never_become_candidates(self):
        # Even a forged 'hit' status on an observer id is dropped by the
        # candidate gate — the建单 isolation is structural, not cosmetic.
        import auto_evolve_efficiency_replay as replay_mod
        detections = {
            'large_output': {'status': 'hit', 'mechanism': 'x',
                             'candidates': [{'bytes': 1}]},
            'long_wait_or_sleep': {'status': 'observed',
                                   'mechanism': 'y', 'candidates': []},
            'duplicate_read': {'status': 'miss', 'mechanism': 'z',
                               'candidates': []},
        }
        rows = [{'case': 'eff-x', 'outcome': 'success', 'taskKey': 't' * 64,
                 'detections': detections}]
        self.assertEqual(replay_mod._candidate_rows(rows), [])


def span_doc(attempts):
    """Normalized trace with session_open link fields, turn and tool exec
    intervals — the shape ``long_session_span.v1`` reads."""
    docs = []
    for spec in attempts:
        open_detail = {'phase': 'session_open',
                       'agent': spec.get('agent', 'agent'),
                       'sessionId': spec.get('session_id'),
                       'parentThreadId': spec.get('parent_thread_id'),
                       'threadSource': spec.get('thread_source')}
        if 'entry_markers' in spec:
            open_detail['entryMarkers'] = spec['entry_markers']
        if 'session_phase' in spec:
            open_detail['sessionPhase'] = spec['session_phase']
        steps = [{
            'seq': 1, 'at': spec.get('opened_at', 0), 'kind': 'attempt-opened',
            'clockSource': 'epoch_ms', 'missing': [],
            'detail': open_detail}]
        seq = 2
        for start, end in spec.get('turns') or []:
            steps.append({'seq': seq, 'at': start, 'kind': 'note',
                          'clockSource': 'epoch_ms', 'missing': [],
                          'detail': {'phase': 'turn', 'durationMs': end - start,
                                     'exec': {'start': start, 'end': end,
                                              'clockSource': 'epoch_ms'}}})
            seq += 1
        for tool in spec.get('tools') or []:
            start, end = tool['exec']
            detail = {'canonicalKind': 'exec_other',
                      'exec': {'start': start, 'end': end,
                               'clockSource': 'epoch_ms'}}
            detail.update(tool.get('detail') or {})
            fields = {'seq': seq, 'at': start, 'kind': 'tool',
                      'tool': tool.get('tool', 'exec'),
                      'object': tool.get('object'),
                      'clockSource': 'epoch_ms', 'missing': [],
                      'detail': detail}
            steps.append(fields)
            seq += 1
        for retry in spec.get('retries') or []:
            start, end = retry['exec']
            detail = {'phase': 'provider_retry_wait',
                      'evidence': 'explicit_retry_event',
                      'reason': retry.get('reason', 'rate_limit'),
                      'statusCode': retry.get('status_code', 429),
                      'sourceLine': retry.get('line'),
                      'exec': {'start': start, 'end': end,
                               'clockSource': 'epoch_ms'}}
            detail.update(retry.get('detail') or {})
            steps.append({'seq': seq, 'at': start, 'kind': 'note',
                          'clockSource': 'epoch_ms', 'missing': [],
                          'detail': detail})
            seq += 1
        if spec.get('last_at') is not None:
            detail = {'phase': 'usage'}
            if 'usage_fields' in spec:
                detail['fields'] = spec['usage_fields']
            usage_step = {'seq': seq, 'at': spec['last_at'], 'kind': 'note',
                          'clockSource': 'epoch_ms', 'missing': [],
                          'detail': detail}
            if 'usage_tokens' in spec:
                usage_step['tokens'] = spec['usage_tokens']
            steps.append(usage_step)
        docs.append({'attemptId': spec['attempt_id'],
                     'origin': spec.get('agent', 'agent'),
                     'steps': steps,
                     'humanInterventions': {'count': 0,
                                            'durationSeconds': 0.0,
                                            'source': 'recorded'},
                     'evidenceRefs': []})
    document = {
        'schemaVersion': trace.TRACE_SCHEMA_VERSION,
        'task': {'taskKey': 'f' * 64, 'repo': 'id:repo', 'issue': 11,
                 'baselineSha': 'b' * 40, 'authorizationVersion': 'a1'},
        'evidenceSource': {'kind': 'fixture', 'ref': 'span-test',
                           'snapshotDigest': 'd' * 64},
        'clock': {'source': 'epoch_ms'},
        'coverage': {'eventCount': 0, 'attemptCount': len(docs),
                     'taskCount': 1,
                     'sources': [{'kind': 'fixture', 'ref': 'span-test',
                                  'records': len(docs), 'truncated': 0,
                                  'missing': []}],
                     'truncated': False},
        'attempts': docs,
    }
    normalized = trace.normalize_trace(document)
    normalized['outcome'] = trace.classify_trace(normalized)
    return normalized


class LongSessionSpanTests(unittest.TestCase):
    """long_session_span.v1: top-K attributed segments, observer-only."""

    def _result(self, doc, policy=None):
        return detect.detect('long_session_span', doc, policy=policy)

    def test_poll_series_aggregates_sleep_check_run(self):
        doc = span_doc([{
            'attempt_id': 'att-1', 'session_id': 'S1', 'last_at': 140_000,
            'turns': [(0, 140_000)],
            'tools': [
                {'exec': (1_000, 61_000), 'object': 'cell-1',
                 'detail': {'command': 'sleep 60'}},
                {'exec': (62_000, 70_000), 'object': 'cell-1',
                 'detail': {'query': True, 'command': 'orca check'}},
                {'exec': (71_000, 131_000), 'object': 'cell-1',
                 'detail': {'command': 'sleep 60'}},
            ],
        }])
        result = self._result(doc)
        self.assertEqual(result['status'], 'observed')
        self.assertNotEqual(result['status'], 'hit')
        entry = result['candidates'][0]
        self.assertEqual(entry['sessionSpanMs'], 140_000)
        top = entry['segments'][0]
        self.assertEqual(top['cause'], 'poll_series')
        self.assertEqual(top['polls'], 3)
        self.assertEqual(top['durationMs'], 130_000)
        self.assertEqual(top['object'], 'cell-1')
        self.assertEqual(result['counts']['pollSeries'], 1)

    def test_delegated_wait_requires_recorded_parent_link(self):
        child = {
            'attempt_id': 'att-child', 'session_id': 'CHILD',
            'parent_thread_id': 'PARENT', 'thread_source': 'subagent',
            'turns': [(60_000, 190_000)], 'tools': [],
        }
        parent = {
            'attempt_id': 'att-parent', 'session_id': 'PARENT',
            'thread_source': 'user', 'turns': [(0, 200_000)],
            'tools': [{'exec': (50_000, 51_000),
                       'detail': {'canonicalKind': 'read'}}],
        }
        result = self._result(span_doc([parent, child]))
        row = next(c for c in result['candidates']
                   if c['attemptId'] == 'att-parent')
        causes = {seg['cause'] for seg in row['segments']}
        self.assertEqual(causes,
                         {'delegated_agent_wait', 'model_or_unattributed'})
        delegated = next(seg for seg in row['segments']
                         if seg['cause'] == 'delegated_agent_wait')
        self.assertEqual(delegated['childAttemptIds'], ['att-child'])
        self.assertEqual(result['counts']['delegatedWaitSegments'], 1)

    def test_missing_or_mismatched_link_stays_unattributed(self):
        for parent_id in (None, 'OTHER'):
            child = {
                'attempt_id': 'att-child', 'session_id': 'CHILD',
                'parent_thread_id': parent_id,
                'turns': [(60_000, 190_000)], 'tools': [],
            }
            parent = {
                'attempt_id': 'att-parent', 'session_id': 'PARENT',
                'turns': [(0, 200_000)],
                'tools': [{'exec': (50_000, 51_000),
                           'detail': {'canonicalKind': 'read'}}],
            }
            result = self._result(span_doc([parent, child]))
            row = next(c for c in result['candidates']
                       if c['attemptId'] == 'att-parent')
            self.assertTrue(all(seg['cause'] == 'model_or_unattributed'
                                for seg in row['segments']), parent_id)
            overlapping = [seg for seg in row['segments']
                           if seg['start'] <= 60_000 < seg['end']]
            self.assertTrue(all(seg.get('unprovenChildOverlaps') == 1
                                for seg in overlapping), parent_id)

    def test_long_tool_calls_reuse_wait_tiers(self):
        doc = span_doc([{
            'attempt_id': 'att-1', 'session_id': 'S1',
            'turns': [(0, 100_000)],
            'tools': [
                {'exec': (0, 45_000),
                 'detail': {'command': 'sleep 45'}},
                {'exec': (50_000, 98_000),
                 'detail': {'canonicalKind': 'exec_other',
                            'recordedOutputBytes': 100}},
            ],
        }])
        result = self._result(doc)
        causes = {seg['cause'] for seg in result['candidates'][0]['segments']}
        self.assertEqual(causes, {'explicit_sleep_wait', 'long_low_output'})

    def test_provider_retry_wait_from_explicit_event(self):
        doc = span_doc([{
            'attempt_id': 'att-1', 'session_id': 'S1', 'last_at': 130_000,
            'turns': [(0, 130_000)],
            'retries': [{'exec': (60_000, 120_000), 'reason': 'rate_limit',
                         'status_code': '429', 'line': 7}],
        }])
        result = self._result(doc)
        self.assertEqual(result['status'], 'observed')
        self.assertNotEqual(result['status'], 'hit')
        row = result['candidates'][0]
        retry = next(seg for seg in row['segments']
                     if seg['cause'] == 'provider_retry_wait')
        self.assertEqual((retry['start'], retry['end']), (60_000, 120_000))
        self.assertEqual(retry['statusCodes'], [429])
        self.assertEqual(retry['reasons'], ['rate_limit'])
        self.assertEqual(retry['sourceLines'], [7])
        self.assertEqual(row['byCause']['provider_retry_wait'], 1)
        self.assertEqual(row['byCause']['model_or_unattributed'], 1)
        self.assertEqual(result['counts']['providerRetryWaitSegments'], 1)

    def test_long_interval_without_retry_evidence_stays_model_or_unattributed(self):
        # Three hours in one turn gap with no retry/429 event: duration alone
        # never proves provider throttling.
        doc = span_doc([{
            'attempt_id': 'att-1', 'session_id': 'S1',
            'last_at': 10_800_000, 'turns': [(0, 10_800_000)], 'tools': [],
        }])
        result = self._result(doc)
        causes = {seg['cause'] for seg in result['candidates'][0]['segments']}
        self.assertEqual(causes, {'model_or_unattributed'})
        self.assertNotIn('provider_retry_wait', result['counts']['byCause'])
        self.assertEqual(result['counts']['providerRetryWaitSegments'], 0)

    def test_provider_retry_without_explicit_signal_fails_closed(self):
        for extra in ({'status_code': None, 'reason': None},
                      {'status_code': 503, 'reason': 'mystery'},
                      {'status_code': 429, 'detail': {'evidence': None}}):
            with self.subTest(extra=extra):
                retry = {'exec': (30_000, 90_000), 'status_code': 429,
                         'reason': 'rate_limit'}
                retry.update(extra)
                doc = span_doc([{
                    'attempt_id': 'att-1', 'session_id': 'S1',
                    'turns': [(0, 120_000)], 'tools': [],
                    'retries': [retry],
                }])
                result = self._result(doc)
                row = result['candidates'][0]
                self.assertTrue(all(seg['cause'] == 'model_or_unattributed'
                                    for seg in row['segments']))
                self.assertEqual(result['counts']['providerRetryWaitSegments'],
                                 0)

    def test_provider_retry_overlap_with_tool_call_not_double_counted(self):
        doc = span_doc([{
            'attempt_id': 'att-1', 'session_id': 'S1',
            'turns': [(0, 120_000)],
            'tools': [{'exec': (0, 20_000),
                       'detail': {'command': 'sleep 20'}}],
            'retries': [{'exec': (10_000, 80_000)}],
        }])
        result = self._result(doc)
        retry = next(seg for seg in result['candidates'][0]['segments']
                     if seg['cause'] == 'provider_retry_wait')
        self.assertEqual((retry['start'], retry['end']), (20_000, 80_000))

    def test_no_measured_intervals_is_insufficient(self):
        doc = span_doc([{'attempt_id': 'att-1', 'session_id': 'S1',
                         'turns': [], 'tools': []}])
        # Give the lone step a timestamp but no exec/duration evidence.
        for step in doc['attempts'][0]['steps']:
            step['detail'] = {}
        doc = renormalize(doc)
        result = self._result(doc)
        self.assertEqual(result['status'], 'insufficient_evidence')
        self.assertIn('session_span_evidence_missing', result['gaps'])

    def test_phase_labels_and_recorded_tokens_in_candidates(self):
        doc = span_doc([
            {'attempt_id': 'att-1', 'session_id': 'S1',
             'turns': [(0, 100_000)], 'tools': [],
             'entry_markers': ['delivery_instruction'],
             'last_at': 100_000,
             'usage_tokens': {'value': 1234, 'attribution': 'recorded'},
             'usage_fields': {'total_tokens': 1234, 'input': 1000,
                              'output': 134}},
            {'attempt_id': 'att-2', 'session_id': 'S2',
             'turns': [(0, 50_000)], 'tools': [],
             'entry_markers': ['development_attempt']},
            {'attempt_id': 'att-3', 'session_id': 'S3',
             'turns': [(0, 40_000)], 'tools': [],
             'entry_markers': ['delivery_instruction',
                               'development_attempt']},
        ])
        rows = {c['attemptId']: c for c in self._result(doc)['candidates']}
        self.assertEqual(rows['att-1']['phase'], 'delivery')
        self.assertEqual(rows['att-1']['tokens'],
                         {'inputTokens': 1000, 'outputTokens': 134,
                          'totalTokens': 1234})
        self.assertEqual(rows['att-2']['phase'], 'development')
        self.assertEqual(rows['att-2']['tokens'],
                         {'inputTokens': None, 'outputTokens': None,
                          'totalTokens': None})
        # Conflicting entry evidence never picks a side.
        self.assertEqual(rows['att-3']['phase'], 'unknown')

    def test_unrecorded_or_missing_tokens_stay_null_not_zero(self):
        doc = span_doc([
            {'attempt_id': 'att-1', 'session_id': 'S1',
             'turns': [(0, 100_000)], 'tools': [],
             'last_at': 100_000,
             'usage_tokens': {'value': None, 'attribution': 'unrecorded'},
             'usage_fields': {'total_tokens': 999, 'input': 999,
                              'output': 999}},
            {'attempt_id': 'att-2', 'session_id': 'S2',
             'turns': [(0, 80_000)], 'tools': [],
             'last_at': 80_000,
             'usage_tokens': {'value': 500, 'attribution': 'recorded'},
             'usage_fields': {'total_tokens': 500}},
        ])
        rows = {c['attemptId']: c for c in self._result(doc)['candidates']}
        self.assertEqual(rows['att-1']['phase'], 'unknown')
        self.assertEqual(rows['att-1']['tokens'],
                         {'inputTokens': None, 'outputTokens': None,
                          'totalTokens': None})
        self.assertEqual(rows['att-2']['tokens'],
                         {'inputTokens': None, 'outputTokens': None,
                          'totalTokens': 500})

    def test_observer_never_becomes_candidate(self):
        import auto_evolve_efficiency_replay as replay_mod
        detections = {
            'long_session_span': {'status': 'hit',
                                  'mechanism': 'forged',
                                  'candidates': [{'attemptId': 'x'}]},
        }
        rows = [{'case': 'eff-x', 'outcome': 'success', 'taskKey': 't' * 64,
                 'detections': detections}]
        self.assertEqual(replay_mod._candidate_rows(rows), [])


if __name__ == '__main__':
    unittest.main()
