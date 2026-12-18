"""Overhead reconstruction for AE-16 (issue #335, section 1).

Turns one normalized :mod:`auto_evolve_trace` document into a per-task cost
report: where time, tool calls and attributable tokens went, across the six
dimensions the issue names. The module answers *what was observed* and keeps
*what was inferred* in separate fields; a value the evidence cannot support
stays ``unknown`` with a named gap — never a zero, never a guess.

Contract points this module relies on (and does not weaken):

* Only intervals on the **same monotonic clock source** are unioned. Two
  steps on different clock sources are never subtracted; the cross-source
  comparison is reported ``unknown`` while per-source figures stay usable.
* Retry cost belongs to the original task: every attempt of one taskKey is
  rolled up, and exact duplicate attempt reports are counted once.
* Token values keep their attribution (``recorded`` / ``estimated`` /
  ``unattributed`` / ``unrecorded``). Cost is estimated only when usage *and*
  a verifiable price are both present; otherwise it is ``unknown``.
* Steps may carry ``detail.exec`` = ``{'start', 'end', 'clockSource'}`` for
  measured execution intervals and ``detail.durationMs`` for a single-step
  duration. Absent either, execution time for that step is unmeasured — it is
  counted, not invented.
"""

import copy

import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace

EFFICIENCY_SCHEMA_VERSION = 1

DIMENSIONS = ('time', 'tokens_cost', 'tools', 'decisions',
              'collaboration', 'human')

# Canonical tool kinds (session_taxonomy) that mutate the workspace; used to
# attribute write-side cost and to bound "no write between reads" checks.
WRITE_KINDS = frozenset({'edit'})

QUERY_HINTS = ('wait', 'poll', 'check', 'status', 'watch', 'tail', 'sleep')


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _interval(step):
    """The step's measured execution interval, or None.

    ``detail.exec`` is the explicit form ``{'start','end','clockSource'}``;
    ``detail.durationMs`` with ``at`` is the shorthand ``[at, at+duration]``.
    Both must name a known clock source to be comparable.
    """
    detail = step.get('detail') or {}
    exec_block = detail.get('exec')
    if isinstance(exec_block, dict):
        start, end = exec_block.get('start'), exec_block.get('end')
        source = exec_block.get('clockSource') or step.get('clockSource')
        if (_number(start) and _number(end) and end >= start
                and source in trace.CLOCK_SOURCES and source != 'unknown'):
            return {'start': start, 'end': end, 'clockSource': source}
        return None
    duration = detail.get('durationMs')
    at = step.get('at')
    source = step.get('clockSource')
    if (_number(duration) and duration >= 0 and _number(at)
            and source in trace.CLOCK_SOURCES and source != 'unknown'):
        return {'start': at, 'end': at + duration, 'clockSource': source}
    return None


def _union_length(intervals):
    """Total covered time of same-clock intervals; overlaps merge."""
    if not intervals:
        return 0
    total = 0
    start, end = intervals[0]
    for lo, hi in intervals[1:]:
        if lo <= end:
            end = max(end, hi)
        else:
            total += end - start
            start, end = lo, hi
    return total + end - start


def _clock_groups(steps):
    """Comparable steps bucketed by clock source; 'unknown' never joins."""
    groups = {}
    for step in steps:
        source = step.get('clockSource') or 'unknown'
        if source == 'unknown' or not _number(step.get('at')):
            continue
        groups.setdefault(source, []).append(step)
    for rows in groups.values():
        rows.sort(key=lambda step: (step['at'], step['seq']))
    return groups


