"""Fact extraction from finished sessions: adapters, taxonomy, token semantics, pointers.

The fixtures are synthesised here on purpose. A real transcript would pin this suite to one host's
home directory and to one agent version, and the point of the module is the contract, not a sample.
"""

import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path

import session_retrospective as retrospective

WORKTREE = "/scratch/workspaces/swarm-orca/issue-89"


def iso(seconds):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def write_jsonl(path, records):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(record) + "\n" for record in records), encoding="utf-8")
    return path


def pi_session(*, session_id="pi-1", cwd=WORKTREE, with_usage=True, broken_link=False):
    records = [{"type": "session", "version": 3, "id": session_id, "timestamp": iso(1000),
                "cwd": cwd}]
    records.append({"type": "message", "id": "u1", "parentId": None, "timestamp": iso(1001),
                    "message": {"role": "user", "content": [{"type": "text", "text": "issue #89"}]}})
    call = {"type": "toolCall", "id": "call-1", "name": "bash",
            "arguments": {"command": "grep -rn foo ."}}
    assistant = {"role": "assistant", "content": [call]}
    if with_usage:
        assistant["usage"] = {"input": 100, "output": 20, "cacheRead": 5, "cacheWrite": 0,
                              "reasoning": 3, "totalTokens": 125,
                              "cost": {"total": 0, "totalFromProvider": False}}
    records.append({"type": "message", "id": "a1", "parentId": "u1", "timestamp": iso(1060),
                    "message": assistant})
    records.append({"type": "message", "id": "t1", "parentId": "zz-broken" if broken_link else "a1",
                    "timestamp": iso(1061),
                    "message": {"role": "toolResult", "toolCallId": "call-1", "toolName": "bash",
                                "content": [{"type": "text", "text": "ok"}]}})
    return records


