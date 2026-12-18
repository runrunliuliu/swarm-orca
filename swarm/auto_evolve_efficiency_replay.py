"""Replayable offline report for AE-16 (issue #335, §2 deliverable).

Runs the efficiency analysis and both detectors over a sanitized fixture
set — successful, failed, blocked and recovered tasks alike, since
efficiency analysis does not require a failure verdict — and emits one JSON
report: per-task overhead, detector hits/counterexamples, evidence gaps,
comparable baselines and draft-worthiness under the efficiency admission
rule. Everything is deterministic: same input, same report.

The fixtures are sanitized trace documents in the versioned schema, so the
replay exercises the same normalization path as the collectors. The
session-record collector (:mod:`auto_evolve_efficiency_collect`) is the
non-fixture path for real transcripts.
"""

import copy

import auto_evolve_efficiency as efficiency
import auto_evolve_efficiency_detect as detect
import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace

FIXTURE_SET_VERSION = 1

# Cases whose sanitized narrative documents a still-present inefficiency on
# the current baseline; only these may claim baseline reproduction. Fixture
# defaults keep reproduction unverified (None) — admission requires True.
REPRODUCED_CASES = frozenset({'eff-dup-read-a', 'eff-dup-read-b'})

_CLOCK = {'source': 'epoch_ms'}

# Declared comparability metadata the baseline groups on; every fixture task
# carries the same values so they form one comparable set.
_COMPARABILITY = {'taskType': 'code-change', 'scale': 'medium',
                  'model': 'fixture-model', 'environment': 'fixture-ci',
                  'acceptanceScope': 'targeted+full'}


def _digest(text):
    return lifecycle.digest(text.encode())


def _step(seq, kind, at, **fields):
    step = {'seq': 1, 'at': at, 'kind': kind, 'clockSource': 'epoch_ms',
            'missing': [], 'detail': {}}
    step.update(fields)
    return step


def _tool(seq, at, name, kind, *, path=None, selector=None, digest_text=None,
          progress=None, writes_covered=True, duration_ms=None,
          start=None, end=None, query=False, polling=None, **extra):
    detail = dict(extra.pop('detail', {}) or {})
    detail['canonicalKind'] = kind
    if query:
        detail['query'] = True
    if polling:
        detail['polling'] = polling
    if duration_ms is not None:
        detail['durationMs'] = duration_ms
    if start is not None and end is not None:
        detail['exec'] = {'start': start, 'end': end,
                          'clockSource': 'epoch_ms'}
    obj = extra.pop('object', None)
    return _step(seq, 'tool', at, tool=name,
                 object=path or obj or detail.get('command'),
                 readScope=({'kind': 'file', 'path': path,
                             'selector': selector} if path else None),
                 contentDigest=_digest(digest_text) if digest_text else None,
                 writes={'covered': writes_covered, 'records': None},
                 progressDigest=_digest(progress) if progress else None,
                 detail=detail, **extra)


def _transition(seq, at, to, reason=None):
    detail = {'reason': reason} if reason else {}
    return _step(seq, 'transition', at, to=to, detail=detail)


def _usage(seq, at, total):
    return _step(seq, 'note', at, tokens={'value': total,
                                       'attribution': 'recorded'},
                 detail={'phase': 'usage', 'tokenScope': 'session'})


def _mk_attempt(attempt_id, steps, final_state):
    return {'attemptId': attempt_id, 'origin': 'fixture-agent',
            'finalState': final_state, 'steps': steps,
            'humanInterventions': {'count': 0, 'durationSeconds': 0.0,
                                   'source': 'recorded'},
            'evidenceRefs': []}


def _mk_trace(case, issue, attempts, baseline='c' * 40):
    task = {'taskKey': _digest('task-%s' % case), 'repo': 'id:repo-fixture',
            'issue': issue, 'providerIdentity': {
                'provider': 'github', 'host': 'fixture', 'owner': 'example',
                'repo': 'project'},
            'baselineSha': baseline, 'authorizationVersion': 'auth-1'}
    task.update(_COMPARABILITY)
    return {
        'schemaVersion': trace.TRACE_SCHEMA_VERSION,
        'task': task,
        'evidenceSource': {'kind': 'fixture',
                           'ref': 'auto_evolve_efficiency_replay/%s' % issue,
                           'snapshotDigest': _digest('fixture-%s' % issue),
                           'parserVersion': trace.PARSER_VERSION},
        'clock': dict(_CLOCK),
        'coverage': {'eventCount': sum(len(a['steps']) for a in attempts),
                     'attemptCount': len(attempts), 'taskCount': 1,
                     'sources': [{'kind': 'fixture',
                                  'ref': 'auto_evolve_efficiency_replay',
                                  'windowStart': None, 'windowEnd': None,
                                  'records': sum(len(a['steps']) for a in attempts),
                                  'truncated': 0, 'missing': []}],
                     'truncated': False},
        'attempts': attempts,
    }


