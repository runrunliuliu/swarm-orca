"""AE-16 end-to-end: two *native* transcript formats through the real adapters,
collector and detectors — not normalized fixtures.

codex rollout (``session_meta``/``response_item`` envelope with ``custom_tool_call``
scripts) and pi v3 transcripts both feed ``collect_sessions`` → ``detect_all``.
Positive and negative cases are asserted per format so a detector that only works
on synthetic normalized steps cannot pass.
"""

import json
import tempfile
import unittest
from pathlib import Path

import auto_evolve_efficiency_collect as collect
import auto_evolve_efficiency_detect as detect
import session_adapters as adapters
from session_fixtures import WORKTREE, iso, write_jsonl

TASK_KEY = 'e' * 64


def codex_records(tool_records):
    """Minimal codex rollout envelope around caller-supplied response_items."""
    records = [
        {"timestamp": iso(1000), "ordinal": 0, "type": "session_meta",
         "payload": {"session_id": "cx-1", "id": "cx-1", "cwd": WORKTREE,
                     "runtime_workspace_roots": [WORKTREE], "originator": "codex",
                     "thread_source": "user", "source": "cli"}},
        {"timestamp": iso(1001), "ordinal": 1, "type": "event_msg",
         "payload": {"type": "task_started", "turn_id": "T", "started_at": 1001}},
    ]
    records.extend(tool_records)
    records.append({"timestamp": iso(1200), "ordinal": 900, "type": "event_msg",
                    "payload": {"type": "task_complete", "turn_id": "T",
                                "duration_ms": 200000, "completed_at": 1200}})
    return records


def exec_script(call_id, script, output_text, at=1010):
    """One `custom_tool_call` exec script plus its paired output record."""
    return [
        {"timestamp": iso(at), "ordinal": at, "type": "response_item",
         "payload": {"type": "custom_tool_call", "name": "exec", "call_id": call_id,
                     "input": script}},
        {"timestamp": iso(at + 1), "ordinal": at + 1, "type": "response_item",
         "payload": {"type": "custom_tool_call_output", "call_id": call_id,
                     "output": [{"type": "input_text", "text": output_text}]}},
    ]


def exec_out(body, wall="1.0"):
    """The measured codex exec envelope: Script head + Wall time + Output: body."""
    return "Script completed\nWall time %s seconds\nOutput:\n%s" % (wall, body)


def wait_call(call_id, cell, output_text, at):
    return [
        {"timestamp": iso(at), "ordinal": at, "type": "response_item",
         "payload": {"type": "function_call", "name": "wait", "call_id": call_id,
                     "arguments": json.dumps({"cell_id": cell, "yield_time_ms": 500})}},
        {"timestamp": iso(at + 1), "ordinal": at + 1, "type": "response_item",
         "payload": {"type": "function_call_output", "call_id": call_id,
                     "output": [{"type": "input_text", "text": output_text}]}},
    ]


def pi_records(tool_calls):
    """pi v3 transcript: session header, user message, assistant toolCalls, results."""
    records = [{"type": "session", "version": 3, "id": "pi-1", "timestamp": iso(1000),
                "cwd": WORKTREE},
               {"type": "message", "id": "u1", "parentId": None, "timestamp": iso(1001),
                "message": {"role": "user",
                            "content": [{"type": "text", "text": "do the task"}]}}]
    for position, (name, arguments, result_text, is_error) in enumerate(tool_calls):
        call_id = "pc%d" % position
        records.append({"type": "message", "id": "a%d" % position,
                        "parentId": "u1" if position == 0 else "a%d" % (position - 1),
                        "timestamp": iso(1010 + position * 2),
                        "message": {"role": "assistant",
                                    "content": [{"type": "toolCall", "id": call_id,
                                                 "name": name, "arguments": arguments}]}})
        result = {"role": "toolResult", "toolCallId": call_id, "toolName": name,
                  "isError": bool(is_error),
                  "content": [{"type": "text", "text": result_text}]}
        records.append({"type": "message", "id": "t%d" % position,
                        "parentId": "a%d" % position,
                        "timestamp": iso(1011 + position * 2),
                        "message": result})
    return records


class CodexEndToEndTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def collect_codex(self, records):
        path = write_jsonl(self.root / "cx" / "rollout-1.jsonl",
                           codex_records(records))
        session = adapters.parse_codex_rollout(str(path), "codex")
        return collect.collect_sessions([session], task_key=TASK_KEY)

    def test_identical_reads_with_different_wall_time_hit(self):
        # The same `cat` twice; only the volatile Wall time differs → verified hit.
        script = 'await tools.exec_command({cmd:"cat src/x.py"});'
        records = exec_script("r1", script, exec_out("alpha\nbeta", "1.1"))
        records += exec_script("r2", script, exec_out("alpha\nbeta", "7.7"), at=1020)
        document = self.collect_codex(records)
        result = detect.detect("duplicate_read", document)
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["candidates"][0]["reads"], 2)

    def test_different_content_is_not_a_duplicate(self):
        records = exec_script("r1", 'await tools.exec_command({cmd:"cat a"});',
                              exec_out("content a"))
        records += exec_script("r2", 'await tools.exec_command({cmd:"cat b"});',
                               exec_out("content b"), at=1020)
        document = self.collect_codex(records)
        result = detect.detect("duplicate_read", document)
        # Different paths never group; identical-scope divergence would be pending.
        self.assertEqual(result["status"], "miss")

    def test_failed_and_shared_reads_stay_unverified(self):
        # A failed read (non-zero exit inside the envelope) has no content digest.
        bad = exec_out("boom", "1.0") + "\nProcess exited with code 1"
        records = exec_script("r1", 'await tools.exec_command({cmd:"cat f"});', bad)
        # A two-command script shares one output: unattributable → unknown.
        records += exec_script(
            "r2",
            'await Promise.allSettled([tools.exec_command({cmd:"cat f"}),'
            'tools.exec_command({cmd:"cat g"})]);',
            exec_out("shared"), at=1020)
        document = self.collect_codex(records)
        result = detect.detect("duplicate_read", document)
        self.assertIn(result["status"], ("pending_verification", "insufficient_evidence"))

    def test_wait_polls_same_cell_unchanged_output(self):
        running = ("Script running with cell ID 9\nWall time 0.5 seconds\n"
                   "Output:\nstill waiting\n")
        records = wait_call("w1", "cell-9", running, 1030)
        records += wait_call("w2", "cell-9", running.replace("0.5", "0.9"), 1040)
        records += wait_call("w3", "cell-9", running.replace("0.5", "1.4"), 1050)
        document = self.collect_codex(records)
        # K unset: counts only. K=3 without a deadline proof: pending, not a hit.
        observed = detect.detect("no_progress_poll", document)
        self.assertEqual(observed["status"], "observed")
        pending = detect.detect("no_progress_poll", document,
                                policy={"k": 3})
        self.assertEqual(pending["status"], "pending_verification")
        proven = detect.detect("no_progress_poll", document,
                               policy={"k": 3, "proof": True})
        self.assertEqual(proven["status"], "hit")
        self.assertEqual(proven["candidates"][0]["object"], "cell-9")

    def test_observation_fields_and_observers_on_codex(self):
        # P0-2/P1 contract: generic observation facts reach step detail on the
        # real codex path, and both observers answer without touching hit gates.
        records = exec_script("o1", 'await tools.exec_command({cmd:"cat f"});',
                              exec_out("x" * 20_000, "2.0"))
        records += exec_script(
            "o2",
            'await Promise.allSettled([tools.exec_command({cmd:"cat a"}),'
            'tools.exec_command({cmd:"cat b"})]);',
            exec_out("shared"), at=1020)
        document = self.collect_codex(records)
        steps = [s for a in document["attempts"] for s in a["steps"]
                 if s["kind"] == "tool"]
        scopes = sorted(s["detail"]["measurementScope"] for s in steps)
        self.assertIn("script", scopes)
        self.assertEqual(scopes.count("inner"), 2)
        wrapper = next(s for s in steps
                       if s["detail"]["measurementScope"] == "script")
        self.assertEqual(wrapper["detail"]["recordedOutputBytes"],
                         len("shared".encode()))
        self.assertEqual(wrapper["detail"]["toolWallMs"], 1000)
        inner = [s for s in steps
                 if s["detail"]["measurementScope"] == "inner"]
        self.assertTrue(all(s["detail"]["recordedOutputBytes"] is None
                            for s in inner))
        self.assertTrue(all(s["detail"]["outcome"] == "unknown"
                            for s in inner))
        large = detect.detect("large_output", document)
        self.assertEqual(large["status"], "observed")
        self.assertGreaterEqual(large["counts"]["withOutputBytes"], 2)
        waits = detect.detect("long_wait_or_sleep", document)
        self.assertIn(waits["status"], ("observed", "insufficient_evidence"))

    def test_changed_poll_output_breaks_the_series(self):
        base = "Script running with cell ID 9\nWall time 0.5 seconds\nOutput:\nstate A\n"
        records = wait_call("w1", "cell-9", base, 1030)
        records += wait_call("w2", "cell-9", base.replace("state A", "state B"), 1040)
        records += wait_call("w3", "cell-9", base.replace("state A", "state B"), 1050)
        document = self.collect_codex(records)
        result = detect.detect("no_progress_poll", document,
                               policy={"k": 3, "proof": True})
        # w1 differs from w2/w3: no run of 3 unchanged → miss, not hit.
        self.assertEqual(result["status"], "miss")


class PiEndToEndTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def collect_pi(self, records):
        path = write_jsonl(self.root / "pi" / "s.jsonl", records)
        session = adapters.parse_pi(str(path))
        return collect.collect_sessions([session], task_key=TASK_KEY)

    def test_identical_reads_hit_and_error_read_does_not(self):
        read_args = {"file_path": "src/x.py", "offset": 1, "limit": 40}
        records = pi_records([
            ("Read", read_args, "line1\nline2", False),
            ("Read", read_args, "line1\nline2", False),
            ("Read", dict(read_args, offset=50), "err", True),
        ])
        document = self.collect_pi(records)
        result = detect.detect("duplicate_read", document)
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["candidates"][0]["reads"], 2)

    def test_verbatim_text_is_not_unwrapped(self):
        # A pi result that *looks* like a codex envelope is content, hashed as-is:
        # two identical wrapper-shaped texts still hit, proving no trimming happened
        # only in the sense that both sides saw the same bytes.
        text = "Script completed\nWall time 1.0 seconds\nOutput:\nsame"
        read_args = {"file_path": "f", "offset": 1}
        records = pi_records([
            ("Read", read_args, text, False),
            ("Read", read_args, text, False),
        ])
        document = self.collect_pi(records)
        self.assertEqual(detect.detect("duplicate_read", document)["status"], "hit")

    def test_orchestration_check_poll_hits_with_proof(self):
        command = "orca orchestration check --wait --timeout-ms 1000 --json"
        records = pi_records([
            ("bash", {"command": command}, '{"messages": []}', False),
            ("bash", {"command": command}, '{"messages": []}', False),
            ("bash", {"command": command}, '{"messages": []}', False),
        ])
        document = self.collect_pi(records)
        result = detect.detect("no_progress_poll", document,
                               policy={"k": 3, "proof": True})
        self.assertEqual(result["status"], "hit")

    def test_observation_fields_and_observers_on_pi(self):
        # Same contract on the pi path: verbatim bytes, outcome, no wall clock.
        records = pi_records([
            ("bash", {"command": "cat f"}, "y" * 16_000, False),
            ("bash", {"command": "false"}, "boom", True),
        ])
        document = self.collect_pi(records)
        steps = [s for a in document["attempts"] for s in a["steps"]
                 if s["kind"] == "tool"]
        self.assertEqual(len(steps), 2)
        ok, bad = steps
        self.assertEqual(ok["detail"]["recordedOutputBytes"],
                         len(("y" * 16_000).encode()))
        self.assertEqual(ok["detail"]["outcome"], "ok")
        self.assertIsNone(ok["detail"]["toolWallMs"])
        self.assertEqual(bad["detail"]["outcome"], "failed")
        # Failed calls keep their recorded bytes (failure stats need them);
        # only the content identity is suppressed.
        self.assertEqual(bad["detail"]["recordedOutputBytes"],
                         len("boom".encode()))
        large = detect.detect("large_output", document)
        self.assertEqual(large["status"], "observed")
        self.assertEqual(large["counts"]["withOutputBytes"], 2)
        self.assertEqual(large["counts"]["totalOutputBytes"],
                         len(("y" * 16_000).encode()) + len("boom".encode()))
        waits = detect.detect("long_wait_or_sleep", document)
        self.assertIn(waits["status"], ("observed", "insufficient_evidence"))

    def test_plain_repeated_command_is_not_a_poll(self):
        # Same command + same output thrice, but it is an ordinary exec/search —
        # not a status query, so no polling series may form.
        records = pi_records([
            ("bash", {"command": "ls -la"}, "total 0", False),
            ("bash", {"command": "ls -la"}, "total 0", False),
            ("bash", {"command": "ls -la"}, "total 0", False),
        ])
        document = self.collect_pi(records)
        result = detect.detect("no_progress_poll", document,
                               policy={"k": 3, "proof": True})
        self.assertNotEqual(result["status"], "hit")


if __name__ == "__main__":
    unittest.main()
