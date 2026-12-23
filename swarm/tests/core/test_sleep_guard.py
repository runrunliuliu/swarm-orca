"""The sleep-as-wait decision table; no process is ever spawned or slept through."""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import sleep_guard as guard

TESTS = Path(__file__).resolve().parents[1]
SWARM = TESTS.parent


class SleepDecisionTests(unittest.TestCase):
    """Two rules: no long standalone `sleep`, no `sleep` inside a shell loop."""

    def decide(self, command):
        return guard.evaluate(command)["decision"]

    def test_long_standalone_sleeps_are_refused(self):
        for command in ("sleep 30", "sleep 60", "sleep 120", "sleep 2m", "sleep 1h",
                        "sleep 90s", "sleep 10 20 30", "sleep inf", "sleep infinity",
                        "sleep 60 # wait", "sleep 60 >/dev/null 2>&1", "sleep 60>f"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)

    def test_short_and_unparseable_sleeps_are_allowed(self):
        for command in ("sleep 2", "sleep 29", "sleep 0.5", "sleep 5 2>err",
                        "sleep abc", "sleep $N", "sleep", "sleep --help",
                        "sleep 1m30s"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)

    def test_sleep_inside_loops_is_refused_at_any_duration(self):
        for command in ("while ! check; do sleep 30; done",
                        "while sleep 5; do check; done",
                        "until sleep 5; do x; done",
                        "for i in 1 2 3; do sleep 5; done",
                        "while a; do while b; do sleep 1; done; sleep 2; done",
                        "while x; do sleep 0.2; done"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)

    def test_loop_without_sleep_and_sleep_after_done_are_allowed(self):
        for command in ("while ! check; do retry; done",
                        "for i in sleep 5; do echo $i; done",
                        "while x; do y; done; sleep 2"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)

    def test_the_word_sleep_outside_command_position_is_allowed(self):
        for command in ("echo 'sleep 60'", 'echo "sleep 60"', "cat sleep.log",
                        "# sleep 60", "echo hi # sleep 60", "man sleep",
                        "grep -rn 'sleep 60' docs/"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)

    def test_wrappers_shells_substitutions_and_groups_are_unwrapped(self):
        for command in ("sudo sleep 60", "nice -n 5 sleep 90", "time sleep 45",
                        "bash -c 'sleep 60'", "sh -c 'sleep 30'", "zsh -lc 'sleep 2m'",
                        "bash -c 'while x; do sleep 1; done'",
                        "echo $(sleep 60)", "( sleep 60 )", "(sleep 60)",
                        "case x in a) sleep 60;; esac", "if x; then sleep 60; fi",
                        "{ sleep 60; }"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)

    def test_innocent_lookalikes_stay_allowed(self):
        for command in ("bash -c 'echo ok'", "case x in a) sleep 5;; esac",
                        "( sleep 5 )", "ls -la", "git status --porcelain",
                        "watch -n 5 'check'"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)

    def test_refusal_is_machine_readable_with_rewrite_primitives(self):
        verdict = guard.evaluate("sleep 60")
        self.assertEqual(verdict["decision"], guard.DENY)
        self.assertEqual(verdict["tool"], "sleep")
        self.assertEqual(verdict["match"]["kind"], "long_sleep")
        self.assertEqual(verdict["match"]["seconds"], 60.0)
        self.assertIn("orca orchestration check --wait", verdict["suggestions"][0])
        self.assertIn("orca terminal wait", verdict["suggestions"][1])
        self.assertIn("wait_for_file.py", verdict["suggestions"][2])
        loop = guard.evaluate("while x; do sleep 1; done")
        self.assertEqual(loop["match"]["kind"], "sleep_loop")

    def test_unreadable_command_fails_open(self):
        with patch.object(guard, "_evaluate", side_effect=RuntimeError("boom")):
            verdict = guard.evaluate("sleep 60")
        self.assertEqual(verdict["decision"], guard.ALLOW)
        self.assertIn("boom", verdict["error"])


class CommandLineTests(unittest.TestCase):
    def run_cli(self, *argv, stdin=""):
        return subprocess.run([sys.executable, "-B", str(SWARM / "sleep_guard.py"), *argv],
                              input=stdin, capture_output=True, text=True)

    def test_json_is_one_line_and_exits_zero_either_way(self):
        allowed = self.run_cli("--command", "sleep 2")
        refused = self.run_cli("--command", "sleep 60")
        for done in (allowed, refused):
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(len(done.stdout.strip().splitlines()), 1)
        self.assertEqual(json.loads(allowed.stdout)["decision"], guard.ALLOW)
        self.assertEqual(json.loads(refused.stdout)["decision"], guard.DENY)

    def test_command_text_can_arrive_on_stdin(self):
        done = self.run_cli(stdin="while x; do sleep 1; done")
        self.assertEqual(json.loads(done.stdout)["decision"], guard.DENY)

    def test_explain_is_human_readable(self):
        done = self.run_cli("--explain", "--command", "sleep 60")
        self.assertIn("refused:", done.stdout)
        self.assertIn("orca orchestration check --wait", done.stdout)
        self.assertNotIn("{", done.stdout)

    def test_missing_command_text_is_a_usage_error(self):
        self.assertEqual(self.run_cli().returncode, guard.EXIT_USAGE)


if __name__ == "__main__":
    unittest.main()
