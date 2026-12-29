"""Parsers turn bytes into the normalised session shape; nothing here judges the result."""

import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import session_retrospective as retrospective
from session_fixtures import (WORKTREE, codebuddy_session, iso, pi_session, rollout,
                              rollout_calls, write_jsonl)
import session_adapters as adapters


class DevinAdapterTests(unittest.TestCase):
    def parse(self, steps, **fields):
        doc = {"session_id": "example", "schema_version": "ATIF-v1.7", "steps": steps}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "example.json"
            path.write_text(json.dumps({**doc, **fields}))
            return adapters.parse_devin(path)

    def test_pairs_by_id_and_extracts_only_user_messages(self):
        session = self.parse([
            {"source": "system", "message": "issue #81", "timestamp": iso(0)},
            {"source": "user", "message": {"content": [{"text": "Fix issue #82"}]}},
            {"source": "agent", "message": "issue #83", "timestamp": iso(2),
             "tool_calls": [
                 {"tool_call_id": "read", "function_name": "read_file",
                  "arguments": '{"path": "lib.py", "offset": 4, "limit": 2}'},
                 {"tool_call_id": "poll", "function_name": "wait",
                  "arguments": {"cell_id": "cell-1"}}]},
            {"timestamp": iso(5),
             "observation": {"results": [
                 {"source_call_id": "poll", "content": "waiting", "outcome": "running"},
                 {"source_call_id": "read", "content": "内容", "exit_code": 0}]}},
        ], final_metrics={"total_prompt_tokens": 7, "total_completion_tokens": 3})
        read, poll = session["tool_calls"]
        self.assertEqual(session["user_text"], "Fix issue #82")
        self.assertEqual((session["first_at"], session["last_at"]), (iso(0), iso(5)))
        self.assertEqual((session["usage"]["total_tokens"], session["gaps"]), (10, []))
        self.assertEqual((read["kind"], read["read_target"]), (
            "read", {"path": "lib.py", "start": 4, "end": 5, "source": "arguments"}))
        self.assertEqual(read["output_digest"], hashlib.sha256("内容".encode()).hexdigest())
        self.assertEqual((read["recorded_output_bytes"], read["exit_code"], read["outcome"]),
                         (6, 0, "ok"))
        self.assertEqual((read["result_line"], read["result_at"], read["tool_wall_ms"]),
                         (4, iso(5), None))
        self.assertEqual((poll["poll_object"], poll["outcome"]), ("cell-1", "running"))

    def test_withholds_content_digest_when_result_cannot_prove_identity(self):
        call = {"tool_call_id": "read", "function_name": "read_file"}
        result = {"source_call_id": "read", "content": "partial"}
        cases = [
            ("empty", [call], [{**result, "content": ""}], 0, False, "unknown", False),
            ("truncation marker", [call], [{**result, "content": "Truncated output"}],
             16, True, "unknown", False),
            ("truncation flag", [call], [{**result, "output_truncated": True}],
             7, True, "unknown", False),
            ("failed", [call], [{**result, "exit_code": 1}], 7, False, "failed", False),
            ("unpaired", [call], [{**result, "source_call_id": "other"}],
             None, None, "unknown", True),
            ("duplicate results", [call], [result, result], None, None, "unknown", True),
            ("shared ID", [call, call], [result], None, None, "unknown", True),
            ("shared output", [call], [{**result, "shared_output": True}],
             None, None, "unknown", True),
        ]
        for label, calls, results, size, truncated, outcome, gap in cases:
            with self.subTest(label=label):
                session = self.parse([{"tool_calls": calls, "observation": {"results": results}}])
                self.assertEqual(session["gaps"], [{"kind": "tool_results_unverified"}] if gap else [])
                for parsed in session["tool_calls"]:
                    self.assertEqual((parsed["output_digest"], parsed["recorded_output_bytes"],
                                      parsed["output_truncated"], parsed["outcome"]),
                                     (None, size, truncated, outcome))

    def test_devin_exec_is_shell_and_carries_exit_verdict_and_result_time(self):
        # ATIF names the shell tool `exec`; the sessions.db fallback already treats it as
        # shell, so the transcript path must classify and time the same call the same way.
        session = self.parse([
            {"source": "agent", "timestamp": iso(1), "tool_calls": [
                {"tool_call_id": "t1", "function_name": "exec",
                 "arguments": {"command": "tests/run_offline.sh --modules a.b"}}]},
            {"timestamp": iso(9), "observation": {"results": [
                {"source_call_id": "t1", "content": "FAILED\nExit code: 1"}]}},
        ])
        call = session["tool_calls"][0]
        self.assertEqual((call["kind"], call["test_scope"]), ("test", "targeted"))
        self.assertEqual((call["exit_code"], call["outcome"], call["result_at"]),
                         (1, "failed", iso(9)))
        self.assertEqual(session["exit_code_coverage"], {"results": 1, "with_verdict": 1})

    def test_rejects_incompatible_version_or_session_identity(self):
        for fields in ({"schema_version": "ATIF-v2.0"}, {"schema_version": "ATIF-v1.invalid"},
                       {"session_id": None}, {"session_id": ""}, {"session_id": 7}):
            with self.subTest(fields=fields), self.assertRaisesRegex(ValueError, "devin_contract"):
                self.parse([], **fields)

    def test_accepts_export_filenames_that_differ_from_session_id(self):
        # agent_logs exports are named by export, not by session; the document's
        # own session_id is the identity discovery keys on.
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "devin-example-20261223.json"
            path.write_text(json.dumps({
                "session_id": "example", "schema_version": "ATIF-v1.7", "steps": []}))
            session = adapters.parse_devin(path)
        self.assertEqual(session["session_id"], "example")


