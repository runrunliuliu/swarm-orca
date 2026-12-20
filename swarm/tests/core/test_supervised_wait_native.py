"""Entry adapters: dispatch mailbox and normal terminal, fully offline.

The injected ``call`` transport returns scripted ``(returncode, stdout)`` pairs;
no CLI runs. These pin the issue #338 entry-selection contract: a supervised
Dispatch waits on ``check --wait`` + bounded inbox + request-show receipts, a
normal terminal waits on turn-evidence-gated ``tui-idle`` + ``show``/``read
--cursor``, and every unverifiable or unsupported shape degrades explicitly.
"""

import json
import os
import tempfile
import unittest

import supervised_wait as sw
import supervised_wait_native as swn


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t

    def sleep(self, seconds):
        self.t += max(0.0, seconds)


class Router:
    """argv-prefix routed fake transport: prefix -> queue of (rc, stdout)."""

    def __init__(self):
        self.routes = {}
        self.calls = []

    def add(self, prefix, *replies):
        self.routes.setdefault(tuple(prefix), []).extend(replies)
        return self

    def receipt(self, result, ok=True, meta=None, code=0):
        payload = {'ok': ok, 'result': result}
        if meta is not None:
            payload['_meta'] = meta
        if not ok:
            payload = {'ok': False, 'error': result}
            if meta is not None:
                payload['_meta'] = meta
        return (code, json.dumps(payload))

    @staticmethod
    def repeat(reply, times=99):
        return [reply] * times

    def __call__(self, argv, timeout):
        argv = list(argv)
        self.calls.append(argv)
        for prefix in sorted(self.routes, key=len, reverse=True):
            if tuple(argv[:len(prefix)]) == prefix:
                queue = self.routes[prefix]
                if not queue:
                    raise AssertionError('unscripted call: %r' % argv)
                item = queue.pop(0)
                return item(argv) if callable(item) else item
        raise AssertionError('unscripted call: %r' % argv)


def inbox(*messages):
    return {'messages': list(messages), 'count': len(messages)}


def message(mid, kind='note', **extra):
    row = {'id': mid, 'kind': kind, 'run_id': 'run1', 'to_handle': 'run:run1',
           'body': 'x'}
    row.update(extra)
    return row


def terminal_show(handle='term1', incarnation='inc1', pty='pty1', **extra):
    shown = {'handle': handle, 'ptyId': pty, 'incarnationId': incarnation,
             'worktreeId': 'wt1', 'connected': True, 'orphaned': False}
    shown.update(extra)
    return shown


def show_receipt(**kwargs):
    return {'terminal': terminal_show(**kwargs)}


def read_receipt(cursor, lines=(), **extra):
    terminal = {'handle': 'term1', 'status': 'running',
                'tail': list(lines), 'truncated': False,
                'nextCursor': cursor}
    terminal.update(extra)
    return {'terminal': terminal}


def idle_ready(handle='term1'):
    return {'wait': {'handle': handle, 'condition': 'tui-idle',
                     'satisfied': True, 'status': 'running',
                     'exitCode': None}}


def turn_evidence_file(directory, incarnation='pty1:inc1', handle='term1'):
    receipt = {'ok': True, 'result': {'send': {
        'accepted': True, 'handle': handle,
        'prompt': {'requestId': 'req-turn-1', 'stages': ['turn_started'],
                   'processIncarnation': incarnation,
                   'terminalHandle': handle}}}}
    path = os.path.join(directory, 'turn-evidence.json')
    with open(path, 'w', encoding='utf-8') as stream:
        json.dump(receipt, stream)
    return path


def supervise_with(adapter, *, decide, deadline_s=30.0, **kwargs):
    clock = Clock()
    report = sw.supervise(
        strategy='event', observe=adapter['observe'], wait=adapter['wait'],
        expected_identity=adapter.get('expected_identity'),
        decide=decide, deadline_s=deadline_s, clock=clock, sleep=clock.sleep,
        clock_source='test', poll_interval_s=0.5, wait_slice_s=5.0, **kwargs)
    return report, clock


def has_event(kind, mid):
    return lambda obs: 'done' if any(
        e.get('kind') == kind and e.get('id') == mid
        for e in obs.get('events', ())) else None


def has_output(text):
    return lambda obs: 'done' if any(
        e.get('kind') == 'terminal_output' and e.get('text') == text
        for e in obs.get('events', ())) else None


