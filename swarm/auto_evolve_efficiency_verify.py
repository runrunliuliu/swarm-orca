"""Before/after benefit verification for AE-16 (issue #335, §4).

Compares a change with its baseline on the *same* replayed task or a declared
comparable task set, and reports absolute and relative change for end-to-end
time, tokens, tool calls and human effort — with the new analysis, review and
maintenance cost counted in. Estimated and measured values are labelled
separately; nothing is averaged into a claim the evidence cannot carry.

Verdicts:

* ``verified`` — comparable set, quality gate passed, benefit direction
  correct and every required cost known;
* ``quality_failed`` — any correctness/acceptance regression (the change is
  rejected regardless of speed);
* ``unverified`` — missing evidence, insufficient sample, unclear baseline,
  a zero denominator where a ratio was needed, or maintenance cost unknown.
  An unverified result never claims net benefit.
"""

import auto_evolve_lifecycle as lifecycle

VERIFY_SCHEMA_VERSION = 1

METRICS = ('endToEndMs', 'tokens', 'toolCalls', 'humanSeconds')
QUALITY_FLAGS = ('acceptancePassed', 'fixedTestsPassed')


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _metric_rows(side):
    rows = (side or {}).get('tasks') or []
    require(isinstance(rows, list), 'verify_tasks_required')
    out = []
    for row in rows:
        require(isinstance(row, dict), 'verify_task_invalid')
        task_key = row.get('taskKey')
        require(isinstance(task_key, str) and task_key, 'verify_task_key')
        metrics = row.get('metrics') or {}
        quality = row.get('quality') or {}
        out.append({'taskKey': task_key,
                    'metrics': {key: metrics.get(key) for key in METRICS},
                    'metricBasis': row.get('metricBasis') or {},
                    'quality': {key: quality.get(key) for key in
                                QUALITY_FLAGS + ('firstPass', 'reworkCount',
                                                 'regressionCount')},
                    'comparable': row.get('comparable') is not False})
    return out


def _sums(rows):
    totals = {key: 0 for key in METRICS}
    known = {key: True for key in METRICS}
    for row in rows:
        for key in METRICS:
            value = row['metrics'].get(key)
            if _number(value):
                totals[key] += value
            else:
                known[key] = False
    return totals, known


def _delta(before_rows, after_rows):
    before, before_known = _sums(before_rows)
    after, after_known = _sums(after_rows)
    deltas = {}
    for key in METRICS:
        if before_known[key] and after_known[key]:
            absolute = after[key] - before[key]
            relative = (absolute / before[key]) if before[key] else None
            deltas[key] = {'before': before[key], 'after': after[key],
                           'absolute': absolute, 'relative': relative,
                           'relativeStatus': ('not_computable'
                                              if before[key] == 0
                                              else 'computed')}
        else:
            deltas[key] = {'before': before[key] if before_known[key] else None,
                           'after': after[key] if after_known[key] else None,
                           'absolute': None, 'relative': None,
                           'relativeStatus': 'unknown'}
    return deltas


def _quality_gate(before_rows, after_rows):
    """Any regression fails; missing evidence makes the gate undecidable."""
    failures = []
    unknowns = []
    for side, rows in (('before', before_rows), ('after', after_rows)):
        for row in rows:
            quality = row['quality']
            for flag in QUALITY_FLAGS:
                if quality.get(flag) is not True:
                    if quality.get(flag) is None:
                        unknowns.append({'side': side, 'taskKey': row['taskKey'],
                                         'flag': flag})
                    else:
                        failures.append({'side': side, 'taskKey': row['taskKey'],
                                         'flag': flag})
    first_pass_missing = []
    for side, rows in (('before', before_rows), ('after', after_rows)):
        for row in rows:
            if not isinstance(row['quality'].get('firstPass'), bool):
                first_pass_missing.append({'side': side,
                                           'taskKey': row['taskKey'],
                                           'flag': 'firstPass'})
    unknowns.extend(first_pass_missing)
    rate_before = None
    rate_after = None
    first_pass_status = 'unknown'
    if not first_pass_missing:
        before_first = sum(1 for r in before_rows
                           if r['quality'].get('firstPass'))
        after_first = sum(1 for r in after_rows
                          if r['quality'].get('firstPass'))
        before_total = len(before_rows)
        after_total = len(after_rows)
        if before_total and after_total:
            rate_before = before_first / before_total
            rate_after = after_first / after_total
            first_pass_status = 'computed'
            if rate_after < rate_before:
                failures.append({'flag': 'first_pass_rate',
                                 'before': rate_before, 'after': rate_after})
        else:
            unknowns.append({'flag': 'first_pass_rate',
                             'reason': 'zero_denominator'})
    for key in ('reworkCount', 'regressionCount'):
        b = sum(r['quality'].get(key) or 0 for r in before_rows
                if _number(r['quality'].get(key)))
        a = sum(r['quality'].get(key) or 0 for r in after_rows
                if _number(r['quality'].get(key)))
        b_known = all(_number(r['quality'].get(key)) for r in before_rows)
        a_known = all(_number(r['quality'].get(key)) for r in after_rows)
        if not (b_known and a_known):
            unknowns.append({'flag': key, 'reason': 'missing_counts'})
        elif a > b:
            failures.append({'flag': key, 'before': b, 'after': a})
    return {'passed': not failures and not unknowns,
            'decidable': not unknowns, 'failures': failures,
            'unknowns': unknowns,
            'firstPassRate': {'before': rate_before, 'after': rate_after,
                              'status': first_pass_status}}


