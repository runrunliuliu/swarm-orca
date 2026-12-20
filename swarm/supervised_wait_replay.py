"""Offline replay: scheduled polling vs event-first waiting (issue #338).

Runs the same scripted event streams through both strategies of
:mod:`supervised_wait` on a virtual clock and emits one JSON report per
scenario: outcomes, handled-event sets, missed/duplicate counts and the
supervisor-cost columns (observes, blocking waits, observe bytes/queries,
wait-blocked vs elapsed time). Same input, same report - no live runtime, no
real Agent, no deployment.

Scenario coverage maps to the issue's acceptance list: fast and slow tasks,
settled-before-wait, a question during execution, necessary heartbeats,
deadline timeout, a lost notification, duplicate delivery, reconnect
recovery, cursor invalidation and a runtime without event notification.

The correctness claim the replay can make is narrow and stated as such: with a
cumulative cursor observer, both strategies must reach the same settlement
with the same handled set and zero missed events; the event strategy must not
cost more observes than polling. ``run_all`` additionally runs the #335
``auto_evolve_efficiency_verify.verify_impact`` contract over the same task
set with a pre-registered primary metric and benefit floor; new recurring
costs are declared unknown, so the verdict stays ``unverified`` by design.
What replay cannot prove - real CLI latency, real cursor semantics, live net
benefit - stays ``unknown`` here.
"""

from __future__ import annotations

import argparse
import json
import sys

import auto_evolve_efficiency_verify as verify
import supervised_wait as sw

CLOCK_SOURCE = 'virtual'

# Pre-registered before/after contract (issue #338 acceptance): the primary
# metric is end-to-end time on the virtual clock, and the offline benefit floor
# is a real improvement, not noise. The verdict itself comes from
# auto_evolve_efficiency_verify.verify_impact - and stays 'unverified' because
# the analysis/review/maintenance costs of this change are honestly unknown.
PRIMARY_POLICY = {'primaryMetric': 'time'}
BENEFIT_FLOOR_MS = 1000.0


class VirtualClock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t

    def advance(self, seconds):
        self.t += max(0.0, seconds)


class ScriptedRuntime:
    """A deterministic observe/wait pair over a timed entry script.

    Entry kinds:
      ``event``    - {at, event:{...}} becomes observable; ``notify`` (default
                     True) also schedules a wake for the event strategy.
      ``settle``   - {at, settlement} sets the settlement hint observed from
                     that time on; ``notify`` defaults True (state became
                     visible, e.g. a worker_done row).
      ``status``   - {at, status} sets the observation status field.
      ``fail``     - {at, count, scope in observe|wait|both} raises
                     TransportError that many times from that time on.
      ``cursor_invalid`` - {at} makes the next cursor-bearing observe raise
                     CursorInvalid once.

    ``observe(cursor)`` is cumulative: it returns every event from index
    ``cursor`` onward, so a lost wake is recovered by the next look - which is
    exactly the property under test.
    """

    def __init__(self, clock, entries, *, identity=None, tokens='verifiable'):
        self.clock = clock
        self.entries = sorted(entries, key=lambda e: e['at'])
        self.next_entry = 0
        self.events = []
        self.settlement_hint = None
        self.status = 'running'
        self.identity = dict(identity or {'handle': 'term-worker-1',
                                          'incarnation': 'inc-1',
                                          'worktree': 'ws-1'})
        self.active_fails = {'observe': 0, 'wait': 0, 'both': 0}
        self.pending_cursor_invalid = []
        self.notify_times = []
        self.tokens_mode = tokens
        self.queries = 0
        self._wake_mark = 0

    def _activate(self):
        now = self.clock()
        while self.next_entry < len(self.entries) \
                and self.entries[self.next_entry]['at'] <= now:
            entry = self.entries[self.next_entry]
            self.next_entry += 1
            kind = entry['kind']
            if kind == 'event':
                event = dict(entry['event'])
                event.setdefault('at', entry['at'])
                event.setdefault('clockSource', CLOCK_SOURCE)
                self.events.append(event)
                if entry.get('notify', True):
                    self.notify_times.append(entry['at'])
            elif kind == 'settle':
                self.settlement_hint = entry['settlement']
                if entry.get('notify', True):
                    self.notify_times.append(entry['at'])
            elif kind == 'status':
                self.status = entry['status']
                if entry.get('notify', True):
                    self.notify_times.append(entry['at'])
            elif kind == 'fail':
                self.active_fails[entry.get('scope', 'both')] += entry.get('count', 1)
            elif kind == 'cursor_invalid':
                self.pending_cursor_invalid.append(entry['at'])
            else:
                raise ValueError('unknown_script_kind:' + str(kind))
        self.notify_times = [t for t in self.notify_times if t > now] \
            + [e['at'] for e in self.entries[self.next_entry:]
               if e['kind'] in ('event', 'settle', 'status')
               and e.get('notify', True) and e['at'] > now]
        self.notify_times = sorted(set(self.notify_times))

    def _fail(self, scope):
        for key in (scope, 'both'):
            if self.active_fails[key] > 0:
                self.active_fails[key] -= 1
                raise sw.TransportError(key)

    def observe(self, cursor):
        self._activate()
        self._fail('observe')
        if cursor is not None and self.pending_cursor_invalid:
            self.pending_cursor_invalid.pop(0)
            raise sw.CursorInvalid()
        start = 0 if cursor is None else int(cursor)
        fresh = self.events[start:]
        self.queries += 1
        cost = {'queries': 1,
                'bytes': sum(len(json.dumps(e, sort_keys=True)) for e in fresh),
                'active_ms': 0.5}
        if self.tokens_mode == 'verifiable':
            cost['tokens'] = 10 * (1 if fresh else 0) + 2
        elif self.tokens_mode == 'mixed':
            cost['tokens'] = None if self.queries % 2 else 10
        observation = {'events': [dict(e) for e in fresh],
                       'cursor': len(self.events),
                       'identity': dict(self.identity),
                       'status': self.status,
                       'settlement_hint': self.settlement_hint,
                       'cost': cost}
        return observation

    def wait(self, budget_s):
        self._activate()
        self._fail('wait')
        now = self.clock()
        horizon = now + budget_s
        upcoming = [t for t in self.notify_times if now < t <= horizon]
        if upcoming:
            target = min(upcoming)
            self.clock.advance(target - now)
            self._activate()
            # Wake payloads are hints: dedup, not authority.
            return {'kind': 'events', 'events': self._wake_events(target)}
        self.clock.advance(horizon - now)
        return {'kind': 'timeout'}

    def _wake_events(self, target):
        fresh = [e for e in self.events[self._wake_mark:]
                 if e.get('at', 0) <= target]
        self._wake_mark = len(self.events)
        return [dict(e) for e in fresh]

    def sleep(self, seconds):
        self.clock.advance(seconds)


