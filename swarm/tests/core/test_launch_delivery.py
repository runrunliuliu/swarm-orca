"""Offline tests for the launch delivery verdict (issue #88).

Two things are pinned here:

1. The verdict never upgrades an unproven delivery: only an agent-published turn
   counts, and the reasons stay distinct ("the command did not work" vs "the task
   did not arrive" vs "this host cannot tell").
2. The shell-contract fixtures reproduce the reported wrapper defects for real —
   `shopt: not found` / `Bad substitution` under `sh`, and a wrapper that exits 0
   after dropping the brief. No Orca process, RPC socket or agent starts.
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

SCRIPTS = Path(__file__).resolve().parents[2] / 'skills' / 'auto-evolve' / 'scripts'
FIXTURES = Path(__file__).resolve().parents[1] / 'fixtures' / 'launch-command'
sys.path.insert(0, str(SCRIPTS))
try:
    spec = importlib.util.spec_from_file_location('launch_delivery', SCRIPTS / 'launch_delivery.py')
    delivery = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(delivery)
finally:
    sys.path.remove(str(SCRIPTS))

SH = shutil.which('sh')


def sh_emits_bash_only_noise():
    """True when `sh` rejects the bash-only constructs the fixture sources.

    On hosts where /bin/sh is bash in POSIX mode (stock macOS) both `shopt`
    and `${!var}` succeed, the fixture prints nothing, and there is no noise
    to reproduce — the launch-output classification itself stays covered by
    LaunchOutputClassificationTests.
    """
    if not SH:
        return False
    probes = ('shopt -s nullglob', 'v=PATH; printf %s "${!v}" >/dev/null')
    results = [subprocess.run([SH, '-c', probe], capture_output=True).returncode
               for probe in probes]
    return all(code != 0 for code in results)


class FakeClock:
    """Monotonic time that only moves when the observation sleeps."""

    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


def run_observation(rows, timeout=10.0, poll=1.0, launch_output=None, handle='term-agent-1'):
    """Feed successive status rows; a raised exception row means a refused read."""
    clock = FakeClock()
    remaining = list(rows)

    def read():
        value = remaining.pop(0) if len(remaining) > 1 else remaining[0]
        if isinstance(value, BaseException):
            raise value
        return value

    receipt = delivery.confirm(read_status=read, timeout=timeout, poll=poll,
                              agent_handle=handle, launch_output=launch_output,
                              clock=clock, sleep=clock.sleep)
    return receipt, clock


class LaunchDeliveryVerdictTests(unittest.TestCase):
    def test_working_turn_is_the_only_positive_evidence(self):
        for state in ('working', 'permission'):
            with self.subTest(state=state):
                receipt, _ = run_observation([{'isRunningAgent': True, 'status': state}])
                self.assertEqual(receipt['verdict'], delivery.STARTED)
                self.assertEqual(receipt['reason'], delivery.REASON_TURN_OBSERVED)
                self.assertIs(receipt['evidence']['agentRunningObserved'], True)

    def test_idle_agent_never_becomes_a_delivery(self):
        receipt, clock = run_observation([{'isRunningAgent': True, 'status': 'idle'}], timeout=5)
        self.assertEqual(receipt['verdict'], delivery.UNCONFIRMED)
        self.assertEqual(receipt['reason'], delivery.REASON_NO_TURN)
        self.assertEqual(receipt['evidence']['lastAgentStatus'], 'idle')
        self.assertEqual(receipt['evidence']['agentHandle'], 'term-agent-1')
        # The window is bounded, not extended by a cooperative reader.
        self.assertEqual(clock.now, 1005.0)

    def test_turn_starting_after_a_few_reads_is_observed(self):
        rows = [{'isRunningAgent': True, 'status': None},
                {'isRunningAgent': True, 'status': 'idle'},
                {'isRunningAgent': True, 'status': 'working'}]
        receipt, _ = run_observation(rows)
        self.assertEqual(receipt['verdict'], delivery.STARTED)
        self.assertEqual(receipt['evidence']['statusReads'], 3)

    def test_command_that_leaves_no_agent_is_a_different_reason(self):
        receipt, _ = run_observation([{'isRunningAgent': False, 'status': None}], timeout=3)
        self.assertEqual(receipt['verdict'], delivery.UNCONFIRMED)
        self.assertEqual(receipt['reason'], delivery.REASON_AGENT_NOT_RUNNING)
        self.assertIs(receipt['evidence']['agentRunningObserved'], False)

    def test_unreadable_status_is_unknown_not_a_delivery(self):
        receipt, _ = run_observation([TimeoutError('fixture refusal')], timeout=2)
        self.assertEqual(receipt['verdict'], delivery.UNCONFIRMED)
        self.assertEqual(receipt['reason'], delivery.REASON_STATUS_UNAVAILABLE)
        self.assertIs(receipt['evidence']['agentRunningObserved'], False)
        self.assertTrue(receipt['evidence']['lastReadError'])

    def test_malformed_rows_are_refused_not_trusted(self):
        for row in ({'isRunningAgent': 'yes', 'status': 'working'},
                    {'isRunningAgent': True, 'status': 'busy'},
                    'not-an-object'):
            with self.subTest(row=row):
                receipt, _ = run_observation([row], timeout=1)
                self.assertEqual(receipt['verdict'], delivery.UNCONFIRMED)
                self.assertNotEqual(receipt['reason'], delivery.REASON_TURN_OBSERVED)

    def test_a_host_that_never_reports_the_running_flag_is_unavailable(self):
        # Why not `agent-not-running`: the host did not answer the question, and claiming the
        # command failed would be the same over-reading the verdict exists to avoid.
        receipt, _ = run_observation([{'status': 'idle'}], timeout=1)
        self.assertEqual(receipt['reason'], delivery.REASON_STATUS_UNAVAILABLE)
        self.assertIs(receipt['evidence']['agentRunningObserved'], False)

    def test_a_running_agent_without_a_status_surface_is_unavailable_not_no_turn(self):
        # Issue #88's own host reported exactly this for Trae: isRunningAgent true, status
        # null. `no-turn-observed` would claim the brief did not arrive; the truth is that
        # this agent publishes no turn state, which is the documented status-unavailable case.
        receipt, _ = run_observation([{'isRunningAgent': True, 'status': None}], timeout=2)
        self.assertEqual(receipt['verdict'], delivery.UNCONFIRMED)
        self.assertEqual(receipt['reason'], delivery.REASON_STATUS_UNAVAILABLE)
        self.assertIs(receipt['evidence']['agentRunningObserved'], True)
        self.assertIsNone(receipt['evidence']['lastAgentStatus'])

    def test_a_status_published_once_then_missing_stays_no_turn(self):
        # Once the agent has shown a real state, a later null is "no turn in this window",
        # not a host without a status surface.
        rows = [{'isRunningAgent': True, 'status': 'idle'},
                {'isRunningAgent': True, 'status': None}]
        receipt, _ = run_observation(rows, timeout=2)
        self.assertEqual(receipt['reason'], delivery.REASON_NO_TURN)

    def test_window_must_be_positive_and_bounded(self):
        for timeout, poll in ((0, 1), (-1, 1), (1, 0), (0.5, 301), (3601, 1)):
            with self.subTest(timeout=timeout, poll=poll), self.assertRaises(ValueError):
                delivery.confirm(read_status=lambda: {'isRunningAgent': True, 'status': 'idle'},
                                 timeout=timeout, poll=poll)


class LaunchOutputClassificationTests(unittest.TestCase):
    def test_bash_only_noise_is_classified(self):
        samples = (
            "bash-only-env-wrapper.sh: 11: ./bash-only-env.sh: shopt: not found",
            "sh: 14: ./bash-only-env.sh: Bad substitution",
            'zsh: command not found: shopt',
            'line 1: shopt not found',
        )
        for sample in samples:
            with self.subTest(sample=sample):
                self.assertEqual(delivery.classify_launch_output(sample),
                                 delivery.OUTPUT_SHELL_NOISE)

    def test_agent_output_is_not_misclassified(self):
        for sample in ('', 'Welcome to the agent TUI', 'Error: no such file', None):
            with self.subTest(sample=sample):
                self.assertEqual(delivery.classify_launch_output(sample),
                                 delivery.OUTPUT_UNCLASSIFIED)

    def test_describe_keeps_the_failure_classes_apart(self):
        no_turn = {'verdict': delivery.UNCONFIRMED, 'reason': delivery.REASON_NO_TURN,
                   'evidence': {'launchOutputClass': delivery.OUTPUT_UNCLASSIFIED}}
        not_running = {'verdict': delivery.UNCONFIRMED,
                       'reason': delivery.REASON_AGENT_NOT_RUNNING, 'evidence': {}}
        unavailable = {'verdict': delivery.UNCONFIRMED,
                       'reason': delivery.REASON_STATUS_UNAVAILABLE, 'evidence': {}}
        started = {'verdict': delivery.STARTED, 'reason': delivery.REASON_TURN_OBSERVED,
                   'evidence': {}}
        self.assertIn('no turn started', delivery.describe(no_turn))
        self.assertIn('no agent running', delivery.describe(not_running))
        self.assertIn('no turn status', delivery.describe(unavailable))
        self.assertIn('turn started after the launch', delivery.describe(started))
        self.assertNotIn('error', delivery.describe(not_running).casefold())

    def test_shell_noise_is_named_as_the_wrapper_defect_not_the_verdict(self):
        receipt = {'verdict': delivery.UNCONFIRMED, 'reason': delivery.REASON_NO_TURN,
                   'evidence': {'launchOutputClass': delivery.OUTPUT_SHELL_NOISE}}
        sentence = delivery.describe(receipt)
        self.assertIn('shell-compatibility noise', sentence)
        self.assertIn('not the delivery failure', sentence)


@unittest.skipUnless(SH, 'needs a POSIX sh to reproduce the wrapper defects')
class WrapperContractFixtureTests(unittest.TestCase):
    """The fixture a reader can run to see the incident's wrapper defects."""

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        root = Path(self.folder.name)
        self.argv_file = root / 'argv.txt'
        self.agent = root / 'agent-cli'
        self.agent.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGV_FILE"\n')
        self.agent.chmod(0o755)

    def run_wrapper(self, name, *arguments):
        environment = {**os.environ, 'AGENT_CLI': str(self.agent),
                       'ARGV_FILE': str(self.argv_file)}
        return subprocess.run([SH, str(FIXTURES / name), *arguments], capture_output=True,
                              text=True, env=environment, timeout=30)

    def recorded_argv(self):
        if not self.argv_file.exists():
            return []
        return self.argv_file.read_text().splitlines()

    def test_bash_only_environment_reproduces_the_reported_noise(self):
        if not sh_emits_bash_only_noise():
            self.skipTest('sh accepts the bash-only constructs; no noise to reproduce')
        finished = self.run_wrapper('bash-only-env-wrapper.sh', '--yolo', 'deliver issue 88')
        # The agent still starts: the noise is the wrapper's defect, not a failed launch.
        self.assertEqual(finished.returncode, 0, finished.stderr)
        self.assertEqual(self.recorded_argv(), ['--yolo', 'deliver issue 88'])
        self.assertEqual(delivery.classify_launch_output(finished.stderr),
                         delivery.OUTPUT_SHELL_NOISE)
        self.assertIn('shopt', finished.stderr)
        self.assertIn('Bad substitution', finished.stderr)

    def test_wrapper_that_swallows_the_prompt_exits_zero_and_is_silent(self):
        finished = self.run_wrapper('prompt-swallowing-wrapper.sh', '--yolo', 'deliver issue 88')
        self.assertEqual(finished.returncode, 0)
        self.assertEqual(finished.stderr.strip(), '')
        # Only the flag reached the agent: exactly the shape issue #88 reported.
        self.assertEqual(self.recorded_argv(), ['--yolo'])
        self.assertNotIn('deliver issue 88', self.recorded_argv())

    def test_wrapper_that_forwards_the_prompt_satisfies_the_contract(self):
        finished = self.run_wrapper('prompt-passthrough-wrapper.sh', '--yolo', 'deliver issue 88')
        self.assertEqual(finished.returncode, 0)
        self.assertEqual(self.recorded_argv(), ['--yolo', 'deliver issue 88'])


