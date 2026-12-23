"""Discovery, intent, pointers, verdicts and the CLI: everything above the parsers."""

import contextlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from session_fixtures import (WORKTREE, codebuddy_session, dispatch_body, dispatched_worker, iso,
                             pi_session, rollout, rollout_calls, worker_preamble, write_jsonl)
import session_retrospective as retrospective

# The subdirectory each session store occupies under a case's scratch base dir.
ROOT_DIRS = {"pi": "pi", "trae": "trae", "codex-ark": "codex", "agy": "agy",
             "codebuddy": "codebuddy"}


class RetrospectiveCase(unittest.TestCase):
    """A scratch base dir plus the `roots` dict for the session stores a case reads.

    `agents` is the settable set: a case that exercises Antigravity opts in, one that only reads the
    `pi`/`trae`/`codex-ark` stores keeps a roots dict free of a directory it never writes.
    """

    agents = ("pi", "trae", "codex-ark")

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        self.roots = {agent: str(self.base / ROOT_DIRS[agent]) for agent in self.agents}

    def facts(self, issue="#89", **kwargs):
        kwargs.setdefault("roots", self.roots)
        return retrospective.build_facts(WORKTREE, issue=issue, **kwargs)


class DiscoveryAndIntentTests(RetrospectiveCase):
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

    def test_pi_sibling_worktree_sharing_the_slug_prefix_is_not_admitted(self):
        # `issue-89-other` slugs to `--...-issue-89-other--`, which starts with this worktree's
        # `--...-issue-89-` prefix. The header cwd, not the directory name, decides membership.
        sibling = "/scratch/workspaces/swarm-orca/issue-89-other"
        write_jsonl(self.base / "pi" / retrospective.pi_slug(sibling) / "s.jsonl",
                    pi_session(session_id="pi-sibling", cwd=sibling))
        self.assertEqual(self.facts()["sessions"], [])

    def test_token_group_is_unknown_when_one_session_reports_no_usage(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl",
                    pi_session(session_id="pi-1"))
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "b.jsonl",
                    pi_session(session_id="pi-2", with_usage=False))
        groups = self.facts()["token_usage_groups"]
        self.assertEqual(len(groups), 1)
        group = groups[0]
        self.assertEqual((group["agent"], group["sessions"], group["known"]), ("pi", 2, False))
        self.assertIsNone(group["total_tokens"])
        self.assertIsNone(group["input"])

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

    def test_an_unreadable_store_is_a_gap_not_a_complete_empty_run(self):
        # A store that exists but cannot be listed is not "no sessions": the surviving subset must
        # not be reported as a complete total.
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl", pi_session())
        real_scandir = os.scandir
        root = str(self.base / "pi")

        def failing_scandir(path, *args, **kwargs):
            if os.fspath(path) == root:
                raise OSError(5, "Input/output error")
            return real_scandir(path, *args, **kwargs)

        with patch.object(retrospective.os, "scandir", side_effect=failing_scandir):
            facts = self.facts()
        kinds = [gap["kind"] for gap in facts["completeness"]["gaps"]]
        self.assertIn("session_store_unreadable", kinds)
        self.assertEqual(facts["completeness"]["verdict"], "partial")
        gap = [gap for gap in facts["completeness"]["gaps"]
               if gap["kind"] == "session_store_unreadable"][0]
        self.assertIn("Input/output error", gap["detail"])

    def test_the_directory_type_comes_from_the_stat_that_succeeded(self):
        # `os.path.isdir` after a successful `os.stat` is a second syscall; an EIO there used to be
        # folded into "missing root", which certified absence instead of reporting it.
        record = write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl",
                             pi_session())
        real_stat = os.stat
        pi_root = str(self.base / "pi")
        seen = {"calls": 0}

        def failing_second_stat(path, *args, **kwargs):
            if os.fspath(path) == pi_root:
                seen["calls"] += 1
                if seen["calls"] == 2:  # an EIO on the redundant second stat
                    raise OSError(5, "Input/output error")
            return real_stat(path, *args, **kwargs)

        with patch.object(retrospective.os, "stat", side_effect=failing_second_stat):
            facts = self.facts()
        statuses = {item["agent"]: item["status"] for item in facts["completeness"]["discovered"]}
        self.assertEqual(statuses["pi"], "ok")
        self.assertEqual(seen["calls"], 1, "one stat decides; the result is reused")
        self.assertEqual([session["session_id"] for session in facts["sessions"]], ["pi-1"])
        self.assertTrue(record.is_file())

    def test_missing_root_is_a_gap_not_a_zero_session(self):
        facts = self.facts(roots={"pi": str(self.base / "nope")}, agents=("pi",))
        self.assertEqual(facts["sessions"], [])
        self.assertEqual(facts["completeness"]["verdict"], "unavailable")
        statuses = {item["agent"]: item["status"] for item in facts["completeness"]["discovered"]}
        self.assertEqual(statuses, {"pi": "root_missing"})


class CodeBuddyDiscoveryTests(RetrospectiveCase):
    agents = ("codebuddy",)

    def store(self, *parts):
        return self.base / "codebuddy" / Path(*parts)

    def test_record_cwd_not_bucket_name_decides_membership(self):
        write_jsonl(self.store("unrelated-bucket", "s1.jsonl"),
                    codebuddy_session(session_id="cb-1"))
        write_jsonl(self.store(retrospective.pi_slug(WORKTREE), "s2.jsonl"),
                    codebuddy_session(session_id="cb-2", cwd="/scratch/elsewhere/x"))
        write_jsonl(self.store("bucket", "s3.jsonl"),
                    codebuddy_session(session_id="cb-3", cwd=WORKTREE + "/swarm"))
        facts = self.facts()
        ids = sorted(session["session_id"] for session in facts["sessions"])
        self.assertEqual(ids, ["cb-1", "cb-3"])
        self.assertTrue(all(session["agent"] == "codebuddy" for session in facts["sessions"]))
        self.assertTrue(all(session["contract"] == "codebuddy-jsonl-v1"
                            for session in facts["sessions"]))

    def test_symlinks_and_nested_subagent_directories_are_ignored(self):
        outside_file = self.base / "outside.jsonl"
        write_jsonl(outside_file, codebuddy_session(session_id="outside"))
        outside_bucket = self.base / "outside-bucket"
        write_jsonl(outside_bucket / "s.jsonl", codebuddy_session(session_id="outside-bucket"))
        bucket = self.store("bucket")
        bucket.mkdir(parents=True)
        (bucket / "linked.jsonl").symlink_to(outside_file)
        (self.store("linked-bucket")).symlink_to(outside_bucket)
        write_jsonl(bucket / "s4" / "subagents" / "agent-1.jsonl",
                    codebuddy_session(session_id="subagent"))
        facts = self.facts()
        self.assertEqual(facts["sessions"], [])
        discovered = {item["agent"]: item for item in facts["completeness"]["discovered"]}
        self.assertEqual(discovered["codebuddy"]["status"], "ok")

    def test_intent_comes_from_the_user_message_text(self):
        write_jsonl(self.store("bucket", "match.jsonl"),
                    codebuddy_session(session_id="cb-match", user_text="fix issue #89"))
        write_jsonl(self.store("bucket", "other.jsonl"),
                    codebuddy_session(session_id="cb-other", user_text="please fix issue #7"))
        facts = self.facts(issue="#89")
        self.assertEqual([session["session_id"] for session in facts["sessions"]],
                         ["cb-match"])
        self.assertEqual([item["reason"] for item in facts["completeness"]["excluded_sessions"]],
                         ["intent_mismatch"])


