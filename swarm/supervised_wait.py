"""Event-first supervised waiting with bounded-poll degradation and cost accounting.

Why: a supervisor that sleeps a fixed interval and re-reads everything pays a full
inventory per tick whether or not anything changed, and a supervisor that blocks on a
notification it cannot trust pays in missed events. This module is the offline-testable
core of issue #338: one loop that prefers a blocking event entry, falls back to bounded
queries with a named reason, and keeps the supervisor's own cost separate from the time
the supervised task is allowed to run.

The contract, aligned with docs/design/pane-handoff-wait.md invariants I1-I7:

* A wake is never a receipt (I1). ``decide`` is the caller's verified-settlement
  predicate over a fresh observation; idle, timeout, lost contact and transport
  failure never settle anything by themselves.
* Events may only shorten a wait, never define it (I3/I4). Every blocking call is
  capped by ``wait_slice_s`` (repo policy: one call <= 300 s), by the caller's
  deadline, and the gap between two observes is bounded by ``max_observe_gap_s``
  (default ``min(wait_slice_s, deadline_s)``; an explicit value above the deadline
  is rejected, because a gap wider than the response deadline is not a bound).
* Capability absence fails closed to bounded polling, not to sleep-and-look (I6):
  ``strategy='event'`` with no ``wait`` callable, a ``Wake.kind == 'unsupported'``,
  or a ``wait`` entry that keeps failing degrades to the poll cadence and records
  ``degraded_reason``.
* Cursor-based observation is cumulative: events are delivered once by dedup key, so
  a lost notification or a dropped wake is recovered by the next observe, never by
  replaying side effects. ``CursorInvalid`` triggers one full re-baseline; repeated
  invalidation degrades to full observes.
* Terminal/process identity is checked before any event is handled: a changed
  ``identity`` mapping ends the wait as ``identity_changed`` and a missing one as
  ``unverifiable`` - both are evidence for re-fencing, never proof of completion,
  death, or redispatch. Wake-carried events are buffered and delivered only after
  the next observation passes the identity check, so a replaced terminal cannot
  inject handled events.
* Ordering is preserved: events are handled in delivery order, dedup keeps the first
  occurrence, and heartbeats are ordinary events - only ``decide`` settles.

Cost accounting keeps supervisor cost and supervised-task time in separate columns
(issue #338 acceptance): ``wait_blocked_ms`` is time spent inside blocking waits
(overlaps task execution) and ``wakeups`` counts each blocking-call return (each is
one supervisor wake / potential model turn); ``observe_active_ms`` plus the wait
call's own reported ``cost`` are the supervisor's query cost. Query/byte/token
figures stay ``None`` (unknown) when any contributing call did not report them -
never silently zero. ``event_to_handled`` latencies are recorded only when the
event's ``at``/``clockSource`` is comparable to the injected clock.

Everything here is standard library and offline: ``observe``, ``wait``, ``decide``,
``handle``, ``clock`` and ``sleep`` are injected, so the same loop replays scripted
event streams in tests (see supervised_wait_replay.py) without a live runtime.
"""

from __future__ import annotations

import hashlib
import json

SCHEMA_VERSION = 2

STRATEGIES = frozenset({'event', 'poll'})

# Wake kinds the engine understands. Anything else is treated as a bounded
# re-observe (a wake is a hint, never a settlement).
WAKE_KINDS = frozenset({'events', 'timeout', 'interaction', 'lost', 'unsupported', 'closed'})

# Settlement vocabulary is the caller's; these are the only outcomes the engine
# itself can return. 'deadline' and 'unverifiable' are explicitly NOT completions.
OUTCOMES = frozenset({'settled', 'deadline', 'identity_changed', 'unverifiable'})

MAX_CONSECUTIVE_TRANSPORT_ERRORS = 3
MAX_CONSECUTIVE_CURSOR_RESETS = 3

