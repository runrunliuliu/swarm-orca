"""Mentor-mode checkpoint helper: verified send, bounded wait, whole-batch ACK.

The subject is `skills/mentor-mode/scripts/checkpoint.py`, loaded by path like
the other skill scripts. The `orca` CLI is replaced by
`tests/fixtures/mentor-checkpoint/fake_orca.py`, an executable that implements
the real routing and receipt contract (handle->Run binding, run-mismatch
refusal, FIFO deliveries replayed until ACK, `--retry-request` idempotence,
`request-show`), so these tests exercise the boundaries the issue is about —
a refused send must never reach the wait — instead of a stubbed success.
"""

import importlib.util
import io
import json
import os
from contextlib import redirect_stdout
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

SWARM = Path(__file__).resolve().parents[2]
SCRIPT = SWARM / "skills" / "mentor-mode" / "scripts" / "checkpoint.py"
FIXTURE = SWARM / "tests" / "fixtures" / "mentor-checkpoint" / "fake_orca.py"


def _load():
    spec = importlib.util.spec_from_file_location("mentor_checkpoint", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(SWARM))
    try:
        spec.loader.exec_module(module)
    finally:
        sys.path.remove(str(SWARM))
    return module


checkpoint = _load()

HANDLES = {
    "term_worker": {"run": "run_worker"},
    "term_mentor": {"run": "run_mentor"},
    "term_lost": {"live": True},
}


class CheckpointCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state_path = Path(self.temp.name) / "orca-state.json"
        self.state_path.write_text(json.dumps({
            "seq": 0, "handles": dict(HANDLES), "mailboxes": {}, "requests": {},
            "by_id": {}, "log": []}))
        self.env = patch.dict(os.environ, {
            "FAKE_ORCA_STATE": str(self.state_path),
            "FAKE_ORCA_SELF_MAILBOX": "run:run_worker",
        })
        self.env.start()
        self.addCleanup(self.env.stop)
        # Fault-injection flags must not leak into later cases.
        for var in ("FAKE_ORCA_LOSE_SEND_RESPONSE", "FAKE_ORCA_RECEIPT_NO_MESSAGE_ID",
                    "FAKE_ORCA_REQUEST_STATE", "FAKE_ORCA_ACK_FAIL"):
            os.environ.pop(var, None)

    def run_helper(self, *argv):
        out = io.StringIO()
        with redirect_stdout(out):
            code = checkpoint.main(["--cli", str(FIXTURE), *argv])
        text = out.getvalue().strip()
        return code, json.loads(text) if text else None

    def run_fixture(self, *argv):
        import subprocess
        completed = subprocess.run(
            [str(FIXTURE), *argv, "--json"], capture_output=True, text=True,
            env=dict(os.environ))
        return completed.returncode, json.loads(completed.stdout)

    def state(self):
        return json.loads(self.state_path.read_text())

    def messages_to(self, addr):
        box = self.state()["mailboxes"].get(addr, {})
        by_id = self.state()["by_id"]
        return [by_id[mid] for mid in box.get("messages", [])]

    def log(self):
        return self.state()["log"]

    def send(self, **overrides):
        argv = ["send", "--to", "term_mentor", "--checkpoint", "plan-gate",
                "--body", "checkpoint: plan-gate\nfiles: a.py", "--from", "term_worker"]
        for key, value in overrides.items():
            argv += ["--" + key.replace("_", "-"), str(value)]
        return self.run_helper(*argv)

    def reply(self, message_id, body, sender="term_mentor"):
        return self.run_fixture(
            "orchestration", "reply", "--id", message_id, "--from", sender,
            "--body", body)

    def await_(self, checkpoint_name="plan-gate", peer="term_mentor",
               thread=None, timeout_ms=5000, extra=()):
        argv = ["await", "--peer", peer, "--checkpoint", checkpoint_name,
                "--timeout-ms", str(timeout_ms), *extra]
        if thread:
            argv += ["--thread", thread]
        return self.run_helper(*argv)