class DevinDbAdapterTests(unittest.TestCase):
    """sessions.db fallback for transcripts pruned by the CLI's fixed retention cap."""

    def db(self, tmp, nodes, tip=3):
        path = Path(tmp) / "sessions.db"
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE sessions(id, working_directory, main_chain_id)")
            db.execute("CREATE TABLE message_nodes("
                       "node_id, session_id, parent_node_id, created_at, chat_message)")
            db.execute("INSERT INTO sessions VALUES ('example', '/w', ?)", (tip,))
            db.executemany("INSERT INTO message_nodes VALUES (?, 'example', ?, ?, ?)",
                           [(n[0], n[1], n[2], n[3]) for n in nodes])
        return path

    def node(self, node_id, parent, role, content, tool_calls=None, tool_call_id=None):
        doc = {"role": role, "content": content}
        if tool_calls is not None:
            doc["tool_calls"] = repr(tool_calls)  # the DB stores a Python-repr string
        if tool_call_id is not None:
            doc["tool_call_id"] = tool_call_id
        return (node_id, parent, 1700000000 + node_id, json.dumps(doc))

    def test_reconstructs_calls_results_and_user_text_from_main_chain(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Nodes 4-5 are an abandoned branch; only the main chain (tip 6) counts.
            path = self.db(tmp, [
                self.node(0, None, "user", "Fix issue #89"),
                self.node(1, 0, "assistant", "", tool_calls=[
                    {"id": "call-1", "name": "exec",
                     "arguments": {"command": "ls"}}]),
                self.node(2, 1, "tool", "file.txt\nExit code: 0",
                          tool_call_id="call-1"),
                self.node(3, 2, "assistant", "", tool_calls=[
                    {"id": "call-2", "name": "read",
                     "arguments": {"path": "lib.py"}}]),
                self.node(4, 2, "assistant", "", tool_calls=[
                    {"id": "call-3", "name": "exec",
                     "arguments": {"command": "rm -rf /"}}]),
                self.node(5, 4, "tool", "deleted", tool_call_id="call-3"),
                self.node(6, 3, "tool", "file contents", tool_call_id="call-2"),
            ], tip=6)
            session = adapters.parse_devin_db(f"{path}#example", session_id="example")
        self.assertEqual((session["agent"], session["session_id"],
                          session["contract"]),
                         ("devin", "example", "devin-sessions-db-v1"))
        self.assertEqual(session["user_text"], "Fix issue #89")
        self.assertEqual([call["name"] for call in session["tool_calls"]],
                         ["exec", "read"])
        self.assertEqual(session["tool_calls"][0]["exit_code"], 0)
        self.assertEqual(session["tool_calls"][0]["outcome"], "ok")
        self.assertEqual(session["gaps"], [])

    def test_missing_session_or_nodes_is_a_contract_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self.db(tmp, [], tip=None)
            with self.assertRaisesRegex(ValueError, "devin_contract"):
                adapters.parse_devin_db(path, session_id="example")
            with self.assertRaisesRegex(ValueError, "devin_contract"):
                adapters.parse_devin_db(path, session_id="absent")

    def test_main_chain_walk_tolerates_text_ids_and_cycles(self):
        with tempfile.TemporaryDirectory() as tmp:
            # TEXT node ids (older/fixture schemas) still walk the main chain only.
            path = self.db(tmp, [
                ("0", None, 1700000000, json.dumps({"role": "user",
                                                    "content": "Fix issue #89"})),
                ("1", "0", 1700000001, json.dumps({
                    "role": "assistant", "content": "", "tool_calls": repr([
                        {"id": "call-1", "name": "exec",
                         "arguments": {"command": "ls"}}])})),
                ("2", "0", 1700000002, json.dumps({
                    "role": "assistant", "content": "", "tool_calls": repr([
                        {"id": "call-2", "name": "exec",
                         "arguments": {"command": "abandoned"}}])})),
            ], tip="1")
            session = adapters.parse_devin_db(f"{path}#example", session_id="example")
            self.assertEqual([call["command"] for call in session["tool_calls"]], ["ls"])
        with tempfile.TemporaryDirectory() as tmp:
            # A self-referencing parent must not loop forever.
            path = self.db(tmp, [
                self.node(1, 1, "assistant", "", tool_calls=[
                    {"id": "call-1", "name": "exec",
                     "arguments": {"command": "ls"}}]),
            ], tip=1)
            session = adapters.parse_devin_db(f"{path}#example", session_id="example")
            self.assertEqual(len(session["tool_calls"]), 1)

    def test_verdicts_only_for_shell_results_and_gaps_for_malformed_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self.db(tmp, [
                self.node(0, None, "user", "Fix issue #89"),
                self.node(1, 0, "assistant", "", tool_calls=[
                    {"id": "call-1", "name": "read",
                     "arguments": {"path": "lib.py"}}]),
                self.node(2, 1, "tool", "Exit code: 7", tool_call_id="call-1"),
                self.node(3, 2, "assistant", "", tool_calls=[
                    {"id": "call-2", "name": "exec",
                     "arguments": {"command": "ls"}}]),
                self.node(4, 3, "tool", "ok\nExit code: 0", tool_call_id="call-2"),
            ], tip=4)
            session = adapters.parse_devin_db(f"{path}#example", session_id="example")
            read, shell = session["tool_calls"]
            self.assertEqual((read["exit_code"], read["outcome"]), (None, "unknown"))
            self.assertEqual((shell["exit_code"], shell["outcome"]), (0, "ok"))
        with tempfile.TemporaryDirectory() as tmp:
            path = self.db(tmp, [
                self.node(0, None, "user", "Fix issue #89"),
                (1, 0, 1700000001, "not-json{"),
                self.node(2, 1, "assistant", "", tool_calls=[
                    {"id": "call-1", "name": "exec",
                     "arguments": {"command": "ls"}}]),
            ], tip=2)
            session = adapters.parse_devin_db(f"{path}#example", session_id="example")
            self.assertIn("malformed_record", [gap["kind"] for gap in session["gaps"]])

    def test_identical_content_in_two_sessions_keeps_distinct_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self.db(tmp, [self.node(0, None, "user", "Fix issue #89")], tip=0)
            with sqlite3.connect(path) as db:
                db.execute("INSERT INTO sessions VALUES ('other', '/w', 0)")
                db.execute("INSERT INTO message_nodes VALUES (0, 'other', NULL, ?, ?)",
                           (1700000000, json.dumps({"role": "user",
                                                    "content": "Fix issue #89"})))
            one = adapters.parse_devin_db(f"{path}#example", session_id="example")
            two = adapters.parse_devin_db(f"{path}#other", session_id="other")
        self.assertNotEqual(one["sha256"], two["sha256"])


class TokenSemanticsTests(unittest.TestCase):
    """trae/codex-ark write a running total next to the delta; summing the total inflates it."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def test_trae_uses_the_last_cumulative_snapshot(self):
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl",
                           rollout(token_totals=(100, 300)))
        session = adapters.parse_codex_rollout(str(path), "trae")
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
        session = adapters.parse_codex_rollout(str(path), "codex-ark")
        self.assertEqual(session["usage"]["total_tokens"], 300)

    def test_absent_usage_is_unknown_not_zero(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "session.jsonl",
                           pi_session(with_usage=False))
        session = adapters.parse_pi(str(path))
        self.assertFalse(session["usage"]["known"])
        self.assertIsNone(session["usage"]["total_tokens"])
        self.assertIsNone(session["usage"]["cost_known"])

    def test_pi_sums_per_message_deltas_and_reports_cost(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "session.jsonl",
                           pi_session())
        session = adapters.parse_pi(str(path))
        usage = session["usage"]
        self.assertEqual(usage["total_tokens"], 125)  # input + output + cacheRead
        self.assertEqual(usage["cached_input"], 5)
        self.assertIs(usage["cost_known"], False)


class AgyAdapterTests(unittest.TestCase):
    """Antigravity step stream with line-aligned full output and no call IDs."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.logs = Path(scratch.name) / "brain" / "conv-1" / ".system_generated" / "logs"
        self.logs.mkdir(parents=True)
        self.transcript = self.logs / "transcript.jsonl"

    def compact(self, planner=None, *, truncated=(), extra=()):
        records = [
            {"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
             "created_at": iso(1000), "content": "<USER_REQUEST>\nfix issue #89\n</USER_REQUEST>"},
            planner or {"step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE",
                        "status": "DONE", "created_at": iso(1010), "model": "m",
                        "input_tokens": 100, "cache_read_tokens": 10, "output_tokens": 20,
                        "tool_calls": [{"name": "read_file", "args": {"Path": "/x"}}]},
            {"step_index": 2, "source": "SYSTEM", "type": "GENERIC", "status": "DONE",
             "created_at": iso(1011), "content": "tool output"},
        ]
        if truncated:
            records[1]["truncated_fields"] = list(truncated)
        records.extend(extra)
        return records

    def test_turns_tools_and_unverified_tokens(self):
        write_jsonl(self.transcript, self.compact())
        session = adapters.parse_agy(str(self.transcript), workspace=WORKTREE)
        self.assertEqual(session["session_id"], "conv-1")
        self.assertEqual(len(session["turns"]), 1)
        self.assertEqual(session["turns"][0]["duration_s"], 10.0)
        self.assertEqual(session["tool_calls_by_kind"], {"read": 1})
        self.assertEqual(session["usage"]["counter_semantics"], "unverified")
        self.assertEqual(session["usage"]["total_tokens"], 130)
        # DONE supplies an outcome but the fixture carries no numeric exit code.
        self.assertEqual(session["exit_code_coverage"], {"results": 1, "with_verdict": 0})
        self.assertEqual(session["gaps"], [])

    def test_truncated_fields_are_restored_from_the_full_transcript(self):
        write_jsonl(self.transcript, self.compact(truncated=("tool_calls",)))
        full = self.compact()
        full[1] = dict(full[1], tool_calls=[{"name": "edit_file", "args": {"Path": "/x"}}])
        write_jsonl(self.logs / "transcript_full.jsonl", full)
        session = adapters.parse_agy(str(self.transcript), workspace=WORKTREE)
        self.assertEqual(session["tool_calls_by_kind"], {"edit": 1})

    def test_truncation_without_a_full_file_is_a_gap(self):
        write_jsonl(self.transcript, self.compact(truncated=("tool_calls",)))
        session = adapters.parse_agy(str(self.transcript), workspace=WORKTREE)
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["truncated_without_full_file"])

    def test_unbound_workspace_is_a_gap_not_a_guess(self):
        write_jsonl(self.transcript, self.compact())
        session = adapters.parse_agy(str(self.transcript))
        self.assertIsNone(session["cwd"])
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["workspace_unbound"])

    def test_unknown_record_type_is_reported(self):
        write_jsonl(self.transcript, self.compact(extra=[{"step_index": 3, "type": "MYSTERY"}]))
        session = adapters.parse_agy(str(self.transcript), workspace=WORKTREE)
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["unknown_record_type"])

    def test_agy_calls_carry_the_search_pattern(self):
        write_jsonl(self.transcript, self.compact(
            {"step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
             "created_at": iso(1010), "tool_calls": [
                 {"name": "grep", "args": {"command": "grep -rn foo ."}}]}))
        call = adapters.parse_agy(str(self.transcript))["tool_calls"][0]
        self.assertEqual(call["search_terms"], ["foo"])
        self.assertIsNone(call["test_scope"])

    def test_single_calls_use_full_content_for_digest_and_result_facts(self):
        records = self.compact()[:1]
        full = records.copy()
        contents = ("完整 output", "完整 output", "changed output")
        for offset, content in enumerate(contents):
            _, planner, result = self.compact()
            planner = dict(planner, step_index=2 * offset + 1)
            result = dict(result, step_index=2 * offset + 2, exit_code=0, content=content)
            full.extend((planner, result))
            records.extend((planner, dict(result, content="preview", truncated_fields=["content"])))
        write_jsonl(self.transcript, records)
        write_jsonl(self.logs / "transcript_full.jsonl", full)
        session = adapters.parse_agy(str(self.transcript), workspace=WORKTREE)
        calls = session["tool_calls"]
        self.assertEqual([call["output_digest"] for call in calls],
                         [hashlib.sha256(content.encode()).hexdigest() for content in contents])
        call = calls[0]
        self.assertEqual(call["recorded_output_bytes"], len(contents[0].encode()))
        self.assertIs(call["output_truncated"], False)
        self.assertEqual(call["exit_code"], 0)
        self.assertIs(call["ok"], True)
        self.assertEqual(call["outcome"], "ok")
        self.assertEqual(call["result_line"], 3)
        self.assertEqual(call["result_at"], iso(1011))
        self.assertEqual(session["exit_code_coverage"], {"results": 3, "with_verdict": 3})

    def test_paired_results_without_complete_successful_full_output_have_no_digest(self):
        cases = (
            ("compact only", None, "ok", False),
            ("short full file", {}, "ok", False),
            ("misaligned result", {"step_index": 20}, "ok", False),
            ("explicitly truncated", {"truncated_fields": ["content"]}, "ok", True),
            ("truncation marker", {"content": "… truncated output"}, "ok", True),
            ("empty", {"content": ""}, "ok", False),
            ("failed exit", {"exit_code": 1}, "failed", False),
            ("failed status", {"status": "ERROR", "exit_code": 0}, "failed", False),
            ("in flight", {"status": "RUNNING"}, "running", False),
        )
        full_path = self.logs / "transcript_full.jsonl"
        for label, full_result, outcome, truncated in cases:
            with self.subTest(label=label):
                records = self.compact()
                write_jsonl(self.transcript, records)
                if full_result is not None:
                    full = records[:2]
                    if full_result:
                        full.append(dict(records[2], **full_result))
                    write_jsonl(full_path, full)
                call = adapters.parse_agy(str(self.transcript), workspace=WORKTREE)["tool_calls"][0]
                self.assertEqual(call["outcome"], outcome)
                self.assertIs(call["output_truncated"], truncated)
                self.assertIsNone(call["output_digest"])

    def test_only_one_call_and_one_immediately_following_result_can_pair(self):
        for length, result_types in ((2, ["GENERIC", "GENERIC"]), (2, ["GENERIC"]),
                                     (1, ["GENERIC", "GENERIC"]), (1, []),
                                     (1, ["SYSTEM_MESSAGE", "GENERIC"]),
                                     (1, ["GENERIC", None])):
            with self.subTest(length=length, result_types=result_types):
                user, planner, result = self.compact()
                planner["tool_calls"] *= length
                records = [user, planner] + [
                    None if kind is None else dict(result, type=kind, step_index=index, exit_code=0)
                    for index, kind in enumerate(result_types, 2)]
                write_jsonl(self.transcript, records)
                write_jsonl(self.logs / "transcript_full.jsonl", records)
                session = adapters.parse_agy(str(self.transcript), workspace=WORKTREE)
                self.assertEqual(session["exit_code_coverage"],
                                 {"results": result_types.count("GENERIC"), "with_verdict": 0})
                self.assertEqual(len(session["tool_calls"]), length)
                for call in session["tool_calls"]:
                    self.assertIsNone(call["output_digest"])
                    self.assertIsNone(call["result_line"])
                    self.assertIsNone(call["exit_code"])

    def test_request_wrapper_is_stripped_before_intent_is_decided(self):
        # intent is the orchestrator's job (it needs the issue), so the parser only keeps clean text
        write_jsonl(self.transcript, self.compact())
        session = adapters.parse_agy(str(self.transcript), workspace=WORKTREE)
        self.assertIn("#89", session["user_text"])
        self.assertNotIn("<USER_REQUEST>", session["user_text"])