class DispatchedWorkerIntentTests(RetrospectiveCase):
    """A dispatched Worker's brief is in its Dispatch inbox, not in its user text.

    Reading only the user text turned every Worker into `intent_mismatch`: the launch preamble names
    task and dispatch ids, so the issue reference only exists in the `orchestration check` output.
    """

    agents = ("pi", "trae", "codex-ark", "agy")

    def setUp(self):
        super().setUp()
        self.count = 0

    def worker(self, **kwargs):
        self.count += 1
        return write_jsonl(self.base / "trae" / "2026" / "11" / "30" / f"rollout-{self.count}.jsonl",
                           dispatched_worker(session_id=f"W{self.count}", **kwargs))

    def test_inbox_naming_the_issue_admits_the_worker(self):
        self.worker(inbox=dispatch_body(detail="fix issue #89"))
        facts = self.facts()
        self.assertEqual(facts["summary_metrics"]["sessions_count"], 1)
        self.assertEqual(facts["completeness"]["excluded_sessions"], [])
        session = facts["sessions"][0]
        self.assertIs(session["intent_match"], True)
        self.assertEqual(session["intent_source"], "dispatch")
        self.assertEqual(facts["completeness"]["verdict"], "complete")

    def test_inbox_bindings_are_read_from_the_check_output_by_the_adapters(self):
        path = self.worker(inbox=dispatch_body(detail="fix issue #89"))
        session = retrospective.parse_codex_rollout(str(path), "trae")
        self.assertEqual([entry["line"] for entry in session["dispatch_text"]], [5])
        self.assertIn("issue #89", session["dispatch_text"][0]["text"])
        self.assertFalse(session["dispatch_text_truncated"])

    def test_pi_dispatch_check_output_is_intent_evidence_too(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "w.jsonl",
                    pi_session(session_id="pi-w", user_text=worker_preamble(),
                               command="orca orchestration check --wait --json",
                               tool_output="=== TASK ===\nfix issue #89"))
        facts = self.facts()
        self.assertEqual([session["intent_source"] for session in facts["sessions"]],
                         ["dispatch"])
        self.assertIs(facts["sessions"][0]["intent_match"], True)

    def test_explicit_binding_admits_a_worker_whose_inbox_is_unreadable(self):
        self.worker(inbox="no messages")
        facts = self.facts(dispatch_bindings={"ctx_1": "#89"})
        self.assertEqual(facts["summary_metrics"]["sessions_count"], 1)
        self.assertEqual(facts["sessions"][0]["intent_source"], "dispatch")
        self.assertEqual(facts["completeness"]["gaps"], [])

    def test_binding_by_task_id_works_like_the_dispatch_id(self):
        self.worker(task="task_9", dispatch="ctx_9", inbox="no messages")
        facts = self.facts(dispatch_bindings={"task_9": "acme/repo#89"})
        self.assertIs(facts["sessions"][0]["intent_match"], True)
        self.assertEqual(facts["sessions"][0]["intent_source"], "dispatch")

    def test_bare_issue_number_binding_admits_the_worker(self):
        # The documented form `--dispatch-binding ctx_x=89` names the issue without a '#'.
        self.worker(inbox="no messages")
        facts = self.facts(dispatch_bindings={"ctx_1": "89"})
        self.assertEqual(facts["completeness"]["excluded_sessions"], [])
        self.assertIs(facts["sessions"][0]["intent_match"], True)
        self.assertEqual(facts["sessions"][0]["intent_source"], "dispatch")

    def test_a_binding_to_another_issue_is_excluded_in_every_form(self):
        for binding in ("7", "acme/repo#7"):  # bare number and qualified reference name issue 7
            with self.subTest(binding=binding):
                self.worker(inbox="no messages")
                facts = self.facts(dispatch_bindings={"ctx_1": binding})
                self.assertEqual(facts["sessions"], [])
                self.assertEqual(facts["completeness"]["excluded_sessions"][0]["reason"],
                                 "intent_mismatch")

    def test_inbox_naming_another_issue_is_excluded_as_a_mismatch(self):
        self.worker(inbox=dispatch_body(detail="fix issue #7"))
        facts = self.facts()
        self.assertEqual(facts["sessions"], [])
        excluded = facts["completeness"]["excluded_sessions"]
        self.assertEqual([item["reason"] for item in excluded], ["intent_mismatch"])
        self.assertEqual(excluded[0]["intent_source"], "dispatch")
        self.assertEqual(excluded[0]["issue_refs"], ["7"])
        self.assertEqual(facts["completeness"]["verdict"], "partial")

    def test_no_evidence_is_unverified_rather_than_excluded(self):
        self.worker(inbox="no messages")
        facts = self.facts()
        self.assertEqual(facts["completeness"]["excluded_sessions"], [])
        self.assertEqual([gap["kind"] for gap in facts["completeness"]["gaps"]],
                         ["intent_unverified"])
        gap = facts["completeness"]["gaps"][0]
        self.assertEqual((gap["task_id"], gap["dispatch_id"]), ("task_1", "ctx_1"))
        self.assertIn("--dispatch-binding", gap["detail"])
        self.assertEqual(facts["completeness"]["verdict"], "partial")
        session = facts["sessions"][0]
        self.assertIsNone(session["intent_match"])
        self.assertEqual(session["intent_source"], "unknown")

    def test_pasted_dispatch_body_is_user_text_evidence(self):
        self.worker(user_text="PR #23 rules\n" + dispatch_body(detail="fix issue #89"),
                    inbox="no messages")
        facts = self.facts()
        self.assertEqual(facts["sessions"][0]["intent_source"], "user_text")
        self.assertIs(facts["sessions"][0]["intent_match"], True)

    def test_injected_instructions_are_not_the_task_statement(self):
        # The harness prepends AGENTS.md, which mentions other issues; only the dispatch body counts.
        self.worker(user_text="See PR #89 for the rules.\n" + dispatch_body(detail="fix issue #7"),
                    inbox="no messages")
        facts = self.facts()
        self.assertEqual(facts["sessions"], [])
        self.assertEqual(facts["completeness"]["excluded_sessions"][0]["reason"],
                         "intent_mismatch")

    def test_truncated_inbox_is_unknown_not_a_mismatch(self):
        session = {"user_text": worker_preamble(), "dispatch_text_truncated": True,
                   "dispatch_text": [{"line": 4, "text": "fix issue #7"}]}
        intent = retrospective.resolve_intent(session, "#89")
        self.assertIsNone(intent["match"])
        self.assertEqual(intent["source"], "unknown")
        self.assertEqual(intent["issues"], ["7"])
        self.assertTrue(intent["dispatched"])

    def test_a_check_addressed_to_another_terminal_is_not_this_workers_brief(self):
        # A coordinator-shaped session polls other terminals: that inbox is not its task statement,
        # so it may neither admit nor exclude the session.
        for detail in ("fix issue #7", "fix issue #89"):
            with self.subTest(detail=detail):
                self.worker(calls=[
                    ("Bash", "orca orchestration check --terminal term_x --json", 0,
                     dispatch_body(detail=detail)),
                    ("Bash", "orca orchestration check --wait --json", 0, "no messages")])
                facts = self.facts()
                self.assertEqual(facts["completeness"]["excluded_sessions"], [])
                self.assertEqual({session["intent_source"] for session in facts["sessions"]},
                                 {"unknown"})
                self.assertEqual({gap["kind"] for gap in facts["completeness"]["gaps"]},
                                 {"intent_unverified"})

    def test_issue_refs_do_not_match_a_longer_number(self):
        self.assertEqual(retrospective.issue_refs("#1030, issues/1031"), ["1030", "1031"])
        self.assertEqual(retrospective.issue_refs("#103, issues/103 issue-103 issue 103"),
                         ["103"])
        self.assertIs(retrospective.intent_matches({"user_text": "see #1030"}, "#103"), False)

    def test_plain_session_behaviour_is_unchanged(self):
        write_jsonl(self.base / "trae" / "2026" / "11" / "30" / "rollout-plain.jsonl",
                    rollout(user_text="please review #7"))
        facts = self.facts()
        self.assertEqual(facts["completeness"]["excluded_sessions"][0]["reason"],
                         "intent_mismatch")
        self.assertEqual(facts["completeness"]["excluded_sessions"][0]["intent_source"],
                         "user_text")

    def test_dispatch_binding_usage_errors(self):
        for item in ("ctx_1", "=#89", "ctx_1="):
            with self.subTest(item=item):
                with contextlib.redirect_stderr(io.StringIO()):
                    code = retrospective.main(["--worktree", WORKTREE, "--issue", "89",
                                               "--root", f"pi={self.base / 'pi'}",
                                               "--root", f"trae={self.base / 'trae'}",
                                               "--root", f"codex-ark={self.base / 'codex'}",
                                               "--root", f"agy={self.base / 'agy'}",
                                               "--dispatch-binding", item])
                self.assertEqual(code, 2)


