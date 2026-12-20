"""Entry adapters: bind ``supervised_wait.supervise`` to the repo's real wait primitives.

Issue #338 scope item 1-2: choose the entry per target kind and reuse what exists -
no new wait protocol. Everything here is offline-testable: ``call`` is an injected
``call(argv, timeout_seconds) -> receipt`` transport (a ``subprocess``-shaped
``(returncode, stdout)`` pair or a raising callable), never a live CLI.

Target kinds and their entries:

* ``dispatch`` (a supervised Dispatch / Run mailbox):
  - wait: ``orchestration check --wait --types <types> --timeout-ms <ms> --json``
    classified by :mod:`wait_for_events` (keepalive filtered, timeout/empty/
    transport distinguished, elapsed-window timeout inference preserved).
  - observe: bounded ``orchestration inbox`` read; the engine's dedup makes the
    read incremental in effect. Cursor is an opaque adapter token (the set of
    delivered message ids), so a runtime without a native inbox cursor still
    gets correct cumulative semantics.
  - receipt check: ``orchestration request-show`` reconciliation for sent
    messages (state ``completed`` + method ``orchestration.send``), the same
    shape ``operator_monitor.deliver`` verifies.

* ``terminal`` (a normal pane):
  - wait: ``terminal wait --for tui-idle`` via :mod:`terminal_idle_wait`, and
    only after :mod:`wait_pane`-style turn evidence binds the wait to a
    ``turn_started`` receipt on the same ``ptyId``/``incarnationId``. Without
    verifiable turn evidence the wait entry reports ``unsupported`` - tui-idle
    alone is a scheduling hint, never completion (I1/I2).
  - observe: ``terminal show`` for identity (handle/incarnationId/worktreeId/
    connected/orphaned) plus ``terminal read --cursor`` for incremental output;
    a rejected cursor raises :class:`supervised_wait.CursorInvalid` so the
    engine re-baselines once instead of trusting a stale offset.

Degradation is explicit, never silent: an unsupported wait entry makes the
engine record ``degraded_reason`` and continue on bounded observes; a terminal
whose identity cannot be produced yields ``unverifiable``/``identity_changed``
from the engine, never a settlement.
"""

from __future__ import annotations

import json
import time

import progress_watch as watch
import supervised_wait as sw
import terminal_idle_wait as tiw
import wait_for_events as wfe
import wait_pane as wp

DEFAULT_WAIT_TYPES = wfe.DEFAULT_TYPES
MAX_WAIT_MS = tiw.MAX_NATIVE_WAIT_MS
INBOX_LIMIT = 200
READ_LIMIT = 4000


class AdapterError(sw.TransportError):
    """A receipt the adapter cannot decode; transport-class, never a settlement."""


def _call_result(call, argv, timeout):
    """Normalise the injected transport to (returncode, stdout_text)."""
    reply = call(list(argv), timeout)
    if isinstance(reply, tuple) and len(reply) == 2:
        return reply[0], reply[1]
    return getattr(reply, 'returncode', 0), getattr(reply, 'stdout', '')


def _envelope(payload):
    """The CLI's {ok,result,_meta} envelope -> result body, or raise."""
    if not isinstance(payload, dict) or payload.get('ok') is not True:
        raise AdapterError('receipt_not_ok')
    result = payload.get('result')
    if not isinstance(result, dict):
        raise AdapterError('receipt_result_missing')
    return result


def _json_payload(stdout):
    try:
        return json.loads(stdout)
    except (ValueError, UnicodeError):
        raise AdapterError('receipt_invalid_json') from None


# --- supervised Dispatch (Run mailbox) ------------------------------------


def dispatch_observe(call, *, run, inbox_limit=INBOX_LIMIT, timeout=12):
    """Bounded inbox read -> observation. Cursor is the delivered-id token."""
    delivered = set()

    def observe(cursor):
        token = set(json.loads(cursor)) if isinstance(cursor, str) and cursor else set()
        delivered.clear()
        delivered.update(token)
        argv = ['orchestration', 'inbox', '--terminal', 'run:' + run,
                '--limit', str(inbox_limit), '--json']
        code, out = _call_result(call, argv, timeout)
        payload = _json_payload(out)
        result = _envelope(payload)
        rows = result.get('messages')
        if not isinstance(rows, list):
            raise AdapterError('inbox_messages_missing')
        events = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            if row.get('run_id') not in (None, run):
                continue
            if row.get('to_handle') not in (None, 'run:' + run):
                continue
            events.append(row)
        for row in events:
            key = sw.event_key(row)
            delivered.add(key)
        return {'events': events,
                'cursor': json.dumps(sorted(delivered)),
                'identity': None,
                'cost': {'queries': 1, 'bytes': len(out)}}

    return observe