class SendTests(CheckpointCase):
    def test_send_queued_through_peer_handle_without_run(self):
        code, out = self.send(thread_id="cp-plan-gate-r1")
        self.assertEqual(code, 0)
        self.assertEqual(out["state"], "queued")
        self.assertEqual(out["message"]["to_handle"], "run:run_mentor")
        self.assertTrue(out["message"]["id"])
        sends = [entry for entry in self.log() if "send" in entry]
        self.assertEqual(len(sends), 1)
        # The paired Run id is identity, never a --run recipient constraint.
        self.assertNotIn("--run", sends[0])
        self.assertEqual(len(self.messages_to("run:run_mentor")), 1)

    def test_wrong_explicit_run_is_refused_and_never_waits(self):
        # Reproduce the incident trigger at the routing boundary: naming the
        # sender's own Run while addressing the Mentor handle is refused.
        code, receipt = self.run_fixture(
            "orchestration", "send", "--to", "term_mentor", "--run", "run_worker",
            "--subject", "checkpoint:plan-gate", "--body", "plan", "--json")
        self.assertEqual(code, 1)
        self.assertFalse(receipt["ok"])
        self.assertEqual(receipt["error"]["code"], "recipient_run_mismatch")
        self.assertEqual(self.messages_to("run:run_mentor"), [])
        self.assertFalse(any("check" in entry for entry in self.log()))
        # Correct addressing enqueues exactly once afterwards.
        code, out = self.send()
        self.assertEqual((code, out["state"]), (0, "queued"))
        self.assertEqual(len(self.messages_to("run:run_mentor")), 1)

    def test_rejected_send_returns_error_and_target_without_waiting(self):
        code, out = self.send(to="term_ghost")
        self.assertEqual(code, checkpoint.EXIT_REJECTED)
        self.assertEqual(out["state"], "rejected")
        self.assertEqual(out["code"], "terminal_not_found")
        self.assertEqual(out["target"], "term_ghost")
        self.assertFalse(any("check" in entry for entry in self.log()))

    def test_lost_response_is_reconciled_not_resent(self):
        rid = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
        os.environ["FAKE_ORCA_LOSE_SEND_RESPONSE"] = "1"
        code, out = self.send(request_id=rid)
        self.assertEqual(code, 0)
        self.assertEqual(out["state"], "queued")
        self.assertTrue(out.get("reconciled"))
        self.assertEqual(out["reconcile"]["request_state"], "completed")
        self.assertEqual(len(self.messages_to("run:run_mentor")), 1)
        # Replaying the same request id returns the same message, not a duplicate.
        os.environ.pop("FAKE_ORCA_LOSE_SEND_RESPONSE")
        code, replay = self.send(request_id=rid)
        self.assertEqual(code, 0)
        self.assertEqual(replay["state"], "queued")
        self.assertEqual(replay["message"]["id"], out["message"]["id"])
        self.assertEqual(len(self.messages_to("run:run_mentor")), 1)

    def test_unreadable_transport_stays_unknown(self):
        code, out = self.run_helper(
            "--cli", "/nonexistent/orca", "send", "--to", "term_mentor",
            "--checkpoint", "plan-gate", "--body", "plan")
        self.assertEqual(code, checkpoint.EXIT_UNKNOWN)
        self.assertEqual(out["state"], "unknown")
        self.assertEqual(self.messages_to("run:run_mentor"), [])

    def test_enqueue_only_handle_is_queued_with_warning(self):
        code, out = self.send(to="term_lost")
        self.assertEqual(code, 0)
        self.assertEqual(out["state"], "queued")
        self.assertEqual(out["message"]["to_handle"], "term_lost")
        self.assertEqual(out["delivery"], "enqueue_only")

    def test_retry_request_id_must_be_a_uuid(self):
        # The real CLI rejects non-UUID --retry-request values outright; the
        # fixture enforces the same shape so a bad id can never look queued.
        code, receipt = self.run_fixture(
            "orchestration", "send", "--to", "term_mentor",
            "--subject", "checkpoint:plan-gate", "--body", "plan",
            "--retry-request", "not-a-uuid", "--json")
        self.assertEqual(code, 1)
        self.assertFalse(receipt["ok"])
        self.assertEqual(receipt["error"]["code"], "invalid_argument")
        self.assertEqual(self.messages_to("run:run_mentor"), [])

    def test_missing_message_id_stays_unknown_even_when_completed(self):
        os.environ["FAKE_ORCA_RECEIPT_NO_MESSAGE_ID"] = "1"
        rid = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"
        code, out = self.send(request_id=rid)
        self.assertEqual(code, checkpoint.EXIT_UNKNOWN)
        self.assertEqual(out["state"], "unknown")
        self.assertEqual(out["reason"], "receipt_missing_message_id")
        # request-show returns the same id-less receipt: completed but
        # unverifiable, so it must not be promoted to queued.
        self.assertEqual(out["reconcile"]["request_state"], "completed")
        self.assertNotIn("reconciled", out)

    def test_pending_or_absent_request_show_stays_unknown(self):
        rid = "3c4d5e6f-7a8b-4c9d-0e1f-2a3b4c5d6e7f"
        os.environ["FAKE_ORCA_LOSE_SEND_RESPONSE"] = "1"
        os.environ["FAKE_ORCA_REQUEST_STATE"] = "pending"
        code, out = self.send(request_id=rid)
        self.assertEqual(code, checkpoint.EXIT_UNKNOWN)
        self.assertEqual(out["state"], "unknown")
        self.assertEqual(out["reconcile"]["request_state"], "pending")
        self.assertNotIn("reconciled", out)
        # A request id the server never saw is equally unconfirmable.
        lookup = checkpoint.reconcile_request(
            checkpoint.Cli(str(FIXTURE)),
            "4d5e6f7a-8b9c-4d0e-1f2a-3b4c5d6e7f8a")
        self.assertEqual(lookup["state"], "absent")


