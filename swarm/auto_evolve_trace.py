"""Versioned Trace contract for failure and efficiency analysis (AE-13, shared with AE-16).

One trace is one task: identity, evidence source, clock source, then every
attempt's ordered steps. The contract is deliberately wider than the ledger it
is usually built from — Orca incidents, Swarm records and human retrospectives
all normalize into the same shape — so #335 (cost/efficiency) can replay the
same snapshot independently of this failure analysis.

Rules the contract enforces:

* Task result and process anomalies are separate fields. A single command
  error, an unexplained exit or a truncated trajectory never decides the task
  outcome by itself; :func:`classify_attempt` only assigns ``confirmed_failure``
  from ledger-proven terminal states.
* Missing or incomparable fields stay identifiable: a step lists them in
  ``missing`` and ``comparable`` is false, so efficiency analysis can replay
  successful tasks without inventing zeros.
* Evidence references are private resolvable pointers (paths, digests); public
  issue payloads never carry them.
"""

import copy
import re

import auto_evolve_lifecycle as lifecycle

TRACE_SCHEMA_VERSION = 1
PARSER_VERSION = 'trace-collect/1'

OUTCOME_LABELS = frozenset({
    'confirmed_failure', 'blocked', 'recovered', 'success', 'unknown',
})

# States that prove the attempt's automation ended without delivering a
# reviewed result. ReadyForReview is *not* terminal: review may still reject.
FAILURE_STATES = frozenset({'Failed', 'Rejected'})
BLOCKED_STATES = frozenset({'Blocked'})
RECOVERY_MARKERS = frozenset({'Unconfirmed', 'Reconciling', 'Blocked'})
SUCCESS_STATES = frozenset({'Accepted'})
TERMINAL_AMBIGUOUS = frozenset({'Cancelled', 'ManualTakeover'})

CLOCK_SOURCES = frozenset({'epoch_ms', 'monotonic', 'relative', 'unknown'})
EVIDENCE_KINDS = frozenset({'ledger', 'archive', 'fixture', 'incident', 'retrospective', 'manual'})
STEP_KINDS = frozenset({
    'attempt-opened', 'transition', 'delivery', 'identity', 'worktree',
    'snapshot', 'evidence', 'intervention', 'intervention-summary', 'tool', 'note',
})
TOKEN_ATTRIBUTIONS = frozenset({
    'recorded', 'estimated', 'unattributed', 'unrecorded',
})

_STEP_FIELDS = (
    'seq', 'at', 'kind', 'from', 'to', 'tool', 'object', 'readScope',
    'contentDigest', 'writes', 'progressDigest', 'tokens', 'clockSource',
    'missing', 'comparable', 'evidenceRef', 'detail',
)


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _optional_number(value):
    return value if _number(value) else None


def _text_or_none(value):
    return value if isinstance(value, str) and value else None


def _digest_field(value, code):
    require(value is None or (isinstance(value, str)
                              and re.fullmatch(r'[0-9a-f]{64}', value)),
            code, value)
    return value