class AgyDiscoveryTests(RetrospectiveCase):
    """Antigravity has no cwd in the transcript: the binding comes from history.jsonl or not at all."""

    agents = ("agy",)

    def setUp(self):
        super().setUp()
        self.root = self.base / "antigravity-cli"
        # The product names its store directory; only the root the parser is handed matters.
        self.roots["agy"] = str(self.root)

    def conversation(self, conv, *, workspace_in_history=None, transcript=True):
        logs = self.root / "brain" / conv / ".system_generated" / "logs"
        logs.mkdir(parents=True, exist_ok=True)
        if transcript:
            write_jsonl(logs / "transcript.jsonl", [
                {"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT",
                 "status": "DONE", "created_at": iso(1000),
                 "content": "<USER_REQUEST>\nreview issue #89\n</USER_REQUEST>"},
                {"step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                 "created_at": iso(1010), "model": "m", "input_tokens": 100,
                 "cache_read_tokens": 10, "output_tokens": 20,
                 "tool_calls": [{"name": "read_file", "args": {"Path": "/x"}}]},
            ])
        if workspace_in_history:
            history = self.root / "history.jsonl"
            with open(history, "a", encoding="utf-8") as sink:
                sink.write(json.dumps({"conversationId": conv,
                                       "workspace": workspace_in_history}) + "\n")
        return logs / "transcript.jsonl"

    def test_bound_conversation_is_admitted(self):
        self.conversation("conv-1", workspace_in_history=WORKTREE)
        facts = retrospective.build_facts(WORKTREE, issue=None, roots=self.roots, agents=("agy",))
        self.assertEqual([s["agent"] for s in facts["sessions"]], ["agy"])
        self.assertEqual(facts["sessions"][0]["cwd"], WORKTREE)
        self.assertEqual(facts["sessions"][0]["usage"]["counter_semantics"], "unverified")

    def test_agy_silent_check_skipped_is_explicitly_blind_without_per_call_output(self):
        path = self.conversation("conv-glob", workspace_in_history=WORKTREE)
        # Even a marker in a GENERIC step cannot be attributed to a particular tool call.
        with path.open("a", encoding="utf-8") as sink:
            sink.write(json.dumps({"type": "GENERIC", "content":
                                   "(eval):1: no matches found: --include=*.py"}) + "\n")
        facts = retrospective.build_facts(WORKTREE, roots=self.roots, agents=("agy",))
        self.assertFalse(any(p["trigger_rule"] == "silent_check_skipped"
                             for p in facts["anomaly_pointers"]))
        blind = [item for item in facts["completeness"]["blind_rules"]
                 if "silent_check_skipped" in item["rules"]]
        self.assertEqual(len(blind), 1)
        self.assertEqual(blind[0]["reason"], "no per-call tool output text")
        session = retrospective.parse_agy(str(path), workspace=WORKTREE)
        self.assertIsNone(session["tool_calls"][0]["zsh_glob_rejection"])

    def test_unbound_conversation_is_skipped_rather_than_guessed(self):
        self.conversation("conv-2")  # no history row
        facts = retrospective.build_facts(WORKTREE, issue=None, roots=self.roots, agents=("agy",))
        self.assertEqual(facts["sessions"], [])
        # skipped, but not silent: the store had a session that could not be attributed
        self.assertEqual([gap["kind"] for gap in facts["completeness"]["gaps"]],
                         ["sessions_unbound"])
        self.assertEqual(facts["completeness"]["verdict"], "partial")

    def test_intent_comes_from_the_unwrapped_request(self):
        self.conversation("conv-4", workspace_in_history=WORKTREE)
        facts = retrospective.build_facts(WORKTREE, issue="#89", roots=self.roots, agents=("agy",))
        self.assertEqual([s["intent_match"] for s in facts["sessions"]], [True])
        other = retrospective.build_facts(WORKTREE, issue="#7", roots=self.roots, agents=("agy",))
        self.assertEqual(other["sessions"], [])
        self.assertEqual(other["completeness"]["excluded_sessions"][0]["reason"],
                         "intent_mismatch")

    def test_history_pointing_elsewhere_is_not_admitted(self):
        self.conversation("conv-3", workspace_in_history="/scratch/elsewhere")
        facts = retrospective.build_facts(WORKTREE, issue=None, roots=self.roots, agents=("agy",))
        self.assertEqual(facts["sessions"], [])


class PointerTests(RetrospectiveCase):
    def silent_check_pointers(self, output, *, following=True):
        records = pi_session(tool_output=output)
        if following:
            records.append({"type": "message", "timestamp": iso(1064),
                            "message": {"role": "assistant", "content": []}})
        path = write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "glob.jsonl",
                           records)
        facts = retrospective.build_facts(WORKTREE, roots=self.roots, agents=("pi",))
        pointers = [p for p in facts["anomaly_pointers"]
                    if p["trigger_rule"] == "silent_check_skipped"]
        return path, pointers

    def test_silent_check_skipped_masked_by_exit_zero(self):
        path, pointers = self.silent_check_pointers(
            "(eval):1: no matches found: --include=*.py\nProcess exited with code 0")
        self.assertEqual(len(pointers), 1)
        pointer = pointers[0]
        self.assertIs(pointer["masked_by_exit_zero"], True)
        self.assertEqual(pointer["measured_waste"]["turns"], 1)
        self.assertEqual(pointer["measured_waste"]["wall_seconds"], 3.0)
        self.assertEqual(pointer["measured_waste"]["source"], "slice")
        from issue_retrospective_report import _check_waste
        self.assertEqual(_check_waste(pointer, "glob pointer"), [])
        self.assertIn("slice estimate", pointer["summary"])
        self.assertEqual((pointer["name"], pointer["kind"], pointer["command"]),
                         ("bash", "search", "grep -rn foo ."))
        self.assertEqual(set(pointer), {"trigger_rule", "agent", "session_id", "path", "sha256",
                                        "line_start", "line_end", "prefix_sha256", "summary",
                                        "masked_by_exit_zero", "measured_waste", "name", "kind", "command"})
        self.assertEqual((pointer["line_start"], pointer["line_end"]), (4, 5))
        self.assertEqual(pointer["prefix_sha256"], retrospective.prefix_sha256(str(path), 5))

    def test_silent_check_skipped_without_next_record_omits_waste(self):
        _, pointers = self.silent_check_pointers("zsh:1: no matches found: *.py", following=False)
        self.assertNotIn("measured_waste", pointers[0])
        self.assertIn("wall_seconds unknown", pointers[0]["summary"])

    def test_silent_check_skipped_only_measures_adjacent_valid_timestamps(self):
        for result_at, next_at, expected in ((None, iso(1064), None),
                                             (iso(1061), None, None),
                                             (iso(1061), "invalid", None),
                                             (iso(1061), iso(1060), None),
                                             (iso(1061), iso(1061), 0.0)):
            with self.subTest(result_at=result_at, next_at=next_at):
                records = pi_session(tool_output="zsh:1: no matches found: *.py")
                records[3]["timestamp"] = result_at
                records.extend([{"type": "custom", "timestamp": next_at},
                                {"type": "custom", "timestamp": iso(1100)}])
                path = write_jsonl(self.base / "adjacent.jsonl", records)
                pointer = retrospective.anomaly_pointers([retrospective.parse_pi(str(path))])[0]
                if expected is None:
                    self.assertNotIn("measured_waste", pointer)
                    self.assertIn("wall_seconds unknown", pointer["summary"])
                else:
                    self.assertEqual(pointer["measured_waste"]["wall_seconds"], expected)

    def test_agy_without_results_has_no_blind_rule(self):
        for coverage in ({}, {"results": 0, "with_verdict": 0}):
            self.assertEqual(retrospective._blind_rules([
                {"agent": "agy", "exit_code_coverage": coverage}]), [])

    def test_silent_check_skipped_exit_status_decides_masking_and_is_unknown_when_absent(self):
        for output, masked in (("(eval):1: no matches found: --include=*.py\n"
                                "Process exited with code 1", False),
                               ("(eval):1: no matches found: --include=*.py", None)):
            with self.subTest(output=output):
                _, pointers = self.silent_check_pointers(output)
                self.assertEqual(len(pointers), 1)
                # A non-zero exit is not masked; a missing exit is unknown, never False and never 0.
                self.assertIs(pointers[0]["masked_by_exit_zero"], masked)

    def test_silent_check_skipped_no_marker_no_pointer(self):
        _, pointers = self.silent_check_pointers("Process exited with code 0\nno results")
        self.assertEqual(pointers, [])

    def test_silent_check_skipped_multiple_markers_emit_once_per_call(self):
        _, pointers = self.silent_check_pointers(
            "zsh:1: nomatch: no match: *.py\n(eval):1: no matches found: *.md")
        self.assertEqual(len(pointers), 1)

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