# ---------------------------------------------------------------------------
# Sanitized cases. Successful tasks carry the efficiency signal; failure-side
# cases prove detection does not depend on the outcome label.
# ---------------------------------------------------------------------------

def _eff_dup_read_a():
    """Accepted task that read the same file range three times, same content,
    no write between — a verified duplicate-read candidate."""
    steps = [
        _step(1, 'attempt-opened', 100_000),
        _tool(2, 100_100, 'Read', 'read', path='src/a.py', selector='10-40',
              digest_text='content-v1', duration_ms=800),
        _tool(3, 100_900, 'Read', 'read', path='src/a.py', selector='10-40',
              digest_text='content-v1', duration_ms=800),
        _tool(4, 101_700, 'Read', 'read', path='src/a.py', selector='10-40',
              digest_text='content-v1', duration_ms=800),
        _transition(5, 102_500, 'Accepted', 'terminal_fixture'),
        _usage(6, 102_600, 12_000),
    ]
    return _mk_trace('eff-dup-read-a', 401, [_mk_attempt('att-dup-a', steps,
                                                      'Accepted')])


def _eff_dup_read_b():
    """Second independent task, same verified mechanism: dedup must merge."""
    steps = [
        _step(1, 'attempt-opened', 200_000),
        _tool(2, 200_100, 'Read', 'read', path='src/b.py', selector='1-30',
              digest_text='content-v2', duration_ms=500),
        _tool(3, 200_600, 'Read', 'read', path='src/b.py', selector='1-30',
              digest_text='content-v2', duration_ms=500),
        _transition(4, 201_100, 'Accepted', 'terminal_fixture'),
        _usage(5, 201_200, 9_000),
    ]
    return _mk_trace('eff-dup-read-b', 402, [_mk_attempt('att-dup-b', steps,
                                                      'Accepted')])


def _eff_segmented_reads():
    """Same file, different ranges: segmented reads are not a duplicate."""
    steps = [
        _step(1, 'attempt-opened', 300_000),
        _tool(2, 300_100, 'Read', 'read', path='src/c.py', selector='1-20',
              digest_text='part-1'),
        _tool(3, 300_200, 'Read', 'read', path='src/c.py', selector='21-40',
              digest_text='part-2'),
        _tool(4, 300_300, 'Read', 'read', path='src/c.py', selector='41-60',
              digest_text='part-3'),
        _transition(5, 300_400, 'Accepted', 'terminal_fixture'),
    ]
    return _mk_trace('eff-segmented', 403, [_mk_attempt('att-seg', steps,
                                                      'Accepted')])


def _eff_post_edit_reread():
    """Read → edit → read of the same range: the re-read is legitimate."""
    steps = [
        _step(1, 'attempt-opened', 400_000),
        _tool(2, 400_100, 'Read', 'read', path='src/d.py', selector='5-15',
              digest_text='before'),
        _tool(3, 400_200, 'Edit', 'edit', path='src/d.py', digest_text='w1'),
        _tool(4, 400_300, 'Read', 'read', path='src/d.py', selector='5-15',
              digest_text='after'),
        _transition(5, 400_400, 'Accepted', 'terminal_fixture'),
    ]
    return _mk_trace('eff-post-edit', 404, [_mk_attempt('att-edit', steps,
                                                      'Accepted')])


def _eff_poll_k1():
    """Two unchanged polls: below K=3, observed only."""
    steps = [
        _step(1, 'attempt-opened', 500_000),
        _tool(2, 500_100, 'wait', 'exec_other', object='dispatch-1',
              progress='same', query=True, duration_ms=1_000),
        _tool(3, 501_100, 'wait', 'exec_other', object='dispatch-1',
              progress='same', query=True, duration_ms=1_000),
        _transition(4, 502_100, 'Accepted', 'terminal_fixture'),
    ]
    return _mk_trace('eff-poll-k1', 405, [_mk_attempt('att-pk1', steps,
                                                    'Accepted')])


def _eff_poll_k3():
    """Three unchanged polls with deadline proof: K=3 candidate."""
    steps = [
        _step(1, 'attempt-opened', 600_000),
        _tool(2, 600_100, 'wait', 'exec_other', object='dispatch-2',
              progress='same', query=True, duration_ms=1_000,
              detail={'deadlineProof': 'response window 24h'}),
        _tool(3, 601_100, 'wait', 'exec_other', object='dispatch-2',
              progress='same', query=True, duration_ms=1_000,
              detail={'deadlineProof': 'response window 24h'}),
        _tool(4, 602_100, 'wait', 'exec_other', object='dispatch-2',
              progress='same', query=True, duration_ms=1_000,
              detail={'deadlineProof': 'response window 24h'}),
        _transition(5, 603_100, 'Blocked', 'quota_wait'),
    ]
    return _mk_trace('eff-poll-k3', 406, [_mk_attempt('att-pk3', steps,
                                                    'Blocked')])


