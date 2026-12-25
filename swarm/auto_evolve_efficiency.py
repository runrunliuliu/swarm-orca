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

#: Explicit provider retry/rate-limit reasons accepted by the efficiency
#: collect/detect attribution contract; shared so the two layers cannot drift.
PROVIDER_RETRY_REASONS = frozenset({
    'rate_limit', 'rate_limit_exceeded', 'too_many_requests',
    'retry', 'backoff', 'server_overloaded', 'overloaded',
})


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _interval(step):
    """The step's measured execution interval, or None.

    ``detail.exec`` is the explicit form ``{'start','end','clockSource'[, 'clockId']}``;
    ``detail.durationMs`` with ``at`` is the shorthand ``[at, at+duration]``.
    Both must name a known clock source to be comparable; an optional
    ``clockId`` further splits the source — same source, different clockId
    never merges. Absent ``clockId`` keeps the historical per-source grouping.
    """
    detail = step.get('detail') or {}
    exec_block = detail.get('exec')
    if isinstance(exec_block, dict):
        start, end = exec_block.get('start'), exec_block.get('end')
        source = exec_block.get('clockSource') or step.get('clockSource')
        clock_id = exec_block.get('clockId')
        if (_number(start) and _number(end) and end >= start
                and source in trace.CLOCK_SOURCES and source != 'unknown'):
            return {'start': start, 'end': end,
                    'clockKey': (source, clock_id)}
        return None
    duration = detail.get('durationMs')
    at = step.get('at')
    source = step.get('clockSource')
    if (_number(duration) and duration >= 0 and _number(at)
            and source in trace.CLOCK_SOURCES and source != 'unknown'):
        return {'start': at, 'end': at + duration,
                'clockKey': (source, None)}
    return None


def _union_length(intervals):
    """Total covered time of same-clock intervals; overlaps merge."""
    return _covered_length(_covered(intervals))


def _covered(intervals):
    """Merge ``(lo, hi)`` intervals into a sorted non-overlapping cover."""
    if not intervals:
        return []
    rows = sorted(intervals)
    merged = [list(rows[0])]
    for lo, hi in rows[1:]:
        if lo <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], hi)
        else:
            merged.append([lo, hi])
    return [(lo, hi) for lo, hi in merged]


def _covered_length(covered):
    return sum(hi - lo for lo, hi in covered)


def _subtract_length(covered_a, covered_b):
    """Measure of ``a \\ b`` for two merged covers (both sorted, disjoint)."""
    total = 0
    for lo, hi in covered_a:
        cursor = lo
        for blo, bhi in covered_b:
            if bhi <= cursor:
                continue
            if blo >= hi:
                break
            if blo > cursor:
                total += min(hi, blo) - cursor
            cursor = max(cursor, bhi)
            if cursor >= hi:
                break
        if cursor < hi:
            total += hi - cursor
    return total


def _clock_groups(steps):
    """Comparable steps bucketed by (clockSource, clockId); 'unknown' never joins."""
    groups = {}
    for step in steps:
        source = step.get('clockSource') or 'unknown'
        if source == 'unknown' or not _number(step.get('at')):
            continue
        detail = step.get('detail') or {}
        exec_block = detail.get('exec')
        clock_id = exec_block.get('clockId') if isinstance(exec_block, dict) else None
        groups.setdefault((source, clock_id), []).append(step)
    for rows in groups.values():
        rows.sort(key=lambda step: (step['at'], step['seq']))
    return groups


def _clock_label(key):
    source, clock_id = key
    return source if clock_id is None else '%s#%s' % (source, clock_id)


def _is_turn_step(step):
    detail = step.get('detail') or {}
    return step.get('kind') == 'note' and detail.get('phase') == 'turn'


