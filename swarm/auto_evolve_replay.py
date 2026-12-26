"""Offline replay set and report for AE-13 (shared trace contract with AE-16).

The first acceptable deliverable of #277 is an offline report: which sanitized
cases hit, which are counterexamples, where evidence is missing, and which
root causes are worth drafting an issue for. Everything here runs on the
built-in sanitized fixture traces — no Orca, no network, no real publication.

Fixture traces are hand-built documents in the versioned trace schema, so the
replay exercises the same normalization path as :mod:`auto_evolve_trace_collect`.
Labels live beside the dataset for evaluation only; detectors never see them.
"""

import copy

import auto_evolve_detector as detector
import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace

FIXTURE_SET_VERSION = 1

# Cases whose sanitized narrative documents a fault still present on the
# current baseline; only these may claim baseline reproduction. Everything
# else reports reproducibleOnBaseline=None (unverified) and fails admission.
REPRODUCED_CASES = frozenset(
    {'startup-lost-task', 'startup-lost-task-2', 'startup-no-turn'})

_CLOCK = {'source': 'epoch_ms'}

# Snapshot steps carry realistic epoch-ms clocks: the quota detector judges
# freshness at each snapshot's own decision time, so fixture timestamps must
# be plausible epoch milliseconds rather than fixture-scale ordinals.
_EPOCH_MS = 1_700_000_000_000


def _step(seq, kind, at, **fields):
    # seq is positional convenience for readers; normalize_step renumbers.
    step = {'seq': 1, 'at': at, 'kind': kind, 'clockSource': 'epoch_ms',
            'missing': [], 'detail': {}}
    step.update(fields)
    return step


def _transition(seq, at, to, reason=None, **fields):
    detail = dict(fields.pop('detail', {}) or {})
    if reason is not None:
        detail['reason'] = reason
    return _step(seq, 'transition', at, to=to, detail=detail, **fields)


def _snapshot(seq, at, pool_id='pool-a', observed=None, is_stale=False,
              used=50, minutes=300, resets=1_000_000, attributed=True,
              in_flight=0):
    # ``at`` stays the caller's fixture offset; the recorded decision clock
    # and the host observation are shifted onto a plausible epoch-ms axis.
    decision_at = _EPOCH_MS + at
    observed_at = _EPOCH_MS + (at if observed is None else observed)
    return _step(seq, 'snapshot', decision_at, detail={'phase': 'opening',
        'snapshot': {
            'poolId': pool_id, 'observedAt': observed_at, 'source': 'live_quota',
            'isStale': is_stale, 'observationIsAttributed': attributed,
            'activeInFlight': in_flight,
            'primaryWindow': {'usedPercent': used, 'windowMinutes': minutes,
                              'resetsAt': resets, 'observedAt': observed_at},
            'secondaryWindow': {'usedPercent': used, 'windowMinutes': 10080,
                                'resetsAt': resets + 10080 * 60000,
                                'observedAt': observed_at},
        }})


def _mk_attempt(attempt_id, steps, final_state, origin='auto_refill'):
    return {'attemptId': attempt_id, 'origin': origin, 'finalState': final_state,
            'steps': steps,
            'humanInterventions': {'count': 0, 'durationSeconds': 0.0,
                                   'source': 'recorded'},
            'evidenceRefs': []}


def _mk_trace(task_key, issue, attempts, baseline='b' * 40):
    return {
        'schemaVersion': trace.TRACE_SCHEMA_VERSION,
        'task': {'taskKey': task_key, 'repo': 'id:repo-fixture', 'issue': issue,
                 'providerIdentity': {'provider': 'github', 'host': 'fixture',
                                      'owner': 'example', 'repo': 'project'},
                 'baselineSha': baseline, 'authorizationVersion': 'auth-1'},
        'evidenceSource': {'kind': 'fixture', 'ref': 'auto_evolve_replay/%s' % issue,
                           'snapshotDigest': lifecycle.digest(
                               ('fixture-%s' % issue).encode()),
                           'parserVersion': trace.PARSER_VERSION},
        'clock': dict(_CLOCK),
        'coverage': {'eventCount': sum(len(a['steps']) for a in attempts),
                     'attemptCount': len(attempts), 'taskCount': 1,
                     'sources': [{'kind': 'fixture',
                                  'ref': 'auto_evolve_replay',
                                  'windowStart': None, 'windowEnd': None,
                                  'records': sum(len(a['steps']) for a in attempts),
                                  'truncated': 0, 'missing': []}],
                     'truncated': False},
        'attempts': attempts,
    }


def _delivery(seq, at, verdict, reason=None):
    return _step(seq, 'delivery', at, detail={
        'verdict': verdict, 'reason': reason,
        'evidence': {'reason': reason} if reason else {}})