# ``expected_identity`` sentinel: the first observation that yields an identity
# mapping becomes the baseline; every later observation must match it exactly.
# Used by entry adapters whose identity is discovered, not configured (a pane's
# handle/incarnationId/worktreeId read fresh from ``terminal show``).
IDENTITY_FROM_FIRST_OBSERVATION = 'first_observation'


class CursorInvalid(Exception):
    """The observer rejected the supplied cursor; the engine re-baselines once."""


class TransportError(Exception):
    """A query or wait call failed at the transport layer; bounded retry applies."""


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'),
                      ensure_ascii=False, default=str)


def event_key(event):
    """Stable dedup key: an explicit id wins; otherwise the canonical digest.

    Two deliveries of the same logical event must collapse to one ``handle`` call
    even when the transport repeats the row (duplicate delivery is a normal
    mailbox property, not an error).
    """
    if isinstance(event, dict):
        for field in ('id', 'message_id', 'request_id', 'event_id'):
            value = event.get(field)
            if isinstance(value, str) and value:
                return field + ':' + value
    return 'digest:' + hashlib.sha256(_canonical(event).encode()).hexdigest()


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _nonneg_int(value):
    return type(value) is int and value >= 0


class _Counter:
    """A sum that is None (unknown) once any contributor fails to report."""

    def __init__(self):
        self.total = 0
        self.unknown = False

    def add(self, value):
        if _nonneg_int(value):
            if not self.unknown:
                self.total += value
        else:
            self.unknown = True

    def value(self):
        return None if self.unknown else self.total


class Ledger:
    """Supervisor-side cost counters. Absent evidence stays None, never zero."""

    def __init__(self, clock_source):
        self.clock_source = clock_source
        self.waits = 0
        self.wakeups = 0
        self.wait_timeouts = 0
        self.wait_blocked_ms = 0.0
        self.wait_queries = _Counter()
        self.wait_bytes = _Counter()
        self.interactions = 0
        self.lost_wakes = 0
        self.observes = 0
        self.cursor_resets = 0
        self.reconnects = 0
        self.degraded_windows = 0
        self.duplicates_suppressed = 0
        self.transport_errors = 0
        self.observe_queries = _Counter()
        self.observe_bytes = _Counter()
        self.observe_active_ms = 0.0
        self.tokens = 0
        self.tokens_unknown = False
        self.event_to_handled_ms = []
        self.event_to_handled_unknown = 0
        self._seen = set()

    def tokens_total(self):
        return None if self.tokens_unknown else self.tokens

    def latency_summary(self):
        known = self.event_to_handled_ms
        return {'known_count': len(known),
                'unknown_count': self.event_to_handled_unknown,
                'max_ms': max(known) if known else None,
                'mean_ms': (sum(known) / len(known)) if known else None}

    def as_dict(self):
        return {'waits': self.waits, 'wakeups': self.wakeups,
                'wait_timeouts': self.wait_timeouts,
                'wait_blocked_ms': round(self.wait_blocked_ms, 3),
                'wait_queries': self.wait_queries.value(),
                'wait_queries_unknown': self.wait_queries.unknown,
                'wait_bytes': self.wait_bytes.value(),
                'wait_bytes_unknown': self.wait_bytes.unknown,
                'interactions': self.interactions, 'lost_wakes': self.lost_wakes,
                'observes': self.observes, 'cursor_resets': self.cursor_resets,
                'reconnects': self.reconnects, 'degraded_windows': self.degraded_windows,
                'duplicates_suppressed': self.duplicates_suppressed,
                'transport_errors': self.transport_errors,
                'observe_queries': self.observe_queries.value(),
                'observe_queries_unknown': self.observe_queries.unknown,
                'observe_bytes': self.observe_bytes.value(),
                'observe_bytes_unknown': self.observe_bytes.unknown,
                'observe_active_ms': round(self.observe_active_ms, 3),
                'tokens': self.tokens_total(), 'tokens_unknown': self.tokens_unknown,
                'event_to_handled': self.latency_summary()}


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _cost_of(source):
    return _mapping(_mapping(source).get('cost'))


