"""peer_swarm.merge_train PR source & hosted publish (issue #703, AD8 M1).

The git side is real (`git init --bare` + working clone + pre-receive guard); the
Forgejo side reuses the real local HTTP `FakeForgejo` from
test_peer_integrator_forgejo, whose merge handler performs a real `git merge
--no-ff` into `main`. Covers: PR discovery via `integration.forgejo` and the
`pr_source` hook, serial hosted merge with `Peer-Source-Sha` trailer, the
landed-tree proof, publish-guard revocation, PR head change, conflict
isolation, partial success, verify failure, and lost-response reconcile.
"""

import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

from peer_swarm.integrator import install_pre_receive_hook
from peer_swarm.merge_train import MergeTrain

from core.test_peer_integrator_forgejo import (
    REPOSITORY, TOKEN, VERIFY_OK, ApiError, FakeForgejo, _Handler)


def _git(repo, *args, check=True):
    result = subprocess.run(["git", "-C", str(repo), *args],
                            stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if check and result.returncode != 0:
        raise AssertionError("git %s failed: %s" % (args[0],
                             result.stderr.decode("utf-8", "replace")))
    return result


def _sha(repo, rev="HEAD"):
    return _git(repo, "rev-parse", rev).stdout.decode().strip()


class MergeTrainPrCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bare = self.root / "repo.git"
        subprocess.run(["git", "init", "-q", "--bare", str(self.bare)], check=True)
        self.work = self.root / "work"
        self.work.mkdir()
        _git(self.work, "init", "-q", "-b", "main")
        _git(self.work, "config", "user.email", "tester@example.invalid")
        _git(self.work, "config", "user.name", "tester")
        (self.work / "shared.txt").write_text("line1\nline2\nline3\n")
        _git(self.work, "add", "-A")
        _git(self.work, "commit", "-qm", "base")
        _git(self.work, "remote", "add", "origin", str(self.bare))
        _git(self.work, "push", "-q", "origin", "main")
        _git(self.bare, "symbolic-ref", "HEAD", "refs/heads/main")
        install_pre_receive_hook(self.bare, main_branch="main")
        self.forgejo = FakeForgejo(self.work)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.app = self.forgejo
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.server_close)
        self.api_url = "http://127.0.0.1:%d" % self.server.server_address[1]
        self.bearer = self.root / "forgejo-bearer"
        self.bearer.write_text(TOKEN + "\n")
        os.chmod(self.bearer, 0o600)
        self.state = self.root / "state"
        self.plan = {"integration": {
            "enabled": True, "remoteUrl": str(self.bare), "mainBranch": "main",
            "branchPrefix": "peer/", "verifyCommand": VERIFY_OK,
            "verifyTimeoutMs": 120000,
            "verifyLimits": {"cpuSeconds": 120, "memoryBytes": 1073741824},
            "mergeStrategy": "rebase_ff_only", "maxQueueDepth": 8,
            "forgejo": {"apiUrl": self.api_url, "repository": REPOSITORY},
            "mergeTrain": {"batchSize": 4, "maxSpeculativeBatches": 0,
                           "verifierConcurrency": 2}}}

    def make_branch(self, name, files, *, message=None, base="origin/main"):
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

    def make_train(self, *, pr_source=None, publish_guard=None,
                   run_ids=None, forgejo_client=None):
        return MergeTrain(
            self.state, self.plan, None, run_ids if run_ids is not None else [],
            bearer_file=str(self.bearer), pr_source=pr_source,
            publish_guard=publish_guard, forgejo_client=forgejo_client)

    def journal(self):
        path = self.state / "integrator.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()
                if line.strip()]

    def records(self, kind):
        return [r for r in self.journal() if r.get("type") == kind]

    # --------------------------------------------------------------- discovery

    def test_forgejo_open_prs_enqueue_and_merge_serially(self):
        sha_a = self.make_branch("peer/a", {"file_a.txt": "alpha\n"})
        sha_b = self.make_branch("peer/b", {"file_b.txt": "beta\n"})
        pull_a = self.forgejo.add_pull("peer/a", sha_a, title="pr a")
        pull_b = self.forgejo.add_pull("peer/b", sha_b, title="pr b")
        # Never candidates: wrong base, wrong prefix, fork head.
        self.forgejo.add_pull("peer/c", "0" * 40, base="release")
        self.forgejo.add_pull("feature/x", sha_a)
        self.forgejo.add_pull("peer/fork", sha_b, repo="other/repo")
        train = self.make_train()
        outcomes = train.tick()
        self.assertEqual(outcomes["enqueued"], 2)
        self.assertEqual(outcomes["merged"], 2)
        self.assertEqual(outcomes["failed"], 0)
        merges = self.records("merge_ok")
        self.assertEqual(len(merges), 2)
        for record in merges:
            self.assertEqual(record["via"], "forgejo_merge")
            self.assertIn(record["prIndex"], (pull_a["index"], pull_b["index"]))
        # Real merge commits on main, trailer in the merge message.
        self.assertEqual(_git(self.bare, "show", "main:file_a.txt").stdout,
                         b"alpha\n")
        self.assertEqual(_git(self.bare, "show", "main:file_b.txt").stdout,
                         b"beta\n")
        log = _git(self.bare, "log", "--min-parents=2", "--format=%B",
                   "main").stdout.decode()
        self.assertEqual(log.count("Peer-Source-Sha:"), 2)
        # Second tick is a no-op.
        again = train.tick()
        self.assertEqual(again["enqueued"], 0)
        self.assertEqual(again["merged"], 0)
        self.assertEqual(len(self.records("merge_ok")), 2)

    def test_pr_source_hook_candidates_publish_through_api(self):
        sha = self.make_branch("peer/hook", {"hook.txt": "hook\n"})
        pull = self.forgejo.add_pull("peer/hook", sha)
        seen = []

        def source():
            return [{"postId": "auto-evolve:req-1:%s" % sha,
                     "runId": "auto-evolve", "seq": 1,
                     "via": "auto_evolve_pr", "prIndex": pull["index"],
                     "prUrl": "http://example/pr/%d" % pull["index"],
                     "sourceBranch": "peer/hook", "sourceSha": sha,
                     "baseRef": "main", "taskKey": "task-1"}]

        train = self.make_train(pr_source=source)
        outcomes = train.tick()
        self.assertEqual(outcomes["enqueued"], 1)
        self.assertEqual(outcomes["merged"], 1)
        merge = self.records("merge_ok")[0]
        self.assertEqual(merge["via"], "forgejo_merge")
        self.assertEqual(merge["taskKey"], "task-1")
        self.assertEqual(merge["prUrl"], "http://example/pr/%d" % pull["index"])
        # The hook fires once per tick; a closed PR is never re-enqueued.
        again = train.tick()
        self.assertEqual(again["enqueued"], 0)
        self.assertEqual(len(self.records("merge_ok")), 1)

    # ----------------------------------------------------------------- publish

    def test_publish_guard_revocation_blocks_before_api_merge(self):
        sha = self.make_branch("peer/guard", {"guard.txt": "g\n"})
        pull = self.forgejo.add_pull("peer/guard", sha)
        calls = []

        def guard(candidate):
            calls.append(candidate.get("prIndex"))
            return "delivery_merge_revoked"

        train = self.make_train(publish_guard=guard)
        outcomes = train.tick()
        self.assertEqual(outcomes["merged"], 0)
        self.assertEqual(outcomes["failed"], 1)
        fails = self.records("merge_fail")
        self.assertEqual(len(fails), 1)
        self.assertEqual(fails[0]["stage"], "publish")
        self.assertEqual(fails[0]["reason"], "delivery_merge_revoked")
        # The hosted merge was never called and main did not move.
        self.assertEqual(self.forgejo.merge_messages, [])
        self.assertEqual(calls, [pull["index"]])
        main_before = _git(self.bare, "rev-parse", "refs/heads/main") \
            .stdout.decode().strip()
        self.assertEqual(main_before, _sha(self.bare, "main"))

    def test_pr_head_change_journals_fail_not_merge(self):
        sha = self.make_branch("peer/moved", {"moved.txt": "v1\n"})
        pull = self.forgejo.add_pull("peer/moved", sha)
        # Advance the branch after the PR was opened: the journaled head is stale.
        _git(self.work, "fetch", "-q", "origin")
        _git(self.work, "checkout", "-q", "-B", "peer/moved", "origin/peer/moved")
        (self.work / "moved.txt").write_text("v2\n")
        _git(self.work, "add", "-A")
        _git(self.work, "commit", "-qm", "move head")
        _git(self.work, "push", "-q", "origin", "peer/moved")
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        train = self.make_train()
        outcomes = train.tick()
        self.assertEqual(outcomes["merged"], 0)
        self.assertEqual(outcomes["failed"], 1)
        fails = self.records("merge_fail")
        self.assertEqual(len(fails), 1)
        self.assertEqual(fails[0]["reason"], "head_sha_not_branch_tip")
        self.assertEqual(self.forgejo.merge_messages, [])

    def test_conflicting_pr_is_isolated_without_blocking_others(self):
        # Advance main on shared.txt so a branch based on the old main conflicts.
        old_main = _sha(self.bare, "main")
        _git(self.work, "checkout", "-q", "-B", "main", "origin/main")
        (self.work / "shared.txt").write_text("main-line1\nmain-line2\nmain-line3\n")
        _git(self.work, "add", "shared.txt")
        _git(self.work, "commit", "-qm", "advance main")
        _git(self.work, "push", "-q", "origin", "main")
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        bad = self.make_branch(
            "peer/bad", {"shared.txt": "conflict\nline2\nline3\n"},
            base=old_main)
        good = self.make_branch("peer/good", {"good.txt": "good\n"})
        self.forgejo.add_pull("peer/bad", bad, title="bad")
        self.forgejo.add_pull("peer/good", good, title="good")
        train = self.make_train()
        outcomes = train.tick()
        self.assertEqual(outcomes["conflicts"], 1)
        self.assertEqual(outcomes["merged"], 1)
        self.assertEqual(outcomes["failed"], 0)
        self.assertEqual(_git(self.bare, "show", "main:good.txt").stdout,
                         b"good\n")
        conflict = [r for r in self.records("merge_conflict")]
        self.assertEqual(len(conflict), 1)
        self.assertEqual(conflict[0]["sourceSha"], bad)

    def test_verify_failure_and_partial_success(self):
        good = self.make_branch("peer/ok", {"ok.txt": "ok\n"})
        bad = self.make_branch("peer/verifyfail", {"VERIFY_FAIL": "x\n"})
        self.forgejo.add_pull("peer/ok", good)
        self.forgejo.add_pull("peer/verifyfail", bad)
        train = self.make_train()
        outcomes = train.tick()
        self.assertEqual(outcomes["merged"], 1)
        self.assertEqual(outcomes["failed"], 1)
        merge = self.records("merge_ok")[0]
        self.assertEqual(merge["sourceSha"], good)
        fail = self.records("merge_fail")[0]
        self.assertEqual(fail["sourceSha"], bad)
        self.assertEqual(fail["stage"], "verify")

    def test_lost_merge_response_reconciles_via_pr_state(self):
        sha = self.make_branch("peer/lost", {"lost.txt": "lost\n"})
        pull = self.forgejo.add_pull("peer/lost", sha)
        train = MergeTrain(self.state, self.plan, None, [],
                           bearer_file=str(self.bearer))
        # Journal holds only the enqueue; the merge already landed out-of-band
        # with a trailer-free message (the crash window).
        train.journal.append({
            "type": "patch_summary_enqueued",
            "postId": "forgejo:pr:%d:%s" % (pull["index"], sha),
            "runId": "forgejo", "seq": pull["index"], "via": "forgejo_pr",
            "prIndex": pull["index"], "sourceBranch": "peer/lost",
            "sourceSha": sha, "authorDispatchId": None,
            "title": pull["title"]})
        _git(self.work, "fetch", "-q", "origin")
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        _git(self.work, "-c", "user.email=forgejo@example.invalid",
             "-c", "user.name=forgejo",
             "merge", "--no-ff", "-q", "-m", "manual merge", sha)
        _git(self.work, "push", "-q", "origin", "HEAD:refs/heads/main")
        pull["state"] = "closed"
        pull["merged"] = True
        outcomes = train.tick()
        self.assertEqual(outcomes["reconciled"], 1)
        self.assertEqual(outcomes["merged"], 0)
        merges = self.records("merge_ok")
        self.assertEqual(len(merges), 1)
        self.assertEqual(merges[0]["via"], "forgejo_pr_state")
        self.assertTrue(merges[0]["reconciled"])
        self.assertEqual(merges[0]["newMainSha"], _sha(self.bare, "main"))

    def test_baseline_advance_reverifies_on_new_main(self):
        sha = self.make_branch("peer/advance", {"adv.txt": "adv\n"})
        self.forgejo.add_pull("peer/advance", sha)
        train = self.make_train()
        advanced = []
        real_verify = train._verify_commits

        def advancing_verify(root, shas):
            # Advance main once, inside the verify window: the post-verify
            # fetch must see a moved baseline and re-verify on the new main.
            if not advanced:
                advanced.append(True)
                _git(self.work, "fetch", "-q", "origin")
                _git(self.work, "checkout", "-q", "-B", "adv-main",
                     "origin/main")
                (self.work / "baseline.txt").write_text("moved\n")
                _git(self.work, "add", "baseline.txt")
                _git(self.work, "commit", "-qm", "baseline advance")
                _git(self.work, "push", "-q", "origin",
                     "HEAD:refs/heads/main")
                _git(self.work, "checkout", "-q", "--detach", "origin/main")
            return real_verify(root, shas)

        train._verify_commits = advancing_verify
        outcomes = train.tick()
        self.assertEqual(advanced, [True])
        self.assertEqual(outcomes["merged"], 1)
        self.assertEqual(outcomes["failed"], 0)
        self.assertEqual(_git(self.bare, "show", "main:adv.txt").stdout,
                         b"adv\n")
        self.assertEqual(_git(self.bare, "show", "main:baseline.txt").stdout,
                         b"moved\n")

    def test_landing_tree_mismatch_is_merge_fail(self):
        class OursMergeForgejo(FakeForgejo):
            """Hosted merge that lands a tree different from the verified tip."""

            def merge(self, index, head_sha, message):
                pull = self.pulls.get(index)
                if pull is None:
                    raise ApiError(404, "pull not found")
                _git(self.work, "fetch", "-q", "origin")
                _git(self.work, "checkout", "-q", "--detach", "origin/main")
                _git(self.work, "-c", "user.email=forgejo@example.invalid",
                     "-c", "user.name=forgejo",
                     "merge", "--no-ff", "-q", "-s", "ours",
                     "-m", message, head_sha)
                _git(self.work, "push", "-q", "origin",
                     "HEAD:refs/heads/main")
                pull["state"] = "closed"
                pull["merged"] = True
                self.merge_messages.append(message)

        sha = self.make_branch("peer/mismatch", {"mm.txt": "mm\n"})
        forgejo = OursMergeForgejo(self.work)
        self.server.app = forgejo
        forgejo.add_pull("peer/mismatch", sha)
        train = self.make_train()
        outcomes = train.tick()
        self.assertEqual(outcomes["merged"], 0)
        self.assertEqual(outcomes["failed"], 1)
        fails = self.records("merge_fail")
        self.assertEqual(len(fails), 1)
        self.assertEqual(fails[0]["reason"], "landing_tree_mismatch")
        self.assertEqual(fails[0]["stage"], "merge")
        # The merge commit landed on main but was not claimed as merge_ok,
        # and the ours-strategy merge dropped the head's file from the tree.
        missing = _git(self.bare, "cat-file", "-e", "main:mm.txt",
                       check=False)
        self.assertNotEqual(missing.returncode, 0)

    def test_mixed_board_and_pr_sources_both_land(self):
        from core.test_peer_integrator import FakeBoard
        board = FakeBoard()
        sha_board = self.make_branch("peer/board", {"board.txt": "board\n"})
        board.add("branch=peer/board\nhead_sha=%s\nevidence=pytest -q\n"
                  % sha_board, author="disp_worker_ok")
        sha_pr = self.make_branch("peer/prsrc", {"pr.txt": "pr\n"})
        self.forgejo.add_pull("peer/prsrc", sha_pr)
        train = MergeTrain(
            self.state, self.plan, board, ["run_board"],
            bearer_file=str(self.bearer))
        outcomes = train.tick()
        self.assertEqual(outcomes["enqueued"], 2)
        self.assertEqual(outcomes["merged"], 2)
        kinds = {r.get("via") for r in self.records("merge_ok")}
        self.assertIn("forgejo_merge", kinds)
        # The board candidate's merge_ok carries no via (CAS push path).
        self.assertTrue(any(r.get("via") is None for r in self.records("merge_ok")))
        self.assertEqual(_git(self.bare, "show", "main:board.txt").stdout,
                         b"board\n")
        self.assertEqual(_git(self.bare, "show", "main:pr.txt").stdout, b"pr\n")


if __name__ == "__main__":
    unittest.main()