def _ev(event_id, at, kind='progress', **extra):
    event = {'id': event_id, 'kind': kind, 'at': at}
    event.update(extra)
    return event


def _entries(*items):
    return list(items)


def event(eid, at, **kw):
    return {'kind': 'event', 'at': at, 'event': _ev(eid, at, **kw)}


def settle(at, settlement='complete', **kw):
    return {'kind': 'settle', 'at': at, 'settlement': settlement, **kw}


def status(at, value, **kw):
    return {'kind': 'status', 'at': at, 'status': value, **kw}


def fail(at, count=1, scope='both', **kw):
    return {'kind': 'fail', 'at': at, 'count': count, 'scope': scope, **kw}


def cursor_invalid(at):
    return {'kind': 'cursor_invalid', 'at': at}


def decide(observation):
    hint = observation.get('settlement_hint')
    return hint if isinstance(hint, str) and hint else None


def run_strategy(entries, *, strategy, deadline_s=600.0, poll_interval_s=5.0,
                 wait_slice_s=60.0, tokens='verifiable', identity=None,
                 wait_unavailable=False, handle_out=None):
    clock = VirtualClock()
    runtime = ScriptedRuntime(clock, entries, identity=identity, tokens=tokens)
    collected = [] if handle_out is None else handle_out
    report = sw.supervise(
        strategy=strategy,
        observe=runtime.observe,
        wait=None if wait_unavailable else runtime.wait,
        decide=decide,
        handle=lambda event: collected.append(sw.event_key(event)),
        expected_identity=runtime.identity,
        deadline_s=deadline_s, clock=clock, sleep=runtime.sleep,
        clock_source=CLOCK_SOURCE,
        poll_interval_s=poll_interval_s, wait_slice_s=wait_slice_s)
    report['handled_keys'] = list(collected)
    report['final_time_s'] = clock()
    return report


def _missed(entries, handled_keys, until_s):
    truth = [e['event'] for e in entries
             if e['kind'] == 'event' and e['at'] <= until_s]
    return [e for e in truth if sw.event_key(e) not in set(handled_keys)]