class AwaitTests(CheckpointCase):
    def post_and_answer(self, verdict="go", thread_id="cp-plan-gate-r1",
                        checkpoint_name="plan-gate"):
        code, sent = self.send(checkpoint=checkpoint_name, thread_id=thread_id)
        self.assertEqual(code, 0)
        self.assertEqual(sent["state"], "queued")
        code, receipt = self.reply(
            sent["message"]["id"],
            f"checkpoint: {checkpoint_name}\nverdict: {verdict}\nreason: ok")
        self.assertTrue(receipt["ok"])
        return sent

    def test_matching_verdict_releases_and_acks(self):
        sent = self.post_and_answer()
        code, out = self.await_(thread=sent["message"]["thread_id"])
        self.assertEqual(code, 0)
        self.assertEqual(out["state"], "verdict")
        self.assertEqual(out["verdict"], "go")
        self.assertEqual(out["message"]["from_handle"], "term_mentor")
        self.assertTrue(out["message"]["subject"].startswith("Re: checkpoint:plan-gate"))
        # The body is the review payload — verdict reason, evidence, plan text.
        self.assertIn("reason: ok", out["message"]["body"])
        self.assertTrue(out["ack"]["acknowledged"])
        # The delivery is consumed: a second wait sees an empty mailbox.
        code, again = self.await_(thread="cp-plan-gate-r1", timeout_ms=200)
        self.assertEqual(code, checkpoint.EXIT_TIMEOUT)

    def reset_state(self):
        self.state_path.write_text(json.dumps({
            "seq": 0, "handles": dict(HANDLES), "mailboxes": {}, "requests": {},
            "by_id": {}, "log": []}))

    def test_verdict_variants_are_reported_not_interpreted(self):
        for verdict in ("revise", "stop", "escalate"):
            with self.subTest(verdict=verdict):
                self.reset_state()
                self.post_and_answer(verdict=verdict)
                code, out = self.await_(thread="cp-plan-gate-r1")
                self.assertEqual(code, 0)
                self.assertEqual(out["state"], "verdict")
                self.assertEqual(out["verdict"], verdict)

    def test_thread_falls_back_to_message_id(self):
        code, sent = self.send()
        self.assertEqual(code, 0)
        self.reply(sent["message"]["id"],
                   "checkpoint: plan-gate\nverdict: go\nreason: ok")
        code, out = self.await_(thread=sent["message"]["id"])
        self.assertEqual(code, 0)
        self.assertEqual(out["verdict"], "go")

    def test_unrelated_threads_and_other_checkpoints_do_not_release(self):
        code, sent = self.send()
        self.assertEqual(code, 0)
        # Same peer, different checkpoint.
        self.reply(sent["message"]["id"],
                   "checkpoint: milestone\nverdict: go\nreason: other")
        # Right checkpoint, wrong sender.
        other = self.run_fixture(
            "orchestration", "send", "--to", "run:run_worker", "--from", "term_x",
            "--subject", "checkpoint:plan-gate", "--body", "verdict: go",
            "--type", "status", "--json")
        self.assertTrue(other[1]["ok"])
        code, out = self.await_(thread="cp-plan-gate-r1", timeout_ms=10000)
        self.assertEqual(code, checkpoint.EXIT_UNMATCHED)
        self.assertEqual(out["state"], "unmatched")
        self.assertEqual(len(out["messages"]), 2)
        self.assertTrue(out["ack"]["acknowledged"])
        # ACKed, so nothing is left to re-deliver.
        code, again = self.await_(thread="cp-plan-gate-r1", timeout_ms=200)
        self.assertEqual(code, checkpoint.EXIT_TIMEOUT)

    def test_checkpoint_post_without_verdict_is_reported_as_checkpoint(self):
        # Mentor side: the Worker's post itself is the awaited message.
        code, out = self.run_fixture(
            "orchestration", "send", "--to", "run:run_worker", "--from", "term_worker",
            "--subject", "checkpoint:stuck-scope", "--body", "checkpoint: stuck-scope\nevidence",
            "--type", "handoff", "--thread-id", "cp-stuck-1", "--json")
        self.assertTrue(out["ok"])
        # The Mentor side awaits with `any`: it cannot know the checkpoint name
        # before the post arrives.
        code, waited = self.await_(checkpoint_name="any", peer="term_worker",
                                   thread="cp-stuck-1")
        self.assertEqual(code, 0)
        self.assertEqual(waited["state"], "checkpoint")
        self.assertTrue(waited["ack"]["acknowledged"])

    def test_same_run_pairing_round_trip(self):
        # Default mentor pairing: Worker and Mentor share one Run, so neither
        # side passes scope flags and both resolve the same mailbox.
        self.state_path.write_text(json.dumps({
            "seq": 0,
            "handles": {"term_worker": {"run": "run_shared"},
                        "term_mentor": {"run": "run_shared"}},
            "mailboxes": {}, "requests": {}, "by_id": {}, "log": []}))
        os.environ["FAKE_ORCA_SELF_MAILBOX"] = "run:run_shared"
        code, sent = self.send(thread_id="cp-shared-r1")
        self.assertEqual((code, sent["state"]), (0, "queued"))
        self.assertEqual(sent["message"]["to_handle"], "run:run_shared")
        sends = [entry for entry in self.log() if "send" in entry]
        self.assertNotIn("--run", sends[0])
        # Mentor side: the Worker's post is the awaited message (`any`).
        code, post = self.await_(checkpoint_name="any", peer="term_worker",
                                 thread="cp-shared-r1", timeout_ms=2000)
        self.assertEqual((code, post["state"]), (0, "checkpoint"))
        self.assertIn("files: a.py", post["message"]["body"])
        code, receipt = self.reply(
            sent["message"]["id"],
            "checkpoint: plan-gate\nverdict: revise\nreason: tighten scope")
        self.assertTrue(receipt["ok"])
        code, out = self.await_(thread="cp-shared-r1", timeout_ms=2000)
        self.assertEqual((code, out["state"], out["verdict"]),
                         (0, "verdict", "revise"))
        self.assertIn("tighten scope", out["message"]["body"])

    def test_unacked_delivery_is_redelivered_not_dropped(self):
        self.post_and_answer()
        os.environ["FAKE_ORCA_ACK_FAIL"] = "1"
        code, out = self.await_(thread="cp-plan-gate-r1", timeout_ms=2000)
        self.assertEqual(code, 0)
        self.assertEqual(out["verdict"], "go")
        self.assertFalse(out["ack"]["acknowledged"])
        # The delivery stays outstanding: the next wait replays the same batch.
        os.environ.pop("FAKE_ORCA_ACK_FAIL")
        code, dup = self.await_(thread="cp-plan-gate-r1", timeout_ms=2000)
        self.assertEqual(code, 0)
        self.assertEqual(dup["message"]["id"], out["message"]["id"])
        self.assertTrue(dup["ack"]["acknowledged"])

    def test_same_thread_other_checkpoint_tag_does_not_release(self):
        # The reply inherits the checkpoint's thread id, but its body names a
        # different checkpoint — the tag is authoritative over the thread.
        code, sent = self.send(thread_id="cp-shared-thread")
        self.assertEqual(code, 0)
        code, receipt = self.reply(
            sent["message"]["id"],
            "checkpoint: milestone\nverdict: go\nreason: other checkpoint")
        self.assertTrue(receipt["ok"])
        reply_msg = receipt["result"]["message"]
        self.assertEqual(reply_msg["thread_id"], "cp-shared-thread")
        code, out = self.await_(thread="cp-shared-thread", timeout_ms=5000)
        self.assertEqual(code, checkpoint.EXIT_UNMATCHED)
        self.assertEqual(out["state"], "unmatched")
        self.assertEqual(len(out["messages"]), 1)
        self.assertIn("checkpoint: milestone", out["messages"][0]["body"])

    def test_timeout_is_never_a_pass(self):
        code, out = self.await_(timeout_ms=150)
        self.assertEqual(code, checkpoint.EXIT_TIMEOUT)
        self.assertEqual(out["state"], "timeout")

    def test_status_type_reply_wakes_the_wait(self):
        # Regression for the --types gap: verdicts arrive as `status`, which the
        # old hand-rolled filter dropped.
        code, sent = self.send()
        self.assertEqual(code, 0)
        code, receipt = self.reply(sent["message"]["id"],
                                   "checkpoint: plan-gate\nverdict: go\nreason: ok")
        self.assertTrue(receipt["ok"])
        reply_msg = receipt["result"]["message"]
        self.assertEqual(reply_msg["type"], "status")
        code, out = self.await_(thread="cp-plan-gate-r1", timeout_ms=2000)
        self.assertEqual(code, 0)
        self.assertEqual(out["verdict"], "go")


if __name__ == "__main__":
    unittest.main()