def normalize_step(value, index):
    """One ordered step; absent facts stay None and are named in ``missing``."""
    require(isinstance(value, dict), 'trace_step_invalid', index)
    step = {field: value.get(field) for field in _STEP_FIELDS}
    require(type(step['seq']) is int and step['seq'] >= 1, 'trace_step_seq', index)
    require(step['kind'] in STEP_KINDS, 'trace_step_kind', step['kind'])
    require(step['at'] is None or _number(step['at']), 'trace_step_at', index)
    for field in ('from', 'to', 'tool', 'object', 'progressDigest', 'evidenceRef'):
        step[field] = _text_or_none(step.get(field))
    _digest_field(step['progressDigest'], 'trace_step_digest')
    _digest_field(step['contentDigest'], 'trace_step_digest')
    clock = step.get('clockSource') or 'unknown'
    require(clock in CLOCK_SOURCES, 'trace_clock_source', clock)
    step['clockSource'] = clock
    scope = step.get('readScope')
    if scope is not None:
        require(isinstance(scope, dict), 'trace_read_scope', index)
        scope = dict(scope)
        require(scope.get('kind') in (None, 'file', 'directory', 'query', 'diff',
                                      'log', 'api'), 'trace_read_scope_kind', index)
        for key in ('path', 'query', 'selector'):
            if scope.get(key) is not None:
                require(isinstance(scope[key], str), 'trace_read_scope', key)
        step['readScope'] = scope
    writes = step.get('writes')
    if writes is not None:
        require(isinstance(writes, dict), 'trace_writes', index)
        writes = dict(writes)
        require(writes.get('covered') is None or isinstance(writes.get('covered'), bool),
                'trace_writes_covered', index)
        require(writes.get('records') is None or type(writes.get('records')) is int,
                'trace_writes_records', index)
        step['writes'] = writes
    tokens = step.get('tokens')
    if tokens is not None:
        require(isinstance(tokens, dict), 'trace_tokens', index)
        tokens = dict(tokens)
        attribution = tokens.get('attribution') or 'unrecorded'
        require(attribution in TOKEN_ATTRIBUTIONS, 'trace_token_attribution', attribution)
        require(tokens.get('value') is None or _number(tokens.get('value')),
                'trace_token_value', index)
        tokens['attribution'] = attribution
        step['tokens'] = tokens
    missing = step.get('missing')
    require(missing is None or (isinstance(missing, list)
                                and all(isinstance(item, str) for item in missing)),
            'trace_missing_fields', index)
    step['missing'] = sorted(set(missing or []))
    # A step is comparable for cross-task efficiency analysis only when its
    # clock, ordering and (for cost questions) token attribution are present.
    # The caller may narrow this per analysis; the contract only guarantees the
    # flag is honest about what the step itself lacks.
    step['comparable'] = bool(
        step['at'] is not None and step['clockSource'] != 'unknown')
    detail = step.get('detail')
    require(detail is None or isinstance(detail, dict), 'trace_step_detail', index)
    step['detail'] = detail or {}
    step['seq'] = index
    return {field: step.get(field) for field in _STEP_FIELDS}


def normalize_attempt(value, index):
    require(isinstance(value, dict), 'trace_attempt_invalid', index)
    launch_mode = _text_or_none(value.get('launchMode'))
    if launch_mode not in ('single', 'mentored', 'unknown'):
        launch_mode = None
    degraded = value.get('degradedToSingle')
    attempt = {
        'attemptId': value.get('attemptId'),
        'origin': _text_or_none(value.get('origin')),
        'runtimeId': _text_or_none(value.get('runtimeId')),
        'baselineSha': _text_or_none(value.get('baselineSha')),
        'finalState': _text_or_none(value.get('finalState')),
        # Issue #527: launch shape and dual-pool/degradation metadata. Older
        # traces without these keys normalize to honest None/False defaults.
        'launchMode': launch_mode,
        'workerPool': _text_or_none(value.get('workerPool')),
        'mentorPool': _text_or_none(value.get('mentorPool')),
        'degradedToSingle': degraded if isinstance(degraded, bool) else False,
        'degradationReason': _text_or_none(value.get('degradationReason')),
        'workerAgent': _text_or_none(value.get('workerAgent')),
        'mentorAgent': _text_or_none(value.get('mentorAgent')),
        'role': _text_or_none(value.get('role')),
        'steps': [],
        'recovery': [],
        'humanInterventions': value.get('humanInterventions'),
        'evidenceRefs': [],
        'outcome': value.get('outcome'),
    }
    require(isinstance(attempt['attemptId'], str) and attempt['attemptId'],
            'trace_attempt_id', index)
    steps = value.get('steps')
    require(isinstance(steps, list), 'trace_attempt_steps', index)
    attempt['steps'] = [normalize_step(step, position + 1)
                        for position, step in enumerate(steps)]
    recovery = value.get('recovery')
    require(recovery is None or (isinstance(recovery, list)
                                 and all(isinstance(item, dict) for item in recovery)),
            'trace_recovery', index)
    attempt['recovery'] = copy.deepcopy(recovery or [])
    refs = value.get('evidenceRefs')
    require(refs is None or (isinstance(refs, list)
                             and all(isinstance(item, str) and item for item in refs)),
            'trace_evidence_refs', index)
    attempt['evidenceRefs'] = list(refs or [])
    human = attempt['humanInterventions']
    if human is not None:
        require(isinstance(human, dict), 'trace_human_interventions', index)
    outcome = attempt['outcome']
    if outcome is not None:
        require(isinstance(outcome, dict)
                and outcome.get('label') in OUTCOME_LABELS, 'trace_outcome', index)
    return attempt