class CodeBuddyAdapterTests(unittest.TestCase):
    """CodeBuddy: flat JSONL, callId pairing, verified usage only when semantics are known."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def write(self, records, name="cb-1.jsonl"):
        return write_jsonl(self.root / "projects" / "encoded-bucket" / name, records)

    def test_contract_and_session_identity(self):
        self.assertIn("codebuddy", adapters.AGENTS)
        self.assertEqual(adapters.CONTRACTS["codebuddy"], "codebuddy-jsonl-v1")
        self.assertEqual(adapters.TURN_SEMANTICS["codebuddy"], "per_user_message")
        path = self.write(codebuddy_session(
            user_text="please fix issue #89", assistant_text="done"))
        session = adapters.parse_codebuddy(str(path))
        self.assertEqual(session["agent"], "codebuddy")
        self.assertEqual(session["contract"], "codebuddy-jsonl-v1")
        self.assertEqual(session["session_id"], "cb-1")
        self.assertEqual(session["cwd"], WORKTREE)
        self.assertEqual(session["workspace_roots"], [WORKTREE])
        self.assertEqual(session["first_at"], iso(1_760_000_000))
        self.assertEqual(session["user_text"], "please fix issue #89")
        self.assertEqual(len(session["turns"]), 1)
        self.assertEqual(session["gaps"], [])

    def test_call_result_pairing_output_facts_and_duration(self):
        tools = [
            {"call_id": "r1", "name": "Read", "arguments":
             {"file_path": "swarm/x.py", "offset": 10, "limit": 5},
             "output": "alpha\nbeta", "status": "completed", "duration_ms": 320},
            {"call_id": "b1", "name": "Bash", "arguments": {"command": "grep -rn foo ."},
             "output": "Process exited with code 1", "status": "completed",
             "duration_ms": 80},
            {"call_id": "t1", "name": "Bash", "arguments": {"command": "cat big"},
             "output": "Warning: truncated output (original token count: 9000)\npartial",
             "status": "completed", "duration_ms": 40},
            {"call_id": "e1", "name": "Bash", "arguments": {"command": "true"},
             "output": "", "status": "completed", "duration_ms": 5},
            {"call_id": "f1", "name": "Bash", "arguments": {"command": "cat missing"},
             "output": "boom", "status": "incomplete", "duration_ms": 7},
        ]
        records = codebuddy_session(tools=tools, user_text="fix issue #89")
        records.append({
            "id": "orphan-id", "type": "function_call_result", "sessionId": "cb-1",
            "cwd": WORKTREE, "timestamp": 1_760_000_099_000, "callId": "no-such-call",
            "name": "Bash", "status": "completed",
            "output": {"type": "text", "text": "stray output"},
        })
        session = adapters.parse_codebuddy(str(self.write(records)))
        calls = {call["call_id"]: call for call in session["tool_calls"]}
        self.assertEqual(len(session["tool_calls"]), 5)

        read = calls["r1"]
        self.assertEqual(read["kind"], "read")
        self.assertEqual(read["read_target"], {"path": "swarm/x.py", "start": 10, "end": 14,
                                               "source": "arguments"})
        self.assertEqual(read["timestamp"], iso(1_760_000_001))
        self.assertEqual(read["tool_wall_ms"], 320)
        self.assertEqual(read["result_at"], iso(1_760_000_001.5))
        self.assertEqual(read["output_digest"],
                         hashlib.sha256(b"alpha\nbeta").hexdigest())
        self.assertEqual(read["recorded_output_bytes"], len(b"alpha\nbeta"))
        self.assertFalse(read["output_truncated"])
        self.assertEqual(read["outcome"], "ok")
        self.assertIs(read["ok"], True)

        failed = calls["b1"]
        self.assertEqual(failed["kind"], "search")
        self.assertEqual(failed["search_terms"], ["foo"])
        self.assertEqual(failed["exit_code"], 1)
        self.assertIs(failed["ok"], False)
        self.assertEqual(failed["outcome"], "failed")
        self.assertIsNone(failed["output_digest"])
        self.assertEqual(failed["recorded_output_bytes"],
                         len("Process exited with code 1".encode()))
        self.assertEqual(failed["tool_wall_ms"], 80)

        truncated = calls["t1"]
        self.assertTrue(truncated["output_truncated"])
        self.assertIsNone(truncated["output_digest"])
        self.assertEqual(truncated["outcome"], "ok")

        empty = calls["e1"]
        self.assertIsNone(empty["output_digest"])
        self.assertEqual(empty["recorded_output_bytes"], 0)
        self.assertEqual(empty["outcome"], "ok")

        incomplete = calls["f1"]
        self.assertIs(incomplete["ok"], False)
        self.assertEqual(incomplete["outcome"], "failed")
        self.assertIsNone(incomplete["output_digest"])
        self.assertEqual(session["exit_code_coverage"]["results"], 6)
        self.assertEqual(session["exit_code_coverage"]["with_verdict"], 1)

    def test_exact_call_id_pairing_ignores_order_and_missing_id(self):
        records = codebuddy_session(
            tools=[], start_ms=1_760_000_000_000)
        records[1:1] = [
            {"type": "function_call", "sessionId": "cb-1", "cwd": WORKTREE,
             "timestamp": 1_760_000_001_000, "callId": "c1", "name": "Read",
             "arguments": json.dumps({"file_path": "a.py"})},
            {"type": "function_call", "sessionId": "cb-1", "cwd": WORKTREE,
             "timestamp": 1_760_000_001_100, "callId": "c2", "name": "Read",
             "arguments": json.dumps({"file_path": "b.py"})},
            {"type": "function_call_result", "sessionId": "cb-1", "cwd": WORKTREE,
             "timestamp": 1_760_000_002_000, "callId": "c2", "name": "Read",
             "status": "completed", "output": {"type": "text", "text": "B"}},
            {"type": "function_call_result", "sessionId": "cb-1", "cwd": WORKTREE,
             "timestamp": 1_760_000_002_100, "callId": "c1", "name": "Read",
             "status": "completed", "output": {"type": "text", "text": "A"}},
            {"type": "function_call_result", "sessionId": "cb-1", "cwd": WORKTREE,
             "timestamp": 1_760_000_002_200, "name": "Read",
             "status": "completed", "output": {"type": "text", "text": "orphan"}},
        ]
        session = adapters.parse_codebuddy(str(self.write(records)))
        calls = {call["call_id"]: call for call in session["tool_calls"]}
        self.assertEqual(calls["c1"]["output_digest"], hashlib.sha256(b"A").hexdigest())
        self.assertEqual(calls["c2"]["output_digest"], hashlib.sha256(b"B").hexdigest())
        self.assertEqual(session["exit_code_coverage"]["results"], 3)

    def test_read_target_edit_paths_poll_object_and_turn_duration(self):
        tools = [
            {"call_id": "c1", "name": "Read",
             "arguments": {"file_path": "swarm/x.py", "offset": 1, "limit": 20}},
            {"call_id": "c2", "name": "Edit",
             "arguments": {"file_path": "swarm/x.py", "old_string": "a", "new_string": "b"}},
            {"call_id": "c3", "name": "wait", "arguments": {"cell_id": "cell-9"}},
        ]
        session = adapters.parse_codebuddy(str(self.write(codebuddy_session(
            tools=tools, turn_duration_ms=4200, token_delta=999))))
        calls = {call["call_id"]: call for call in session["tool_calls"]}
        self.assertEqual(calls["c1"]["read_target"],
                         {"path": "swarm/x.py", "start": 1, "end": 20, "source": "arguments"})
        self.assertEqual(calls["c2"]["kind"], "edit")
        self.assertEqual(calls["c2"]["edit_paths"], ["swarm/x.py"])
        self.assertEqual(calls["c3"]["poll_object"], "cell-9")
        self.assertEqual(session["first_edit_call"], 2)
        self.assertEqual(session["turns"][0]["duration_s"], 4.2)
        # tokenDelta has no verified semantics: the usage stays unknown, never guessed as zero.
        self.assertFalse(session["usage"]["known"])
        self.assertEqual(session["usage"]["counter_semantics"], "unverified")
        self.assertIsNone(session["usage"]["total_tokens"])

    def test_usage_uses_verified_provider_counts_and_snapshots(self):
        path = self.write(codebuddy_session(usage={
            "input_tokens": 100, "output_tokens": 20, "total_tokens": 125,
            "cache_read_input_tokens": 5}), name="message-usage.jsonl")
        usage = adapters.parse_codebuddy(str(path))["usage"]
        self.assertTrue(usage["known"])
        self.assertEqual(usage["counter_semantics"], "cumulative_thread_snapshot")
        self.assertEqual((usage["total_tokens"], usage["input"], usage["output"],
                          usage["cached_input"]), (125, 100, 20, 5))

        raw = codebuddy_session(extra=[{
            "id": "raw-1", "type": "reasoning", "sessionId": "cb-1", "cwd": WORKTREE,
            "timestamp": 1_760_000_099_000,
            "providerData": {"rawUsage": {
                "prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 125,
                "prompt_tokens_details": {"cached_tokens": 5},
                "completion_tokens_details": {"reasoning_tokens": 3}}}}])
        usage = adapters.parse_codebuddy(str(self.write(raw, "raw-usage.jsonl")))["usage"]
        self.assertTrue(usage["known"])
        self.assertEqual(usage["counter_semantics"], "per_request_sum")
        self.assertEqual((usage["total_tokens"], usage["input"], usage["output"],
                          usage["cached_input"], usage["reasoning"]),
                         (125, 100, 20, 5, 3))

        credit = codebuddy_session(extra=[{
            "id": "credit-1", "type": "credit-usage", "cwd": WORKTREE,
            "timestamp": 1_760_000_099_000,
            "providerData": {"billingUsage": {
                "prompt_tokens": 80, "completion_tokens": 10,
                "cache_read_input_tokens": 20}}}])
        usage = adapters.parse_codebuddy(str(self.write(credit, "credit.jsonl")))["usage"]
        self.assertTrue(usage["known"])
        self.assertEqual((usage["total_tokens"], usage["input"], usage["output"],
                          usage["cached_input"]), (90, 80, 10, 20))

    def test_unknown_record_type_and_missing_usage_are_reported_not_zero(self):
        records = codebuddy_session(extra=[{
            "type": "mystery", "cwd": WORKTREE, "timestamp": 1_760_000_099_000}])
        session = adapters.parse_codebuddy(str(self.write(records, "unknown.jsonl")))
        self.assertEqual([(gap["kind"], gap.get("record_type")) for gap in session["gaps"]],
                         [("unknown_record_type", "mystery")])
        self.assertFalse(session["usage"]["known"])
        self.assertIsNone(session["usage"]["total_tokens"])


class AdapterTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def test_pi_glob_rejection_is_paired_by_call_id_without_changing_verdicts(self):
        for code in (0, 1, None):
            with self.subTest(exit_code=code):
                output = "(eval):1: no matches found: --include=*.py"
                if code is not None:
                    output += f"\nProcess exited with code {code}"
                records = pi_session(tool_output=output)
                records[2]["message"]["content"].append(
                    {"type": "toolCall", "id": "other", "name": "bash",
                     "arguments": {"command": "pwd"}})
                path = write_jsonl(self.root / "pi.jsonl", records)
                session = adapters.parse_pi(str(path))
                rejected, other = session["tool_calls"]
                self.assertEqual(rejected["zsh_glob_rejection"],
                                 {"marker": "no matches found", "line": 4,
                                  "timestamp": iso(1061), "next_line": None, "next_timestamp": None})
                self.assertIsNone(other["zsh_glob_rejection"])
                self.assertEqual(rejected["exit_code"], code)
                self.assertIs(rejected["ok"], None if code is None else code == 0)
                self.assertEqual(session["exit_code_coverage"],
                                 {"results": 1, "with_verdict": int(code is not None)})

    def test_rollout_glob_rejection_covers_both_output_channels_and_markers(self):
        for agent in ("codex-ark", "trae"):
            for channel in ("function_call", "custom_tool_call"):
                for marker in ("no matches found", "nomatch: no match"):
                    for code in (0, 1, None):
                        with self.subTest(agent=agent, channel=channel, marker=marker, code=code):
                            records = rollout(agent=agent)
                            if channel == "custom_tool_call":
                                records[2]["payload"] = {
                                    "type": channel, "name": "exec", "call_id": "c1",
                                    "input": 'await tools.exec_command({"cmd":"rg foo ."});'}
                            output = f"(eval):1: {marker}: --include=*.py"
                            if code is not None:
                                output += f"\nProcess exited with code {code}"
                            records[3]["payload"].update(
                                type=channel + "_output",
                                output=[{"type": "input_text", "text": output}])
                            # A newer unrelated call must not steal the earlier call's output.
                            records.insert(3, {"type": "response_item", "payload": {
                                "type": "function_call", "name": "Bash", "call_id": "other",
                                "arguments": '{"command":"pwd"}'}})
                            path = write_jsonl(self.root / "rollout.jsonl", records)
                            session = adapters.parse_codex_rollout(str(path), agent)
                            rejected, other = session["tool_calls"]
                            self.assertEqual(rejected["zsh_glob_rejection"],
                                             {"marker": marker, "line": 5,
                                              "timestamp": iso(1011), "next_line": 6,
                                              "next_timestamp": iso(1012)})
                            self.assertIsNone(other["zsh_glob_rejection"])
                            self.assertEqual(rejected["exit_code"], code)
                            self.assertIs(rejected["ok"], None if code is None else code == 0)
                            self.assertEqual(session["exit_code_coverage"],
                                             {"results": 1, "with_verdict": int(code is not None)})

    def test_unpaired_output_does_not_assign_glob_rejection_to_another_call(self):
        records = rollout()
        records[2]["payload"].pop("call_id")
        records[3]["payload"].pop("call_id")
        records[3]["payload"]["output"] = "zsh:1: no matches found: *.py\nProcess exited with code 1"
        path = write_jsonl(self.root / "unpaired.jsonl", records)
        session = adapters.parse_codex_rollout(str(path), "trae")
        self.assertIsNone(session["tool_calls"][0]["zsh_glob_rejection"])
        self.assertEqual(session["tool_calls"][0]["exit_code"], 1)
        self.assertIs(session["tool_calls"][0]["ok"], False)

    def test_mismatched_output_id_does_not_attach_rejection(self):
        records = rollout()
        records[3]["payload"].update(call_id="unknown", output="zsh:1: no matches found: *.py")
        path = write_jsonl(self.root / "mismatch.jsonl", records)
        session = adapters.parse_codex_rollout(str(path), "codex-ark")
        self.assertIsNone(session["tool_calls"][0]["zsh_glob_rejection"])

    def test_glob_marker_requires_shell_tool_and_line_start_diagnostic(self):
        cases = [
            ("zsh:1: no matches found: --include=*.py", True),
            ("(eval):1: no matches found: --include=*.py", True),
            ("zsh:1: nomatch: no match: *.py", True),
            ("docs/guide.md:42:zsh:1: no matches found: --include=*.py", False),
            ("> `(eval):1: no matches found: --include=*.py`", False),
            ("`zsh:1: no matches found: *.py`", False),
            ("The output says zsh:1: no matches found: *.py", False),
            ("no matches found: *.py", False),
            ("nomatch: no match: *.py", False),
            ("Some docs mention no matches found", False),
        ]
        for name in ("bash", "read", "grep"):
            for output, diagnostic in cases:
                with self.subTest(tool=name, output=output):
                    records = pi_session(tool_output=output)
                    records[2]["message"]["content"][0]["name"] = name
                    path = write_jsonl(self.root / "pi-marker.jsonl", records)
                    pi_call = adapters.parse_pi(str(path))["tool_calls"][0]
                    records = rollout(tool_name=name, command="git grep -n 'no matches found' -- '*.md'")
                    records[3]["payload"]["output"] = output
                    path = write_jsonl(self.root / "rollout-marker.jsonl", records)
                    rollout_call = adapters.parse_codex_rollout(str(path), "trae")["tool_calls"][0]
                    for call in (pi_call, rollout_call):
                        self.assertEqual(bool(call["zsh_glob_rejection"]), diagnostic and name == "bash")

    def test_multipart_output_keeps_a_later_part_diagnostic_at_line_start(self):
        records = pi_session(tool_output="first part")
        records[3]["message"]["content"].append(
            {"type": "text", "text": "zsh:1: no matches found: --include=*.py"})
        path = write_jsonl(self.root / "pi-multipart.jsonl", records)
        call = adapters.parse_pi(str(path))["tool_calls"][0]
        self.assertEqual(call["zsh_glob_rejection"]["marker"], "no matches found")

        records = rollout()
        records[3]["payload"]["output"] = [
            {"type": "input_text", "text": "first part"},
            {"type": "input_text", "text": "zsh:1: no matches found: --include=*.py"}]
        path = write_jsonl(self.root / "rollout-multipart.jsonl", records)
        call = adapters.parse_codex_rollout(str(path), "trae")["tool_calls"][0]
        self.assertEqual(call["zsh_glob_rejection"]["marker"], "no matches found")

    def test_glob_rejection_defaults_to_unknown_without_output_evidence(self):
        for output in ("ok", "Process exited with code 0"):
            path = write_jsonl(self.root / "clean.jsonl", pi_session(tool_output=output))
            session = adapters.parse_pi(str(path))
            self.assertIsNone(session["tool_calls"][0]["zsh_glob_rejection"])

    def test_pi_turns_and_tool_pairing(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "s.jsonl",
                           pi_session())
        session = adapters.parse_pi(str(path))
        self.assertEqual(session["session_id"], "pi-1")
        self.assertEqual(len(session["turns"]), 1)
        self.assertEqual(session["turns"][0]["duration_s"], 59.0)
        self.assertEqual(session["tool_calls_by_kind"], {"search": 1})
        self.assertIs(session["tool_calls"][0]["ok"], None)  # this fixture's output states no exit code
        self.assertEqual(session["gaps"], [])

    def test_pi_parses_the_exit_code_from_a_tool_result(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "fail.jsonl",
                           pi_session(tool_output="Process exited with code 1"))
        session = adapters.parse_pi(str(path))
        self.assertEqual(session["exit_code_coverage"], {"results": 1, "with_verdict": 1})
        self.assertEqual(session["tool_calls"][0]["exit_code"], 1)
        self.assertIs(session["tool_calls"][0]["ok"], False)

    def test_a_session_without_verdicts_reports_blind_rules(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "blind.jsonl",
                           pi_session())
        session = adapters.parse_pi(str(path))
        self.assertEqual(session["exit_code_coverage"], {"results": 1, "with_verdict": 0})
        facts = retrospective.build_facts(WORKTREE, issue=None,
                                          roots={"pi": str(self.root / "pi"),
                                                 "trae": str(self.root / "nope"),
                                                 "codex-ark": str(self.root / "nope")})
        self.assertEqual([item["rules"] for item in facts["completeness"]["blind_rules"]],
                         [["consecutive_tool_error", "repeated_failing_test"],
                          ["blind_symbol_search"]])
        # The second entry is the synthetic worktree carrying no generated index: the search rule
        # cannot fire there, which is a capability limit of the input, not of the session.
        self.assertIn("missing", facts["completeness"]["blind_rules"][1]["reason"])
        # a capability limit, not a defect: the verdict is not downgraded for it
        self.assertEqual(facts["completeness"]["verdict"], "complete")

    def test_pi_calls_carry_the_search_pattern_and_the_paired_result_line(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "annot.jsonl",
                           pi_session(command="git grep -n file_sha256 -- 'swarm/*.py'"))
        call = adapters.parse_pi(str(path))["tool_calls"][0]
        self.assertEqual(call["search_terms"], ["file_sha256"])
        self.assertIsNone(call["test_scope"])  # not a test call
        self.assertEqual((call["result_line"], call["result_at"]), (4, iso(1061)))

    def test_paired_output_diagnostics_are_kept_on_the_call(self):
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "30" / "markers.jsonl",
                           rollout_calls([("Bash", "orca orchestration worker-show --dispatch d", 1,
                                           '{"code": "file_pin_changed"}')]))
        call = adapters.parse_codex_rollout(str(path), "trae")["tool_calls"][0]
        self.assertEqual(call["output_markers"],
                         [{"rule": "protocol_gate_bounce", "marker": "file_pin_changed", "line": 4}])

    def test_a_pi_read_call_records_its_path_and_range(self):
        records = pi_session()
        records[2]["message"]["content"][0].update(
            name="Read", arguments={"file_path": "/x/y.py", "offset": 10, "limit": 5})
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "read.jsonl", records)
        call = adapters.parse_pi(str(path))["tool_calls"][0]
        self.assertEqual(call["read_target"],
                         {"path": "/x/y.py", "start": 10, "end": 14, "source": "arguments"})

    def test_rollout_calls_carry_the_test_scope(self):
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "30" / "scope.jsonl",
                           rollout_calls([("Bash", "tests/run_offline.sh --fast", 0),
                                          ("Bash", "tests/run_blast.sh --range main", 0)]))
        calls = adapters.parse_codex_rollout(str(path), "trae")["tool_calls"]
        self.assertEqual([call["test_scope"] for call in calls], ["full", "targeted"])
        self.assertEqual([call["result_line"] for call in calls], [4, 6])
        self.assertEqual(calls[0]["result_at"], iso(1002))

    def test_pi_unknown_record_type_is_reported(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "u.jsonl",
                           pi_session() + [{"type": "mystery", "timestamp": iso(1070)}])
        session = adapters.parse_pi(str(path))
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["unknown_record_type"])

    def test_pi_broken_parent_link_is_a_gap(self):
        path = write_jsonl(self.root / "pi" / retrospective.pi_slug(WORKTREE) / "s.jsonl",
                           pi_session(broken_link=True))
        session = adapters.parse_pi(str(path))
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["broken_parent_link"])

    def test_trae_subagent_parentage_and_duration(self):
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl",
                           rollout(thread_source="subagent", parent="P"))
        session = adapters.parse_codex_rollout(str(path), "trae")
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
        session = adapters.parse_codex_rollout(str(path), "trae")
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
        session = adapters.parse_codex_rollout(str(path), "trae")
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
        session = adapters.parse_codex_rollout(str(path), "trae")
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["turn_without_start"])
        self.assertEqual(session["turns"][0]["duration_s"], 200.0)
        self.assertIsNotNone(session["turns"][0]["started_at"])

    def test_only_trae_gateway_model_failures_produce_the_gateway_gap(self):
        for message, code in (
            ("Model response timeout, please try again later. (993)", 993),
            ("(992) Model response failed, please try again later.", 992),
            ("Unrelated error (993)", None),
            ("Model response failed (993)", None),
            ("Model response timeout (991)", None),
            (None, None),
        ):
            with self.subTest(message=message):
                records = rollout()[:2] + [{
                    "timestamp": iso(1200), "type": "event_msg", "payload": {
                        "type": "task_complete", "turn_id": "T0",
                        "error": {"message": message} if message else None,
                    },
                }]
                path = write_jsonl(self.root / "rollout-gateway.jsonl", records)
                session = adapters.parse_codex_rollout(str(path), "trae")
                self.assertEqual(session["turns"][0].get("error_code"), code)
                gaps = [gap for gap in session["gaps"] if gap["kind"] == "turn_gateway_error"]
                self.assertEqual([gap["error_code"] for gap in gaps], [code] if code else [])

    def test_aborted_turn_closes_the_turn_and_is_reported(self):
        records = rollout()
        records.insert(3, {"timestamp": iso(1300), "ordinal": 70, "type": "event_msg",
                           "payload": {"type": "turn_aborted", "turn_id": "T0"}})
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-4.jsonl", records)
        session = adapters.parse_codex_rollout(str(path), "trae")
        self.assertIn("turn_aborted", [gap["kind"] for gap in session["gaps"]])
        self.assertIsNotNone(session["turns"][0]["ended_at"])

    def test_unfinished_turn_is_a_gap_not_a_silent_zero_duration(self):
        records = rollout()[:2]  # task_started, then the transcript ends
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-5.jsonl", records)
        session = adapters.parse_codex_rollout(str(path), "trae")
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["open_turn"])
        self.assertIsNone(session["turns"][0]["duration_s"])

    def test_unknown_record_type_is_reported_not_dropped(self):
        # Forward-compat: a type this adapter has never seen (`local_shell_call`, a new release)
        # must show up as a gap so "no calls" is never implied.
        records = rollout()
        records.insert(2, {"timestamp": iso(1002), "ordinal": 60, "type": "response_item",
                           "payload": {"type": "local_shell_call", "name": "shell"}})
        path = write_jsonl(self.root / "trae" / "2026" / "11" / "29" / "rollout-6.jsonl", records)
        session = adapters.parse_codex_rollout(str(path), "trae")
        gap = next(gap for gap in session["gaps"] if gap["kind"] == "unknown_record_type")
        self.assertEqual(gap["record_type"], "response_item/local_shell_call")
        self.assertEqual(gap["count"], 1)

    def test_malformed_line_is_reported_not_dropped(self):
        path = self.root / "trae" / "2026" / "11" / "29" / "rollout-1.jsonl"
        write_jsonl(path, rollout())
        path.write_text(path.read_text(encoding="utf-8") + "{not json\n", encoding="utf-8")
        session = adapters.parse_codex_rollout(str(path), "trae")
        self.assertEqual([gap["kind"] for gap in session["gaps"]], ["malformed_line"])



class CodexAndEnvelopeTests(unittest.TestCase):
    """Real codex rollouts: bare `cmd:` script keys, exec output envelopes, shared results."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def rollout_with(self, records, name="rollout-codex.jsonl"):
        return write_jsonl(self.root / "codex" / "2026" / "12" / "18" / name, records)

    def exec_pair(self, ordinal, call_id, script, output_text, at=1002):
        return [
            {"timestamp": iso(at), "ordinal": ordinal, "type": "response_item",
             "payload": {"type": "custom_tool_call", "name": "exec", "call_id": call_id,
                         "input": script}},
            {"timestamp": iso(at + 1), "ordinal": ordinal + 1, "type": "response_item",
             "payload": {"type": "custom_tool_call_output", "call_id": call_id,
                         "output": [{"type": "input_text", "text": output_text}]}},
        ]

    def base(self):
        return rollout(agent="codex")

    def test_codex_is_a_first_class_rollout_agent(self):
        self.assertIn("codex", adapters.AGENTS)
        self.assertEqual(adapters.CONTRACTS["codex"], "codex-jsonl-v1")
        self.assertEqual(adapters.TURN_SEMANTICS["codex"], "per_task_started")
        records = self.base()
        records.insert(2, {"timestamp": iso(1002), "ordinal": 50, "type": "response_item",
                           "payload": {"type": "additional_tools", "tools": []}})
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        self.assertEqual(session["agent"], "codex")
        self.assertEqual(session["contract"], "codex-jsonl-v1")
        self.assertNotIn("response_item/additional_tools",
                         [gap.get("record_type") for gap in session["gaps"]
                          if gap["kind"] == "unknown_record_type"])

    def test_bare_cmd_key_forms_are_extracted(self):
        scripts = [
            ('await tools.exec_command({cmd:"cat src/x.py"});', "cat src/x.py"),
            ("await tools.exec_command({cmd:'cat src/y.py'});", "cat src/y.py"),
            ("await tools.exec_command({cmd:`cat src/z.py`});", "cat src/z.py"),
            ('await tools.exec_command({cmd:"a" + b});', None),
            ("await tools.exec_command({cmd: load('run.sh')});", None),
            ("await tools.exec_command({cmd:`echo ${HOME}`});", None),
            ("await tools.exec_command({cmd:`echo $(pwd)`});", None),
        ]
        records = self.base()
        ordinal = 50
        for position, (script, expected) in enumerate(scripts):
            records.extend(self.exec_pair(ordinal, f"e{position}", script,
                                          "out", at=1010 + position))
            ordinal += 2
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        commands = [call.get("command") for call in session["tool_calls"]
                    if call.get("name") == "exec_command"]
        self.assertEqual(len(commands), len(scripts))
        for command, (_, expected) in zip(commands, scripts):
            if expected is None:
                self.assertIsNone(command)
            else:
                self.assertTrue(command.startswith(expected.split()[0])
                                or expected in command, command)

    def test_shared_script_output_is_not_attributed(self):
        script = ('await Promise.allSettled([tools.exec_command({cmd:"cat a"}),'
                  'tools.exec_command({cmd:"cat b"})]);')
        records = self.base()
        records.extend(self.exec_pair(50, "shared-1", script, "combined out"))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        inner = [call for call in session["tool_calls"]
                 if call.get("name") == "exec_command"]
        self.assertEqual(len(inner), 2)
        self.assertTrue(all(call["call_id"] is None for call in inner))
        self.assertTrue(all(call["shared_output"] for call in inner))
        self.assertTrue(all(call["exit_code"] is None for call in inner))
        self.assertTrue(all(call["output_digest"] is None for call in inner))

    def test_single_script_pairs_output_and_digest(self):
        records = self.base()
        records.extend(self.exec_pair(50, "one-1",
                                      'await tools.exec_command({cmd:"cat src/x.py"});',
                                      "line one\nline two"))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        call = next(c for c in session["tool_calls"]
                    if c.get("name") == "exec_command")
        self.assertEqual(call["call_id"], "one-1")
        self.assertFalse(call["shared_output"])
        self.assertIsNotNone(call["output_digest"])
        self.assertIsNotNone(call["result_at"])

    def test_exec_envelope_wall_time_is_not_content(self):
        records = self.base()
        records.extend(self.exec_pair(50, "w1",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      "Script completed\nWall time 1.2 seconds\nOutput:\nsame body"))
        records.extend(self.exec_pair(52, "w2",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      "Script completed\nWall time 9.9 seconds\nOutput:\nsame body"))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        digests = [c["output_digest"] for c in session["tool_calls"]
                   if c.get("name") == "exec_command"]
        self.assertEqual(len(digests), 2)
        self.assertIsNotNone(digests[0])
        self.assertEqual(digests[0], digests[1])

    def test_chunk_envelope_and_running_status(self):
        done = json.dumps({"chunk_id": "ab12", "exit_code": 0,
                            "output": "chunk body", "wall_time_seconds": 1.5})
        running = json.dumps({"chunk_id": "cd34", "session_id": "s",
                               "output": "partial", "wall_time_seconds": 0.4})
        records = self.base()
        records.extend(self.exec_pair(50, "c1",
                                      'await tools.exec_command({cmd:"cat f"});', done))
        records.extend(self.exec_pair(52, "c2",
                                      'await tools.exec_command({cmd:"cat f"});', running))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        calls = [c for c in session["tool_calls"] if c.get("name") == "exec_command"]
        self.assertEqual(calls[0]["exit_code"], 0)
        self.assertIsNotNone(calls[0]["output_digest"])
        # A running chunk has no verdict and digests content+status, not chunk ids.
        self.assertIsNone(calls[1]["exit_code"])
        self.assertIsNotNone(calls[1]["output_digest"])
        self.assertNotEqual(calls[0]["output_digest"], calls[1]["output_digest"])

    def test_failed_truncated_and_empty_outputs_have_no_digest(self):
        records = self.base()
        records.extend(self.exec_pair(50, "f1",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      "Script completed\nOutput:\nboom\nProcess exited with code 1"))
        records.extend(self.exec_pair(52, "f2",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      "Warning: truncated output (original token count: 9000)\npartial"))
        records.extend(self.exec_pair(54, "f3",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      "Script completed\nWall time 0.1 seconds\nOutput:\n"))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        calls = [c for c in session["tool_calls"] if c.get("name") == "exec_command"]
        self.assertTrue(all(c["output_digest"] is None for c in calls))

    def test_wait_call_records_its_poll_object(self):
        records = self.base()
        records.append({"timestamp": iso(1010), "ordinal": 60, "type": "response_item",
                        "payload": {"type": "function_call", "name": "wait", "call_id": "w1",
                                    "arguments": json.dumps({"cell_id": "cell-9",
                                                              "yield_time_ms": 500})}})
        records.append({"timestamp": iso(1011), "ordinal": 61, "type": "response_item",
                        "payload": {"type": "function_call_output", "call_id": "w1",
                                    "output": [{"type": "input_text",
                                                "text": "Script running with cell ID 9\n"
                                                        "Wall time 0.5 seconds\nOutput:\nstill waiting\n"}]}})
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        call = next(c for c in session["tool_calls"] if c.get("name") == "wait")
        self.assertEqual(call["poll_object"], "cell-9")
        self.assertIsNotNone(call["output_digest"])

    def test_pi_result_text_is_hashed_verbatim(self):
        import hashlib
        text = "Script completed\nWall time 1.0 seconds\nOutput:\nlooks like a wrapper"
        path = write_jsonl(self.root / "pi" / "s.jsonl", pi_session(tool_output=text))
        session = adapters.parse_pi(str(path))
        call = session["tool_calls"][0]
        self.assertEqual(call["output_digest"],
                         hashlib.sha256(text.encode()).hexdigest())

    def test_shared_script_output_counts_once_on_outer_call(self):
        # P0-2: the script-level call owns the paired result; inner actions
        # stay unpaired — bytes are counted once, never doubled or dropped.
        script = ('await Promise.allSettled([tools.exec_command({cmd:"cat a"}),'
                  'tools.exec_command({cmd:"cat b"})]);')
        records = self.base()
        records.extend(self.exec_pair(50, "shared-2", script,
                                      "Script completed\nWall time 2.5 seconds\n"
                                      "Output:\nshared body text"))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        wrapper = next(c for c in session["tool_calls"]
                       if c.get("measurement_scope") == "script")
        self.assertEqual(wrapper["call_id"], "shared-2")
        self.assertEqual(wrapper["name"], "exec")
        self.assertIsNotNone(wrapper["output_digest"])
        self.assertEqual(wrapper["recorded_output_bytes"],
                         len("shared body text".encode()))
        self.assertEqual(wrapper["outcome"], "ok")
        self.assertEqual(wrapper["tool_wall_ms"], 2500)
        self.assertFalse(wrapper["output_truncated"])
        inner = [c for c in session["tool_calls"]
                 if c.get("measurement_scope") == "inner"]
        self.assertEqual(len(inner), 2)
        self.assertTrue(all(c["recorded_output_bytes"] is None for c in inner))
        self.assertTrue(all(c["outcome"] == "unknown" for c in inner))
        self.assertTrue(all(c["parent_call_id"] == "shared-2" for c in inner))

    def test_output_facts_fields_on_paired_call(self):
        records = self.base()
        records.extend(self.exec_pair(
            50, "facts-1", 'await tools.exec_command({cmd:"cat f"});',
            json.dumps({"chunk_id": "zz", "exit_code": 0,
                        "output": "body", "wall_time_seconds": 3.25})))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        call = next(c for c in session["tool_calls"]
                    if c.get("call_id") == "facts-1")
        self.assertEqual(call["recorded_output_bytes"], len("body".encode()))
        self.assertEqual(call["tool_wall_ms"], 3250)
        self.assertEqual(call["outcome"], "ok")
        self.assertFalse(call["output_truncated"])
        self.assertEqual(call["measurement_scope"], "call")
        self.assertIsNone(call["parent_call_id"])

    def test_failed_call_records_failed_outcome(self):
        records = self.base()
        records.extend(self.exec_pair(
            50, "fail-1", 'await tools.exec_command({cmd:"cat f"});',
            "Script completed\nWall time 0.5 seconds\nOutput:\nboom"))
        # exit verdict comes from _exit_code on the raw text; force failure
        # via a non-zero exit marker the parser recognizes.
        records[-1]["payload"]["output"] = [
            {"type": "input_text",
             "text": "Script completed\nWall time 0.5 seconds\nOutput:\n"
                     "Process exited with code 3"}]
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        call = next(c for c in session["tool_calls"]
                    if c.get("call_id") == "fail-1")
        self.assertEqual(call["outcome"], "failed")
        # Failure suppresses the digest, not the measurement: the stored
        # output bytes and wall clock are still recorded facts.
        self.assertEqual(call["recorded_output_bytes"],
                         len("Process exited with code 3".encode()))
        self.assertEqual(call["tool_wall_ms"], 500)
        self.assertIsNone(call["output_digest"])

    def test_truncated_and_running_outputs_keep_measurements(self):
        # Digest gating stays strict, but bytes/wall_ms are recorded facts:
        # the largest outputs are exactly the truncated ones large_output
        # must see, and a running snapshot still carries its wall clock.
        records = self.base()
        records.extend(self.exec_pair(
            50, "t1", 'await tools.exec_command({cmd:"cat big"});',
            "Script completed\nWall time 4.0 seconds\nOutput:\n"
            "Warning: truncated output (original token count: 9000)\n"
            + "z" * 40_000))
        records.extend(self.exec_pair(
            52, "t2", 'await tools.exec_command({cmd:"wait"});',
            "Script running with cell ID 9\nWall time 31.0 seconds\nOutput:\n"))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        calls = {c["call_id"]: c for c in session["tool_calls"]
                 if c.get("call_id") in ("t1", "t2")}
        truncated, running = calls["t1"], calls["t2"]
        self.assertIsNone(truncated["output_digest"])
        self.assertTrue(truncated["output_truncated"])
        self.assertGreater(truncated["recorded_output_bytes"], 40_000)
        self.assertEqual(truncated["tool_wall_ms"], 4000)
        self.assertIsNone(running["output_digest"])
        self.assertEqual(running["recorded_output_bytes"], 0)
        self.assertEqual(running["tool_wall_ms"], 31_000)
        self.assertEqual(running["outcome"], "running")

    def test_nested_exec_envelope_ignores_timing_and_chunk_id(self):
        # Measured real shape: `Script <state>` head, then `Output:` carrying a JSON
        # chunk whose chunk_id/wall_time_seconds change every run. Only the inner
        # output text is content.
        def wrapped(chunk_id, wall, code, inner):
            chunk = json.dumps({"chunk_id": chunk_id, "exit_code": code,
                                "output": inner, "wall_time_seconds": wall})
            return "Script completed\nWall time %s seconds\nOutput:\n%s" % (wall, chunk)
        records = self.base()
        records.extend(self.exec_pair(50, "n1",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      wrapped("aa11", 1.0, 0, "same body")))
        records.extend(self.exec_pair(52, "n2",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      wrapped("bb22", 8.8, 0, "same body")))
        records.extend(self.exec_pair(54, "n3",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      wrapped("cc33", 2.0, 1, "same body")))
        records.extend(self.exec_pair(56, "n4",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      wrapped("dd44", 3.0, 0, "")))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        calls = [c for c in session["tool_calls"] if c.get("name") == "exec_command"]
        self.assertEqual(calls[0]["output_digest"], calls[1]["output_digest"])
        self.assertIsNotNone(calls[0]["output_digest"])
        # Inner exit_code=1 is a failure: no content identity. Empty inner output
        # cannot be replaced by a status marker: no digest either.
        self.assertIsNone(calls[2]["output_digest"])
        self.assertIsNone(calls[3]["output_digest"])

    def test_outer_and_inner_wall_times_stay_separate(self):
        # Measured real shape (#161): the script head reports its own short
        # duration while the inner chunk carries the command's real wall time.
        # The outer figure feeds tool_wall_ms; the inner one is recorded
        # separately and never re-added to the outer total.
        chunk = json.dumps({"chunk_id": "zz9", "exit_code": 0,
                            "output": "inner body", "wall_time_seconds": 227.79})
        output = ("Script completed\nWall time 0.3 seconds\nOutput:\n" + chunk)
        records = self.base()
        records.extend(self.exec_pair(50, "wall-1",
                                      'await tools.exec_command({cmd:"cat f"});',
                                      output))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        call = next(c for c in session["tool_calls"]
                    if c.get("call_id") == "wall-1")
        self.assertEqual(call["tool_wall_ms"], 300)
        self.assertEqual(call["inner_tool_wall_ms"], 227_790)
        self.assertEqual(call["recorded_output_bytes"], len("inner body".encode()))

    def test_multi_part_output_keeps_only_first_wall_as_outer(self):
        # Measured real shape (#161 4th result): 7 content parts — a Script
        # head reporting 0.3s, then independent JSON chunks each carrying the
        # command's 227.79s. Only the head's wall is the outer report; every
        # chunk wall is inner and must not re-enter the outer total.
        chunk = json.dumps({"chunk_id": "c", "exit_code": 0,
                            "output": "piece", "wall_time_seconds": 227.79})
        parts = (["Script completed\nWall time 0.3 seconds\nOutput:\n"] +
                 [chunk] * 6)
        records = self.base()
        records.append({"timestamp": iso(1002), "ordinal": 50,
                        "type": "response_item",
                        "payload": {"type": "custom_tool_call", "name": "exec",
                                    "call_id": "mp-1",
                                    "input": 'await tools.exec_command({cmd:"cat f"});'}})
        records.append({"timestamp": iso(1003), "ordinal": 51,
                        "type": "response_item",
                        "payload": {"type": "custom_tool_call_output",
                                    "call_id": "mp-1",
                                    "output": [{"type": "input_text", "text": p}
                                               for p in parts]}})
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        call = next(c for c in session["tool_calls"] if c.get("call_id") == "mp-1")
        self.assertEqual(call["tool_wall_ms"], 300)
        self.assertEqual(call["inner_tool_wall_ms"], 227_790)

    def test_sandbox_permissions_maps_per_call_boundary(self):
        # `sandbox_permissions` sits inside one inner call's own argument
        # span — here ~800 chars past the call head, beyond any fixed window —
        # and must not leak onto the neighbouring call in the same script.
        padding = "x" * 800
        script = (
            'await tools.exec_command({cmd:"cat a"});'
            'await tools.exec_command({cmd:"cat b", note:"' + padding + '",'
            ' sandbox_permissions:"require_escalated"});'
            'await tools.exec_command({cmd:"cat c"});')
        records = self.base()
        records.extend(self.exec_pair(50, "esc-1", script, "done"))
        # A plain function_call argument maps the same way.
        records.append({"timestamp": iso(1010), "ordinal": 60, "type": "response_item",
                        "payload": {"type": "function_call", "name": "exec_command",
                                    "call_id": "esc-2",
                                    "arguments": json.dumps(
                                        {"cmd": "cat d",
                                         "sandbox_permissions": "require_escalated"})}})
        records.append({"timestamp": iso(1011), "ordinal": 61, "type": "response_item",
                        "payload": {"type": "function_call_output", "call_id": "esc-2",
                                    "output": [{"type": "input_text", "text": "ok"}]}})
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        inner = [c for c in session["tool_calls"]
                 if c.get("measurement_scope") == "inner"]
        self.assertEqual(len(inner), 3)
        self.assertFalse(inner[0]["requires_escalation"])
        self.assertTrue(inner[1]["requires_escalation"])
        self.assertFalse(inner[2]["requires_escalation"])
        plain = next(c for c in session["tool_calls"] if c.get("call_id") == "esc-2")
        self.assertTrue(plain["requires_escalation"])
        # The request is a recorded parameter — never an approval verdict.
        self.assertIsNone(plain.get("approved_by"))

    def test_sandbox_permissions_ignores_strings_and_variables(self):
        # Negative cases measured on real traces: the words inside a cmd
        # string literal are payload text, and an unquoted identifier is a
        # variable reference — neither is a recorded escalation request.
        script = (
            'await tools.exec_command({cmd:\'echo sandbox_permissions: "require_escalated"\'});'
            'await tools.exec_command({cmd:"cat b", sandbox_permissions: require_escalated});'
            'await tools.exec_command({cmd:"cat c", require_escalated: needApproval});'
            'await tools.exec_command({cmd:"cat d", require_escalated: true});')
        records = self.base()
        records.extend(self.exec_pair(50, "esc-neg", script, "done"))
        path = self.rollout_with(records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        inner = [c for c in session["tool_calls"]
                 if c.get("measurement_scope") == "inner"]
        self.assertEqual(len(inner), 4)
        self.assertFalse(inner[0]["requires_escalation"])
        self.assertFalse(inner[1]["requires_escalation"])
        self.assertFalse(inner[2]["requires_escalation"])
        self.assertTrue(inner[3]["requires_escalation"])


class ProviderRetryAdapterTests(unittest.TestCase):
    """Explicit retry fields are extracted without swallowing known records."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def test_pi_known_message_with_retry_fields_keeps_turn_and_calls(self):
        records = pi_session()
        records.append({
            "type": "message", "id": "a2", "parentId": "a1",
            "timestamp": iso(1070),
            "message": {"role": "assistant", "content": [],
                        "status_code": 429,
                        "started_at": iso(1020), "ended_at": iso(1050)}})
        path = write_jsonl(self.root / "pi" / "retry.jsonl", records)
        session = adapters.parse_pi(str(path))
        self.assertEqual(len(session["provider_retry_waits"]), 1)
        event = session["provider_retry_waits"][0]
        self.assertEqual((event["started_at"], event["ended_at"]),
                         (iso(1020), iso(1050)))
        self.assertEqual(session["turns"][0]["ended_at"], iso(1070))
        self.assertEqual(len(session["tool_calls"]), 1)

    def test_pi_custom_marker_combines_with_inner_interval(self):
        records = pi_session()
        records.insert(2, {
            "type": "custom", "customType": "provider_retry_wait",
            "data": {"started_at": iso(1020), "ended_at": iso(1050)}})
        path = write_jsonl(self.root / "pi" / "cross.jsonl", records)
        session = adapters.parse_pi(str(path))
        self.assertEqual(len(session["provider_retry_waits"]), 1)
        event = session["provider_retry_waits"][0]
        self.assertEqual((event["started_at"], event["ended_at"]),
                         (iso(1020), iso(1050)))
        self.assertEqual(event["reason"], "retry")

    def test_codex_known_task_complete_with_retry_fields_still_closes_turn(self):
        records = rollout(agent="codex")
        complete = records[-1]
        self.assertEqual(complete["payload"]["type"], "task_complete")
        complete["payload"].update({
            "status_code": 429, "reason": "rate_limit",
            "retry_after_ms": 60000})
        path = write_jsonl(self.root / "cx" / "retry.jsonl", records)
        session = adapters.parse_codex_rollout(str(path), "codex")
        self.assertEqual(len(session["provider_retry_waits"]), 1)
        self.assertEqual(session["provider_retry_waits"][0]["started_at"],
                         iso(1200))
        self.assertEqual(session["provider_retry_waits"][0]["ended_at"],
                         iso(1260))
        self.assertEqual(session["turns"][0]["ended_at"], iso(1200))
        self.assertEqual(session["turns"][0]["duration_s"], 200.0)

    def test_agy_known_planner_with_retry_fields_keeps_turn_and_calls(self):
        compact = [
            {"type": "USER_INPUT", "step_index": 0, "created_at": iso(1000)},
            {"type": "PLANNER_RESPONSE", "step_index": 1,
             "created_at": iso(1010), "status": "DONE",
             "status_code": 429, "started_at": iso(1010),
             "ended_at": iso(1040),
             "tool_calls": [{"name": "read_file",
                             "args": {"Path": "src/x.py"}}]},
            {"type": "GENERIC", "step_index": 2, "created_at": iso(1011),
             "status": "DONE", "exit_code": 0, "content": "same body"},
        ]
        logs = self.root / "brain" / "conv-1" / ".system_generated" / "logs"
        write_jsonl(logs / "transcript.jsonl", compact)
        write_jsonl(logs / "transcript_full.jsonl", compact)
        session = adapters.parse_agy(str(logs / "transcript.jsonl"),
                                     workspace=WORKTREE)
        self.assertEqual(len(session["provider_retry_waits"]), 1)
        self.assertEqual(session["turns"][0]["ended_at"], iso(1010))
        self.assertEqual(len(session["tool_calls"]), 1)

    def test_codebuddy_known_message_with_retry_fields_keeps_metadata(self):
        records = codebuddy_session(
            tools=[{"call_id": "c1"}],
            usage={"input": 10, "output": 5, "total_tokens": 15})
        assistant = next(record for record in records
                         if record.get("type") == "message"
                         and record.get("role") == "assistant")
        assistant.update({"status_code": 429, "reason": "rate_limit",
                          "retry_after_ms": 30000})
        path = write_jsonl(self.root / "cb" / "retry.jsonl", records)
        session = adapters.parse_codebuddy(str(path))
        self.assertEqual(len(session["provider_retry_waits"]), 1)
        self.assertIsNotNone(session["turns"][0]["ended_at"])
        self.assertEqual(session["session_id"], "cb-1")
        self.assertEqual(session["cwd"], WORKTREE)
        self.assertEqual(session["usage"]["total_tokens"], 15)
        self.assertEqual(len(session["tool_calls"]), 1)

    def test_nested_retry_timestamp_wins_over_envelope_timestamp(self):
        event = adapters._retry_wait_event(
            {"timestamp": iso(1100)},
            {"timestamp": iso(1020), "status_code": 429,
             "retry_after_ms": 10000},
            line=1)
        self.assertEqual((event["started_at"], event["ended_at"]),
                         (iso(1020), iso(1030)))

    def test_invalid_outer_delay_does_not_hide_valid_nested_delay(self):
        event = adapters._retry_wait_event(
            {"timestamp": iso(1020), "retry_after_ms": 0, "status_code": 429},
            {"retry_after_ms": 10000},
            line=1)
        self.assertEqual((event["started_at"], event["ended_at"]),
                         (iso(1020), iso(1030)))