def _time_for_attempt(attempt):
    """Split observed time into turn coverage, tool-call coverage and the
    tool's own wall clock — three different measurements, never merged.

    * ``turnUnionMs``: union of recorded turn intervals (model-orchestrated
      span, includes tool waits and gaps).
    * ``toolCallUnionMs``: union of call-issued→result-returned intervals.
    * ``toolExecution*Ms``: the tool's own measured wall clock
      (``detail.toolWallMs``, the *outermost* envelope's reported duration),
      anchored at the call's end for the union — an approximation of *when*
      it ran, while the cumulative figure is exact. A deeper envelope's own
      reading (``detail.innerToolWallMs``) is cumulative-only: nested
      envelopes can re-report the same span, so it is never unioned or added
      to the outer figure.
    * ``nonToolSpanMs``: turn coverage minus tool-call coverage — the span
      the record cannot attribute to a tool call. It is **not** "model
      inference time"; across clock keys it stays unknown.
    """
    steps = attempt.get('steps') or []
    groups = _clock_groups(steps)
    per_source = {}
    unmeasured = 0
    measured_exec = 0
    tool_call_cumulative = 0
    tool_wall_cumulative = 0
    tool_wall_seen = False
    inner_wall_cumulative = 0
    inner_wall_seen = False
    for key, rows in sorted(groups.items(),
                            key=lambda item: (item[0][0], item[0][1] or '')):
        label = _clock_label(key)
        stamps = [step['at'] for step in rows]
        span = max(stamps) - min(stamps)
        turn_intervals, call_intervals = [], []
        for step in rows:
            interval = _interval(step)
            is_turn = _is_turn_step(step)
            is_tool = step.get('kind') == 'tool'
            if interval is None:
                if step.get('kind') in ('tool', 'note'):
                    unmeasured += 1
                continue
            measured_exec += 1
            # Cumulative figures are plain sums — they do not need one clock;
            # only the unions below are restricted to this clock key.
            if is_tool:
                tool_call_cumulative += interval['end'] - interval['start']
                wall = (step.get('detail') or {}).get('toolWallMs')
                if _number(wall) and wall >= 0:
                    tool_wall_seen = True
                    tool_wall_cumulative += wall
                inner_wall = (step.get('detail') or {}).get('innerToolWallMs')
                if _number(inner_wall) and inner_wall >= 0:
                    inner_wall_seen = True
                    inner_wall_cumulative += inner_wall
            if interval['clockKey'] != key:
                continue
            if is_turn:
                turn_intervals.append((interval['start'], interval['end']))
            elif is_tool:
                call_intervals.append((interval['start'], interval['end']))
        turn_cover = _covered(turn_intervals)
        call_cover = _covered(call_intervals)
        turn_union = _covered_length(turn_cover)
        call_union = _covered_length(call_cover)
        per_source[label] = {
            'clockSource': key[0], 'clockId': key[1],
            'firstAt': min(stamps), 'lastAt': max(stamps),
            'spanMs': span, 'sessionSpanMs': span,
            'turnUnionMs': turn_union,
            'toolCallUnionMs': call_union,
            # Legacy alias: the union of *tool call* intervals only — turn
            # intervals no longer merge into it (P0-1 fix).
            'executionUnionMs': call_union,
            'nonToolSpanMs': _subtract_length(turn_cover, call_cover),
            'unattributedMs': max(0, span - call_union),
        }
    all_intervals = []
    for step in steps:
        interval = _interval(step)
        if interval is not None and step.get('kind') == 'tool':
            all_intervals.append((interval['clockKey'],
                                  interval['start'], interval['end']))
    by_clock_exec = {}
    for key, lo, hi in all_intervals:
        by_clock_exec.setdefault(key, []).append((lo, hi))
    exec_union = {_clock_label(key): _union_length(rows)
                  for key, rows in sorted(
                      by_clock_exec.items(),
                      key=lambda item: (item[0][0], item[0][1] or ''))}
    # Wall-clock "union": a duration anchored backwards from the call's end is
    # a *placement estimate*, not a measured interval — reported under an
    # explicit Estimate name so it can never pass as observation.
    wall_union = {}
    for key, rows in groups.items():
        intervals = []
        for step in rows:
            if step.get('kind') != 'tool':
                continue
            interval = _interval(step)
            wall = (step.get('detail') or {}).get('toolWallMs')
            if interval is None or interval['clockKey'] != key \
                    or not _number(wall) or wall < 0:
                continue
            intervals.append((max(interval['start'], interval['end'] - wall),
                              interval['end']))
        if intervals:
            wall_union[_clock_label(key)] = _union_length(intervals)
    comparable = len(groups) == 1 and bool(groups)
    status = 'observed' if comparable and measured_exec else (
        'partial' if groups else 'unknown')
    single = next(iter(per_source.values()), None)
    return {
        'status': status,
        'clockSources': sorted({_clock_label(key) for key in groups}),
        'incomparableClocks': (sorted({_clock_label(key) for key in groups})
                               if len(groups) > 1 else []),
        'perSource': per_source,
        'elapsedMs': (max(step['at'] for rows in groups.values() for step in rows)
                      - min(step['at'] for rows in groups.values() for step in rows))
                     if comparable else None,
        'sessionSpanMs': single['sessionSpanMs'] if comparable else None,
        'executionUnionMs': exec_union,
        'toolCallUnionMs': exec_union,
        'toolCallCumulativeMs': tool_call_cumulative or None,
        'toolExecutionCumulativeMs': tool_wall_cumulative if tool_wall_seen else None,
        'toolExecutionInnerCumulativeMs': (inner_wall_cumulative
                                           if inner_wall_seen else None),
        'toolExecutionUnionEstimateMs': wall_union or None,
        'turnUnionMs': (single['turnUnionMs'] if comparable else
                        {label: row['turnUnionMs']
                         for label, row in per_source.items()}),
        'nonToolSpanMs': (single['nonToolSpanMs'] if comparable else
                          {label: row['nonToolSpanMs']
                           for label, row in per_source.items()}),
        'executionCumulativeMs': tool_call_cumulative if measured_exec else None,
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
    failed_calls = 0
    unknown_outcome = 0
    consecutive = current_run = 0
    failed_ms = 0
    failed_bytes = 0
    failed_bytes_seen = False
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
        # Failure cost facts (P1-3): plain counts and sums only — no retry
        # attribution, no causal claims. ``outcome`` is the adapter's verdict;
        # exitCode is the fallback when no outcome was recorded.
        outcome = detail.get('outcome')
        exit_code = detail.get('exitCode')
        failed = (outcome == 'failed'
                  or (outcome in (None, 'unknown')
                      and isinstance(exit_code, (int, float))
                      and not isinstance(exit_code, bool) and exit_code != 0))
        if failed:
            failed_calls += 1
            current_run += 1
            consecutive = max(consecutive, current_run)
            duration = detail.get('durationMs')
            if _number(duration) and duration >= 0:
                failed_ms += duration
            out_bytes = detail.get('recordedOutputBytes')
            if _number(out_bytes) and out_bytes >= 0:
                failed_bytes_seen = True
                failed_bytes += out_bytes
        elif outcome == 'unknown' or outcome is None:
            unknown_outcome += 1
            current_run = 0
        else:
            current_run = 0
    return {'status': 'observed' if by_tool else 'unknown',
            'total': sum(by_tool.values()), 'byTool': by_tool,
            'byKind': by_kind, 'reads': reads, 'writes': writes,
            'queryLike': polls,
            'failedCalls': failed_calls,
            'unknownOutcomeCalls': unknown_outcome,
            'consecutiveFailures': consecutive,
            'failedCallCumulativeMs': failed_ms or None,
            'failedCallOutputBytes': failed_bytes if failed_bytes_seen else None}


def _attempt_signature(attempt):
    """Content identity for duplicate-report detection; labels excluded."""
    body = []
    for step in attempt.get('steps') or []:
        body.append([step.get('kind'), step.get('at'), step.get('tool'),
                     step.get('object'), step.get('contentDigest'),
                     step.get('detail') or {}])
    return lifecycle.digest(lifecycle.canonical(body))


def _development_duration_ms(steps):
    """Pure development span: Starting -> development completion (Validating).

    Review/validation waits outside that interval are excluded; missing either
    transition stays None rather than inventing a duration.
    """
    started = completed = None
    for step in steps:
        if step.get('kind') != 'transition':
            continue
        at = step.get('at')
        if not _number(at):
            continue
        if step.get('to') == 'Starting' and started is None:
            started = at
        elif step.get('to') == 'Validating' and completed is None:
            completed = at
    if started is None or completed is None or completed < started:
        return None
    return int(completed - started)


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

    role = attempt.get('role')
    if role not in ('worker', 'mentor'):
        role = None
        for step in steps:
            detail = step.get('detail') or {}
            candidate = detail.get('role') or detail.get('agentRole')
            if candidate in ('worker', 'mentor'):
                role = candidate
                break
    return {
        'attemptId': attempt_id,
        'origin': attempt.get('origin'),
        'finalState': attempt.get('finalState'),
        'launchMode': attempt.get('launchMode'),
        'workerPool': attempt.get('workerPool'),
        'mentorPool': attempt.get('mentorPool'),
        'degradedToSingle': attempt.get('degradedToSingle') is True,
        'degradationReason': attempt.get('degradationReason'),
        'workerAgent': attempt.get('workerAgent'),
        'mentorAgent': attempt.get('mentorAgent'),
        'role': role or ('worker' if attempt.get('launchMode') in ('single', 'mentored')
                         else None),
        'developmentDurationMs': _development_duration_ms(steps),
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
    kept_sources = []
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
        kept_sources.append(attempt)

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
                   'reads': 0, 'writes': 0, 'queryLike': 0,
                   'failedCalls': 0, 'unknownOutcomeCalls': 0,
                   'consecutiveFailures': 0,
                   'failedCallCumulativeMs': 0, 'failedCallOutputBytes': 0}
    failure_ms_seen = failure_bytes_seen = False
    for row in tool_rows:
        for key in ('total', 'reads', 'writes', 'queryLike',
                    'failedCalls', 'unknownOutcomeCalls'):
            tool_totals[key] += row.get(key) or 0
        tool_totals['consecutiveFailures'] = max(
            tool_totals['consecutiveFailures'],
            row.get('consecutiveFailures') or 0)
        if _number(row.get('failedCallCumulativeMs')):
            failure_ms_seen = True
            tool_totals['failedCallCumulativeMs'] += row['failedCallCumulativeMs']
        if _number(row.get('failedCallOutputBytes')):
            failure_bytes_seen = True
            tool_totals['failedCallOutputBytes'] += row['failedCallOutputBytes']
        for mapping in ('byTool', 'byKind'):
            for name, count in (row.get(mapping) or {}).items():
                tool_totals[mapping][name] = tool_totals[mapping].get(name, 0) + count
    if not failure_ms_seen:
        tool_totals['failedCallCumulativeMs'] = None
    if not failure_bytes_seen:
        tool_totals['failedCallOutputBytes'] = None

    # Time rollup: only same-clock unions merge; multi-clock tasks keep
    # per-source rows and an explicit incomparable marker. Cumulative wall
    # figures sum across attempts; unions stay per-attempt (they are not
    # additive across separate sessions).
    clock_sources = sorted({source for row in time_rows
                            for source in row.get('clockSources') or []})
    execution_cumulative = sum(row.get('toolCallCumulativeMs') or 0
                               for row in time_rows)
    wall_cumulative = sum(row.get('toolExecutionCumulativeMs') or 0
                          for row in time_rows)
    wall_seen = any(row.get('toolExecutionCumulativeMs') is not None
                    for row in time_rows)
    inner_wall_cumulative = sum(row.get('toolExecutionInnerCumulativeMs') or 0
                                for row in time_rows)
    inner_wall_seen = any(row.get('toolExecutionInnerCumulativeMs') is not None
                          for row in time_rows)
    call_cumulative_seen = any(row.get('toolCallCumulativeMs') is not None
                               for row in time_rows)
    time_status = ('unknown' if not clock_sources else
                   'partial' if any(len(row.get('clockSources') or []) != 1
                                    for row in time_rows) else 'observed')

    # Field coverage (P0-2): how much of the tool-call population each
    # observation channel actually recorded — the honest capability summary
    # that lets a reviewer see *what is measured* before trusting a number.
    coverage_fields = ('recordedOutputBytes', 'outputTruncated', 'outcome',
                       'durationMs', 'exitCode', 'toolWallMs',
                       'innerToolWallMs', 'readScope', 'contentDigest')

    def _field_known(step, field):
        if field == 'readScope':
            return bool(step.get('readScope'))
        if field == 'contentDigest':
            return bool(step.get('contentDigest'))
        value = (step.get('detail') or {}).get(field)
        if field == 'outcome':
            # The literal 'unknown' is the absence of a verdict, not a
            # measurement — it must not count as known coverage.
            return value is not None and value != 'unknown'
        return value is not None

    def _step_coverage(steps):
        tool_steps = [step for step in steps if step.get('kind') == 'tool']
        result = {}
        for field in coverage_fields:
            known = sum(1 for step in tool_steps if _field_known(step, field))
            result[field] = {'known': known, 'total': len(tool_steps)}
        return result

    def _scope_coverage(steps):
        """Same fields split by ``measurementScope``: outer measurable calls
        (``call``/``script``) vs unpaired actions inside a shared-output script
        (``inner``) — the two populations must not blur into one number."""
        result = {field: {} for field in coverage_fields}
        for step in (s for s in steps if s.get('kind') == 'tool'):
            scope = (step.get('detail') or {}).get('measurementScope') or 'call'
            for field in coverage_fields:
                bucket = result[field].setdefault(scope, {'known': 0, 'total': 0})
                bucket['total'] += 1
                if _field_known(step, field):
                    bucket['known'] += 1
        return {field: scopes for field, scopes in result.items() if scopes}

    def _merge_coverage(rows):
        merged = {field: {'known': 0, 'total': 0} for field in coverage_fields}
        for row in rows:
            for field in coverage_fields:
                merged[field]['known'] += row[field]['known']
                merged[field]['total'] += row[field]['total']
        return merged

    field_coverage = _merge_coverage(
        [_step_coverage(source.get('steps') or [])
         for source in kept_sources])

    def _merge_scope_coverage(rows):
        merged = {}
        for row in rows:
            for field, scopes in row.items():
                for scope, counts in scopes.items():
                    bucket = merged.setdefault(field, {}).setdefault(
                        scope, {'known': 0, 'total': 0})
                    bucket['known'] += counts['known']
                    bucket['total'] += counts['total']
        return merged

    scope_coverage = _merge_scope_coverage(
        [_scope_coverage(source.get('steps') or [])
         for source in kept_sources])
    agent_coverage = {}
    for report, source in zip(attempts, kept_sources):
        agent = report.get('origin') or 'unknown'
        bucket = agent_coverage.setdefault(
            agent, {'attempts': 0,
                    'fields': {f: {'known': 0, 'total': 0}
                               for f in coverage_fields}})
        bucket['attempts'] += 1
        row = _step_coverage(source.get('steps') or [])
        for field in coverage_fields:
            bucket['fields'][field]['known'] += row[field]['known']
            bucket['fields'][field]['total'] += row[field]['total']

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
                'sessionSpanMs': (sum(row['dimensions']['time']
                                      .get('sessionSpanMs') or 0
                                      for row in attempts)
                                  if clock_sources and all(
                                      row['dimensions']['time']
                                      .get('sessionSpanMs') is not None
                                      for row in attempts) else None),
                'turnUnionMs': (sum(row['dimensions']['time']
                                    .get('turnUnionMs') or 0
                                    for row in attempts)
                                if all(isinstance(
                                    row['dimensions']['time']
                                    .get('turnUnionMs'), (int, float))
                                    for row in attempts) else None),
                'toolCallUnionMs': (
                    {label: sum((row['dimensions']['time']
                                 .get('toolCallUnionMs') or {})
                                .get(label, 0) or 0 for row in attempts)
                     for label in sorted({l for row in attempts
                                          for l in (row['dimensions']['time']
                                                    .get('toolCallUnionMs')
                                                    or {})})}
                    or None),
                'toolCallCumulativeMs': (execution_cumulative
                                         if call_cumulative_seen else None),
                'toolExecutionCumulativeMs': (wall_cumulative
                                              if wall_seen else None),
                'toolExecutionInnerCumulativeMs': (inner_wall_cumulative
                                                    if inner_wall_seen
                                                    else None),
                'toolExecutionUnionEstimateMs': (
                    {label: sum((row['dimensions']['time']
                                 .get('toolExecutionUnionEstimateMs') or {})
                                .get(label, 0) or 0 for row in attempts)
                     for label in sorted({l for row in attempts
                                          for l in (row['dimensions']['time']
                                                    .get('toolExecutionUnionEstimateMs')
                                                    or {})})}
                    or None),
                'nonToolSpanMs': (
                    sum(row['dimensions']['time'].get('nonToolSpanMs') or 0
                        for row in attempts)
                    if all(isinstance(row['dimensions']['time']
                                      .get('nonToolSpanMs'), (int, float))
                           for row in attempts) else None),
                'perAttempt': [{'attemptId': row['attemptId'],
                                'elapsedMs': (row['dimensions']['time']
                                              .get('elapsedMs')),
                                'sessionSpanMs': row['dimensions']['time']
                                .get('sessionSpanMs'),
                                'turnUnionMs': row['dimensions']['time']
                                .get('turnUnionMs'),
                                'toolCallUnionMs': row['dimensions']['time']
                                .get('toolCallUnionMs'),
                                'toolCallCumulativeMs': row['dimensions']['time']
                                .get('toolCallCumulativeMs'),
                                'toolExecutionCumulativeMs':
                                    row['dimensions']['time']
                                    .get('toolExecutionCumulativeMs'),
                                'toolExecutionInnerCumulativeMs':
                                    row['dimensions']['time']
                                    .get('toolExecutionInnerCumulativeMs'),
                                'toolExecutionUnionEstimateMs': row['dimensions']['time']
                                .get('toolExecutionUnionEstimateMs'),
                                'nonToolSpanMs': row['dimensions']['time']
                                .get('nonToolSpanMs'),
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
        # Observation capability summary (P0-2): per-field coverage over the
        # deduplicated tool-call population, overall and per origin agent.
        # Counts only — the analysis layer names no brands.
        'observation': {
            'fieldCoverage': field_coverage,
            'scopeCoverage': scope_coverage,
            'byAgent': agent_coverage,
        },
    }


def analyze_dataset(traces):
    """One report per trace; the list form replay and collection share."""
    return [analyze(document) for document in traces or []]