def classify_attempt(attempt):
    """The five-way outcome; only ledger-proven states decide failure.

    A single error step, an unexplained exit reason or a truncated trajectory
    lands in ``unknown`` — never ``confirmed_failure``. ``recovered`` requires
    evidence that the attempt left a recovery marker and still reached a
    positive state; extra cost stays in ``recovery`` entries, not inferred.
    """
    steps = attempt.get('steps') or []
    states = [step.get('to') for step in steps
              if step.get('kind') == 'transition' and step.get('to')]
    final = attempt.get('finalState') or (states[-1] if states else None)
    saw_marker = any(state in RECOVERY_MARKERS for state in states)
    basis = {'finalState': final, 'markers': sorted(RECOVERY_MARKERS & set(states))}
    if final in FAILURE_STATES:
        failure = next((step.get('detail') or {} for step in reversed(steps)
                        if step.get('kind') == 'transition' and step.get('to') == final), {})
        return {'label': 'confirmed_failure',
                'basis': {**basis, 'reason': failure.get('reason'),
                          'detail': failure.get('detail')}}
    if saw_marker and final in SUCCESS_STATES | {'ReadyForReview'}:
        return {'label': 'recovered', 'basis': basis}
    if final in SUCCESS_STATES:
        return {'label': 'success', 'basis': basis}
    if final == 'ReadyForReview':
        # Validation passed but review is still pending: neither success nor
        # failure is proven, so the honest label is unknown.
        return {'label': 'unknown', 'basis': {**basis, 'reason': 'review_pending'}}
    if final in BLOCKED_STATES:
        return {'label': 'blocked', 'basis': basis}
    if final in TERMINAL_AMBIGUOUS:
        return {'label': 'unknown',
                'basis': {**basis, 'reason': 'terminal_%s' % final.lower()}}
    if final is None:
        return {'label': 'unknown', 'basis': {**basis, 'reason': 'final_state_missing'}}
    return {'label': 'unknown', 'basis': {**basis, 'reason': 'non_terminal_%s' % final}}


def classify_trace(trace):
    """Classify every attempt and roll up to the task label (worst wins)."""
    attempts = []
    for attempt in trace.get('attempts') or []:
        outcome = classify_attempt(attempt)
        attempts.append({'attemptId': attempt['attemptId'], 'outcome': outcome})
    labels = {row['outcome']['label'] for row in attempts}
    if not attempts:
        task_label = 'unknown'
    elif 'confirmed_failure' in labels:
        task_label = 'confirmed_failure'
    elif 'blocked' in labels:
        task_label = 'blocked'
    elif labels == {'recovered'} or ('recovered' in labels
                                   and labels <= {'recovered', 'success'}):
        task_label = 'recovered' if 'recovered' in labels else 'success'
    elif 'unknown' in labels:
        task_label = 'unknown' if len(labels) == 1 else (
            'recovered' if labels <= {'recovered', 'unknown'} else 'unknown')
    else:
        task_label = 'success'
    return {'attempts': attempts, 'task': {'label': task_label}}


def unlabeled(trace):
    """The detection view: every outcome label removed.

    Detectors must reason from steps and evidence only; handing them the
    classified outcome would let them "detect" by reading the answer.
    """
    view = copy.deepcopy(trace)
    view.pop('outcome', None)
    for attempt in view.get('attempts') or []:
        attempt.pop('outcome', None)
    return view


