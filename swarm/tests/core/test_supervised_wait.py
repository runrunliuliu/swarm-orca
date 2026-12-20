"""The supervised-wait engine's contract: a wake is never a receipt.

These run injected fakes - no CLI, no runtime - and pin the invariants issue
#338 depends on: settlement only via ``decide`` over a fresh observation,
idle/timeout/lost never settling, dedup by event identity, cursor reset on
invalidation, bounded degradation when no event entry exists, and cost columns
that stay ``unknown`` instead of zero when the evidence is missing.
"""

import unittest

import supervised_wait as sw


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t

    def advance(self, seconds):
        self.t += seconds


class FakeSource:
    """Scripted observe/wait pair. ``observations`` is a list of dicts or
    exceptions consumed in order; ``wakes`` likewise for wait()."""

    def __init__(self, observations, wakes=(), identity=None):
        self.observations = list(observations)
        self.wakes = list(wakes)
        self.identity = identity if identity is not None else {'h': 't1', 'i': 'inc1'}
        self.observe_calls = 0
        self.wait_calls = 0

    def observe(self, cursor):
        self.observe_calls += 1
        item = self.observations.pop(0) if self.observations else {
            'events': [], 'cursor': self.observe_calls, 'identity': self.identity}
        if isinstance(item, Exception):
            raise item
        if 'identity' not in item:
            item['identity'] = self.identity
        return item

    def wait(self, budget):
        self.wait_calls += 1
        item = self.wakes.pop(0) if self.wakes else {'kind': 'timeout'}
        if isinstance(item, Exception):
            raise item
        return item

    def sleep(self, seconds):
        pass


def obs(events=(), cursor=1, settlement_hint=None, identity=None, cost=None):
    out = {'events': list(events), 'cursor': cursor, 'identity': identity,
           'settlement_hint': settlement_hint}
    if cost is not None:
        out['cost'] = cost
    return out


def run(source, *, strategy='event', decide=None, deadline_s=100.0,
        clock=None, sleep=None, wait_unavailable=False, **kwargs):
    clock = clock or Clock()
    return sw.supervise(
        strategy=strategy, observe=source.observe,
        wait=None if (strategy != 'event' or wait_unavailable) else source.wait,
        decide=decide or (lambda o: o.get('settlement_hint')),
        deadline_s=deadline_s, clock=clock,
        sleep=sleep or source.sleep, clock_source='test', **kwargs)