def dispatch_wait(call, *, run=None, terminal=None, types=DEFAULT_WAIT_TYPES,
                  timeout=12):
    """One bounded ``check --wait`` classified by wait_for_events."""

    def wait(budget_s):
        timeout_ms = max(1, min(int(budget_s * 1000), MAX_WAIT_MS))
        argv = ['orchestration', 'check', '--wait', '--types', types,
                '--timeout-ms', str(timeout_ms), '--json']
        if terminal:
            argv += ['--terminal', terminal]
        if run:
            argv += ['--run', run]
        started = time.monotonic()
        code, out = _call_result(call, argv, timeout + timeout_ms / 1000 + 15)
        elapsed_ms = (time.monotonic() - started) * 1000
        status, payload = wfe.classify(code, out, elapsed_ms=elapsed_ms,
                                     timeout_ms=timeout_ms)
        cost = {'queries': 1, 'bytes': len(out)}
        if status == wfe.MESSAGES:
            return {'kind': 'events', 'events': wfe.rows_of(payload),
                    'cost': cost}
        if status in (wfe.TIMEOUT, wfe.EMPTY):
            return {'kind': 'timeout', 'cost': cost}
        raise sw.TransportError('check_wait_failed')

    return wait


def dispatch_receipt(call, *, request_id, run, timeout=12):
    """Receipt reconciliation for a sent message (never a business verdict)."""
    argv = ['orchestration', 'request-show', '--request', request_id, '--json']
    code, out = _call_result(call, argv, timeout)
    payload = _json_payload(out)
    result = _envelope(payload)
    return {'requestId': result.get('requestId'),
            'state': result.get('state'),
            'method': result.get('method'),
            'receipt': result.get('receipt')}


def build_dispatch_waiter(call, *, run, types=DEFAULT_WAIT_TYPES,
                          inbox_limit=INBOX_LIMIT, timeout=12):
    """supervise() kwargs for a supervised Dispatch mailbox wait."""
    return {'observe': dispatch_observe(call, run=run,
                                      inbox_limit=inbox_limit, timeout=timeout),
            'wait': dispatch_wait(call, run=run, types=types, timeout=timeout),
            'expected_identity': None,
            'meta': {'kind': 'dispatch', 'run': run, 'wait_types': types}}


# --- normal terminal (pane) -----------------------------------------------


def _terminal_show(call, terminal, timeout):
    argv = ['terminal', 'show', '--terminal', terminal, '--json']
    code, out = _call_result(call, argv, timeout)
    if code != 0:
        raise AdapterError('terminal_show_failed')
    result = _envelope(_json_payload(out))
    shown = result.get('terminal')
    if not isinstance(shown, dict):
        raise AdapterError('terminal_missing')
    return shown


def _turn_bound(call, terminal, turn_evidence, timeout):
    """wait_pane phase A: the wait is allowed only for a proven turn boundary."""
    try:
        with open(turn_evidence, 'r', encoding='utf-8') as stream:
            text = stream.read()
    except OSError:
        raise wp.Unverifiable('turn_evidence_unreadable') from None
    request_id, incarnation, names_pane = wp.prompt_receipt(wp.parse(text), terminal)
    shown = _terminal_show(call, terminal, timeout)
    pty, live_incarnation = wp.terminal_identity(
        {'result': {'terminal': shown}}, terminal)
    if not wp.incarnation_matches(incarnation, pty, live_incarnation):
        raise wp.Unverifiable('turn_evidence_incarnation_mismatch')
    if not names_pane and incarnation == live_incarnation:
        raise wp.Unverifiable('turn_evidence_unbound')
    return request_id