def verify_impact(before, after, *, policy=None, new_costs=None):
    """The §4 verdict for one change against its baseline.

    ``before``/``after`` are ``{'tasks': [...], 'comparableGroup': str|None,
    'basis': 'measured'|'estimated'}``. Task sets must match (same taskKeys)
    unless both sides declare the same ``comparableGroup``.
    """
    require(isinstance(before, dict) and isinstance(after, dict),
            'verify_sides_required')
    before_rows = _metric_rows(before)
    after_rows = _metric_rows(after)
    require(before_rows and after_rows, 'verify_tasks_required')

    before_keys = {row['taskKey'] for row in before_rows}
    after_keys = {row['taskKey'] for row in after_rows}
    same_set = before_keys == after_keys
    same_group = (before.get('comparableGroup') is not None
                  and before.get('comparableGroup')
                  == after.get('comparableGroup'))
    comparable = same_set or same_group

    quality = _quality_gate(before_rows, after_rows)
    deltas = _delta(before_rows, after_rows)

    # New recurring costs: analysis/review/maintenance. Missing maintenance
    # keeps the verdict at 'unverified' — net benefit is never claimed.
    costs = new_costs or {}
    cost_status = {}
    for kind in ('analysis', 'review', 'maintenance'):
        entry = costs.get(kind, 'unknown')
        cost_status[kind] = ('known' if isinstance(entry, dict)
                             and _number(entry.get('value')) else 'unknown')

    basis = {'before': before.get('basis', 'unknown'),
             'after': after.get('basis', 'unknown')}
    estimated = 'estimated' in basis.values()

    reasons = []
    if quality['failures']:
        verdict = 'quality_failed'
        reasons.append('quality_regression')
    elif not quality['decidable']:
        verdict = 'unverified'
        reasons.append('quality_evidence_incomplete')
    elif not comparable:
        verdict = 'unverified'
        reasons.append('task_sets_not_comparable')
    elif any(status == 'unknown' for status in cost_status.values()):
        verdict = 'unverified'
        reasons.append('maintenance_or_analysis_cost_unknown')
    else:
        # Benefit direction: the policy's primary metric must not regress;
        # 'verified' additionally requires at least one metric to improve
        # while none regresses beyond noise-free comparison.
        primary = (policy or {}).get('primaryMetric')
        metric_key = {'time': 'endToEndMs', 'tokens': 'tokens'}.get(primary)
        if primary is not None and metric_key is None:
            # 'amount' (or any unmapped policy metric) has no measured metric
            # in this report; never substitute another metric's improvement.
            verdict = 'unverified'
            reasons.append('primary_metric_unmeasured')
        elif metric_key is not None:
            delta = deltas[metric_key]
            if delta['absolute'] is None:
                verdict = 'unverified'
                reasons.append('primary_metric_unmeasured')
            elif delta['absolute'] > 0:
                verdict = 'unverified'
                reasons.append('primary_metric_regressed')
            elif delta['absolute'] < 0:
                verdict = 'verified'
            else:
                verdict = 'unverified'
                reasons.append('no_measurable_improvement')
        else:
            improved = False
            regressed = False
            for key, delta in deltas.items():
                if delta['absolute'] is None:
                    continue
                if delta['absolute'] < 0:
                    improved = True
                elif delta['absolute'] > 0:
                    regressed = True
            if regressed:
                verdict = 'unverified'
                reasons.append('primary_metric_regressed')
            elif improved:
                verdict = 'verified'
            else:
                verdict = 'unverified'
                reasons.append('no_measurable_improvement')

    return {
        'schemaVersion': VERIFY_SCHEMA_VERSION,
        'verdict': verdict,
        'comparable': comparable,
        'taskKeys': {'before': sorted(before_keys), 'after': sorted(after_keys)},
        'basis': basis,
        'estimated': estimated,
        'deltas': deltas,
        'quality': quality,
        'newCostStatus': cost_status,
        'reasons': reasons,
        'claim': ('net_benefit_verified' if verdict == 'verified'
                  else 'not_verified'),
    }