class DispatchAdapterTests(unittest.TestCase):
    def test_settles_through_check_wait_then_inbox(self):
        router = Router()
        router.add(('orchestration', 'inbox'),
                   router.receipt(inbox()),
                   router.receipt(inbox(message('m-done', kind='worker_done'))))
        router.add(('orchestration', 'check'),
                   router.receipt(inbox(message('m-done', kind='worker_done'))))
        adapter = swn.build_dispatch_waiter(router, run='run1')
        report, _ = supervise_with(
            adapter, decide=has_event('worker_done', 'm-done'))
        self.assertEqual(report['outcome'], 'settled')
        self.assertEqual(report['settlement'], 'done')
        self.assertEqual(report['strategy_effective'], 'event')
        self.assertGreaterEqual(report['ledger']['waits'], 1)
        self.assertGreaterEqual(report['ledger']['wakeups'], 1)

    def test_wait_transport_errors_degrade_to_bounded_poll(self):
        router = Router()
        bad = (2, 'not json at all')
        router.add(('orchestration', 'inbox'),
                   *router.repeat(router.receipt(inbox())))
        router.add(('orchestration', 'check'), *router.repeat(bad, 10))
        adapter = swn.build_dispatch_waiter(router, run='run1')
        report, _ = supervise_with(
            adapter, decide=lambda o: None, deadline_s=5.0,
            max_transport_errors=3)
        self.assertEqual(report['outcome'], 'deadline')
        self.assertEqual(report['strategy_effective'], 'poll')
        self.assertEqual(report['degraded_reason'], 'transport_unstable')
        self.assertGreater(report['ledger']['transport_errors'], 0)

    def test_inbox_transport_error_is_bounded_then_recovers(self):
        router = Router()
        router.add(('orchestration', 'inbox'),
                   (1, ''), (1, ''),
                   router.receipt(inbox(message('m-ok', kind='worker_done'))),
                   *router.repeat(router.receipt(inbox())))
        router.add(('orchestration', 'check'),
                   *router.repeat(router.receipt(inbox())))
        adapter = swn.build_dispatch_waiter(router, run='run1')
        report, _ = supervise_with(
            adapter, decide=has_event('worker_done', 'm-ok'), deadline_s=30.0)
        self.assertEqual(report['outcome'], 'settled')
        self.assertGreaterEqual(report['ledger']['reconnects'], 1)

    def test_receipt_reconciliation_reports_state(self):
        router = Router()
        router.add(('orchestration', 'request-show'),
                   router.receipt({'requestId': 'req-9', 'state': 'completed',
                                   'method': 'orchestration.send',
                                   'receipt': {'delivered': True}}))
        receipt = swn.dispatch_receipt(router, request_id='req-9', run='run1')
        self.assertEqual(receipt['state'], 'completed')
        self.assertEqual(receipt['method'], 'orchestration.send')
        self.assertTrue(receipt['receipt']['delivered'])