class LauncherWiringTests(unittest.TestCase):
    """`confirm_delivery` reads; it never sends the brief a second time."""

    def rpc_module(self):
        spec = importlib.util.spec_from_file_location('auto_evolve_rpc_delivery',
                                                     SCRIPTS / 'rpc.py')
        module = importlib.util.module_from_spec(spec)
        sys.path.insert(0, str(SCRIPTS))
        try:
            spec.loader.exec_module(module)
        finally:
            sys.path.remove(str(SCRIPTS))
        return module

    def receipt(self):
        return {'ok': True, 'result': {
            'worktree': {'id': 'repo::/workspace/issue-88', 'createdWithAgent': 'trae'},
            'agentTerminalHandle': 'term-agent-88'}}

    def test_observed_turn_returns_the_receipt(self):
        rpc = self.rpc_module()
        transport = Mock(return_value={'ok': True, 'result': {
            'agentStatus': {'handle': 'term-agent-88', 'isRunningAgent': True,
                            'status': 'working'}}})
        clock = FakeClock()
        result = rpc.confirm_delivery(self.args(), {'startupAgent': 'trae'},
                                      self.receipt(), transport,
                                      clock=clock, sleep=clock.sleep)
        self.assertEqual(result['verdict'], 'development_started')
        self.assertEqual(transport.call_count, 1)
        self.assertEqual(transport.call_args.args[2], 'terminal.agentStatus')

    def test_idle_agent_raises_launch_unconfirmed_without_resending(self):
        rpc = self.rpc_module()
        transport = Mock(return_value={'ok': True, 'result': {
            'agentStatus': {'handle': 'term-agent-88', 'isRunningAgent': True,
                            'status': 'idle'}}})
        clock = FakeClock()
        with self.assertRaises(rpc.LaunchUnconfirmed) as caught:
            rpc.confirm_delivery(self.args(timeout=4), {'startupAgent': 'trae'},
                                 self.receipt(), transport, clock=clock, sleep=clock.sleep)
        error = caught.exception
        self.assertEqual(error.code, 'launch_unconfirmed')
        self.assertEqual(error.details['reason'], 'no-turn-observed')
        self.assertIn('no turn started', str(error))
        # Only the read-only status probes happened; no create/send on this path.
        self.assertTrue(all(call.args[2] in ('terminal.agentStatus', 'terminal.read',
                                             'terminal.startupFollowup')
                            for call in transport.call_args_list))

    def test_shell_noise_in_the_pane_is_reported_as_such(self):
        rpc = self.rpc_module()
        rows = [
            {'ok': True, 'result': {'agentStatus': {'handle': 'term-agent-88',
                                                    'isRunningAgent': True,
                                                    'status': 'idle'}}},
            {'ok': True, 'result': {'terminal': {'tail': [
                'sh: 11: ./bash-only-env.sh: shopt: not found',
                'sh: 14: ./bash-only-env.sh: Bad substitution',
                'Welcome to the agent']}}},
            {'ok': True, 'result': {'terminal': {'tail': []}}},
        ]

        def transport(*unused):
            # Status reads repeat the idle row; the pane read replaces it once.
            return rows[0] if len(rows) > 2 and unused[2] == 'terminal.agentStatus' else rows[1]
        clock = FakeClock()
        with self.assertRaises(rpc.LaunchUnconfirmed) as caught:
            rpc.confirm_delivery(self.args(timeout=2), {'startupAgent': 'trae'},
                                 self.receipt(), transport, clock=clock, sleep=clock.sleep)
        evidence = caught.exception.details['evidence']
        self.assertEqual(evidence['launchOutputClass'], 'shell-compatibility')
        self.assertIn('not the delivery failure', str(caught.exception))

    def test_status_probe_refuses_a_different_terminal(self):
        rpc = self.rpc_module()
        transport = Mock(return_value={'ok': True, 'result': {
            'agentStatus': {'handle': 'term-someone-else', 'isRunningAgent': True,
                            'status': 'working'}}})
        clock = FakeClock()
        with self.assertRaises(rpc.LaunchUnconfirmed) as caught:
            rpc.confirm_delivery(self.args(timeout=2), {'startupAgent': 'trae'},
                                 self.receipt(), transport, clock=clock, sleep=clock.sleep)
        self.assertEqual(caught.exception.details['reason'], 'status-unavailable')

    def args(self, timeout=None):
        from types import SimpleNamespace
        return SimpleNamespace(method='worktree.create', metadata='/not/read',
                               runtime_id='runtime-test', timeout=1,
                               delivery_timeout=timeout or 2, delivery_poll=0.5,
                               status_timeout=1)


if __name__ == '__main__':
    unittest.main()