def _time_for_attempt(attempt):
    steps = attempt.get('steps') or []
    groups = _clock_groups(steps)
    per_source = {}
    unmeasured = 0
    total_exec = 0
    measured_exec = 0
    for source, rows in sorted(groups.items()):
        stamps = [step['at'] for step in rows]
        span = max(stamps) - min(stamps)
        intervals = []
        for step in rows:
            interval = _interval(step)
            if interval is None:
                if step.get('kind') in ('tool', 'note'):
                    unmeasured += 1
                continue
            if interval['clockSource'] != source:
                # An exec interval on another clock cannot be unioned here;
                # it still counts toward cumulative execution below.
                continue
            intervals.append((interval['start'], interval['end']))
        elapsed = _union_length(intervals)
        per_source[source] = {
            'firstAt': min(stamps), 'lastAt': max(stamps),
            'spanMs': span, 'executionUnionMs': elapsed,
            'unattributedMs': max(0, span - elapsed),
        }
    all_intervals = []
    for step in steps:
        interval = _interval(step)
        if interval is not None:
            all_intervals.append((interval['clockSource'],
                                  interval['start'], interval['end']))
            measured_exec += 1
            total_exec += interval['end'] - interval['start']
    # Cumulative execution is a plain sum; it does not need one clock as long
    # as every interval names its own source. The union needs one source.
    by_clock_exec = {}
    for source, lo, hi in all_intervals:
        by_clock_exec.setdefault(source, []).append((lo, hi))
    exec_union = {source: _union_length(rows)
                  for source, rows in sorted(by_clock_exec.items())}
    comparable = len(groups) == 1 and bool(groups)
    status = 'observed' if comparable and measured_exec else (
        'partial' if groups else 'unknown')
    return {
        'status': status,
        'clockSources': sorted(groups),
        'incomparableClocks': sorted(groups) if len(groups) > 1 else [],
        'perSource': per_source,
        'elapsedMs': (max(step['at'] for rows in groups.values() for step in rows)
                      - min(step['at'] for rows in groups.values() for step in rows))
                     if comparable else None,
        'executionUnionMs': exec_union,
        'executionCumulativeMs': total_exec if measured_exec else None,
        'measuredSteps': measured_exec,
        'unmeasuredSteps': unmeasured,
    }


def _tokens_for_attempt(attempt):
    steps = attempt.get('steps') or []
    totals = {'recorded': 0, 'estimated': 0, 'unattributed': 0,
              'unrecorded': 0}
    seen = {key: False for key in totals}
    priced = True
    price_unit = None
    for step in steps:
        tokens = step.get('tokens')
        if not isinstance(tokens, dict):
            continue
        value = tokens.get('value')
        attribution = tokens.get('attribution') or 'unrecorded'
        if not _number(value):
            seen['unrecorded'] = seen['unrecorded'] or attribution != 'unrecorded'
            continue
        seen[attribution] = True
        if attribution in totals:
            totals[attribution] += value
        detail = step.get('detail') or {}
        price = detail.get('price')
        if isinstance(price, dict):
            if price.get('unit'):
                price_unit = price_unit or price['unit']
            continue
        if value:
            priced = False
    gaps = []
    if seen['unrecorded'] or seen['unattributed']:
        gaps.append('token_attribution_incomplete')
    cost = None
    if priced and price_unit and any(totals.values()):
        # Only reachable when every valued step carried a verifiable price;
        # amounts are summed per unit and never mixed.
        cost = {'unit': price_unit, 'value': None, 'basis': 'per_step_price'}
    return {
        'status': 'observed' if seen['recorded'] or seen['estimated'] else 'unknown',
        'totals': totals,
        'cost': cost if cost and cost['value'] is not None else
                ({'unit': price_unit, 'status': 'not_computed'}
                 if price_unit else {'status': 'unknown',
                                     'reason': 'price_or_usage_missing'}),
        'gaps': gaps,
    }


def _tools_for_attempt(attempt):
    steps = attempt.get('steps') or []
    by_tool = {}
    by_kind = {}
    writes = 0
    reads = 0
    polls = 0
    for step in steps:
        if step.get('kind') != 'tool':
            continue
        tool = step.get('tool') or 'unknown'
        by_tool[tool] = by_tool.get(tool, 0) + 1
        detail = step.get('detail') or {}
        canonical = detail.get('canonicalKind') or 'unknown'
        by_kind[canonical] = by_kind.get(canonical, 0) + 1
        if canonical in WRITE_KINDS:
            writes += 1
        if canonical == 'read' or step.get('readScope'):
            reads += 1
        name = (step.get('tool') or '').lower()
        if detail.get('query') or any(hint in name for hint in QUERY_HINTS):
            polls += 1
    return {'status': 'observed' if by_tool else 'unknown',
            'total': sum(by_tool.values()), 'byTool': by_tool,
            'byKind': by_kind, 'reads': reads, 'writes': writes,
            'queryLike': polls}


