"""Offline contract tests for `retrospective_intake` and the `--intake` facts path.

Every source is faked or fixture-built: a real ledger written through `auto_evolve_lifecycle`,
a hand-written archive `index.jsonl`, a lambda `gh`, a dict-driven `rpc.read`. No test touches a
live Orca plane, GitHub or the network.
"""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import auto_evolve_lifecycle as lifecycle
import retrospective_intake as intake
import session_retrospective
from auto_evolve_fixture import params as ledger_params, snapshot, window

AT = "2026-02-01T00:00:00Z"


def _reserve(root, issue=89, baseline=None):
    """One ledger task for `issue`, opened through the real lifecycle write path."""
    request = ledger_params(issue=issue)
    ref = lifecycle.attempt_ref(request)
    task = lifecycle.task_record(
        request, baseline=baseline and {"sha": baseline, "source": "test"})
    lifecycle.reserve(root, ref, task, {
        "origin": "manual", "runtimeId": "runtime-test",
        "recommendation": {"candidateId": "pi:default", "agent": "pi",
                           "profile": "default", "modelId": "model", "poolId": "pool"},
        "quotaOpening": snapshot(window())})
    return ref


def _worktree_event(root, ref, selector, path):
    return lifecycle.record_worktree(root, ref, {"result": {"worktree": {
        "id": selector, "path": str(path), "branch": "b", "head": "h" * 40}}})


def _git_repo(path):
    subprocess.run(["git", "init", "-q", str(path)], check=True)
    subprocess.run(["git", "-C", str(path), "-c", "user.email=t@example.com",
                    "-c", "user.name=t", "commit", "-qm", "init", "--allow-empty"],
                   check=True)
    return subprocess.run(["git", "-C", str(path), "rev-parse", "HEAD"],
                          capture_output=True, text=True, check=True).stdout.strip()


class FakeRpc:
    """Dict-driven `read(*argv)`; a missing route is a refusal, like a gated native verb."""

    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def read(self, *argv):
        self.calls.append(argv)
        key = argv[:2]
        if key not in self.routes:
            raise ValueError(f"native read refused: {key}")
        value = self.routes[key]
        if isinstance(value, Exception):
            raise value
        if callable(value):
            return value(*argv)
        return value


class IntakeCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.tmp = Path(folder.name)
        self.state = self.tmp / "state"
        self.archive = self.tmp / "archive"
        self.worktree = self.tmp / "wt"
        self.worktree.mkdir()

    def ledger_with_issue(self, issue=89, selector=None, path=None, baseline=None):
        ref = _reserve(self.state, issue=issue, baseline=baseline)
        if selector is not None:
            _worktree_event(self.state, ref, selector, path or self.worktree)
        return ref

    def archive_row(self, issue=89, selector=None, root=None):
        root = Path(root or self.archive)
        root.mkdir(parents=True, exist_ok=True)
        selector = selector or f"repo-test::{self.worktree}"
        row = {"schema_version": 1, "kind": "archive", "name": "issue-89-x",
               "issue": issue, "trial": None, "worktree": selector, "members": [],
               "path": str(root / "issue-89-x"), "created_at": AT,
               "manifest_sha256": "0" * 64, "file_count": 0, "gap_count": 0}
        with open(root / "index.jsonl", "a", encoding="utf-8") as sink:
            sink.write(json.dumps(row) + "\n")
        return row