class TerminalAdapterTests(unittest.TestCase):
    def waiter(self, router, directory, **kwargs):
        evidence = turn_evidence_file(directory)
        return swn.build_terminal_waiter(router, terminal='term1',
                                         turn_evidence=evidence, **kwargs)

    def test_settles_with_turn_gated_idle_wait(self):
        router = Router()
        router.add(('terminal', 'show'),
                   *router.repeat(router.receipt(show_receipt())))
        router.add(('terminal', 'read'),
                   router.receipt(read_receipt('10')),
                   router.receipt(read_receipt('20', lines=['output_done'])),
                   *router.repeat(router.receipt(read_receipt('30'))))
        router.add(('terminal', 'wait'),
                   *router.repeat(router.receipt(idle_ready(),
                                                  meta={'runtimeId': 'local'})))
        with tempfile.TemporaryDirectory() as directory:
            adapter = self.waiter(router, directory)
            report, _ = supervise_with(
                adapter, decide=has_output('output_done'))
        self.assertEqual(report['outcome'], 'settled')
        self.assertEqual(report['strategy_effective'], 'event')
        # The wait was gated on turn evidence: terminal show ran inside the
        # adapter before the first tui-idle call.
        self.assertTrue(any(c[:2] == ['terminal', 'show'] for c in router.calls))
        self.assertTrue(any(c[:2] == ['terminal', 'wait'] for c in router.calls))

    def test_identity_change_ends_wait_without_settling(self):
        router = Router()
        # First two observes see inc1, the third sees a replaced incarnation.
        router.routes[('terminal', 'show')] = [
            router.receipt(show_receipt()),
            router.receipt(show_receipt()),
            router.receipt(show_receipt(incarnation='inc2')),
        ] + router.repeat(router.receipt(show_receipt(incarnation='inc2')))
        router.add(('terminal', 'read'),
                   *router.repeat(router.receipt(read_receipt('10'))))
        router.add(('terminal', 'wait'),
                   *router.repeat(router.receipt(idle_ready(),
                                                  meta={'runtimeId': 'local'})))
        with tempfile.TemporaryDirectory() as directory:
            adapter = self.waiter(router, directory)
            report, _ = supervise_with(
                adapter, decide=lambda o: None, deadline_s=30.0)
        self.assertEqual(report['outcome'], 'identity_changed')
        self.assertIsNone(report['settlement'])

    def test_missing_identity_is_unverifiable_not_silent(self):
        router = Router()
        router.add(('terminal', 'show'),
                   *router.repeat(router.receipt(
                       {'terminal': {'handle': 'term1'}})))
        router.add(('terminal', 'read'),
                   *router.repeat(router.receipt(read_receipt('10'))))
        adapter = swn.build_terminal_waiter(router, terminal='term1')
        report, _ = supervise_with(adapter, decide=lambda o: None,
                                   deadline_s=5.0)
        self.assertEqual(report['outcome'], 'unverifiable')

    def test_no_turn_evidence_degrades_to_bounded_poll(self):
        router = Router()
        router.add(('terminal', 'show'),
                   *router.repeat(router.receipt(show_receipt())))
        router.add(('terminal', 'read'),
                   *router.repeat(router.receipt(read_receipt('10'))))
        adapter = swn.build_terminal_waiter(router, terminal='term1')
        report, _ = supervise_with(adapter, decide=lambda o: None,
                                   deadline_s=3.0)
        self.assertEqual(report['outcome'], 'deadline')
        self.assertEqual(report['strategy_effective'], 'poll')
        self.assertEqual(report['degraded_reason'], 'no_event_entry')
        self.assertFalse(any(c[:2] == ['terminal', 'wait']
                             for c in router.calls))

    def test_unverifiable_turn_evidence_declines_wait_entry(self):
        router = Router()
        router.add(('terminal', 'show'),
                   *router.repeat(router.receipt(show_receipt())))
        router.add(('terminal', 'read'),
                   *router.repeat(router.receipt(read_receipt('10'))))
        router.add(('terminal', 'wait'),
                   *router.repeat(router.receipt(idle_ready(),
                                                  meta={'runtimeId': 'local'})))
        with tempfile.TemporaryDirectory() as directory:
            bad = os.path.join(directory, 'bad.json')
            with open(bad, 'w', encoding='utf-8') as stream:
                stream.write('{"ok": true, "result": {"send": {}}}')
            adapter = swn.build_terminal_waiter(
                router, terminal='term1', turn_evidence=bad)
            report, _ = supervise_with(adapter, decide=lambda o: None,
                                       deadline_s=3.0)
        self.assertEqual(report['strategy_effective'], 'poll')
        self.assertEqual(report['degraded_reason'], 'event_entry_declined')
        # The declined wait never reached the CLI.
        self.assertFalse(any(c[:2] == ['terminal', 'wait']
                             for c in router.calls))

    def test_cursor_invalid_rebaselines_once(self):
        router = Router()
        router.add(('terminal', 'show'),
                   *router.repeat(router.receipt(show_receipt())))
        router.add(('terminal', 'read'),
                   router.receipt({'code': 'invalid_argument',
                                   'message': 'cursor 4100 is invalid'},
                                  ok=False),
                   router.receipt(read_receipt('1', lines=['second-marker'])))
        router.add(('terminal', 'wait'),
                   *router.repeat(router.receipt(idle_ready(),
                                                  meta={'runtimeId': 'local'})))
        with tempfile.TemporaryDirectory() as directory:
            adapter = self.waiter(router, directory)
            report, _ = supervise_with(
                adapter, decide=has_output('second-marker'),
                deadline_s=30.0)
        self.assertEqual(report['outcome'], 'settled')
        self.assertEqual(report['ledger']['cursor_resets'], 1)
        reads = [c for c in router.calls if c[:2] == ['terminal', 'read']]
        self.assertEqual(len(reads), 2)
        # The retry after invalidation is a full read from cursor 0.
        self.assertEqual(reads[1][reads[1].index('--cursor') + 1], '0')

    def test_tail_result_and_null_next_cursor_never_becomes_none_string(self):
        router = Router()
        router.add(('terminal', 'show'),
                   router.receipt(show_receipt()))
        router.add(('terminal', 'read'),
                   router.receipt(read_receipt(None, lines=['alpha'])))
        adapter = swn.build_terminal_waiter(router, terminal='term1')
        observation = adapter['observe'](None)
        self.assertIsNone(observation['cursor'])
        self.assertEqual([e['text'] for e in observation['events']], ['alpha'])
        self.assertEqual(observation['events'][0]['id'], 'term1:line:0')


if __name__ == '__main__':
    unittest.main()