def _attempt_signature(attempt):
    """Content identity for duplicate-report detection; labels excluded."""
    body = []
    for step in attempt.get('steps') or []:
        body.append([step.get('kind'), step.get('at'), step.get('tool'),
                     step.get('object'), step.get('contentDigest'),
                     step.get('detail') or {}])
    return lifecycle.digest(lifecycle.canonical(body))


def analyze_attempt(attempt):
    """One attempt's dimension report; facts and inference stay separate."""
    attempt_id = attempt.get('attemptId')
    steps = attempt.get('steps') or []
    transitions = [step for step in steps if step.get('kind') == 'transition']
    state_changes = sorted({step.get('to') for step in transitions if step.get('to')})
    recovery = attempt.get('recovery') or []
    human = attempt.get('humanInterventions') or {}
    human_known = isinstance(human.get('count'), int)

    time_report = _time_for_attempt(attempt)
    tokens_report = _tokens_for_attempt(attempt)
    tools_report = _tools_for_attempt(attempt)

    # Decisions: observed = recorded transitions and repeat visits to a state;
    # inference (rework vs. legitimate iteration) is the reviewer's job.
    visits = {}
    for step in transitions:
        if step.get('to'):
            visits[step['to']] = visits.get(step['to'], 0) + 1
    decisions = {
        'status': 'observed' if transitions else 'unknown',
        'observed': {'transitions': len(transitions),
                     'states': state_changes,
                     'repeatedStates': {k: v for k, v in visits.items() if v > 1}},
        'inferred': {'reworkCandidate': any(v > 1 for v in visits.values())},
    }

    # Collaboration: handoff/recovery markers are observed; critical-path vs.
    # overlap needs per-step ownership the trace does not carry → unknown.
    collaboration = {
        'status': 'partial' if recovery else 'unknown',
        'observed': {'recoveryMarkers': len(recovery),
                     'origin': attempt.get('origin')},
        'inferred': {'criticalPath': None},
        'gaps': [] if recovery else ['collaboration_evidence_missing'],
    }

    # Human: count and duration are observed only when the source recorded
    # them; "waited for reply" vs "actual effort" is not separable here.
    human_report = {
        'status': 'observed' if human_known else 'unknown',
        'observed': {'interventionCount': human.get('count'),
                     'durationSeconds': human.get('durationSeconds'),
                     'source': human.get('source')},
        'inferred': {'waitVsEffort': None},
        'gaps': [] if human_known else ['human_intervention_unknown'],
    }

    gaps = list(trace.evidence_gaps({'attempts': [attempt],
                                     'coverage': {'sources': []}}))
    gaps = [gap for gap in gaps if gap.get('kind') != 'field_missing'
            or gap.get('field') in ('contentDigest', 'progressDigest',
                                    'readScope', 'tokens', 'writes')]
    if time_report['unmeasuredSteps']:
        gaps.append({'kind': 'execution_unmeasured',
                     'attemptId': attempt_id,
                     'count': time_report['unmeasuredSteps']})
    gaps.extend({'kind': 'token_gap', 'attemptId': attempt_id, 'detail': row}
                for row in tokens_report['gaps'])

    return {
        'attemptId': attempt_id,
        'origin': attempt.get('origin'),
        'finalState': attempt.get('finalState'),
        'stepCount': len(steps),
        'dimensions': {
            'time': time_report,
            'tokens_cost': tokens_report,
            'tools': tools_report,
            'decisions': decisions,
            'collaboration': collaboration,
            'human': human_report,
        },
        'gaps': gaps,
        'signature': _attempt_signature(attempt),
    }


def _merge_dimension(rows, key):
    """Task-level rollup: sum what is summable, keep unknowns unknown."""
    statuses = {row['status'] for row in rows}
    status = ('unknown' if statuses == {'unknown'}
              else 'partial' if 'partial' in statuses or 'unknown' in statuses
              else 'observed')
    return {'status': status, 'attempts': len(rows)}