class SupervisedWaitTests(unittest.TestCase):
    def test_settled_before_wait_uses_no_blocking_call(self):
        source = FakeSource([obs(settlement_hint='complete')])
        report = run(source)
        self.assertEqual(report['outcome'], 'settled')
        self.assertEqual(report['settlement'], 'complete')
        self.assertEqual(source.wait_calls, 0)
        self.assertEqual(report['ledger']['waits'], 0)

    def test_deadline_with_advancing_clock(self):
        clock = Clock()
        source = FakeSource([])

        def wait(budget):
            source.wait_calls += 1
            clock.advance(budget)
            return {'kind': 'timeout'}

        report = sw.supervise(
            strategy='event', observe=source.observe, wait=wait,
            decide=lambda o: o.get('settlement_hint'), deadline_s=10.0,
            clock=clock, sleep=lambda s: clock.advance(s), clock_source='test',
            wait_slice_s=4.0)
        self.assertEqual(report['outcome'], 'deadline')
        self.assertIsNone(report['settlement'])
        self.assertGreaterEqual(report['ledger']['wait_timeouts'], 1)

    def test_idle_timeout_and_lost_wake_do_not_settle(self):
        clock = Clock()
        wakes = []

        def wait(budget):
            clock.advance(budget)
            wakes.append('timeout')
            return {'kind': 'lost'}

        source = FakeSource([obs(), obs()])
        report = sw.supervise(
            strategy='event', observe=source.observe, wait=wait,
            decide=lambda o: o.get('settlement_hint'), deadline_s=3.0,
            clock=clock, sleep=lambda s: clock.advance(s), clock_source='test',
            wait_slice_s=1.0)
        self.assertEqual(report['outcome'], 'deadline')
        self.assertGreaterEqual(report['ledger']['lost_wakes'], 1)

    def test_identity_change_stops_without_settling(self):
        source = FakeSource([
            obs(events=[{'id': 'e1'}], identity={'h': 't1', 'i': 'inc1'}),
            obs(events=[{'id': 'e2'}], identity={'h': 't1', 'i': 'inc2'}),
        ])
        handled = []
        report = run(source, handle=lambda e: handled.append(e['id']),
                     expected_identity={'h': 't1', 'i': 'inc1'})
        self.assertEqual(report['outcome'], 'identity_changed')
        self.assertIsNone(report['settlement'])
        # The changed-identity observation's events are never handled.
        self.assertEqual(handled, ['e1'])
        self.assertEqual(report['handled_count'], 1)

    def test_cursor_invalid_triggers_full_rebaseline(self):
        source = FakeSource([
            obs(cursor=5),
            sw.CursorInvalid(),
            obs(events=[{'id': 'e9'}], cursor=None),
            obs(settlement_hint='complete', cursor=9),
        ])
        report = run(source)
        self.assertEqual(report['outcome'], 'settled')
        self.assertEqual(report['ledger']['cursor_resets'], 1)

    def test_repeated_cursor_invalid_degrades_to_transport_path(self):
        def observe(cursor):
            raise sw.CursorInvalid()

        clock = Clock()
        report = sw.supervise(
            strategy='event', observe=observe, wait=lambda b: {'kind': 'timeout'},
            decide=lambda o: None, deadline_s=5.0, clock=clock,
            sleep=lambda s: clock.advance(s), clock_source='test',
            max_cursor_resets=1)
        self.assertEqual(report['outcome'], 'deadline')
        self.assertGreater(report['ledger']['transport_errors'], 0)

    def test_transport_errors_bounded_then_degrade_not_crash(self):
        source = FakeSource([sw.TransportError('down')] * 10 +
                            [obs(settlement_hint='complete')])
        clock = Clock()
        report = run(source, deadline_s=60.0, clock=clock,
                     sleep=lambda s: clock.advance(s))
        self.assertEqual(report['outcome'], 'settled')
        self.assertTrue(report['degraded'])
        self.assertGreaterEqual(report['ledger']['reconnects'], 1)

    def test_unsupported_event_entry_degrades_to_bounded_poll(self):
        source = FakeSource([obs(), obs(settlement_hint='complete')])
        report = run(source, wait_unavailable=True)
        self.assertEqual(report['strategy_effective'], 'poll')
        self.assertTrue(report['degraded'])
        self.assertEqual(report['degraded_reason'], 'no_event_entry')
        self.assertEqual(report['outcome'], 'settled')

    def test_unsupported_wake_kind_switches_to_poll(self):
        source = FakeSource([obs(), obs(settlement_hint='complete')],
                            wakes=[{'kind': 'unsupported'}])
        report = run(source)
        self.assertEqual(report['strategy_effective'], 'poll')
        self.assertEqual(report['degraded_reason'], 'event_entry_declined')

    def test_duplicate_event_ids_handled_once(self):
        dup = {'id': 'm1', 'at': 1.0, 'clockSource': 'test'}
        source = FakeSource([
            obs(events=[dup, dict(dup)]),
            obs(settlement_hint='complete'),
        ])
        handled = []
        report = run(source, handle=lambda e: handled.append(e))
        self.assertEqual(report['ledger']['duplicates_suppressed'], 1)
        self.assertEqual(len(handled), 1)
        self.assertEqual(report['handled_count'], 1)

    def test_digest_dedup_without_id(self):
        event = {'kind': 'progress', 'at': 1.0, 'clockSource': 'test'}
        source = FakeSource([
            obs(events=[event, dict(event)]),
            obs(settlement_hint='complete'),
        ])
        report = run(source)
        self.assertEqual(report['ledger']['duplicates_suppressed'], 1)
        self.assertEqual(report['handled_count'], 1)

    def test_latency_unknown_without_comparable_clock(self):
        event = {'id': 'e1', 'at': 1.0, 'clockSource': 'other-clock'}
        source = FakeSource([
            obs(events=[event]),
            obs(settlement_hint='complete'),
        ])
        report = run(source)
        self.assertEqual(report['ledger']['event_to_handled']['known_count'], 0)
        self.assertEqual(report['ledger']['event_to_handled']['unknown_count'], 1)

    def test_latency_recorded_on_same_clock(self):
        clock = Clock()
        event = {'id': 'e1', 'at': 2.0, 'clockSource': 'test'}
        source = FakeSource([
            obs(events=[event]),
            obs(settlement_hint='complete'),
        ])
        report = run(source, clock=clock)
        self.assertEqual(report['ledger']['event_to_handled']['known_count'], 1)

    def test_tokens_stay_unknown_when_unverifiable(self):
        source = FakeSource([
            obs(cost={'queries': 1, 'tokens': None}),
            obs(settlement_hint='complete', cost={'queries': 1, 'tokens': 10}),
        ])
        report = run(source)
        self.assertIsNone(report['ledger']['tokens'])
        self.assertTrue(report['ledger']['tokens_unknown'])

    def test_tokens_sum_when_all_verifiable(self):
        source = FakeSource([
            obs(cost={'queries': 1, 'tokens': 10}),
            obs(settlement_hint='complete', cost={'queries': 1, 'tokens': 5}),
        ])
        report = run(source)
        self.assertEqual(report['ledger']['tokens'], 15)

    def test_invalid_arguments_rejected(self):
        source = FakeSource([])
        with self.assertRaises(ValueError):
            run(source, strategy='bogus')
        with self.assertRaises(ValueError):
            run(source, deadline_s=0)

    def test_wait_transport_errors_degrade_to_poll_not_busy_loop(self):
        # wait() failing forever while observe() stays healthy must not spin:
        # after max_transport_errors the engine switches to bounded polling.
        clock = Clock()
        source = FakeSource([])  # never settles: the deadline is the outcome

        def wait(budget):
            source.wait_calls += 1
            clock.advance(budget)
            raise sw.TransportError('wait_down')

        sleeps = []
        report = sw.supervise(
            strategy='event', observe=source.observe, wait=wait,
            decide=lambda o: None, deadline_s=30.0,
            clock=clock, sleep=lambda s: (sleeps.append(s), clock.advance(s)),
            clock_source='test', poll_interval_s=2.0, wait_slice_s=5.0)
        self.assertEqual(report['outcome'], 'deadline')
        self.assertEqual(report['strategy_effective'], 'poll')
        self.assertTrue(report['degraded'])
        self.assertEqual(report['degraded_reason'], 'transport_unstable')
        self.assertGreaterEqual(report['ledger']['transport_errors'], 3)
        self.assertTrue(sleeps, 'degraded transport must sleep, never busy-wait')

    def test_wake_events_wait_for_identity_verification(self):
        # A wake carrying events must not deliver them before the next observe
        # verifies identity: a replaced terminal cannot inject handled events.
        clock = Clock()
        source = FakeSource([
            obs(identity={'h': 't1', 'i': 'inc1'}),
            obs(identity={'h': 't1', 'i': 'inc2'}),  # replaced
        ])

        def wait(budget):
            clock.advance(budget)
            return {'kind': 'events',
                    'events': [{'id': 'injected', 'at': 0.0,
                                'clockSource': 'test'}]}

        handled = []
        report = sw.supervise(
            strategy='event', observe=source.observe, wait=wait,
            decide=lambda o: None, deadline_s=10.0, clock=clock,
            sleep=lambda s: clock.advance(s), clock_source='test',
            handle=lambda e: handled.append(e['id']),
            expected_identity={'h': 't1', 'i': 'inc1'})
        self.assertEqual(report['outcome'], 'identity_changed')
        self.assertEqual(handled, [])

    def test_missing_identity_is_unverifiable_not_silent_pass(self):
        # obs() carries 'identity': None, which FakeSource keeps: the
        # observation cannot produce an identity mapping at all.
        source = FakeSource([obs(), obs(settlement_hint='complete')])
        report = run(source, expected_identity={'h': 't1', 'i': 'inc1'})
        self.assertEqual(report['outcome'], 'unverifiable')
        self.assertIsNone(report['settlement'])

    def test_observe_gap_must_not_exceed_deadline(self):
        source = FakeSource([])
        with self.assertRaises(ValueError):
            run(source, deadline_s=10.0, max_observe_gap_s=20.0)
        # The default stays within the deadline; poll on an advancing clock.
        clock = Clock()
        report = run(source, strategy='poll', deadline_s=10.0,
                     wait_slice_s=300.0, clock=clock,
                     sleep=lambda s: clock.advance(s))
        self.assertEqual(report['outcome'], 'deadline')

    def test_unreported_queries_stay_none_not_zero(self):
        source = FakeSource([obs(), obs(settlement_hint='complete')])
        report = run(source)
        ledger = report['ledger']
        self.assertIsNone(ledger['observe_queries'])
        self.assertIsNone(ledger['observe_bytes'])
        self.assertTrue(ledger['observe_queries_unknown'])

    def test_wakeups_count_each_blocking_return(self):
        clock = Clock()

        def wait(budget):
            clock.advance(budget)
            return {'kind': 'timeout'}

        source = FakeSource([obs(), obs(), obs(settlement_hint='complete')])
        report = sw.supervise(
            strategy='event', observe=source.observe, wait=wait,
            decide=lambda o: o.get('settlement_hint'), deadline_s=30.0,
            clock=clock, sleep=lambda s: clock.advance(s), clock_source='test',
            wait_slice_s=10.0)
        self.assertEqual(report['ledger']['wakeups'], report['ledger']['waits'])
        self.assertGreaterEqual(report['ledger']['wakeups'], 2)

    def test_wake_events_dedup_against_observe_delivery(self):
        # A wake carrying the same rows the next observe returns must not
        # double-handle them.
        event = {'id': 'm1', 'at': 1.0, 'clockSource': 'test'}
        source = FakeSource(
            [obs(events=[event]), obs(settlement_hint='complete')],
            wakes=[{'kind': 'events', 'events': [dict(event)]}])
        handled = []
        report = run(source, handle=lambda e: handled.append(e['id']))
        self.assertEqual(handled, ['m1'])
        self.assertEqual(report['ledger']['duplicates_suppressed'], 1)

    def test_immediate_unproductive_wake_backs_off_not_busy_loop(self):
        # An already-idle pane or a replayed mailbox delivery can return from
        # wait() immediately with no new event and no settlement. That cycle
        # must back off by the poll interval instead of spinning at full speed.
        clock = Clock()
        sleeps = []

        def observe(cursor):
            return {'events': [], 'cursor': 1, 'identity': None}

        def wait(budget):
            return {'kind': 'events'}

        def sleep(seconds):
            sleeps.append(seconds)
            clock.advance(seconds)

        report = sw.supervise(
            strategy='event', observe=observe, wait=wait,
            decide=lambda o: None, deadline_s=2.0, clock=clock, sleep=sleep,
            clock_source='test', poll_interval_s=0.5, wait_slice_s=5.0)
        self.assertEqual(report['outcome'], 'deadline')
        self.assertTrue(sleeps)
        self.assertLessEqual(report['ledger']['waits'], 6)
        self.assertEqual(report['ledger']['wakeups'], report['ledger']['waits'])


if __name__ == '__main__':
    unittest.main()
