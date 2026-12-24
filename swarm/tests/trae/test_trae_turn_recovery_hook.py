import concurrent.futures
from io import StringIO
import json
import os
from pathlib import Path
import shlex
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import trae_turn_recovery_hook as hook


ERRORS = {
    993: {"message": "Model response timeout, please try again later. (993)", "trae_error_info": "other"},
    992: {"message": "(992) Model response failed, please try again later."},
}


def rollout(kind="task_complete", turn="turn-1", ordinal=1, **payload):
    return {"type": "event_msg", "ordinal": ordinal,
            "payload": {"type": kind, "turn_id": turn, **payload}}


class TurnRecoveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.state = self.root / "state"
        self.transcript = self.root / "rollout.jsonl"
        self.now = 10000
        env = patch.dict(os.environ, {"SWARM_TURN_RECOVERY_STATE_DIR": str(self.state)})
        env.start()
        os.environ.pop("SWARM_TURN_RECOVERY_MODE", None)
        self.addCleanup(env.stop)
        clock = patch.object(hook.time, "time", side_effect=lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)

    def configure(self, **config):
        self.state.mkdir(exist_ok=True)
        (self.state / "config.json").write_text(json.dumps(config))

    def append(self, *rows):
        with self.transcript.open("ab") as out:
            for row in rows:
                out.write(json.dumps(row).encode() + b"\n" if isinstance(row, dict) else row)

    def event(self, name="Stop", turn="turn-1", **extra):
        return {"hook_event_name": name, "session_id": "private-session", "turn_id": turn,
                "transcript_path": str(self.transcript), **extra}

    def deliver(self, event, runner=None):
        return hook.run_hook(event, runner)

    def invoke(self, event, *args):
        body = json.dumps(event) if isinstance(event, dict) else event
        with patch("sys.stdin", StringIO(body)), patch("sys.stdout", StringIO()) as stdout:
            self.assertEqual(hook.main(list(args)), 0)
        return json.loads(stdout.getvalue()) if stdout.getvalue() else None

    def events(self):
        return [json.loads(line) for line in (self.state / "events.jsonl").read_text().splitlines()]

    def session_file(self):
        return next((self.state / "sessions").glob("*.json"))

    def test_default_observe_and_mode_precedence(self):
        self.append(rollout(error=ERRORS[993]))
        self.assertEqual(self.invoke(self.event()), {})
        self.assertEqual(self.events()[-1]["decision"], "observed")
        self.assertFalse((self.state / "claims").exists())
        self.invoke("", "--set-mode", "action")
        with patch.dict(os.environ, {"SWARM_TURN_RECOVERY_MODE": "off"}):
            before = (self.state / "events.jsonl").read_bytes()
            self.assertEqual(self.invoke(self.event()), {})
            self.assertEqual((self.state / "events.jsonl").read_bytes(), before)
        with patch.dict(os.environ, {"SWARM_TURN_RECOVERY_MODE": "observe"}):
            self.assertEqual(self.invoke(self.event()), {})
        self.assertEqual(self.invoke(self.event())["decision"], "block")

    def test_structured_stop_only_accepts_gateway_error_codes(self):
        self.configure(mode="action")
        cases = [(ERRORS[993], 993), ({"code": "992"}, 992), (None, None),
                 ({"message": "Model response failed (991)"}, None),
                 ({"message": "Unrelated error (993)"}, None), ("another error", None)]
        for index, (error, expected) in enumerate(cases):
            with self.subTest(error=error):
                self.now += 11
                result = self.invoke(self.event(turn=f"turn-{index}", transcript_path=None, error=error))
                if expected:
                    self.assertIn(f"({expected})", result["reason"])
                else:
                    self.assertEqual(result, {})

    def test_strict_coordinator_transcript_is_never_acted_on(self):
        self.configure(mode="action")
        self.append({"type": "response_item", "payload": {"role": "user", "content": [
            {"type": "input_text", "text": "Strict Coordinator bootstrap: short native prompt"}]}},
            {"type": "turn_context", "payload": {"turn_id": "turn-1"}},
            rollout(error=ERRORS[993]))
        self.assertEqual(self.invoke(self.event()), {})
        self.assertEqual(self.events()[-1]["decision"], "ignored")
        self.assertEqual(self.events()[-1]["detail"], "strict_coordinator_session")
        self.assertFalse((self.state / "claims").exists())

    def test_tail_checks_turn_identity_and_refuses_superseded_or_partial_completion(self):
        self.configure(mode="action")
        start = rollout("task_started", turn="turn-2")
        good = rollout(error=None, last_agent_message="done", turn="turn-2")
        failure = rollout(error=ERRORS[993])
        for suffix, turn in (([], "other"), ([start], "turn-1"), ([good], "turn-1"),
                             ([b'{"type":'], "turn-1"), ([rollout(error=None)], "turn-1")):
            with self.subTest(suffix=suffix, turn=turn):
                self.transcript.write_bytes(b"")
                self.append(failure, *suffix)
                self.assertEqual(self.invoke(self.event(turn=turn)), {})
        self.assertEqual(self.invoke({"hook_event_name": "Stop", "turn_id": "turn-1",
                                      "session_id": "private-session"}), {})
        self.assertEqual(self.invoke(self.event(transcript_path=None)), {})
        self.assertFalse((self.state / "claims").exists())

        self.transcript.write_bytes(b"")
        self.append({"type": "response_item", "payload": {"text": "x" * hook.TAIL_BYTES}},
                    failure)
        reason = self.invoke(self.event())["reason"]
        for phrase in ("git status --short", "git diff", "不得重复", "CI", "1/2"):
            self.assertIn(phrase, reason)

    def test_partial_turn_identity_can_be_bound_from_its_start(self):
        self.configure(mode="action")
        self.append(rollout("task_started"), rollout(turn=None, error=ERRORS[993]))
        self.assertEqual(self.invoke(self.event())["decision"], "block")
        self.append(rollout("task_started", turn="turn-2"))
        self.assertEqual(self.invoke(self.event(error=ERRORS[993])), {})

    def test_stop_reentry_is_driven_by_claim_and_respects_cap(self):
        self.configure(mode="action", min_action_interval_s=0)
        for index in range(1, 4):
            turn = f"turn-{index}"
            self.append(rollout(turn=turn, ordinal=index, error=ERRORS[992]))
            result = self.invoke(self.event(turn=turn, stop_hook_active=index == 1))
            if index <= 2:
                self.assertIn(f"{index}/2", result["reason"])
                self.assertEqual(self.invoke(self.event(turn=turn, stop_hook_active=True)), {})
                self.assertEqual(self.events()[-1]["detail"], "claimed")
            else:
                self.assertEqual(result, {})
                self.assertEqual(self.events()[-1]["decision"], "capped")
                self.assertEqual(json.loads(self.session_file().read_text())["state"], "manual_required")
        self.assertEqual(len(list((self.state / "claims").glob("*.json"))), 2)

    def test_claim_covers_transcript_arriving_after_structured_stop(self):
        self.configure(mode="action", min_action_interval_s=0)
        event = self.event(error=ERRORS[993], transcript_path=None)
        self.assertEqual(self.invoke(event)["decision"], "block")
        self.append(rollout(ordinal=93, error=ERRORS[993]))
        self.assertEqual(self.invoke(self.event()), {})
        self.assertEqual(self.events()[-1]["detail"], "claimed")

    def test_episode_resets_only_after_success_or_ttl(self):
        self.configure(mode="action", max_continuations=1, min_action_interval_s=0)
        self.append(rollout(error=ERRORS[993]))
        self.assertEqual(self.invoke(self.event())["decision"], "block")
        self.assertEqual(self.invoke(self.event("UserPromptSubmit", turn="turn-2")), {})
        self.append(rollout(turn="turn-2", ordinal=2, error=ERRORS[992]))
        self.assertEqual(self.invoke(self.event(turn="turn-2")), {})
        self.append(rollout(turn="turn-3", ordinal=3, error=None, last_agent_message="  "),
                    rollout(turn="turn-4", ordinal=4, error=ERRORS[993]))
        self.assertEqual(self.invoke(self.event(turn="turn-4")), {})

        # A successful turn missed by the hook is still visible between two failures.
        self.append(rollout(turn="turn-5", ordinal=5, error=None, last_agent_message="finished"),
                    rollout(turn="turn-6", ordinal=6, error=ERRORS[992]))
        self.assertIn("1/2", self.invoke(self.event(turn="turn-6"))["reason"])
        self.now += hook.TTL_S + 1
        self.append(rollout(turn="turn-7", ordinal=7, error=ERRORS[993]))
        self.assertIn("1/2", self.invoke(self.event(turn="turn-7"))["reason"])
        self.assertEqual([entry["detail"] for entry in self.events() if entry["decision"] == "reset"],
                         ["successful_completion", "ttl"])

    def test_action_interval_suppresses_hot_errors(self):
        self.configure(mode="action")
        self.append(rollout(error=ERRORS[993]))
        self.assertEqual(self.invoke(self.event())["decision"], "block")
        self.append(rollout(turn="turn-2", ordinal=2, error=ERRORS[993]))
        self.now += 9
        self.assertEqual(self.invoke(self.event(turn="turn-2")), {})
        self.assertEqual(self.events()[-1]["detail"], "min_action_interval")
        self.now += 1
        self.assertIn("2/2", self.invoke(self.event(turn="turn-2"))["reason"])

    def test_post_model_request_observes_without_triggering_default_transport(self):
        self.configure(mode="action")
        self.append(rollout(error=ERRORS[993]))
        event = self.event("PostModelRequest", status="failed", error=ERRORS[993],
                           prompt="do not store prompt")
        self.assertEqual(self.invoke(event), {})
        row = self.events()[-1]
        self.assertEqual((row["error_code"], row["decision"]), (993, "observed"))
        self.assertIn("error_shape=object", row["detail"])
        self.assertFalse((self.state / "claims").exists())
        self.assertEqual(self.invoke(self.event())["decision"], "block")

    def test_opt_in_queue_requires_terminal_evidence_and_serializes_stop_and_post(self):
        self.configure(mode="action", transport="queue", queue_bin="mock-cli")
        self.append(rollout("task_started"))
        thread_id = "session with ' punctuation"
        post = self.event("PostModelRequest", status="failed", error=ERRORS[993], session_id=thread_id)
        stop = self.event(session_id=thread_id)
        runner = Mock(return_value=subprocess.CompletedProcess([], 0))
        self.assertEqual(self.deliver(post, runner), {})
        runner.assert_not_called()
        self.append(rollout(error=ERRORS[993]))
        with concurrent.futures.ThreadPoolExecutor() as executor:
            results = executor.map(lambda event: self.deliver(event, runner), [post, stop, post, stop])
            self.assertEqual(list(results), [{}] * 4)
        runner.assert_called_once()
        args, kwargs = runner.call_args
        self.assertEqual(args[0][:5], ["mock-cli", "queue", "--thread", thread_id, "--message"])
        self.assertEqual(len(args[0]), 6)
        self.assertIn("1/2", args[0][-1])
        self.assertEqual(kwargs["timeout"], 20)
        self.assertFalse(kwargs["check"])
        self.assertNotIn("shell", kwargs)
        self.assertEqual(sum(entry["decision"] == "action" for entry in self.events()), 1)

    def test_queue_failures_keep_claim_and_record_only_outcome(self):
        self.configure(mode="action", transport="queue", min_action_interval_s=0)
        failures = ((subprocess.TimeoutExpired(["private"], 20), "timeout"), (3, "exit_3"))
        for index, (failure, detail) in enumerate(failures):
            turn = f"turn-{index}"
            self.append(rollout(turn=turn, ordinal=index, error=ERRORS[993]))
            runner = (Mock(side_effect=failure) if isinstance(failure, Exception)
                      else Mock(return_value=subprocess.CompletedProcess([], failure)))
            self.assertEqual(self.deliver(self.event(turn=turn), runner), {})
            self.assertEqual(self.events()[-1]["detail"], detail)
            self.assertEqual(self.deliver(self.event(turn=turn), runner), {})
            runner.assert_called_once()

    def test_private_state_and_quarantine_fail_open(self):
        self.configure(mode="action", min_action_interval_s=0)
        self.append(rollout(error={**ERRORS[993], "debug": "private-error-detail"}))
        event = self.event(prompt="private-prompt", tool_response="private-tool-output",
                           cwd="/private-do-not-record")
        fsync = os.fsync
        synced = []

        def recording_fsync(fd):
            synced.append(stat.S_IFMT(os.fstat(fd).st_mode))
            fsync(fd)

        with patch.object(hook.os, "fsync", side_effect=recording_fsync):
            self.assertEqual(self.invoke(event)["decision"], "block")
        self.assertIn(stat.S_IFREG, synced)
        self.assertIn(stat.S_IFDIR, synced)
        files = [self.session_file(), self.state / "events.jsonl", *(self.state / "claims").iterdir()]
        for path in files:
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertNotIn("private", path.read_text())
        for path in (self.state, self.state / "claims", self.state / "sessions"):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)
        session_file = self.session_file()
        session_file.write_text('{"corrupt":')
        self.append(rollout(turn="turn-2", ordinal=2, error=ERRORS[992]))
        self.assertEqual(self.invoke(self.event(turn="turn-2")), {})
        self.assertEqual(self.events()[-1]["decision"], "hook_error")
        self.assertFalse(session_file.exists())
        self.assertTrue(session_file.with_suffix(".corrupt").exists())
        self.assertEqual(self.invoke(self.event(turn="turn-2")), {})
        self.assertEqual(self.invoke("{bad input"), {})
        self.assertEqual(self.events()[-1]["decision"], "hook_error")

    def test_installer_preserves_mixed_groups_and_refuses_project_paths(self):
        path = self.root / "hooks.json"
        hooks = {"Stop": [{"matcher": "external", "hooks": [
            {"type": "command", "command": "third-party-command"},
            {"type": "command", "command": "sh -c 'python3 /old/" + hook.MARKER + "'"},
            {"type": "command", "command": "python3 /old/" + hook.MARKER},
        ]}], "SessionStart": [{"hooks": [{"type": "command", "command": "external-start"}]}]}
        path.write_text(json.dumps({"description": "keep", "hooks": hooks}))
        fragment = self.invoke("", "--print-config")
        self.invoke("", "--install", "--hooks-path", str(path), "--mode", "observe")
        before = path.read_bytes()
        self.invoke("", "--install", "--hooks-path", str(path))
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        result = json.loads(before)
        self.assertEqual(result["description"], "keep")
        self.assertEqual(result["hooks"]["SessionStart"], hooks["SessionStart"])
        self.assertEqual(result["hooks"]["Stop"][0]["hooks"], hooks["Stop"][0]["hooks"][:2])
        self.assertEqual(result["hooks"]["Stop"][1:], fragment["hooks"]["Stop"])
        self.assertEqual(result["hooks"]["PostModelRequest"], fragment["hooks"]["PostModelRequest"])
        stop = fragment["hooks"]["Stop"][0]["hooks"][0]
        post = fragment["hooks"]["PostModelRequest"][0]["hooks"][0]
        self.assertTrue(Path(shlex.split(stop["command"])[-1]).is_absolute())
        self.assertEqual((stop["timeout"], post["timeout"], post["async"]), (30, 10, True))
        project = self.root / "project"
        project.mkdir()
        (project / ".git").write_text("gitdir: elsewhere\n")
        (self.root / "alias").symlink_to(project, target_is_directory=True)
        project_path = self.root / "alias" / ".trae/cli/hooks.json"
        with patch("sys.stderr", StringIO()):
            self.assertEqual(hook.main(["--install", "--hooks-path", str(project_path)]), 1)
        self.assertFalse(project_path.parent.exists())


if __name__ == "__main__":
    unittest.main()