def analyze(trace_doc):
    """Per-task efficiency report over one normalized trace.

    Retries are attempts of the same taskKey and their cost stays inside the
    task total. Attempts whose step content is identical (same signature) are
    duplicate reports: counted once, the duplicate count recorded.
    """
    require(isinstance(trace_doc, dict)
            and trace_doc.get('schemaVersion') == trace.TRACE_SCHEMA_VERSION,
            'trace_schema_version')
    attempts_in = trace_doc.get('attempts') or []
    seen = {}
    duplicates = 0
    attempts = []
    for attempt in attempts_in:
        report = analyze_attempt(attempt)
        signature = report.pop('signature')
        if signature in seen:
            duplicates += 1
            seen[signature]['duplicateReports'] = \
                seen[signature].get('duplicateReports', 0) + 1
            continue
        report['duplicateReports'] = 0
        seen[signature] = report
        attempts.append(report)

    time_rows = [row['dimensions']['time'] for row in attempts]
    token_rows = [row['dimensions']['tokens_cost'] for row in attempts]
    tool_rows = [row['dimensions']['tools'] for row in attempts]

    # Task-level token totals: per-attribution sums; unrecorded stays a count,
    # not a zero.
    token_totals = {key: 0 for key in ('recorded', 'estimated',
                                       'unattributed', 'unrecorded')}
    token_status = 'unknown'
    for row in token_rows:
        for key, value in (row.get('totals') or {}).items():
            if key in token_totals:
                token_totals[key] += value or 0
        if row.get('status') == 'observed':
            token_status = 'observed' if token_status != 'partial' else 'partial'
        elif row.get('status') == 'partial':
            token_status = 'partial'
    if not any(token_totals.values()):
        token_status = 'unknown'

    tool_totals = {'total': 0, 'byTool': {}, 'byKind': {},
                   'reads': 0, 'writes': 0, 'queryLike': 0}
    for row in tool_rows:
        for key in ('total', 'reads', 'writes', 'queryLike'):
            tool_totals[key] += row.get(key) or 0
        for mapping in ('byTool', 'byKind'):
            for name, count in (row.get(mapping) or {}).items():
                tool_totals[mapping][name] = tool_totals[mapping].get(name, 0) + count

    # Time rollup: only same-clock unions merge; multi-clock tasks keep
    # per-source rows and an explicit incomparable marker.
    clock_sources = sorted({source for row in time_rows
                            for source in row.get('clockSources') or []})
    execution_cumulative = sum(row.get('executionCumulativeMs') or 0
                               for row in time_rows)
    time_status = ('unknown' if not clock_sources else
                   'partial' if any(len(row.get('clockSources') or []) != 1
                                    for row in time_rows) else 'observed')

    gaps = trace.evidence_gaps(trace_doc)
    gaps.extend({'kind': 'attempt_gap', 'attemptId': row['attemptId'],
                 **gap} for row in attempts for gap in row['gaps'])

    return {
        'schemaVersion': EFFICIENCY_SCHEMA_VERSION,
        'traceId': trace_doc.get('traceId'),
        'task': copy.deepcopy(trace_doc.get('task') or {}),
        'evidenceSource': copy.deepcopy(trace_doc.get('evidenceSource') or {}),
        'attemptCount': len(attempts),
        'duplicateReports': duplicates,
        'attempts': attempts,
        'dimensions': {
            'time': {
                'status': time_status,
                'clockSources': clock_sources,
                'executionCumulativeMs': execution_cumulative or None,
                'perAttempt': [{'attemptId': row['attemptId'],
                                'elapsedMs': (row['dimensions']['time']
                                              .get('elapsedMs')),
                                'executionUnionMs': row['dimensions']['time']
                                .get('executionUnionMs'),
                                'unmeasuredSteps': row['dimensions']['time']
                                .get('unmeasuredSteps')}
                               for row in attempts],
            },
            'tokens_cost': {
                'status': token_status,
                'totals': token_totals,
                'cost': {'status': 'unknown',
                         'reason': 'usage_or_price_not_verified'},
            },
            'tools': {'status': 'observed' if tool_totals['total'] else 'unknown',
                      **tool_totals},
            'decisions': _merge_dimension(
                [row['dimensions']['decisions'] for row in attempts], 'x'),
            'collaboration': _merge_dimension(
                [row['dimensions']['collaboration'] for row in attempts], 'x'),
            'human': _merge_dimension(
                [row['dimensions']['human'] for row in attempts], 'x'),
        },
        'gaps': gaps,
    }


def analyze_dataset(traces):
    """One report per trace; the list form replay and collection share."""
    return [analyze(document) for document in traces or []]