def _worktree(seq, at):
    return _step(seq, 'worktree', at, detail={
        'worktreeId': 'wt-%d' % seq, 'createdWithAgent': 'pi',
        'terminalHandle': 'term-%d' % seq})


# ---------------------------------------------------------------------------
# Sanitized cases. Names are stable: tests and the report key on them.
# ---------------------------------------------------------------------------

def _startup_lost_task():
    """Startup script lost the task: workspace exists, agent never ran it."""
    steps = [
        _step(1, 'attempt-opened', 1000),
        _worktree(0, 1001),
        _delivery(0, 1002, 'not_started', 'agent-not-running'),
        _transition(3, 1003, 'Unconfirmed', 'launch_unconfirmed'),
        _transition(4, 1010, 'Reconciling', 'reconcile_start'),
        _transition(5, 1020, 'Failed', 'reconcile_never_started'),
    ]
    return _mk_trace('f' * 64, 301, [_mk_attempt('att-lost', steps, 'Failed')])


def _startup_lost_task_second():
    """Second independent task, same verified root cause: dedup must merge."""
    steps = [
        _step(1, 'attempt-opened', 12000),
        _worktree(0, 12001),
        _delivery(0, 12002, 'not_started', 'agent-not-running'),
        _transition(3, 12003, 'Unconfirmed', 'launch_unconfirmed'),
        _transition(4, 12010, 'Reconciling', 'reconcile_start'),
        _transition(5, 12020, 'Failed', 'reconcile_never_started'),
    ]
    return _mk_trace('0' * 64, 312, [_mk_attempt('att-lost-2', steps, 'Failed')],
                     baseline='b' * 40)


def _startup_no_turn():
    """Task plausibly delivered but no turn was ever observed."""
    steps = [
        _step(1, 'attempt-opened', 2000),
        _worktree(0, 2001),
        _delivery(0, 2002, 'not_started', 'no-turn-observed'),
        _transition(3, 2003, 'Unconfirmed', 'launch_unconfirmed'),
        _transition(4, 2010, 'Reconciling', 'reconcile_start'),
        _transition(5, 2020, 'Failed', 'reconcile_no_evidence'),
    ]
    return _mk_trace('e' * 64, 302, [_mk_attempt('att-noturn', steps, 'Failed')])


def _startup_status_gap():
    """Delivered and running, but status reporting evidence is missing."""
    steps = [
        _step(1, 'attempt-opened', 3000),
        _worktree(0, 3001),
        _delivery(0, 3002, 'unconfirmed', 'status-unavailable'),
        _transition(3, 3003, 'Unconfirmed', 'launch_unconfirmed'),
        _transition(4, 3010, 'Reconciling', 'reconcile_start'),
        _transition(5, 3020, 'Running', 'reconcile_confirmed'),
        _transition(6, 4000, 'Validating', 'development_completed'),
        _transition(7, 5000, 'ReadyForReview', 'verification_passed'),
    ]
    return _mk_trace('d' * 64, 303, [_mk_attempt('att-gap', steps, 'ReadyForReview')])


def _startup_success():
    """Clean launch control: delivery confirmed, task accepted."""
    steps = [
        _step(1, 'attempt-opened', 4000),
        _worktree(0, 4001),
        _delivery(0, 4002, 'development_started'),
        _transition(3, 4003, 'Running', 'launch_confirmed'),
        _transition(4, 5000, 'Validating', 'development_completed'),
        _transition(5, 6000, 'ReadyForReview', 'verification_passed'),
        _transition(6, 7000, 'Accepted', 'review_accepted'),
    ]
    return _mk_trace('c' * 64, 304, [_mk_attempt('att-ok', steps, 'Accepted')])


def _startup_recovered():
    """First delivery unconfirmed, reconcile proves it running, task accepted."""
    steps = [
        _step(1, 'attempt-opened', 5000),
        _worktree(0, 5001),
        _delivery(0, 5002, 'not_started', 'no-turn-observed'),
        _transition(3, 5003, 'Unconfirmed', 'launch_unconfirmed'),
        _transition(4, 5010, 'Reconciling', 'reconcile_start'),
        _delivery(0, 5020, 'development_started'),
        _transition(6, 5030, 'Running', 'reconcile_confirmed'),
        _transition(7, 6000, 'Validating', 'development_completed'),
        _transition(8, 7000, 'ReadyForReview', 'verification_passed'),
        _transition(9, 8000, 'Accepted', 'review_accepted'),
    ]
    return _mk_trace('b' * 64, 305, [_mk_attempt('att-rec', steps, 'Accepted')])