class VerdictTests(RetrospectiveCase):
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




class GitCoverageTests(RetrospectiveCase):
    """Commit times are compared with session windows using read-only git metadata (issue #110)."""

    agents = ("pi", "trae", "codex-ark", "agy")

    def setUp(self):
        super().setUp()
        self.repo = self.base / "worktree"
        self.repo.mkdir()
        self.git("init", "-q")

    def git(self, *args, env=None):
        return subprocess.run(["git", "-C", str(self.repo), "-c", "user.name=Fixture",
                               "-c", "user.email=fixture@example.invalid",
                               "-c", "commit.gpgsign=false", *args], check=True,
                              capture_output=True, text=True, env=env).stdout

    def commit(self, when, message="c"):
        env = dict(os.environ, GIT_AUTHOR_DATE=iso(when), GIT_COMMITTER_DATE=iso(when))
        self.git("commit", "-q", "--allow-empty", "-m", message, env=env)
        return self.git("rev-parse", "HEAD").strip()

    def pi(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(str(self.repo)) / "s.jsonl",
                    pi_session(cwd=str(self.repo)))

    def facts(self, **kwargs):
        kwargs.setdefault("roots", self.roots)
        return retrospective.build_facts(str(self.repo), **kwargs)

    def argv(self, **overrides):
        argv = ["--worktree", str(self.repo), "--issue", "89"]
        for agent, path in self.roots.items():
            argv += ["--root", f"{agent}={path}"]
        for key, value in overrides.items():
            argv += [f"--{key.replace('_', '-')}", value]
        return argv

    def test_commit_after_the_last_session_is_an_explicit_gap(self):
        self.pi()  # window: first user message 1001 to the last stored record 1061
        base = self.commit(1000)
        self.commit(1020)
        self.commit(2000)
        facts = self.facts(issue="#89", base=base)
        coverage = facts["completeness"]["git_coverage"]
        self.assertEqual(coverage["status"], "measured")
        self.assertEqual(coverage["merge_base"], base)
        self.assertEqual(coverage["commits"], 2)
        self.assertEqual(coverage["commits_inside_session_windows"], 1)
        self.assertEqual(coverage["commits_outside_session_windows"], 1)
        self.assertEqual(coverage["last_git_activity_at"], iso(2000))
        gap = next(item for item in facts["completeness"]["gaps"]
                   if item["kind"] == "git_activity_outside_sessions")
        self.assertEqual(gap["count"], 1)
        self.assertEqual(gap["last_git_activity_at"], iso(2000))
        self.assertIn("lower bound", gap["detail"])
        self.assertEqual(facts["completeness"]["verdict"], "partial")

    def test_no_admitted_session_makes_every_commit_uncovered(self):
        base = self.commit(1000)
        self.commit(2000)
        facts = self.facts(issue="#89", base=base)
        coverage = facts["completeness"]["git_coverage"]
        self.assertEqual((coverage["commits"], coverage["commits_outside_session_windows"]), (1, 1))
        # Commits prove work happened, so "no sessions" is partial coverage, not "unavailable".
        self.assertEqual(facts["completeness"]["verdict"], "partial")

    def test_commits_inside_the_window_leave_the_verdict_complete(self):
        self.pi()
        base = self.commit(1000)
        self.commit(1020)
        self.commit(1050)
        facts = self.facts(issue="#89", base=base)
        coverage = facts["completeness"]["git_coverage"]
        self.assertEqual(coverage["commits_outside_session_windows"], 0)
        self.assertEqual(facts["completeness"]["gaps"], [])
        self.assertEqual(facts["completeness"]["verdict"], "complete")

    def test_without_a_base_coverage_is_unverified_not_zero(self):
        self.pi()
        self.commit(1000)
        self.commit(2000)
        facts = self.facts(issue="#89")
        coverage = facts["completeness"]["git_coverage"]
        self.assertEqual(coverage["status"], "unverified")
        self.assertNotIn("commits_outside_session_windows", coverage)
        self.assertEqual(facts["completeness"]["gaps"], [])
        self.assertEqual(facts["completeness"]["verdict"], "complete")

    def test_a_base_on_a_sibling_branch_reports_and_uses_the_merge_base(self):
        self.pi()
        first = self.commit(1000)
        second = self.commit(1020)
        self.git("checkout", "-q", "-b", "other", first)
        self.commit(2000, "sibling")
        self.git("checkout", "-q", "-")
        coverage = self.facts(issue="#89", base="other")["completeness"]["git_coverage"]
        self.assertEqual(coverage["merge_base"], first)
        self.assertEqual(coverage["head"], second)
        # Only the branch's own commit is in range; the sibling commit is not counted as uncovered.
        self.assertEqual(coverage["commits"], 1)
        self.assertEqual(coverage["commits_outside_session_windows"], 0)

    def test_an_unresolvable_base_is_unavailable_not_zero(self):
        self.pi()
        self.commit(1000)
        coverage = self.facts(issue="#89", base="no-such-rev")["completeness"]["git_coverage"]
        self.assertEqual(coverage["status"], "unavailable")
        self.assertIn("does not resolve", coverage["reason"])
        self.assertNotIn("commits_outside_session_windows", coverage)

    def test_issue_closed_at_is_recorded_and_attached_to_the_gap(self):
        self.pi()
        base = self.commit(1000)
        self.commit(2000)
        facts = self.facts(issue="#89", base=base, issue_closed_at=iso(3000))
        self.assertEqual(facts["issue_closed_at"], iso(3000))
        gap = next(item for item in facts["completeness"]["gaps"]
                   if item["kind"] == "git_activity_outside_sessions")
        self.assertEqual(gap["issue_closed_at"], iso(3000))

    def test_cli_rejects_an_unmeasurable_base_and_a_bad_closed_at(self):
        self.pi()
        self.commit(1000)
        for overrides in ({"base": "no-such-rev"}, {"issue_closed_at": "yesterday"}):
            with self.subTest(overrides=overrides):
                with contextlib.redirect_stderr(io.StringIO()):
                    code = retrospective.main(self.argv(**overrides))
                self.assertEqual(code, 2)

    def test_explain_states_the_coverage_result(self):
        self.pi()
        base = self.commit(1000)
        self.commit(2000)
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            code = retrospective.main(self.argv(base=base) + ["--explain"])
        self.assertEqual(code, 0)
        self.assertIn("git coverage: 1 commit(s), 1 outside session windows", buffer.getvalue())


