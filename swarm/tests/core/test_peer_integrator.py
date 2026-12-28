"""peer_swarm.integrator: deterministic merge gate over a real local bare git repo.

Fixtures build an actual `git init --bare` remote plus a working clone, so rebase,
trailer rewrite, CAS push and the pre-receive hook are exercised by real git — not mocks.
The Board side is a fake `board_inspect` seam (the same call shape `NativeClient` uses);
everything else, including `runner.py`'s sanitized verify subprocess, is the real code.
"""

import json
import os
import subprocess
import tempfile
import time
import unittest
from unittest import mock
from pathlib import Path

from peer_swarm import integrator as integrator_module
from peer_swarm.integrator import Integrator, install_pre_receive_hook


def _git(repo, *args, check=True):
    result = subprocess.run(["git", "-C", str(repo), *args],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if check and result.returncode != 0:
        raise AssertionError("git %s failed: %s" % (args[0],
                             result.stderr.decode("utf-8", "replace")))
    return result


def _sha(repo, rev="HEAD"):
    return _git(repo, "rev-parse", rev).stdout.decode().strip()


class FakeBoard:
    """`board_inspect` seam: paginated metadata + per-post detail, tag-filtered."""

    def __init__(self, run_id="run_1"):
        self.run_id = run_id
        self.posts = []
        self.seq = 0

    def add(self, body, *, title="patch summary", tags=("patch_summary",),
            author="disp_worker"):
        self.seq += 1
        post = {"postId": "post_%d" % self.seq, "runId": self.run_id, "seq": self.seq,
                "authorDispatchId": author, "authorTerminalId": "term_worker",
                "title": title, "tags": list(tags),
                "bodyBytes": len(body.encode("utf-8")),
                "createdAt": "2026-12-28T00:00:00+00:00", "body": body}
        self.posts.append(post)
        return post

    def board_inspect(self, run, *, cursor=None, limit=None, tag=None, post=None):
        if post is not None:
            found = next((p for p in self.posts if p["postId"] == post), None)
            return {"post": found} if found else {"post": None}
        cursor = cursor or 0
        limit = limit or 200
        rows = [p for p in self.posts
                if p["seq"] > cursor and (tag is None or tag in p["tags"])]
        page = rows[:limit]
        metas = [{k: v for k, v in p.items() if k != "body"} for p in page]
        return {"page": {"posts": metas,
                         "nextSince": metas[-1]["seq"] if metas else cursor,
                         "hasMore": len(rows) > limit,
                         "highWater": self.seq}}


def _patch_body(branch, sha, evidence="pytest tests/ -q green"):
    return "branch=%s\nhead_sha=%s\nevidence=%s\n\nnotes\n" % (branch, sha, evidence)


VERIFY_OK = ["python3", "-c",
             "import pathlib,sys;sys.exit(1 if pathlib.Path('VERIFY_FAIL').exists() else 0)"]
VERIFY_SLEEP = None  # built per-test with the sentinel path embedded


def _plan(repo, verify_argv, *, timeout_ms=120000, max_depth=64):
    return {"integration": {
        "enabled": True, "remoteUrl": str(repo), "mainBranch": "main",
        "branchPrefix": "peer/", "verifyCommand": verify_argv,
        "verifyTimeoutMs": timeout_ms,
        "verifyLimits": {"cpuSeconds": 120, "memoryBytes": 1073741824},
        "mergeStrategy": "rebase_ff_only", "maxQueueDepth": max_depth}}


class IntegratorCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bare = self.root / "repo.git"
        subprocess.run(["git", "init", "-q", "--bare", str(self.bare)], check=True)
        self.work = self.root / "work"
        self.work.mkdir()
        _git(self.work, "init", "-q", "-b", "main")
        _git(self.work, "config", "user.email", "integrator@example.invalid")
        _git(self.work, "config", "user.name", "integrator")
        (self.work / "shared.txt").write_text("line1\nline2\nline3\n")
        (self.work / "README.md").write_text("# bench repo\n")
        _git(self.work, "add", "-A")
        _git(self.work, "commit", "-qm", "base")
        _git(self.work, "remote", "add", "origin", str(self.bare))
        _git(self.work, "push", "-q", "origin", "main")
        # `git init --bare` leaves HEAD on unborn refs/heads/master; clones would get
        # no local main branch without this.
        _git(self.bare, "symbolic-ref", "HEAD", "refs/heads/main")
        # Every integrator push in these tests goes through the real hook.
        install_pre_receive_hook(self.bare, main_branch="main")
        self.state = self.root / "state"
        self.board = FakeBoard()
        self.plan = _plan(self.bare, VERIFY_OK)

    def make_branch(self, name, files, *, message=None, base="origin/main"):
        """Commit `files` ({path: text}) on `refs/heads/<name>` and push it."""
        _git(self.work, "fetch", "-q", "origin")
        _git(self.work, "checkout", "-q", "-B", name, base)
        for path, text in files.items():
            target = self.work / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)
        _git(self.work, "add", "-A")
        _git(self.work, "commit", "-qm", message or ("work on " + name))
        sha = _sha(self.work)
        _git(self.work, "push", "-q", "origin", name)
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        return sha

    def make_integrator(self, *, plan=None, board=None, usage=None):
        return Integrator(self.state, plan or self.plan, board or self.board,
                          "run_1", usage_snapshot=usage)

    def journal(self, integrator):
        return [json.loads(line) for line in
                (self.state / "integrator.jsonl").read_text().splitlines() if line.strip()]

    def main_show(self, path):
        return _git(self.bare, "show", "main:" + path, check=False)

    def test_two_clean_branches_merge_serially(self):
        sha_a = self.make_branch("peer/a", {"file_a.txt": "alpha\n"})
        sha_b = self.make_branch("peer/b", {"file_b.txt": "beta\n"})
        self.board.add(_patch_body("peer/a", sha_a))
        self.board.add(_patch_body("peer/b", sha_b))
        integrator = self.make_integrator()
        outcomes = integrator.tick()
        self.assertEqual(outcomes["enqueued"], 2)
        self.assertEqual(outcomes["merged"], 2)
        self.assertEqual(outcomes["conflicts"], 0)
        self.assertEqual(outcomes["failed"], 0)
        merges = [r for r in self.journal(integrator) if r["type"] == "merge_ok"]
        self.assertEqual(len(merges), 2)
        by_sha = {r["sourceSha"]: r for r in merges}
        self.assertEqual(set(by_sha), {sha_a, sha_b})
        for record in merges:
            for field in ("observedAt", "newMainSha", "sourceBranch", "sourceSha",
                          "verifyDurationMs", "cumulativeUsageSnapshot"):
                self.assertIn(field, record)
            self.assertIsInstance(record["verifyDurationMs"], int)
            self.assertEqual(record["cumulativeUsageSnapshot"]["coverage"], "unknown")
        # Both changes are on main, each rebased commit carries the trailer.
        self.assertEqual(self.main_show("file_a.txt").stdout, b"alpha\n")
        self.assertEqual(self.main_show("file_b.txt").stdout, b"beta\n")
        log = _git(self.bare, "log", "--format=%B", "main").stdout.decode()
        self.assertEqual(log.count("Peer-Source-Sha:"), 2)
        self.assertIn(sha_a, log)
        self.assertIn(sha_b, log)
        # A second tick is a no-op: nothing re-merges, nothing duplicates.
        again = integrator.tick()
        self.assertEqual(again["merged"], 0)
        self.assertEqual(again["reconciled"], 0)
        self.assertEqual(len([r for r in self.journal(integrator)
                              if r["type"] == "merge_ok"]), 2)
        # The read-only status file exists and names the new main head.
        status = json.loads((self.state / "integration-status.json").read_text())
        self.assertEqual(status["kind"], "peer_integrator_status")
        self.assertEqual(status["mainSha"], _sha(self.bare, "main"))
        self.assertEqual(status["pendingCount"], 0)

    def test_conflict_and_verify_fail_do_not_poison_queue(self):
        # peer/first moves shared.txt; peer/conflict edits the same lines; peer/fail adds
        # the verify-fail marker; peer/last must still merge after both refusals.
        sha_first = self.make_branch("peer/first",
                                     {"shared.txt": "line1\nCHANGED-BY-FIRST\nline3\n"})
        sha_conflict = self.make_branch(
            "peer/conflict", {"shared.txt": "line1\nCHANGED-BY-CONFLICT\nline3\n"})
        sha_fail = self.make_branch("peer/fail", {"VERIFY_FAIL": "x\n"})
        sha_last = self.make_branch("peer/last", {"file_last.txt": "last\n"})
        for branch, sha in (("peer/first", sha_first), ("peer/conflict", sha_conflict),
                            ("peer/fail", sha_fail), ("peer/last", sha_last)):
            self.board.add(_patch_body(branch, sha))
        outcomes = self.make_integrator().tick()
        self.assertEqual(outcomes["merged"], 2)
        self.assertEqual(outcomes["conflicts"], 1)
        self.assertEqual(outcomes["failed"], 1)
        records = self.journal(self.make_integrator())
        conflict = [r for r in records if r["type"] == "merge_conflict"]
        fails = [r for r in records if r["type"] == "merge_fail"]
        self.assertEqual(len(conflict), 1)
        self.assertEqual(conflict[0]["sourceSha"], sha_conflict)
        self.assertTrue(conflict[0]["conflicts"])
        self.assertEqual(len(fails), 1)
        self.assertEqual(fails[0]["sourceSha"], sha_fail)
        self.assertEqual(fails[0]["stage"], "verify")
        # main carries first+last, neither the conflict nor the failing change.
        self.assertEqual(self.main_show("shared.txt").stdout,
                         b"line1\nCHANGED-BY-FIRST\nline3\n")
        self.assertEqual(self.main_show("file_last.txt").stdout, b"last\n")
        self.assertNotEqual(self.main_show("VERIFY_FAIL").returncode, 0)

    def test_push_without_journal_recovers_via_trailer(self):
        # Simulate "push succeeded, merge_ok write crashed": the source was enqueued,
        # then the merge was pushed by hand with the trailer, journal holding only the
        # enqueued record. Restart must reconcile, not re-merge. The commit message
        # deliberately carries a `---` divider + notes — the case where naive trailer
        # stamping lands outside the trailer block the scan reads.
        sha_crash = self.make_branch(
            "peer/crash", {"file_crash.txt": "crash\n"},
            message="crash work\n\n---\ninternal worker notes\n")
        post = self.board.add(_patch_body("peer/crash", sha_crash))
        integrator = self.make_integrator()
        integrator.journal.append({
            "type": "patch_summary_enqueued", "postId": post["postId"],
            "runId": "run_1", "seq": post["seq"],
            "sourceBranch": "peer/crash", "sourceSha": sha_crash,
            "authorDispatchId": post["authorDispatchId"], "title": post["title"]})
        # The "crashed" merge, done by hand through the same code path the integrator
        # uses: rebase the single commit onto main, stamp the trailer, push — and then
        # "die" before integrator.jsonl could record merge_ok.
        manual = self.root / "manual"
        subprocess.run(["git", "clone", "-q", str(self.bare), str(manual)], check=True)
        _git(manual, "config", "user.email", "crash@example.invalid")
        _git(manual, "config", "user.name", "crash")
        _git(manual, "checkout", "-q", "--detach", sha_crash)
        _git(manual, "rebase", "-q", "main")
        pushed_commit = integrator_module._rewrite_with_trailer(
            manual, base="main", sha=sha_crash)
        _git(manual, "push", "-q", "origin", pushed_commit + ":refs/heads/main")
        pushed_sha = _sha(self.bare, "main")
        self.assertEqual(pushed_sha, pushed_commit)
        # The trailer must sit in the message's final trailer paragraph to round-trip
        # through the reconcile scan — after the `---` notes, not before the divider.
        pushed_body = _git(manual, "log", "-1", "--format=%B",
                           pushed_commit).stdout.decode()
        self.assertTrue(pushed_body.rstrip().endswith(
            "Peer-Source-Sha: " + sha_crash))
        # Restart: reconcile must write exactly one merge_ok and not touch main again.
        outcomes = integrator.tick()
        self.assertEqual(outcomes["reconciled"], 1)
        self.assertEqual(outcomes["merged"], 0)
        merges = [r for r in self.journal(integrator) if r["type"] == "merge_ok"]
        self.assertEqual(len(merges), 1)
        record = merges[0]
        self.assertTrue(record["reconciled"])
        self.assertEqual(record["via"], "trailer_scan")
        self.assertEqual(record["newMainSha"], pushed_sha)
        self.assertEqual(record["sourceSha"], sha_crash)
        self.assertEqual(record["sourceBranch"], "peer/crash")
        self.assertEqual(record["postId"], post["postId"])
        self.assertIsNone(record["verifyDurationMs"])
        self.assertEqual(_sha(self.bare, "main"), pushed_sha)
        # Pending is drained: a follower branch still merges normally afterwards.
        sha_next = self.make_branch("peer/next", {"file_next.txt": "next\n"})
        self.board.add(_patch_body("peer/next", sha_next))
        outcomes = integrator.tick()
        self.assertEqual(outcomes["merged"], 1)
        self.assertEqual(self.main_show("file_next.txt").stdout, b"next\n")

    def test_unresolved_trailer_read_blocks_drain_until_retry(self):
        # A pushed-but-unjournaled source plus a queued follower: if the per-commit
        # trailer re-read fails, reconcile is incomplete and the drain must not run —
        # otherwise the pushed source could be merged a second time. The next healthy
        # tick writes the recovered merge_ok and then drains the follower.
        sha_crash = self.make_branch("peer/crash", {"file_crash.txt": "crash\n"})
        crash_post = self.board.add(_patch_body("peer/crash", sha_crash))
        sha_next = self.make_branch("peer/next", {"file_next.txt": "next\n"})
        next_post = self.board.add(_patch_body("peer/next", sha_next))
        integrator = self.make_integrator()
        for post, branch, sha in ((crash_post, "peer/crash", sha_crash),
                                  (next_post, "peer/next", sha_next)):
            integrator.journal.append({
                "type": "patch_summary_enqueued", "postId": post["postId"],
                "runId": "run_1", "seq": post["seq"],
                "sourceBranch": branch, "sourceSha": sha,
                "authorDispatchId": post["authorDispatchId"],
                "title": post["title"]})
        manual = self.root / "manual"
        subprocess.run(["git", "clone", "-q", str(self.bare), str(manual)], check=True)
        _git(manual, "config", "user.email", "crash@example.invalid")
        _git(manual, "config", "user.name", "crash")
        _git(manual, "checkout", "-q", "--detach", sha_crash)
        _git(manual, "rebase", "-q", "main")
        pushed_commit = integrator_module._rewrite_with_trailer(
            manual, base="main", sha=sha_crash)
        _git(manual, "push", "-q", "origin", pushed_commit + ":refs/heads/main")
        # First tick: the trailer re-read fails once -> reconcile incomplete -> no drain.
        real_read = integrator_module._commit_source_sha
        calls = {"count": 0}

        def flaky_read(worktree, commit):
            calls["count"] += 1
            if calls["count"] == 1:
                raise RuntimeError("simulated commit read failure")
            return real_read(worktree, commit)

        with mock.patch.object(integrator_module, "_commit_source_sha", flaky_read):
            outcomes = integrator.tick()
        self.assertEqual(calls["count"], 1)
        self.assertEqual(outcomes["reconciled"], 0)
        self.assertEqual(outcomes["merged"], 0)
        self.assertEqual(outcomes["failed"], 0)
        self.assertTrue(any(g["code"] == "trailer_read_failed"
                            for g in outcomes["gaps"]))
        records = self.journal(integrator)
        self.assertFalse([r for r in records if r["type"] == "merge_ok"])
        self.assertFalse([r for r in records
                          if r["type"] in ("merge_fail", "merge_conflict")])
        pending, _, _ = integrator._queue()
        self.assertEqual(len(pending), 2)
        # Healthy retry: reconcile completes, the pushed source is recovered once,
        # and only then does the follower drain through the normal pipeline.
        outcomes = integrator.tick()
        self.assertEqual(outcomes["reconciled"], 1)
        self.assertEqual(outcomes["merged"], 1)
        merges = [r for r in self.journal(integrator) if r["type"] == "merge_ok"]
        self.assertEqual(len(merges), 2)
        by_sha = {r["sourceSha"]: r for r in merges}
        self.assertTrue(by_sha[sha_crash]["reconciled"])
        self.assertEqual(by_sha[sha_crash]["newMainSha"], pushed_commit)
        self.assertFalse(by_sha[sha_next].get("reconciled"))
        self.assertEqual(self.main_show("file_crash.txt").stdout, b"crash\n")
        self.assertEqual(self.main_show("file_next.txt").stdout, b"next\n")

    def test_missing_and_placeholder_evidence_rejected(self):
        sha = self.make_branch("peer/ev", {"file_ev.txt": "ev\n"})
        self.board.add("branch=peer/ev\nhead_sha=%s\n\nno evidence line\n" % sha)
        self.board.add(_patch_body("peer/ev", sha, evidence="tbd"))
        self.board.add(_patch_body("peer/ev", sha, evidence="pending review"))
        self.board.add(_patch_body("main", sha))  # outside branchPrefix
        self.board.add(_patch_body("peer/ev", "not-a-sha"))
        self.board.add(_patch_body("peer/ev", sha))  # the one valid post
        outcomes = self.make_integrator().tick()
        self.assertEqual(outcomes["enqueued"], 1)
        self.assertEqual(outcomes["merged"], 1)
        records = self.journal(self.make_integrator())
        rejected = [r for r in records
                    if r["type"] in ("rejected_missing_evidence",
                                     "rejected_invalid_patch_summary")]
        self.assertEqual(len(rejected), 5)
        self.assertEqual(
            sum(1 for r in rejected if r["type"] == "rejected_missing_evidence"), 3)
        reasons = {r.get("reason") for r in rejected
                   if r["type"] == "rejected_invalid_patch_summary"}
        self.assertIn("branch_prefix_mismatch", reasons)
        self.assertIn("invalid_head_sha", reasons)

    def test_verify_timeout_kills_process_group(self):
        sentinel = self.root / "sleep.pid"
        argv = ["python3", "-c",
                "import subprocess,time,pathlib;"
                "p=subprocess.Popen(['sleep','300']);"
                "pathlib.Path(%r).write_text(str(p.pid));"
                "time.sleep(30)" % str(sentinel)]
        sha = self.make_branch("peer/slow", {"file_slow.txt": "slow\n"})
        self.board.add(_patch_body("peer/slow", sha))
        plan = _plan(self.bare, argv, timeout_ms=800)
        integrator = self.make_integrator(plan=plan)
        started = time.monotonic()
        outcomes = integrator.tick()
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 20)
        self.assertEqual(outcomes["failed"], 1)
        fails = [r for r in self.journal(integrator) if r["type"] == "merge_fail"]
        self.assertEqual(len(fails), 1)
        self.assertEqual(fails[0]["reason"], "verify_timeout")
        self.assertTrue(fails[0]["timedOut"])
        # The whole process group died: the `sleep 300` grandchild is gone too.
        # (Reparented to launchd it is reaped asynchronously, so poll briefly.)
        pid = int(sentinel.read_text().strip())
        deadline = time.monotonic() + 5
        while True:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            if time.monotonic() >= deadline:
                self.fail("verify grandchild pid %d still alive after timeout kill" % pid)
            time.sleep(0.05)
        self.assertNotEqual(self.main_show("file_slow.txt").returncode, 0)

    def test_verify_head_drift_is_rejected_not_pushed(self):
        # The verifier runs inside the candidate worktree and could move HEAD. What was
        # verified is the rewritten tip — drift must be refused, never pushed.
        drift_argv = ["git", "commit", "--allow-empty", "-qm", "verify-made-a-commit"]
        sha = self.make_branch("peer/drift", {"file_drift.txt": "drift\n"})
        self.board.add(_patch_body("peer/drift", sha))
        main_before = _sha(self.bare, "main")
        outcomes = self.make_integrator(
            plan=_plan(self.bare, drift_argv)).tick()
        self.assertEqual(outcomes["merged"], 0)
        self.assertEqual(outcomes["failed"], 1)
        fails = [r for r in self.journal(self.make_integrator())
                 if r["type"] == "merge_fail"]
        self.assertEqual(len(fails), 1)
        self.assertEqual(fails[0]["stage"], "verify")
        self.assertEqual(fails[0]["reason"], "head_drift")
        self.assertEqual(_sha(self.bare, "main"), main_before)
        self.assertNotEqual(self.main_show("file_drift.txt").returncode, 0)

    def test_failed_reconcile_leaves_pending_untouched_and_retries(self):
        # A fetch/main failure during the trailer scan must not drain the queue: no
        # terminal record is written for the candidate, and the next healthy tick
        # picks it up.
        sha = self.make_branch("peer/wait", {"file_wait.txt": "wait\n"})
        self.board.add(_patch_body("peer/wait", sha))
        integrator = self.make_integrator()
        integrator.integration["remoteUrl"] = str(self.root / "missing.git")
        outcomes = integrator.tick()
        self.assertEqual(outcomes["enqueued"], 1)
        self.assertEqual(outcomes["merged"], 0)
        self.assertEqual(outcomes["failed"], 0)
        self.assertTrue(any(g["code"] == "reconcile_fetch_failed"
                            for g in outcomes["gaps"]))
        records = self.journal(integrator)
        self.assertFalse([r for r in records
                          if r["type"] in ("merge_ok", "merge_fail",
                                           "merge_conflict")])
        pending, _, _ = integrator._queue()
        self.assertEqual(len(pending), 1)
        integrator.integration["remoteUrl"] = str(self.bare)
        outcomes = integrator.tick()
        self.assertEqual(outcomes["merged"], 1)
        self.assertEqual(self.main_show("file_wait.txt").stdout, b"wait\n")

    def test_duplicate_sha_at_depth_one_never_cancels_pending(self):
        # maxQueueDepth=1 with a reposted sha: the duplicate must be skipped, not
        # rejected_queue_full — and the pending candidate must still merge.
        sha = self.make_branch("peer/dup", {"file_dup.txt": "dup\n"})
        self.board.add(_patch_body("peer/dup", sha))
        second = self.board.add(_patch_body("peer/dup", sha))
        integrator = self.make_integrator(
            plan=_plan(self.bare, VERIFY_OK, max_depth=1))
        outcomes = integrator.tick()
        self.assertEqual(outcomes["enqueued"], 1)
        self.assertEqual(outcomes["merged"], 1)
        self.assertEqual(outcomes["failed"], 0)
        records = self.journal(integrator)
        self.assertFalse([r for r in records if r["type"] == "rejected_queue_full"])
        skips = [r for r in records if r["type"] == "patch_summary_skipped"]
        self.assertEqual(len(skips), 1)
        self.assertEqual(skips[0]["reason"], "source_sha_pending")
        self.assertEqual(skips[0]["postId"], second["postId"])
        self.assertEqual(len([r for r in records if r["type"] == "merge_ok"]), 1)
        # After the merge, another repost of the same sha is skipped as already merged.
        third = self.board.add(_patch_body("peer/dup", sha))
        outcomes = integrator.tick()
        self.assertEqual(outcomes["enqueued"], 0)
        self.assertEqual(outcomes["merged"], 0)
        skips = [r for r in self.journal(integrator)
                 if r["type"] == "patch_summary_skipped"]
        self.assertEqual(skips[-1]["reason"], "source_sha_already_merged")
        self.assertEqual(skips[-1]["postId"], third["postId"])
        self.assertEqual(len([r for r in self.journal(integrator)
                              if r["type"] == "merge_ok"]), 1)

    def test_pre_receive_hook_rejects_non_ff_and_delete(self):
        # Hook already installed by setUp; point the bare HEAD at a side branch so the
        # delete test exercises the hook rather than git's own current-branch refusal.
        hook = self.bare / "hooks" / "pre-receive"
        self.assertTrue(hook.exists())
        # A fast-forward push still works (this is what the integrator relies on).
        ff = self.root / "ff"
        subprocess.run(["git", "clone", "-q", str(self.bare), str(ff)], check=True)
        _git(ff, "config", "user.email", "ff@example.invalid")
        _git(ff, "config", "user.name", "ff")
        (ff / "ff.txt").write_text("ff\n")
        _git(ff, "add", "-A")
        _git(ff, "commit", "-qm", "ff")
        _git(ff, "push", "-q", "origin", "main")
        # A forced non-fast-forward update is refused by the hook.
        _git(ff, "reset", "-q", "--hard", "HEAD~1")
        (ff / "diverged.txt").write_text("diverged\n")
        _git(ff, "add", "-A")
        _git(ff, "commit", "-qm", "diverged")
        forced = _git(ff, "push", "--force", "origin", "main", check=False)
        self.assertNotEqual(forced.returncode, 0)
        self.assertIn(b"non-fast-forward", forced.stderr)
        # main still points at the ff commit, not the forced one.
        self.assertNotEqual(_sha(self.bare, "main"), _sha(ff))
        # Deleting main is refused too (bare HEAD moved aside so git's own
        # denyDeleteCurrent cannot answer first — the hook must be the one refusing).
        _git(self.bare, "branch", "-f", "side", "main")
        _git(self.bare, "symbolic-ref", "HEAD", "refs/heads/side")
        deleted = _git(ff, "push", "origin", ":main", check=False)
        self.assertNotEqual(deleted.returncode, 0)
        self.assertIn(b"refusing to delete", deleted.stderr)


if __name__ == "__main__":
    unittest.main()