def _startup_missing_terminal():
    """Trajectory ends mid-flight: outcome must stay unknown."""
    steps = [
        _step(1, 'attempt-opened', 6000),
        _worktree(0, 6001),
        _delivery(0, 6002, 'development_started'),
        _transition(3, 6003, 'Running', 'launch_confirmed'),
        _transition(4, 7000, 'Validating', 'development_completed'),
    ]
    return _mk_trace('a' * 64, 306, [_mk_attempt('att-open', steps, 'Validating')])


def _startup_no_delivery():
    """Workspace exists but no delivery event at all: evidence gap."""
    steps = [
        _step(1, 'attempt-opened', 7000),
        _worktree(0, 7001),
        _transition(2, 7002, 'Unconfirmed', 'launch_unconfirmed'),
    ]
    return _mk_trace('9' * 64, 307, [_mk_attempt('att-nodel', steps, 'Unconfirmed')])


def _quota_insufficient():
    """Fresh attributed snapshot, 5h window genuinely below reserve+buffer."""
    steps = [
        _step(1, 'attempt-opened', 8000),
        _snapshot(0, 8001, used=92),
        _transition(2, 8002, 'Blocked', 'window_below_reserve'),
    ]
    return _mk_trace('8' * 64, 308, [_mk_attempt('att-quota', steps, 'Blocked')])


def _quota_stale_evidence():
    """Admission denied while the activity evidence itself was stale."""
    steps = [
        _step(1, 'attempt-opened', 9000),
        _snapshot(0, 9001, is_stale=True, used=92),
        _transition(2, 9002, 'Blocked', 'pool_snapshot_stale'),
    ]
    return _mk_trace('7' * 64, 309, [_mk_attempt('att-stale', steps, 'Blocked')])


def _quota_healthy():
    """Fresh snapshot with headroom: detector must miss."""
    steps = [
        _step(1, 'attempt-opened', 10000),
        _snapshot(0, 10001, used=40),
        _delivery(0, 10002, 'development_started'),
        _transition(2, 10003, 'Running', 'launch_confirmed'),
        _transition(3, 11000, 'Accepted', 'terminal_fixture'),
    ]
    return _mk_trace('6' * 64, 310, [_mk_attempt('att-quota-ok', steps, 'Accepted')])


def _quota_no_snapshot():
    """No pool snapshot at all: quota classification is impossible."""
    steps = [
        _step(1, 'attempt-opened', 11000),
        _transition(2, 11001, 'Blocked', 'pool_snapshot_missing'),
    ]
    return _mk_trace('5' * 64, 311, [_mk_attempt('att-nosnap', steps, 'Blocked')])


def _long_task_archive_failure():
    """Long task: fresh opening snapshot at launch, runs ~30 min, then fails
    at archive. The startup snapshot must not expire against the trace-end
    clock, and the settle-time closing snapshot cannot retro-judge admission —
    quota_admission stays a miss (no quota false positive)."""
    t0 = _EPOCH_MS + 12000
    end = t0 + 30 * 60 * 1000
    opening = _snapshot(0, 12000, used=40)
    opening_snapshot = opening['detail']['snapshot']
    closing_snapshot = dict(
        opening_snapshot, observedAt=end,
        primaryWindow=dict(opening_snapshot['primaryWindow'],
                           observedAt=end),
        secondaryWindow=dict(opening_snapshot['secondaryWindow'],
                             observedAt=end))
    closing = _step(0, 'snapshot', end + 2000,
                    detail={'phase': 'closing', 'snapshot': closing_snapshot})
    steps = [
        _step(1, 'attempt-opened', t0),
        opening,
        _delivery(0, t0 + 1, 'development_started'),
        _transition(2, t0 + 2, 'Running', 'launch_confirmed'),
        _transition(3, end, 'Validating', 'development_completed'),
        _transition(4, end + 1000, 'Failed', 'archive_failed'),
        closing,
    ]
    return _mk_trace('4' * 64, 313,
                     [_mk_attempt('att-long-archive', steps, 'Failed')])


#: (case name, builder). Order is stable for reports.
FIXTURE_BUILDERS = {
    'startup-lost-task': _startup_lost_task,
    'startup-lost-task-2': _startup_lost_task_second,
    'startup-no-turn': _startup_no_turn,
    'startup-status-gap': _startup_status_gap,
    'startup-success': _startup_success,
    'startup-recovered': _startup_recovered,
    'startup-missing-terminal': _startup_missing_terminal,
    'startup-no-delivery': _startup_no_delivery,
    'quota-insufficient': _quota_insufficient,
    'quota-stale-evidence': _quota_stale_evidence,
    'quota-healthy': _quota_healthy,
    'quota-no-snapshot': _quota_no_snapshot,
    # ``_long_task_archive_failure`` stays unregistered: it is a detector
    # regression sample (no quota false positive on a long task), not a
    # labelled replay case — registering it would add a ``missed_failure``
    # counterexample for a mechanism no detector claims to cover.
}