class AbandonedFileEditsTests(GitCoverageTests):
    """`abandoned_file_edits`: transcript edit targets vs the measured `base..HEAD` name list."""

    def write(self, name, text="x\n"):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def seed(self):
        self.write("kept.py", "a\n")
        self.write("dropped.py", "b\n")
        self.git("add", "-A")
        return self.commit(1000)

    def advance(self):
        self.write("kept.py", "a\nchanged\n")
        self.git("add", "-A")
        return self.commit(2000)

    def pi_with_calls(self, calls, session_id="pi-1"):
        """A pi transcript whose assistant turns are the given (name, arguments[, output])."""
        records = [{"type": "session", "version": 3, "id": session_id,
                    "timestamp": iso(1000), "cwd": str(self.repo)},
                   {"type": "message", "id": "u1", "parentId": None, "timestamp": iso(1001),
                    "message": {"role": "user",
                                "content": [{"type": "text", "text": "issue #89"}]}}]
        parent = "u1"
        for position, call in enumerate(calls):
            name, arguments = call[0], call[1]
            output = call[2] if len(call) > 2 else "ok"
            call_id = f"c{position}"
            records.append({"type": "message", "id": f"a{position}", "parentId": parent,
                            "timestamp": iso(1010 + position),
                            "message": {"role": "assistant", "content": [
                                {"type": "toolCall", "id": call_id, "name": name,
                                 "arguments": arguments}]}})
            records.append({"type": "message", "id": f"t{position}",
                            "parentId": f"a{position}", "timestamp": iso(1011 + position),
                            "message": {"role": "toolResult", "toolCallId": call_id,
                                        "toolName": name,
                                        "content": [{"type": "text", "text": output}]}})
            parent = f"t{position}"
        write_jsonl(self.base / "pi" / retrospective.pi_slug(str(self.repo))
                    / f"{session_id}.jsonl", records)

    def abandoned_entry(self, facts):
        return facts["completeness"]["abandoned_file_edits"]

    def pointers(self, facts):
        return [item for item in facts["anomaly_pointers"]
                if item["trigger_rule"] == "abandoned_file_edits"]

    def test_edits_absent_from_the_diff_emit_a_pointer(self):
        base = self.seed()
        self.advance()  # the diff now holds kept.py only
        self.pi_with_calls([
            ("bash", {"command": "sed -i 's/a/b/' kept.py"}),
            ("bash", {"command": "echo x > dropped.py"}),
            ("edit", {"file_path": str(self.repo / "dropped.py")}),
            # `git apply` is an edit whose target no argv states: counted, never guessed.
            ("bash", {"command": "git apply fix.patch"}),
        ])
        facts = self.facts(issue="#89", base=base)
        entry = self.abandoned_entry(facts)
        self.assertEqual(entry["status"], "measured")
        self.assertEqual(entry["diff_paths"], ["kept.py"])
        self.assertEqual((entry["edit_calls_with_targets"], entry["edit_calls_unresolved"]),
                         (3, 1))
        pointers = self.pointers(facts)
        self.assertEqual(len(pointers), 1)
        pointer = pointers[0]
        self.assertEqual(pointer["status"], "measured")
        # kept.py was edited too, but it is in the diff: only dropped.py is abandoned.
        self.assertEqual(pointer["abandoned_paths"], ["dropped.py"])
        self.assertEqual(pointer["edited_calls"], 3)
        self.assertEqual(pointer["unresolved_edit_calls"], 1)
        self.assertEqual(pointer["final_diff_paths"], ["kept.py"])
        # First dropped.py write is the `echo` call (assistant line 5); its span ends at the
        # paired result line 8 of the `edit` call.
        self.assertEqual(pointer["line_start"], 5)
        self.assertEqual(pointer["line_end"], 8)
        self.assertTrue(pointer["prefix_sha256"])

    def test_edits_that_all_reach_the_diff_emit_no_pointer(self):
        base = self.seed()
        self.advance()
        self.pi_with_calls([("bash", {"command": "sed -i 's/a/b/' kept.py"})])
        facts = self.facts(issue="#89", base=base)
        self.assertEqual(self.pointers(facts), [])
        self.assertEqual(self.abandoned_entry(facts)["status"], "measured")

    def test_without_a_base_the_check_is_unverified_not_clean(self):
        self.seed()
        self.advance()
        self.pi_with_calls([("bash", {"command": "echo x > dropped.py"})])
        facts = self.facts(issue="#89")
        entry = self.abandoned_entry(facts)
        self.assertEqual(entry["status"], "unverified")
        self.assertEqual(entry["diff_paths"], [])
        self.assertEqual(self.pointers(facts), [])

    def test_an_unresolvable_base_is_unavailable_not_clean(self):
        self.seed()
        self.advance()
        self.pi_with_calls([("bash", {"command": "echo x > dropped.py"})])
        facts = self.facts(issue="#89", base="no-such-rev")
        entry = self.abandoned_entry(facts)
        self.assertEqual(entry["status"], "unavailable")
        self.assertIn("does not resolve", entry["reason"])
        self.assertEqual(self.pointers(facts), [])

    def test_workspace_trust_stall_is_declared_unidentifiable_not_silently_clean(self):
        # Even a transcript carrying the prompt's own text emits no pointer: the rule has no
        # verified evidence shape, and `completeness` must say so instead of reading as clean.
        write_jsonl(self.base / "pi" / retrospective.pi_slug(str(self.repo)) / "s.jsonl",
                    pi_session(cwd=str(self.repo),
                               tool_output="Do you trust the contents of this directory?"))
        facts = self.facts(issue="#89")
        rules = {rule["rule"] for rule in facts["completeness"]["unidentifiable_rules"]}
        self.assertIn("workspace_trust_stall", rules)
        self.assertTrue(all(rule["reason"] for rule in
                            facts["completeness"]["unidentifiable_rules"]))
        self.assertFalse(any(pointer["trigger_rule"] == "workspace_trust_stall"
                             for pointer in facts["anomaly_pointers"]))
        self.assertEqual(facts["completeness"]["verdict"], "complete")


class TurnSemanticsTests(RetrospectiveCase):
    def test_each_agent_names_the_turn_boundary_it_counts(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "p.jsonl",
                    pi_session(session_id="p"))
        write_jsonl(self.base / "trae" / "2026" / "11" / "29" / "rollout-t.jsonl",
                    rollout(session_id="t", turns=2))
        facts = retrospective.build_facts(WORKTREE, roots=self.roots)
        self.assertEqual(facts["summary_metrics"]["turn_semantics_by_agent"],
                         {"pi": "per_user_message", "trae": "per_task_started"})