class TestResolve(IntakeCase):
    def test_ledger_resolves_worktree_pinned_and_repo(self):
        head = _git_repo(self.worktree)
        selector = f"repo-test::{self.worktree}"
        self.ledger_with_issue(selector=selector, baseline=head)
        seen = []

        def gh(number, repo):
            seen.append((number, repo))
            return {"closedAt": "2025-12-31T23:59:59Z"}

        document = intake.resolve(89, ledger_dirs=[self.state], gh=gh, checked_at=AT)
        self.assertEqual(document["kind"], "retrospective-intake")
        self.assertEqual(document["issue"], 89)
        inputs = document["inputs"]
        worktree = inputs["worktree"]
        self.assertEqual(worktree["status"], "resolved")
        self.assertEqual(worktree["value"], selector)
        self.assertEqual(worktree["path"], os.path.realpath(self.worktree))
        self.assertTrue(worktree["source"].startswith("ledger:"))
        pinned = inputs["pinned_sha"]
        self.assertEqual((pinned["status"], pinned["value"]), ("resolved", head))
        closed = inputs["closed_at"]
        self.assertEqual((closed["status"], closed["value"]),
                         ("resolved", "2025-12-31T23:59:59Z"))
        # The repo came from the ledger's providerIdentity, not from a flag.
        self.assertEqual(seen, [(89, "example/project")])
        self.assertEqual(inputs["dispatch_bindings"]["status"], "missing")
        self.assertEqual(inputs["session_roots"]["status"], "resolved")
        self.assertEqual(document["bindings"], {})

    def test_empty_sources_are_missing_never_unavailable(self):
        document = intake.resolve(89, checked_at=AT)
        inputs = document["inputs"]
        for key in ("worktree", "pinned_sha", "dispatch_bindings"):
            self.assertEqual(inputs[key]["status"], "missing", key)
            self.assertIsNone(inputs[key]["value"], key)
        # No query channel at all is `missing`; the ledger simply has no record either.
        self.assertEqual(inputs["closed_at"]["status"], "missing")
        self.assertEqual(inputs["session_roots"]["status"], "resolved")

    def test_open_issue_is_resolved_with_null_closed_at(self):
        document = intake.resolve(89, gh_repo="example/project",
                                  gh=lambda number, repo: {"closedAt": None},
                                  checked_at=AT)
        closed = document["inputs"]["closed_at"]
        self.assertEqual(closed["status"], "resolved")
        self.assertIsNone(closed["value"])
        self.assertIn("open", closed["detail"])

    def test_gh_failure_is_unavailable_not_missing(self):
        def gh(number, repo):
            raise ValueError("gh: command not found")

        document = intake.resolve(89, gh_repo="example/project", gh=gh, checked_at=AT)
        closed = document["inputs"]["closed_at"]
        self.assertEqual(closed["status"], "unavailable")
        self.assertIn("command not found", closed["detail"])

    def test_unreadable_task_json_is_unavailable(self):
        task_dir = self.state / "ledger" / "tasks" / "task-bad"
        (task_dir / "events").mkdir(parents=True)
        (task_dir / "task.json").write_text("{not json", encoding="utf-8")
        document = intake.resolve(89, ledger_dirs=[self.state], checked_at=AT)
        # The file cannot be attributed to another issue, so "no record" is not provable.
        self.assertEqual(document["inputs"]["worktree"]["status"], "unavailable")
        self.assertEqual(document["inputs"]["pinned_sha"]["status"], "unavailable")

    def test_conflicting_worktrees_are_unavailable_with_candidates(self):
        selector = f"repo-test::{self.worktree}"
        self.ledger_with_issue(selector=selector)
        other = self.tmp / "other-wt"
        other.mkdir()
        self.archive_row(selector=f"repo-test::{other}")
        document = intake.resolve(89, ledger_dirs=[self.state],
                                  archive_roots=[self.archive], checked_at=AT)
        worktree = document["inputs"]["worktree"]
        self.assertEqual(worktree["status"], "unavailable")
        self.assertIsNone(worktree["value"])
        self.assertEqual(sorted(worktree["candidates"]), sorted([selector, f"repo-test::{other}"]))

    def test_ledger_and_archive_agreeing_is_resolved(self):
        selector = f"repo-test::{self.worktree}"
        self.ledger_with_issue(selector=selector)
        self.archive_row(selector=selector)
        document = intake.resolve(89, ledger_dirs=[self.state],
                                  archive_roots=[self.archive], checked_at=AT)
        worktree = document["inputs"]["worktree"]
        self.assertEqual(worktree["status"], "resolved")
        self.assertEqual(len(worktree["sources"]), 2)
        self.assertTrue(any(source.startswith("ledger:") for source in worktree["sources"]))
        self.assertIn(f"archive:{self.archive}", worktree["sources"])

    def test_worktree_on_another_host_is_unavailable(self):
        gone = self.tmp / "gone"
        selector = f"repo-test::{gone}"
        self.ledger_with_issue(selector=selector, path=gone)
        document = intake.resolve(89, ledger_dirs=[self.state], checked_at=AT)
        worktree = document["inputs"]["worktree"]
        self.assertEqual(worktree["status"], "unavailable")
        self.assertIn("not a directory", worktree["detail"])

    def test_dispatch_bindings_from_fake_rpc(self):
        rpc = FakeRpc({
            ("orchestration", "task-list"): {"tasks": [
                {"id": "task_1", "title": "fix issue #89"},
                {"id": "task_x", "title": "fix issue #90"}]},
            ("orchestration", "worker-list"): {"workers": [
                {"dispatchId": "ctx_1", "taskId": "task_1", "status": "done"},
                {"dispatchId": "ctx_x", "taskId": "task_x", "status": "done"}],
             "page": {"hasMore": False}},
            ("orchestration", "worker-show"): {"dispatch": {"taskId": "task_2"},
                                               "task": {"id": "task_2",
                                                        "title": "issue #89"}},
        })
        document = intake.resolve(89, runs=["run_1"], dispatch_ids=["ctx_9"],
                                  rpc=rpc, checked_at=AT)
        bindings = document["inputs"]["dispatch_bindings"]
        self.assertEqual(bindings["status"], "resolved")
        self.assertEqual(bindings["value"],
                         {"ctx_1": "89", "task_1": "89", "ctx_9": "89", "task_2": "89"})
        self.assertEqual(document["bindings"]["ctx_1"], "89")

    def test_multi_issue_evidence_is_ambiguous_not_bound(self):
        rpc = FakeRpc({
            ("orchestration", "task-list"): {"tasks": [
                {"id": "task_1", "title": "fix issue #89 and #90"}]},
            ("orchestration", "worker-list"): {"workers": [], "page": {"hasMore": False}},
        })
        document = intake.resolve(89, runs=["run_1"], rpc=rpc, checked_at=AT)
        bindings = document["inputs"]["dispatch_bindings"]
        self.assertEqual(bindings["status"], "missing")
        self.assertIsNone(bindings["value"])
        self.assertTrue(bindings.get("ambiguous"))

    def test_rpc_error_is_unavailable(self):
        rpc = FakeRpc({("orchestration", "task-list"): ValueError("native read refused")})
        document = intake.resolve(89, runs=["run_1"], rpc=rpc, checked_at=AT)
        bindings = document["inputs"]["dispatch_bindings"]
        self.assertEqual(bindings["status"], "unavailable")
        self.assertIn("refused", bindings["detail"])

    def test_runs_without_rpc_channel_is_unavailable(self):
        document = intake.resolve(89, runs=["run_1"], checked_at=AT)
        bindings = document["inputs"]["dispatch_bindings"]
        self.assertEqual(bindings["status"], "unavailable")
        self.assertIn("no RPC channel", bindings["detail"])