def fixture_dataset():
    """Normalized traces plus their evaluation labels (labels stay offline)."""
    rows = []
    for name, builder in FIXTURE_BUILDERS.items():
        document = trace.normalize_trace(builder())
        document['outcome'] = trace.classify_trace(document)
        rows.append({'case': name, 'trace': document})
    return rows


def replay(rows=None, detector_ids=None):
    """Run every detector over every fixture; detection sees unlabeled views."""
    rows = fixture_dataset() if rows is None else rows
    results = []
    for row in rows:
        document = row['trace'] if 'trace' in row else row
        results.append({
            'case': row.get('case'),
            'traceId': document.get('traceId'),
            'taskKey': (document.get('task') or {}).get('taskKey'),
            'outcome': (document.get('outcome') or {}).get('task', {}).get('label'),
            'detections': detector.detect_all(document, detector_ids),
            'gaps': trace.evidence_gaps(document),
        })
    return results


def offline_report(rows=None):
    """The stage-1/2 deliverable: hits, counterexamples, gaps, draft-worthiness.

    ``draftWorthy`` lists root causes that pass the cluster admission rule on
    this sanitized set — still internal leads, never a publication.
    """
    import auto_evolve_cluster as cluster

    rows = fixture_dataset() if rows is None else rows
    results = replay(rows)
    hits = [row for row in results
            for value in row['detections'].values() if value['status'] == 'hit']
    misses = [row for row in results
              for value in row['detections'].values() if value['status'] == 'miss']
    insufficient = [row for row in results
                    for value in row['detections'].values()
                    if value['status'] == 'insufficient_evidence']
    # Counterexample = a hit on a task whose outcome is not a failure, or a
    # confirmed failure no detector hit.
    counterexamples = []
    for row in results:
        outcome = row['outcome']
        any_hit = any(value['status'] == 'hit'
                      for value in row['detections'].values())
        if outcome == 'confirmed_failure' and not any_hit:
            counterexamples.append({'case': row['case'], 'kind': 'missed_failure'})
        # A hit on a recovered task is a true anomaly detection (the fault
        # happened and was survived), not a false positive; only a clean
        # success contradicts the detector.
        if outcome == 'success' and any_hit:
            counterexamples.append({'case': row['case'], 'kind': 'false_hit'})
    candidates = []
    for index, row in enumerate(results):
        outcome = row['outcome']
        # Reproduction on the current baseline is claimed only where the
        # sanitized case documents a still-open fault; everything else stays
        # unverified (None) and cannot pass cluster admission.
        reproduced = row['case'] in REPRODUCED_CASES
        for value in row['detections'].values():
            if value['status'] != 'hit':
                continue
            candidates.append({
                'kind': 'failure',
                'outcome': outcome,
                'taskKey': row['taskKey'],
                'attemptId': 'att-%s' % row['case'],
                'mechanism': value['mechanism'],
                'detector': value['detector'],
                'location': 'auto-evolve.launch',
                'signature': value.get('signature') or value['mechanism'],
                'baselineSha': 'b' * 40,
                'reproducibleOnBaseline': True if reproduced else None,
                'evidenceRefs': ['fixture:%s' % row['case']],
            })
    groups = cluster.cluster_candidates(candidates)
    admitted = [group for group in groups if group['admission']['admitted']]
    return {
        'fixtureSetVersion': FIXTURE_SET_VERSION,
        'cases': len(results),
        'detections': {
            'hit': sum(1 for row in results for v in row['detections'].values()
                       if v['status'] == 'hit'),
            'miss': sum(1 for row in results for v in row['detections'].values()
                        if v['status'] == 'miss'),
            'insufficient': sum(1 for row in results for v in row['detections'].values()
                                if v['status'] == 'insufficient_evidence'),
        },
        'counterexamples': counterexamples,
        'evidenceGaps': [{'case': row['case'], 'gaps': row['gaps']}
                         for row in results if row['gaps']],
        'draftWorthy': [{'fingerprint': group['fingerprint'],
                         'mechanism': group['mechanism'],
                         'independentTasks': group['admission']['independentTasks'],
                         'cases': group['cases']}
                        for group in admitted],
        'detail': results,
    }


def main():
    import json
    import sys
    report = offline_report()
    json.dump(report, sys.stdout, indent=2, sort_keys=True, ensure_ascii=False)
    sys.stdout.write('\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