class CliTests(RetrospectiveCase):
    agents = ()  # every --root is passed explicitly on the command line instead

    def test_explain_prints_facts_without_writing(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl", pi_session())
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            code = retrospective.main(["--worktree", WORKTREE, "--issue", "89",
                                       "--root", f"pi={self.base / 'pi'}",
                                       "--root", f"trae={self.base / 'trae'}",
                                       "--root", f"codex-ark={self.base / 'codex'}",
                                       "--root", f"agy={self.base / 'agy'}",
                                       "--explain"])
        self.assertEqual(code, 0)
        self.assertIn("verdict: complete", buffer.getvalue())

    def test_unsupported_agent_is_a_usage_error(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(retrospective.main(["--worktree", WORKTREE, "--agents", "cursor"]), 2)

    def test_out_file_round_trips(self):
        write_jsonl(self.base / "pi" / retrospective.pi_slug(WORKTREE) / "a.jsonl", pi_session())
        out = self.base / "facts.json"
        code = retrospective.main(["--worktree", WORKTREE, "--issue", "89",
                                   "--root", f"pi={self.base / 'pi'}",
                                   "--root", f"agy={self.base / 'agy'}", "--out", str(out)])
        self.assertEqual(code, 0)
        facts = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(facts["summary_metrics"]["sessions_count"], 1)
        self.assertEqual(facts["schema_version"], 1)


# Local evidence served by `rg --max-depth 3`; a deep symbol is what a blind search costs.
INDEX_ROWS = ("| `file_sha256` | `session_records.py:29-34` | `def file_sha256` |\n"
              "| `build_facts` | `session_retrospective.py:600-640` | `def build_facts` |\n")


def orientation_file(worktree, rows=INDEX_ROWS):
    """Write the generated index into a synthetic worktree; `rows=""` makes it an empty index."""
    path = Path(worktree) / "swarm" / "ORIENTATION.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("# ORIENTATION\n\n## 符号索引\n\n| 符号 | 位置 | 定义 |\n| --- | --- | --- |\n" + rows,
                    encoding="utf-8")
    return path


class SearchTaxSliceTests(RetrospectiveCase):
    """`blind_symbol_search`: the pattern names a symbol the generated index already maps.

    Evidence only. The index proves the location was knowable inside the worktree; whether looking
    it up by search was waste is `method.md` §2.3's judgement, not this rule's.
    """

    agents = ("pi", "trae", "codex-ark", "agy")

    def setUp(self):
        super().setUp()
        self.worktree = self.base / "worktree"
        self.worktree.mkdir()

    def pi(self, command, name="bash", arguments=None, session_id="pi-1"):
        records = pi_session(session_id=session_id, cwd=str(self.worktree), command=command)
        if arguments is not None:
            records[2]["message"]["content"][0].update(name=name, arguments=arguments)
        return write_jsonl(self.base / "pi" / retrospective.pi_slug(str(self.worktree))
                           / f"{session_id}.jsonl", records)

    def pointers(self, worktree=None, **facts_kwargs):
        facts_kwargs.setdefault("issue", None)
        facts_kwargs.setdefault("roots", self.roots)
        facts = retrospective.build_facts(str(worktree or self.worktree), **facts_kwargs)
        return facts, [item for item in facts["anomaly_pointers"]
                       if item["trigger_rule"] == "blind_symbol_search"]

    def test_index_rows_become_symbols_with_their_own_line(self):
        orientation_file(self.worktree)
        index = retrospective.orientation_index(str(self.worktree))
        self.assertEqual(index["status"], "ok")
        self.assertEqual(index["symbols"]["file_sha256"],
                         {"line": 7, "where": "session_records.py:29-34"})
        self.assertEqual(index["path"], os.path.join("swarm", "ORIENTATION.md"))

    def test_a_missing_index_is_missing_not_an_empty_one(self):
        self.assertEqual(retrospective.orientation_index(str(self.worktree))["status"], "missing")
        orientation_file(self.worktree, rows="")
        self.assertEqual(retrospective.orientation_index(str(self.worktree))["status"], "empty")

    def test_searching_an_indexed_symbol_is_a_pointer_with_a_resolvable_prefix(self):
        orientation_file(self.worktree)
        path = self.pi("rg -n 'file_sha256' swarm/")
        facts, pointers = self.pointers()
        self.assertEqual(len(pointers), 1)
        pointer = pointers[0]
        self.assertEqual(pointer["symbols"], [{"symbol": "file_sha256", "index_line": 7,
                                               "index_where": "session_records.py:29-34",
                                               "searches": 1}])
        self.assertEqual(pointer["symbols_total"], 1)
        self.assertEqual(pointer["searches"], 1)
        self.assertEqual((pointer["line_start"], pointer["line_end"]), (3, 4))
        self.assertEqual(pointer["measured_waste"], {"turns": 1, "wall_seconds": 1.0})
        self.assertEqual(pointer["prefix_sha256"],
                         retrospective.prefix_sha256(str(path), pointer["line_end"]))
        self.assertEqual(facts["completeness"]["orientation_index"],
                         {"path": os.path.join("swarm", "ORIENTATION.md"), "status": "ok",
                          "symbols": 2})

    def test_a_structured_search_tool_is_read_from_its_arguments(self):
        orientation_file(self.worktree)
        self.pi(None, name="Grep", arguments={"pattern": "build_facts", "path": "swarm"})
        _, pointers = self.pointers()
        self.assertEqual([item["symbol"] for item in pointers[0]["symbols"]], ["build_facts"])
        self.assertEqual(pointers[0]["symbols"][0]["index_line"], 8)

    def test_git_grep_is_a_search_so_the_recommended_form_reaches_the_rule(self):
        # `git grep` is the repo-scoped form AGENTS.md tells agents to prefer; classifying it as a
        # read would leave the pointer (and its blind-rule report) unable to see it.
        orientation_file(self.worktree)
        self.pi("git grep -n 'file_sha256' -- 'swarm/*.py'")
        _, pointers = self.pointers()
        self.assertEqual([item["symbol"] for item in pointers[0]["symbols"]], ["file_sha256"])

    def test_two_symbols_share_one_pointer_and_name_every_hit(self):
        orientation_file(self.worktree)
        records = pi_session(cwd=str(self.worktree),
                             command="rg -n 'build_facts|file_sha256|file_sha256' swarm/")
        path = write_jsonl(self.base / "pi" / retrospective.pi_slug(str(self.worktree))
                           / "two.jsonl", records)
        session = retrospective.parse_pi(str(path))
        pointer = retrospective.anomaly_pointers(
            [session], orientation=retrospective.orientation_index(str(self.worktree)))[0]
        self.assertEqual([item["symbol"] for item in pointer["symbols"]],
                         ["build_facts", "file_sha256"])  # one call each: ties break by name
        self.assertEqual(pointer["symbols_total"], 2)
        # One call naming two symbols is one search, not two: `turns` counts calls everywhere else.
        self.assertEqual(pointer["searches"], 1)
        self.assertEqual(pointer["measured_waste"]["turns"], 1)
        self.assertIn("1 search call(s)", pointer["summary"])
        self.assertIn("indexed name(s)", pointer["summary"])

    def test_a_longer_name_that_contains_an_indexed_symbol_does_not_fire(self):
        orientation_file(self.worktree)
        self.pi("rg -n 'file_sha256sum' swarm/")
        _, pointers = self.pointers()
        self.assertEqual(pointers, [])

    def test_one_pointer_per_session_and_the_last_hit_extends_the_range(self):
        orientation_file(self.worktree)
        records = pi_session(cwd=str(self.worktree), command="rg -n 'file_sha256' swarm/")
        second = json.loads(json.dumps(records))[2]
        second["id"], second["parentId"], second["timestamp"] = "a2", "a1", iso(1070)
        second["message"]["content"][0]["id"] = "call-2"
        records.append(second)
        records.append({"type": "message", "id": "t2", "parentId": "a1", "timestamp": iso(1071),
                        "message": {"role": "toolResult", "toolCallId": "call-2",
                                    "content": [{"type": "text", "text": "ok"}]}})
        path = write_jsonl(self.base / "pi" / retrospective.pi_slug(str(self.worktree))
                           / "multi.jsonl", records)
        session = retrospective.parse_pi(str(path))
        pointer = retrospective.anomaly_pointers(
            [session], orientation=retrospective.orientation_index(str(self.worktree)))[0]
        self.assertEqual(pointer["searches"], 2)
        self.assertEqual(pointer["line_start"], 3)
        self.assertEqual(pointer["line_end"], 6)
        self.assertEqual(pointer["measured_waste"]["turns"], 2)

    def test_missing_index_is_a_blind_rule_and_a_gap_in_capability_only(self):
        self.pi("rg -n 'file_sha256' swarm/")
        facts, pointers = self.pointers()
        self.assertEqual(pointers, [])
        blind = [item for item in facts["completeness"]["blind_rules"]
                 if "blind_symbol_search" in item["rules"]]
        self.assertEqual(len(blind), 1)
        self.assertIn("missing", blind[0]["reason"])
        # A capability limit is not a session defect: the verdict stays complete.
        self.assertEqual(facts["completeness"]["verdict"], "complete")

    def test_searches_that_state_no_pattern_are_blind(self):
        orientation_file(self.worktree)
        self.pi("git status --porcelain", name="Bash")
        records = pi_session(cwd=str(self.worktree), command=None)
        records[2]["message"]["content"][0].update(name="Grep", arguments={})
        write_jsonl(self.base / "pi" / retrospective.pi_slug(str(self.worktree))
                   / "pi-2.jsonl", records)
        facts, pointers = self.pointers()
        self.assertEqual(pointers, [])
        blind = [item for item in facts["completeness"]["blind_rules"]
                 if "blind_symbol_search" in item["rules"]]
        self.assertEqual(len(blind), 1)
        self.assertIn("no pattern", blind[0]["reason"])

    def test_one_unreadable_pattern_is_reported_even_with_others_read(self):
        # "some searches had a pattern" is not the same as "no blind search": one unread call can
        # hide the blind one, so the count of unread calls is what the blind entry states.
        orientation_file(self.worktree)
        records = pi_session(cwd=str(self.worktree), command="rg -n 'file_sha256' swarm/")
        records[2]["message"]["content"].append(
            {"type": "toolCall", "id": "call-2", "name": "Grep", "arguments": {}})
        records.append({"type": "message", "id": "t2", "parentId": "a1", "timestamp": iso(1061),
                        "message": {"role": "toolResult", "toolCallId": "call-2",
                                    "content": [{"type": "text", "text": "ok"}]}})
        write_jsonl(self.base / "pi" / retrospective.pi_slug(str(self.worktree))
                   / "mixed.jsonl", records)
        facts, pointers = self.pointers()
        self.assertEqual([item["symbol"] for item in pointers[0]["symbols"]], ["file_sha256"])
        blind = [item for item in facts["completeness"]["blind_rules"]
                 if "blind_symbol_search" in item["rules"]]
        self.assertEqual(len(blind), 1)
        self.assertEqual(blind[0]["results"], 1)
        self.assertIn("1 of 2", blind[0]["reason"])

    def test_no_paired_result_leaves_the_slice_unmeasured_instead_of_zero(self):
        orientation_file(self.worktree)
        records = pi_session(cwd=str(self.worktree), command="rg -n 'file_sha256' swarm/")
        records.pop()  # the toolResult record never landed
        path = write_jsonl(self.base / "pi" / retrospective.pi_slug(str(self.worktree))
                           / "orphan.jsonl", records)
        session = retrospective.parse_pi(str(path))
        pointer = retrospective.anomaly_pointers(
            [session], orientation=retrospective.orientation_index(str(self.worktree)))[0]
        self.assertNotIn("measured_waste", pointer)
        self.assertIn("wall_seconds unknown", pointer["summary"])


class TestCostSliceTests(RetrospectiveCase):
    """`unnecessary_full_suite`: repeated whole-suite runs while a narrower entry existed."""

    agents = ("pi", "trae", "codex-ark", "agy")

    def rollout(self, calls, name="rollout-1.jsonl"):
        return write_jsonl(self.base / "trae" / "2026" / "11" / "30" / name,
                           rollout_calls(calls))

    def pointers(self, sessions):
        return [item for item in retrospective.anomaly_pointers(sessions)
                if item["trigger_rule"] == "unnecessary_full_suite"]

    def session(self, calls, name="rollout-1.jsonl"):
        return retrospective.parse_codex_rollout(str(self.rollout(calls, name)), "trae")

    def test_two_full_runs_next_to_a_targeted_run_is_a_pointer(self):
        session = self.session([("Bash", "tests/run_offline.sh --fast", 0),
                                ("Bash", "tests/run_offline.sh --fast", 0),
                                ("Bash", "tests/run_blast.sh --range HEAD~1", 0)])
        pointers = self.pointers([session])
        self.assertEqual(len(pointers), 1)
        pointer = pointers[0]
        self.assertEqual(pointer["full_suite_calls"], 2)
        self.assertEqual(pointer["targeted_calls_in_issue"], 1)
        self.assertEqual(pointer["measured_waste"]["turns"], 2)
        self.assertEqual(pointer["prefix_sha256"],
                         retrospective.prefix_sha256(session["path"], pointer["line_end"]))

    def test_a_single_full_run_is_not_a_pointer(self):
        session = self.session([("Bash", "tests/run_offline.sh", 0),
                                ("Bash", "tests/run_blast.sh --range HEAD~1", 0)])
        self.assertEqual(self.pointers([session]), [])

    def test_without_a_targeted_run_the_narrower_path_is_not_claimed(self):
        # Two full runs and no evidence that a narrower entry was used: the fact is counted in
        # `test_scope`, but "it could have been narrowed" is not stated as a pointer.
        session = self.session([("Bash", "tests/run_offline.sh", 0),
                                ("Bash", "tests/run_offline.sh", 0)])
        self.assertEqual(self.pointers([session]), [])

    def test_a_targeted_run_in_another_session_of_the_issue_counts(self):
        first = self.session([("Bash", "tests/run_offline.sh", 0),
                              ("Bash", "tests/run_offline.sh", 0)], name="rollout-1.jsonl")
        second = self.session([("Bash", "PYTHONPATH=.:tests python3 -m unittest core.test_x", 0)],
                              name="rollout-2.jsonl")
        self.assertEqual(len(self.pointers([first, second])), 1)
        self.assertEqual(self.pointers([first]), [])

    def test_selection_only_runs_do_not_count_as_full_suite(self):
        session = self.session([("Bash", "tests/run_offline.sh --list", 0),
                                ("Bash", "tests/run_offline.sh --list", 0),
                                ("Bash", "tests/run_blast.sh --range main --dry-run", 0)])
        self.assertEqual(self.pointers([session]), [])

    def test_scope_counts_are_in_the_summary_and_unmeasured_totals_stay_null(self):
        records = rollout_calls([("Bash", "tests/run_offline.sh", 0),
                                 ("Bash", "tests/run_blast.sh --range HEAD~1", 0)])
        # Drop the paired result of the targeted run: its duration is unknown, not zero.
        records = [record for record in records
                   if not (record.get("payload", {}).get("type") == "function_call_output"
                           and record.get("payload", {}).get("call_id") == "c1")]
        path = write_jsonl(self.base / "trae" / "2026" / "11" / "30" / "rollout-3.jsonl", records)
        session = retrospective.parse_codex_rollout(str(path), "trae")
        scope = retrospective.build_facts(WORKTREE, issue=None, roots=self.roots)["summary_metrics"]
        self.assertEqual((scope["test_scope"]["full"], scope["test_scope"]["targeted"]),
                         (1, 1))
        self.assertEqual(scope["test_scope"]["calls_without_duration"], 1)
        self.assertIsNone(scope["test_scope"]["targeted_wall_seconds"])
        self.assertIsNotNone(scope["test_scope"]["full_wall_seconds"])
        self.assertIsNone(session["tool_calls"][1]["result_at"])


class ReadAndMarkerSliceTests(RetrospectiveCase):
    """`redundant_read` and the diagnostics a tool printed.

    The split matters: `redundant_read` is arithmetic over recorded read ranges, while the marker
    rules read text somebody printed - including the agent-runtime hook's refusal wording, which this
    repository does not own.
    """

    agents = ("pi", "trae", "codex-ark", "agy")

    def session(self, calls, name="rollout-1.jsonl"):
        path = write_jsonl(self.base / "trae" / "2026" / "11" / "30" / name, rollout_calls(calls))
        return retrospective.parse_codex_rollout(str(path), "trae")

    def rules(self, session):
        return [item for item in retrospective.anomaly_pointers([session])]

    def by_rule(self, session, rule):
        return [item for item in self.rules(session) if item["trigger_rule"] == rule]

    def test_three_overlapping_reads_of_one_file_are_one_pointer(self):
        session = self.session([
            ("Bash", "sed -n '10,30p' swarm/x.py", 0),
            ("Bash", "sed -n '20,40p' swarm/x.py", 0),
            ("Bash", "head -n 30 swarm/x.py", 0)])
        pointers = self.by_rule(session, "redundant_read")
        self.assertEqual(len(pointers), 1)
        pointer = pointers[0]
        self.assertEqual(pointer["path"], "swarm/x.py")
        self.assertEqual(pointer["reads"], 3)
        self.assertEqual(pointer["ranges"], [[10, 30], [20, 40], [1, 30]])
        # Call lines are 3/5/7 and each is paired with its result record at 4/6/8, so the slice ends
        # on the last paired result - the line that proves the range was actually returned.
        self.assertEqual((pointer["line_start"], pointer["line_end"]), (3, 8))
        # Two of the three reads are the repeated ones; the first bought the information.
        self.assertEqual(pointer["measured_waste"]["turns"], 2)
        self.assertEqual(pointer["prefix_sha256"],
                         retrospective.prefix_sha256(session["path"], pointer["line_end"]))

    def test_two_reads_are_below_the_threshold(self):
        session = self.session([("Bash", "sed -n '10,30p' swarm/x.py", 0),
                                ("Bash", "sed -n '20,40p' swarm/x.py", 0)])
        self.assertEqual(self.by_rule(session, "redundant_read"), [])

    def test_an_edit_between_reads_starts_a_new_cluster(self):
        session = self.session([("Bash", "sed -n '1,20p' swarm/x.py", 0),
                                ("Bash", "sed -n '1,20p' swarm/x.py", 0),
                                ("Edit", "/x", 0),
                                ("Bash", "sed -n '1,20p' swarm/x.py", 0)])
        self.assertEqual(self.by_rule(session, "redundant_read"), [])
        # Four reads with one edit in between: 2 + 2, neither cluster reaching three.
        self.assertEqual(len(retrospective._read_clusters(
            [(index, call, call["read_target"]) for index, call in
             enumerate(session["tool_calls"]) if call.get("read_target")], session["tool_calls"])), 2)

    def test_disjoint_ranges_of_one_file_are_not_redundant(self):
        session = self.session([("Bash", "sed -n '1,10p' swarm/x.py", 0),
                                ("Bash", "sed -n '100,110p' swarm/x.py", 0),
                                ("Bash", "sed -n '500,510p' swarm/x.py", 0)])
        self.assertEqual(self.by_rule(session, "redundant_read"), [])

    def test_an_unknown_range_is_not_counted(self):
        session = self.session([("Bash", "head swarm/x.py", 0), ("Bash", "head swarm/x.py", 0),
                                ("Bash", "head swarm/x.py", 0)])
        self.assertEqual(self.by_rule(session, "redundant_read"), [])

    def test_the_search_guard_refusal_is_a_pointer_that_says_who_owns_the_wording(self):
        session = self.session([("Bash", "git grep -n x -- 'swarm/*.py'", 1,
                                 "Refused by the search-scope gate: it would walk above")])
        pointer = self.by_rule(session, "search_guard_refused")[0]
        self.assertEqual(pointer["marker"], "Refused by the search-scope gate")
        self.assertEqual(pointer["kind"], "search")
        self.assertIn("agent-runtime hook", pointer["summary"])
        # The refusal's own duration is measurable; the retry's is not part of this pointer.
        self.assertEqual(pointer["measured_waste"]["turns"], 1)

    def test_observation_timeout_names_the_marker_it_saw(self):
        session = self.session([("Bash", "tests/run_offline.sh", 1,
                                 "ObservationTimeout: tui_turn_end_observation_timeout")])
        pointer = self.by_rule(session, "observation_timeout")[0]
        self.assertEqual(pointer["marker"], "tui_turn_end_observation_timeout")
        self.assertIn("observation budget", pointer["summary"])

    def test_a_gate_bounce_says_whether_the_same_command_was_retried(self):
        bounced = self.session([("Bash", "orca orchestration worker-show --dispatch d", 1,
                                 '{"code": "file_pin_changed"}'),
                                ("Bash", "git status --porcelain", 0),
                                ("Bash", "orca orchestration worker-show --dispatch d", 0)])
        pointer = self.by_rule(bounced, "protocol_gate_bounce")[0]
        self.assertIs(pointer["retried"], True)
        self.assertEqual(pointer["retried_at_line"], 7)
        self.assertEqual(pointer["next_kind"], "read")

        repaired = self.session([("Bash", "orca orchestration worker-show --dispatch d", 1,
                                  '{"code": "file_pin_changed"}'),
                                 ("Bash", "git status --porcelain", 0)], name="rollout-2.jsonl")
        pointer = self.by_rule(repaired, "protocol_gate_bounce")[0]
        self.assertIs(pointer["retried"], False)
        self.assertNotIn("retried_at_line", pointer)
        self.assertIn("not retried", pointer["summary"])

    def test_a_search_result_quoting_a_gate_code_is_not_a_bounce(self):
        # Measured: grepping this repository prints `file_pin_changed` from a source line, from a
        # worktree directory name and from an issue body. None of them is a gate bounce, and the
        # first version of this rule reported all three.
        session = self.session([("Bash", "git grep -n launch_unconfirmed -- 'swarm/*.py'", 0,
                                 "swarm/x.py:12: launch_unconfirmed")])
        self.assertEqual(self.by_rule(session, "protocol_gate_bounce"), [])

    def test_a_gate_line_in_a_failed_call_keeps_the_command_beside_the_marker(self):
        session = self.session([("Bash", "orca orchestration worker-show --dispatch d", 1,
                                 '{"error": "agent_not_started"}')])
        pointer = self.by_rule(session, "protocol_gate_bounce")[0]
        self.assertEqual(pointer["command"], "orca orchestration worker-show --dispatch d")
        self.assertEqual(pointer["marker"], "agent_not_started")

    def test_unmarked_output_produces_no_marker_pointer(self):
        session = self.session([("Bash", "git status --porcelain", 0)])
        for rule in ("search_guard_refused", "observation_timeout", "protocol_gate_bounce"):
            self.assertEqual(self.by_rule(session, rule), [], rule)

    def test_marker_rules_are_names_the_blind_rule_report_knows(self):
        self.assertEqual(set(retrospective.MARKER_RULES),
                         {"search_guard_refused", "observation_timeout", "protocol_gate_bounce"})


if __name__ == "__main__":
    unittest.main()