def _eff_poll_change():
    """A,A,A,B with K=3: the first run of three still counts (regression
    guard for the series-continuation rule)."""
    steps = [
        _step(1, 'attempt-opened', 700_000),
        _tool(2, 700_100, 'wait', 'exec_other', object='job-1',
              progress='p1', query=True, detail={'deadlineProof': True}),
        _tool(3, 700_200, 'wait', 'exec_other', object='job-1',
              progress='p1', query=True, detail={'deadlineProof': True}),
        _tool(4, 700_300, 'wait', 'exec_other', object='job-1',
              progress='p1', query=True, detail={'deadlineProof': True}),
        _tool(5, 700_400, 'wait', 'exec_other', object='job-1',
              progress='p2', query=True, detail={'deadlineProof': True}),
        _transition(6, 700_500, 'Accepted', 'terminal_fixture'),
    ]
    return _mk_trace('eff-poll-change', 407,
                     [_mk_attempt('att-pch', steps, 'Accepted')])


def _eff_parallel_overlap():
    """Two 10s execution intervals fully overlapping: elapsed 10s, cumulative
    20s — the §1 clock-union acceptance case."""
    steps = [
        _step(1, 'attempt-opened', 800_000),
        _tool(2, 800_000, 'test', 'test', duration_ms=10_000,
              start=800_000, end=810_000),
        _tool(3, 800_000, 'build', 'exec_other', duration_ms=10_000,
              start=800_000, end=810_000),
        _transition(4, 810_000, 'Accepted', 'terminal_fixture'),
        _usage(5, 810_100, 20_000),
    ]
    return _mk_trace('eff-parallel', 408, [_mk_attempt('att-par', steps,
                                                     'Accepted')])


def _eff_missing_usage():
    """No usage recorded anywhere: token dimension must stay unknown."""
    steps = [
        _step(1, 'attempt-opened', 900_000),
        _tool(2, 900_100, 'Read', 'read', path='src/e.py', selector='all',
              digest_text='x'),
        _step(3, 'note', 900_200, detail={'phase': 'usage'},
              tokens={'value': None, 'attribution': 'unrecorded'}),
        _transition(4, 900_300, 'Accepted', 'terminal_fixture'),
    ]
    return _mk_trace('eff-missing-usage', 409,
                     [_mk_attempt('att-mu', steps, 'Accepted')])


def _eff_cross_clock():
    """Steps on incomparable clock sources: combined elapsed stays unknown
    while per-source figures remain."""
    steps = [
        _step(1, 'attempt-opened', 1_000_000),
        _step(2, 'tool', 1_000_100, tool='wait', object='j',
              progressDigest=_digest('s'), clockSource='epoch_ms',
              detail={'query': True, 'canonicalKind': 'exec_other'}),
        _step(3, 'tool', 50.0, tool='wait', object='j',
              progressDigest=_digest('s'), clockSource='monotonic',
              detail={'query': True, 'canonicalKind': 'exec_other'}),
        _transition(4, 1_000_300, 'Accepted', 'terminal_fixture'),
    ]
    return _mk_trace('eff-cross-clock', 410,
                     [_mk_attempt('att-cc', steps, 'Accepted')])


#: (case name, builder). Order is stable for reports.
FIXTURE_BUILDERS = {
    'eff-dup-read-a': _eff_dup_read_a,
    'eff-dup-read-b': _eff_dup_read_b,
    'eff-segmented': _eff_segmented_reads,
    'eff-post-edit': _eff_post_edit_reread,
    'eff-poll-k1': _eff_poll_k1,
    'eff-poll-k3': _eff_poll_k3,
    'eff-poll-change': _eff_poll_change,
    'eff-parallel': _eff_parallel_overlap,
    'eff-missing-usage': _eff_missing_usage,
    'eff-cross-clock': _eff_cross_clock,
}


def fixture_dataset():
    rows = []
    for name, builder in FIXTURE_BUILDERS.items():
        document = trace.normalize_trace(builder())
        document['outcome'] = trace.classify_trace(document)
        rows.append({'case': name, 'trace': document})
    return rows