def rollout(*, agent="trae", session_id="S", cwd=WORKTREE, roots=None, thread_source="user",
            parent=None, turns=1, token_totals=(100, 300), tool_name="Bash",
            command="grep -rn foo .", duration_ms=200000, user_text=None,
            usage_style=None, declared_session_id=None):
    usage_style = usage_style or ("token_count" if agent == "codex-ark" else "token_usage_record")
    records = []
    payload = {"session_id": declared_session_id or session_id, "id": session_id, "cwd": cwd,
               "runtime_workspace_roots": roots if roots is not None else [WORKTREE],
               "originator": "traex-tui", "thread_source": thread_source}
    if parent:
        payload["source"] = {"subagent": {"thread_spawn": {"parent_thread_id": parent}}}
    else:
        payload["source"] = "cli"
    records.append({"timestamp": iso(1000), "ordinal": 0, "type": "session_meta",
                    "payload": payload})
    ordinal = 1
    if user_text is not None:
        records.append({"timestamp": iso(1001), "ordinal": ordinal, "type": "response_item",
                        "payload": {"type": "message", "role": "user",
                                    "content": [{"type": "input_text", "text": user_text}]}})
        ordinal += 1
    for turn in range(turns):
        start = 1000 + turn * 500
        records.append({"timestamp": iso(start), "ordinal": ordinal, "type": "event_msg",
                        "payload": {"type": "task_started", "turn_id": f"T{turn}",
                                    "started_at": start}})
        ordinal += 1
        records.append({"timestamp": iso(start + 10), "ordinal": ordinal, "type": "response_item",
                        "payload": {"type": "function_call", "name": tool_name, "call_id": "c1",
                                    "arguments": json.dumps({"command": command})}})
        ordinal += 1
        records.append({"timestamp": iso(start + 11), "ordinal": ordinal, "type": "response_item",
                        "payload": {"type": "function_call_output", "call_id": "c1",
                                    "output": "Process exited with code 0"}})
        ordinal += 1
        for total in token_totals:
            if usage_style == "token_count":
                records.append({
                    "timestamp": iso(start + 12), "ordinal": ordinal, "type": "event_msg",
                    "payload": {"type": "token_count", "info": {
                        "total_token_usage": {"input_tokens": total // 2, "cached_input_tokens": 0,
                                              "output_tokens": total // 2, "total_tokens": total},
                        "last_token_usage": {"input_tokens": 10, "output_tokens": 5,
                                             "total_tokens": 15}}},
                })
                ordinal += 1
                continue
            records.append({
                "timestamp": iso(start + 12), "ordinal": ordinal, "type": "token_usage_record",
                "payload": {
                    "turn_id": f"T{turn}", "response_id": "r",
                    "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
                    "thread_token_usage": {"input_tokens": total // 2, "cached_input_tokens": 0,
                                           "output_tokens": total // 2, "total_tokens": total},
                    "per_model_token_usage": {"revision": 1, "entries": [
                        {"identity": {"model": "m"},
                         "usage": {"inputTokens": total // 2, "outputTokens": total // 2,
                                   "totalTokens": total}},
                    ]},
                },
            })
            ordinal += 1
        records.append({"timestamp": iso(start + duration_ms // 1000), "ordinal": ordinal,
                        "type": "event_msg",
                        "payload": {"type": "task_complete", "turn_id": f"T{turn}",
                                    "duration_ms": duration_ms, "time_to_first_token_ms": 1000,
                                    "completed_at": start + duration_ms // 1000}})
        ordinal += 1
    return records


def rollout_calls(calls, *, session_id="S", duration_ms=200000):
    """One turn whose tool calls are given as (name, command, exit_code)."""
    records = [{"timestamp": iso(1000), "ordinal": 0, "type": "session_meta",
                "payload": {"session_id": session_id, "id": session_id, "cwd": WORKTREE,
                            "runtime_workspace_roots": [WORKTREE], "originator": "traex-tui",
                            "thread_source": "user", "source": "cli"}},
               {"timestamp": iso(1001), "ordinal": 1, "type": "event_msg",
                "payload": {"type": "task_started", "turn_id": "T", "started_at": 1001}}]
    ordinal = 2
    for position, (name, command, code) in enumerate(calls):
        call_id = f"c{position}"
        records.append({"timestamp": iso(1002 + position), "ordinal": ordinal,
                        "type": "response_item",
                        "payload": {"type": "function_call", "name": name, "call_id": call_id,
                                    "arguments": json.dumps({"command": command})}})
        ordinal += 1
        records.append({"timestamp": iso(1002 + position), "ordinal": ordinal,
                        "type": "response_item",
                        "payload": {"type": "function_call_output", "call_id": call_id,
                                    "output": f"Process exited with code {code}"}})
        ordinal += 1
    records.append({"timestamp": iso(1001 + duration_ms // 1000), "ordinal": ordinal,
                    "type": "event_msg",
                    "payload": {"type": "task_complete", "turn_id": "T", "duration_ms": duration_ms,
                                "completed_at": 1001 + duration_ms // 1000}})
    return records


class ToolTaxonomyTests(unittest.TestCase):
    """The taxonomy has to survive two real surprises: capitalised names and shell plumbing."""

    def kind(self, name, **arguments):
        return retrospective.classify_tool(name, arguments)

    def test_claude_style_capitals_are_not_unknown(self):
        # traex-tui names its tools Bash/Read/Agent; a case-sensitive table reports exec_other.
        self.assertEqual(self.kind("Bash", command="grep -n x ."), "search")
        self.assertEqual(self.kind("Read", file_path="/x"), "read")
        self.assertEqual(self.kind("Agent", description="review"), "orchestration")

    def test_shell_plumbing_is_not_a_file_edit(self):
        # `2>&1` and `| tail` are not redirects; treating them as edits invented 8 edits out of 0.
        self.assertEqual(self.kind("Bash", command="gh pr merge 97 --merge 2>&1 | tail -5"),
                         "orchestration")
        self.assertEqual(self.kind("Bash", command="ls -la 2>&1 | head"), "read")
        self.assertEqual(self.kind("Bash", command="echo done > /tmp/evidence.txt"), "edit")

    def test_delivery_mutations_are_orchestration(self):
        for command in ("git push -u origin branch", "gh issue close 89", "orca worktree archive --json"):
            self.assertEqual(self.kind("Bash", command=command), "orchestration", command)

    def test_reads_tests_and_git(self):
        self.assertEqual(self.kind("Bash", command="git status --porcelain"), "read")
        self.assertEqual(self.kind("Bash", command="tests/run_blast.sh --range main"), "test")
        self.assertEqual(self.kind("Bash", command="PYTHONPATH=. python3 -m unittest core.test_x"),
                         "test")
        self.assertEqual(self.kind("Bash", command="cd /x && sed -n '1,20p' f"), "read")
        self.assertEqual(self.kind("Bash", command="cd /x && sed -i 's/a/b/' f"), "edit")

    def test_unknown_tool_is_not_guessed(self):
        self.assertEqual(self.kind("schedule_reminder", when="now"), "exec_other")


class TokenSemanticsTests(unittest.TestCase):
    """trae/codex-ark write a running total next to the delta; summing the total inflates it."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def test_trae_uses_the_last_cumulative_snapshot(self):
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl",
                           rollout(token_totals=(100, 300)))
        session = retrospective.parse_codex_rollout(str(path), "trae")
        usage = session["usage"]
        self.assertTrue(usage["known"])
        self.assertEqual(usage["counter_semantics"], "cumulative_thread_snapshot")
        self.assertEqual(usage["total_tokens"], 300)
        self.assertNotEqual(usage["total_tokens"], 100 + 300)  # the entries sum, i.e. the trap
        self.assertEqual(usage["per_response_total"], 30)      # 15 per record, two records

    def test_codex_ark_takes_the_total_from_token_count(self):
        path = write_jsonl(self.root / "codex" / "2026" / "11" / "29" / "rollout-1.jsonl",
                           rollout(agent="codex-ark", token_totals=(100, 300),
                                   usage_style="token_count"))
        session = retrospective.parse_codex_rollout(str(path), "codex-ark")
        self.assertEqual(session["usage"]["total_tokens"], 300)

    def test_absent_usage_is_unknown_not_zero(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "session.jsonl",
                           pi_session(with_usage=False))
        session = retrospective.parse_pi(str(path))
        self.assertFalse(session["usage"]["known"])
        self.assertIsNone(session["usage"]["total_tokens"])
        self.assertIsNone(session["usage"]["cost_known"])

    def test_pi_sums_per_message_deltas_and_reports_cost(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "session.jsonl",
                           pi_session())
        session = retrospective.parse_pi(str(path))
        usage = session["usage"]
        self.assertEqual(usage["total_tokens"], 125)  # input + output + cacheRead
        self.assertEqual(usage["cached_input"], 5)
        self.assertIs(usage["cost_known"], False)


class AdapterTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def test_pi_turns_and_tool_pairing(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "s.jsonl",
                           pi_session())
        session = retrospective.parse_pi(str(path))
        self.assertEqual(session["session_id"], "pi-1")
        self.assertEqual(len(session["turns"]), 1)
        self.assertEqual(session["turns"][0]["duration_s"], 59.0)
        self.assertEqual(session["tool_calls_by_kind"], {"search": 1})
        self.assertIs(session["tool_calls"][0]["ok"], None)  # pi output states no exit code
        self.assertEqual(session["gaps"], [])

    def test_exit_code_is_read_case_insensitively(self):
        for text in ("Exit code 1", "exit code: 2", "Process exited with code 0", "EXIT=3",
                     '"exit_code": 4'):
            self.assertIsNotNone(retrospective._exit_code(text), text)

    def test_a_session_without_verdicts_reports_blind_rules(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "blind.jsonl",
                           pi_session())
        session = retrospective.parse_pi(str(path))
        self.assertEqual(session["exit_code_coverage"], {"results": 1, "with_verdict": 0})
        facts = retrospective.build_facts(WORKTREE, issue=None,
                                          roots={"pi": str(self.root / "pi"),
                                                 "trae": str(self.root / "nope"),
                                                 "codex-ark": str(self.root / "nope")})
        self.assertEqual([item["rules"] for item in facts["completeness"]["blind_rules"]],
                         [["consecutive_tool_error", "repeated_failing_test"]])
        # a capability limit, not a defect: the verdict is not downgraded for it
        self.assertEqual(facts["completeness"]["verdict"], "complete")

    def test_pi_unknown_record_type_is_reported(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "u.jsonl",
                           pi_session() + [{"type": "mystery", "timestamp": iso(1070)}])
        session = retrospective.parse_pi(str(path))
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["unknown_record_type"])

    def test_pi_broken_parent_link_is_a_gap(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "s.jsonl",
                           pi_session(broken_link=True))
        session = retrospective.parse_pi(str(path))
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["broken_parent_link"])

    def test_trae_subagent_parentage_and_duration(self):
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl",
                           rollout(thread_source="subagent", parent="P"))
        session = retrospective.parse_codex_rollout(str(path), "trae")
        self.assertEqual(session["thread_source"], "subagent")
        self.assertEqual(session["parent_thread_id"], "P")
        self.assertEqual(session["turns"][0]["duration_s"], 200.0)
        self.assertEqual(session["turns"][0]["ttft_s"], 1.0)
        self.assertEqual(session["tool_calls_by_kind"], {"search": 1})

    def test_subagent_identity_is_its_own_thread_not_the_parent(self):
        # Real rollouts: `session_id` repeats the parent thread, `id` is this rollout. Keying by
        # session_id made a child and its parent share one identity.
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl",
                           rollout(session_id="OWN", declared_session_id="PARENT",
                                   thread_source="subagent", parent="PARENT"))
        session = retrospective.parse_codex_rollout(str(path), "trae")
        self.assertEqual(session["session_id"], "OWN")
        self.assertEqual(session["declared_session_id"], "PARENT")
        self.assertEqual(session["parent_thread_id"], "PARENT")

    def test_custom_tool_calls_and_agent_messages_are_counted(self):
        # `custom_tool_call` is a real channel (4k+ records in one corpus); reading only
        # `function_call` drops that traffic without saying so.
        records = rollout()
        records.insert(2, {"timestamp": iso(1002), "ordinal": 50, "type": "response_item",
                           "payload": {"type": "custom_tool_call", "name": "exec", "call_id": "x1",
                                       "input": 'await tools.exec_command({"cmd":"tests/run_blast.sh"});'}})
        records.insert(3, {"timestamp": iso(1003), "ordinal": 51, "type": "response_item",
                           "payload": {"type": "custom_tool_call", "name": "exec", "call_id": "x2",
                                       "input": "await tools.SendMessage({ to: '/root/x', message: 'hi' })"}})
        records.insert(4, {"timestamp": iso(1004), "ordinal": 52, "type": "response_item",
                           "payload": {"type": "custom_tool_call_output", "call_id": "x1",
                                       "output": [{"type": "input_text", "text": '{"exit_code": 0}'}]}})
        records.insert(5, {"timestamp": iso(1005), "ordinal": 53, "type": "response_item",
                           "payload": {"type": "agent_message", "id": "m1", "author": "/root",
                                       "recipient": "/root/x",
                                       "content": [{"type": "input_text", "text": "hi"}]}})
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-2.jsonl", records)
        session = retrospective.parse_codex_rollout(str(path), "trae")
        self.assertEqual(session["tool_calls_by_kind"]["test"], 1)
        self.assertEqual(session["tool_calls_by_kind"]["orchestration"], 2)  # SendMessage + agent_message
        first = next(call for call in session["tool_calls"] if call["call_id"] == "x1")
        self.assertEqual(first["exit_code"], 0)
        self.assertIs(first["ok"], True)

    def test_task_complete_without_start_is_a_gap_not_zero(self):
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-3.jsonl",
                           rollout()[:1] + [{"timestamp": iso(1200), "ordinal": 9,
                                             "type": "event_msg",
                                             "payload": {"type": "task_complete", "turn_id": "T",
                                                         "duration_ms": 200000, "completed_at": 1200}}])
        session = retrospective.parse_codex_rollout(str(path), "trae")
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["turn_without_start"])
        self.assertEqual(session["turns"][0]["duration_s"], 200.0)
        self.assertIsNotNone(session["turns"][0]["started_at"])

    def test_aborted_turn_closes_the_turn_and_is_reported(self):
        records = rollout()
        records.insert(3, {"timestamp": iso(1300), "ordinal": 70, "type": "event_msg",
                           "payload": {"type": "turn_aborted", "turn_id": "T0"}})
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-4.jsonl", records)
        session = retrospective.parse_codex_rollout(str(path), "trae")
        self.assertIn("turn_aborted", [gap["kind"] for gap in session["gaps"]])
        self.assertIsNotNone(session["turns"][0]["ended_at"])

    def test_unfinished_turn_is_a_gap_not_a_silent_zero_duration(self):
        records = rollout()[:2]  # task_started, then the transcript ends
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-5.jsonl", records)
        session = retrospective.parse_codex_rollout(str(path), "trae")
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["open_turn"])
        self.assertIsNone(session["turns"][0]["duration_s"])

    def test_unknown_record_type_is_reported_not_dropped(self):
        # Forward-compat: a type this adapter has never seen (`local_shell_call`, a new release)
        # must show up as a gap so "no calls" is never implied.
        records = rollout()
        records.insert(2, {"timestamp": iso(1002), "ordinal": 60, "type": "response_item",
                           "payload": {"type": "local_shell_call", "name": "shell"}})
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-6.jsonl", records)
        session = retrospective.parse_codex_rollout(str(path), "trae")
        gap = next(gap for gap in session["gaps"] if gap["kind"] == "unknown_record_type")
        self.assertEqual(gap["record_type"], "response_item/local_shell_call")
        self.assertEqual(gap["count"], 1)

    def test_millisecond_epochs_and_junk_timestamps(self):
        self.assertTrue(retrospective._iso(1_700_000_000_000).startswith("2023-11-14"))
        self.assertIsNone(retrospective._iso(True))
        self.assertIsNone(retrospective._iso("2026-13-99T00:00:00Z"))
        self.assertIsNone(retrospective._iso(-5))

    def test_malformed_line_is_reported_not_dropped(self):
        path = self.root / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl"
        write_jsonl(path, rollout())
        path.write_text(path.read_text(encoding="utf-8") + "{not json\n", encoding="utf-8")
        session = retrospective.parse_codex_rollout(str(path), "trae")
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["malformed_line"])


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