class TestSessionRetrospectiveIntake(IntakeCase):
    def _intake_document(self):
        head = _git_repo(self.worktree)
        selector = f"repo-test::{self.worktree}"
        self.ledger_with_issue(selector=selector, baseline=head)
        document = intake.resolve(
            89, ledger_dirs=[self.state], gh_repo="example/project",
            gh=lambda number, repo: {"closedAt": "2025-12-31T23:59:59Z"},
            checked_at=AT)
        path = self.tmp / "intake.json"
        path.write_text(json.dumps(document), encoding="utf-8")
        return path, head

    def _facts(self, *extra):
        out = self.tmp / "facts.json"
        code = session_retrospective.main(
            ["--intake", str(self.intake_path), "--out", str(out), *extra])
        return code, (json.loads(out.read_text()) if out.exists() else None)

    def setUp(self):
        super().setUp()
        self.intake_path, self.head = self._intake_document()

    def test_intake_supplies_all_resolved_inputs(self):
        code, facts = self._facts()
        self.assertEqual(code, 0)
        inputs = facts["completeness"]["inputs"]
        self.assertEqual(facts["issue"], "89")
        worktree = inputs["worktree"]
        self.assertEqual(worktree["status"], "resolved")
        self.assertEqual(worktree["value"], os.path.realpath(self.worktree))
        self.assertEqual(worktree["selector"], f"repo-test::{self.worktree}")
        self.assertTrue(worktree["source"].startswith("intake:"))
        self.assertEqual(worktree["at"], AT)
        self.assertEqual(inputs["pinned_sha"]["value"], self.head)
        self.assertTrue(inputs["pinned_sha"]["source"].startswith("intake:"))
        self.assertEqual(inputs["closed_at"]["value"], "2025-12-31T23:59:59Z")
        # No --root given: the intake's session_roots are adopted with their provenance.
        roots = inputs["session_roots"]
        self.assertTrue(roots["source"].startswith("intake:"))
        self.assertEqual(roots["at"], AT)
        self.assertEqual(inputs["dispatch_bindings"]["status"], "missing")
        # The pinned baseline is a real commit here, so coverage is measured, not unavailable.
        self.assertEqual(facts["completeness"]["git_coverage"]["status"], "measured")

    def test_explicit_flags_override_intake(self):
        code, facts = self._facts("--issue-closed-at", "2024-01-01T00:00:00Z",
                                  "--worktree", str(self.worktree))
        self.assertEqual(code, 0)
        inputs = facts["completeness"]["inputs"]
        self.assertEqual(inputs["closed_at"]["source"], "cli:--issue-closed-at")
        self.assertEqual(inputs["closed_at"]["value"], "2024-01-01T00:00:00Z")
        self.assertEqual(inputs["worktree"]["source"], "cli:--worktree")
        self.assertNotIn("selector", inputs["worktree"])

    def test_unresolved_worktree_is_a_usage_error(self):
        empty = intake.resolve(89, checked_at=AT)
        path = self.tmp / "empty-intake.json"
        path.write_text(json.dumps(empty), encoding="utf-8")
        out = self.tmp / "facts.json"
        code = session_retrospective.main(
            ["--intake", str(path), "--out", str(out)])
        self.assertEqual(code, 2)
        self.assertFalse(out.exists())

    def test_malformed_intake_is_a_usage_error(self):
        path = self.tmp / "bad.json"
        path.write_text('{"kind": "other"}', encoding="utf-8")
        code = session_retrospective.main(["--intake", str(path)])
        self.assertEqual(code, 2)

    def test_missing_worktree_flag_without_intake_is_a_usage_error(self):
        code = session_retrospective.main(["--issue", "89"])
        self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