def analyze_rows(rows=None, policy=None):
    """Analysis + detection per fixture; detection sees unlabeled views."""
    rows = fixture_dataset() if rows is None else rows
    policy = policy if policy is not None else {'k': 3}
    results = []
    for row in rows:
        document = row['trace'] if 'trace' in row else row
        results.append({
            'case': row.get('case'),
            'traceId': document.get('traceId'),
            'taskKey': (document.get('task') or {}).get('taskKey'),
            'outcome': (document.get('outcome') or {}).get('task', {}).get('label'),
            'analysis': efficiency.analyze(document),
            'detections': detect.detect_all(document, policy=policy),
            'gaps': trace.evidence_gaps(document),
        })
    return results


def _candidate_rows(results):
    """Cluster-shaped efficiency candidates from verified detector hits."""
    candidates = []
    for index, row in enumerate(results):
        reproduced = row['case'] in REPRODUCED_CASES
        for detector_id, value in (row['detections'] or {}).items():
            # Hard boundary (P1-3): pure observers describe recorded facts and
            # can never feed issue creation, net-benefit math or review —
            # even a malformed 'hit' status is dropped here.
            if detector_id in detect.OBSERVER_DETECTORS:
                continue
            if value['status'] != 'hit':
                continue
            for position, entry in enumerate(value.get('candidates') or []):
                candidates.append({
                    'kind': 'efficiency',
                    'outcome': row['outcome'],
                    'taskKey': row['taskKey'],
                    'attemptId': 'att-%s' % row['case'],
                    'case': '%s#%d' % (row['case'], position),
                    'mechanism': value['mechanism'],
                    'detector': detector_id,
                    'location': 'auto-evolve.%s' % detector_id,
                    'signature': value.get('signature') or value['mechanism'],
                    'baselineSha': 'c' * 40,
                    'reproducibleOnBaseline': True if reproduced else None,
                    'observationGap': bool(entry.get('gaps')),
                    'avoidableCost': entry.get('avoidableCost'),
                    'expectedOccurrences': entry.get('expectedOccurrences'),
                    'evidenceRefs': ['fixture:%s' % row['case']],
                })
    return candidates


def offline_report(rows=None, policy=None):
    """The §2 deliverable: replayable offline efficiency report."""
    import auto_evolve_cluster as cluster
    import auto_evolve_efficiency_review as eff_review

    rows = fixture_dataset() if rows is None else rows
    policy = {'k': 3} if policy is None else policy
    results = analyze_rows(rows, policy=policy)

    detections = {'hit': 0, 'miss': 0, 'insufficient': 0, 'pending': 0,
                  'observed': 0}
    for row in results:
        for value in row['detections'].values():
            status = value['status']
            detections['hit' if status == 'hit' else
                       'miss' if status == 'miss' else
                       'insufficient' if status == 'insufficient_evidence'
                       else 'pending' if status == 'pending_verification'
                       else 'observed'] += 1

    counterexamples = []
    for row in results:
        outcome = row['outcome']
        any_hit = any(v['status'] == 'hit'
                      for v in row['detections'].values())
        # A hit on clean success is expected for efficiency (waste exists in
        # successful work); the counterexample is a *verified* hit on a case
        # documented as clean, or a missed documented case.
        if row['case'] in ('eff-segmented', 'eff-post-edit') and any_hit:
            counterexamples.append({'case': row['case'],
                                    'kind': 'false_hit_on_exclusion'})
        if row['case'] in ('eff-dup-read-a', 'eff-dup-read-b',
                           'eff-poll-k3', 'eff-poll-change') \
                and not any_hit:
            counterexamples.append({'case': row['case'],
                                    'kind': 'missed_documented_waste'})

    analyses = [row['analysis'] for row in results]
    baselines = {metric: detect.build_baseline(
        analyses, metric=metric) for metric in ('toolCalls',)}

    candidates = _candidate_rows(results)
    groups = cluster.cluster_candidates(candidates)
    for group in groups:
        group['admission'] = eff_review.efficiency_admission(
            group['candidates'])
    draft_worthy = [{'fingerprint': group['fingerprint'],
                     'mechanism': group['mechanism'],
                     'kinds': group['kinds'],
                     'independentTasks': group['admission']['independentTasks'],
                     'cases': group['cases']}
                    for group in groups
                    if group['admission']['admitted']]

    return {
        'fixtureSetVersion': FIXTURE_SET_VERSION,
        'policy': policy,
        'cases': len(results),
        'detections': detections,
        'counterexamples': counterexamples,
        'evidenceGaps': [{'case': row['case'], 'gaps': row['gaps']}
                         for row in results if row['gaps']],
        'baselines': baselines,
        'draftWorthy': draft_worthy,
        'detail': results,
    }


def main():
    import json
    import sys
    json.dump(offline_report(), sys.stdout, indent=2, sort_keys=True,
              ensure_ascii=False)
    sys.stdout.write('\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