def normalize_trace(value):
    """Validate and canonicalize a trace document; fills ``traceId``."""
    require(isinstance(value, dict), 'trace_invalid')
    require(value.get('schemaVersion') == TRACE_SCHEMA_VERSION,
            'trace_schema_version', value.get('schemaVersion'))
    task = value.get('task')
    require(isinstance(task, dict), 'trace_task_required')
    task = dict(task)
    for field in ('taskKey', 'repo', 'baselineSha', 'authorizationVersion'):
        task[field] = _text_or_none(task.get(field))
    issue = task.get('issue')
    require(issue is None or type(issue) is int, 'trace_issue', issue)
    identity = task.get('providerIdentity')
    if identity is not None:
        require(isinstance(identity, dict), 'trace_provider_identity')
        identity = {key: identity.get(key) for key in
                    ('provider', 'host', 'owner', 'repo')}
        require(all(isinstance(item, str) and item for item in identity.values()),
                'trace_provider_identity')
        task['providerIdentity'] = identity
    source = value.get('evidenceSource')
    require(isinstance(source, dict), 'trace_evidence_source')
    source = dict(source)
    require(source.get('kind') in EVIDENCE_KINDS, 'trace_evidence_kind',
            source.get('kind'))
    source['ref'] = _text_or_none(source.get('ref'))
    _digest_field(source.get('snapshotDigest'), 'trace_snapshot_digest')
    source['parserVersion'] = source.get('parserVersion') or PARSER_VERSION
    clock = value.get('clock')
    require(isinstance(clock, dict), 'trace_clock_required')
    clock = dict(clock)
    require((clock.get('source') or 'unknown') in CLOCK_SOURCES,
            'trace_clock_source', clock.get('source'))
    clock['source'] = clock.get('source') or 'unknown'
    coverage = value.get('coverage')
    require(isinstance(coverage, dict), 'trace_coverage_required')
    coverage = dict(coverage)
    for field in ('eventCount', 'attemptCount', 'taskCount'):
        require(type(coverage.get(field)) is int and coverage[field] >= 0,
                'trace_coverage_count', field)
    sources = coverage.get('sources')
    require(isinstance(sources, list), 'trace_coverage_sources')
    normalized_sources = []
    for item in sources:
        require(isinstance(item, dict), 'trace_coverage_source')
        row = dict(item)
        for field in ('kind', 'ref'):
            row[field] = _text_or_none(row.get(field))
        for field in ('windowStart', 'windowEnd'):
            row[field] = row.get(field) if _number(row.get(field)) else None
        for field in ('records', 'truncated', 'missing'):
            if field == 'truncated':
                require(row.get(field) is None or type(row.get(field)) is int,
                        'trace_coverage_truncated')
            elif field == 'missing':
                require(isinstance(row.get(field, []), list), 'trace_coverage_missing')
            else:
                require(row.get(field) is None or type(row.get(field)) is int,
                        'trace_coverage_records')
        normalized_sources.append(row)
    coverage['sources'] = normalized_sources
    coverage['truncated'] = bool(coverage.get('truncated'))
    attempts = value.get('attempts')
    require(isinstance(attempts, list) and attempts, 'trace_attempts_required')
    normalized = {
        'schemaVersion': TRACE_SCHEMA_VERSION,
        'task': task,
        'evidenceSource': source,
        'clock': clock,
        'coverage': coverage,
        'attempts': [normalize_attempt(attempt, position + 1)
                     for position, attempt in enumerate(attempts)],
    }
    if 'outcome' in value:
        outcome = value['outcome']
        require(isinstance(outcome, dict)
                and outcome.get('label') in OUTCOME_LABELS, 'trace_outcome')
        normalized['outcome'] = outcome
    normalized['traceId'] = trace_id(normalized)
    return normalized


def trace_id(trace):
    """Content identity of a trace, independent of the stored traceId field."""
    body = {key: value for key, value in trace.items() if key != 'traceId'}
    return lifecycle.digest(lifecycle.canonical(body))


def trace_digest(trace):
    return trace_id(trace)


def evidence_gaps(trace):
    """Named gaps a reviewer or detector must see instead of a silent zero."""
    gaps = []
    coverage = trace.get('coverage') or {}
    if coverage.get('truncated'):
        gaps.append({'kind': 'coverage_truncated',
                     'detail': 'input snapshot was truncated'})
    for source in coverage.get('sources') or []:
        missing = source.get('missing') or []
        if missing:
            gaps.append({'kind': 'source_missing', 'source': source.get('kind'),
                         'detail': missing})
    for attempt in trace.get('attempts') or []:
        for step in attempt.get('steps') or []:
            for field in step.get('missing') or []:
                gaps.append({'kind': 'field_missing', 'attemptId': attempt['attemptId'],
                             'seq': step.get('seq'), 'field': field})
        human = attempt.get('humanInterventions')
        if isinstance(human, dict) and human.get('count') is None:
            gaps.append({'kind': 'human_intervention_unknown',
                         'attemptId': attempt['attemptId']})
    return gaps
