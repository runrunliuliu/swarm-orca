"""Holdout split and quality metrics for AE-13 detector evaluation.

Metrics are reported with numerator, denominator, sample scope and pending
counts — a metric with no denominator reports ``value: None``, never a
percentage. Detection association and confirmed root cause are scored
separately: a detector hit is not proof the mechanism caused the failure.
"""

import hashlib

import auto_evolve_lifecycle as lifecycle

EVAL_SCHEMA_VERSION = 1
DEFINITIVE_OUTCOMES = frozenset({'confirmed_failure', 'success', 'recovered',
                                 'blocked'})


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _metric(numerator, denominator, scope, pending=0):
    return {'numerator': numerator, 'denominator': denominator,
            'value': (numerator / denominator) if denominator else None,
            'scope': scope, 'pending': pending}


def split_holdout(rows, *, dev_ratio=0.5, seed='ae13'):
    """Deterministic dev/holdout split *by independent task*.

    All attempts and retries of one taskKey stay in the same group, so a
    retry can never leak from dev into holdout.
    """
    require(0 < dev_ratio < 1, 'holdout_ratio', dev_ratio)
    groups = {}
    for row in rows or []:
        task_key = row.get('taskKey') or row.get('task', {}).get('taskKey')
        require(task_key, 'holdout_task_key')
        groups.setdefault(task_key, []).append(row)
    dev, holdout = [], []
    for task_key in sorted(groups):
        bucket = int(lifecycle.digest(
            ('%s:%s' % (seed, task_key)).encode()), 16) % 1000 / 1000.0
        (dev if bucket < dev_ratio else holdout).extend(groups[task_key])
    return {'dev': dev, 'holdout': holdout,
            'devTasks': len({r.get('taskKey') or r.get('task', {}).get('taskKey')
                             for r in dev}),
            'holdoutTasks': len({r.get('taskKey') or r.get('task', {}).get('taskKey')
                                 for r in holdout})}


def evaluate(detection_rows, outcome_labels, *, detector_id=None):
    """Score one detector (or all) against labeled outcomes.

    ``detection_rows``: replay() rows; ``outcome_labels``: {taskKey: label}.
    """
    labels = dict(outcome_labels or {})
    hits, misses = [], []
    for row in detection_rows or []:
        detections = row.get('detections') or {}
        values = ([detections[detector_id]] if detector_id
                  and detector_id in detections
                  else list(detections.values()))
        if any(value.get('status') == 'hit' for value in values):
            hits.append(row)
        else:
            misses.append(row)

    def label_of(row):
        return labels.get(row.get('taskKey'), row.get('outcome'))

    # Precision: of hits with a definitive outcome, the share that are
    # confirmed failures. Hits on unknown/blocked stay pending, not wrong.
    hit_labels = [label_of(row) for row in hits]
    definitive_hits = [label for label in hit_labels
                       if label in DEFINITIVE_OUTCOMES]
    pending_hits = [label for label in hit_labels if label not in DEFINITIVE_OUTCOMES]
    precision = _metric(
        sum(1 for label in definitive_hits if label == 'confirmed_failure'),
        len(definitive_hits), 'hits_with_definitive_outcome',
        pending=len(pending_hits))

    # Recall: known-failure tasks the detector hit / all known-failure tasks.
    failure_rows = [row for row in (detection_rows or [])
                    if label_of(row) == 'confirmed_failure']
    hit_keys = {row.get('taskKey') for row in hits}
    recall = _metric(
        sum(1 for row in failure_rows if row.get('taskKey') in hit_keys),
        len(failure_rows), 'confirmed_failure_tasks')

    # Root-cause review pass rate and unknown rate over reviewed candidates.
    reviews = [row for row in (detection_rows or [])
               if (row.get('review') or {}).get('verdict')]
    verdicts = [(row['review']['verdict']) for row in reviews]
    pass_rate = _metric(verdicts.count('PASS'), len(verdicts),
                        'reviewed_candidates',
                        pending=sum(1 for v in verdicts if v == 'UNKNOWN'))
    unknown_rate = _metric(verdicts.count('UNKNOWN'), len(verdicts),
                           'reviewed_candidates')

    return {'schemaVersion': EVAL_SCHEMA_VERSION,
            'detector': detector_id or 'all',
            'precision': precision, 'recall': recall,
            'rootCausePassRate': pass_rate, 'unknownRate': unknown_rate,
            'hits': len(hits), 'misses': len(misses),
            'sampleScope': {'rows': len(detection_rows or []),
                            'labeled': len(labels)}}


def recurrence_rate(fixed_candidates, replay_hits, *, window_sufficient=True):
    """Same-cause recurrence after a fix; insufficient window -> unknown."""
    require(window_sufficient is True or window_sufficient is False,
            'window_flag')
    if not window_sufficient:
        return {'numerator': None, 'denominator': len(fixed_candidates or []),
                'value': None, 'scope': 'post_fix_replay',
                'pending': len(fixed_candidates or []),
                'reason': 'observation_window_insufficient'}
    hit_fps = {row.get('fingerprint') for row in replay_hits or []}
    total = len(fixed_candidates or [])
    recurrent = sum(1 for c in fixed_candidates or []
                    if c.get('fingerprint') in hit_fps)
    return _metric(recurrent, total, 'post_fix_replay')


def issue_effectiveness(triaged_issues):
    """Confirmed-valid share of triaged auto-discovered issues."""
    rows = list(triaged_issues or [])
    confirmed = sum(1 for row in rows if row.get('confirmedValid') is True)
    pending = sum(1 for row in rows if row.get('confirmedValid') is None)
    return _metric(confirmed, len(rows), 'triaged_issues', pending=pending)


def compare_regression(before, after):
    """Before/after-baseline comparison for detector promotion."""
    require(isinstance(before, dict) and isinstance(after, dict),
            'regression_inputs')
    lower_is_better = {'unknownRate'}
    out = {}
    for key in ('precision', 'recall', 'rootCausePassRate', 'unknownRate'):
        b = (before.get(key) or {}).get('value')
        a = (after.get(key) or {}).get('value')
        if b is None or a is None:
            out[key] = {'before': b, 'after': a, 'verdict': 'unknown'}
            continue
        improved = (a < b) if key in lower_is_better else (a > b)
        regressed = (a > b) if key in lower_is_better else (a < b)
        if improved:
            out[key] = {'before': b, 'after': a, 'verdict': 'improved'}
        elif regressed:
            out[key] = {'before': b, 'after': a, 'verdict': 'regressed'}
        else:
            out[key] = {'before': b, 'after': a, 'verdict': 'same'}
    out['recurrence'] = after.get('recurrence', before.get('recurrence'))
    return out


def promotion_gate(detector_candidate, dev_metrics, holdout_metrics,
                   *, security_review=None, isolated_validation=None):
    """A new detector activates only after independent review + isolated
    validation + no holdout regression. Offline results never self-enable."""
    reasons = []
    if security_review != 'passed':
        reasons.append('security_review_required')
    if isolated_validation != 'passed':
        reasons.append('isolated_validation_required')
    comparison = compare_regression(dev_metrics, holdout_metrics)
    for key, row in comparison.items():
        if isinstance(row, dict) and row.get('verdict') == 'regressed':
            reasons.append('holdout_regressed:%s' % key)
    precision = (holdout_metrics.get('precision') or {}).get('value')
    if precision is None:
        reasons.append('holdout_precision_unknown')
    return {'promotable': not reasons, 'reasons': reasons,
            'comparison': comparison}