def compare(name, entries, *, deadline_s=600.0, poll_interval_s=5.0,
            wait_slice_s=60.0, tokens='verifiable', identity=None,
            event_wait_unavailable=False):
    """Run both strategies on one script; return the paired report + invariants."""
    poll = run_strategy(entries, strategy='poll', deadline_s=deadline_s,
                        poll_interval_s=poll_interval_s, tokens=tokens,
                        identity=identity)
    evented = run_strategy(entries, strategy='event', deadline_s=deadline_s,
                           poll_interval_s=poll_interval_s,
                           wait_slice_s=wait_slice_s, tokens=tokens,
                           identity=identity, wait_unavailable=event_wait_unavailable)
    until = max(poll['final_time_s'], evented['final_time_s'])
    missed_poll = _missed(entries, poll['handled_keys'], until)
    missed_event = _missed(entries, evented['handled_keys'], until)
    invariants = {
        'same_outcome': poll['outcome'] == evented['outcome'],
        'same_settlement': poll['settlement'] == evented['settlement'],
        'same_handled_set': set(poll['handled_keys']) == set(evented['handled_keys']),
        'no_missed_poll': not missed_poll,
        'no_missed_event': not missed_event,
        'event_not_pricier': evented['ledger']['observes'] <= poll['ledger']['observes'],
    }
    return {'scenario': name, 'entries': len(entries),
            'poll': poll, 'event': evented,
            'missed': {'poll': [e.get('id') for e in missed_poll],
                       'event': [e.get('id') for e in missed_event]},
            'invariants': invariants,
            'invariants_hold': all(invariants.values())}


# --- Scenarios (acceptance list, offline) ---------------------------------

def scenario_fast_task():
    return _entries(
        event('ev-start', 1.0),
        event('ev-done', 20.0, kind='worker_done'),
        settle(20.0),
    )


def scenario_slow_task():
    entries = [event('ev-start', 1.0)]
    for i in range(1, 6):
        entries.append(event(f'ev-progress-{i}', 60.0 * i))
    # Heartbeats are ordinary observable events that must be delivered, not
    # settlements.
    for i in range(1, 6):
        entries.append(event(f'hb-{i}', 60.0 * i + 30, kind='heartbeat'))
    entries.append(event('ev-done', 320.0, kind='worker_done'))
    entries.append(settle(320.0))
    return entries


def scenario_settled_before_wait():
    return _entries(
        event('ev-old', 0.5, kind='worker_done'),
        settle(0.0),
    )


def scenario_question_during_execution():
    return _entries(
        event('ev-start', 1.0),
        event('q-1', 30.0, kind='question', subject='need-clarification'),
        settle(30.0, 'question'),
    )


def scenario_necessary_heartbeats():
    entries = [event('ev-start', 1.0)]
    for i in range(1, 7):
        entries.append(event(f'hb-{i}', 20.0 * i, kind='heartbeat'))
    entries.append(event('ev-done', 150.0, kind='worker_done'))
    entries.append(settle(150.0))
    return entries


def scenario_deadline_timeout():
    return _entries(
        event('ev-start', 1.0),
        event('ev-progress', 50.0),
        # No settle: the deadline must produce 'deadline', never 'complete'.
    )


def scenario_lost_notification():
    return _entries(
        event('ev-start', 1.0),
        # notify=False: the event occurs but no wake is scheduled for it.
        {'kind': 'event', 'at': 40.0, 'notify': False,
         'event': _ev('ev-silent', 40.0, kind='worker_done')},
        settle(40.0, notify=False),
    )


def scenario_duplicate_delivery():
    return _entries(
        event('ev-start', 1.0),
        event('ev-done', 30.0, kind='worker_done'),
        # The same logical event delivered a second time (same id), while the
        # task is still running so the duplicate is actually observed.
        {'kind': 'event', 'at': 30.5, 'event': _ev('ev-done', 30.0,
                                                 kind='worker_done')},
        settle(35.0),
    )


def scenario_reconnect_recovery():
    return _entries(
        event('ev-start', 1.0),
        fail(10.0, count=2, scope='both'),
        event('ev-progress', 60.0),
        event('ev-done', 120.0, kind='worker_done'),
        settle(120.0),
    )


def scenario_cursor_invalidation():
    return _entries(
        event('ev-start', 1.0),
        event('ev-progress', 30.0),
        cursor_invalid(35.0),
        event('ev-done', 90.0, kind='worker_done'),
        settle(90.0),
    )


def scenario_unsupported_notifications():
    return _entries(
        event('ev-start', 1.0),
        event('ev-done', 45.0, kind='worker_done'),
        settle(45.0),
    )


SCENARIOS = {
    'fast_task': scenario_fast_task,
    'slow_task': scenario_slow_task,
    'settled_before_wait': scenario_settled_before_wait,
    'question_during_execution': scenario_question_during_execution,
    'necessary_heartbeats': scenario_necessary_heartbeats,
    'deadline_timeout': scenario_deadline_timeout,
    'lost_notification': scenario_lost_notification,
    'duplicate_delivery': scenario_duplicate_delivery,
    'reconnect_recovery': scenario_reconnect_recovery,
    'cursor_invalidation': scenario_cursor_invalidation,
    'unsupported_notifications': scenario_unsupported_notifications,
}


