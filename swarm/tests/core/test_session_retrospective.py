"""Discovery, intent, pointers, verdicts and the CLI: everything above the parsers."""

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from session_fixtures import WORKTREE, iso, pi_session, rollout, rollout_calls, write_jsonl
import session_retrospective as retrospective


class DiscoveryAndIntentTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        self.roots = {"pi": str(self.base / "pi"), "trae": str(self.base / "trae"),
                      "codex-ark": str(self.base / "codex")}

    def facts(self, issue="#89", **kwargs):
        kwargs.setdefault("roots", self.roots)
        return retrospective.build_facts(WORKTREE, issue=issue, **kwargs)

    def test_pi_slug_matches_the_worktree_and_its_subdirectory(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl", pi_session())
        sub = retrospective.pi_slug(WORKTREE)[:-2] + "-swarm--"
        write_jsonl(self.base / "pi" / sub / "b.jsonl",
                    pi_session(session_id="pi-2", cwd=WORKTREE + "/swarm"))
        write_jsonl(self.base / "pi" / retrospective.pi_slug("/scratch/elsewhere/x") / "c.jsonl",
                    pi_session(session_id="pi-other", cwd="/scratch/elsewhere/x"))
        facts = self.facts()
        ids = sorted(session["session_id"] for session in facts["sessions"])
        self.assertEqual(ids, ["pi-1", "pi-2"])

    def test_subagent_in_subdirectory_is_found_through_roots(self):
        write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl",
                    rollout(cwd=WORKTREE + "/swarm", thread_source="subagent", parent="P"))
        facts = self.facts(strict_intent=False)
        self.assertEqual([session["thread_source"] for session in facts["sessions"]], ["subagent"])

    def test_sibling_worktree_session_is_not_admitted(self):
        write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl",
                    rollout(cwd="/scratch/workspaces/swarm-orca/issue-89-other",
                            roots=["/scratch/workspaces/swarm-orca/issue-89-other"]))
        self.assertEqual(self.facts()["sessions"], [])

    def test_intent_mismatch_excludes_and_reports(self):
        write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl",
                    rollout(user_text="please review #7"))  # names a different issue
        facts = self.facts()
        self.assertEqual(facts["sessions"], [])
        self.assertEqual(facts["completeness"]["verdict"], "partial")
        self.assertEqual([item["reason"] for item in facts["completeness"]["excluded_sessions"]],
                         ["intent_mismatch"])

    def test_missing_root_is_a_gap_not_a_zero_session(self):
        facts = self.facts(roots={"pi": str(self.base / "nope")}, agents=("pi",))
        self.assertEqual(facts["sessions"], [])
        self.assertEqual(facts["completeness"]["verdict"], "unavailable")
        statuses = {item["agent"]: item["status"] for item in facts["completeness"]["discovered"]}
        self.assertEqual(statuses, {"pi": "root_missing"})




class PointerTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        self.roots = {"pi": str(self.base / "pi"), "trae": str(self.base / "trae"),
                      "codex-ark": str(self.base / "codex")}

    def test_long_turn_emits_a_pointer_with_a_verifiable_prefix(self):
        path = write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl",
                           rollout())
        facts = retrospective.build_facts(WORKTREE, issue=None, roots=self.roots)
        pointer = next(item for item in facts["anomaly_pointers"]
                       if item["trigger_rule"] == "turn_duration_outlier")
        self.assertEqual(pointer["line_start"], 2)
        self.assertEqual(pointer["measured_waste"]["wall_seconds"], 200.0)
        self.assertEqual(pointer["prefix_sha256"],
                         retrospective.prefix_sha256(str(path), pointer["line_end"]))

    def test_idle_gap_between_subagent_and_parent(self):
        parent = write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-parent.jsonl",
                             rollout(session_id="P", turns=1))
        # Parent records nothing until 400 s after the child finished.
        records = [json.loads(line) for line in parent.read_text(encoding="utf-8").splitlines()]
        records.append({"timestamp": iso(1600), "ordinal": 99, "type": "event_msg",
                        "payload": {"type": "token_count", "info": {}}})
        write_jsonl(parent, records)
        write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-child.jsonl",
                    rollout(session_id="C", thread_source="subagent", parent="P",
                            duration_ms=50000))
        facts = retrospective.build_facts(WORKTREE, issue=None, roots=self.roots,
                                          thresholds={"idle_seconds": 120, "turn_seconds": 10_000})
        pointer = next(item for item in facts["anomaly_pointers"]
                       if item["trigger_rule"] == "idle_gap_gt_120s")
        self.assertGreaterEqual(pointer["measured_waste"]["wall_seconds"], 120)

    def test_repeated_test_run_is_a_pointer_even_when_the_output_filter_changed(self):
        # The measured #89 shape: the same module twice, differing only by `| tail -8` vs `| grep`.
        records = rollout_calls([
            ("Bash", "cd /x && PYTHONPATH=.:tests python3 -m unittest publish.test_x 2>&1 | tail -8", 0),
            ("Bash", "cd /x && PYTHONPATH=.:tests python3 -m unittest publish.test_x 2>&1 | grep OK", 0),
        ])
        path = write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-7.jsonl", records)
        session = retrospective.parse_codex_rollout(str(path), "trae")
        repeats = [item for item in retrospective.anomaly_pointers([session])
                   if item["trigger_rule"] == "test_repeat_without_edit"]
        self.assertEqual(len(repeats), 1)
        self.assertEqual(repeats[0]["line_start"], 5)  # the second call, after the first result
        self.assertGreaterEqual(repeats[0]["measured_waste"]["turns"], 1)

    def test_repeated_non_test_command_gets_its_own_rule(self):
        records = rollout_calls([("Bash", "grep -rn foo .", 0), ("Bash", "grep -rn foo .", 0)])
        path = write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-8.jsonl", records)
        session = retrospective.parse_codex_rollout(str(path), "trae")
        rules = {item["trigger_rule"] for item in retrospective.anomaly_pointers([session])}
        self.assertIn("duplicate_command_without_edit", rules)
        self.assertNotIn("test_repeat_without_edit", rules)

    def test_an_edit_between_runs_clears_the_repeat(self):
        records = rollout_calls([("Bash", "tests/run_blast.sh --range main", 0),
                                 ("Edit", "/x", 0),
                                 ("Bash", "tests/run_blast.sh --range main", 0)])
        path = write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-9.jsonl", records)
        session = retrospective.parse_codex_rollout(str(path), "trae")
        rules = {item["trigger_rule"] for item in retrospective.anomaly_pointers([session])}
        self.assertNotIn("test_repeat_without_edit", rules)

    def test_gap_between_two_sessions_gets_a_pointer(self):
        write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-a.jsonl",
                    rollout(session_id="A"))
        later = rollout(session_id="B")
        later[0]["timestamp"] = iso(1000 + 900)  # B starts 15 minutes after A finished
        write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-b.jsonl", later)
        facts = retrospective.build_facts(WORKTREE, issue=None, roots={"pi": str(self.base / "pi"),
                                                                      "trae": str(self.base / "trae"),
                                                                      "codex-ark": str(self.base / "nope")},
                                          thresholds={"idle_seconds": 60, "turn_seconds": 10000})
        gaps = [item for item in facts["anomaly_pointers"]
                if item["trigger_rule"] == "inter_session_gap_gt_60s"]
        self.assertEqual(len(gaps), 1)
        self.assertGreater(gaps[0]["measured_waste"]["wall_seconds"], 60)

    def test_consecutive_failures_and_repeated_failing_test(self):
        records = rollout()
        for offset, call_id in ((0, "c2"), (30, "c3")):
            records.insert(3 + offset, {"timestamp": iso(1050 + offset), "ordinal": 90 + offset,
                                        "type": "response_item",
                                        "payload": {"type": "function_call", "name": "Bash",
                                                    "call_id": call_id,
                                                    "arguments": json.dumps(
                                                        {"command": "tests/run_blast.sh"})}})
            records.insert(4 + offset, {"timestamp": iso(1051 + offset), "ordinal": 91 + offset,
                                        "type": "response_item",
                                        "payload": {"type": "function_call_output",
                                                    "call_id": call_id,
                                                    "output": "Process exited with code 1"}})
        write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl", records)
        facts = retrospective.build_facts(WORKTREE, issue=None, roots=self.roots,
                                          thresholds={"turn_seconds": 10_000})
        rules = {item["trigger_rule"] for item in facts["anomaly_pointers"]}
        self.assertIn("repeated_failing_test", rules)




class VerdictTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        self.roots = {"pi": str(self.base / "pi"), "trae": str(self.base / "trae"),
                      "codex-ark": str(self.base / "codex")}

    def test_clean_sessions_are_complete(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl",
                    pi_session())
        facts = retrospective.build_facts(WORKTREE, issue="#89", roots=self.roots)
        self.assertEqual(facts["completeness"]["verdict"], "complete")

    def test_malformed_transcript_downgrades_to_partial(self):
        path = self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl"
        write_jsonl(path, pi_session())
        path.write_text(path.read_text(encoding="utf-8") + "{oops\n", encoding="utf-8")
        facts = retrospective.build_facts(WORKTREE, issue="#89", roots=self.roots)
        self.assertEqual(facts["completeness"]["verdict"], "partial")
        self.assertEqual(facts["completeness"]["gaps"][0]["kind"], "malformed_line")




class CliTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)

    def test_explain_prints_facts_without_writing(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl", pi_session())
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            code = retrospective.main(["--worktree", WORKTREE, "--issue", "89",
                                       "--root", f"pi={self.base / 'pi'}",
                                       "--root", f"trae={self.base / 'trae'}",
                                       "--root", f"codex-ark={self.base / 'codex'}",
                                       "--explain"])
        self.assertEqual(code, 0)
        self.assertIn("verdict: complete", buffer.getvalue())

    def test_unsupported_agent_is_a_usage_error(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(retrospective.main(["--worktree", WORKTREE, "--agents", "agy"]), 2)

    def test_out_file_round_trips(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl", pi_session())
        out = self.base / "facts.json"
        code = retrospective.main(["--worktree", WORKTREE, "--issue", "89",
                                   "--root", f"pi={self.base / 'pi'}", "--out", str(out)])
        self.assertEqual(code, 0)
        facts = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(facts["summary_metrics"]["sessions_count"], 1)
        self.assertEqual(facts["schema_version"], 1)


if __name__ == "__main__":
    unittest.main()
