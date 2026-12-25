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
``None`` and is named in the step's ``missing`` list. Where the adapter paired
a result record it also stores ``output_digest`` (content hash of that call's
own output, withheld on failure/truncation/shared output); reads and polls
built on top of it are verifiable, everything else stays ``unknown``.
"""

import json
import re
from datetime import datetime, timezone
from pathlib import Path

import auto_evolve_efficiency as efficiency
import auto_evolve_efficiency_detect as eff_detect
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


PROVIDER_RETRY_PHASE = 'provider_retry_wait'
PROVIDER_RETRY_EVIDENCE = 'explicit_retry_event'
PROVIDER_RETRY_REASONS = efficiency.PROVIDER_RETRY_REASONS


def _normalize_retry_reason(value):
    if not isinstance(value, str):
        return None
    key = value.strip().lower().replace('-', '_').replace(' ', '_')
    return key if key in PROVIDER_RETRY_REASONS else None


def _positive_ms(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value <= 0:
        return None
    return int(value)


def _provider_retry_interval(event):
    """Explicit retry event -> (start_ms, end_ms, detail), else None.

    Requires a recorded retry signal (HTTP 429, a retry/rate-limit/backoff
    reason, or a recorded retry delay) and both interval endpoints: either
    ``started_at`` + ``ended_at`` or ``timestamp``/``started_at`` plus a
    positive ``retry_after_ms``. A lone error timestamp is not a wait
    estimate — when the source records no deterministic interval the event is
    skipped and stays fail-closed rather than becoming guessed wait time.
    """
    if not isinstance(event, dict):
        return None
    status = event.get('status_code', event.get('statusCode'))
    if isinstance(status, str) and status.strip().isdigit():
        status = int(status.strip())
    if isinstance(status, bool) or not isinstance(status, int):
        status = None
    reason = (_normalize_retry_reason(event.get('reason'))
              or _normalize_retry_reason(event.get('retry_reason')))
    retry_after = _positive_ms(
        event['retry_after_ms'] if 'retry_after_ms' in event
        else event.get('retryAfterMs'))
    if status != 429 and reason is None and retry_after is None:
        return None
    start = iso_to_ms(event.get('started_at') or event.get('startedAt')
                      or event.get('timestamp'))
    end = iso_to_ms(event.get('ended_at') or event.get('endedAt')
                    or event.get('resumed_at'))
    if end is None and start is not None and retry_after is not None:
        end = start + retry_after
    if start is None or end is None or end <= start:
        return None
    if reason is None and status == 429:
        reason = 'rate_limit'
    if reason is None and retry_after is not None:
        reason = 'backoff'
    detail = {
        'phase': PROVIDER_RETRY_PHASE,
        'evidence': PROVIDER_RETRY_EVIDENCE,
        'reason': reason,
        'statusCode': status,
        'retryAfterMs': retry_after,
        'durationMs': end - start,
        'sourceLine': event.get('line'),
        'exec': {'start': start, 'end': end, 'clockSource': 'epoch_ms'},
    }
    return start, end, detail


def _provider_retry_step(event, seq):
    parsed = _provider_retry_interval(event)
    if parsed is None:
        return None
    start, _end, detail = parsed
    return {
        'seq': seq, 'at': start, 'kind': 'note',
        'tool': None, 'object': None, 'readScope': None,
        'contentDigest': None, 'writes': None, 'progressDigest': None,
        'tokens': None, 'clockSource': 'epoch_ms', 'missing': [],
        'comparable': False, 'evidenceRef': None, 'detail': detail,
    }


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
    """Digest of the *paired result content* plus its recorded outcome.

    An exit code alone is not progress evidence — two polls that print different
    status but share a verdict are not "unchanged". Without an attributable
    paired result the honest answer is unknown (None), never a guess. A paired
    result whose recorded content is known-empty (a running wait that printed
    nothing yet) *is* attributable: repeated identical empty outcomes are
    unchanged progress, while unpaired/shared/failed/truncated results remain
    unknown."""
    output_digest = call.get('output_digest')
    if output_digest is not None:
        return _digest_of({'output': output_digest,
                           'exitCode': call.get('exit_code'),
                           'ok': call.get('ok')})
    recorded_bytes = call.get('recorded_output_bytes')
    if (isinstance(recorded_bytes, int) and not isinstance(recorded_bytes, bool)
            and call.get('result_line') is not None
            and call.get('output_truncated') is not True
            and not call.get('shared_output')
            and call.get('outcome') in ('ok', 'running')):
        return _digest_of({'output': None, 'outputBytes': recorded_bytes,
                           'exitCode': call.get('exit_code'),
                           'ok': call.get('ok'),
                           'outcome': call.get('outcome')})
    return None


#: Tools whose name alone says "observe someone else's progress". An `exec_other`
#: call only counts as a query when the name or the command says status/check/wait —
#: a repeated identical search or ordinary command with the same output is not polling.
POLL_TOOL_NAMES = frozenset({'wait', 'poll', 'check', 'status', 'await', 'watch',
                             'write_stdin'})
STATUS_QUERY = re.compile(r'\b(?:check|checks|status|poll|wait|watch)\b', re.I)


def _is_query(call):
    kind = call.get('kind')
    if kind == 'orchestration':
        return True
    if kind != 'exec_other':
        return False
    name = (call.get('name') or '').strip().lower()
    if name in POLL_TOOL_NAMES:
        return True
    command = call.get('command')
    return bool(command and STATUS_QUERY.search(command))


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
        'query': _is_query(call),
        'progressBasis': ('recorded_output' if call.get('output_digest')
                          else 'recorded_outcome'),
        'sharedOutput': bool(call.get('shared_output')),
        'writesCovered': writes_covered,
        # Generic observation facts (P0-2): present on every adapter, absent
        # stays None/unknown rather than zero.
        'callId': call.get('call_id'),
        'parentCallId': call.get('parent_call_id'),
        'measurementScope': call.get('measurement_scope') or 'call',
        'recordedOutputBytes': call.get('recorded_output_bytes'),
        'outputTruncated': call.get('output_truncated'),
        'outcome': call.get('outcome') or 'unknown',
        'toolWallMs': call.get('tool_wall_ms'),
        'innerToolWallMs': call.get('inner_tool_wall_ms'),
        'requiresEscalation': bool(call.get('requires_escalation')),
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
    # contentDigest describes read content: only a read-kind call with an
    # attributable paired output earns one; anything else stays unknown.
    content_digest = (call.get('output_digest')
                      if call.get('kind') == 'read' else None)
    step = {
        'seq': seq, 'at': at, 'kind': 'tool',
        'tool': call.get('name') or call.get('kind') or 'unknown',
        'object': ((call.get('read_target') or {}).get('path')
                   if isinstance(call.get('read_target'), dict)
                   else None) or call.get('command') or call.get('poll_object'),
        'readScope': _read_scope(call),
        'contentDigest': content_digest,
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


#: Transcript gaps that can hide a tool call: an unparseable line/record, a
#: transcript whose format version is unknown, a broken parent chain (the
#: record's parent is absent from the file) or truncated rows without a full
#: copy. Turn/metadata/unknown-record-type gaps (open_turn, turn_aborted,
#: missing_workspace_binding, unknown_record_type, ...) leave the recorded tool
#: call stream complete and must not turn every duplicate read into pending.
TOOL_STREAM_GAPS = frozenset({
    'malformed_line', 'malformed_record', 'empty_transcript',
    'unsupported_version', 'broken_parent_link',
    'truncated_without_full_file',
})


def _writes_covered(gaps):
    """Whether the parsed call stream can prove no write was omitted."""
    return not any(isinstance(gap, dict)
                   and gap.get('kind') in TOOL_STREAM_GAPS
                   for gap in gaps)


def _entry_phase(session):
    """Deterministic delivery/development/unknown phase evidence for a session."""
    return eff_detect.session_entry_phase(session)


def session_to_attempt(session, index=1, *, attempt_id=None):
    """One parsed session record → one trace attempt (pre-normalization)."""
    require(isinstance(session, dict), 'session_record_invalid')
    gaps = session.get('gaps') or []
    # Only gaps that can hide a tool call make the write stream unprovable;
    # unrelated metadata/turn gaps keep the observed read/write sequence valid.
    writes_covered = _writes_covered(gaps)
    steps = []
    opened_at = iso_to_ms(session.get('first_at'))
    if opened_at is None:
        stamps = [iso_to_ms(call.get('timestamp'))
                  for call in session.get('tool_calls') or []
                  if iso_to_ms(call.get('timestamp')) is not None]
        opened_at = min(stamps) if stamps else None
    entries = _entry_phase(session)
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
                   'parentThreadId': session.get('parent_thread_id'),
                   'threadSource': session.get('thread_source'),
                   'transcriptSha256': session.get('sha256'),
                   'sessionPhase': entries[0],
                   'entryMarkers': entries[1],
                   'gaps': [gap.get('kind') for gap in gaps if isinstance(gap, dict)]},
    })
    seq = 2
    for turn in session.get('turns') or []:
        steps.append(_turn_step(turn, seq))
        seq += 1
    for event in session.get('provider_retry_waits') or []:
        step = _provider_retry_step(event, seq)
        if step is not None:
            steps.append(step)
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
        entries = _entry_phase(session)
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
                       'parentThreadId': session.get('parent_thread_id'),
                       'threadSource': session.get('thread_source'),
                       'transcriptSha256': session.get('sha256'),
                       'sessionPhase': entries[0],
                       'entryMarkers': entries[1]},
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
        for event in session.get('provider_retry_waits') or []:
            step = _provider_retry_step(event, seq)
            if step is not None:
                steps.append(step)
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