def terminal_observe(call, *, terminal, read_limit=READ_LIMIT, timeout=12):
    """terminal show (identity) + terminal read --cursor (incremental output)."""

    def observe(cursor):
        shown = _terminal_show(call, terminal, timeout)
        # Fail closed: a show receipt that cannot name the pane's process
        # identity yields no identity mapping, which the engine reports as
        # 'unverifiable' rather than adopting a partial fingerprint.
        identity = {key: shown.get(key) for key in
                    ('handle', 'incarnationId', 'worktreeId', 'connected',
                     'orphaned')}
        if not all(identity.get(key) for key in
                   ('handle', 'incarnationId', 'worktreeId')):
            identity = None
        offset = int(cursor) if isinstance(cursor, str) and cursor.isdigit() else 0
        argv = ['terminal', 'read', '--terminal', terminal,
                '--cursor', str(offset), '--limit', str(read_limit), '--json']
        code, out = _call_result(call, argv, timeout)
        payload = _json_payload(out)
        if payload.get('ok') is not True:
            error = payload.get('error') or {}
            if error.get('code') == 'invalid_argument' and 'cursor' in str(
                    error.get('message', '')):
                raise sw.CursorInvalid()
            raise AdapterError('read_failed')
        result = _envelope(payload)
        read = result.get('terminal')
        if not isinstance(read, dict) or not isinstance(read.get('tail'), list):
            raise AdapterError('read_result_missing')
        latest = read.get('latestCursor')
        if isinstance(latest, str) and latest.isdigit() and offset > int(latest):
            # Out-of-range cursor: the runtime would clamp back to `latest`
            # and return an empty page, hiding the reset. Re-baseline instead.
            raise sw.CursorInvalid()
        tail = read['tail']
        next_cursor = read.get('nextCursor')
        if isinstance(next_cursor, str) and next_cursor.isdigit():
            start = max(0, int(next_cursor) - len(tail))
            token = next_cursor
        else:
            start = offset
            # nextCursor null means no cursor space exists; never fabricate a
            # string cursor (e.g. 'None') from it.
            token = cursor if isinstance(cursor, str) and cursor.isdigit() else None
        events = []
        for index, line in enumerate(tail):
            events.append({'id': f'{terminal}:line:{start + index}',
                           'kind': 'terminal_output', 'terminal': terminal,
                           'text': str(line)})
        return {'events': events, 'cursor': token, 'identity': identity,
                'cost': {'queries': 2, 'bytes': len(out) + len(json.dumps(shown))}}

    return observe


def terminal_wait(call, *, terminal, turn_evidence, runtime='local', timeout=12):
    """Bounded tui-idle wait gated on proven turn evidence (wait_pane phase A).

    The evidence is verified once, lazily, on the first call; an unverifiable
    binding reports ``unsupported`` so the engine degrades to bounded observes
    instead of treating an unbound idle screen as a turn boundary.
    """
    state = {'verified': False, 'request_id': None}

    def wait(budget_s):
        if not state['verified']:
            try:
                state['request_id'] = _turn_bound(call, terminal,
                                                turn_evidence, timeout)
            except wp.Unverifiable:
                return {'kind': 'unsupported'}
            state['verified'] = True
        wait_ms = max(1, min(int(budget_s * 1000), MAX_WAIT_MS))
        argv = tiw.idle_wait_args(terminal, wait_ms)
        code, out = _call_result(call, argv,
                                 tiw.min_rpc_timeout_seconds(wait_ms))
        try:
            result = tiw.decode_idle_wait(out, code, runtime, terminal)
        except watch.StopObservation:
            raise sw.TransportError('idle_wait_undecodable') from None
        if result.state == 'ready':
            return {'kind': 'events'}
        if result.state == 'interaction_required':
            return {'kind': 'interaction', 'reason': result.reason}
        return {'kind': 'timeout'}

    return wait


def build_terminal_waiter(call, *, terminal, turn_evidence=None, runtime='local',
                          timeout=12):
    """supervise() kwargs for a normal terminal/pane wait.

    Without ``turn_evidence`` there is no honest event entry for a bare pane:
    ``wait`` is None and the engine records ``no_event_entry`` while bounded
    observes (show + cursor read) continue.
    """
    observe = terminal_observe(call, terminal=terminal, timeout=timeout)
    wait = (terminal_wait(call, terminal=terminal, runtime=runtime,
                          turn_evidence=turn_evidence, timeout=timeout)
            if turn_evidence else None)
    return {'observe': observe, 'wait': wait,
            'expected_identity': sw.IDENTITY_FROM_FIRST_OBSERVATION,
            'meta': {'kind': 'terminal', 'terminal': terminal,
                     'turn_evidence': bool(turn_evidence)}}
