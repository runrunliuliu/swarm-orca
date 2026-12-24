"""The sleep-as-wait decision table; no Orca process, no command is ever executed."""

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
    """One rule: `sleep` is a wait only through a blocking primitive, never a duration or a loop."""

    def decide(self, command):
        return guard.evaluate(command)["decision"]

    def deny(self, command):
        verdict = guard.evaluate(command)
        self.assertEqual(verdict["decision"], guard.DENY, command)
        self.assertEqual(verdict["tool"], "sleep")
        self.assertTrue(verdict["reason"])
        self.assertTrue(verdict["suggestions"])
        return verdict

    def test_long_single_sleeps_are_denied(self):
        for command in ("sleep 30", "sleep 60", "sleep 120", "sleep 300",
                        "sleep 2m", "sleep 1m30s", "sleep 1h", "sleep 1m 30s",
                        "sleep 0.5m", "sleep 20 10", "sleep 29 1"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)

    def test_boundary_durations(self):
        for command in ("sleep 29", "sleep 29.9", "sleep 0", "sleep 0.5", "sleep 1",
                        "sleep 8", "sleep 1 20", "sleep 20 9"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)

    def test_sleeps_inside_loops_are_denied_at_any_duration(self):
        for command in ("while true; do sleep 5; done",
                        "while true; do check; sleep 1; done",
                        "until foo; do bar; sleep 0.2; done",
                        "for i in 1 2 3; do curl -s x; sleep 5; done",
                        "while sleep 5; do echo hi; done",
                        "for ((i=0;i<3;i++)); do sleep 1; done",
                        "if x; then while y; do sleep 2; done; fi",
                        "foo | while read l; do sleep 1; done"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)

    def test_loop_keywords_outside_command_position_do_not_open_a_loop(self):
        for command in ("git grep while && sleep 1",
                        "echo 'while true; do sleep 1; done'",
                        "for sleep in 1 2; do echo $sleep; done",
                        "ls while until for done"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)

    def test_the_word_sleep_outside_command_position_is_allowed(self):
        for command in ("cat sleep.log", "echo sleep 60", "grep -rn sleep swarm/",
                        "ls files-with-sleep", "python3 -c 'import time; time.sleep(60)'",
                        "# sleep 60", "ls # sleep 60", "sleepwell 600", "/usr/bin/sleepy 60"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)

    def test_wrappers_assignments_and_paths_still_reach_sleep(self):
        for command in ("sudo sleep 60", "env A=1 sleep 2m", "time sleep 45",
                        "nohup sleep 90 &", "/bin/sleep 60", "sleep -- 60",
                        "VAR=x sleep 300", "command sleep 60"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)

    def test_shell_dash_c_and_substitutions_are_judged(self):
        for command in ("bash -c 'sleep 45'", "sh -lc 'while true; do sleep 1; done'",
                        "echo $(sleep 90)", "echo `sleep 2m`",
                        "result=$(python3 x.py; sleep 60)"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)

    def test_unparseable_or_non_sleeping_invocations_fail_open(self):
        for command in ("sleep abc", "sleep", "sleep -x 60", "sleep 1x", "sleep .5",
                        "sleep --help", "sleep --version"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)

    def test_transparent_prefixes_reach_the_real_command(self):
        for command in ("if x; then sleep 60; fi", "while x; do ! sleep 5; done",
                        "{ sleep 60; }", "( sleep 60 )", "until y; do echo z; sleep 3; done"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)

    def test_short_sleep_inside_substitution_is_not_a_loop(self):
        # `_in_loop` is loop context, not substitution depth: `$(sleep 1)` inherits nothing.
        for command in ("echo $(sleep 1)", "echo `sleep 1`", "x=$(sleep 0.5)"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)
        self.assertEqual(self.decide("echo $(sleep 90)"), guard.DENY)

    def test_multiline_commands_keep_their_structure(self):
        for command in ("echo hi\nsleep 60", "make\nsleep 2m",
                        "while true\ndo\n  sleep 5\ndone",
                        "if x; then\n  sleep 45\nfi"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)
        self.assertEqual(self.decide("echo one\nsleep 2\necho three"), guard.ALLOW)
        self.assertEqual(self.decide("bash -c 'echo hi\nsleep 60'"), guard.DENY)

    def test_comments_are_not_commands(self):
        for command in ("# note; sleep 60", "echo ok # a && sleep 60",
                        "# $(sleep 60)", "ls # sleep 2m", "echo 'a # b'\nsleep 1"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)
        self.assertEqual(self.decide("echo ok\n# sleep 60\nsleep 45"), guard.DENY)

    def test_heredoc_bodies_are_data_not_commands(self):
        script = "cat > run.sh <<'EOF'\nsleep 60\nwhile true; do sleep 5; done\nEOF\necho done"
        self.assertEqual(self.decide(script), guard.ALLOW)
        self.assertEqual(self.decide(script + "\nsleep 60"), guard.DENY)
        # A `<<` inside arithmetic or a quoted string must not open a heredoc.
        self.assertEqual(self.decide("echo $((a << 2))\nsleep 1"), guard.ALLOW)
        self.assertEqual(self.decide('echo "cat <<EOF"\nsleep 1'), guard.ALLOW)

    def test_redirections_are_not_sleep_operands(self):
        for command in ("sleep 60 >/dev/null 2>&1", "sleep 60 > /dev/null",
                        "sleep 60 2>&1", "sleep 60s>log", "sleep 2m >> out.log"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.DENY)
        for command in ("sleep 1 2>err", "sleep 29 >/dev/null", "sleep 1 < input"):
            with self.subTest(command=command):
                self.assertEqual(self.decide(command), guard.ALLOW)

    def test_pipelines_and_lists_are_split(self):
        self.assertEqual(self.decide("make build && sleep 45"), guard.DENY)
        self.assertEqual(self.decide("make build | tee log; sleep 1"), guard.ALLOW)
        self.assertEqual(self.decide("sleep 45 || echo failed"), guard.DENY)

    def test_deny_payload_names_the_blocking_waits(self):
        verdict = self.deny("sleep 120")
        text = " ".join(verdict["suggestions"])
        self.assertIn("check --wait", text)
        self.assertIn("wait_for_file.py", text)
        self.assertIn("wait_pane.py", text)
        self.assertIn("terminal wait", text)
        self.assertIn("sleep 120", verdict["reason"])

    def test_unreadable_command_fails_open(self):
        with patch.object(guard, "_evaluate",
                          side_effect=RuntimeError("boom")):
            verdict = guard.evaluate("sleep 999")
        self.assertEqual(verdict["decision"], guard.ALLOW)
        self.assertIn("boom", verdict["error"])

    def test_evaluate_never_raises_on_odd_input(self):
        for command in ("", "   ", ";;;", "(((", "sleep " + "9" * 5000):
            with self.subTest(command=command[:40]):
                verdict = guard.evaluate(command)
                self.assertIn(verdict["decision"], (guard.ALLOW, guard.DENY))

    def test_cli_json_and_explain(self):
        env = {"PYTHONPATH": str(SWARM), "PATH": "/usr/bin:/bin"}
        for command, expected in (("sleep 60", "deny"), ("sleep 2", "allow")):
            done = subprocess.run(
                [sys.executable, "-B", str(SWARM / "sleep_guard.py"), "--command", command],
                capture_output=True, text=True, env=env, cwd=str(SWARM))
            self.assertEqual(done.returncode, 0)
            self.assertEqual(json.loads(done.stdout)["decision"], expected)
        done = subprocess.run(
            [sys.executable, "-B", str(SWARM / "sleep_guard.py"), "--command", "sleep 60",
             "--explain"], capture_output=True, text=True, env=env, cwd=str(SWARM))
        self.assertIn("refused:", done.stdout)
        self.assertIn("check --wait", done.stdout)


if __name__ == "__main__":
    unittest.main()