def _side_rows(report, key):
    """One verify_impact task row per scenario for strategy ``key``.

    Metric mapping is stated, not implied: ``endToEndMs`` is virtual-clock time
    until the outcome (``wait_blocked_ms`` inside it overlaps task execution and
    is never counted as saved supervisor time); ``toolCalls`` counts observes
    plus blocking waits; ``tokens`` is whatever the ledger could prove (None
    stays unknown); ``humanSeconds`` is unmeasured offline and stays None.
    Quality flags assert only what the replay can show - both sides share the
    same ``decide`` oracle, so no correctness regression is observable here;
    real quality evidence is part of the unknown new costs below.
    """
    rows = []
    for scenario in report['scenarios']:
        run = scenario[key]
        ledger = run['ledger']
        rows.append({
            'taskKey': scenario['scenario'],
            'metrics': {
                'endToEndMs': run['final_time_s'] * 1000,
                'tokens': ledger['tokens'],
                'toolCalls': ledger['observes'] + ledger['waits'],
                'humanSeconds': None,
            },
            'metricBasis': {
                'endToEndMs': 'virtual_clock_until_outcome',
                'tokens': 'ledger_reported_or_unknown',
                'toolCalls': 'ledger_observes_plus_waits',
                'humanSeconds': 'unmeasured_offline',
            },
            'quality': {'acceptancePassed': True, 'fixedTestsPassed': True,
                        'firstPass': True, 'reworkCount': 0,
                        'regressionCount': 0},
            'comparable': scenario['invariants_hold'],
        })
    return rows


def verify_impact_report(report):
    """The #335 verification contract applied to this replay's poll-vs-event pair.

    before = scheduled poll, after = event-first. Task sets are identical by
    construction (same scenario keys). New recurring costs are declared
    ``unknown`` - the honest verdict is therefore 'unverified', never a claimed
    net benefit.
    """
    before = {'tasks': _side_rows(report, 'poll'),
              'comparableGroup': 'supervised_wait_replay',
              'basis': 'estimated'}
    after = {'tasks': _side_rows(report, 'event'),
             'comparableGroup': 'supervised_wait_replay',
             'basis': 'estimated'}
    result = verify.verify_impact(
        before, after, policy=PRIMARY_POLICY,
        new_costs={'analysis': 'unknown', 'review': 'unknown',
                   'maintenance': 'unknown'})
    delta = result['deltas']['endToEndMs']
    absolute = delta.get('absolute')
    result['preregistered'] = {
        'primaryMetric': 'time',
        'benefitFloorMs': BENEFIT_FLOOR_MS,
        'floorAssessment': ('not_evaluable' if absolute is None else
                            'met' if absolute <= -BENEFIT_FLOOR_MS else
                            'not_met'),
        'note': ('wait_blocked_ms overlaps supervised-task execution and is '
                 'not counted as saved supervisor time; offline replay proves '
                 'direction and accounting only, never live net benefit.'),
    }
    return result


def run_all(deadline_s=600.0, poll_interval_s=5.0, wait_slice_s=60.0):
    report = {'schema_version': 1, 'clock_source': CLOCK_SOURCE,
              'parameters': {'deadline_s': deadline_s,
                             'poll_interval_s': poll_interval_s,
                             'wait_slice_s': wait_slice_s},
              'scenarios': []}
    for name, builder in SCENARIOS.items():
        entries = builder()
        kwargs = {}
        if name == 'deadline_timeout':
            kwargs['deadline_s'] = 80.0
        if name == 'unsupported_notifications':
            kwargs['event_wait_unavailable'] = True
        if name == 'slow_task':
            kwargs['deadline_s'] = 700.0
            kwargs['wait_slice_s'] = 120.0
        kwargs.setdefault('deadline_s', deadline_s)
        kwargs.setdefault('wait_slice_s', wait_slice_s)
        report['scenarios'].append(
            compare(name, entries, poll_interval_s=poll_interval_s, **kwargs))
    report['all_invariants_hold'] = all(
        s['invariants_hold'] for s in report['scenarios'])
    report['impact_verification'] = verify_impact_report(report)
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--json', action='store_true',
                        help='print the full report (default: one summary line '
                             'per scenario)')
    args = parser.parse_args(argv)
    report = run_all()
    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
        return 0 if report['all_invariants_hold'] else 1
    for scenario in report['scenarios']:
        poll, evented = scenario['poll'], scenario['event']
        print(f"{scenario['scenario']}: outcome={evented['outcome']}"
              f"/{poll['outcome']} settlement={evented['settlement']}"
              f" observes event/poll={evented['ledger']['observes']}/"
              f"{poll['ledger']['observes']} waits={evented['ledger']['waits']}"
              f" invariants={'hold' if scenario['invariants_hold'] else 'FAIL'}")
    print('all_invariants_hold=' + str(report['all_invariants_hold']))
    return 0 if report['all_invariants_hold'] else 1


if __name__ == '__main__':
    sys.exit(main())
