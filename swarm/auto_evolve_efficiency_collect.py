"""Read-only trace collection for AE-16 efficiency analysis (issue #335).

Two approved sources, both read-only and both normalized through the same
:mod:`auto_evolve_trace` contract the ledger collector uses:

* **Parsed session records** — the output of ``session_adapters`` /
  ``session_retrospective`` parsing (``parse_pi``, ``parse_codex_rollout``,
  ``parse_agy``). These carry per-call ``tool_calls`` with timestamps, read
  targets, exit codes and session-level usage — the verifiable time, tool and
  attributable-token fields the issue prioritizes.
* **Retrospective facts** — the ``build_facts`` JSON. Its public session rows
  keep turns, usage and tool-kind counts but drop per-call detail, so this
  path yields a *coarser* trace: turn intervals and session token totals are
  real, per-call read/poll evidence is absent and stays ``unknown``.

Nothing here invents a value: a field the source does not record stays
``None`` and is named in the step's ``missing`` list. Content digests of read
output and progress digests beyond the recorded call outcome are not stored
by the sources, so duplicate-read and polling candidates built from these
traces land in ``pending_verification`` — the honest answer, not a fixture.
"""

import json
from datetime import datetime, timezone
from pathlib import Path

import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace

COLLECTOR_VERSION = 'efficiency-collect/1'


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def iso_to_ms(value):
    """ISO-8601 → epoch ms; None/unparseable → None (never a guess)."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith('Z'):
        text = text[:-1] + '+00:00'
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return int(moment.timestamp() * 1000)


def _digest_of(value):
    return lifecycle.digest(lifecycle.canonical(value))


def _call_seconds(call):
    """Paired-result duration when both timestamps exist and order holds."""
    start = iso_to_ms(call.get('timestamp'))
    end = iso_to_ms(call.get('result_at'))
    if start is None or end is None or end < start:
        return None
    return end - start


def _read_scope(call):
    target = call.get('read_target')
    if not isinstance(target, dict) or not target.get('path'):
        return None
    start, end = target.get('start'), target.get('end')
    if isinstance(start, int) and isinstance(end, int):
        selector = '%d-%d' % (start, end)
    elif isinstance(start, int):
        selector = '%d-' % start
    else:
        selector = 'all'
    return {'kind': 'file', 'path': str(target['path']),
            'selector': selector}


def _progress_digest(call):
    """Digest of the *recorded outcome* only — the strongest progress signal
    the session stores. Absent a paired result there is no digest."""
    if call.get('result_at') is None and call.get('exit_code') is None \
            and call.get('ok') is None:
        return None
    return _digest_of({'exitCode': call.get('exit_code'),
                       'ok': call.get('ok')})


def _missing(step):
    missing = []
    for field, value in (('at', step.get('at')),
                         ('contentDigest', step.get('contentDigest')),
                         ('progressDigest', step.get('progressDigest')),
                         ('readScope', step.get('readScope'))):
        if value is None:
            missing.append(field)
    return missing


def _tool_step(call, writes_covered, seq):
    at = iso_to_ms(call.get('timestamp'))
    duration = _call_seconds(call)
    detail = {
        'canonicalKind': call.get('kind'),
        'name': call.get('name'),
        'command': call.get('command'),
        'exitCode': call.get('exit_code'),
        'ok': call.get('ok'),
        'line': call.get('line'),
        'callIndex': call.get('index'),
        'testScope': call.get('test_scope'),
        'searchTerms': call.get('search_terms') or [],
        'query': call.get('kind') in ('orchestration', 'exec_other', 'search'),
        'progressBasis': 'recorded_outcome',
        'writesCovered': writes_covered,
    }
    read_target = call.get('read_target')
    if isinstance(read_target, dict):
        detail['readStart'] = read_target.get('start')
        detail['readEnd'] = read_target.get('end')
    if duration is not None:
        detail['durationMs'] = duration
        if at is not None and iso_to_ms(call.get('result_at')) is not None:
            detail['exec'] = {'start': at,
                              'end': iso_to_ms(call.get('result_at')),
                              'clockSource': 'epoch_ms'}
    step = {
        'seq': seq, 'at': at, 'kind': 'tool',
        'tool': call.get('name') or call.get('kind') or 'unknown',
        'object': (call.get('read_target') or {}).get('path')
                  if isinstance(call.get('read_target'), dict)
                  else call.get('command'),
        'readScope': _read_scope(call),
        'contentDigest': None,
        'writes': {'covered': writes_covered, 'records': None},
        'progressDigest': _progress_digest(call),
        'tokens': None,
        'clockSource': 'epoch_ms' if at is not None else 'unknown',
        'missing': [],
        'comparable': False,
        'evidenceRef': None,
        'detail': detail,
    }
    step['missing'] = _missing(step)
    return step


def _turn_step(turn, seq):
    """A measured turn interval; turns are evidence of elapsed/execution
    time, not tool calls."""
    start = iso_to_ms(turn.get('started_at'))
    end = iso_to_ms(turn.get('ended_at'))
    duration_ms = None
    if isinstance(turn.get('duration_s'), (int, float)):
        duration_ms = int(turn['duration_s'] * 1000)
    elif start is not None and end is not None and end >= start:
        duration_ms = end - start
    detail = {'phase': 'turn', 'turnIndex': turn.get('index'),
              'durationMs': duration_ms}
    if start is not None and end is not None and end >= start:
        detail['exec'] = {'start': start, 'end': end,
                          'clockSource': 'epoch_ms'}
    step = {
        'seq': seq, 'at': start, 'kind': 'note', 'tool': None, 'object': None,
        'readScope': None, 'contentDigest': None, 'writes': None,
        'progressDigest': None, 'tokens': None,
        'clockSource': 'epoch_ms' if start is not None else 'unknown',
        'missing': ['at'] if start is None else [],
        'comparable': False, 'evidenceRef': None, 'detail': detail,
    }
    return step


def _usage_step(session, seq):
    usage = session.get('usage') or {}
    known = usage.get('known') is True
    value = usage.get('total_tokens') if known else None
    detail = {'phase': 'usage', 'tokenScope': 'session',
              'counterSemantics': usage.get('counter_semantics'),
              'costKnown': usage.get('cost_known'),
              'fields': {key: usage.get(key) for key in
                         ('total_tokens', 'input', 'cached_input', 'output',
                          'reasoning')}}
    step = {
        'seq': seq, 'at': iso_to_ms(session.get('last_at')), 'kind': 'note',
        'tool': None, 'object': None, 'readScope': None, 'contentDigest': None,
        'writes': None, 'progressDigest': None,
        'tokens': {'value': value,
                   'attribution': 'recorded' if known else 'unrecorded'},
        'clockSource': 'epoch_ms'
        if iso_to_ms(session.get('last_at')) is not None else 'unknown',
        'missing': ['at'] if iso_to_ms(session.get('last_at')) is None else [],
        'comparable': False, 'evidenceRef': None, 'detail': detail,
    }
    return step


def session_to_attempt(session, index=1, *, attempt_id=None):
    """One parsed session record → one trace attempt (pre-normalization)."""
    require(isinstance(session, dict), 'session_record_invalid')
    gaps = session.get('gaps') or []
    # A transcript with recorded gaps cannot prove the write stream was
    # complete, so read-repeat candidates built from it stay unverified.
    writes_covered = not gaps
    steps = []
    opened_at = iso_to_ms(session.get('first_at'))
    if opened_at is None:
        stamps = [iso_to_ms(call.get('timestamp'))
                  for call in session.get('tool_calls') or []
                  if iso_to_ms(call.get('timestamp')) is not None]
        opened_at = min(stamps) if stamps else None
    steps.append({
        'seq': 1, 'at': opened_at, 'kind': 'attempt-opened',
        'tool': None, 'object': None, 'readScope': None,
        'contentDigest': None, 'writes': None, 'progressDigest': None,
        'tokens': None,
        'clockSource': 'epoch_ms' if opened_at is not None else 'unknown',
        'missing': ['at'] if opened_at is None else [],
        'comparable': False, 'evidenceRef': None,
        'detail': {'phase': 'session_open', 'agent': session.get('agent'),
                   'contract': session.get('contract'),
                   'sessionId': session.get('session_id'),
                   'transcriptSha256': session.get('sha256'),
                   'gaps': [gap.get('kind') for gap in gaps if isinstance(gap, dict)]},
    })
    seq = 2
    for turn in session.get('turns') or []:
        steps.append(_turn_step(turn, seq))
        seq += 1
    for call in session.get('tool_calls') or []:
        steps.append(_tool_step(call, writes_covered, seq))
        seq += 1
    steps.append(_usage_step(session, seq))
    seq += 1
    attempt = {
        'attemptId': attempt_id or ('sess-%s-%s' % (
            session.get('agent') or 'unknown',
            session.get('session_id') or index)),
        'origin': session.get('agent'),
        'runtimeId': None,
        'baselineSha': None,
        'finalState': None,
        'steps': steps,
        'recovery': [],
        'humanInterventions': {'count': None, 'durationSeconds': None,
                               'source': 'unknown'},
        'evidenceRefs': [session['path']] if session.get('path') else [],
    }
    return attempt


def collect_sessions(sessions, *, task_key, repo=None, issue=None,
                     provider_identity=None, baseline_sha=None,
                     authorization_version=None, outcome=None,
                     extra_task=None, evidence_ref=None):
    """Parsed session records → one normalized trace document.

    ``task_key`` is required: efficiency comparison is per task, and a trace
    without one cannot be deduplicated or baselined. ``outcome`` may carry the
    ledger-proven label when the caller has it; absent, it stays unclassified.
    """
    require(isinstance(task_key, str) and task_key, 'task_key_required')
    sessions = list(sessions or [])
    require(sessions, 'sessions_required')
    task = {'taskKey': task_key, 'repo': repo, 'issue': issue,
            'providerIdentity': provider_identity,
            'baselineSha': baseline_sha,
            'authorizationVersion': authorization_version}
    if extra_task:
        task.update(extra_task)
    attempts = [session_to_attempt(session, index)
                for index, session in enumerate(sessions, 1)]
    stamps = [step['at'] for attempt in attempts for step in attempt['steps']
              if isinstance(step.get('at'), (int, float))]
    document = {
        'schemaVersion': trace.TRACE_SCHEMA_VERSION,
        'task': task,
        'evidenceSource': {
            'kind': 'retrospective',
            'ref': evidence_ref or 'session-records',
            'parserVersion': COLLECTOR_VERSION,
        },
        'clock': {'source': 'epoch_ms'},
        'coverage': {
            'eventCount': sum(len(a['steps']) for a in attempts),
            'attemptCount': len(attempts), 'taskCount': 1,
            'sources': [{'kind': 'retrospective',
                         'ref': evidence_ref or 'session-records',
                         'windowStart': min(stamps) if stamps else None,
                         'windowEnd': max(stamps) if stamps else None,
                         'records': len(sessions), 'truncated': 0,
                         'missing': []}],
            'truncated': False,
        },
        'attempts': attempts,
    }
    normalized = trace.normalize_trace(document)
    normalized['outcome'] = trace.classify_trace(normalized)
    if outcome is not None:
        require(outcome in trace.OUTCOME_LABELS, 'trace_outcome', outcome)
        normalized['outcome'] = {'task': {'label': outcome},
                                 'attempts': normalized['outcome']['attempts']}
    return normalized


def collect_facts(facts, *, task_key=None, evidence_ref=None):
    """A ``build_facts`` JSON document → coarse trace (turns + usage only).

    The public facts rows carry no per-call detail, so this path emits turn
    interval notes and a session usage note per session; read/poll evidence
    is absent by construction and the detectors report it as missing.
    """
    require(isinstance(facts, dict), 'facts_invalid')
    require(facts.get('schema_version') == 1, 'facts_schema_version',
            facts.get('schema_version'))
    key = task_key or ('issue-%s' % facts['issue'] if facts.get('issue')
                       else 'facts-%s' % lifecycle.digest(
                           lifecycle.canonical(facts.get('worktree'))))
    attempts = []
    for index, session in enumerate(facts.get('sessions') or [], 1):
        steps = [{
            'seq': 1, 'at': iso_to_ms(session.get('first_at')),
            'kind': 'attempt-opened', 'tool': None, 'object': None,
            'readScope': None, 'contentDigest': None, 'writes': None,
            'progressDigest': None, 'tokens': None,
            'clockSource': 'epoch_ms'
            if iso_to_ms(session.get('first_at')) is not None else 'unknown',
            'missing': [] if iso_to_ms(session.get('first_at')) is not None
            else ['at'],
            'comparable': False, 'evidenceRef': None,
            'detail': {'phase': 'session_open', 'agent': session.get('agent'),
                       'contract': session.get('contract'),
                       'sessionId': session.get('session_id'),
                       'transcriptSha256': session.get('sha256')},
        }]
        seq = 2
        for turn in session.get('turns') or []:
            start = iso_to_ms(turn.get('started_at'))
            end = iso_to_ms(turn.get('ended_at'))
            duration_ms = None
            if isinstance(turn.get('duration_s'), (int, float)):
                duration_ms = int(turn['duration_s'] * 1000)
            detail = {'phase': 'turn', 'turnIndex': turn.get('index'),
                      'durationMs': duration_ms}
            if start is not None and end is not None and end >= start:
                detail['exec'] = {'start': start, 'end': end,
                                  'clockSource': 'epoch_ms'}
            steps.append({'seq': seq, 'at': start, 'kind': 'note',
                          'tool': None, 'object': None, 'readScope': None,
                          'contentDigest': None, 'writes': None,
                          'progressDigest': None, 'tokens': None,
                          'clockSource': 'epoch_ms' if start is not None
                          else 'unknown',
                          'missing': [] if start is not None else ['at'],
                          'comparable': False, 'evidenceRef': None,
                          'detail': detail})
            seq += 1
        usage = session.get('usage') or {}
        known = usage.get('known') is True
        at = iso_to_ms(session.get('last_at'))
        steps.append({'seq': seq, 'at': at, 'kind': 'note', 'tool': None,
                      'object': None, 'readScope': None, 'contentDigest': None,
                      'writes': None, 'progressDigest': None,
                      'tokens': {'value': usage.get('total_tokens')
                                 if known else None,
                                 'attribution': 'recorded' if known
                                 else 'unrecorded'},
                      'clockSource': 'epoch_ms' if at is not None
                      else 'unknown',
                      'missing': [] if at is not None else ['at'],
                      'comparable': False, 'evidenceRef': None,
                      'detail': {'phase': 'usage', 'tokenScope': 'session',
                                 'counterSemantics': usage.get(
                                     'counter_semantics')}})
        attempts.append({'attemptId': 'facts-%s-%s' % (
            session.get('agent') or 'unknown',
            session.get('session_id') or index),
            'origin': session.get('agent'), 'runtimeId': None,
            'baselineSha': None, 'finalState': None, 'steps': steps,
            'recovery': [],
            'humanInterventions': {'count': None, 'durationSeconds': None,
                                   'source': 'unknown'},
            'evidenceRefs': [session['path']] if session.get('path') else []})
    require(attempts, 'sessions_required')
    return _facts_document(facts, key, attempts, evidence_ref)


def _facts_document(facts, task_key, attempts, evidence_ref):
    stamps = [step['at'] for attempt in attempts for step in attempt['steps']
              if isinstance(step.get('at'), (int, float))]
    task = {'taskKey': task_key, 'issue': facts.get('issue'),
            'repo': facts.get('worktree')}
    document = {
        'schemaVersion': trace.TRACE_SCHEMA_VERSION,
        'task': task,
        'evidenceSource': {'kind': 'retrospective',
                           'ref': evidence_ref or 'retrospective-facts',
                           'parserVersion': COLLECTOR_VERSION},
        'clock': {'source': 'epoch_ms'},
        'coverage': {'eventCount': sum(len(a['steps']) for a in attempts),
                     'attemptCount': len(attempts), 'taskCount': 1,
                     'sources': [{'kind': 'retrospective',
                                  'ref': evidence_ref or 'retrospective-facts',
                                  'windowStart': min(stamps) if stamps else None,
                                  'windowEnd': max(stamps) if stamps else None,
                                  'records': len(attempts), 'truncated': 0,
                                  'missing': []}],
                     'truncated': False},
        'attempts': attempts,
    }
    normalized = trace.normalize_trace(document)
    normalized['outcome'] = trace.classify_trace(normalized)
    return normalized


def load_facts(path):
    """Read a ``build_facts`` JSON file; read-only."""
    return json.loads(Path(path).read_bytes())