def supervise(*, strategy, observe, decide, deadline_s, clock, sleep,
              wait=None, handle=None, expected_identity=None,
              clock_source='local', poll_interval_s=1.0, wait_slice_s=300.0,
              max_observe_gap_s=None,
              max_transport_errors=MAX_CONSECUTIVE_TRANSPORT_ERRORS,
              max_cursor_resets=MAX_CONSECUTIVE_CURSOR_RESETS):
    """Run one supervised wait and return the report dict.

    ``observe(cursor)`` returns a mapping with optional keys:
      ``events`` (list of event mappings, delivered in order),
      ``cursor`` (opaque next cursor; cumulative reads only),
      ``identity`` (mapping compared to ``expected_identity`` when given; the
      sentinel ``'first_observation'`` adopts the first reported identity as the
      baseline and fails closed on any later difference),
      ``cost`` (``queries``/``bytes``/``tokens``/``active_ms``; absent stays unknown).
    It may raise :class:`CursorInvalid` or :class:`TransportError`.

    ``wait(budget_s)`` returns a mapping with ``kind`` in :data:`WAKE_KINDS`,
    optional ``events`` (buffered and delivered only after the next observation
    passes the identity check) and optional ``cost``. It may raise
    :class:`TransportError`.

    ``decide(observation)`` returns a settlement string or None. It is the only
    path to ``settled``; the engine never infers completion from a wake.

    ``handle(event)`` is invoked once per unique event, in order. ``clock`` is a
    callable returning seconds on one monotonic source; ``clock_source`` names it
    so event ``at``/``clockSource`` pairs can be judged comparable.
    """
    if strategy not in STRATEGIES:
        raise ValueError('invalid_strategy')
    if deadline_s <= 0:
        raise ValueError('invalid_deadline')
    if wait_slice_s <= 0 or poll_interval_s <= 0:
        raise ValueError('invalid_intervals')
    if max_observe_gap_s is None:
        max_observe_gap_s = min(wait_slice_s, deadline_s)
    elif max_observe_gap_s <= 0 or max_observe_gap_s > deadline_s:
        # A gap wider than the response deadline is not a bound on anything.
        raise ValueError('observe_gap_exceeds_deadline')
    if strategy == 'event' and wait is None:
        # I6: no event entry -> bounded polling with a named degrade reason,
        # never an unbounded sleep.
        effective = 'poll'
        degraded_reason = 'no_event_entry'
    else:
        effective = strategy
        degraded_reason = None

    ledger = Ledger(clock_source)
    started = clock()
    deadline = started + deadline_s
    cursor = None
    handled = []
    outcome = None
    settlement = None
    consecutive_transport = 0
    consecutive_wait_errors = 0
    consecutive_cursor_resets = 0
    first_identity = None
    degraded = degraded_reason is not None
    last_observe_at = started
    pending_wake_events = []
    wake_awaiting_progress = False
    handled_at_wake = 0

    def remaining():
        return deadline - clock()

    def absorb_cost(cost, queries_counter, bytes_counter):
        queries_counter.add(cost.get('queries'))
        bytes_counter.add(cost.get('bytes'))
        # 'tokens' absent means the call reported no token figure at all (e.g. a
        # blocking wait, which consumes no model tokens); only an explicit
        # non-numeric value marks the total unknown.
        if 'tokens' in cost:
            tokens = cost['tokens']
            if _number(tokens):
                ledger.tokens += tokens
            else:
                ledger.tokens_unknown = True

    def note_event(event, at):
        key = event_key(event)
        if key in ledger._seen:
            ledger.duplicates_suppressed += 1
            return
        ledger._seen.add(key)
        handled.append(key)
        if handle is not None:
            handle(event)
        stamp = event.get('at') if isinstance(event, dict) else None
        source = event.get('clockSource') if isinstance(event, dict) else None
        if (isinstance(stamp, (int, float)) and not isinstance(stamp, bool)
                and source == clock_source):
            ledger.event_to_handled_ms.append(max(0.0, (at - stamp) * 1000))
        else:
            ledger.event_to_handled_unknown += 1

    def absorb_events(events, at):
        for event in events or ():
            note_event(event, at)

    def flush_wake_events(at):
        """Deliver buffered wake events once identity has been verified."""
        buffered = pending_wake_events[:]
        del pending_wake_events[:]
        absorb_events(buffered, at)

    def observe_once():
        """One observation with bounded cursor-reset and transport accounting."""
        nonlocal cursor, consecutive_transport, consecutive_cursor_resets
        active_start = clock()
        try:
            observation = observe(cursor)
        except CursorInvalid:
            ledger.cursor_resets += 1
            consecutive_cursor_resets += 1
            if cursor is None or consecutive_cursor_resets > max_cursor_resets:
                # A cursor that keeps invalidating, or an invalid "full" read,
                # is a transport-class failure: bounded retry, then degrade.
                raise TransportError('cursor_unstable')
            cursor = None
            try:
                observation = observe(cursor)
            except CursorInvalid:
                raise TransportError('cursor_unstable') from None
        except TransportError:
            raise
        if consecutive_transport:
            # A successful observe after failures is the reconnect evidence.
            ledger.reconnects += 1
        consecutive_transport = 0
        consecutive_cursor_resets = 0
        cost = _cost_of(observation)
        absorb_cost(cost, ledger.observe_queries, ledger.observe_bytes)
        active = cost.get('active_ms')
        ledger.observe_active_ms += active if _number(active) and active >= 0 \
            else max(0.0, (clock() - active_start) * 1000)
        ledger.observes += 1
        new_cursor = _mapping(observation).get('cursor', cursor)
        cursor = new_cursor if new_cursor is not None else cursor
        return _mapping(observation)

    def check_identity(observation):
        """None when verified, else the outcome that must stop the wait.

        Fail-closed: when ``expected_identity`` is configured, an observation
        that cannot produce an identity mapping is 'unverifiable', and any
        difference is 'identity_changed'. Only an exact match continues. The
        ``'first_observation'`` sentinel adopts the first reported mapping as
        the baseline instead of comparing against a configured value.
        """
        nonlocal first_identity
        if expected_identity is None:
            return None
        observed = observation.get('identity')
        if not isinstance(observed, dict):
            return 'unverifiable'
        if expected_identity == IDENTITY_FROM_FIRST_OBSERVATION:
            if first_identity is None:
                first_identity = observed
                return None
            if observed != first_identity:
                return 'identity_changed'
            return None
        if observed != expected_identity:
            return 'identity_changed'
        return None

    def transport_failure(streak):
        """One bounded transport failure on one entry: count, degrade, sleep.

        Observe and wait keep separate streaks: a healthy observe must not
        reset a failing wait entry's streak (and vice versa), or a permanently
        broken wait would never degrade and the loop would poll-spam observes.
        """
        nonlocal degraded, degraded_reason, effective
        ledger.transport_errors += 1
        streak += 1
        if streak >= max_transport_errors:
            degraded = True
            degraded_reason = degraded_reason or 'transport_unstable'
            ledger.degraded_windows += 1
            effective = 'poll'
        sleep(min(poll_interval_s, max(0.0, remaining())))
        return streak

    # First observation is a full baseline: a task that settled before the wait
    # began must settle now, with zero blocking calls.
    while outcome is None:
        try:
            observation = observe_once()
        except TransportError:
            consecutive_transport = transport_failure(consecutive_transport)
            if remaining() <= 0:
                outcome = 'deadline'
            continue
        last_observe_at = clock()
        identity_outcome = check_identity(observation)
        if identity_outcome is not None:
            outcome = identity_outcome
            break
        # Identity verified: buffered wake events and this observation's events
        # are now safe to deliver, in arrival order, deduplicated.
        flush_wake_events(clock())
        absorb_events(observation.get('events'), clock())
        settlement = decide(observation)
        if settlement is not None:
            outcome = 'settled'
            break
        if remaining() <= 0:
            outcome = 'deadline'
            break

        if wake_awaiting_progress:
            progressed = len(handled) > handled_at_wake
            wake_awaiting_progress = False
            if not progressed and effective == 'event':
                # A wake that produced neither a new handled event nor a
                # settlement is not progress. Back off by the poll interval so
                # an entry that returns immediately (an already-idle pane, a
                # replayed mailbox delivery) cannot spin observe->wait at full
                # speed with unbounded wakeups.
                nap = min(poll_interval_s, max_observe_gap_s, remaining())
                if nap > 0:
                    sleep(nap)

        if effective == 'poll':
            nap = min(poll_interval_s, remaining())
            if nap > 0:
                sleep(nap)
            # No deadline verdict here: loop back for one last observe, so a
            # state change between the previous look and the deadline is still
            # seen before 'deadline' is reported.
            continue

        # Event strategy: one bounded blocking call, then re-observe.
        # clock() and deadline_s are seconds; the *1000 below is only for the
        # millisecond ledger fields.
        gap = max(0.0, clock() - last_observe_at)
        budget = min(wait_slice_s, remaining(),
                     max(0.0, max_observe_gap_s - gap))
        if budget <= 0:
            continue
        ledger.waits += 1
        wait_start = clock()
        try:
            wake = wait(budget)
        except TransportError:
            # A failing wait entry degrades to bounded polling like a failing
            # observe: sleep first, never spin on the error. Its streak is
            # separate - observe successes must not reset it.
            consecutive_wait_errors = transport_failure(consecutive_wait_errors)
            if remaining() <= 0:
                outcome = 'deadline'
            continue
        consecutive_wait_errors = 0
        ledger.wakeups += 1
        ledger.wait_blocked_ms += max(0.0, (clock() - wait_start) * 1000)
        wake_awaiting_progress = True
        handled_at_wake = len(handled)
        if consecutive_transport:
            ledger.reconnects += 1
        consecutive_transport = 0
        wake = _mapping(wake)
        kind = wake.get('kind', 'timeout')
        if kind not in WAKE_KINDS:
            kind = 'timeout'
        absorb_cost(_cost_of(wake), ledger.wait_queries, ledger.wait_bytes)
        # Wake events are hints buffered until the next observation verifies
        # identity; they are never handled straight from the wake.
        pending_wake_events.extend(wake.get('events') or ())
        if kind == 'timeout':
            ledger.wait_timeouts += 1
        elif kind == 'interaction':
            ledger.interactions += 1
        elif kind == 'lost':
            ledger.lost_wakes += 1
        elif kind == 'unsupported':
            degraded = True
            degraded_reason = degraded_reason or 'event_entry_declined'
            ledger.degraded_windows += 1
            effective = 'poll'
        elif kind == 'closed':
            ledger.lost_wakes += 1
        # 'events' and every other kind: loop back to the observe, which is
        # cumulative - the wake only decided *when* to look, never *what* is true.
        # A wake that lands exactly on the deadline still gets its final observe:
        # settlement is decided from state, not from the wake kind.

    elapsed_ms = max(0.0, (clock() - started) * 1000)
    report = {
        'schema_version': SCHEMA_VERSION,
        'strategy_requested': strategy,
        'strategy_effective': effective,
        'degraded': degraded,
        'degraded_reason': degraded_reason,
        'outcome': outcome,
        'settlement': settlement,
        'handled_count': len(handled),
        'duplicates_suppressed': ledger.duplicates_suppressed,
        'ledger': ledger.as_dict(),
        'elapsed_ms': round(elapsed_ms, 3),
        'deadline_s': deadline_s,
    }
    return report
